import { addDays, deriveDay, HR_OPEN_SESSION_MAX_HOURS, isScheduledDay } from "@ocw/contracts";
import { hrAbsences, hrPeople, hrQuestions, hrSettings, hrTimeEvents, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gte, isNotNull, isNull, like, lte, notInArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { OnlineSet } from "../realtime";
import { policyQuestionRef } from "./absence-policies";
import { liveHrAgentId } from "./access";
import { agendaPass } from "./agenda";
import { loadClockDays } from "./clock";
import { queueMonthTails } from "./reconcile";
import { dailyDigest, unsetVacationPolicies } from "./time-digest";
import { loadTimeFacts } from "./time-load";
import { absencePolicyText, unclosedDayText } from "./time-text";
import { localDateOf, localNow, localTimeOf, personZone } from "./time-zone";

/**
 * Phase 07.20 (D-04, D-05, D-26, D-27, PD-04, PD-21 … PD-23; ADR-0055): `hr.time_tick`, every 15 minutes (once across
 * replicas). It reads the organizations with HR settings through `app.due_hr_time_orgs` (SECURITY DEFINER, ids only)
 * and handles each in its own user-less tenant transaction; one organization's failure is logged with the error name
 * only and never stops the others. Per organization:
 *
 * 0. Review CR-01: the tails of confirmed months whose cutoff fell before their last day are sent to reconciliation
 *    once the month is over (`queueMonthTails`), with or without an HR agent. The passes below need a live agent.
 * 1. The morning check: for every active person with an account whose local time (their zone, else the
 *    organization's) has reached the organization's `time_check_time`, each day of the last week up to their yesterday
 *    whose session is still open (PD-04: a session of yesterday under 16 h old is still live, a night shift) becomes
 *    ONE `unclosed_day` question (unique per person and day, so a later tick adds nothing) and ONE
 *    `hr.time_notify { step: "unclosed_day" }` job queued in the same transaction. The job posts the sentence and the
 *    one-press card (`time-notify.ts`).
 * 2. The escalation: an open `unclosed_day` question asked 24 h ago or more and never escalated is first re-derived
 *    (a day closed meanwhile is answered and escalates nothing, PD-23). Otherwise `escalated_at` is set, once, in the
 *    same transaction as ONE job: `presence` when the person may be missing (today is a scheduled working day in their
 *    zone, not a holiday of their calendar, no approved absence covers it, no clock-in today and not in the online set;
 *    that step asks the workers channel and then tells the managers), else `managers_unclosed` (the managers only). An
 *    online set that cannot be read counts as "maybe around": the team is never asked on a guess (T-07.20-12-06).
 * 3. The daily pass (07.20-15, D-03, D-24): once per organization-local day after the check time, guarded by
 *    `hr_settings.time_digest_on`, ONE `anomaly_digest` job when yesterday (and, on Mondays, last week) has something
 *    to tell the managers (`time-digest.ts`), and ONE `absence_policy` question per group whose vacation allowance is
 *    not set (D-41: asked, never guessed).
 * 4. Phase 07.21 (D-03, D-23, D-40, D-41, D-44, PD-11): the month's agenda (`agenda.ts`, `agendaPass`), after the
 *    passes above in the same transaction: the chase to the responsible people only, the receipt reminders to the
 *    recipients only and the due raise steps proposed to the managers, each once. Without an HR agent it posts nothing
 *    and says so once per period; the tails above still settle.
 */

/** How many organizations one tick handles (the rest, least recently ticked first, go next quarter hour; ME-05). */
const TICK_BATCH = 500;
/** How many questions one organization escalates per tick (the rest wait for the next quarter hour). */
const ESCALATE_BATCH = 500;
/** How many past local days the morning check looks at. */
const LOOKBACK_DAYS = 7;
const OPEN_MAX_MS = HR_OPEN_SESSION_MAX_HOURS * 3_600_000;
/** PD-23: an unanswered question escalates after a day. */
const ESCALATE_AFTER_MS = 24 * 3_600_000;

export interface HrTimeTickDeps {
  /** The organization online set (the realtime module's): presence is asked only about someone not online. */
  online: Pick<OnlineSet, "onlineUserIds">;
}

export interface HrTimeTickResult {
  /** Organizations `due_hr_time_orgs` listed. */
  due: number;
  /** Unclosed-day questions asked. */
  asked: number;
  /** Unclosed-day questions escalated. */
  escalated: number;
  /** Morning digests queued (07.20-15). */
  digests: number;
  /** Missing-allowance questions opened (07.20-15). */
  policyQuestions: number;
  /** Confirmed months whose days after the cutoff were sent to reconciliation (review CR-01). */
  tails: number;
  /** 07.21: agenda runs created (chases, receipt reminders, raise proposals). */
  agenda: number;
  /** Organizations whose tick threw (logged, retried next quarter hour). */
  failed: number;
}

type TickCore = Pick<Core, "db" | "jobs" | "audit" | "log">;
type SettingsRow = typeof hrSettings.$inferSelect;
interface TickPerson {
  id: string;
  userId: string;
  displayName: string;
  zone: string;
  endDate: string | null;
}

/** The morning check of one person (see the file comment); returns how many questions were asked. */
async function checkPerson(
  core: TickCore,
  tx: Tx,
  p: { person: TickPerson; settings: SettingsRow; agentId: string | null; now: Date },
): Promise<number> {
  const { person, settings, now } = p;
  const local = localNow(person.zone, now);
  if (local.time < settings.timeCheckTime) return 0;
  if (person.endDate !== null && person.endDate < local.date) return 0;
  const yesterday = addDays(local.date, -1);
  const days = await loadClockDays(tx, person.id, addDays(local.date, -LOOKBACK_DAYS), yesterday);
  const nowIso = now.toISOString();
  const { organizationId } = tenantOf(tx);
  let asked = 0;
  for (const [date, facts] of days) {
    const day = deriveDay(facts, { now: nowIso });
    if (day.status === "off" || day.openSince === null) continue;
    // PD-04: yesterday's session under 16 h old is still live (a 22:00 → 06:00 shift).
    if (date === yesterday && now.getTime() - Date.parse(day.openSince) <= OPEN_MAX_MS) continue;
    const [question] = await tx
      .insert(hrQuestions)
      .values({
        organizationId,
        kind: "unclosed_day",
        personId: person.id,
        targetUserId: person.userId,
        askedByAgentId: p.agentId,
        day: date,
        text: unclosedDayText({
          displayName: person.displayName,
          date,
          clockIn: localTimeOf(day.openSince, person.zone),
        }),
        // The tick's instant: the 24 h escalation counts from the check that asked.
        createdAt: nowIso,
      })
      .onConflictDoNothing()
      .returning({ id: hrQuestions.id });
    if (!question) continue;
    await core.jobs.sendInTx(tx, "hr.time_notify", {
      organizationId,
      step: "unclosed_day",
      questionId: question.id,
      correctionId: null,
      absenceId: null,
    });
    asked++;
  }
  return asked;
}

/**
 * D-05, T-07.20-12-06: whether the team may be asked about `person` on their local day `today`: a scheduled working
 * day of theirs that is not a holiday of their calendar and that no approved absence covers, nor a request still
 * waiting for a manager (LO-09: asking the team would hint at it), with no clock-in that day and not online. The tick
 * decides with it and the `presence` post decides again right before it goes out (`time-notify.ts`).
 */
export async function mayBeMissing(
  tx: Tx,
  person: Pick<TickPerson, "id" | "userId">,
  today: string,
  onlineIds: () => Promise<Set<string> | null>,
): Promise<boolean> {
  const facts = await loadTimeFacts(tx, {
    personIds: [person.id],
    from: today,
    to: today,
    cutoff: addDays(today, -1),
    terms: new Map(),
  });
  const pt = facts.people.get(person.id);
  if (!pt || !isScheduledDay(pt.schedule, today)) return false;
  if (pt.calendarId !== null && (facts.holidays.get(pt.calendarId) ?? []).includes(today)) return false;
  if (pt.absenceDays.length > 0) return false;
  const [requested] = await tx
    .select({ id: hrAbsences.id })
    .from(hrAbsences)
    .where(
      and(
        eq(hrAbsences.personId, person.id),
        eq(hrAbsences.status, "requested"),
        lte(hrAbsences.fromDate, today),
        gte(hrAbsences.toDate, today),
      ),
    )
    .limit(1);
  if (requested) return false;
  const [clockIn] = await tx
    .select({ id: hrTimeEvents.id })
    .from(hrTimeEvents)
    .where(
      and(
        eq(hrTimeEvents.personId, person.id),
        eq(hrTimeEvents.localDate, today),
        eq(hrTimeEvents.kind, "clock_in"),
      ),
    )
    .limit(1);
  if (clockIn) return false;
  const online = await onlineIds();
  return online !== null && !online.has(person.userId);
}

/** The escalation pass (see the file comment); returns how many questions were escalated. */
async function escalate(
  core: TickCore,
  tx: Tx,
  p: { people: ReadonlyMap<string, TickPerson>; now: Date; onlineIds: () => Promise<Set<string> | null> },
): Promise<number> {
  const due = await tx
    .select({ id: hrQuestions.id, personId: hrQuestions.personId, day: hrQuestions.day })
    .from(hrQuestions)
    .where(
      and(
        eq(hrQuestions.kind, "unclosed_day"),
        eq(hrQuestions.status, "open"),
        isNull(hrQuestions.escalatedAt),
        lte(hrQuestions.createdAt, new Date(p.now.getTime() - ESCALATE_AFTER_MS).toISOString()),
      ),
    )
    .orderBy(hrQuestions.createdAt, hrQuestions.id)
    .limit(ESCALATE_BATCH);
  const { organizationId } = tenantOf(tx);
  let escalated = 0;
  for (const q of due) {
    if (!q.personId || !q.day) continue;
    // Someone who left or lost their account: nobody to look for (the question stays for the managers' panel).
    const person = p.people.get(q.personId);
    if (!person) continue;
    // PD-23: re-derived first; a day closed meanwhile is answered and escalates nothing.
    const facts = (await loadClockDays(tx, person.id, q.day, q.day)).get(q.day) ?? [];
    const day = deriveDay(facts);
    if (day.closed && !day.invalid) {
      await tx
        .update(hrQuestions)
        .set({ status: "answered", closedAt: sql`now()` })
        .where(eq(hrQuestions.id, q.id));
      continue;
    }
    const presence = await mayBeMissing(tx, person, localDateOf(p.now, person.zone), p.onlineIds);
    await tx
      .update(hrQuestions)
      .set({ escalatedAt: p.now.toISOString() })
      .where(and(eq(hrQuestions.id, q.id), isNull(hrQuestions.escalatedAt)));
    await core.jobs.sendInTx(tx, "hr.time_notify", {
      organizationId,
      step: presence ? "presence" : "managers_unclosed",
      questionId: q.id,
      correctionId: null,
      absenceId: null,
    });
    escalated++;
  }
  return escalated;
}

/** Review ME-05: the due marker `app.due_hr_time_orgs` orders by (the database clock, the same on every replica). */
async function markTicked(tx: Tx, settingsId: string): Promise<void> {
  await tx.update(hrSettings).set({ timeTickedAt: sql`now()` }).where(eq(hrSettings.id, settingsId));
}

/** One organization's quarter hour (see the file comment), in its own user-less tenant transaction. */
export async function tickHrTimeOrg(
  core: TickCore,
  deps: HrTimeTickDeps,
  organizationId: string,
  now: Date,
): Promise<{
  asked: number;
  escalated: number;
  digests: number;
  policyQuestions: number;
  tails: number;
  agenda: number;
}> {
  // Read once per organization and only when someone may be missing; unreadable = "maybe around".
  let online: Promise<Set<string> | null> | null = null;
  const onlineIds = () => {
    online ??= deps.online.onlineUserIds(organizationId).catch(() => null);
    return online;
  };
  return core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    // The settings row lock serializes two ticks of one organization (several replicas, a late tick).
    const [settings] = await tx.select().from(hrSettings).limit(1).for("update");
    const none = { asked: 0, escalated: 0, digests: 0, policyQuestions: 0, tails: 0, agenda: 0 };
    if (!settings) return none;
    // Review ME-05: this organization moves to the back of `due_hr_time_orgs`.
    await markTicked(tx, settings.id);
    // Review CR-01: pay never waits for the HR agent; the tails of confirmed months settle with or without it.
    const tails = await queueMonthTails(core, tx, settings.timeZone, now);
    if (!settings.agentId) {
      // 07.21 (PD-11): the agenda still notices what it would post, and says once per period that it could not.
      const agenda = await agendaPass(core, tx, { settings, agentId: null, now });
      return { ...none, tails, agenda: agenda.runs };
    }
    const agentId = await liveHrAgentId(tx, settings.agentId);
    const rows = await tx
      .select({
        id: hrPeople.id,
        userId: hrPeople.userId,
        displayName: hrPeople.displayName,
        timeZone: hrPeople.timeZone,
        endDate: hrPeople.endDate,
      })
      .from(hrPeople)
      .where(and(eq(hrPeople.status, "active"), isNotNull(hrPeople.userId)))
      .orderBy(hrPeople.id);
    const people = new Map<string, TickPerson>();
    for (const row of rows) {
      if (row.userId === null) continue;
      people.set(row.id, {
        id: row.id,
        userId: row.userId,
        displayName: row.displayName,
        zone: personZone(row, settings),
        endDate: row.endDate,
      });
    }
    let asked = 0;
    for (const person of people.values())
      asked += await checkPerson(core, tx, { person, settings, agentId, now });
    const escalated = await escalate(core, tx, { people, now, onlineIds });
    const daily = agentId
      ? await dailyPass(core, tx, { settings, agentId, now })
      : { digests: 0, policyQuestions: 0 };
    // 07.21 (D-40): after the 07.20 passes, in the same transaction and under the same settings row lock.
    const agenda = await agendaPass(core, tx, { settings, agentId, now });
    return { asked, escalated, ...daily, tails, agenda: agenda.runs };
  });
}

/**
 * 07.20-15 (D-41, PD-13): ONE open `absence_policy` question per live group with active people whose vacation
 * allowance is not set (ref `vacation:<groupId>`, unique while open, so a later day adds nothing) and ONE
 * `absence_policy` post per new question. A question whose group is covered meanwhile by any path (its own row, the
 * organization's fallback, archived, nobody active) is answered here; `PUT /hr/absence-policies` answers it at once.
 */
async function askMissingAllowances(
  core: TickCore,
  tx: Tx,
  p: { agentId: string; now: Date },
): Promise<number> {
  const { organizationId } = tenantOf(tx);
  const unset = await unsetVacationPolicies(tx);
  const refs = unset.map((u) => policyQuestionRef("vacation", u.groupId));
  await tx
    .update(hrQuestions)
    .set({ status: "answered", closedAt: sql`now()` })
    .where(
      and(
        eq(hrQuestions.kind, "absence_policy"),
        eq(hrQuestions.status, "open"),
        like(hrQuestions.ref, "vacation:%"),
        refs.length > 0 ? notInArray(hrQuestions.ref, refs) : undefined,
      ),
    );
  let asked = 0;
  for (const u of unset) {
    const [question] = await tx
      .insert(hrQuestions)
      .values({
        organizationId,
        kind: "absence_policy",
        askedByAgentId: p.agentId,
        ref: policyQuestionRef("vacation", u.groupId),
        text: absencePolicyText(u.groupName),
        createdAt: p.now.toISOString(),
      })
      .onConflictDoNothing()
      .returning({ id: hrQuestions.id });
    if (!question) continue;
    await core.jobs.sendInTx(tx, "hr.time_notify", {
      organizationId,
      step: "absence_policy",
      questionId: question.id,
      correctionId: null,
      absenceId: null,
    });
    asked++;
  }
  return asked;
}

/**
 * 07.20-15 (D-03, D-24, D-41, PD-21, PD-27): the daily pass, once per organization-local day after the check time.
 * `time_digest_on` is set to the organization's today in the same transaction (under the settings row lock), so a
 * later tick, a second replica or a clock running behind never runs it twice. ONE `anomaly_digest` job is queued only
 * when the day has something to tell; then the missing allowances are asked. Skipped while the organization has no
 * live HR agent (nothing marked, so it runs once the agent is back).
 */
async function dailyPass(
  core: TickCore,
  tx: Tx,
  p: { settings: SettingsRow; agentId: string; now: Date },
): Promise<{ digests: number; policyQuestions: number }> {
  const { settings, now } = p;
  const local = localNow(settings.timeZone, now);
  const done = settings.timeDigestOn !== null && settings.timeDigestOn >= local.date;
  if (local.time < settings.timeCheckTime || done) return { digests: 0, policyQuestions: 0 };
  await tx.update(hrSettings).set({ timeDigestOn: local.date }).where(eq(hrSettings.id, settings.id));
  const { organizationId } = tenantOf(tx);
  const digest = await dailyDigest(tx, settings, now);
  if (digest.items.length > 0) {
    await core.jobs.sendInTx(tx, "hr.time_notify", {
      organizationId,
      step: "anomaly_digest",
      questionId: null,
      correctionId: null,
      absenceId: null,
    });
  }
  const policyQuestions = await askMissingAllowances(core, tx, { agentId: p.agentId, now });
  return { digests: digest.items.length > 0 ? 1 : 0, policyQuestions };
}

/**
 * One quarter hour of the time follow-up across organizations (ids only, `due_hr_time_orgs`). Safe twice in the same
 * quarter hour and on several replicas: the settings row lock, the unique question per person and day and the
 * once-only `escalated_at` keep one question, one post and one escalation.
 */
export async function tickHrTime(
  core: TickCore,
  deps: HrTimeTickDeps,
  now: Date = new Date(),
): Promise<HrTimeTickResult> {
  const due = await core.db.pool.query<{ organization_id: string }>(
    "select organization_id from app.due_hr_time_orgs($1)",
    [TICK_BATCH],
  );
  const out: HrTimeTickResult = {
    due: due.rows.length,
    asked: 0,
    escalated: 0,
    digests: 0,
    policyQuestions: 0,
    tails: 0,
    agenda: 0,
    failed: 0,
  };
  for (const row of due.rows) {
    try {
      const r = await tickHrTimeOrg(core, deps, row.organization_id, now);
      out.asked += r.asked;
      out.escalated += r.escalated;
      out.digests += r.digests;
      out.policyQuestions += r.policyQuestions;
      out.tails += r.tails;
      out.agenda += r.agenda;
    } catch (err) {
      out.failed++;
      core.log.warn(
        { organizationId: row.organization_id, err: { name: (err as Error)?.name } },
        "hr time tick failed",
      );
      // ME-05: a failing organization (its transaction rolled back) still moves to the back, never holding a slot.
      await core.db
        .withTenant({ organizationId: row.organization_id, userId: null }, async (tx) => {
          const [s] = await tx.select({ id: hrSettings.id }).from(hrSettings).limit(1);
          if (s) await markTicked(tx, s.id);
        })
        .catch(() => undefined);
    }
  }
  return out;
}
