import { hrPayouts, hrPeople, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import type { ApprovalService } from "../approval";
import { ensureAgentDm } from "../chat";
import type { PermissionService } from "../organization";
import { liveHrAgentId } from "./access";
import { HR_PAYOUT_RECEIPT_KIND } from "./receipt-kind";
import { readPayoutRow } from "./receipts";
import { readHrSettingsRow } from "./settings";

/**
 * Phase 07.21 (D-04, D-06, D-24, PD-09, PD-10, PD-17; ADR-0056): the `hr.receipt_notify` job, the platform's receipt
 * posts as the HR agent with no model turn, one step per post (a step table). Ids only in the payload; every step
 * re-reads inside the tenant, user-less.
 *
 * - `ask` (queued by the operator's Paid, `payoutMarkKind.apply`): under the payout's row lock, a paid payout whose
 *   person has an account (D-06) and that has no receipt question yet and no answer gets ONE `hr.payout_receipt`
 *   request for that person, with its card in their 1:1 DM with the HR agent; the request id is stored on the payout,
 *   so a rerun asks nothing. A refused post (no agent, the person may not use it) opens the request without a card
 *   (the person still answers in My HR) and is audited `hr.receipt_unposted { step, code }`; it never fails the job.
 */

export type ReceiptNotifyData = JobData<"hr.receipt_notify">;

export interface ReceiptNotifyDeps {
  core: Pick<Core, "db" | "audit" | "realtime" | "chatAgent" | "jobs">;
  perms: PermissionService;
  approvals: ApprovalService;
}

type StepHandler = (deps: ReceiptNotifyDeps, tx: Tx, data: ReceiptNotifyData) => Promise<void>;

/** PD-09: a refused post is audited with its code and never fails the job. */
export const receiptUnposted = (
  deps: Pick<ReceiptNotifyDeps, "core">,
  tx: Tx,
  p: { payoutId: string; step: ReceiptNotifyData["step"]; code: string },
) =>
  deps.core.audit.record(tx, {
    action: "hr.receipt_unposted",
    resourceType: "hr_payout",
    resourceId: p.payoutId,
    result: "error",
    metadata: { payoutId: p.payoutId, step: p.step, code: p.code.slice(0, 64) },
  });

/** Runs `fn` in its own savepoint: a refusal (an HttpError) rolls back only that and becomes its code. */
export const tryInSavepoint = <T>(
  tx: Tx,
  fn: (sp: Tx) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: string }> =>
  withSavepoint(
    tx,
    async (sp) => {
      try {
        return { ok: true as const, value: await fn(sp) };
      } catch (err) {
        if (err instanceof HttpError) return { ok: false as const, code: err.code };
        throw err;
      }
    },
    (r) => r.ok,
  );

const ask: StepHandler = async (deps, tx, data) => {
  const p = await readPayoutRow(tx, data.payoutId, true);
  if (p?.status !== "paid" || p.receiptRequestId !== null || p.receiptStatus !== null) return;
  const [person] = await tx
    .select({ userId: hrPeople.userId })
    .from(hrPeople)
    .where(eq(hrPeople.id, p.personId))
    .limit(1);
  const userId = person?.userId ?? null;
  if (!userId) return; // D-06: nobody without an account is ever asked.

  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  const base = {
    kind: HR_PAYOUT_RECEIPT_KIND,
    resourceId: p.id,
    requestedByAgentId: agentId,
    requestedForUserId: userId,
    eventId: null,
  };
  let code: string | null = agentId ? null : "no_agent";
  let requestId: string | null = null;
  if (agentId) {
    const posted = await tryInSavepoint(tx, async (sp) => {
      const dm = await ensureAgentDm(
        sp,
        { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms },
        { agentId, userId },
      );
      return deps.approvals.request(sp, {
        ...base,
        card: { agentId, conversationId: dm.conversationId, threadRootMessageId: null },
      });
    });
    if (posted.ok) requestId = posted.value.id;
    else code = `post_refused:${posted.code}`;
  }
  if (!requestId) requestId = (await deps.approvals.request(tx, base)).id;
  await tx
    .update(hrPayouts)
    .set({ receiptRequestId: requestId })
    .where(and(eq(hrPayouts.id, p.id), isNull(hrPayouts.receiptRequestId)));
  if (code) await receiptUnposted(deps, tx, { payoutId: p.id, step: "ask", code });
};

const STEPS: Record<ReceiptNotifyData["step"], StepHandler> = {
  ask,
  // 07.21-09 Task 2 ships the problem step with its handler.
  problem: async () => {},
};

/** The `hr.receipt_notify` job (see the file comment). */
export async function runReceiptNotify(deps: ReceiptNotifyDeps, data: ReceiptNotifyData): Promise<void> {
  const step = STEPS[data.step];
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, (tx) =>
    step(deps, tx, data),
  );
}
