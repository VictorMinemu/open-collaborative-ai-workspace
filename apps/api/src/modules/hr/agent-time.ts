import {
  addDays,
  dayAnomalies,
  formatHalves,
  formatMinutes,
  HR_TOOL_LIMITS,
  HR_TOOL_SENTENCES,
  type HrAbsenceStatus,
  type HrAbsencesBody,
  type HrBalance,
  type HrDaySummary,
  type HrMyTime,
  type HrTimeAnomalyCode,
  type HrTimeBody,
  type HrTimeProposal,
  type HrToolAnswer,
  type HrToolRefusal,
  isScheduledDay,
  periodBounds,
} from "@ocw/contracts";
import { hrPeople, type Tx, withSavepoint } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { myAbsences, openAbsenceDecision, proposeAbsence } from "./absences";
import { decideHr, withHrLens } from "./access";
import { databaseNow } from "./clock";
import {
  isOwnPersonId,
  loadTimePerson,
  openCorrectionRequest,
  ownTimePerson,
  type TimePerson,
} from "./corrections";
import { hrApprovals } from "./payouts";
import type { ProposingTurn } from "./proposals";
import { readHrSettingsRow } from "./settings";
import { fitText, periodName } from "./text";
import { dayView, myTime } from "./time-day";
import { loadTimeFacts } from "./time-load";
import { dayLabel, eventLabel, rangeLabel, workingDaysText } from "./time-text";
import { localDateOf } from "./time-zone";

/**
 * Phase 07.20-14 (D-07, D-29, D-32, D-41, PD-27; ADR-0055): what the HR agent answers about the clock and time off.
 * `ocw_hr_time` and `ocw_hr_absences` are read as the turn's human: their own person through RLS, anyone else only by
 * an HR manager under the lens (`withHrLens`, re-decided inside). Personal data is answered only in a 1:1 DM whose one
 * human is the asker (`asker.dm`, decided by the route); everywhere else the answer is `personal_dm_only`.
 *
 * Every number comes from the 06/09/10 services (`dayView`, `myTime`, `loadTimeFacts`, `myAbsences`); durations are
 * written by `formatMinutes` and half days by `formatHalves` / `workingDaysText`, so the model never adds up hours or
 * days (D-07). The month's anomalies are the contract's own `dayAnomalies`, the function the engine applies.
 *
 * `propose` (RD-08, PD-09 … PD-11) handles the three `HrTimeProposal` kinds `agent-service.ts` parsed: every write is a
 * card a person decides, posted in the turn's own conversation (the asker's 1:1 DM) in reply to their message.
 * - `time.correct` of the asker's own day: `openCorrectionRequest` at the person's step (only they confirm; a
 *   pay-relevant day then moves to a manager who is not them). Any member with an HR person may ask.
 * - `time.correct` naming someone else: an HR manager's, under the lens, at the manager's step for that manager.
 * - `absence.request`: only the asker's own (`proposeAbsence`, an `hr.absence_request` card they confirm).
 * - `absence.decide`: an HR manager's second `hr.absence_decide` card (`openAbsenceDecision`), never on their own time
 *   off.
 * Each entry point runs in a savepoint, so a refusal leaves nothing behind, and its error becomes the fixed refusal.
 */

/** Who asks, as the route decided it (the shape of `HrAsker` in `agent-service.ts`). */
export interface TimeAsker {
  userId: string;
  dm: boolean;
  conversationId?: string;
}

export const no = (code: HrToolRefusal): HrToolAnswer => ({
  ok: false,
  code,
  sentence: HR_TOOL_SENTENCES[code],
});
const ok = (text: string): HrToolAnswer => ({
  ok: true,
  text: text.slice(0, HR_TOOL_LIMITS.textMaxChars),
  personal: true,
});

const yearOf = (date: string) => date.slice(0, 4);
const fullDay = (date: string) => `${dayLabel(date)} ${yearOf(date)}`;

/** How many dates a list names before "and N more". */
const DATES_SHOWN = 5;

function datesList(dates: readonly string[]): string {
  const shown = dates.slice(0, DATES_SHOWN).map(dayLabel).join(", ");
  return dates.length > DATES_SHOWN ? `${shown} and ${dates.length - DATES_SHOWN} more` : shown;
}

/** One day as a sentence: `Tue 17 Nov 2026: in 09:02, out 18:00, breaks 30 min, worked 8 h 28 min.` */
export function dayLineText(date: string, s: HrDaySummary, today: boolean): string {
  const label = fullDay(date);
  const breaks = `breaks ${formatMinutes(s.breakMinutes)}`;
  const worked = formatMinutes(s.workedMinutes);
  switch (s.state) {
    case "empty":
      return `${label}: no clock entries.`;
    case "invalid":
      return `${label}: the clock entries are out of order; worked ${worked} as they stand.`;
    case "open":
      return today
        ? `${label}: in ${s.firstIn ?? "?"}, still clocked in, ${breaks}, worked ${worked} so far.`
        : `${label}: in ${s.firstIn ?? "?"}, no clock-out, ${breaks}, worked ${worked}.`;
    case "closed":
      return `${label}: in ${s.firstIn ?? "?"}, out ${s.lastOut ?? "?"}, ${breaks}, worked ${worked}.`;
  }
}

/** `Mon 16 Nov: 7 h 30 min of 8 h`, `Sat 21 Nov: day off`, `Wed 18 Nov: 0 min of 8 h, no clock-out`. */
function weekDayText(d: HrMyTime["week"]["days"][number], today: string): string {
  const open = d.open && !d.closed ? (d.date === today ? ", still clocked in" : ", no clock-out") : "";
  if (!d.scheduled) {
    return d.workedMinutes === 0 && !d.open
      ? `- ${dayLabel(d.date)}: day off`
      : `- ${dayLabel(d.date)}: ${formatMinutes(d.workedMinutes)} on a day off${open}`;
  }
  return `- ${dayLabel(d.date)}: ${formatMinutes(d.workedMinutes)} of ${formatMinutes(d.expectedMinutes)}${open}`;
}

function weekText(name: string, t: HrMyTime): string[] {
  const today = t.today.date;
  return [
    `Week of ${fullDay(t.week.start)} for ${name}:`,
    ...t.week.days.map((d) => weekDayText(d, today)),
    `Total ${formatMinutes(t.week.workedMinutes)} of ${formatMinutes(t.week.expectedMinutes)} expected.`,
  ];
}

const ANOMALY_WORDS: Partial<Record<HrTimeAnomalyCode, string>> = {
  no_entry: "No clock entry",
  long_day: "A day over the long-day limit",
  long_break: "A break over the long-break limit",
  invalid_sequence: "Clock entries out of order",
};

/**
 * The month's clock for one person, from the first day the clock counts (the period, `clock_from`, the start date)
 * to the person-local yesterday: worked days and time, the days without a clock-out, and the days `dayAnomalies` flags
 * (covered days, holidays and approved time off, are never "no entry").
 */
async function monthText(tx: Tx, person: TimePerson, period: string): Promise<string> {
  const { first, last } = periodBounds(period);
  const settings = await readHrSettingsRow(tx);
  const [row] = await tx
    .select({ startDate: hrPeople.startDate })
    .from(hrPeople)
    .where(eq(hrPeople.id, person.id))
    .limit(1);
  let start = first;
  if (settings?.clockFrom && settings.clockFrom > start) start = settings.clockFrom;
  if (row?.startDate && row.startDate > start) start = row.startDate;
  const yesterday = addDays(localDateOf(await databaseNow(tx), person.zone), -1);
  const cutoff = yesterday < last ? yesterday : last;
  const head = `${periodName(period)} for ${person.displayName}`;
  if (cutoff < start) return `${head}: no day of it has been counted yet.`;

  const facts = await loadTimeFacts(tx, {
    personIds: [person.id],
    from: start,
    to: cutoff,
    cutoff,
    terms: new Map(),
  });
  const pt = facts.people.get(person.id);
  const days = new Map((pt?.days ?? []).map((d) => [d.date, d]));
  const holidays = new Set(pt?.calendarId ? (facts.holidays.get(pt.calendarId) ?? []) : []);
  const absent = new Map((pt?.absenceDays ?? []).map((d) => [d.date, d]));
  const flagged = new Map<HrTimeAnomalyCode, string[]>();
  for (let date = start; date <= cutoff; date = addDays(date, 1)) {
    const away = absent.get(date);
    const codes = dayAnomalies({
      day: days.get(date) ?? null,
      scheduled: pt ? isScheduledDay(pt.schedule, date) : false,
      coveredHalves: holidays.has(date) ? 2 : away ? (away.half ? 1 : 2) : 0,
      rules: facts.rules,
    });
    for (const code of codes) flagged.set(code, [...(flagged.get(code) ?? []), date]);
  }
  const workedDays = [...days.values()].filter((d) => d.workedMinutes > 0);
  const workedMinutes = workedDays.reduce((sum, d) => sum + d.workedMinutes, 0);
  const unclosed = [...days.values()].filter((d) => !d.closed).map((d) => d.date);
  const lines = [
    `${head}, counted to ${dayLabel(cutoff)}:`,
    `Worked ${workedDays.length} ${workedDays.length === 1 ? "day" : "days"}, ${formatMinutes(workedMinutes)} in total.`,
    unclosed.length > 0 ? `Days without a clock-out: ${datesList(unclosed)}.` : "Every day is clocked out.",
  ];
  const attention: string[] = [];
  for (const [code, words] of Object.entries(ANOMALY_WORDS) as [HrTimeAnomalyCode, string][]) {
    const dates = flagged.get(code) ?? [];
    if (dates.length === 0) continue;
    const span =
      code === "no_entry" ? ` on ${dates.length} working ${dates.length === 1 ? "day" : "days"}` : "";
    attention.push(`${words}${span}: ${datesList(dates)}.`);
  }
  lines.push(...(attention.length > 0 ? attention : ["Nothing else needs attention."]));
  return lines.join("\n");
}

/** One day for `ocw_hr_time { date }`: the sentence, then the live entries with the ids a correction names. */
async function dayText(tx: Tx, person: TimePerson, date: string): Promise<string> {
  const view = await dayView(tx, person, date, { canCorrect: false });
  const today = localDateOf(await databaseNow(tx), person.zone);
  const lines = [
    `Clock of ${person.displayName} (${view.timeZone}):`,
    dayLineText(date, view.summary, date === today),
  ];
  if (view.summary.events.length > 0) {
    const entries = view.summary.events.map(
      (e) => `${eventLabel(e.kind)} ${e.time}${e.nextDay ? " (next day)" : ""} = ${e.id}`,
    );
    lines.push(`Entries (ids for a correction): ${entries.join("; ")}.`);
  }
  const pending = view.corrections.filter((c) => c.status === "pending").length;
  if (pending > 0)
    lines.push(`${pending} ${pending === 1 ? "correction waits" : "corrections wait"} for a decision.`);
  return lines.join("\n");
}

/** `ocw_hr_time` without a day, week or month: today, this week and the recent days left open. */
async function todayText(tx: Tx, person: TimePerson): Promise<string> {
  const t = await myTime(tx, person, undefined);
  const lines = [
    `Today, ${dayLineText(t.today.date, t.today, true)}`,
    "",
    ...weekText(person.displayName, t),
  ];
  if (t.unclosed.length > 0) lines.push(`Days without a clock-out: ${datesList(t.unclosed)}.`);
  return lines.join("\n");
}

async function timeText(tx: Tx, person: TimePerson, body: HrTimeBody): Promise<string> {
  if (body.date !== undefined) return dayText(tx, person, body.date);
  if (body.period !== undefined) return monthText(tx, person, body.period);
  if (body.weekOf !== undefined)
    return weekText(person.displayName, await myTime(tx, person, body.weekOf)).join("\n");
  return todayText(tx, person);
}

const STATUS_WORDS: Record<HrAbsenceStatus, string> = {
  proposed: "waiting for confirmation on a card",
  requested: "waiting for an HR manager",
  approved: "approved",
  rejected: "not approved",
  cancelled: "cancelled",
};

/** `Vacation: 19 days left, 2 days requested.` / `Vacation: no allowance set, 3 days taken.` (D-29, D-41). */
export function balanceText(label: string, b: HrBalance): string {
  const requested = b.requestedHalves > 0 ? `, ${formatHalves(b.requestedHalves)} requested` : "";
  if (!b.set) {
    const taken = b.approvedHalves > 0 ? `, ${formatHalves(b.approvedHalves)} taken` : "";
    return `${label}: no allowance set${taken}${requested}.`;
  }
  return `${label}: ${formatHalves(b.remainingHalves)} left${requested}.`;
}

async function absencesText(tx: Tx, person: TimePerson, year: number | undefined): Promise<string> {
  const mine = await myAbsences(tx, person, year);
  const labels = new Map(mine.types.map((t) => [t.key, t.label]));
  const label = (key: string) => labels.get(key) ?? key;
  const head = [
    `Time off in ${mine.year} for ${person.displayName}:`,
    ...mine.balances.map((b) => balanceText(label(b.typeKey), b)),
  ];
  if (mine.absences.length === 0) return [...head, `No time-off requests in ${mine.year}.`].join("\n");
  return fitText(
    [...head, "Requests:"],
    mine.absences.map(
      (a) =>
        `- ${label(a.typeKey)} · ${rangeLabel(a.from, a.to)} · ${workingDaysText(a.workingHalves)} · ${STATUS_WORDS[a.status]}`,
    ),
  );
}

/** What the route adds to a time proposal: the stored turn and whether it read outside content (the card warns). */
export interface TimeProposeContext {
  turn: ProposingTurn;
  tainted: boolean;
}

export interface HrTimeAgent {
  time(tx: Tx, asker: TimeAsker, body: HrTimeBody): Promise<HrToolAnswer>;
  absences(tx: Tx, asker: TimeAsker, body: HrAbsencesBody): Promise<HrToolAnswer>;
  propose(tx: Tx, asker: TimeAsker, proposal: HrTimeProposal, ctx: TimeProposeContext): Promise<HrToolAnswer>;
}

const CONFIRM_CHANGE = "I put the change on a card for you to confirm.";
const CONFIRM_REQUEST = "I put the request on a card for you to confirm.";
const DECIDE = "I put it on a card for you to decide.";

/** A service refusal as the fixed refusal the model reads; null = not a refusal (it propagates). */
export function refusalOf(err: unknown): HrToolRefusal | null {
  if (!(err instanceof HttpError) || err.statusCode >= 500) return null;
  switch (err.code) {
    case "future_time":
    case "correction_invalid":
    case "absence_overlap":
    case "not_pending":
    case "no_account":
    case "manager_only":
      return err.code;
    case "absence_closed":
      return "not_pending";
    // Nobody decides their own time off (another HR manager does).
    case "own_absence":
      return "manager_only";
    case "person_not_found":
    case "absence_not_found":
      return "not_found";
    default:
      // A void of an event not on that day, an unknown type or break type, a range without a working day.
      return "invalid";
  }
}

/** Runs one entry point in a savepoint: its approval on success, else the refusal (and nothing written). */
async function attempt(
  tx: Tx,
  open: (sp: Tx) => Promise<{ approvalId: string }>,
  text: string,
): Promise<HrToolAnswer> {
  try {
    const { approvalId } = await withSavepoint(tx, open, () => true);
    return { ok: true, text, personal: true, approvalId };
  } catch (err) {
    const code = refusalOf(err);
    if (code === null) throw err;
    return no(code);
  }
}

export function createHrTimeAgent(core: Core, perms: PermissionService): HrTimeAgent {
  /**
   * The subject of a read: the asker's own person (no `personId`, or their own), read as them; anyone else only for
   * an HR manager, under the lens. `manager_only` for a member naming someone else; `not_found` for no such person.
   */
  async function asSubject(
    tx: Tx,
    asker: TimeAsker,
    personId: string | undefined,
    read: (person: TimePerson) => Promise<string>,
  ): Promise<HrToolAnswer> {
    if (!asker.dm) return no("personal_dm_only");
    const own = await ownTimePerson(tx, asker.userId);
    if (personId === undefined || isOwnPersonId(personId, own)) {
      if (!own) return no("not_found");
      return ok(await read(own));
    }
    if (!(await decideHr(tx, perms, asker.userId, "hr.manage"))) return no("manager_only");
    return withHrLens(tx, perms, asker.userId, async () => {
      const person = await loadTimePerson(tx, personId);
      if (!person) return no("not_found");
      return ok(await read(person));
    });
  }

  async function propose(
    tx: Tx,
    asker: TimeAsker,
    proposal: HrTimeProposal,
    ctx: TimeProposeContext,
  ): Promise<HrToolAnswer> {
    if (!asker.dm) return no("personal_dm_only");
    const { turn, tainted } = ctx;
    const approvals = hrApprovals(core);
    // The card goes to the turn's own conversation (the asker's 1:1 DM), in reply to the message that asked.
    const card = { conversationId: turn.conversationId, inReplyToMessageId: turn.messageId };
    const by = { requestedByAgentId: turn.agentId, eventId: turn.eventId };
    const isManager = () => decideHr(tx, perms, asker.userId, "hr.manage");

    switch (proposal.kind) {
      case "time.correct": {
        const own = await ownTimePerson(tx, asker.userId);
        const correction = (personId: string, step: "person" | "manager") => ({
          ...by,
          personId,
          date: proposal.date,
          change: { add: proposal.add, voidIds: proposal.voidIds },
          reason: proposal.reason,
          via: "agent" as const,
          step,
          requestedByUserId: asker.userId,
          tainted,
          card,
        });
        if (proposal.personId === undefined || isOwnPersonId(proposal.personId, own)) {
          if (!own) return no("not_found");
          return attempt(
            tx,
            (sp) => openCorrectionRequest(core, approvals, sp, correction(own.id, "person")),
            CONFIRM_CHANGE,
          );
        }
        if (!(await isManager())) return no("manager_only");
        const personId = proposal.personId;
        return withHrLens(tx, perms, asker.userId, () =>
          attempt(
            tx,
            (sp) => openCorrectionRequest(core, approvals, sp, correction(personId, "manager")),
            CONFIRM_CHANGE,
          ),
        );
      }
      case "absence.request": {
        const own = await ownTimePerson(tx, asker.userId);
        if (!own) return no("not_found");
        const { kind: _kind, ...body } = proposal;
        return attempt(
          tx,
          (sp) =>
            proposeAbsence(core, approvals, sp, {
              ...by,
              personId: own.id,
              body,
              requestedByUserId: asker.userId,
              tainted,
              card,
            }),
          CONFIRM_REQUEST,
        );
      }
      case "absence.decide": {
        if (!(await isManager())) return no("manager_only");
        return withHrLens(tx, perms, asker.userId, () =>
          attempt(
            tx,
            (sp) =>
              openAbsenceDecision(core, approvals, sp, {
                ...by,
                absenceId: proposal.absenceId,
                managerUserId: asker.userId,
                card,
              }),
            DECIDE,
          ),
        );
      }
    }
  }

  return {
    propose,
    time: (tx, asker, body) => asSubject(tx, asker, body.personId, (p) => timeText(tx, p, body)),
    absences: (tx, asker, body) => asSubject(tx, asker, body.personId, (p) => absencesText(tx, p, body.year)),
  };
}
