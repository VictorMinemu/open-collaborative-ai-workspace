import { formatMinor, type HrCurrency } from "@ocw/contracts";
import { hrPayouts, hrPeople, hrQuestions, type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import type { ApprovalService } from "../approval";
import { ensureAgentDm } from "../chat";
import type { PermissionService } from "../organization";
import { liveHrAgentId } from "./access";
import { managersConversation } from "./build";
import { safeText } from "./inert";
import { periodLabel, summaryAudience } from "./month-kind";
import { HR_PAYOUT_RECEIPT_KIND } from "./receipt-kind";
import { payoutPeriod, readPayoutRow } from "./receipts";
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
 * - `problem` (queued by `recordReceipt` when the recipient reports a problem, and when a problem later turns
 *   received): it keeps the payout's ONE `receipt_problem` question (`ref` = the payout id) in step with the answer,
 *   under the payout's row lock. A problem with no open question opens one for the payout's operator and posts a fixed
 *   sentence (who, which pay run, the amount; never the recipient's note) in the operator's 1:1 DM with the HR agent
 *   and in the managers' conversation, where it is replaced by a pointer when anyone but managers reads it
 *   (`summaryAudience`; skipped when that conversation is the operator's own DM). A received payout answers its open
 *   question. Idempotency keys `hr:receipt_problem:<questionId>[:managers]`.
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

/**
 * What the operator and the managers read about a problem (no note, ever). The stored payee name (it may come from an
 * imported workbook) is clipped and markdown-inert (PD-09, `safeText`).
 */
export function receiptProblemText(p: {
  name: string;
  period: string | null;
  amountMinor: number;
  currency: string;
}): string {
  const amount = formatMinor(p.amountMinor, p.currency as HrCurrency);
  const run = p.period ? `the ${periodLabel(p.period)} payment` : "a payment";
  return `${safeText(p.name)} reports a problem with ${run} (${amount}). Open My payouts to see it.`;
}

/** What a conversation anyone but managers reads gets instead (no name, no amount). */
export const RECEIPT_PROBLEM_POINTER =
  "A recipient reports a problem with a payment. HR managers can see it in the month's progress in HR.";

const problem: StepHandler = async (deps, tx, data) => {
  const p = await readPayoutRow(tx, data.payoutId, true);
  if (!p) return;
  const [open] = await tx
    .select({ id: hrQuestions.id })
    .from(hrQuestions)
    .where(
      and(eq(hrQuestions.kind, "receipt_problem"), eq(hrQuestions.ref, p.id), eq(hrQuestions.status, "open")),
    )
    .limit(1);
  if (p.receiptStatus !== "problem" || p.status !== "paid") {
    if (open && p.receiptStatus === "received") {
      await tx
        .update(hrQuestions)
        .set({ status: "answered", closedAt: sql`now()` })
        .where(eq(hrQuestions.id, open.id));
    }
    return;
  }
  if (open) return;

  const text = receiptProblemText({
    name: p.payeeLabel,
    period: await payoutPeriod(tx, p),
    amountMinor: p.amountMinor,
    currency: p.currency,
  });
  const [question] = await tx
    .insert(hrQuestions)
    .values({
      organizationId: tenantOf(tx).organizationId,
      kind: "receipt_problem",
      personId: p.personId,
      targetUserId: p.operatorUserId,
      routeId: p.routeId,
      monthId: p.monthId,
      ref: p.id,
      text,
    })
    .returning({ id: hrQuestions.id });
  if (!question) throw new Error("hr receipt question insert returned no row");

  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  if (!agentId) return receiptUnposted(deps, tx, { payoutId: p.id, step: "problem", code: "no_agent" });
  const chat = { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms };

  let operatorDm: string | null = null;
  const operator = p.operatorUserId;
  if (operator) {
    const posted = await tryInSavepoint(tx, async (sp) => {
      const dm = await ensureAgentDm(sp, chat, { agentId, userId: operator });
      const msg = await deps.core.chatAgent.postAgentMessageIn(sp, {
        agentId,
        conversationId: dm.conversationId,
        threadRootId: null,
        body: text,
        idempotencyKey: `hr:receipt_problem:${question.id}`,
        onBehalfOfUserId: operator,
      });
      return { conversationId: dm.conversationId, messageId: msg.messageId };
    });
    if (posted.ok) {
      operatorDm = posted.value.conversationId;
      await tx
        .update(hrQuestions)
        .set({ conversationId: posted.value.conversationId, messageId: posted.value.messageId })
        .where(and(eq(hrQuestions.id, question.id), isNull(hrQuestions.messageId)));
    } else {
      await receiptUnposted(deps, tx, {
        payoutId: p.id,
        step: "problem",
        code: `post_refused:${posted.code}`,
      });
    }
  }

  const target = await tryInSavepoint(tx, (sp) =>
    managersConversation(deps.core, deps.perms, sp, { agentId }),
  );
  if (!target.ok || "code" in target.value) {
    const code = target.ok ? (target.value as { code: string }).code : `post_refused:${target.code}`;
    return receiptUnposted(deps, tx, { payoutId: p.id, step: "problem", code });
  }
  const conversationId = target.value.conversationId;
  if (conversationId === operatorDm) return;
  const audience = await summaryAudience(tx, deps.perms, conversationId);
  const told = await tryInSavepoint(tx, (sp) =>
    deps.core.chatAgent.postAgentMessageIn(sp, {
      agentId,
      conversationId,
      threadRootId: null,
      body: audience === "anyone" ? RECEIPT_PROBLEM_POINTER : text,
      idempotencyKey: `hr:receipt_problem:${question.id}:managers`,
    }),
  );
  if (!told.ok) {
    await receiptUnposted(deps, tx, { payoutId: p.id, step: "problem", code: `post_refused:${told.code}` });
  }
};

const STEPS: Record<ReceiptNotifyData["step"], StepHandler> = { ask, problem };

/** The `hr.receipt_notify` job (see the file comment). */
export async function runReceiptNotify(deps: ReceiptNotifyDeps, data: ReceiptNotifyData): Promise<void> {
  const step = STEPS[data.step];
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, (tx) =>
    step(deps, tx, data),
  );
}
