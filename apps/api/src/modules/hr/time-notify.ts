import { approvalRequests, hrAbsences, hrTimeCorrections, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import type { ApprovalService } from "../approval";
import { ensureAgentDm } from "../chat";
import type { PermissionService } from "../organization";
import { HR_ABSENCE_DECIDE_KIND, loadAbsence } from "./absences";
import { liveHrAgentId } from "./access";
import { managersConversation } from "./build";
import { HR_TIME_CORRECT_KIND, loadCorrection, loadTimePerson } from "./corrections";
import { summaryAudience } from "./month-kind";
import { readHrSettingsRow } from "./settings";
import {
  ABSENCE_WAITING_TEXT,
  type AbsenceOutcomeWord,
  absenceDecidedText,
  CORRECTION_WAITING_TEXT,
  timeCorrectedText,
} from "./time-text";

/**
 * Phase 07.20 (D-21, D-28, D-42, PD-09, PD-21, PD-27; ADR-0055): the `hr.time_notify` job, the platform's proactive
 * time posts, as the HR agent and with no model turn. Proactive posts happen only here, in a user-less transaction
 * (07.19 PD-10). One handler per step in `STEPS`; each plan adds its steps together with their only producer, so no
 * step is ever queued before its handler exists (06: `correction_review`, `time_corrected`; 09: `absence_review`,
 * `absence_decided`).
 *
 * - `correction_review` / `absence_review`: a correction the person confirmed on a pay-relevant day, or a time-off
 *   request, opens ONE request for the managers (`hr.time_correct` at the manager's step, `hr.absence_decide`). Its
 *   card goes where the managers read (`managersConversation`) only when every human reader there holds `hr.manage`
 *   (`summaryAudience`); otherwise the request has no card and the conversation gets a fixed pointer (PD-27). A rerun
 *   opens nothing new.
 * - `time_corrected` / `absence_decided`: the person is told in their 1:1 DM with the HR agent with a fixed sentence
 *   naming only the day or the dates (idempotency keys `hr:corrected:<id>`, `hr:absence:<id>:<status>`).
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
      ...(data.absenceId ? { absenceId: data.absenceId } : {}),
      code: clip64(code),
    },
  });
}

/** Runs one chat write in a savepoint: a refusal rolls back only that and becomes a code. */
async function tryPost<T>(
  tx: Tx,
  fn: (sp: Tx) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
  return withSavepoint(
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
}

/**
 * PD-21, PD-27: ONE request for the managers about `resourceId`, with its card where they read when every reader is a
 * manager, otherwise without a card and with `pointer` posted there. `record` stores the request on its row.
 */
async function openManagersReview(
  deps: TimeNotifyDeps,
  tx: Tx,
  data: TimeNotifyData,
  p: {
    kind: string;
    resource: { type: string; id: string };
    pointer: string;
    pointerKey: string;
    record: (approvalId: string) => Promise<unknown>;
  },
): Promise<void> {
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  const base = {
    kind: p.kind,
    resourceId: p.resource.id,
    requestedByAgentId: agentId,
    requestedForUserId: null,
    eventId: null,
  };
  /** The request without a card: managers decide it in their inbox or the panel. */
  const cardless = async (code: string | null) => {
    const req = await deps.approvals.request(tx, base);
    await p.record(req.id);
    if (code) await unposted(deps, tx, data, p.resource, code);
  };

  if (!agentId) return cardless("no_agent");
  const target = await managersConversation(deps.core, deps.perms, tx, { agentId });
  if ("code" in target) return cardless(target.code);

  if ((await summaryAudience(tx, deps.perms, target.conversationId)) === "anyone") {
    await cardless(null);
    const pointed = await tryPost(tx, (sp) =>
      deps.core.chatAgent.postAgentMessageIn(sp, {
        agentId,
        conversationId: target.conversationId,
        threadRootId: null,
        body: p.pointer,
        idempotencyKey: p.pointerKey,
      }),
    );
    if (!pointed.ok) await unposted(deps, tx, data, p.resource, `post_refused:${pointed.code}`);
    return;
  }

  // The post runs chat's agent checks: a refusal rolls back only this savepoint and the request opens without a card.
  const posted = await tryPost(tx, (sp) =>
    deps.approvals.request(sp, {
      ...base,
      card: { agentId, conversationId: target.conversationId, threadRootMessageId: null },
    }),
  );
  if (!posted.ok) return cardless(`post_refused:${posted.code}`);
  await p.record(posted.value.id);
}

/** PD-21: tells the person, in their 1:1 DM with the HR agent, a fixed sentence (audited `hr.time_unposted` if refused). */
async function tellPerson(
  deps: TimeNotifyDeps,
  tx: Tx,
  data: TimeNotifyData,
  p: { resource: { type: string; id: string }; userId: string; body: string; idempotencyKey: string },
): Promise<void> {
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  if (!agentId) return unposted(deps, tx, data, p.resource, "no_agent");
  const posted = await tryPost(tx, async (sp) => {
    const dm = await ensureAgentDm(
      sp,
      { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms },
      { agentId, userId: p.userId },
    );
    await deps.core.chatAgent.postAgentMessageIn(sp, {
      agentId,
      conversationId: dm.conversationId,
      threadRootId: null,
      body: p.body,
      idempotencyKey: p.idempotencyKey,
      onBehalfOfUserId: p.userId,
    });
  });
  if (!posted.ok) await unposted(deps, tx, data, p.resource, posted.code);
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
  await openManagersReview(deps, tx, data, {
    kind: HR_TIME_CORRECT_KIND,
    resource: { type: "hr_time_correction", id: c.id },
    pointer: CORRECTION_WAITING_TEXT,
    pointerKey: `hr:correction_review:${c.id}`,
    record: (approvalId) =>
      tx
        .update(hrTimeCorrections)
        .set({ approvalRequestId: approvalId })
        .where(eq(hrTimeCorrections.id, c.id)),
  });
};

/** D-21, PD-09: the person is told, in their DM with the HR agent, that a manager corrected their clock. */
const timeCorrected: StepHandler = async (deps, tx, data) => {
  if (!data.correctionId) return;
  const c = await loadCorrection(tx, data.correctionId);
  if (c?.status !== "applied") return;
  const person = await loadTimePerson(tx, c.personId);
  if (!person?.userId) return;
  await tellPerson(deps, tx, data, {
    resource: { type: "hr_time_correction", id: c.id },
    userId: person.userId,
    body: timeCorrectedText(c.localDate),
    idempotencyKey: `hr:corrected:${c.id}`,
  });
};

/** D-28, PD-27: a requested absence opens ONE `hr.absence_decide` request for the managers (see the file comment). */
const absenceReview: StepHandler = async (deps, tx, data) => {
  if (!data.absenceId) return;
  const a = await loadAbsence(tx, data.absenceId);
  if (a?.status !== "requested") return;
  // One open managers' review per absence; an agent's second card for one manager (`openAbsenceDecision`) is apart.
  const [open] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, HR_ABSENCE_DECIDE_KIND),
        eq(approvalRequests.resourceId, a.id),
        eq(approvalRequests.status, "pending"),
        isNull(approvalRequests.requestedForUserId),
      ),
    )
    .limit(1);
  if (open) return;
  await openManagersReview(deps, tx, data, {
    kind: HR_ABSENCE_DECIDE_KIND,
    resource: { type: "hr_absence", id: a.id },
    pointer: ABSENCE_WAITING_TEXT,
    pointerKey: `hr:absence_review:${a.id}`,
    record: (approvalId) =>
      tx.update(hrAbsences).set({ approvalRequestId: approvalId }).where(eq(hrAbsences.id, a.id)),
  });
};

/**
 * D-28, PD-21: the person is told how their time off ended: approved, not approved, cancelled by a manager, or recorded
 * for them by a manager. A person's own cancellation tells nobody.
 */
const absenceDecided: StepHandler = async (deps, tx, data) => {
  if (!data.absenceId) return;
  const a = await loadAbsence(tx, data.absenceId);
  if (!a) return;
  const person = await loadTimePerson(tx, a.personId);
  if (!person?.userId) return;
  let outcome: AbsenceOutcomeWord;
  if (a.status === "approved") outcome = a.via === "manager" ? "recorded" : "approved";
  else if (a.status === "rejected") outcome = "rejected";
  else if (a.status === "cancelled" && a.decidedByUserId !== null && a.decidedByUserId !== person.userId)
    outcome = "cancelled";
  else return;
  await tellPerson(deps, tx, data, {
    resource: { type: "hr_absence", id: a.id },
    userId: person.userId,
    body: absenceDecidedText(outcome, a.fromDate, a.toDate),
    idempotencyKey: `hr:absence:${a.id}:${a.status}`,
  });
};

/** PD-21: the handler of each step; a step without one is ignored (its producer ships with it). */
const STEPS: Partial<Record<TimeNotifyStep, StepHandler>> = {
  correction_review: correctionReview,
  time_corrected: timeCorrected,
  absence_review: absenceReview,
  absence_decided: absenceDecided,
};

/** The `hr.time_notify` job (see the file comment): ids only in, everything re-read inside the tenant. */
export async function runTimeNotify(deps: TimeNotifyDeps, data: TimeNotifyData): Promise<void> {
  const handler = STEPS[data.step];
  if (!handler) return;
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, (tx) =>
    handler(deps, tx, data),
  );
}
