import {
  addDays,
  type HrClockAction,
  type HrCorrectionEventInput,
  type HrCorrectionVia,
  type HrDaySummary,
  type HrMyTimeDay,
  type HrTimeCorrection,
  type HrTimeEventKind,
  type HrTimeSource,
  isoWeekday,
} from "@ocw/contracts";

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
  return new Intl.DateTimeFormat("en-GB", {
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
  e.nextDay ? `${e.time} (next day)` : e.time;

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
