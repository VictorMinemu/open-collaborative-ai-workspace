import { z } from "zod";
import { ModelRef } from "./ai-generation";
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

/** `digest` automations are created only by the digest module (one per user, P-14), never through this API. */
export const AutomationActionKind = z.enum(["agent_turn", "digest"]);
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
export const AutomationRunReason = z.enum([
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
export const CronSchedule = z.object({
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

/**
 * The words of a schedule (UI-SPEC § Copy › Trigger summaries), from its cron with the editor's presets: `Every hour at
 * :15`, `Every day at 8:30 AM`, `Weekdays at 9:00 AM`, `Fridays at 5:00 PM` / `Mondays and Thursdays at 9:00 AM`,
 * `Monthly on day 3 at 6:00 PM` / `Monthly on the last day at 11:45 PM`; any other cron is `Custom schedule ({cron})`.
 * The run card (07.6-09) and the web (07.6-15) share it, so a card and the list never word one schedule two ways.
 */
export function scheduleSummary(cron: string): string {
  const custom = `Custom schedule (${cron.trim()})`;
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return custom;
  const [min, hour, dom, month, dow] = f as [string, string, string, string, string];
  // 07.17 (D-01): `*/N * * * *`. Only a step that divides the hour fires every N minutes (`*/7` restarts at :00).
  const step = /^\*\/([1-9][0-9]?)$/.exec(min);
  if (step && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    const n = Number(step[1]);
    if (n < 60 && 60 % n === 0) return n === 1 ? "Every minute" : `Every ${n} minutes`;
    return custom;
  }
  if (!MINUTE_RE.test(min) || month !== "*") return custom;
  const minute = Number(min);
  if (hour === "*" && dom === "*" && dow === "*") return `Every hour at :${String(minute).padStart(2, "0")}`;
  if (!HOUR_RE.test(hour)) return custom;
  const at = clock(Number(hour), minute);
  if (dom === "*" && dow === "*") return `Every day at ${at}`;
  if (dom === "*" && dow === "1-5") return `Weekdays at ${at}`;
  if (dom === "*" && /^[0-7](?:,[0-7])*$/.test(dow)) {
    // Monday first, Sunday (0 or 7) last, each day once.
    const days = [...new Set(dow.split(",").map((d) => Number(d) % 7))].sort(
      (a, b) => ((a + 6) % 7) - ((b + 6) % 7),
    );
    // A digest's days are a list (`digestCron`): Monday to Friday reads as the preset, all seven as every day.
    if (days.length === 7) return `Every day at ${at}`;
    if (days.join(",") === "1,2,3,4,5") return `Weekdays at ${at}`;
    return `${listWords(days.map((d) => WEEKDAY_PLURALS[d] as string))} at ${at}`;
  }
  if (dow === "*" && dom === "L") return `Monthly on the last day at ${at}`;
  if (dow === "*" && /^(?:[1-9]|1[0-9]|2[0-8])$/.test(dom)) return `Monthly on day ${dom} at ${at}`;
  return custom;
}

// ---------------------------------------------------------------- targets (P-08, R2; stable ids only)

const ChannelTarget = z.object({ kind: z.literal("channel"), conversationId: Id });
const ThreadTarget = z.object({ kind: z.literal("thread"), conversationId: Id, threadRootMessageId: Id });
/** The run-as person's own DM with the bot (`ensureAgentDm`); the only target of a personal bot. */
const DmTarget = z.object({ kind: z.literal("dm") });
/** Each run creates a 07.1 board card "{name} · {date}" in this column and posts the run card as its first reply. */
const BoardTarget = z.object({ kind: z.literal("board"), conversationId: Id, columnId: Id });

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

export const CreateAutomationRequest = z
  .object({
    name: AutomationName,
    agentId: Id,
    instructions: AutomationInstructions,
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
  })
  .superRefine((body, ctx) => {
    checkInbound(body.trigger, body.inbound, ctx, true);
    checkDmDelivery(body.target, body.dmDelivery, ctx);
  });
export type CreateAutomationRequest = z.infer<typeof CreateAutomationRequest>;

export const UpdateAutomationRequest = z
  .object({
    expectedVersion: z.number().int().positive(),
    name: AutomationName.optional(),
    agentId: Id.optional(),
    instructions: AutomationInstructions.optional(),
    trigger: AutomationTriggerInput.optional(),
    target: AutomationTarget.optional(),
    inbound: AutomationInbound.nullable().optional(),
    maxRunsPerDay: MaxRunsPerDay.optional(),
    // Code review WR-08: no defaults on update (a cap left out keeps its stored value).
    fanOut: AutomationFanOutUpdate.optional(),
    escalation: EscalationTargets.optional(),
    /** 07.23 (D-15): applies from the next run; absent = unchanged. */
    dmDelivery: AutomationDmDelivery.optional(),
  })
  .superRefine((body, ctx) => {
    const { expectedVersion: _version, ...changes } = body;
    if (Object.values(changes).every((v) => v === undefined)) {
      ctx.addIssue({ code: "custom", message: "nothing to update" });
    }
    checkInbound(body.trigger, body.inbound, ctx, false);
    checkDmDelivery(body.target, body.dmDelivery, ctx);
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

export const Automation = z.object({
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
  draft: z.object({
    name: AutomationName,
    agent: z.object({ id: Id, displayName: z.string().max(200) }),
    runAs: z.object({ id: Id, displayName: z.string().max(200) }),
    instructions: AutomationInstructions,
    schedule: AutomationSchedule,
    /** A channel, a thread or the person's DM: a proposal never targets a board, a webhook or a mailbox (D-02). */
    target: AutomationTargetView,
    maxRunsPerDay: MaxRunsPerDay,
    status: z.enum(["pending", "applied", "discarded", "expired"]),
    /** The automation it created (applied only). */
    automationId: Id.nullable(),
    /** Applied from the editor with the person's changes ("Created with changes"). */
    edited: z.boolean(),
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
    }),
  ),
});
export type AutomationTargetOptions = z.infer<typeof AutomationTargetOptions>;

// ---------------------------------------------------------------- realtime (ids only, on `user:<runAs>`)

/** `automation.updated` on `user:<runAs>` (and managers' lists refetch). */
export const AutomationUpdatedEvent = z.strictObject({ automationId: Id });
export type AutomationUpdatedEvent = z.infer<typeof AutomationUpdatedEvent>;

/** `automation_run.updated` on `user:<runAs>` for every run status change. */
export const AutomationRunUpdatedEvent = z.strictObject({ automationId: Id, runId: Id });
export type AutomationRunUpdatedEvent = z.infer<typeof AutomationRunUpdatedEvent>;
