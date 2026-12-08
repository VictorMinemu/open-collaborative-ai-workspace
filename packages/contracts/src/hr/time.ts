import { z } from "zod";
import { AutomationTimeZone } from "../automations";
import { Id, IsoDateTime } from "../common";
import { isoWeekday } from "./dates";
import type { HrTermsBasis, HrTimePolicy } from "./schemas";

/**
 * Phase 07.20 (D-20, ADR-0055): the clock and time vocabulary. The server derives the state and the day's totals from
 * append-only events (`at` is the server clock, PD-03); the browser only displays them and never reports a duration.
 * Instants are ISO date-times; days are `YYYY-MM-DD` in the person's zone; minutes are `floor(seconds / 60)` once per
 * day. `schemas.ts` imports the time scalars from here, so this module never imports values from `schemas.ts`.
 */

// Kept local (same rules as `schemas.ts`): it imports from this module, so importing these back would be a cycle.
const IsoDate = z.iso.date();
const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be a time like 09:00");
const Name = (max: number) => z.string().trim().min(1).max(max);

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
const Minutes = z.number().int().min(0).max(20_160);
/** The most minutes one clock day may hold (two calendar days); a correction past it is refused (review LO-01). */
export const HR_DAY_MINUTES_MAX = 2880;
const DayMinutes = z.number().int().min(0).max(HR_DAY_MINUTES_MAX);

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
  workedMinutes: DayMinutes,
  breakMinutes: DayMinutes,
  longestBreakMinutes: DayMinutes,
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

/**
 * The engine-facing day: minutes are `floor(seconds / 60)`, once per day (PD-03). Review LO-01: capped at
 * `HR_DAY_MINUTES_MAX`; corrections past it are refused, so only facts written around the API reach the cap, and one
 * such day never fails a whole month's build.
 */
export function toTimeDay(date: string, derived: HrDayDerived): HrTimeDay {
  const minutes = (seconds: number) => Math.min(HR_DAY_MINUTES_MAX, Math.floor(seconds / 60));
  return {
    date,
    workedMinutes: minutes(derived.workedSeconds),
    breakMinutes: minutes(derived.breakSeconds),
    longestBreakMinutes: minutes(derived.longestBreakSeconds),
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

// ── Schedules and anomaly rules (D-23, D-24) ───────────────────────────────────────────────────────────────────────

/** D-23, PD-16: the expected working weekdays and daily minutes (a group's; no group = `HR_DEFAULT_SCHEDULE`). */
export const HrSchedule = z.strictObject({ workDays: HrWorkDays, dailyMinutes: HrDailyMinutes });
export type HrSchedule = z.infer<typeof HrSchedule>;

/** D-24, D-25: the organization's thresholds (defaults in `HR_TIME_DEFAULTS`). */
export const HrTimeRules = z.strictObject({
  /** D-25: a closed day counts as worked under `deduct` from this many minutes. */
  minWorkedMinutes: z.number().int().min(0).max(1440),
  weeklyDeviationPercent: z.number().int().min(1).max(100),
  longDayMinutes: z.number().int().min(60).max(1440),
  longBreakMinutes: z.number().int().min(15).max(1440),
});
export type HrTimeRules = z.infer<typeof HrTimeRules>;

type ScheduleLike = { readonly workDays: readonly number[]; readonly dailyMinutes: number };

/**
 * PD-16: the minutes expected on a scheduled day. Terms that set weekly minutes spread them over the schedule's work
 * days (`round(weekly / count(workDays))`); otherwise the schedule's daily minutes.
 */
export function expectedDailyMinutes(schedule: ScheduleLike, weeklyMinutes: number | null): number {
  const days = schedule.workDays.length;
  if (weeklyMinutes === null || days === 0) return schedule.dailyMinutes;
  return Math.round(weeklyMinutes / days);
}

/** Whether `date` is one of the schedule's working weekdays (holidays and absences are the caller's). */
export function isScheduledDay(schedule: ScheduleLike, date: string): boolean {
  return schedule.workDays.includes(isoWeekday(date));
}

/**
 * D-24: a day's time anomalies, in the contract's order. `day` is null when the day has no valid event at all (the
 * loader's job); `coveredHalves` is how much of the day an approved absence or a holiday covers (2 = the whole day,
 * so no entry is expected). Thresholds are strict: exactly the limit is not flagged.
 */
export function dayAnomalies(input: {
  day: HrTimeDay | null;
  scheduled: boolean;
  coveredHalves: 0 | 1 | 2;
  rules: Pick<HrTimeRules, "longDayMinutes" | "longBreakMinutes">;
}): HrTimeAnomalyCode[] {
  const { day, scheduled, coveredHalves, rules } = input;
  if (day === null) return scheduled && coveredHalves < 2 ? ["no_entry"] : [];
  const out: HrTimeAnomalyCode[] = [];
  if (!day.closed) out.push("unclosed_day");
  if (day.workedMinutes > rules.longDayMinutes) out.push("long_day");
  if (day.longestBreakMinutes > rules.longBreakMinutes) out.push("long_break");
  if (day.invalid) out.push("invalid_sequence");
  return out;
}

/**
 * D-24: a week whose worked minutes deviate from the expected strictly more than the rules' percent, in integers:
 * `|worked − expected| × 100 > expected × percent`.
 */
export function weekDeviation(input: {
  workedMinutes: number;
  expectedMinutes: number;
  rules: Pick<HrTimeRules, "weeklyDeviationPercent">;
}): "hours_over" | "hours_under" | null {
  const { workedMinutes, expectedMinutes, rules } = input;
  const diff = workedMinutes - expectedMinutes;
  if (Math.abs(diff) * 100 <= expectedMinutes * rules.weeklyDeviationPercent) return null;
  return diff > 0 ? "hours_over" : "hours_under";
}

/**
 * D-42, PD-09: a self-correction needs a manager's second step when pay depends on the clock: the effective time
 * policy is `deduct` or the terms are hourly. The SQL function `app.hr_needs_manager` states the same rule.
 */
export function needsManagerApproval(input: {
  timePolicy: HrTimePolicy;
  basis: HrTermsBasis | null;
}): boolean {
  return input.timePolicy === "deduct" || input.basis === "hourly";
}

// ── Corrections (D-21, PD-08 … PD-10) ──────────────────────────────────────────────────────────────────────────────

/**
 * PD-08 (07.20 review ME-01): who may withdraw a pending correction of their own day: the person who asked for it,
 * or anyone's for a proposal no person asked for (the daily check's). A manager's correction of someone's day is never
 * the person's to withdraw. The API decides with it; My time and the day sheet show Cancel only where it holds.
 */
export function mayWithdrawCorrection(requestedByUserId: string | null, userId: string): boolean {
  return requestedByUserId === null || requestedByUserId === userId;
}

/**
 * PD-10: an event to add, as a local wall time on the corrected day (`nextDay` for a shift past midnight). The API
 * converts it in the person's zone and refuses a future instant. `breakType` only with `break_start`.
 */
export const HrCorrectionEventInput = z
  .strictObject({
    kind: HrClockAction,
    time: TimeOfDay,
    nextDay: z.boolean().default(false),
    breakType: HrBreakType.optional(),
  })
  .refine((e) => e.breakType === undefined || e.kind === "break_start", {
    message: "a break type goes only with break_start",
    path: ["breakType"],
  });
export type HrCorrectionEventInput = z.infer<typeof HrCorrectionEventInput>;

const CorrectionReason = Name(300);

const VoidIds = z
  .array(Id)
  .max(16)
  .refine((ids) => new Set(ids.map((i) => i.toLowerCase())).size === ids.length, {
    message: "void ids must be unique",
  });

/**
 * `POST /hr/time/corrections` (D-21): add events and/or void events of one day, with the person's reason. `personId`
 * omitted = the caller's own record. Bounded so a body can never grow a day without limit.
 */
export const HrCorrectionCreate = z
  .strictObject({
    personId: Id.optional(),
    date: IsoDate,
    add: z.array(HrCorrectionEventInput).max(8).default([]),
    voidIds: VoidIds.default([]),
    reason: CorrectionReason,
  })
  .refine((c) => c.add.length > 0 || c.voidIds.length > 0, {
    message: "add or void at least one event",
    path: ["add"],
  });
export type HrCorrectionCreate = z.infer<typeof HrCorrectionCreate>;

/** A day as a correction card and the day sheet show it: local times, valid events only. */
export const HrDaySummary = z.strictObject({
  state: z.enum(["empty", "open", "closed", "invalid"]),
  firstIn: TimeOfDay.nullable(),
  lastOut: TimeOfDay.nullable(),
  workedMinutes: DayMinutes,
  breakMinutes: DayMinutes,
  events: z
    .array(
      z.strictObject({
        id: Id,
        kind: HrClockAction,
        time: TimeOfDay,
        nextDay: z.boolean(),
        /** A break start's type (LO-04: a changed break start keeps it); absent on other taps and older rows. */
        breakType: HrBreakType.optional(),
      }),
    )
    .max(40),
});
export type HrDaySummary = z.infer<typeof HrDaySummary>;

/** One correction row (append-only content; PD-08 moves only `status`, `step` and the decision). */
export const HrTimeCorrection = z.strictObject({
  id: Id,
  personId: Id,
  date: IsoDate,
  before: HrDaySummary,
  after: HrDaySummary,
  change: z.strictObject({ add: z.array(HrCorrectionEventInput).max(8), voidIds: VoidIds }),
  reason: CorrectionReason,
  via: HrCorrectionVia,
  tainted: z.boolean(),
  status: HrCorrectionStatus,
  step: HrCorrectionStep.nullable(),
  requestedBy: z.strictObject({ userId: Id.nullable(), agentId: Id.nullable(), label: Name(120) }),
  decidedBy: z.strictObject({ userId: Id, label: Name(120) }).nullable(),
  decidedAt: IsoDateTime.nullable(),
  approvalId: Id.nullable(),
  createdAt: IsoDateTime,
});
export type HrTimeCorrection = z.infer<typeof HrTimeCorrection>;

// ── Views (D-21, D-33) ─────────────────────────────────────────────────────────────────────────────────────────────

/** `GET /hr/time/day?personId&date`: the day's punches (voided ones marked), its summary and its History. */
export const HrTimeDayView = z.strictObject({
  personId: Id,
  displayName: Name(120),
  date: IsoDate,
  timeZone: AutomationTimeZone,
  punches: z.array(HrTimeEvent).max(60),
  summary: HrDaySummary,
  corrections: z.array(HrTimeCorrection).max(50),
  canCorrect: z.boolean(),
  /** D-42: a self-correction of this day goes to a manager after the person. */
  needsManager: z.boolean(),
});
export type HrTimeDayView = z.infer<typeof HrTimeDayView>;

/** `GET /hr/time/day` query: `personId` omitted = the caller's own record (another person: managers only). */
export const HrTimeDayQuery = z.strictObject({ personId: Id.optional(), date: IsoDate });
export type HrTimeDayQuery = z.infer<typeof HrTimeDayQuery>;

/** `GET /hr/time/mine` query: any day of the week to show (default: this week in the person's zone). */
export const HrMyTimeQuery = z.strictObject({ weekOf: IsoDate.optional() });
export type HrMyTimeQuery = z.infer<typeof HrMyTimeQuery>;

/** One day of My time's week (all server-derived; the browser adds nothing up). */
export const HrMyTimeDay = z.strictObject({
  date: IsoDate,
  workedMinutes: DayMinutes,
  closed: z.boolean(),
  open: z.boolean(),
  scheduled: z.boolean(),
  expectedMinutes: DayMinutes,
});
export type HrMyTimeDay = z.infer<typeof HrMyTimeDay>;

/** `GET /hr/time/mine?weekOf`: the caller's today, week (Monday first, seven days), unclosed days, entries, pending. */
export const HrMyTime = z.strictObject({
  personId: Id,
  timeZone: AutomationTimeZone,
  today: HrDaySummary.extend({ date: IsoDate }),
  week: z.strictObject({
    start: IsoDate,
    days: z.array(HrMyTimeDay).length(7),
    workedMinutes: Minutes,
    expectedMinutes: Minutes,
  }),
  unclosed: z.array(IsoDate).max(7),
  recent: z.array(HrTimeEvent).max(20),
  pending: z.array(HrTimeCorrection).max(10),
});
export type HrMyTime = z.infer<typeof HrMyTime>;

// ── The team week (D-33, 07.20-16) ─────────────────────────────────────────────────────────────────────────────────

/** The most people `GET /hr/time/week` answers. */
export const HR_TIME_WEEK_MAX_ROWS = 2000;

const isMonday = (date: string): boolean => {
  try {
    return isoWeekday(date) === 1;
  } catch {
    return false;
  }
};

/**
 * `GET /hr/time/week?start&groupId&personId&only` (managers): `start` is a Monday (omitted = the organization's
 * current week); `only` keeps the rows with an anomaly or with a missing clock-out. No duration is ever taken.
 */
export const HrTimeWeekQuery = z.strictObject({
  start: IsoDate.refine(isMonday, { message: "the week starts on a Monday" }).optional(),
  groupId: Id.optional(),
  personId: Id.optional(),
  only: z.enum(["anomalies", "missing"]).optional(),
});
export type HrTimeWeekQuery = z.infer<typeof HrTimeWeekQuery>;

/**
 * A cell's state, said in words by the panel: `missing_out` a past day left open; `no_entry` a scheduled past day with
 * nothing recorded once the organization counts (PD-31); `leave` / `holiday` a day off for that reason; `off` nothing
 * expected or nothing to say; `future` from today on with nothing yet; `working_now` / `on_break_now` the live session.
 */
export const HrTimeCellState = z.enum([
  "worked",
  "missing_out",
  "no_entry",
  "leave",
  "holiday",
  "off",
  "future",
  "working_now",
  "on_break_now",
]);
export type HrTimeCellState = z.infer<typeof HrTimeCellState>;

/** One person-day of the team week; every number is the server's. */
export const HrTimeCell = z.strictObject({
  date: IsoDate,
  state: HrTimeCellState,
  /** Worked minutes (a live session counted to now, a day left open to its last tap); null with no activity. */
  workedMinutes: DayMinutes.nullable(),
  /** What the schedule expects that day, less holidays and approved leave. */
  expectedMinutes: DayMinutes,
  anomalies: z.array(HrTimeAnomalyCode).max(7),
  /** Requested or approved time off covering the day. */
  leave: z
    .strictObject({
      typeKey: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
      label: Name(40),
      half: z.boolean(),
      status: z.enum(["requested", "approved"]),
    })
    .nullable(),
  holiday: Name(80).nullable(),
  /** An applied correction changed this day (Pitfall 12: visible in the grid). */
  corrected: z.boolean(),
  /** A correction of this day waits for a manager. */
  review: z.boolean(),
});
export type HrTimeCell = z.infer<typeof HrTimeCell>;

export const HrTimeWeekRow = z.strictObject({
  personId: Id,
  displayName: Name(120),
  /** PD-02: the person uses the clock (an account or any event); otherwise no day ever reads `no_entry`. */
  usesClock: z.boolean(),
  cells: z.array(HrTimeCell).length(7),
  totalMinutes: Minutes,
  expectedMinutes: Minutes,
  /** D-24: only for a finished week once the organization counts (PD-31). */
  deviation: z.enum(["hours_over", "hours_under"]).nullable(),
});
export type HrTimeWeekRow = z.infer<typeof HrTimeWeekRow>;

/** `GET /hr/time/week`: the week's seven days and one row per person, by name then id. */
export const HrTimeWeek = z.strictObject({
  start: IsoDate,
  /** The organization's today. */
  today: IsoDate,
  days: z.array(IsoDate).length(7),
  rows: z.array(HrTimeWeekRow).max(HR_TIME_WEEK_MAX_ROWS),
});
export type HrTimeWeek = z.infer<typeof HrTimeWeek>;
