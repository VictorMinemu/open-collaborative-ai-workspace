import { approvalRequests, hrTimeCorrections, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import type { ApprovalService } from "../approval";
import { ensureAgentDm } from "../chat";
import type { PermissionService } from "../organization";
import { liveHrAgentId } from "./access";
import { managersConversation } from "./build";
import { HR_TIME_CORRECT_KIND, loadCorrection, loadTimePerson } from "./corrections";
import { summaryAudience } from "./month-kind";
import { readHrSettingsRow } from "./settings";
import { CORRECTION_WAITING_TEXT, timeCorrectedText } from "./time-text";

/**
 * Phase 07.20 (D-21, D-42, PD-09, PD-21, PD-27; ADR-0055): the `hr.time_notify` job, the platform's proactive time
 * posts, as the HR agent and with no model turn. Proactive posts happen only here, in a user-less transaction (07.19
 * PD-10). One handler per step in `STEPS`; each plan adds its steps together with their only producer, so no step is
 * ever queued before its handler exists (06: `correction_review`, `time_corrected`).
 *
 * - `correction_review`: a correction the person confirmed on a pay-relevant day opens ONE `hr.time_correct` request
 *   for the managers. Its card goes where the managers read (`managersConversation`) only when every human reader
 *   there holds `hr.manage` (`summaryAudience`); otherwise the request has no card and the conversation gets the
 *   fixed pointer `CORRECTION_WAITING_TEXT` (PD-27). A rerun opens nothing new.
 * - `time_corrected`: a manager's correction is told to the person in their 1:1 DM with the HR agent with the fixed
 *   sentence naming only the day (idempotency key `hr:corrected:<id>`).
 *
 * A refused post (no agent, no manager can read it, chat's checks) is audited `hr.time_unposted { code }` and never
 * fails the job: the panel shows the same thing.
 */

export type TimeNotifyData = JobData<"hr.time_notify">;
export type TimeNotifyStep = TimeNotifyData["step"];

export interface TimeNotifyDeps {
  core: Pick<Core, "db" | "audit" | "realtime" | "chatAgent" | "jobs">;
  perms: PermissionService;
  approvals: Pick<ApprovalService, "request">;
}

type StepHandler = (deps: TimeNotifyDeps, tx: Tx, data: TimeNotifyData) => Promise<void>;

const clip64 = (code: string) => code.slice(0, 64);

async function unposted(
  deps: TimeNotifyDeps,
  tx: Tx,
  data: TimeNotifyData,
  resource: { type: string; id: string },
  code: string,
): Promise<void> {
  await deps.core.audit.record(tx, {
    action: "hr.time_unposted",
    resourceType: resource.type,
    resourceId: resource.id,
    result: "error",
    metadata: {
      step: data.step,
      ...(data.correctionId ? { correctionId: data.correctionId } : {}),
      code: clip64(code),
    },
  });
}

/** PD-09, PD-27: the manager's step of a confirmed correction (see the file comment). */
const correctionReview: StepHandler = async (deps, tx, data) => {
  if (!data.correctionId) return;
  const c = await loadCorrection(tx, data.correctionId);
  if (c?.status !== "pending" || c.step !== "manager") return;
  const person = await loadTimePerson(tx, c.personId);
  if (!person) return;
  // One open manager request per correction: a request made for anyone but the person is the manager's step.
  const [open] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, HR_TIME_CORRECT_KIND),
        eq(approvalRequests.resourceId, c.id),
        eq(approvalRequests.status, "pending"),
        person.userId
          ? or(
              isNull(approvalRequests.requestedForUserId),
              ne(approvalRequests.requestedForUserId, person.userId),
            )
          : undefined,
      ),
    )
    .limit(1);
  if (open) return;

  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  const base = {
    kind: HR_TIME_CORRECT_KIND,
    resourceId: c.id,
    requestedByAgentId: agentId,
    requestedForUserId: null,
    eventId: null,
  };
  const resource = { type: "hr_time_correction", id: c.id };
  const record = (approvalId: string) =>
    tx.update(hrTimeCorrections).set({ approvalRequestId: approvalId }).where(eq(hrTimeCorrections.id, c.id));
  /** The request without a card: managers decide it in their inbox or the panel. */
  const cardless = async (code: string | null) => {
    const req = await deps.approvals.request(tx, base);
    await record(req.id);
    if (code) await unposted(deps, tx, data, resource, code);
  };

  if (!agentId) return cardless("no_agent");
  const target = await managersConversation(deps.core, deps.perms, tx, { agentId });
  if ("code" in target) return cardless(target.code);

  if ((await summaryAudience(tx, deps.perms, target.conversationId)) === "anyone") {
    await cardless(null);
    const pointed = await withSavepoint(
      tx,
      async (sp) => {
        try {
          await deps.core.chatAgent.postAgentMessageIn(sp, {
            agentId,
            conversationId: target.conversationId,
            threadRootId: null,
            body: CORRECTION_WAITING_TEXT,
            idempotencyKey: `hr:correction_review:${c.id}`,
          });
          return { ok: true as const };
        } catch (err) {
          if (err instanceof HttpError) return { ok: false as const, code: err.code };
          throw err;
        }
      },
      (r) => r.ok,
    );
    if (!pointed.ok) await unposted(deps, tx, data, resource, `post_refused:${pointed.code}`);
    return;
  }

  // The post runs chat's agent checks: a refusal rolls back only this savepoint and the request opens without a card.
  const posted = await withSavepoint(
    tx,
    async (sp) => {
      try {
        const req = await deps.approvals.request(sp, {
          ...base,
          card: { agentId, conversationId: target.conversationId, threadRootMessageId: null },
        });
        return { ok: true as const, id: req.id };
      } catch (err) {
        if (err instanceof HttpError) return { ok: false as const, code: err.code };
        throw err;
      }
    },
    (r) => r.ok,
  );
  if (!posted.ok) return cardless(`post_refused:${posted.code}`);
  await record(posted.id);
};

/** D-21, PD-09: the person is told, in their DM with the HR agent, that a manager corrected their clock. */
const timeCorrected: StepHandler = async (deps, tx, data) => {
  if (!data.correctionId) return;
  const c = await loadCorrection(tx, data.correctionId);
  if (c?.status !== "applied") return;
  const person = await loadTimePerson(tx, c.personId);
  const userId = person?.userId;
  if (!userId) return;
  const resource = { type: "hr_time_correction", id: c.id };
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  if (!agentId) return unposted(deps, tx, data, resource, "no_agent");
  const posted = await withSavepoint(
    tx,
    async (sp) => {
      try {
        const dm = await ensureAgentDm(
          sp,
          { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms },
          { agentId, userId },
        );
        await deps.core.chatAgent.postAgentMessageIn(sp, {
          agentId,
          conversationId: dm.conversationId,
          threadRootId: null,
          body: timeCorrectedText(c.localDate),
          idempotencyKey: `hr:corrected:${c.id}`,
          onBehalfOfUserId: userId,
        });
        return { ok: true as const };
      } catch (err) {
        if (err instanceof HttpError) return { ok: false as const, code: err.code };
        throw err;
      }
    },
    (r) => r.ok,
  );
  if (!posted.ok) await unposted(deps, tx, data, resource, posted.code);
};

/** PD-21: the handler of each step; a step without one is ignored (its producer ships with it). */
const STEPS: Partial<Record<TimeNotifyStep, StepHandler>> = {
  correction_review: correctionReview,
  time_corrected: timeCorrected,
};

/** The `hr.time_notify` job (see the file comment): ids only in, everything re-read inside the tenant. */
export async function runTimeNotify(deps: TimeNotifyDeps, data: TimeNotifyData): Promise<void> {
  const handler = STEPS[data.step];
  if (!handler) return;
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, (tx) =>
    handler(deps, tx, data),
  );
}
