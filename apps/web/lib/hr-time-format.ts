import {
  addDays,
  formatHalves,
  formatMinutes,
  HR_BUILTIN_ABSENCE_TYPES,
  type HrAbsenceStatus,
  type HrAbsenceType,
  type HrClockAction,
  type HrCorrectionEventInput,
  type HrCorrectionVia,
  type HrDaySummary,
  type HrMyTimeDay,
  type HrTimeAnomalyCode,
  type HrTimeCell,
  type HrTimeCorrection,
  type HrTimeEventKind,
  type HrTimeSource,
  isoWeekday,
  mayWithdrawCorrection,
} from "@ocw/contracts";
import { clockFormat, wallTimeText } from "./clock";

/**
 * 07.20-11 (D-21, D-33, PD-25): the words of My time, the day sheet and the correction dialog. Calendar days are the
 * person's own strings (integer date math through contracts, never a `Date` shifted by the device's zone); instants are
 * shown in the person's zone the API sent. Nothing here adds minutes or counts days that go back to the server: the
 * totals are the API's, and the change lines use the same words as the API's cards (`time-text.ts`).
 */

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const parts = (date: string) => {
  const [y, m, d] = date.split("-");
  return { y: y ?? "", m: MONTHS[Number(m) - 1] ?? m ?? "", d: Number(d) };
};

/** `2026-11-30` → `Mon 30 Nov`. */
export function dayShort(date: string): string {
  const { m, d } = parts(date);
  return `${WEEKDAYS[isoWeekday(date) - 1] ?? ""} ${d} ${m}`;
}

/** The week starting on `start`: `30 Nov – 6 Dec 2026`, `28 Dec 2026 – 3 Jan 2027` across a year. */
export function weekRangeLabel(start: string): string {
  const a = parts(start);
  const b = parts(addDays(start, 6));
  return a.y === b.y ? `${a.d} ${a.m} – ${b.d} ${b.m} ${b.y}` : `${a.d} ${a.m} ${a.y} – ${b.d} ${b.m} ${b.y}`;
}

const KIND: Record<HrTimeEventKind, string> = {
  clock_in: "In",
  break_start: "Break start",
  break_end: "Break end",
  clock_out: "Out",
  void: "Removed",
};

/** `In`, `Break start`, `Out` (the same words as the API's change lines). */
export function clockKindLabel(kind: HrTimeEventKind): string {
  return KIND[kind];
}

const ADD_LABEL: Record<HrClockAction, string> = {
  clock_in: "Add clock-in",
  break_start: "Add break start",
  break_end: "Add break end",
  clock_out: "Add clock-out",
};

/** The label of a time field that adds a tap (`Add clock-out`). */
export function addLabel(kind: HrClockAction): string {
  return ADD_LABEL[kind];
}

const SOURCE: Record<HrTimeSource, string> = {
  sidebar: "Sidebar",
  panel: "Panel",
  agent: "HR agent",
  correction: "Correction",
};

/** Where a tap came from: `Sidebar`, `Panel`, `HR agent`, `Correction`. */
export function sourceLabel(source: HrTimeSource): string {
  return SOURCE[source];
}

const VIA: Record<HrCorrectionVia, string> = {
  panel: "from the panel",
  agent: "via the HR agent",
  job: "by the daily check",
};

/** How a correction came in: `from the panel`, `via the HR agent`, `by the daily check`. */
export function viaText(via: HrCorrectionVia): string {
  return VIA[via];
}

/** `09:15` of an instant in `timeZone` (the person's). */
export function timeIn(at: string, timeZone: string): string {
  return clockFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(new Date(at));
}

/** The calendar day of an instant in `timeZone`, as `YYYY-MM-DD`. */
export function dateIn(at: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone,
  }).format(new Date(at));
}

/** `1 Dec 09:15` of an instant in `timeZone`. */
export function dateTimeShort(at: string, timeZone: string): string {
  const { m, d } = parts(dateIn(at, timeZone));
  return `${d} ${m} ${timeIn(at, timeZone)}`;
}

const timeOf = (e: { time: string; nextDay?: boolean | undefined }) =>
  e.nextDay ? `${wallTimeText(e.time)} (next day)` : wallTimeText(e.time);

/**
 * A correction's change, one line per event, in the API's words (`time-text.ts`): a voided event paired with an added
 * one of the same kind reads `In: 09:20 → 08:55`; a voided event alone `In: 09:20 → removed`; an added event alone
 * `Out: none → 18:00`.
 */
export function correctionLines(c: {
  before: Pick<HrDaySummary, "events">;
  change: {
    add: readonly (Pick<HrCorrectionEventInput, "kind" | "time"> & { nextDay?: boolean | undefined })[];
    voidIds: readonly string[];
  };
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
    const match = adds[i];
    if (match) {
      used.add(i);
      lines.push(`${KIND[old.kind]}: ${timeOf(old)} → ${timeOf(match)}`);
    } else {
      lines.push(`${KIND[old.kind]}: ${timeOf(old)} → removed`);
    }
  }
  adds.forEach((a, i) => {
    if (!used.has(i)) lines.push(`${KIND[a.kind]}: none → ${timeOf(a)}`);
  });
  return lines;
}

const ERRORS: Record<string, string> = {
  future_time: "One of the times is still in the future. Use a time that has passed.",
  correction_invalid:
    "The day would be out of order this way (for example, a clock-out before the clock-in). Check the times.",
  not_on_day: "This day changed meanwhile. Close this and open it again to see the latest entries.",
  unknown_break_type: "That break type no longer exists. Ask an HR manager.",
  correction_closed: "This request was already decided.",
  own_correction: "Another HR manager has to decide your own correction.",
  no_record: "You don't have an HR record yet. Ask an HR manager.",
};

/** The API's refusal of a correction in words (the server's message for anything else). */
export function correctionErrorText(code: string, fallback: string): string {
  return ERRORS[code] ?? fallback;
}

export type DayTag = "missing_out" | "open" | "corrected" | "requested";

const TAG: Record<DayTag, string> = {
  missing_out: "Missing out",
  open: "Open",
  corrected: "Corrected",
  requested: "Fix requested",
};

/** A day's tag, always in words beside its colour. */
export function tagLabel(tag: DayTag): string {
  return TAG[tag];
}

/**
 * A week day's tags from the server's facts only: an open day the API lists as unclosed reads `Missing out`, any other
 * open day `Open`; a day with a pending correction `Fix requested`, one with a correction tap `Corrected`.
 */
export function dayTags(
  day: HrMyTimeDay,
  ctx: {
    today: string;
    unclosed: readonly string[];
    corrected: ReadonlySet<string>;
    requested: ReadonlySet<string>;
  },
): DayTag[] {
  const tags: DayTag[] = [];
  if (day.open) tags.push(ctx.unclosed.includes(day.date) ? "missing_out" : "open");
  if (ctx.requested.has(day.date)) tags.push("requested");
  else if (ctx.corrected.has(day.date)) tags.push("corrected");
  return tags;
}

/**
 * ME-01: whether the viewer may withdraw a pending correction (the API decides with the same rule); while the viewer
 * is unknown only a proposal nobody asked for (the daily check's) is offered.
 */
export function canWithdraw(c: HrTimeCorrection, viewerId: string | null): boolean {
  return viewerId === null
    ? c.requestedBy.userId === null
    : mayWithdrawCorrection(c.requestedBy.userId, viewerId);
}

/** Where a correction stands, for the person (`own`) or a manager. */
export function correctionStatusText(c: HrTimeCorrection, mode: "own" | "manager"): string {
  switch (c.status) {
    case "pending":
      if (c.step === "manager") return "Waiting for an HR manager";
      return mode === "own" ? "Waiting for you to confirm" : "Waiting for the person to confirm";
    case "applied":
      return "Applied";
    case "rejected":
      return "Rejected";
    case "cancelled":
      return "Cancelled";
  }
}

// ── Time off (07.20-13: D-28, D-29, D-33, D-41, PD-25) ─────────────────────────────────────────────────────────────

/**
 * A range of calendar days in the API's words (`time-text.ts`): `Mon 3 Mar 2031`, `Mon 3 – Wed 5 Mar 2031`,
 * `Mon 31 Mar – Wed 2 Apr 2031`, `Wed 31 Dec 2031 – Fri 2 Jan 2032`.
 */
export function rangeLabel(from: string, to: string): string {
  const year = (d: string) => d.slice(0, 4);
  if (from === to) return `${dayShort(from)} ${year(from)}`;
  if (year(from) !== year(to)) return `${dayShort(from)} ${year(from)} – ${dayShort(to)} ${year(to)}`;
  if (from.slice(5, 7) !== to.slice(5, 7)) return `${dayShort(from)} – ${dayShort(to)} ${year(to)}`;
  const [weekday, day] = dayShort(from).split(" ");
  return `${weekday} ${day} – ${dayShort(to)} ${year(to)}`;
}

/** A range without the year: `Tue 4 Mar`, `Tue 4 Mar – Thu 6 Mar`. */
export function shortRangeLabel(from: string, to: string): string {
  return from === to ? dayShort(from) : `${dayShort(from)} – ${dayShort(to)}`;
}

/** The server's half days as working days: `3 working days`, `1 working day`, `half a working day`. */
export function workingDaysText(halves: number): string {
  if (halves === 1) return "half a working day";
  return `${halves / 2} working ${Math.abs(halves) === 2 ? "day" : "days"}`;
}

/** A balance's remaining half days in words: `22 days left`, `half a day left`, `2 days over the allowance`. */
export function leftText(halves: number): string {
  if (halves < 0) return `${formatHalves(-halves)} over the allowance`;
  return `${formatHalves(halves)} left`;
}

/** The dialog's summary after the request (the server's number): `19 left after this`. */
export function leftAfterText(halves: number): string {
  if (halves === 1) return "half a day left after this";
  if (halves < 0) return `${formatHalves(-halves)} over your allowance after this`;
  return `${halves / 2} left after this`;
}

const ABSENCE_STATUS: Record<HrAbsenceStatus, string> = {
  proposed: "Waiting for you to confirm",
  requested: "Waiting for approval",
  approved: "Approved",
  rejected: "Not approved",
  cancelled: "Cancelled",
};

/** Where a time-off request stands, in words (never colour only). */
export function absenceStatusText(status: HrAbsenceStatus): string {
  return ABSENCE_STATUS[status];
}

/** A type's label: the organization's live list first, then the built-ins, else the key itself. */
export function absenceTypeLabel(
  key: string,
  types: readonly Pick<HrAbsenceType, "key" | "label">[],
): string {
  return (
    types.find((t) => t.key === key)?.label ??
    HR_BUILTIN_ABSENCE_TYPES.find((t) => t.key === key)?.label ??
    key
  );
}

const ABSENCE_ERRORS: Record<string, string> = {
  absence_overlap:
    "You already have time off on some of those days. Change the dates or cancel the other request.",
  no_working_days: "Those dates have no working day for you. Pick days you normally work.",
  unknown_absence_type: "That type of time off is no longer available. Choose another one.",
  absence_closed: "This request was already decided.",
  absence_pending: "This request is still waiting. Reject it instead of cancelling it.",
  manager_only: "Only an HR manager can do this. Ask one of them.",
  own_absence: "Another HR manager has to decide your own time off.",
  no_record: "You don't have an HR record yet. Ask an HR manager.",
  absence_not_found: "This request no longer exists. Reload the page.",
};

/** The API's refusal of a time-off action in words (the server's message for anything else). */
export function absenceErrorText(code: string, fallback: string): string {
  return ABSENCE_ERRORS[code] ?? fallback;
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** `2031-03` → `March 2031`. */
export function monthLabel(period: string): string {
  return `${MONTH_NAMES[Number(period.slice(5, 7)) - 1] ?? period.slice(5, 7)} ${period.slice(0, 4)}`;
}

// ── The team week (07.20-16: D-33, PD-25) ──────────────────────────────────────────────────────────────────────────

/** `2026-11-30` → `Week of 30 Nov 2026`. */
export function weekOfLabel(start: string): string {
  const { y, m, d } = parts(start);
  return `Week of ${d} ${m} ${y}`;
}

const ANOMALY: Record<HrTimeAnomalyCode, string> = {
  no_entry: "No entry",
  unclosed_day: "Missing out",
  long_day: "Long day",
  long_break: "Long break",
  hours_over: "Over hours",
  hours_under: "Under hours",
  invalid_sequence: "Taps out of order",
};

/** A time anomaly as a visible tag: `No entry`, `Long day`, `Under hours`. */
export function anomalyLabel(code: HrTimeAnomalyCode): string {
  return ANOMALY[code];
}

/** Anomalies a cell's state already says (`no_entry`, `missing_out`), so their tag is not repeated. */
export const STATE_ANOMALIES: ReadonlySet<HrTimeAnomalyCode> = new Set(["no_entry", "unclosed_day"]);

/** A cell's time off in words: `Vacation`, `Vacation, half day, waiting for approval`. */
export function leaveText(leave: NonNullable<HrTimeCell["leave"]>): string {
  return `${leave.label}${leave.half ? ", half day" : ""}${leave.status === "requested" ? ", waiting for approval" : ""}`;
}

/**
 * A week cell's accessible name, everything its colour and tags show, in words:
 * `Ana Ruiz, Tue 1 Dec: 4 h 12 min, missing clock-out`. Minutes are the server's.
 */
export function weekCellName(name: string, cell: HrTimeCell): string {
  const hours = formatMinutes(cell.workedMinutes ?? 0);
  const said: string[] = [];
  switch (cell.state) {
    case "worked":
      said.push(hours);
      break;
    case "missing_out":
      said.push(hours, "missing clock-out");
      break;
    case "working_now":
      said.push(`${hours} so far`, "working now");
      break;
    case "on_break_now":
      said.push(`${hours} so far`, "on a break now");
      break;
    case "no_entry":
      said.push("no entry");
      break;
    case "leave":
      if (cell.leave) said.push(leaveText(cell.leave));
      break;
    case "holiday":
      said.push(`Holiday: ${cell.holiday ?? ""}`);
      break;
    case "off":
      said.push(cell.expectedMinutes > 0 ? "nothing recorded" : "day off");
      break;
    case "future":
      said.push("not yet");
      break;
  }
  for (const a of cell.anomalies) if (!STATE_ANOMALIES.has(a)) said.push(ANOMALY[a].toLowerCase());
  if (cell.leave && cell.state !== "leave") said.push(leaveText(cell.leave));
  if (cell.holiday && cell.state !== "holiday") said.push(`Holiday: ${cell.holiday}`);
  if (cell.corrected) said.push("corrected");
  if (cell.review) said.push("fix waiting for review");
  return `${name}, ${dayShort(cell.date)}: ${said.join(", ")}`;
}
