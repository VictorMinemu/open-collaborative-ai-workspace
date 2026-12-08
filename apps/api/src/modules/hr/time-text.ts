import {
  type HrClockAction,
  type HrCorrectionEventInput,
  type HrCorrectionVia,
  type HrDaySummary,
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
