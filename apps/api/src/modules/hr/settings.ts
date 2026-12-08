import {
  HR_RAISE_LEAD_DAYS_DEFAULT,
  HR_TIME_DEFAULTS,
  HrProfileFields,
  type HrSettings,
  type HrSettingsPatch,
  isKnownTimeZone,
} from "@ocw/contracts";
import { conversations, hrSettings, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { liveHrAgentId } from "./access";
import { requireLiveCalendar } from "./groups";
import { nextHrRunAt } from "./schedule";
import { requireWorkersChannel, setWorkersChannel } from "./workers-channel";

/**
 * Phase 07.19 (D-24, D-28; ADR-0054): the organization's HR settings, one row per organization (RLS keeps it to the
 * tenant; every member may read it, only the HR lens or a user-less job writes it). No row = HR is not set up.
 * Every write that touches the schedule (calc day, calc time or time zone) stores `next_run_at`, the next calc instant
 * in the organization's zone (07.19-12, D-28); setup stores it too (`storeNextRun`). The minute tick reads it.
 * 07.20 (D-24, D-27, D-30, PD-22, PD-28, PD-30, PD-31): the view also answers the time settings (the column defaults
 * when never set) and a patch writes them; the default calendar must be a live calendar of the tenant, the workers
 * channel a live public channel (the HR agent joins it), and `clockFrom` is only ever set by a manager here.
 * 07.21 (D-21, D-41, PD-07, PD-11): the view answers `profileFields` (what HR collects about each person; a stored list
 * that no longer parses reads as none) and `raiseLeadDays`; a patch writes them, audited as field names only.
 */

export type HrSettingsRow = typeof hrSettings.$inferSelect;

/** What the API answers before setup: the column defaults, no agent. */
const DEFAULTS: HrSettings = {
  agentId: null,
  timeZone: "UTC",
  calcDay: 24,
  calcTime: "09:00",
  chaseDay: 29,
  chaseTime: "09:00",
  fxDeviationPercent: "5",
  managersConversationId: null,
  preset: null,
  nextRunAt: null,
  ...HR_TIME_DEFAULTS,
  breakTypes: [...HR_TIME_DEFAULTS.breakTypes],
  calendarId: null,
  workersConversationId: null,
  clockFrom: null,
  raiseLeadDays: HR_RAISE_LEAD_DAYS_DEFAULT,
  profileFields: [],
};

/** The organization's profile fields as stored (the column's check bounds them; anything unparseable reads as none). */
export function profileFieldsOf(row: Pick<HrSettingsRow, "profileFields"> | null): HrProfileFields {
  if (!row) return [];
  const parsed = HrProfileFields.safeParse(row.profileFields);
  return parsed.success ? parsed.data : [];
}

export async function readHrSettingsRow(tx: Tx): Promise<HrSettingsRow | null> {
  const [row] = await tx.select().from(hrSettings).limit(1);
  return row ?? null;
}

export async function toSettingsView(tx: Tx, row: HrSettingsRow | null): Promise<HrSettings> {
  if (!row) return DEFAULTS;
  return {
    agentId: await liveHrAgentId(tx, row.agentId),
    timeZone: row.timeZone,
    calcDay: row.calcDay,
    calcTime: row.calcTime,
    chaseDay: row.chaseDay,
    chaseTime: row.chaseTime,
    fxDeviationPercent: row.fxDeviationPercent,
    managersConversationId: row.managersConversationId,
    preset: row.preset === "A" ? "A" : null,
    nextRunAt: row.nextRunAt === null ? null : new Date(row.nextRunAt).toISOString(),
    timeCheckTime: row.timeCheckTime,
    breakTypes: row.breakTypes as string[],
    minWorkedMinutes: row.minWorkedMinutes,
    weeklyDeviationPercent: row.weeklyDeviationPercent,
    longDayMinutes: row.longDayMinutes,
    longBreakMinutes: row.longBreakMinutes,
    calendarId: row.calendarId,
    workersConversationId: row.workersConversationId,
    clockFrom: row.clockFrom,
    raiseLeadDays: row.raiseLeadDays ?? HR_RAISE_LEAD_DAYS_DEFAULT,
    profileFields: profileFieldsOf(row),
  };
}

/** The settings view (defaults before setup). */
export async function readHrSettings(tx: Tx): Promise<HrSettings> {
  return toSettingsView(tx, await readHrSettingsRow(tx));
}

/** The fields the calc instant depends on: changing any of them recomputes `next_run_at` from now. */
const SCHEDULE_FIELDS = ["timeZone", "calcDay", "calcTime"] as const;

/**
 * Stores the next calc instant after `now` for the organization's current settings (setup: a new row, a preset, or a
 * row that has none yet). The tick advances it from there.
 */
export async function storeNextRun(tx: Tx, settingsId: string, now: Date = new Date()): Promise<void> {
  const [row] = await tx.select().from(hrSettings).where(eq(hrSettings.id, settingsId)).limit(1);
  if (!row) throw new Error("hr settings row not found");
  await tx
    .update(hrSettings)
    .set({ nextRunAt: nextHrRunAt(row, now).toISOString(), updatedAt: sql`now()` })
    .where(eq(hrSettings.id, row.id));
}

const FIELDS = [
  "timeZone",
  "calcDay",
  "calcTime",
  "chaseDay",
  "chaseTime",
  "fxDeviationPercent",
  "managersConversationId",
  "timeCheckTime",
  "breakTypes",
  "minWorkedMinutes",
  "weeklyDeviationPercent",
  "longDayMinutes",
  "longBreakMinutes",
  "calendarId",
  "workersConversationId",
  "clockFrom",
  "raiseLeadDays",
  "profileFields",
] as const;

/** JSON with object keys sorted (jsonb returns keys in its own order, so stored and patched objects compare by value). */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}

/** Whether a patched value differs from the stored one (break types and profile fields compare by value). */
function differs(next: unknown, stored: unknown): boolean {
  if (Array.isArray(next)) return canonical(next) !== canonical(stored);
  return next !== stored;
}

/**
 * Applies a manager's patch (the caller holds the HR lens). 409 `not_set_up` before setup; 400 for an unknown time zone
 * or a managers conversation the caller cannot see. A change to the calc day, calc time or time zone recomputes
 * `next_run_at` from `now`. Audited `hr.settings_updated { changed }` (field names only) when something changed.
 * 07.20: 400 `calendar_not_found` for a calendar that is not live; 400 `not_a_channel` for a workers channel that is
 * not a live public channel; a new workers channel gets the HR agent and `hr.workers_channel_set { conversationId }`.
 */
export async function writeHrSettings(
  core: Pick<Core, "audit" | "realtime">,
  tx: Tx,
  patch: HrSettingsPatch,
  now: Date = new Date(),
): Promise<HrSettings> {
  const row = await readHrSettingsRow(tx);
  if (!row) throw new HttpError(409, "not_set_up", "Set HR up first");
  if (patch.timeZone !== undefined && !isKnownTimeZone(patch.timeZone)) {
    throw new HttpError(400, "bad_request", "Unknown time zone");
  }
  if (patch.managersConversationId) {
    const [conv] = await tx
      .select({ id: conversations.id, kind: conversations.kind })
      .from(conversations)
      .where(eq(conversations.id, patch.managersConversationId))
      .limit(1);
    if (!conv) throw new HttpError(400, "conversation_not_found", "That conversation does not exist");
    // Code review IN-03: the build posts the month card only into a channel; anything else would be stored and ignored.
    if (conv.kind !== "channel") {
      throw new HttpError(400, "not_a_channel", "Choose a channel for the HR managers' posts");
    }
  }
  const changed = FIELDS.filter((k) => patch[k] !== undefined && differs(patch[k], row[k]));
  if (changed.length === 0) return toSettingsView(tx, row);
  if (changed.includes("calendarId") && patch.calendarId) await requireLiveCalendar(tx, patch.calendarId);
  const workers =
    changed.includes("workersConversationId") && patch.workersConversationId
      ? await requireWorkersChannel(tx, patch.workersConversationId)
      : null;
  const values: Partial<HrSettingsRow> = {};
  for (const k of changed) Object.assign(values, { [k]: patch[k] });
  if (changed.some((k) => (SCHEDULE_FIELDS as readonly string[]).includes(k))) {
    const schedule = {
      timeZone: values.timeZone ?? row.timeZone,
      calcDay: values.calcDay ?? row.calcDay,
      calcTime: values.calcTime ?? row.calcTime,
    };
    values.nextRunAt = nextHrRunAt(schedule, now).toISOString();
  }
  const [updated] = await tx
    .update(hrSettings)
    .set({ ...values, updatedAt: sql`now()` })
    .where(eq(hrSettings.id, row.id))
    .returning();
  if (!updated) throw new Error("hr settings update failed");
  await core.audit.record(tx, {
    action: "hr.settings_updated",
    resourceType: "hr_settings",
    resourceId: row.id,
    metadata: { changed: [...changed] },
  });
  if (workers) await setWorkersChannel(tx, core, row.id, row.agentId, workers);
  return toSettingsView(tx, (await readHrSettingsRow(tx)) ?? updated);
}
