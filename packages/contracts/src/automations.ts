import { z } from "zod";
import { ModelRef } from "./ai-generation";
import { AppReviewChange, AppReviewSettings } from "./app-review";
import { PreapprovedTools } from "./approval-consent";
import {
  AutomationFanOutInput,
  AutomationFanOutUpdate,
  AutomationFanOutView,
  EscalationTargets,
  EscalationTargetView,
  FAN_OUT_LIMITS,
} from "./automation-fan-out";
import { BoardColumnCategory, BoardFieldKey } from "./board";
import { Id, IsoDateTime } from "./common";

/**
 * Automations (Phase 07.6, AUTO-01 … AUTO-03, PRD §73-75, D-01, D-02, D-07). An automation is a standing order: a bot,
 * instructions, a trigger (a schedule in an IANA zone, a signed webhook or a mailbox), a delivery target named by
 * stable ids, the person it runs as (always its creator, P-04), a daily budget and its runs. Leaf module: it imports
 * `common`, `board` (column categories), `ai-generation` (the digest model) and `automation-fan-out` (07.17) only, so
 * `agent-channel.ts` can reuse its schedule and run kinds without a cycle.
 *
 * Validation here is shape only: the cron's meaning, the minimum interval, caps and every permission are the API's.
 */

export const AUTOMATION_LIMITS = {
  nameMax: 120,
  instructionsMax: 4000,
  maxRunsPerDayDefault: 24,
  /** The schema's ceiling (one every 5 minutes); the organization cap (`bot_policies`, 288 by default since 07.17) is the API's. */
  maxRunsPerDayCeiling: 288,
  /**
   * The organization's default minimum interval in minutes since 07.17 (D-01), shown when the options do not say. The
   * API's `validateSchedule` with the organization's `min_schedule_minutes` is the only decider.
   */
  minScheduleMinutesDefault: 5,
  runsPage: 30,
  webhookBodyMaxBytes: 65_536,
  webhookToleranceSeconds: 300,
  webhookPerMinute: 60,
  mailSourceMaxBytes: 262_144,
  mailTextMaxChars: 32_768,
  inboundCardChars: 500,
  inboundFullTextChars: 16_000,
  noReplyMinutes: 15,
  missedMaxHours: 6,
  breakerFailures: 3,
  secretGraceHours: 24,
  eventRetentionDays: 30,
  /** Characters of an RFC 6901 pointer and of a cron expression. */
  pointerMax: 200,
  cronMax: 100,
} as const;

// ---------------------------------------------------------------- 07.24 limits (D-13, D-14, D-16, D-17, D-23)

/** Active reminders and one-offs per person per bot (D-23), counted under the `automations:cap:<user>` lock. */
export const REMINDER_CAP_PER_BOT = 100;
/** A run-once is at least this far ahead when it is saved (D-13). */
export const ONCE_MIN_LEAD_MINUTES = 5;
/** …and at most this far (D-13). */
export const ONCE_MAX_DAYS = 365;
/** A run-once missed by more than this (the server was down) ends as `missed` (D-26). */
export const ONCE_MISSED_HOURS = 6;
/** "N days before a date": N is 0 (on the day) to this (D-17). */
export const BOARD_DATE_OFFSET_MAX = 60;
/** Cards one "N days before a date" run acts on at most (D-17). */
export const BOARD_DATE_CARDS_PER_RUN = 50;
/** Characters of a reminder's note (plain text, shown in the notice, never audited; D-25). */
export const REMINDER_NOTE_MAX = 500;

// ---------------------------------------------------------------- closed vocabularies

export const AutomationTriggerKind = z.enum(["schedule", "webhook", "mail"]);
export type AutomationTriggerKind = z.infer<typeof AutomationTriggerKind>;

/**
 * `digest` automations are created only by the digest module (one per user, P-14), never through this API. 07.24
 * (D-16): a `reminder` lands a notice for its owner and starts no agent run (one scheduler, one list, one set of caps).
 */
export const AutomationActionKind = z.enum(["agent_turn", "digest", "reminder"]);
export type AutomationActionKind = z.infer<typeof AutomationActionKind>;

export const AutomationTargetKind = z.enum(["channel", "thread", "dm", "board"]);
export type AutomationTargetKind = z.infer<typeof AutomationTargetKind>;

export const AutomationStatus = z.enum(["active", "paused", "needs_attention"]);
export type AutomationStatus = z.infer<typeof AutomationStatus>;

export const AutomationRunStatus = z.enum([
  "queued",
  "delivered",
  "answered",
  "skipped",
  "failed",
  "no_reply",
]);
export type AutomationRunStatus = z.infer<typeof AutomationRunStatus>;

/** What started a run: its trigger, or the owner's "Run now". */
export const AutomationRunTrigger = z.enum(["schedule", "webhook", "mail", "manual"]);
export type AutomationRunTrigger = z.infer<typeof AutomationRunTrigger>;

/** Why a run was skipped or failed (codes only; the UI words them). */
const blockedRunReasons = [
  "connection_lost",
  "managed_connection_lost",
  "source_unavailable",
  "budget_exhausted",
  "timed_out",
  "outcome_unknown",
] as const;
export const BackgroundFailureCause = z.enum([...blockedRunReasons, "model_not_allowed", "delivery_failed"]);
export type BackgroundFailureCause = z.infer<typeof BackgroundFailureCause>;
export const FAILURE_SENTENCES: Readonly<Record<BackgroundFailureCause, string>> = {
  connection_lost: "A connection expired. Reconnect it before resuming.",
  managed_connection_lost: "A managed connection needs attention. Ask its manager to reconnect it.",
  source_unavailable: "The source is unavailable. Review the source before resuming.",
  budget_exhausted: "This work reached its limit. Check when the allowance resets.",
  timed_out: "The check timed out. Review run history before trying again.",
  outcome_unknown: "The outcome is unknown. Check run history before trying again.",
  model_not_allowed: "The model is no longer allowed. Choose an allowed model.",
  delivery_failed: "The run could not be delivered. Review run history.",
};
export const AutomationRunReason = z.enum([
  ...blockedRunReasons,
  "agent_not_member",
  "target_not_postable",
  "agent_daily_limit",
  "runs_per_day",
  "hourly_cap",
  "agent_disabled",
  "run_as_not_allowed",
  "bot_not_readable",
  "missed",
  "paused",
  "no_reply",
  "delivery_failed",
  // The personal digest (07.6-13): skipped with nothing new (skip-empty on); sent without its AI summary at the
  // person's AI chat cap or when the summary call failed (the run is still answered: the list was delivered).
  "nothing_new",
  "summary_skipped_limit",
  "summary_failed",
  // 07.24 (D-15, D-24): the automation's model is no longer allowed for the bot (the run never starts, the owner gets
  // a notice; nothing falls back silently). (D-17): the creator can no longer read the "N days before a date" board.
  "model_not_allowed",
  "board_not_readable",
]);
export type AutomationRunReason = z.infer<typeof AutomationRunReason>;

/** What the platform (never the model) does with an inbound item: a thread, a DM message or a board card (P-11). */
export const InboundAction = z.enum(["post", "board_card"]);
export type InboundAction = z.infer<typeof InboundAction>;

export const AutomationErrorCode = z.enum([
  "automation_cap",
  "schedule_too_frequent",
  "invalid_cron",
  "invalid_time_zone",
  "agent_not_member",
  "target_not_postable",
  "personal_bot_target",
  "agent_unavailable",
  "not_allowed",
  "webhook_not_allowed",
  "mailbox_host_not_allowed",
  "mailbox_key_not_usable",
  "version",
  "automation_inactive",
  "trigger_unavailable",
  "approval_not_found",
  "not_found",
  /** 07.17 (PD-05): fan-out only on scheduled agent-turn automations into a channel or a board. */
  "fan_out_not_allowed",
  /** 07.17 (PD-15): a target who left, can't read the automation's target or is not a team or department. */
  "escalation_not_allowed",
  /** 07.23 (D-15): `dmDelivery` was sent for an automation whose target is not the bot's DM. */
  "delivery_needs_dm",
  /** 07.24 (D-13): a run-once less than `ONCE_MIN_LEAD_MINUTES` ahead. */
  "once_too_soon",
  /** 07.24 (D-13): a run-once more than `ONCE_MAX_DAYS` ahead. */
  "once_too_far",
  /** 07.24 (D-14): an end date before today, or before the first run (in the schedule's zone). */
  "ends_before_first_run",
  /** 07.24 (D-23): `REMINDER_CAP_PER_BOT` active reminders and one-offs for this person and bot. */
  "reminder_cap",
  /** 07.24 (D-16): a reminder where reminders are not served (a team bot, another trigger or target). */
  "reminder_not_allowed",
  /** 07.24 (D-15, D-24): the model is not in the bot's allowed catalog. */
  "model_not_allowed",
  /** 07.24 (D-24): a model of its own needs a DM target delivered as a new chat each run. */
  "model_needs_new_chat",
  /** 07.24 (D-24): the per-automation model is off on this server (`MODEL_PER_AUTOMATION_ENABLED`). */
  "model_per_automation_off",
  /** 07.24 (D-17): the creator can't read that board. */
  "board_not_readable",
  /** 07.24 (D-17): that board's record template has no date field with this key. */
  "board_date_field_unknown",
  /** 07.24 (D-26): the automation already ended (once, end date, missed or cancelled). */
  "automation_ended",
  /** ADR-0157: watch settings on something that cannot be a watch (a team bot, another target or a one-off). */
  "watch_not_allowed",
  /** ADR-0157: every check falls inside the quiet hours and there is no summary, so it would never run. */
  "watch_never_runs",
  /** ADR-0173: this app, collection or project cannot be reviewed by this person every night. */
  "app_review_not_allowed",
  /** ADR-0173: somebody already keeps a review of this app. */
  "app_review_exists",
]);
export type AutomationErrorCode = z.infer<typeof AutomationErrorCode>;

// ---------------------------------------------------------------- JSON pointers (RFC 6901)

const JSON_POINTER_RE = /^(?:\/(?:[^~/]|~[01])*)*$/;

/**
 * An RFC 6901 JSON pointer: `""` (the whole document) or `/a/b`, with only the `~0` and `~1` escapes. The only way an
 * inbound mapping or a watched field names a value: there is no template language (research anti-patterns).
 */
export const JsonPointer = z
  .string()
  .max(AUTOMATION_LIMITS.pointerMax)
  .regex(JSON_POINTER_RE, "must be an RFC 6901 JSON pointer");
export type JsonPointer = z.infer<typeof JsonPointer>;

const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;

/**
 * The value `pointer` names in `value`, or `undefined` when it names nothing (or is not a pointer). Only own members
 * count (an inherited `constructor` or `__proto__` is not part of a JSON document); array tokens are canonical
 * indexes (`-` and leading zeros name nothing).
 */
export function resolveJsonPointer(value: unknown, pointer: string): unknown | undefined {
  if (pointer === "") return value;
  if (!JSON_POINTER_RE.test(pointer)) return undefined;
  let current: unknown = value;
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_RE.test(token)) return undefined;
      const index = Number(token);
      if (index >= current.length) return undefined;
      current = current[index];
    } else if (current !== null && typeof current === "object") {
      if (!Object.hasOwn(current, token)) return undefined;
      current = (current as Record<string, unknown>)[token];
    } else {
      return undefined;
    }
  }
  return current;
}

// ---------------------------------------------------------------- schedules (P-07)

const CRON_FIELD_RE = /^(?:(?:[0-9*,/-]|[A-Za-z]{3})+|L)$/;

/**
 * Five whitespace-separated cron fields of the characters cron allows (digits, `*`, `,`, `-`, `/`, three-letter month
 * and day names), or a lone `L` (the month's last day: the editor's "Every month · Last day", 07.6-15). Its meaning and
 * the minimum interval are decided by the API with the same code path as the preview.
 */
export const CronExpression = z
  .string()
  .max(AUTOMATION_LIMITS.cronMax)
  .trim()
  .refine(
    (cron) => {
      const fields = cron.split(/\s+/);
      return fields.length === 5 && fields.every((f) => CRON_FIELD_RE.test(f));
    },
    { message: "must be five cron fields" },
  );
export type CronExpression = z.infer<typeof CronExpression>;

let supportedZones: ReadonlySet<string> | null = null;

function knownZones(): ReadonlySet<string> {
  if (!supportedZones) {
    const list = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    supportedZones = new Set([...list, "UTC"]);
  }
  return supportedZones;
}

/**
 * Whether `zone` is an IANA zone this runtime knows: in `Intl.supportedValuesOf("timeZone")` (plus `UTC`), or an alias
 * the engine resolves to one of them. The alias step matters: engines list one spelling of a renamed zone
 * (Node 24 lists `Asia/Calcutta`, not `Asia/Kolkata`) while browsers report the other, and both must save.
 */
export function isKnownTimeZone(zone: string): boolean {
  const zones = knownZones();
  if (zones.has(zone)) return true;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
    // Without the list (older engines), accepting what the engine accepts is the best available check.
    return zones.size === 1 || zones.has(resolved);
  } catch {
    return false;
  }
}

/** An IANA zone name (never an offset): the automation's schedule is computed in it, DST included. */
export const AutomationTimeZone = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_+\-/]+$/, "must be an IANA time zone")
  .refine(isKnownTimeZone, { message: "unknown time zone" });
export type AutomationTimeZone = z.infer<typeof AutomationTimeZone>;

/** `HH:MM`, 24-hour. */
export const ClockTime = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/, "must be HH:MM");
export type ClockTime = z.infer<typeof ClockTime>;

// 07.24 (D-13, D-14, D-17, D-18): every time travels as a local wall time plus an IANA zone, never as free text. The
// server never parses natural language ("Tuesday at 9"): the model and the browser send `YYYY-MM-DDTHH:mm` (or a
// `YYYY-MM-DD` day, or `HH:MM`) and the zone, and these helpers turn them into instants with `Intl` only.

const LOCAL_DATE_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const LOCAL_DATE_TIME_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([01][0-9]|2[0-3]):([0-5][0-9])$/;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Whether year-month-day names a real calendar day (no 30 February). */
function isCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** The wall time of a local `YYYY-MM-DDTHH:mm`, as if it were UTC (ms), or null when it is not one. */
function wallOf(runAt: string): number | null {
  const m = LOCAL_DATE_TIME_RE.exec(runAt);
  if (!m) return null;
  const [year, month, day, hour, minute] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (!isCalendarDay(year, month, day)) return null;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, 0, 0);
  return d.getTime();
}

const isLocalDate = (v: string) => {
  const m = LOCAL_DATE_RE.exec(v);
  return m !== null && isCalendarDay(Number(m[1]), Number(m[2]), Number(m[3]));
};

/** A local day, `YYYY-MM-DD` (an end date is inclusive, read in the schedule's zone). */
const LocalDate = z
  .string()
  .regex(LOCAL_DATE_RE, "must be YYYY-MM-DD")
  .refine(isLocalDate, { message: "must be a real date" });

/** A local wall time, `YYYY-MM-DDTHH:mm` (no seconds, no offset: the zone travels beside it). */
const LocalDateTime = z
  .string()
  .regex(LOCAL_DATE_TIME_RE, "must be YYYY-MM-DDTHH:mm")
  .refine((v) => wallOf(v) !== null, { message: "must be a real date" });

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

/** The zone's wall clock at `instant` (ms), as if it were UTC (ms, whole seconds). */
function zoneWall(instant: number, zone: string): number {
  let f = zoneFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    zoneFormatters.set(zone, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(new Date(instant))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const d = new Date(0);
  d.setUTCFullYear(p.year as number, (p.month as number) - 1, p.day as number);
  d.setUTCHours((p.hour as number) % 24, p.minute as number, p.second as number, 0);
  return d.getTime();
}

/** The local day (`YYYY-MM-DD`) of `instant` in `zone`. */
function localDay(instant: Date, zone: string): string {
  return new Date(zoneWall(instant.getTime(), zone)).toISOString().slice(0, 10);
}

/**
 * The instant a local wall time `runAt` (`YYYY-MM-DDTHH:mm`) names in the IANA `timeZone`, DST included: a wall time
 * that happens twice (fall back) takes the earlier instant; one that never happens (spring forward) moves forward to
 * the first valid minute after the gap (02:30 on 2026-03-29 in Europe/Madrid → 03:00 CEST). Throws on anything that
 * is not a real local date-time or a known zone (callers parse with `OnceSchedule` first).
 */
export function onceInstant(runAt: string, timeZone: string): Date {
  const wall = wallOf(runAt);
  if (wall === null) throw new Error("onceInstant: runAt must be a real YYYY-MM-DDTHH:mm");
  if (!isKnownTimeZone(timeZone)) throw new Error("onceInstant: unknown time zone");
  // The offsets in force a day either side cover any transition near this wall time.
  const offsets = new Set([wall - DAY_MS, wall, wall + DAY_MS].map((t) => zoneWall(t, timeZone) - t));
  const candidates = [...offsets].map((offset) => wall - offset);
  const exact = candidates.filter((t) => zoneWall(t, timeZone) === wall);
  if (exact.length > 0) return new Date(Math.min(...exact));
  // In a gap: the wall clock jumps over `wall` between the two candidates; find the first minute at or past it.
  let lo = Math.floor(Math.min(...candidates) / MINUTE_MS);
  let hi = Math.ceil(Math.max(...candidates) / MINUTE_MS);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (zoneWall(mid * MINUTE_MS, timeZone) >= wall) hi = mid;
    else lo = mid;
  }
  return new Date(hi * MINUTE_MS);
}

export const AutomationScheduleKind = z.enum(["cron", "once", "board_date"]);
export type AutomationScheduleKind = z.infer<typeof AutomationScheduleKind>;

/**
 * A repeating schedule: five cron fields in an IANA zone (P-07), optionally ending on a local day (inclusive, D-14).
 * `kind` is optional so every 07.6 body (`{cron, timeZone}`) still parses as cron.
 */
export const CronSchedule = z.strictObject({
  kind: z.literal("cron").optional(),
  cron: CronExpression,
  timeZone: AutomationTimeZone,
  endsOn: LocalDate.optional(),
});
export type CronSchedule = z.infer<typeof CronSchedule>;

/** Run once at a local wall time in an IANA zone (D-13): `ONCE_MIN_LEAD_MINUTES` to `ONCE_MAX_DAYS` ahead. */
export const OnceSchedule = z.strictObject({
  kind: z.literal("once"),
  runAt: LocalDateTime,
  timeZone: AutomationTimeZone,
});
export type OnceSchedule = z.infer<typeof OnceSchedule>;

/**
 * "N days before a date" on a board (D-17, D-27): once a day at `time` in `timeZone`, the cards whose date field
 * `fieldKey` is today + `offsetDays`. Optionally ending on a local day (inclusive).
 */
export const BoardDateSchedule = z.strictObject({
  kind: z.literal("board_date"),
  fieldKey: BoardFieldKey.min(1).max(64),
  offsetDays: z.number().int().min(0).max(BOARD_DATE_OFFSET_MAX),
  time: ClockTime,
  timeZone: AutomationTimeZone,
  endsOn: LocalDate.optional(),
});
export type BoardDateSchedule = z.infer<typeof BoardDateSchedule>;

/** Cron last, so a body without `kind` is cron (07.6 compatibility). */
export const AutomationSchedule = z.union([OnceSchedule, BoardDateSchedule, CronSchedule]);
export type AutomationSchedule = z.infer<typeof AutomationSchedule>;

export function isCronSchedule(s: AutomationSchedule): s is CronSchedule {
  return s.kind === undefined || s.kind === "cron";
}

/**
 * The time limits of a schedule at save, in its own zone (D-13, D-14): a once `ONCE_MIN_LEAD_MINUTES` to
 * `ONCE_MAX_DAYS` ahead of `now`; an end date not before today and not before `firstRun`'s day (null = not known yet).
 * The first failing code, or null. The cron's meaning and minimum interval are the API's `validateSchedule`.
 */
export function scheduleTimeCheck(
  s: AutomationSchedule,
  now: Date,
  firstRun: Date | null,
): Extract<AutomationErrorCode, "once_too_soon" | "once_too_far" | "ends_before_first_run"> | null {
  if (s.kind === "once") {
    const lead = onceInstant(s.runAt, s.timeZone).getTime() - now.getTime();
    if (lead < ONCE_MIN_LEAD_MINUTES * MINUTE_MS) return "once_too_soon";
    if (lead > ONCE_MAX_DAYS * DAY_MS) return "once_too_far";
    return null;
  }
  if (s.endsOn === undefined) return null;
  if (s.endsOn < localDay(now, s.timeZone)) return "ends_before_first_run";
  if (firstRun && localDay(firstRun, s.timeZone) > s.endsOn) return "ends_before_first_run";
  return null;
}

const WEEKDAY_PLURALS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
const MINUTE_RE = /^(?:[0-9]|[1-5][0-9])$/;
const HOUR_RE = /^(?:[0-9]|1[0-9]|2[0-3])$/;

function clock(hour: number, minute: number): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

function listWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** The words of a cron day-of-week field: `Every day`, `Weekdays` or the days, Monday first; null for any other form. */
function dayWords(dow: string): string | null {
  if (dow === "*") return "Every day";
  if (dow === "1-5") return "Weekdays";
  if (!/^[0-7](?:,[0-7])*$/.test(dow)) return null;
  // Sunday is 0 or 7 and goes last; each day once.
  const days = [...new Set(dow.split(",").map((d) => Number(d) % 7))].sort(
    (a, b) => ((a + 6) % 7) - ((b + 6) % 7),
  );
  // A digest's days are a list (`digestCron`): Monday to Friday reads as the preset, all seven as every day.
  if (days.length === 7) return "Every day";
  if (days.join(",") === "1,2,3,4,5") return "Weekdays";
  return listWords(days.map((d) => WEEKDAY_PLURALS[d] as string));
}

/**
 * The words of a schedule (UI-SPEC § Copy › Trigger summaries), from its cron with the editor's presets: `Every hour at
 * :15`, `Every day at 8:30 AM`, `Weekdays at 9:00 AM`, `Fridays at 5:00 PM` / `Mondays and Thursdays at 9:00 AM`,
 * `Monthly on day 3 at 6:00 PM` / `Monthly on the last day at 11:45 PM`. A watch (ADR-0157) looks during working hours,
 * so those read as words too: `Every hour from 9:00 AM to 6:00 PM on weekdays`. Any other cron is `Custom schedule
 * ({cron})`.
 * The run card (07.6-09) and the web (07.6-15) share it, so a card and the list never word one schedule two ways.
 * `timeOfDay` words the time for a person who reads another clock (ADR-0163).
 */
export function scheduleSummary(cron: string, timeOfDay = clock): string {
  const custom = `Custom schedule (${cron.trim()})`;
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return custom;
  const [min, hour, dom, month, dow] = f as [string, string, string, string, string];
  if (month !== "*") return custom;
  const days = dom === "*" ? dayWords(dow) : null;
  const hours = /^([0-9]{1,2})-([0-9]{1,2})(?:\/([1-9][0-9]?))?$/.exec(hour);
  const [from, to, everyHours] = hours ? [Number(hours[1]), Number(hours[2]), Number(hours[3] ?? 1)] : [];
  const ranged = from !== undefined && to !== undefined && from < to && to < 24;
  const onDays = days === "Every day" ? "" : ` on ${days === "Weekdays" ? "weekdays" : days}`;
  // 07.17 (D-01): `*/N * * * *`. Only a step that divides the hour fires every N minutes (`*/7` restarts at :00).
  const step = /^\*\/([1-9][0-9]?)$/.exec(min);
  if (step && days) {
    const n = Number(step[1]);
    if (n >= 60 || 60 % n !== 0) return custom;
    const every = n === 1 ? "Every minute" : `Every ${n} minutes`;
    if (hour === "*") return `${every}${onDays}`;
    if (ranged && everyHours === 1)
      return `${every} from ${timeOfDay(from, 0)} to ${timeOfDay(to, 60 - n)}${onDays}`;
    return custom;
  }
  if (!MINUTE_RE.test(min)) return custom;
  const minute = Number(min);
  if (hour === "*" && days) return `Every hour at :${String(minute).padStart(2, "0")}${onDays}`;
  if (ranged && everyHours && days && (to - from) % everyHours === 0) {
    const every = everyHours === 1 ? "Every hour" : `Every ${everyHours} hours`;
    return `${every} from ${timeOfDay(from, minute)} to ${timeOfDay(to, minute)}${onDays}`;
  }
  if (!HOUR_RE.test(hour)) return custom;
  const at = timeOfDay(Number(hour), minute);
  if (days) return `${days} at ${at}`;
  if (dow === "*" && dom === "L") return `Monthly on the last day at ${at}`;
  if (dow === "*" && /^(?:[1-9]|1[0-9]|2[0-8])$/.test(dom)) return `Monthly on day ${dom} at ${at}`;
  return custom;
}

// ---------------------------------------------------------------- targets (P-08, R2; stable ids only)

const ChannelTarget = z.object({ kind: z.literal("channel"), conversationId: Id });
const ThreadTarget = z.object({ kind: z.literal("thread"), conversationId: Id, threadRootMessageId: Id });
/** The run-as person's own DM with the bot (`ensureAgentDm`); the only target of a personal bot. */
const DmTarget = z.object({ kind: z.literal("dm") });
/**
 * Each run creates a 07.1 board card "{name} · {date}" in this column and posts the run card as its first reply. 07.24
 * (D-27): an "N days before a date" automation names the board without a column (its items are the existing cards);
 * every other board target still names its column (the create and update requests check both ways).
 */
const BoardTarget = z.object({ kind: z.literal("board"), conversationId: Id, columnId: Id.optional() });

export const AutomationTarget = z.discriminatedUnion("kind", [
  ChannelTarget,
  ThreadTarget,
  DmTarget,
  BoardTarget,
]);
export type AutomationTarget = z.infer<typeof AutomationTarget>;

const TargetLabel = { label: z.string().max(200) };

/** The response form of a target: the same ids plus a server-composed label ("#sales", "Your DM with Scout"). */
export const AutomationTargetView = z.discriminatedUnion("kind", [
  ChannelTarget.extend(TargetLabel),
  ThreadTarget.extend(TargetLabel),
  DmTarget.extend(TargetLabel),
  BoardTarget.extend(TargetLabel),
]);
export type AutomationTargetView = z.infer<typeof AutomationTargetView>;

/**
 * 07.23 (D-03, D-15, R12): where a `dm` target's runs land. `same` = the run-as person's DM with the bot, as before
 * (every automation created before 07.23 reads `same`); `new_chat` = each run opens its own agent chat titled after
 * the automation. Only with a `dm` target. The form's default for a new personal automation (`new_chat`) is decided
 * by the web and the API, never by this schema.
 */
export const AutomationDmDelivery = z.enum(["same", "new_chat"]);
export type AutomationDmDelivery = z.infer<typeof AutomationDmDelivery>;

/** `dmDelivery` travels only with a `dm` target (an update without a target is re-checked by the API). */
function checkDmDelivery(
  target: AutomationTarget | undefined,
  dmDelivery: AutomationDmDelivery | undefined,
  ctx: z.RefinementCtx,
): void {
  if (dmDelivery === undefined || target === undefined || target.kind === "dm") return;
  ctx.addIssue({ code: "custom", path: ["dmDelivery"], message: "dmDelivery needs a dm target" });
}

/**
 * Phase 34 (D-04): what a run reads before its turn. `personal_whatsapp` = a follow-up ("seguimiento"): the new
 * messages of the run-as member's allowed personal WhatsApp chats. Proposed only by the member's own personal agent in
 * their own turn and created only by their confirmation on the `automation.create` card; fixed at creation.
 */
export const AutomationSource = z.enum(["personal_whatsapp"]);
export type AutomationSource = z.infer<typeof AutomationSource>;

/** A follow-up checks every 5 to 15 minutes (D-04, within the 288 runs a day cap). */
export const FOLLOW_UP_EVERY = { min: 5, max: 15 } as const;

/** The language of a follow-up's card lines (the conversation's, as the agent says it). */
export const FollowUpLanguage = z.enum(["es", "en"]);
export type FollowUpLanguage = z.infer<typeof FollowUpLanguage>;

/**
 * The interval of a follow-up cron, `*\/N * * * *` with N from 5 to 15, or null for any other cron (an hourly one, a
 * list, a range or a narrowed hour or day included).
 */
export function followUpEveryMinutes(cron: string): number | null {
  const f = cron.trim().split(/\s+/u);
  if (f.length !== 5 || f.slice(1).some((v) => v !== "*")) return null;
  const m = /^\*\/([0-9]{1,2})$/u.exec(f[0] ?? "");
  const n = m ? Number(m[1]) : Number.NaN;
  return n >= FOLLOW_UP_EVERY.min && n <= FOLLOW_UP_EVERY.max ? n : null;
}

/**
 * A follow-up reads the member's WhatsApp; a watch (ADR-0157) reads their connected services. One automation is never
 * both: the contracts, `followUpIssues` and the API refuse the pair, as `ocw_automation_propose` does before sending.
 */
export const FOLLOW_UP_NOT_WATCH = "a watch takes no source";

/** What a follow-up must be, as a create carries it (the API checks the same for a confirmed draft). */
export interface FollowUpShape {
  actionKind?: "agent_turn" | "reminder" | "digest" | undefined;
  trigger?: AutomationTriggerInput | undefined;
  target?: { kind: string } | undefined;
  dmDelivery?: AutomationDmDelivery | undefined;
  fanOut?: { enabled: boolean } | undefined;
  /** A watch's settings: present (not null) = the body or the row is a watch. */
  watch?: unknown;
}

/** The fields of a `personal_whatsapp` create that break the follow-up shape (empty = it is one). */
export function followUpIssues(body: FollowUpShape): Array<{ path: string; message: string }> {
  const out: Array<{ path: string; message: string }> = [];
  if (body.actionKind !== undefined && body.actionKind !== "agent_turn")
    out.push({ path: "actionKind", message: "a follow-up is an agent turn" });
  const schedule = body.trigger?.kind === "schedule" ? body.trigger.schedule : undefined;
  if (!schedule || !("cron" in schedule) || followUpEveryMinutes(schedule.cron) === null)
    out.push({ path: "trigger", message: "a follow-up checks every 5 to 15 minutes" });
  if (body.target?.kind !== "dm")
    out.push({ path: "target", message: "a follow-up opens chats with its owner" });
  if (body.dmDelivery !== "new_chat")
    out.push({ path: "dmDelivery", message: "a follow-up opens a new chat" });
  if (body.fanOut?.enabled !== true)
    out.push({ path: "fanOut", message: "a follow-up opens one chat per message" });
  if (body.watch !== undefined && body.watch !== null)
    out.push({ path: "watch", message: FOLLOW_UP_NOT_WATCH });
  return out;
}

// ---------------------------------------------------------------- inbound (P-11)

export const InboundConfig = z.object({
  titlePointer: JsonPointer.optional(),
  bodyPointer: JsonPointer.optional(),
  /** Follow-ups with the same key go to the same thread or card. */
  threadKeyPointer: JsonPointer.optional(),
});
export type InboundConfig = z.infer<typeof InboundConfig>;

export const AutomationInbound = z.object({
  action: InboundAction,
  /** "Ask {bot} to read it": a read-only, tainted turn after the platform posted the item (default on). */
  askBot: z.boolean().default(true),
  config: InboundConfig,
});
export type AutomationInbound = z.infer<typeof AutomationInbound>;

// ---------------------------------------------------------------- mailboxes (D-02, R8)

const Hostname = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/,
    "must be a host name",
  );

export const MailboxPollMinutes = z.union([
  z.literal(5),
  z.literal(10),
  z.literal(15),
  z.literal(30),
  z.literal(60),
]);
export type MailboxPollMinutes = z.infer<typeof MailboxPollMinutes>;

const mailboxConfigShape = {
  /** A Keychain `Username & password` item: the only credential a mailbox has (R8). */
  vaultItemId: Id,
  host: Hostname,
  port: z.number().int().min(1).max(65_535).default(993),
  folder: z.string().trim().min(1).max(200).default("INBOX"),
  pollIntervalMinutes: MailboxPollMinutes,
};

/**
 * A mailbox to poll (read-only). Strict: there is no username, password or token field, and a body that sends one is
 * refused rather than silently stripped (R8, T-07.6-01-04).
 */
export const MailboxConfigInput = z.strictObject(mailboxConfigShape);
export type MailboxConfigInput = z.infer<typeof MailboxConfigInput>;

export const MailboxStatus = z.enum(["active", "auth_failed", "unreachable", "paused"]);
export type MailboxStatus = z.infer<typeof MailboxStatus>;

export const Mailbox = z.object({
  ...mailboxConfigShape,
  /** Null once the Keychain item was deleted (the mailbox then waits with `auth_failed`, `key_not_usable`). */
  vaultItemId: Id.nullable(),
  /** The Keychain item's display name (never its username or secret); empty when the viewer cannot see the item. */
  vaultItemName: z.string().max(200),
  status: MailboxStatus,
  lastPolledAt: IsoDateTime.nullable(),
  lastNewCount: z.number().int().nonnegative(),
  lastErrorCode: z.string().max(64).nullable(),
});
export type Mailbox = z.infer<typeof Mailbox>;

// ---------------------------------------------------------------- create / update (D-01, R3, R5)

const AutomationName = z.string().trim().min(1).max(AUTOMATION_LIMITS.nameMax);
/** The standing order of an `agent_turn` automation (plain text, never rendered as Markdown). */
const AutomationInstructions = z.string().trim().min(1).max(AUTOMATION_LIMITS.instructionsMax);
const MaxRunsPerDay = z.number().int().min(1).max(AUTOMATION_LIMITS.maxRunsPerDayCeiling);

/** 07.24 (D-16, D-25): a reminder's note, shown in its notice as plain text; never audited, never searchable. */
export const ReminderNote = z.string().trim().max(REMINDER_NOTE_MAX);
export type ReminderNote = z.infer<typeof ReminderNote>;

/**
 * 07.24 (D-15, D-24): an automation's own model, from the bot catalog (`{provider, modelId}`, the bot form's picker and
 * `isModelAllowed`), re-checked at every fire. Never an AI-SDK `ModelRef`: runs execute in OpenClaw.
 */
export const AutomationModel = z.strictObject({
  provider: z.string().min(1).max(64),
  modelId: z.string().min(1).max(200),
});
export type AutomationModel = z.infer<typeof AutomationModel>;

/**
 * 07.24 (D-24): whether the per-automation model ships. Only plan 07.24-17 (after the cell spike, 07.24-05) and plan
 * 07.24-26 (re-proving the switch through the real plugin) may change it. While false the API refuses a `model` with
 * 400 `model_per_automation_off` and the form does not render the field.
 *
 * On: the D-24 spike (07.24-05-SUMMARY.md, "SPIKE D-24: PASS") switched one real OpenClaw 2026.9.7 session's model
 * through `sessions.patch` from the plugin, and OpenClaw refused a model outside the bot's allowlist. Typed `boolean`
 * so both branches stay type-checked if plan 26 turns it off.
 */
export const MODEL_PER_AUTOMATION_ENABLED: boolean = true;

// ---------------------------------------------------------------- watches (ADR-0157)

export const WATCH_LIMITS = {
  /** Interruptions a day, not items: what one check finds is one alert. */
  alertsPerDayMax: 20,
  alertsPerDayDefault: 5,
  keyMax: 200,
  titleMax: 160,
  reasonMax: 300,
  /** The status of an item that changes over time, as its source says it. */
  statusMax: 100,
  /** Items of one report: a week of what matters, when a check goes back to before a lost account. */
  itemsMax: 50,
  summaryMax: 1500,
  servicesMax: 5,
  serviceMax: 80,
  /** Items one message lists at most; the rest wait for the next one. */
  linesPerMessage: 40,
  /** How long an item stays "already told". */
  memoryDays: 180,
} as const;

/**
 * ADR-0157: a watch is an ordinary schedule that looks at its owner's sources and speaks only when it matters. The
 * schedule says when it checks. `quiet` hours (in the schedule's zone; may cross midnight) have no checks and no alerts.
 * Past `alertsPerDay` alerts, and for minor items, it waits for the summary at `summaryAt` on the schedule's own days.
 * `alertsPerDay: 0` = the summary only. The person chose `summaryAt`, so quiet hours never move it.
 */
const watchShape = {
  quiet: z
    .strictObject({ from: ClockTime, to: ClockTime })
    .refine((q) => q.from !== q.to, "quiet hours need a start and a different end")
    .nullable(),
  alertsPerDay: z.number().int().min(0).max(WATCH_LIMITS.alertsPerDayMax),
  summaryAt: ClockTime.nullable(),
};
const speaks = (w: { alertsPerDay: number; summaryAt: string | null }) =>
  w.alertsPerDay > 0 || w.summaryAt !== null;
export const AutomationWatch = z
  .strictObject({
    quiet: watchShape.quiet.default(null),
    alertsPerDay: watchShape.alertsPerDay.default(WATCH_LIMITS.alertsPerDayDefault),
    summaryAt: watchShape.summaryAt.default(null),
  })
  .refine(speaks, "a watch without alerts needs a summary time");
export type AutomationWatch = z.infer<typeof AutomationWatch>;

/** What a change says ("fewer", "at eight"): only the settings named; the rest keep their value. */
export const AutomationWatchChange = z
  .strictObject({
    quiet: watchShape.quiet.optional(),
    alertsPerDay: watchShape.alertsPerDay.optional(),
    summaryAt: watchShape.summaryAt.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), "Include at least one change");
export type AutomationWatchChange = z.infer<typeof AutomationWatchChange>;

/** The settings after a change, or null when the result would never speak. */
export function applyWatchChange(
  current: AutomationWatch,
  change: AutomationWatchChange,
): AutomationWatch | null {
  const next = {
    quiet: change.quiet === undefined ? current.quiet : change.quiet,
    alertsPerDay: change.alertsPerDay ?? current.alertsPerDay,
    summaryAt: change.summaryAt === undefined ? current.summaryAt : change.summaryAt,
  };
  return AutomationWatch.safeParse(next).data ?? null;
}

/** A watch's settings in words, the same on its card, its change and the list: "Up to 5 alerts a day · summary at 8:00 AM". */
export function watchWords(w: AutomationWatch, timeOfDay = clock): string {
  const at = (time: string) => timeOfDay(Number(time.slice(0, 2)), Number(time.slice(3)));
  const alerts =
    w.alertsPerDay === 0
      ? "No alerts"
      : `Up to ${w.alertsPerDay} ${w.alertsPerDay === 1 ? "alert" : "alerts"} a day`;
  return [
    alerts,
    ...(w.summaryAt ? [`summary at ${at(w.summaryAt)}`] : []),
    ...(w.quiet ? [`quiet ${at(w.quiet.from)} to ${at(w.quiet.to)}`] : []),
  ].join(" · ");
}

/** Whether a local time ("HH:MM") falls in quiet hours: the start is quiet, the end is not. */
export function inQuietHours(quiet: AutomationWatch["quiet"], time: string): boolean {
  if (!quiet) return false;
  return quiet.from < quiet.to
    ? time >= quiet.from && time < quiet.to
    : time >= quiet.from || time < quiet.to;
}

/** 07.24 (D-26): why an automation ended (decided at the tick, or by the owner's Cancel). */
export const AutomationEndReason = z.enum(["once", "end_date", "missed", "cancelled"]);
export type AutomationEndReason = z.infer<typeof AutomationEndReason>;

/** What a create (or update) asks for: a `digest` is created only by the digest module. */
const RequestActionKind = z.enum(["agent_turn", "reminder"]);

export const AutomationTriggerInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("schedule"), schedule: AutomationSchedule }),
  /** The endpoint (URL + signing secret) is created by the save; the secret is in the create response once. */
  z.object({ kind: z.literal("webhook") }),
  z.object({ kind: z.literal("mail"), mailbox: MailboxConfigInput }),
]);
export type AutomationTriggerInput = z.infer<typeof AutomationTriggerInput>;

/** Webhook and mail triggers need an inbound rule; a schedule refuses one (`null` clears it on update). */
function checkInbound(
  trigger: AutomationTriggerInput | undefined,
  inbound: AutomationInbound | null | undefined,
  ctx: z.RefinementCtx,
  creating: boolean,
): void {
  if (!trigger) return;
  if (trigger.kind === "schedule" && inbound) {
    ctx.addIssue({ code: "custom", path: ["inbound"], message: "a schedule has no inbound rule" });
  }
  if (trigger.kind !== "schedule" && (inbound === null || (creating && inbound === undefined))) {
    ctx.addIssue({
      code: "custom",
      path: ["inbound"],
      message: "a webhook or mail trigger needs an inbound rule",
    });
  }
}

/** The fields the 07.24 rules read, as a create or an update carries them. */
interface ActionFields {
  preapprovedTools?: PreapprovedTools | undefined;
  fromApprovalId?: string | undefined;
  actionKind?: "agent_turn" | "reminder" | undefined;
  instructions?: string | undefined;
  reminderNote?: string | undefined;
  model?: AutomationModel | null | undefined;
  trigger?: AutomationTriggerInput | undefined;
  target?: AutomationTarget | undefined;
  dmDelivery?: AutomationDmDelivery | undefined;
  fanOut?: { enabled: boolean } | undefined;
  escalation?: readonly unknown[] | undefined;
  watch?: AutomationWatch | undefined;
  appReview?: unknown;
  source?: unknown;
}

/**
 * 07.24 rules on what a body carries (D-15, D-16, D-24, D-27); an update without a field is re-checked by the API
 * against the stored automation. A reminder: a note but no instructions, a schedule trigger, the person's DM (or a
 * board with "N days before a date"), no fan-out, no escalation, no model. A model: an agent turn into a DM, a new
 * chat each run (`model_needs_new_chat`). A board target names no column exactly when the schedule is a board date.
 */
function checkActionFields(body: ActionFields, ctx: z.RefinementCtx, creating: boolean): void {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  const reminder = body.actionKind === "reminder";
  if (
    body.preapprovedTools?.length &&
    (body.fromApprovalId || reminder || (body.trigger && body.trigger.kind !== "schedule"))
  ) {
    issue("preapprovedTools", "Choose tools only on a schedule you create or edit");
  }
  const schedule = body.trigger?.kind === "schedule" ? body.trigger.schedule : undefined;
  const boardDate = schedule?.kind === "board_date";
  if (reminder) {
    if (body.instructions) issue("instructions", "a reminder has a note, not instructions");
    if (body.trigger && body.trigger.kind !== "schedule") issue("trigger", "a reminder needs a schedule");
    if (
      body.target &&
      body.target.kind !== "dm" &&
      !(body.target.kind === "board" && (boardDate || !schedule))
    ) {
      issue("target", "a reminder goes to the person (or a board's cards before a date)");
    }
    if (body.fanOut?.enabled) issue("fanOut", "a reminder opens no conversations");
    if (body.escalation && body.escalation.length > 0) issue("escalation", "a reminder mentions nobody");
    if (body.model) issue("model", "a reminder runs no model");
  } else {
    if (creating && !body.instructions) issue("instructions", "instructions are required");
    if (body.reminderNote !== undefined && (creating || body.actionKind !== undefined)) {
      issue("reminderNote", "a note belongs to a reminder");
    }
  }
  if (body.model) {
    const target = body.target;
    if (
      (target !== undefined && target.kind !== "dm") ||
      (body.dmDelivery !== undefined && body.dmDelivery !== "new_chat") ||
      (creating && body.dmDelivery === undefined)
    ) {
      issue("model", "model_needs_new_chat");
    }
  }
  if (
    body.watch &&
    (reminder ||
      (body.trigger && body.trigger.kind !== "schedule") ||
      (schedule && !isCronSchedule(schedule)) ||
      (body.target && body.target.kind !== "dm") ||
      body.dmDelivery === "same" ||
      body.fanOut?.enabled)
  ) {
    issue("watch", "a watch repeats in your own agent's chat");
  }
  if (
    body.appReview &&
    (reminder ||
      body.watch ||
      body.source ||
      body.model ||
      body.preapprovedTools?.length ||
      (body.trigger && body.trigger.kind !== "schedule") ||
      (schedule && !isCronSchedule(schedule)) ||
      (body.target && body.target.kind !== "dm") ||
      body.dmDelivery === "same" ||
      body.fanOut?.enabled)
  ) {
    issue("appReview", "a review of an app repeats in your own agent's chat");
  }
  const target = body.target;
  if (target?.kind === "board") {
    // An update without its trigger keeps the stored schedule: the API re-checks the column against it.
    if (target.columnId === undefined && !boardDate && (creating || body.trigger !== undefined)) {
      issue("target", "a board target needs a column");
    }
    if (target.columnId !== undefined && boardDate)
      issue("target", "a date trigger acts on the board's cards");
  } else if (boardDate && target !== undefined) {
    issue("target", "a date trigger needs a board");
  }
}

export const CreateAutomationRequest = z
  .strictObject({
    preapprovedTools: PreapprovedTools.optional(),
    name: AutomationName,
    agentId: Id,
    /** Required for an agent turn; empty for a reminder (07.24, D-16). */
    instructions: z.string().trim().max(AUTOMATION_LIMITS.instructionsMax).default(""),
    /** 07.24 (D-16): absent = `agent_turn` (every 07.6 body). */
    actionKind: RequestActionKind.optional(),
    /** 07.24 (D-16): a reminder's note only. */
    reminderNote: ReminderNote.optional(),
    /** 07.24 (D-15, D-24): an agent turn's own model; absent = the bot's. */
    model: AutomationModel.optional(),
    trigger: AutomationTriggerInput,
    target: AutomationTarget,
    inbound: AutomationInbound.optional(),
    maxRunsPerDay: MaxRunsPerDay.default(AUTOMATION_LIMITS.maxRunsPerDayDefault),
    /** "Created with changes": the natural-language proposal this form was opened from (R5). */
    fromApprovalId: Id.optional(),
    /** 07.17 (D-02, PD-05): one conversation per new item; absent = off. */
    fanOut: AutomationFanOutInput.optional(),
    /** 07.17 (D-08, PD-15): people and teams the bot mentions when it finishes or needs help; absent = none. */
    escalation: EscalationTargets.optional(),
    /** 07.23 (D-15): only with a `dm` target; absent = the server decides (`new_chat` for a personal bot). */
    dmDelivery: AutomationDmDelivery.optional(),
    /** Phase 34 (D-04): a follow-up; only a confirmed `automation.create` proposal creates one (the API checks). */
    source: AutomationSource.optional(),
    /** ADR-0157: makes it a watch; absent = an ordinary automation. */
    watch: AutomationWatch.optional(),
    /** ADR-0173: reviews a mini app; absent = any other automation. Its `instructions` are what the person adds. */
    appReview: AppReviewSettings.optional(),
  })
  .superRefine((body, ctx) => {
    checkInbound(body.trigger, body.inbound, ctx, true);
    checkDmDelivery(body.target, body.dmDelivery, ctx);
    checkActionFields(body, ctx, true);
    if (body.source) {
      for (const i of followUpIssues(body))
        ctx.addIssue({ code: "custom", path: [i.path], message: i.message });
    }
  });
export type CreateAutomationRequest = z.infer<typeof CreateAutomationRequest>;

export const UpdateAutomationRequest = z
  .object({
    preapprovedTools: PreapprovedTools.optional(),
    expectedVersion: z.number().int().positive(),
    name: AutomationName.optional(),
    agentId: Id.optional(),
    instructions: AutomationInstructions.optional(),
    /** 07.24: the action is fixed at creation; the API refuses a change. */
    actionKind: RequestActionKind.optional(),
    reminderNote: ReminderNote.optional(),
    /** 07.24 (D-24): null = back to the bot's model. */
    model: AutomationModel.nullable().optional(),
    trigger: AutomationTriggerInput.optional(),
    target: AutomationTarget.optional(),
    inbound: AutomationInbound.nullable().optional(),
    maxRunsPerDay: MaxRunsPerDay.optional(),
    // Code review WR-08: no defaults on update (a cap left out keeps its stored value).
    fanOut: AutomationFanOutUpdate.optional(),
    escalation: EscalationTargets.optional(),
    /** 07.23 (D-15): applies from the next run; absent = unchanged. */
    dmDelivery: AutomationDmDelivery.optional(),
    /** ADR-0157: new settings of a watch; absent = unchanged. An automation never becomes, or stops being, a watch. */
    watch: AutomationWatch.optional(),
    /** ADR-0173: changed settings of a review; an automation never becomes, or stops being, one. */
    appReview: AppReviewChange.optional(),
    /** Phase 34 (D-04): the source is fixed at creation; an edit that carries one is refused, never dropped. */
    source: z.never({ error: "the source is fixed at creation" }).optional(),
  })
  .superRefine((body, ctx) => {
    const { expectedVersion: _version, ...changes } = body;
    if (Object.values(changes).every((v) => v === undefined)) {
      ctx.addIssue({ code: "custom", message: "nothing to update" });
    }
    checkInbound(body.trigger, body.inbound, ctx, false);
    checkDmDelivery(body.target, body.dmDelivery, ctx);
    checkActionFields(body, ctx, false);
  });
export type UpdateAutomationRequest = z.infer<typeof UpdateAutomationRequest>;

// ---------------------------------------------------------------- responses (D-01, R12, R13)

const PersonRef = z.object({ id: Id, displayName: z.string() });

/** Unguessable public id of a webhook URL (26 random base32 characters, 07.6-10). */
export const WebhookPublicId = z.string().regex(/^[0-9A-Za-z]{26}$/, "invalid webhook id");
export type WebhookPublicId = z.infer<typeof WebhookPublicId>;

/** A Standard Webhooks signing secret (`whsec_` + base64). Appears in a response once: on create and on rotate. */
export const WebhookSecret = z.string().regex(/^whsec_[A-Za-z0-9+/=]{32,120}$/, "invalid webhook secret");
export type WebhookSecret = z.infer<typeof WebhookSecret>;

export const AutomationViewerAction = z.enum(["edit", "run", "pause", "delete"]);
export type AutomationViewerAction = z.infer<typeof AutomationViewerAction>;

/** A review as the person sees it: names that are gone are empty. */
export const AutomationAppReview = z.object({
  ...AppReviewSettings.shape,
  appName: z.string().max(60),
  projectName: z.string().max(200),
});
export type AutomationAppReview = z.infer<typeof AutomationAppReview>;

export const Automation = z.object({
  preapprovedTools: PreapprovedTools.optional(),
  id: Id,
  name: z.string().max(AUTOMATION_LIMITS.nameMax),
  actionKind: AutomationActionKind,
  agent: z.object({ id: Id, displayName: z.string(), personal: z.boolean() }),
  /** Always the creator (P-04): the person whose permissions and budget every run uses. */
  runAs: PersonRef,
  /** Empty for a digest. */
  instructions: z.string().max(AUTOMATION_LIMITS.instructionsMax),
  trigger: z.object({
    kind: AutomationTriggerKind,
    /** The repeating (cron) schedule; null for a once or board-date schedule (07.24: see `schedule`) and other triggers. */
    schedule: CronSchedule.nullable(),
    webhook: z.object({ publicId: WebhookPublicId, url: z.string().max(2048) }).nullable(),
    mailbox: Mailbox.nullable(),
  }),
  target: AutomationTargetView,
  inbound: AutomationInbound.nullable(),
  maxRunsPerDay: z.number().int().positive(),
  status: AutomationStatus,
  pausedBy: PersonRef.nullable(),
  pausedAt: IsoDateTime.nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  nextRunAt: IsoDateTime.nullable(),
  lastRun: z
    .object({ status: AutomationRunStatus, reason: AutomationRunReason.nullable(), at: IsoDateTime })
    .nullable(),
  inboundToday: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** Decided by the API per viewer: a manager pauses and deletes, never edits, resumes or runs (P-04). */
  viewerCan: z.array(AutomationViewerAction),
  /** 07.17 (D-02, PD-16): set by 07.17 servers; absent = off. */
  fanOut: AutomationFanOutView.optional(),
  /** 07.17 (D-08, PD-16): resolved per read (gone targets dropped); absent = none. */
  escalation: z.array(EscalationTargetView).max(FAN_OUT_LIMITS.escalationMax).optional(),
  /**
   * 07.23 (D-15): where a `dm` target's runs land; 07.23 servers always send it (stored default `same`). Absent only
   * from an older server, read as `same`.
   */
  dmDelivery: AutomationDmDelivery.optional(),
  /**
   * 07.24 (D-13, D-14, D-17): the full schedule of a schedule trigger (cron with its end date, once or board date);
   * null for other triggers. Absent from an older server: read `trigger.schedule`.
   */
  schedule: AutomationSchedule.nullable().optional(),
  /** 07.24 (D-26): set when the automation ended (listed under Done); absent or null = not ended. */
  endedAt: IsoDateTime.nullable().optional(),
  endReason: AutomationEndReason.nullable().optional(),
  /** 07.24 (D-15, D-24): the automation's own model; null or absent = the bot's. */
  model: AutomationModel.nullable().optional(),
  /** 07.24 (D-16): a reminder's note; null or absent otherwise. */
  reminderNote: z.string().max(REMINDER_NOTE_MAX).nullable().optional(),
  /** Phase 34 (D-04): what a run reads before its turn; null or absent = nothing (every other automation). */
  source: AutomationSource.nullable().optional(),
  /** ADR-0157: a watch's settings; null or absent = an ordinary automation. */
  watch: AutomationWatch.nullable().optional(),
  /** ADR-0173: reads a mini app every time it runs; null or absent = any other automation. */
  appReview: AutomationAppReview.nullable().optional().catch(null),
});
export type Automation = z.infer<typeof Automation>;

export const CreateAutomationResponse = z.object({
  automation: Automation,
  /** A webhook trigger's signing secret, shown once (R3); never readable again. */
  webhookSecret: WebhookSecret.optional(),
});
export type CreateAutomationResponse = z.infer<typeof CreateAutomationResponse>;

/**
 * The approval view of a bot's natural-language proposal (`automation.create`, plan 07.6-12, R5): what the review shows
 * (`title`, `fields`, the card's words) and the stored draft in request form, so the editor opened with
 * `?draft=<approvalId>` starts from exactly what the bot proposed. Shown only to whoever may see the approval (the
 * run-as person, the decider): the instructions are theirs.
 */
export const AutomationDraftView = z.object({
  type: z.literal("automation_draft"),
  title: z.string().trim().min(1).max(200),
  fields: z
    .array(z.object({ label: z.string().trim().min(1).max(60), value: z.string().trim().min(1).max(500) }))
    .max(12),
  draft: z
    .object({
      name: AutomationName,
      agent: z.object({ id: Id, displayName: z.string().max(200) }),
      runAs: z.object({ id: Id, displayName: z.string().max(200) }),
      /** Empty only for a reminder (07.24). */
      instructions: z.string().trim().max(AUTOMATION_LIMITS.instructionsMax),
      /** 07.24 (D-19): cron (with its end date), once or board date. */
      schedule: AutomationSchedule,
      /** 07.24 (D-16, D-19): absent = an agent turn (every 07.6 draft). */
      actionKind: RequestActionKind.optional(),
      reminderNote: ReminderNote.nullable().optional(),
      /**
       * A channel, a thread or the person's DM: a proposal never targets a webhook or a mailbox (D-02); since 07.24 a
       * board only for "N days before a date" (D-17).
       */
      target: AutomationTargetView,
      maxRunsPerDay: MaxRunsPerDay,
      /** ADR-0157: absent = an ordinary automation. */
      watch: AutomationWatch.nullable().optional(),
      /** ADR-0173: absent = any other automation. */
      appReview: AutomationAppReview.nullable().optional().catch(null),
      status: z.enum(["pending", "applied", "discarded", "expired"]),
      /** The automation it created (applied only). */
      automationId: Id.nullable(),
      /** Applied from the editor with the person's changes ("Created with changes"). */
      edited: z.boolean(),
    })
    .superRefine((d, ctx) => {
      if (d.actionKind !== "reminder" && d.instructions === "") {
        ctx.addIssue({ code: "custom", path: ["instructions"], message: "instructions are required" });
      }
    }),
});
export type AutomationDraftView = z.infer<typeof AutomationDraftView>;

/** `GET /automations?scope=`: `all` (everyone's) needs `automation.manage` (R12). */
export const AutomationListQuery = z.object({ scope: z.enum(["mine", "all"]).default("mine") });
export type AutomationListQuery = z.infer<typeof AutomationListQuery>;

export const AutomationList = z.object({
  automations: z.array(Automation),
  /** The caller's own automations against the organization cap. */
  usage: z.object({ used: z.number().int().nonnegative(), max: z.number().int().nonnegative() }),
  canManage: z.boolean(),
});
export type AutomationList = z.infer<typeof AutomationList>;

export const AutomationRun = z.object({
  id: Id,
  trigger: AutomationRunTrigger,
  status: AutomationRunStatus,
  reason: AutomationRunReason.nullable(),
  scheduledFor: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
  answeredAt: IsoDateTime.nullable(),
  /** The turn started tainted (inbound content, D-02). */
  tainted: z.boolean(),
  /** The message the run was delivered under; null when it never posted. */
  anchor: z.object({ conversationId: Id, messageId: Id, threadRootId: Id }).nullable(),
  /** 07.17 (D-10): conversations this fan-out run opened; null or absent = not a fan-out run. */
  opened: z.number().int().nonnegative().nullable().optional(),
  /**
   * 07.17 code review WR-02: of those, how many wait for a free Work Zone session or the bot's next day (queued again
   * by the platform); null or absent = not a fan-out run.
   */
  waiting: z.number().int().nonnegative().nullable().optional(),
});
export type AutomationRun = z.infer<typeof AutomationRun>;

export const AutomationRunListQuery = z.object({ before: Id.optional() });
export type AutomationRunListQuery = z.infer<typeof AutomationRunListQuery>;

export const AutomationRunList = z.object({
  runs: z.array(AutomationRun).max(AUTOMATION_LIMITS.runsPage),
  nextCursor: Id.nullable(),
});
export type AutomationRunList = z.infer<typeof AutomationRunList>;

/** `POST /automations/:id/run` ("Run now", 202): the `manual` run it queued (or recorded as skipped at a limit). */
export const RunAutomationResponse = z.object({ runId: Id });
export type RunAutomationResponse = z.infer<typeof RunAutomationResponse>;

/** `POST /automations/schedule-preview` (R13): the same code path as save; repeating (cron) schedules only. */
export const SchedulePreviewRequest = CronSchedule;
export type SchedulePreviewRequest = z.infer<typeof SchedulePreviewRequest>;

export const SchedulePreviewResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), next: z.array(IsoDateTime).min(1).max(3) }),
  z.object({
    ok: z.literal(false),
    code: z.enum(["invalid_cron", "invalid_time_zone", "schedule_too_frequent"]),
    minMinutes: z.number().int().positive().optional(),
  }),
]);
export type SchedulePreviewResponse = z.infer<typeof SchedulePreviewResponse>;

// ---------------------------------------------------------------- digest schedule (P-14)

export const Weekday = z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
export type Weekday = z.infer<typeof Weekday>;

const CRON_DAY: Record<Weekday, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/**
 * The digest's cron, derived from its days and time (never typed by the person): `["mon","fri"], "08:30"` →
 * `"30 8 * * 1,5"`. Days are de-duplicated and listed in ascending cron order (Sunday is 0).
 */
export function digestCron(days: readonly Weekday[], time: string): string {
  if (!ClockTime.safeParse(time).success) throw new Error("digestCron: time must be HH:MM");
  if (days.length === 0) throw new Error("digestCron: at least one day");
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  const dow = [...new Set(days.map((d) => CRON_DAY[Weekday.parse(d)]))].sort((a, b) => a - b);
  return `${minute} ${hour} * * ${dow.join(",")}`;
}

export const DigestSection = z.enum(["decisions", "follows", "mentions", "work_zone"]);
export type DigestSection = z.infer<typeof DigestSection>;

const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;

/**
 * The person's digest (R6). The server derives the cron from `days` + `time` (`digestCron`) and computes it in
 * `timeZone` (the browser's, sent on save); sections are re-checked against the reader's access at send time.
 */
export const DigestSettings = z.object({
  enabled: z.boolean(),
  days: z.array(Weekday).min(1).max(7).refine(unique, { message: "days must be unique" }),
  time: ClockTime,
  timeZone: AutomationTimeZone,
  sections: z
    .array(DigestSection)
    .min(1)
    .max(DigestSection.options.length)
    .refine(unique, { message: "sections must be unique" }),
  skipEmpty: z.boolean().default(true),
  /** A bot the person can DM; their personal bot is preselected. */
  agentId: Id,
  /** The AI summary is opt-in and metered (usage kind `digest`); null model = the organization's default. */
  summary: z
    .object({ enabled: z.boolean().default(false), modelRef: ModelRef.nullable().default(null) })
    .default({ enabled: false, modelRef: null }),
});
export type DigestSettings = z.infer<typeof DigestSettings>;

const DigestBot = z.object({
  id: Id,
  displayName: z.string(),
  personal: z.boolean(),
  unitName: z.string().nullable(),
});

/**
 * `PUT /digest`: the settings and the version of the digest they were edited from (`DigestView.version`; null = "I
 * have no digest yet"). A different current version is 409 `version` (a pause from the automations list or another
 * tab is never silently undone, 07.6 review C LO-06). Omitted: last write wins (API clients that do not read first).
 */
export const DigestSaveRequest = DigestSettings.extend({
  expectedVersion: z.number().int().positive().nullable().optional(),
});
export type DigestSaveRequest = z.infer<typeof DigestSaveRequest>;

/** `GET /digest`: the caller's own digest (none yet = `settings: null`, `version: null`). */
export const DigestView = z.object({
  settings: DigestSettings.nullable(),
  /** The digest automation's version, sent back as `DigestSaveRequest.expectedVersion`. */
  version: z.number().int().positive().nullable(),
  automationId: Id.nullable(),
  nextRunAt: IsoDateTime.nullable(),
  lastSentAt: IsoDateTime.nullable(),
  bots: z.array(DigestBot),
});
export type DigestView = z.infer<typeof DigestView>;

/** `POST /digest/preview`: unsaved settings in, the exact Markdown the bot would send now out. */
export const DigestPreviewRequest = DigestSettings;
export type DigestPreviewRequest = z.infer<typeof DigestPreviewRequest>;

export const DigestPreview = z.object({
  markdown: z.string().max(AUTOMATION_LIMITS.mailTextMaxChars),
  empty: z.boolean(),
});
export type DigestPreview = z.infer<typeof DigestPreview>;

/** `POST /digest/test`: where the test digest was posted (the person's DM with the chosen bot). */
export const DigestTestResponse = z.object({ conversationId: Id, messageId: Id });
export type DigestTestResponse = z.infer<typeof DigestTestResponse>;

// ---------------------------------------------------------------- webhook endpoints (D-02, R3, R4)

export const WebhookRejectReason = z.enum(["signature", "timestamp", "too_large", "rate_limited"]);
export type WebhookRejectReason = z.infer<typeof WebhookRejectReason>;

/** One accepted or duplicate event (`automation_events`); rejected requests leave no row, only the endpoint's line. */
export const WebhookDelivery = z.object({
  id: Id,
  receivedAt: IsoDateTime,
  result: z.enum(["accepted", "duplicate", "not_run"]),
  /** Why an accepted event did not run (an `AutomationRunReason` or an inbound code). */
  reason: z.string().max(64).nullable(),
  duplicateCount: z.number().int().nonnegative(),
  link: z
    .object({
      conversationId: Id,
      messageId: Id,
      threadRootId: Id.nullable(),
      cardNumber: z.string().max(32).nullable(),
    })
    .nullable(),
});
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;

/** `GET /automations/:id/webhook`: never the secret (it is shown once, on create and on rotate). */
export const WebhookEndpoint = z.object({
  publicId: WebhookPublicId,
  url: z.string().max(2048),
  secretSetAt: IsoDateTime,
  /** The previous secret still verifies until then (24 h after a rotation). */
  previousValidUntil: IsoDateTime.nullable(),
  lastRejectedAt: IsoDateTime.nullable(),
  lastRejectedReason: WebhookRejectReason.nullable(),
  deliveries: z.array(WebhookDelivery).max(10),
  /** The latest accepted payload (parsed JSON), to pick pointers from; untrusted, rendered as text only. */
  lastPayload: z.unknown().nullable(),
});
export type WebhookEndpoint = z.infer<typeof WebhookEndpoint>;

export const RotateWebhookSecretResponse = z.object({
  secret: WebhookSecret,
  previousValidUntil: IsoDateTime,
});
export type RotateWebhookSecretResponse = z.infer<typeof RotateWebhookSecretResponse>;

// ---------------------------------------------------------------- mailbox test (R8)

/** `POST /mailboxes/test`: try the connection without saving (strict like the config: no credential field). */
export const MailboxTestRequest = MailboxConfigInput.omit({ pollIntervalMinutes: true });
export type MailboxTestRequest = z.infer<typeof MailboxTestRequest>;

export const MailboxTestResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), messages: z.number().int().nonnegative() }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      "auth_failed",
      "unreachable",
      "host_not_allowed",
      "folder_missing",
      "certificate",
      "unknown",
    ]),
  }),
]);
export type MailboxTestResult = z.infer<typeof MailboxTestResult>;

// ---------------------------------------------------------------- editor options (R12, R13)

/** `GET /automations/options`: what the caller may create, with which bots, within which caps. */
export const AutomationOptions = z.object({
  canCreate: z.boolean(),
  canWebhook: z.boolean(),
  bots: z.array(
    z.object({
      id: Id,
      displayName: z.string(),
      personal: z.boolean(),
      unitName: z.string().nullable(),
      /** The bot's cell is configured and running (a run would be delivered). */
      ready: z.boolean(),
    }),
  ),
  caps: z.object({
    maxAutomationsPerUser: z.number().int().nonnegative(),
    used: z.number().int().nonnegative(),
    minScheduleMinutes: z.number().int().positive(),
    maxInboundPerHour: z.number().int().nonnegative(),
    maxRunsPerDayCap: z.number().int().positive(),
  }),
  /** Per bot id: its daily turn limit, null when unlimited. */
  botDailyLimit: z.record(Id, z.number().int().nonnegative().nullable()),
  /** 07.24 (D-24): whether the form offers a model per automation (`MODEL_PER_AUTOMATION_ENABLED`); absent = no. */
  modelPerAutomation: z.boolean().optional(),
});
export type AutomationOptions = z.infer<typeof AutomationOptions>;

export const AutomationTargetOptionsQuery = z.object({ agentId: Id });
export type AutomationTargetOptionsQuery = z.infer<typeof AutomationTargetOptionsQuery>;

export const AutomationTargetOptions = z.object({
  conversations: z.array(
    z.object({
      conversationId: Id,
      name: z.string(),
      layout: z.enum(["text", "board"]),
      disabledReason: z.enum(["agent_not_member", "target_not_postable"]).nullable(),
      columns: z.array(z.object({ id: Id, name: z.string(), category: BoardColumnCategory })),
      /** 07.24 (D-17): a board's record-template date fields ("N days before a date"); absent = none offered. */
      dateFields: z.array(z.object({ key: BoardFieldKey, label: z.string().max(200) })).optional(),
    }),
  ),
});
export type AutomationTargetOptions = z.infer<typeof AutomationTargetOptions>;

// ---------------------------------------------------------------- Scheduled (07.24 D-20, D-26)

/** `GET /agents/:agentId/scheduled?tab=`: the person's schedule automations on this agent, not ended or ended. */
export const ScheduledListQuery = z.object({ tab: z.enum(["upcoming", "done"]).default("upcoming") });
export type ScheduledListQuery = z.infer<typeof ScheduledListQuery>;

const SCHEDULED_LIST_MAX = 200;

/** One row of the Scheduled page: a reminder or an agent run with a schedule trigger (never a digest, webhook or mail). */
export const ScheduledItem = z.object({
  id: Id,
  actionKind: RequestActionKind,
  name: z.string().max(AUTOMATION_LIMITS.nameMax),
  reminderNote: z.string().max(REMINDER_NOTE_MAX).nullable(),
  schedule: AutomationSchedule,
  target: AutomationTargetView,
  nextRunAt: IsoDateTime.nullable(),
  endedAt: IsoDateTime.nullable(),
  endReason: AutomationEndReason.nullable(),
  status: AutomationStatus,
  /** Decided by the API (the owner, not ended). */
  canCancel: z.boolean(),
  /** ADR-0157: a watch's settings; null or absent = an ordinary item. */
  watch: AutomationWatch.nullable().optional(),
  appReview: AutomationAppReview.nullable().optional().catch(null),
  version: z.int().positive().optional(),
  /** 07.24 (D-15, D-24): the item's own model (the row's model label); null or absent = the agent's. */
  model: AutomationModel.nullable().optional(),
  /** The last run's outcome (the row's "skipped: its model is no longer allowed" line); null or absent = never ran. */
  lastRun: z
    .object({ status: AutomationRunStatus, reason: AutomationRunReason.nullable(), at: IsoDateTime })
    .nullable()
    .optional(),
});
export type ScheduledItem = z.infer<typeof ScheduledItem>;

export const ScheduledList = z.object({ items: z.array(ScheduledItem).max(SCHEDULED_LIST_MAX) });
export type ScheduledList = z.infer<typeof ScheduledList>;

/** `POST /automations/:id/cancel`: it ends now (409 `automation_ended` when it already had). */
export const AutomationCancelResponse = z.object({
  automationId: Id,
  endedAt: IsoDateTime,
  endReason: z.literal("cancelled"),
});
export type AutomationCancelResponse = z.infer<typeof AutomationCancelResponse>;

// ---------------------------------------------------------------- reminder tools (07.24 D-18, D-19)
//
// `ocw_reminder_create`, `ocw_reminder_list`, `ocw_reminder_cancel`: personal agents, owner turns only, decided in the
// API's agent channel as the turn's human. Strict bodies with only the turn, the bot and the intent: the person, the
// conversation and the model come from the turn, never from the model. Every time is a local wall time plus a zone
// (the model reads "Tuesday at 9" with the person's zone and today's date from its turn context); the server never
// parses natural language.

/** The refusals the model reads (HTTP 200 `{ok: false, code, sentence}`, the `ocw_chat_open` contract). */
export const ReminderRefusal = z.enum([
  "not_in_turn",
  "not_personal",
  "not_owner_turn",
  "agent_off",
  "not_allowed",
  "tainted",
  "reminder_cap",
  "automation_cap",
  "once_too_soon",
  "once_too_far",
  "ends_before_first_run",
  "invalid_cron",
  "schedule_too_frequent",
  "target_refused",
  "agent_unavailable",
  "board_not_readable",
  "board_date_field_unknown",
  "not_found",
  "automation_ended",
]);
export type ReminderRefusal = z.infer<typeof ReminderRefusal>;

/** One fixed sentence per refusal (no placeholders, no ids, at most 300 characters). */
export const REMINDER_TOOL_SENTENCES: Readonly<Record<ReminderRefusal, string>> = {
  not_in_turn: "Reminders are not available on this turn.",
  not_personal: "Only a personal agent can set reminders. Ask the person to set one in their own agent.",
  not_owner_turn: "You can set reminders only while working for your owner.",
  agent_off: "This agent is turned off, so it can't set reminders now.",
  not_allowed: "This person can't create scheduled tasks in this workspace.",
  tainted:
    "After reading outside content you can't set up something that runs later. Ask the person to set it up in Tools → Jobs.",
  reminder_cap: `This person already has ${REMINDER_CAP_PER_BOT} active reminders and tasks with you. Ask them to cancel one first.`,
  automation_cap:
    "This person already has as many repeating scheduled tasks as this workspace allows. Ask them to cancel one in Tools → Jobs first.",
  once_too_soon: `Pick a time at least ${ONCE_MIN_LEAD_MINUTES} minutes from now.`,
  once_too_far: "Pick a date within a year.",
  ends_before_first_run: "The end date is before the first run. Pick a later end date.",
  invalid_cron: "That schedule isn't valid. Send five cron fields and an IANA time zone.",
  schedule_too_frequent: "That schedule repeats too often for this workspace. Pick a longer interval.",
  target_refused: "That can't be delivered there. Deliver it to the person's chats with you instead.",
  agent_unavailable: "This agent isn't available to run that task.",
  board_not_readable: "The person can't read that board, so nothing can be scheduled on it.",
  board_date_field_unknown: "That board has no date field with that key. Pick one of its date fields.",
  not_found: "There is no reminder or task with that id for this person.",
  automation_ended: "That reminder or task has already ended.",
};

/** `POST /agent-channel/v1/reminders`: a notice at a time (created now) or an agent run later (a proposal to approve). */
export const AgentChannelReminderCreate = z
  .strictObject({
    eventId: Id,
    agentId: Id,
    /** `notice`: a reminder the person gets in Notices; `agent_run`: you run `prompt` then (after their approval). */
    kind: z.enum(["notice", "agent_run"]),
    name: AutomationName,
    note: ReminderNote.optional(),
    prompt: AutomationInstructions.optional(),
    when: AutomationSchedule,
    /** The board of a `board_date` schedule, and only then. */
    boardId: Id.optional(),
  })
  .superRefine((body, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (body.kind === "notice" && body.prompt !== undefined) issue("prompt", "a notice runs nothing");
    if (body.kind === "agent_run" && body.prompt === undefined)
      issue("prompt", "an agent run needs a prompt");
    if (body.kind === "agent_run" && body.note !== undefined) issue("note", "a note belongs to a notice");
    if ((body.when.kind === "board_date") !== (body.boardId !== undefined)) {
      issue("boardId", "a board_date schedule names its board, and only it does");
    }
  });
export type AgentChannelReminderCreate = z.infer<typeof AgentChannelReminderCreate>;

const ReminderRefused = z.object({
  ok: z.literal(false),
  code: ReminderRefusal,
  sentence: z.string().max(300),
});

export const AgentChannelReminderCreateResponse = z.union([
  z.object({ ok: z.literal(true), status: z.literal("created"), automationId: Id }),
  z.object({
    ok: z.literal(true),
    status: z.literal("proposed"),
    approvalId: Id,
    /** The API's sentence asking the person to approve it in Approvals (the model relays it). */
    sentence: z.string().max(500).optional(),
  }),
  ReminderRefused,
]);
export type AgentChannelReminderCreateResponse = z.infer<typeof AgentChannelReminderCreateResponse>;

/** `POST /agent-channel/v1/reminders/list`: this owner's reminders and scheduled tasks with this bot. */
export const AgentChannelReminderList = z.strictObject({ eventId: Id, agentId: Id });
export type AgentChannelReminderList = z.infer<typeof AgentChannelReminderList>;

export const ReminderListItem = z.object({
  automationId: Id,
  kind: z.enum(["notice", "agent_run"]),
  name: z.string().max(AUTOMATION_LIMITS.nameMax),
  when: AutomationSchedule,
  nextRunAt: IsoDateTime.nullable(),
  /** ADR-0157: only on a watch: its settings and the version a change of them names. */
  watch: AutomationWatch.optional(),
  /** ADR-0173: only on the review of an app: what a change of it may name. */
  appReview: AppReviewChange.pick({ tellAt: true, perNight: true }).optional(),
  version: z.int().positive().optional(),
});
export type ReminderListItem = z.infer<typeof ReminderListItem>;

export const AgentChannelReminderListResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), items: z.array(ReminderListItem).max(REMINDER_CAP_PER_BOT) }),
  ReminderRefused,
]);
export type AgentChannelReminderListResponse = z.infer<typeof AgentChannelReminderListResponse>;

/** `POST /agent-channel/v1/reminders/cancel`: one of this owner's reminders or tasks with this bot ends now. */
export const AgentChannelReminderCancel = z.strictObject({ eventId: Id, agentId: Id, automationId: Id });
export type AgentChannelReminderCancel = z.infer<typeof AgentChannelReminderCancel>;

export const AgentChannelReminderCancelResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  ReminderRefused,
]);
export type AgentChannelReminderCancelResponse = z.infer<typeof AgentChannelReminderCancelResponse>;

// ---------------------------------------------------------------- realtime (ids only, on `user:<runAs>`)

/** `automation.updated` on `user:<runAs>` (and managers' lists refetch). */
export const AutomationUpdatedEvent = z.strictObject({ automationId: Id });
export type AutomationUpdatedEvent = z.infer<typeof AutomationUpdatedEvent>;

/** `automation_run.updated` on `user:<runAs>` for every run status change. */
export const AutomationRunUpdatedEvent = z.strictObject({ automationId: Id, runId: Id });
export type AutomationRunUpdatedEvent = z.infer<typeof AutomationRunUpdatedEvent>;

// The cell may propose only these edits. Agent identity, target, model, credentials and
// automatic tool grants are never supplied by the model. The server binds the owner.
const origin = { eventId: Id, agentId: Id };
const revision = { ...origin, automationId: Id, expectedVersion: z.int().positive() };
export const AutomationManagementChange = z.discriminatedUnion("action", [
  z
    .strictObject({
      ...revision,
      action: z.literal("update"),
      name: AutomationName.optional(),
      instructions: AutomationInstructions.optional(),
      reminderNote: ReminderNote.optional(),
      when: AutomationSchedule.optional(),
      maxRunsPerDay: MaxRunsPerDay.optional(),
      watch: AutomationWatchChange.optional(),
      /** ADR-0173: only on the review of an app. */
      appReview: AppReviewChange.optional(),
    })
    .refine(
      (v) =>
        [v.name, v.instructions, v.reminderNote, v.when, v.maxRunsPerDay, v.watch, v.appReview].some(
          (x) => x !== undefined,
        ),
      "Include at least one change",
    ),
  z.strictObject({ ...revision, action: z.enum(["pause", "resume", "run"]) }),
]);
export type AutomationManagementChange = z.infer<typeof AutomationManagementChange>;
/**
 * ADR-0157: a change of a watch's rhythm, or a pause, and nothing else. It carries no text, so on a watch it is the one
 * change that may be proposed after outside content (the watch's own chat always holds some). The card still decides.
 * The review of an app (ADR-0173) is the same.
 */
export function changesOnlyWatch(change: Record<string, unknown>): boolean {
  const text = ["name", "instructions", "reminderNote", "when", "maxRunsPerDay"];
  return (
    change.action === "pause" ||
    (change.action === "update" &&
      (change.watch !== undefined || change.appReview !== undefined) &&
      text.every((k) => change[k] === undefined))
  );
}
export const AgentChannelAutomationManage = z.discriminatedUnion("action", [
  z.strictObject({ ...origin, action: z.literal("list"), before: Id.optional() }),
  z.strictObject({ ...origin, action: z.literal("get"), automationId: Id }),
  z.strictObject({ ...origin, action: z.literal("runs"), automationId: Id, before: Id.optional() }),
  z.strictObject({ ...origin, action: z.literal("preview"), when: CronSchedule }),
  ...AutomationManagementChange.options,
]);
export type AgentChannelAutomationManage = z.infer<typeof AgentChannelAutomationManage>;

const ManagedItem = z.strictObject({
  automationId: Id,
  name: AutomationName,
  status: AutomationStatus,
  version: z.int().positive(),
  when: AutomationSchedule,
  nextRunAt: IsoDateTime.nullable(),
  endedAt: IsoDateTime.nullable(),
  actionKind: z.enum(["agent_turn", "reminder"]),
});
export const AgentChannelAutomationManageResponse = z.union([
  z.strictObject({
    ok: z.literal(true),
    action: z.literal("list"),
    items: z.array(ManagedItem).max(30),
    nextCursor: Id.nullable(),
  }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal("get"),
    item: ManagedItem.extend({
      instructions: z.string().max(AUTOMATION_LIMITS.instructionsMax),
      reminderNote: ReminderNote.nullable(),
      maxRunsPerDay: MaxRunsPerDay,
      preapprovedToolCount: z.int().nonnegative(),
      watch: AutomationWatch.nullable().optional(),
      /** ADR-0173: only on the review of an app. */
      appReview: AppReviewSettings.optional(),
    }),
  }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal("runs"),
    runs: z
      .array(
        AutomationRun.pick({
          id: true,
          trigger: true,
          status: true,
          reason: true,
          createdAt: true,
          scheduledFor: true,
          answeredAt: true,
        }),
      )
      .max(AUTOMATION_LIMITS.runsPage),
    nextCursor: Id.nullable(),
  }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal("preview"),
    next: z.array(IsoDateTime).min(1).max(3),
  }),
  z.strictObject({
    ok: z.literal(true),
    action: z.enum(["update", "pause", "resume", "run"]),
    status: z.literal("proposed"),
    approvalId: Id,
  }),
  z.strictObject({ ok: z.literal(false), code: z.string(), sentence: z.string().max(500) }),
]);
export type AgentChannelAutomationManageResponse = z.infer<typeof AgentChannelAutomationManageResponse>;
