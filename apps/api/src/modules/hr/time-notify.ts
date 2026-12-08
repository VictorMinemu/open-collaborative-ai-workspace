import { addDays, deriveDay, expectedDailyMinutes, HR_DEFAULT_SCHEDULE } from "@ocw/contracts";
import {
  approvalRequests,
  hrAbsences,
  hrProposals,
  hrQuestions,
  hrTerms,
  hrTimeCorrections,
  type Tx,
  withSavepoint,
} from "@ocw/db";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import type { ApprovalService } from "../approval";
import { ensureAgentDm, loadDirectory } from "../chat";
import type { PermissionService } from "../organization";
import type { OnlineSet } from "../realtime";
import { HR_ABSENCE_DECIDE_KIND, loadAbsence } from "./absences";
import { liveHrAgentId } from "./access";
import { loadRun, receiptsDue, unmarkedRows } from "./agenda";
import { chaseText, RAISE_WAITING_TEXT, receiptReminderText } from "./agenda-text";
import { managersConversation } from "./build";
import { databaseNow } from "./clock";
import {
  dayZone,
  HR_TIME_CORRECT_KIND,
  loadCorrection,
  loadDayFacts,
  loadTimePerson,
  openCorrectionRequest,
} from "./corrections";
import { termsInForce } from "./me";
import { summaryAudience } from "./month-kind";
import { createScheduledProposal, dueStepFor } from "./proposals";
import { readHrSettingsRow } from "./settings";
import { toTerms } from "./terms";
import { dailyDigest } from "./time-digest";
import { loadTimeFacts } from "./time-load";
import {
  ABSENCE_WAITING_TEXT,
  type AbsenceOutcomeWord,
  absenceDecidedText,
  CORRECTION_WAITING_TEXT,
  digestCountText,
  digestLineText,
  digestText,
  managersUnclosedText,
  presenceText,
  timeCorrectedText,
  UNCLOSED_PICK_TEXT,
  UNCLOSED_POINTER_TEXT,
  UNCLOSED_REASON,
  unclosedDayText,
} from "./time-text";
import { mayBeMissing } from "./time-tick";
import { localDateOf, localTimeOf, localTimeToInstant } from "./time-zone";
import { ensureWorkersMember, requireWorkersChannel } from "./workers-channel";

/**
 * Phase 07.20 (D-21, D-28, D-42, PD-09, PD-21, PD-27; ADR-0055): the `hr.time_notify` job, the platform's proactive
 * time posts, as the HR agent and with no model turn. Proactive posts happen only here, in a user-less transaction
 * (07.19 PD-10). One handler per step in `STEPS`; each plan adds its steps together with their only producer, so no
 * step is ever queued before its handler exists (06: `correction_review`, `time_corrected`; 09: `absence_review`,
 * `absence_decided`; 12: `unclosed_day`, `presence`, `managers_unclosed`; 15: `anomaly_digest`, `absence_policy`).
 *
 * - `correction_review` / `absence_review`: a correction the person confirmed on a pay-relevant day, or a time-off
 *   request, opens ONE request for the managers (`hr.time_correct` at the manager's step, `hr.absence_decide`). Its
 *   card goes where the managers read (`managersConversation`) only when every human reader there holds `hr.manage`
 *   (`summaryAudience`); otherwise the request has no card and the conversation gets a fixed pointer (PD-27). A rerun
 *   opens nothing new.
 * - `time_corrected` / `absence_decided`: the person is told in their 1:1 DM with the HR agent with a fixed sentence
 *   naming only the day or the dates (idempotency keys `hr:corrected:<id>`, `hr:absence:<id>:<status>`).
 *
 * - `unclosed_day` (D-26, PD-23): the morning sentence in the person's DM with the HR agent and ONE `hr.time_correct`
 *   card (the daily check's correction at the person's step) proposing the clock-out = clock-in + expected daily
 *   minutes + breaks taken, capped at 23:59 local and never in the future; without a proposal (or when the card is
 *   refused) the sentence asks them to pick the time in the panel instead. The question keeps the post's ids, and a
 *   question that has them is never posted again (idempotency key `hr:unclosed:<questionId>`).
 * - `presence` / `managers_unclosed` (D-05, D-27, PD-22, PD-27): a question escalated by the tick. `presence` posts
 *   the ONE presence sentence in the workers channel (`presenceText`: handle and display name only; key
 *   `hr:presence:<questionId>`) and then tells the managers, saying the team was asked only when that post went out;
 *   `managers_unclosed` tells the managers alone. The managers get the person and the day only where every reader is
 *   a manager, the fixed pointer otherwise (key `hr:managers_unclosed:<questionId>`).
 * - `anomaly_digest` (07.20-15: D-03, D-24, PD-27): the managers' ONE morning message of yesterday's time notices
 *   (and last week's on Mondays), the count only where someone who is not a manager reads (key `hr:digest:<orgDate>`).
 * - `absence_policy` (07.20-15: D-41, PD-13): asks the managers to set a group's missing vacation allowance (key
 *   `hr:absence_policy:<questionId>`); `PUT /hr/absence-policies` or the next daily pass answers the question.
 *
 * A refused post (no agent, no manager can read it, chat's checks) is audited `hr.time_unposted { code }` and never
 * fails the job: the panel shows the same thing.
 *
 * Phase 07.21 (D-03, D-41, D-44, PD-11): the month's agenda steps, each bound to its `hr_agenda_runs` row (`runId`)
 * and produced only by `agenda.ts`. `chase`: the responsible person's own unmarked rows in their 1:1 DM, never the team
 * (key `hr:chase:<runId>`). `receipt_reminder` (D-44): the recipient's own DM, once per unanswered paid payout (key
 * `hr:receipt_reminder:<runId>`). `raise_due` (HRO-05): ONE turn-less `raise_step.approve` proposal, its card where
 * only managers read (`createScheduledProposal`). A refused agenda post is audited `hr.agenda_unposted { step, runId, code }`.
 */

export type TimeNotifyData = JobData<"hr.time_notify">;
export type TimeNotifyStep = TimeNotifyData["step"];

export interface TimeNotifyDeps {
  core: Core;
  perms: PermissionService;
  approvals: Pick<ApprovalService, "request">;
  /** LO-09: the organization online set, read again right before a presence post (unreadable = maybe around). */
  online: Pick<OnlineSet, "onlineUserIds">;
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
      ...(data.questionId ? { questionId: data.questionId } : {}),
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

/**
 * 07.21 (PD-11): an agenda post that did not go out (no agent, the reader's Bots module off, chat's checks) is audited
 * `hr.agenda_unposted { step, runId, code }` (ids and a code only) and never fails the job.
 */
async function agendaUnposted(
  deps: TimeNotifyDeps,
  tx: Tx,
  data: TimeNotifyData,
  _resource: { type: string; id: string },
  code: string,
): Promise<void> {
  await deps.core.audit.record(tx, {
    action: "hr.agenda_unposted",
    resourceType: "hr_agenda_run",
    resourceId: data.runId ?? null,
    result: "error",
    metadata: { step: data.step, ...(data.runId ? { runId: data.runId } : {}), code: clip64(code) },
  });
}

/** PD-21: tells the person, in their 1:1 DM with the HR agent, a fixed sentence (audited `hr.time_unposted` if refused). */
async function tellPerson(
  deps: TimeNotifyDeps,
  tx: Tx,
  data: TimeNotifyData,
  p: { resource: { type: string; id: string }; userId: string; body: string; idempotencyKey: string },
  refused: typeof unposted = unposted,
): Promise<void> {
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  if (!agentId) return refused(deps, tx, data, p.resource, "no_agent");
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
  if (!posted.ok) await refused(deps, tx, data, p.resource, posted.code);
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

// ── The unclosed day (07.20-12: D-26, PD-23) ─────────────────────────────────────────────────────────────────────

/**
 * PD-23: the clock-out the daily check proposes for a session still open since `openSince` on the local day `date`:
 * clock-in + expected daily minutes + breaks taken, capped at 23:59 local of that day. Null when it would be in the
 * future (at `now`) or not after the clock-in: the person then picks the time in the panel.
 */
export function proposedClockOut(p: {
  date: string;
  openSince: string;
  expectedMinutes: number;
  breakMinutes: number;
  zone: string;
  now: Date;
}): { time: string } | null {
  const start = Date.parse(p.openSince);
  let end = start + (p.expectedMinutes + p.breakMinutes) * 60_000;
  let time = localTimeOf(new Date(end), p.zone);
  if (localDateOf(new Date(end), p.zone) !== p.date) {
    end = Date.parse(localTimeToInstant(p.date, "23:59", p.zone));
    time = "23:59";
  }
  if (end <= start || end > p.now.getTime()) return null;
  return { time };
}

/** PD-16: the minutes the person's schedule expects on `date` (their first group's, the terms' weekly minutes). */
async function expectedMinutesOn(tx: Tx, personId: string, date: string): Promise<number> {
  const facts = await loadTimeFacts(tx, {
    personIds: [personId],
    from: date,
    to: date,
    cutoff: addDays(date, -1),
    terms: new Map(),
  });
  const schedule = facts.people.get(personId)?.schedule ?? HR_DEFAULT_SCHEDULE;
  // Review ME-04: the engine's terms in force (`termsInForce`: corrected rows drop out).
  const rows = await tx
    .select()
    .from(hrTerms)
    // Every row: a correction that starts later still voids the row it corrects.
    .where(eq(hrTerms.personId, personId));
  const terms = termsInForce(rows.map(toTerms), date);
  return expectedDailyMinutes(schedule, terms?.weeklyMinutes ?? null);
}

/** D-26, PD-23: the morning sentence and the one-press card (see the file comment). */
const unclosedDay: StepHandler = async (deps, tx, data) => {
  if (!data.questionId) return;
  const [q] = await tx.select().from(hrQuestions).where(eq(hrQuestions.id, data.questionId)).limit(1);
  if (q?.kind !== "unclosed_day" || q.status !== "open" || q.messageId !== null) return;
  const date = q.day;
  if (!q.personId || !date) return;
  const person = await loadTimePerson(tx, q.personId);
  const userId = person?.userId;
  if (!person || !userId) return;
  const resource = { type: "hr_question", id: q.id };
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  if (!agentId) return unposted(deps, tx, data, resource, "no_agent");
  // Fixed meanwhile: nothing to ask (the hr.time_changed worker answers the question).
  const day = deriveDay(await loadDayFacts(tx, person.id, date));
  if (day.status === "off" || day.openSince === null) return;
  // ME-07: the day's own zone, the one the proposal is converted back in.
  const zone = await dayZone(tx, person, date);

  const text = unclosedDayText({
    displayName: person.displayName,
    date,
    clockIn: localTimeOf(day.openSince, zone),
  });
  const proposal = proposedClockOut({
    date,
    openSince: day.openSince,
    expectedMinutes: await expectedMinutesOn(tx, person.id, date),
    breakMinutes: Math.floor(day.breakSeconds / 60),
    zone,
    now: await databaseNow(tx),
  });
  const postSentence = async (sp: Tx, body: string) => {
    const dm = await ensureAgentDm(
      sp,
      { audit: deps.core.audit, realtime: deps.core.realtime, perms: deps.perms },
      { agentId, userId },
    );
    const msg = await deps.core.chatAgent.postAgentMessageIn(sp, {
      agentId,
      conversationId: dm.conversationId,
      threadRootId: null,
      body,
      idempotencyKey: `hr:unclosed:${q.id}`,
      onBehalfOfUserId: userId,
    });
    return { conversationId: dm.conversationId, messageId: msg.messageId };
  };

  // The sentence and its card together; a refused card falls back to the sentence that points at the panel.
  const withCard = proposal
    ? await tryPost(tx, async (sp) => {
        const out = await postSentence(sp, text);
        await openCorrectionRequest(deps.core, deps.approvals, sp, {
          personId: person.id,
          date,
          change: { add: [{ kind: "clock_out", time: proposal.time, nextDay: false }], voidIds: [] },
          reason: UNCLOSED_REASON,
          via: "job",
          step: "person",
          requestedByAgentId: agentId,
          requestedByUserId: null,
          tainted: false,
          card: { conversationId: out.conversationId },
        });
        return out;
      })
    : null;
  let posted: { conversationId: string; messageId: string };
  if (withCard?.ok) {
    posted = withCard.value;
  } else {
    const plain = await tryPost(tx, (sp) => postSentence(sp, `${text} ${UNCLOSED_PICK_TEXT}`));
    if (!plain.ok) return unposted(deps, tx, data, resource, plain.code);
    if (withCard) await unposted(deps, tx, data, resource, `card_refused:${withCard.code}`);
    posted = plain.value;
  }
  await tx
    .update(hrQuestions)
    .set({ conversationId: posted.conversationId, messageId: posted.messageId })
    .where(eq(hrQuestions.id, q.id));
};

// ── The 24 h escalation (07.20-12: D-05, D-27, PD-22, PD-27) ─────────────────────────────────────────────────────

/** An escalated `unclosed_day` question still open, and its person (null when there is nothing left to tell). */
async function escalatedQuestion(
  tx: Tx,
  data: TimeNotifyData,
): Promise<{
  id: string;
  day: string;
  escalatedAt: string;
  person: NonNullable<Awaited<ReturnType<typeof loadTimePerson>>>;
} | null> {
  if (!data.questionId) return null;
  const [q] = await tx.select().from(hrQuestions).where(eq(hrQuestions.id, data.questionId)).limit(1);
  if (q?.kind !== "unclosed_day" || q.status !== "open" || q.escalatedAt === null) return null;
  if (!q.personId || !q.day) return null;
  const person = await loadTimePerson(tx, q.personId);
  return person ? { id: q.id, day: q.day, escalatedAt: q.escalatedAt, person } : null;
}

/**
 * D-05, D-27, PD-22: asks the workers channel whether the person is around, with the one presence sentence (handle
 * and display name from the directory, by the stable user id), as the HR agent kept a member there. Returns whether
 * it went out; a refusal is audited `hr.time_unposted` with its code.
 */
async function askTeam(
  deps: TimeNotifyDeps,
  tx: Tx,
  data: TimeNotifyData,
  p: { questionId: string; userId: string; agentId: string; workersId: string | null },
): Promise<boolean> {
  const resource = { type: "hr_question", id: p.questionId };
  if (!p.workersId) {
    await unposted(deps, tx, data, resource, "no_workers_channel");
    return false;
  }
  const member = (await loadDirectory(tx)).users.get(p.userId);
  if (!member) {
    await unposted(deps, tx, data, resource, "no_member");
    return false;
  }
  let body: string;
  try {
    body = presenceText(member.handle, member.displayName);
  } catch {
    await unposted(deps, tx, data, resource, "invalid_handle");
    return false;
  }
  const workersId = p.workersId;
  const posted = await tryPost(tx, async (sp) => {
    const conv = await requireWorkersChannel(sp, workersId);
    await ensureWorkersMember(sp, deps.core, conv, p.agentId);
    await deps.core.chatAgent.postAgentMessageIn(sp, {
      agentId: p.agentId,
      conversationId: conv.id,
      threadRootId: null,
      body,
      idempotencyKey: `hr:presence:${p.questionId}`,
    });
  });
  if (posted.ok) return true;
  await unposted(
    deps,
    tx,
    data,
    resource,
    posted.code === "not_a_channel" ? posted.code : `post_refused:${posted.code}`,
  );
  return false;
}

/**
 * PD-22, PD-27: tells the managers an unclosed day is still open. The person and the day only where every reader is an
 * HR manager (`summaryAudience`); a fixed pointer otherwise. `askedTeam`: the workers channel was asked.
 */
async function tellManagersUnclosed(
  deps: TimeNotifyDeps,
  tx: Tx,
  data: TimeNotifyData,
  p: { questionId: string; day: string; displayName: string; agentId: string | null; askedTeam: boolean },
): Promise<void> {
  const resource = { type: "hr_question", id: p.questionId };
  const agentId = p.agentId;
  if (!agentId) return unposted(deps, tx, data, resource, "no_agent");
  const posted = await tryPost(tx, async (sp) => {
    const target = await managersConversation(deps.core, deps.perms, sp, { agentId });
    if ("code" in target) return target.code;
    const audience = await summaryAudience(sp, deps.perms, target.conversationId);
    await deps.core.chatAgent.postAgentMessageIn(sp, {
      agentId,
      conversationId: target.conversationId,
      threadRootId: null,
      body:
        audience === "anyone"
          ? UNCLOSED_POINTER_TEXT
          : managersUnclosedText(p.displayName, p.day, p.askedTeam),
      idempotencyKey: `hr:managers_unclosed:${p.questionId}`,
    });
    return null;
  });
  if (!posted.ok) return unposted(deps, tx, data, resource, `post_refused:${posted.code}`);
  if (posted.value) return unposted(deps, tx, data, resource, posted.value);
}

/**
 * D-05: the presence question in the workers channel, then the managers' notice saying whether it went out. LO-09:
 * decided again first, for the day the tick escalated on (the person may have clocked in, come online or asked for
 * that day off since); when they no longer may be missing only the managers are told.
 */
const presence: StepHandler = async (deps, tx, data) => {
  const q = await escalatedQuestion(tx, data);
  if (!q) return;
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  const userId = q.person.userId;
  const stillMissing =
    userId !== null &&
    (await mayBeMissing(tx, { id: q.person.id, userId }, localDateOf(q.escalatedAt, q.person.zone), () =>
      deps.online.onlineUserIds(data.organizationId).catch(() => null),
    ));
  const askedTeam =
    agentId !== null && userId !== null && stillMissing
      ? await askTeam(deps, tx, data, {
          questionId: q.id,
          userId,
          agentId,
          workersId: settings?.workersConversationId ?? null,
        })
      : false;
  await tellManagersUnclosed(deps, tx, data, {
    questionId: q.id,
    day: q.day,
    displayName: q.person.displayName,
    agentId,
    askedTeam,
  });
};

/** D-05: the managers' notice alone (the person clocked in today, is online, on leave or it is not a working day). */
const managersUnclosed: StepHandler = async (deps, tx, data) => {
  const q = await escalatedQuestion(tx, data);
  if (!q) return;
  const settings = await readHrSettingsRow(tx);
  await tellManagersUnclosed(deps, tx, data, {
    questionId: q.id,
    day: q.day,
    displayName: q.person.displayName,
    agentId: await liveHrAgentId(tx, settings?.agentId ?? null),
    askedTeam: false,
  });
};

// ── The managers' morning digest (07.20-15: D-03, D-24, PD-21, PD-27) ────────────────────────────────────────────

/**
 * D-03, D-24, PD-27: the day's time notices, recomputed for the day the tick marked (`time_digest_on`, at the check
 * time), posted as ONE message where the managers read: every notice (at most 30 lines) where every reader is an HR
 * manager, how many otherwise. Idempotency key `hr:digest:<orgDate>`: a re-sent job posts nothing new.
 */
const anomalyDigest: StepHandler = async (deps, tx, data) => {
  const settings = await readHrSettingsRow(tx);
  if (!settings?.timeDigestOn) return;
  const orgDate = settings.timeDigestOn;
  const resource = { type: "hr_settings", id: settings.id };
  const digest = await dailyDigest(
    tx,
    settings,
    new Date(localTimeToInstant(orgDate, settings.timeCheckTime, settings.timeZone)),
  );
  if (digest.items.length === 0) return;
  const agentId = await liveHrAgentId(tx, settings.agentId);
  if (!agentId) return unposted(deps, tx, data, resource, "no_agent");
  const posted = await tryPost(tx, async (sp) => {
    const target = await managersConversation(deps.core, deps.perms, sp, { agentId });
    if ("code" in target) return target.code;
    const audience = await summaryAudience(sp, deps.perms, target.conversationId);
    await deps.core.chatAgent.postAgentMessageIn(sp, {
      agentId,
      conversationId: target.conversationId,
      threadRootId: null,
      body:
        audience === "anyone"
          ? digestCountText(digest.items.length)
          : digestText(
              digest.date,
              digest.items.map((item) => digestLineText(item, digest.rules)),
            ),
      idempotencyKey: `hr:digest:${orgDate}`,
    });
    return null;
  });
  if (!posted.ok) return unposted(deps, tx, data, resource, `post_refused:${posted.code}`);
  if (posted.value) return unposted(deps, tx, data, resource, posted.value);
};

/**
 * D-41, PD-13: asks the managers to set a group's missing vacation allowance, with the question's fixed sentence (the
 * group's name is configuration, so it is the same for every audience). Only while the question is open and not yet
 * posted; the question keeps the post's ids (idempotency key `hr:absence_policy:<questionId>`).
 */
const absencePolicy: StepHandler = async (deps, tx, data) => {
  if (!data.questionId) return;
  const [q] = await tx.select().from(hrQuestions).where(eq(hrQuestions.id, data.questionId)).limit(1);
  if (q?.kind !== "absence_policy" || q.status !== "open" || q.messageId !== null) return;
  const resource = { type: "hr_question", id: q.id };
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  if (!agentId) return unposted(deps, tx, data, resource, "no_agent");
  const posted = await tryPost(tx, async (sp) => {
    const target = await managersConversation(deps.core, deps.perms, sp, { agentId });
    if ("code" in target) return target;
    const msg = await deps.core.chatAgent.postAgentMessageIn(sp, {
      agentId,
      conversationId: target.conversationId,
      threadRootId: null,
      body: q.text,
      idempotencyKey: `hr:absence_policy:${q.id}`,
    });
    return { conversationId: target.conversationId, messageId: msg.messageId };
  });
  if (!posted.ok) return unposted(deps, tx, data, resource, `post_refused:${posted.code}`);
  if ("code" in posted.value) return unposted(deps, tx, data, resource, posted.value.code);
  await tx
    .update(hrQuestions)
    .set({ conversationId: posted.value.conversationId, messageId: posted.value.messageId })
    .where(eq(hrQuestions.id, q.id));
};

// ── The month's agenda (07.21-10: D-03, D-41, D-44, PD-11) ──────────────────────────────────────────────────────

/**
 * D-03, D-41: the chase of one (period, route, person) run. The person's rows are re-read now (a row marked meanwhile
 * drops out; none left, nothing is posted) and listed in ONE message in their own 1:1 DM with the HR agent, never the
 * team (idempotency key `hr:chase:<runId>`).
 */
const chase: StepHandler = async (deps, tx, data) => {
  const run = await loadRun(tx, data.runId, "chase");
  if (!run?.userId || !run.routeId || !run.period) return;
  const items = await unmarkedRows(tx, { upTo: run.period, routeIds: [run.routeId], userId: run.userId });
  if (items.length === 0) return;
  const name = (await loadDirectory(tx)).users.get(run.userId)?.displayName;
  if (!name) return;
  await tellPerson(
    deps,
    tx,
    data,
    {
      resource: { type: "hr_agenda_run", id: run.id },
      userId: run.userId,
      body: chaseText({ name, period: run.period, rows: items.map((i) => i.row) }),
      idempotencyKey: `hr:chase:${run.id}`,
    },
    agendaUnposted,
  );
};

/**
 * D-44: a recipient who has not answered about a paid payout is reminded once, in their own 1:1 DM with the HR agent
 * (key `hr:receipt_reminder:<runId>`). Re-read now: answered meanwhile (received or problem), voided or relinked →
 * nothing. A sentence only: the receipt card itself is 07.21-09's.
 */
const receiptReminder: StepHandler = async (deps, tx, data) => {
  const run = await loadRun(tx, data.runId, "receipt_reminder");
  if (!run?.payoutId || !run.userId || !run.period) return;
  const [due] = await receiptsDue(tx, { period: run.period, payoutId: run.payoutId });
  if (!due || due.userId.toLowerCase() !== run.userId.toLowerCase()) return;
  await tellPerson(
    deps,
    tx,
    data,
    {
      resource: { type: "hr_agenda_run", id: run.id },
      userId: due.userId,
      body: receiptReminderText({ amountMinor: due.amountMinor, currency: due.currency, period: due.period }),
      idempotencyKey: `hr:receipt_reminder:${run.id}`,
    },
    agendaUnposted,
  );
};

/**
 * HRO-05, PD-11: a due raise step becomes ONE turn-less `raise_step.approve` proposal (`createScheduledProposal`), its
 * card where only managers read, else the pointer. Re-checked now: still due (the engine's `dueStepFor`) and no
 * proposal for the same step waiting already (e.g. one the HR agent made in a turn); without a live agent nothing
 * opens and `hr.agenda_unposted { code: "no_agent" }` is audited.
 */
const raiseDue: StepHandler = async (deps, tx, data) => {
  const run = await loadRun(tx, data.runId, "raise_due");
  if (!run?.personId || !run.ruleId || !run.effectiveOn) return;
  const step = { personId: run.personId, ruleId: run.ruleId, effectiveOn: run.effectiveOn };
  if (!(await dueStepFor(tx, step))) return;
  const [waiting] = await tx
    .select({ id: hrProposals.id })
    .from(hrProposals)
    .where(
      and(
        eq(hrProposals.kind, "raise_step.approve"),
        eq(hrProposals.status, "pending"),
        eq(hrProposals.personId, step.personId),
        // Code review WR-05: the HR agent's proposal may type the rule's UUID in upper case (the `uuid` column above
        // compares either way; the payload's text does not).
        sql`lower(${hrProposals.payload} ->> 'ruleId') = lower(${step.ruleId})`,
        sql`${hrProposals.payload} ->> 'effectiveOn' = ${step.effectiveOn}`,
      ),
    )
    .limit(1);
  if (waiting) return;
  const settings = await readHrSettingsRow(tx);
  const agentId = await liveHrAgentId(tx, settings?.agentId ?? null);
  if (!agentId) return agendaUnposted(deps, tx, data, { type: "hr_agenda_run", id: run.id }, "no_agent");
  await createScheduledProposal(
    tx,
    { core: deps.core, perms: deps.perms, approvals: deps.approvals },
    { change: { kind: "raise_step.approve", ...step }, agentId, pointer: RAISE_WAITING_TEXT },
  );
};

/** PD-21: the handler of each step; a step without one is ignored (its producer ships with it). */
const STEPS: Partial<Record<TimeNotifyStep, StepHandler>> = {
  correction_review: correctionReview,
  time_corrected: timeCorrected,
  absence_review: absenceReview,
  absence_decided: absenceDecided,
  unclosed_day: unclosedDay,
  presence,
  managers_unclosed: managersUnclosed,
  anomaly_digest: anomalyDigest,
  absence_policy: absencePolicy,
  chase,
  receipt_reminder: receiptReminder,
  raise_due: raiseDue,
};

/** The `hr.time_notify` job (see the file comment): ids only in, everything re-read inside the tenant. */
export async function runTimeNotify(deps: TimeNotifyDeps, data: TimeNotifyData): Promise<void> {
  const handler = STEPS[data.step];
  if (!handler) return;
  await deps.core.db.withTenant({ organizationId: data.organizationId, userId: null }, (tx) =>
    handler(deps, tx, data),
  );
}
