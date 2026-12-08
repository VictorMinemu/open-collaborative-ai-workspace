import {
  formatHalves,
  formatMinutes,
  type HrClockAction,
  type HrCorrectionEventInput,
  type HrCorrectionVia,
  type HrDaySummary,
  type HrTimeAnomalyCode,
  type HrTimeRules,
  isoWeekday,
} from "@ocw/contracts";

/**
 * Phase 07.20 (D-21, PD-21, PD-24, PD-27; ADR-0055): the fixed words of time corrections. A correction's change as
 * before → after per event (the card and the History row), who asked it, and the platform's sentences the
 * `hr.time_notify` job posts. Only the person's own DM sentence names a day; no sentence ever carries a time, a reason
 * or an amount, so nothing personal reaches a conversation someone else may read.
 */

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** `2026-03-03` → `Tue 3 Mar`. */
export function dayLabel(date: string): string {
  const [, m, d] = date.split("-");
  return `${WEEKDAYS[isoWeekday(date) - 1] ?? ""} ${Number(d)} ${MONTHS[Number(m) - 1] ?? m}`;
}

const EVENT_LABEL: Record<HrClockAction, string> = {
  clock_in: "In",
  break_start: "Break start",
  break_end: "Break end",
  clock_out: "Out",
};

/** The label of a tap in a change line (`Out`, `Break start`). */
export function eventLabel(kind: HrClockAction): string {
  return EVENT_LABEL[kind];
}

const timeOf = (e: { time: string; nextDay: boolean }) => (e.nextDay ? `${e.time} (next day)` : e.time);

/**
 * A correction's change, one line per event: a voided event paired with an added one of the same kind reads
 * `In: 09:20 → 08:55`; a voided event alone `In: 09:20 → removed`; an added event alone `Out: none → 18:00`. Voided
 * events are matched against the stored `before` (an id no longer there reads as a removed event of unknown time).
 */
export function correctionLines(c: {
  before: Pick<HrDaySummary, "events">;
  change: { add: readonly HrCorrectionEventInput[]; voidIds: readonly string[] };
}): string[] {
  const adds = c.change.add.map((a) => ({ kind: a.kind, time: a.time, nextDay: a.nextDay ?? false }));
  const used = new Set<number>();
  const lines: string[] = [];
  for (const id of c.change.voidIds) {
    const old = c.before.events.find((e) => e.id === id);
    if (!old) {
      lines.push("An event: removed");
      continue;
    }
    const i = adds.findIndex((a, at) => !used.has(at) && a.kind === old.kind);
    if (i >= 0) {
      used.add(i);
      lines.push(`${eventLabel(old.kind)}: ${timeOf(old)} → ${timeOf(adds[i] as (typeof adds)[number])}`);
    } else {
      lines.push(`${eventLabel(old.kind)}: ${timeOf(old)} → removed`);
    }
  }
  adds.forEach((a, i) => {
    if (!used.has(i)) lines.push(`${eventLabel(a.kind)}: none → ${timeOf(a)}`);
  });
  return lines;
}

/** Who asked a correction and how: `Ana Ruiz, from the panel`, `Ana Ruiz, via the HR agent`, `The daily check`. */
export function requestedByText(label: string, via: HrCorrectionVia): string {
  if (via === "job") return "The daily check";
  return via === "agent" ? `${label}, via the HR agent` : `${label}, from the panel`;
}

/** PD-21: the person's DM after a manager corrected their clock (only the day; never a time or the reason). */
export function timeCorrectedText(date: string): string {
  return `An HR manager corrected your clock for ${dayLabel(date)}. You can see what changed in HR → My time.`;
}

/** PD-27: the pointer posted where someone who is not an HR manager reads the managers' conversation. */
export const CORRECTION_WAITING_TEXT = "A time correction is waiting for an HR manager in HR → Time.";

/** The summary of the card the person confirms. */
export const CORRECTION_CONFIRM_SUMMARY = "Confirm this change to your clock, or open it in HR → My time.";

/** The summary of the card a manager approves. */
export const CORRECTION_REVIEW_SUMMARY = "Approve or reject this time correction, or open it in HR → Time.";

// ── Time off (07.20-09: D-28, PD-21, PD-27) ──────────────────────────────────────────────────────────────────────

/** `Mon 3 Mar 2031`, `Mon 3 – Wed 5 Mar 2031`, `Mon 31 Mar – Wed 2 Apr 2031`, `Wed 31 Dec 2031 – Fri 2 Jan 2032`. */
export function rangeLabel(from: string, to: string): string {
  const year = (d: string) => d.slice(0, 4);
  const month = (d: string) => d.slice(5, 7);
  if (from === to) return `${dayLabel(from)} ${year(from)}`;
  if (year(from) !== year(to)) return `${dayLabel(from)} ${year(from)} – ${dayLabel(to)} ${year(to)}`;
  if (month(from) !== month(to)) return `${dayLabel(from)} – ${dayLabel(to)} ${year(to)}`;
  const [weekday, day] = dayLabel(from).split(" ");
  return `${weekday} ${day} – ${dayLabel(to)} ${year(to)}`;
}

const days = (halves: number) => `${halves / 2}`;

/** Half days as working days: `3 working days`, `1 working day`, `half a working day`. */
export function workingDaysText(halves: number): string {
  if (halves === 1) return "half a working day";
  return `${days(halves)} working ${Math.abs(halves) === 2 ? "day" : "days"}`;
}

/** A balance before → after, in days: `22 → 19 days`, `1.5 → half a day`. */
export function balanceChangeText(beforeHalves: number, afterHalves: number): string {
  return `${days(beforeHalves)} → ${formatHalves(afterHalves)}`;
}

/** How an absence ended, as the person is told. */
export type AbsenceOutcomeWord = "approved" | "rejected" | "cancelled" | "recorded";

/** PD-21: the person's DM after a manager decided, cancelled or recorded their time off (only the dates). */
export function absenceDecidedText(outcome: AbsenceOutcomeWord, from: string, to: string): string {
  const range = rangeLabel(from, to);
  switch (outcome) {
    case "approved":
      return `Your time off for ${range} was approved.`;
    case "rejected":
      return `Your time off for ${range} was not approved. You can ask an HR manager why.`;
    case "cancelled":
      return `Your time off for ${range} was cancelled by an HR manager. You can ask them why.`;
    case "recorded":
      return `An HR manager recorded time off for you: ${range}. You can see it in HR → My time off.`;
  }
}

/** PD-27: the pointer posted where someone who is not an HR manager reads the managers' conversation. */
export const ABSENCE_WAITING_TEXT = "A time-off request is waiting for an HR manager in HR → Absences.";

/** The summary of the card a manager approves. */
export const ABSENCE_REVIEW_SUMMARY = "Approve or reject this time-off request, or open it in HR → Absences.";

/** The summary of the card the person confirms (the HR agent's proposal). */
export const ABSENCE_CONFIRM_SUMMARY =
  "Confirm this time-off request to send it to an HR manager, or open it in HR → My time off.";

// ── The unclosed day (07.20-12: D-26, D-27, PD-22, PD-23, PD-27) ──────────────────────────────────────────────────

/** The first word of a display name (`Ana Ruiz` → `Ana`). */
function firstNameOf(displayName: string): string {
  return displayName.trim().split(/\s+/)[0] ?? "";
}

/**
 * PD-23: the morning sentence in the person's own DM with the HR agent. Only there may a day and a time appear: the
 * day whose clock is still running and its clock-in, in the person's zone.
 */
export function unclosedDayText(p: { displayName: string; date: string; clockIn: string }): string {
  return (
    `Good morning, ${firstNameOf(p.displayName)}. Your clock is still running since ${dayLabel(p.date)}, ` +
    `${p.clockIn}. When did you finish?`
  );
}

/** PD-23: appended to the morning sentence when no clock-out can be proposed (no card then). */
export const UNCLOSED_PICK_TEXT = "Pick the time you finished in HR → My time.";

/** The reason the daily check's correction carries (the card shows it; never a time). */
export const UNCLOSED_REASON = "The clock was still running the next morning";

/**
 * D-05, D-27, PD-22: the ONE sentence the HR agent ever posts in the workers channel. Its only variables are the
 * person's directory handle and display name, both resolved from the stable user id; nothing else (no time, date,
 * hours, pay, absence or reason) can reach that shared channel. D-26's first draft ("@X, are you around? I have no
 * clock-in for you today.") became this third-person form so the team is asked, not the absent person.
 *
 * The handle is checked against the directory's alphabet and the name is flattened to one line with no digit (of any
 * script) and no `@`, so neither can smuggle a number or a second mention into the post; a name left empty reads
 * "this teammate".
 */
export function presenceText(handle: string, displayName: string): string {
  if (!/^[a-z0-9._-]{1,48}$/.test(handle)) throw new RangeError("invalid_handle");
  const name =
    displayName
      .replace(/[\p{Nd}@]/gu, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80)
      .trim() || "this teammate";
  return (
    `Is @${handle} around? I have no clock-in for ${name} today. ` +
    "If you see them, please let them know HR is looking for them."
  );
}

/**
 * PD-22, PD-27: the managers' notice when an unclosed day went unanswered for a day, only where every reader is an HR
 * manager (`summaryAudience`). `askedTeam` adds that the workers channel was asked (true only when that post went
 * out).
 */
export function managersUnclosedText(displayName: string, date: string, askedTeam: boolean): string {
  const first = `${displayName} hasn't fixed the clock-out of ${dayLabel(date)} yet.`;
  return askedTeam ? `${first} I asked in the workers channel if anyone has seen them.` : first;
}

/** PD-27: the pointer posted instead where someone who is not an HR manager reads the managers' conversation. */
export const UNCLOSED_POINTER_TEXT = "A clock-out is still missing. See HR → Time.";

// ── The managers' morning digest (07.20-15: D-03, D-24, PD-21, PD-27) ───────────────────────────────────────────────

/** PD-21: the digest lists at most this many notices; the rest are a pointer to the panel. */
export const DIGEST_MAX_LINES = 30;

/** A display name on one line (no line break can add a fake notice), clipped to 80 characters. */
function oneLineName(displayName: string): string {
  return displayName.replace(/\s+/g, " ").trim().slice(0, 80).trim();
}

/**
 * D-24: last week's hours against the expected, in whole hours and the rounded percent of the difference:
 * `Careful: Ana Ruiz worked 18 % more than expected last week (47 h of 40 h)`.
 */
export function weekDeviationText(
  displayName: string,
  workedMinutes: number,
  expectedMinutes: number,
): string {
  const diff = workedMinutes - expectedMinutes;
  const percent = expectedMinutes > 0 ? Math.round((Math.abs(diff) * 100) / expectedMinutes) : 0;
  const hours = (m: number) => Math.round(m / 60);
  return (
    `Careful: ${oneLineName(displayName)} worked ${percent} % ${diff > 0 ? "more" : "less"} than expected last ` +
    `week (${hours(workedMinutes)} h of ${hours(expectedMinutes)} h)`
  );
}

/**
 * D-24: one notice of the digest. A day's oddity reads `Ana Ruiz — worked over 12 h` (the thresholds are the
 * organization's); a week's reads as `weekDeviationText`.
 */
export function digestLineText(
  item: {
    displayName: string;
    code: HrTimeAnomalyCode;
    workedMinutes?: number;
    expectedMinutes?: number;
  },
  rules: Pick<HrTimeRules, "longDayMinutes" | "longBreakMinutes">,
): string {
  const name = oneLineName(item.displayName);
  switch (item.code) {
    case "hours_over":
    case "hours_under":
      return weekDeviationText(name, item.workedMinutes ?? 0, item.expectedMinutes ?? 0);
    case "no_entry":
      return `${name} — no clock entry on a working day`;
    case "unclosed_day":
      return `${name} — no clock-out`;
    case "long_day":
      return `${name} — worked over ${formatMinutes(rules.longDayMinutes)}`;
    case "long_break":
      return `${name} — break over ${formatMinutes(rules.longBreakMinutes)}`;
    case "invalid_sequence":
      return `${name} — clock entries out of order`;
  }
}

/**
 * PD-21, PD-27: the ONE morning message to a managers' conversation where every reader is a manager: the day, then
 * one list line per notice, at most `DIGEST_MAX_LINES`, and `+n more in HR → Time` for the rest.
 */
export function digestText(date: string, lines: readonly string[]): string {
  const shown = lines.slice(0, DIGEST_MAX_LINES).map((l) => `- ${l}`);
  const more = lines.length - shown.length;
  const tail = more > 0 ? [`+${more} more in HR → Time`] : [];
  return [`Time notices for ${dayLabel(date)}:`, ...shown, ...tail].join("\n");
}

/** PD-27: the digest where someone who is not an HR manager reads: how many notices, never who or what. */
export function digestCountText(count: number): string {
  return `${count} time ${count === 1 ? "notice" : "notices"} yesterday. See HR → Time.`;
}

/**
 * D-41, PD-13: the HR agent asks the managers to set a group's missing vacation allowance (never guessed). The group's
 * name is configuration, not personal data, so the sentence is the same for every audience.
 */
export function absencePolicyText(groupName: string): string {
  return (
    `The vacation allowance for the ${oneLineName(groupName)} group is not set. ` +
    "Please set it in HR → Settings → Time off."
  );
}

/** Every fixed sentence without a variable (pinned by the tests: no time, reason, amount or date). */
export const TIME_NOTICE_TEXTS: readonly string[] = [
  CORRECTION_WAITING_TEXT,
  CORRECTION_CONFIRM_SUMMARY,
  CORRECTION_REVIEW_SUMMARY,
  ABSENCE_WAITING_TEXT,
  ABSENCE_REVIEW_SUMMARY,
  ABSENCE_CONFIRM_SUMMARY,
  UNCLOSED_PICK_TEXT,
  UNCLOSED_POINTER_TEXT,
];
