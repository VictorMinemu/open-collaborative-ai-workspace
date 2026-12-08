import { z } from "zod";
import { Id, IsoDateTime } from "../common";

/**
 * Phase 07.20 (D-20, ADR-0055): the clock and time vocabulary. The server derives the state and the day's totals from
 * append-only events (`at` is the server clock, PD-03); the browser only displays them and never reports a duration.
 * Instants are ISO date-times; days are `YYYY-MM-DD` in the person's zone; minutes are `floor(seconds / 60)` once per
 * day. `schemas.ts` imports the time scalars from here, so this module never imports values from `schemas.ts`.
 */

// Kept local: `schemas.ts` imports from this module, so importing its `IsoDate` back would be a cycle.
const IsoDate = z.iso.date();

// ── Constants ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** PD-04: an open session older than this is unclosed (the person clocks in today and fixes that day apart). */
export const HR_OPEN_SESSION_MAX_HOURS = 16;

/** The organization's time settings before a manager changes them (D-24, PD-30). */
export const HR_TIME_DEFAULTS = {
  timeCheckTime: "09:00",
  breakTypes: ["Break", "Meal", "Personal"],
  minWorkedMinutes: 240,
  weeklyDeviationPercent: 15,
  longDayMinutes: 720,
  longBreakMinutes: 120,
} as const;

/** PD-16: a person in no group works Mon–Fri, 8 h a day. */
export const HR_DEFAULT_SCHEDULE = { workDays: [1, 2, 3, 4, 5], dailyMinutes: 480 } as const;

// ── Enums ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A tap a person makes. */
export const HrClockAction = z.enum(["clock_in", "break_start", "break_end", "clock_out"]);
export type HrClockAction = z.infer<typeof HrClockAction>;

/** A stored event: a tap, or a `void` marker a correction appends to remove another event (PD-08). */
export const HrTimeEventKind = z.enum(["clock_in", "break_start", "break_end", "clock_out", "void"]);
export type HrTimeEventKind = z.infer<typeof HrTimeEventKind>;

export const HrTimeSource = z.enum(["sidebar", "panel", "agent", "correction"]);
export type HrTimeSource = z.infer<typeof HrTimeSource>;

export const HrClockStatus = z.enum(["off", "working", "on_break"]);
export type HrClockStatus = z.infer<typeof HrClockStatus>;

export const HrCorrectionVia = z.enum(["panel", "agent", "job"]);
export type HrCorrectionVia = z.infer<typeof HrCorrectionVia>;

/** PD-08: `pending → applied | rejected | cancelled`. */
export const HrCorrectionStatus = z.enum(["pending", "applied", "rejected", "cancelled"]);
export type HrCorrectionStatus = z.infer<typeof HrCorrectionStatus>;

/** PD-09: who decides a pending correction next. */
export const HrCorrectionStep = z.enum(["person", "manager"]);
export type HrCorrectionStep = z.infer<typeof HrCorrectionStep>;

/** D-24: the time anomalies; `HrAnomalyCode` appends them in this order. */
export const HrTimeAnomalyCode = z.enum([
  "no_entry",
  "unclosed_day",
  "long_day",
  "long_break",
  "hours_over",
  "hours_under",
  "invalid_sequence",
]);
export type HrTimeAnomalyCode = z.infer<typeof HrTimeAnomalyCode>;

// ── Scalars ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** PD-30: a break type label (one of the organization's, at most six). */
export const HrBreakType = z.string().trim().min(1).max(24);
export type HrBreakType = z.infer<typeof HrBreakType>;

/** ISO weekdays (1 = Monday … 7 = Sunday), unique and ascending, at least one. */
export const HrWorkDays = z
  .array(z.number().int().min(1).max(7))
  .min(1)
  .max(7)
  .refine((days) => days.every((d, i) => i === 0 || d > (days[i - 1] ?? 0)), {
    message: "work days must be unique and ascending",
  });
export type HrWorkDays = z.infer<typeof HrWorkDays>;

export const HrDailyMinutes = z.number().int().min(1).max(1440);
export type HrDailyMinutes = z.infer<typeof HrDailyMinutes>;

export const HrWeeklyMinutes = z.number().int().min(60).max(6000);
export type HrWeeklyMinutes = z.infer<typeof HrWeeklyMinutes>;

/** PD-06: a tap's idempotency key, chosen by the client; a retry with the same key answers the current state. */
export const HrClientKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "must be 8-64 letters, digits, _ or -");
export type HrClientKey = z.infer<typeof HrClientKey>;

const Seconds = z.number().int().min(0).max(604_800);

// ── Events and the derived day (D-20, PD-03) ───────────────────────────────────────────────────────────────────────

/** What derivation needs of one stored event. `breakType` only on `break_start`, `voids` only on `void`. */
export const HrTimeEventFact = z.strictObject({
  id: Id,
  kind: HrTimeEventKind,
  at: IsoDateTime,
  breakType: HrBreakType.nullable(),
  voids: Id.nullable(),
});
export type HrTimeEventFact = z.infer<typeof HrTimeEventFact>;

/**
 * One day derived from its events. `since` is the instant of the last valid event (the current state's start),
 * `openSince` the clock-in of the open session (null when off), `invalid` true when any event was ignored because the
 * state did not allow it.
 */
export const HrDayDerived = z.strictObject({
  status: HrClockStatus,
  since: IsoDateTime.nullable(),
  sessions: z.number().int().min(0),
  workedSeconds: Seconds,
  breakSeconds: Seconds,
  longestBreakSeconds: Seconds,
  firstIn: IsoDateTime.nullable(),
  lastOut: IsoDateTime.nullable(),
  closed: z.boolean(),
  invalid: z.boolean(),
  openSince: IsoDateTime.nullable(),
});
export type HrDayDerived = z.infer<typeof HrDayDerived>;

/** The compact day the engine and the anomaly rules read (minutes floored once per day). */
export const HrTimeDay = z.strictObject({
  date: IsoDate,
  workedMinutes: z.number().int().min(0).max(2880),
  breakMinutes: z.number().int().min(0).max(2880),
  longestBreakMinutes: z.number().int().min(0).max(2880),
  closed: z.boolean(),
  invalid: z.boolean(),
});
export type HrTimeDay = z.infer<typeof HrTimeDay>;

const TRANSITIONS: Record<HrClockStatus, Partial<Record<HrClockAction, HrClockStatus>>> = {
  off: { clock_in: "working" },
  working: { break_start: "on_break", clock_out: "off" },
  on_break: { break_end: "working", clock_out: "off" },
};

const ALLOWED: Record<HrClockStatus, readonly HrClockAction[]> = {
  off: ["clock_in"],
  working: ["break_start", "clock_out"],
  on_break: ["break_end", "clock_out"],
};

/** The taps the state allows, in the order the control shows them (D-02). */
export function allowedClockActions(status: HrClockStatus): readonly HrClockAction[] {
  return ALLOWED[status];
}

/** The state after a tap, or null when the state does not allow it. */
export function nextClockStatus(status: HrClockStatus, action: HrClockAction): HrClockStatus | null {
  return TRANSITIONS[status][action] ?? null;
}

/**
 * D-20, PD-03: reduce a day's events to its state and totals. Voided events are dropped first, the rest sorted by
 * `(at, id)` and walked through `off → working ⇄ on_break → off`; a clock-out during a break closes the break at the
 * same instant. An event the state does not allow is ignored and flags `invalid`; nothing ever throws. An open session
 * counts to `opts.now` when given, else to the day's last event.
 */
export function deriveDay(events: readonly HrTimeEventFact[], opts: { now?: string } = {}): HrDayDerived {
  const voided = new Set<string>();
  for (const e of events) if (e.kind === "void" && e.voids !== null) voided.add(e.voids);
  let invalid = false;
  const walk: { e: HrTimeEventFact; t: number }[] = [];
  for (const e of events) {
    if (e.kind === "void" || voided.has(e.id)) continue;
    const t = Date.parse(e.at);
    if (Number.isNaN(t)) {
      invalid = true;
      continue;
    }
    walk.push({ e, t });
  }
  walk.sort((a, b) => a.t - b.t || (a.e.id < b.e.id ? -1 : a.e.id > b.e.id ? 1 : 0));

  let status: HrClockStatus = "off";
  let since: string | null = null;
  let sessions = 0;
  let workedMs = 0;
  let breakMs = 0;
  let longestMs = 0;
  let firstIn: string | null = null;
  let lastOut: string | null = null;
  let openSince: string | null = null;
  let segmentStart = 0;
  const closeBreak = (t: number) => {
    const b = Math.max(0, t - segmentStart);
    breakMs += b;
    longestMs = Math.max(longestMs, b);
  };

  for (const { e, t } of walk) {
    const action = e.kind as HrClockAction;
    const next = nextClockStatus(status, action);
    if (next === null) {
      invalid = true;
      continue;
    }
    if (action === "clock_in") {
      sessions += 1;
      firstIn ??= e.at;
      openSince = e.at;
    } else if (status === "working") {
      workedMs += Math.max(0, t - segmentStart);
    } else {
      closeBreak(t);
    }
    if (action === "clock_out") {
      lastOut = e.at;
      openSince = null;
    }
    segmentStart = t;
    status = next;
    since = e.at;
  }

  if (status !== "off") {
    const last = walk.length ? (walk[walk.length - 1]?.t ?? segmentStart) : segmentStart;
    const nowMs = opts.now === undefined ? Number.NaN : Date.parse(opts.now);
    const end = Number.isNaN(nowMs) ? last : nowMs;
    if (status === "working") workedMs += Math.max(0, end - segmentStart);
    else closeBreak(end);
  }

  return {
    status,
    since,
    sessions,
    workedSeconds: Math.floor(workedMs / 1000),
    breakSeconds: Math.floor(breakMs / 1000),
    longestBreakSeconds: Math.floor(longestMs / 1000),
    firstIn,
    lastOut,
    closed: status === "off" && sessions > 0,
    invalid,
    openSince,
  };
}

/** The engine-facing day: minutes are `floor(seconds / 60)`, once per day (PD-03). */
export function toTimeDay(date: string, derived: HrDayDerived): HrTimeDay {
  return {
    date,
    workedMinutes: Math.floor(derived.workedSeconds / 60),
    breakMinutes: Math.floor(derived.breakSeconds / 60),
    longestBreakMinutes: Math.floor(derived.longestBreakSeconds / 60),
    closed: derived.closed,
    invalid: derived.invalid,
  };
}

/** `"8 h 05 min"`, `"8 h"`, `"45 min"`. */
export function formatMinutes(minutes: number): string {
  const sign = minutes < 0 ? "-" : "";
  const m = Math.abs(Math.trunc(minutes));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h === 0) return `${sign}${rest} min`;
  return rest === 0 ? `${sign}${h} h` : `${sign}${h} h ${String(rest).padStart(2, "0")} min`;
}

// ── Clock DTOs (D-02, D-34, PD-06) ─────────────────────────────────────────────────────────────────────────────────

/**
 * `POST /hr/clock`: one tap. The person comes from the session, never the body; the instant is the server's (PD-03),
 * so the body carries no time beyond `clientAt` (metadata) and no duration. `breakType` only with `break_start`.
 */
export const HrClockRequest = z
  .strictObject({
    action: HrClockAction,
    breakType: HrBreakType.optional(),
    clientKey: HrClientKey,
    clientAt: IsoDateTime.optional(),
    source: z.enum(["sidebar", "panel"]).optional(),
  })
  .refine((r) => r.breakType === undefined || r.action === "break_start", {
    message: "a break type goes only with break_start",
    path: ["breakType"],
  });
export type HrClockRequest = z.infer<typeof HrClockRequest>;

/** Why the clock is not offered (PD-26: the control renders nothing then). */
export const HrClockUnavailableReason = z.enum(["no_record", "inactive", "not_set_up"]);
export type HrClockUnavailableReason = z.infer<typeof HrClockUnavailableReason>;

/**
 * `GET|POST /hr/clock`: the caller's clock as the server derives it. An open session past PD-04's limit reads `off`
 * with `unclosed`, so the person clocks in today and fixes that day apart. The client runs a display-only timer from
 * `since` and the `serverNow` offset.
 */
export const HrClockView = z.discriminatedUnion("available", [
  z.strictObject({ available: z.literal(false), reason: HrClockUnavailableReason }),
  z.strictObject({
    available: z.literal(true),
    reason: z.null(),
    status: HrClockStatus,
    since: IsoDateTime.nullable(),
    day: z.strictObject({
      date: IsoDate,
      workedSeconds: Seconds,
      breakSeconds: Seconds,
      firstIn: IsoDateTime.nullable(),
      lastOut: IsoDateTime.nullable(),
    }),
    serverNow: IsoDateTime,
    breakTypes: z.array(HrBreakType).max(6),
    unclosed: z.strictObject({ date: IsoDate }).nullable(),
  }),
]);
export type HrClockView = z.infer<typeof HrClockView>;

/** `hr.clock_updated` on `user:<userId>`: ids only; the device refetches its clock. */
export const HrClockUpdatedEvent = z.strictObject({ personId: Id });
export type HrClockUpdatedEvent = z.infer<typeof HrClockUpdatedEvent>;

/** One stored event as the person and managers see it (`voided` when a later void marker names it). */
export const HrTimeEvent = z.strictObject({
  id: Id,
  kind: HrTimeEventKind,
  at: IsoDateTime,
  localDate: IsoDate,
  breakType: HrBreakType.nullable(),
  source: HrTimeSource,
  voids: Id.nullable(),
  voided: z.boolean(),
  correctionId: Id.nullable(),
});
export type HrTimeEvent = z.infer<typeof HrTimeEvent>;
