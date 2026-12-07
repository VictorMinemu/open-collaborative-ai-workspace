import { type HrSettings, type HrSettingsPatch, isKnownTimeZone } from "@ocw/contracts";
import { conversations, hrSettings, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { liveHrAgentId } from "./access";

/**
 * Phase 07.19 (D-24, D-28; ADR-0054): the organization's HR settings, one row per organization (RLS keeps it to the
 * tenant; every member may read it, only the HR lens or a user-less job writes it). No row = HR is not set up.
 * Plan 12 adds the next run time to every write.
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
};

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
  };
}

/** The settings view (defaults before setup). */
export async function readHrSettings(tx: Tx): Promise<HrSettings> {
  return toSettingsView(tx, await readHrSettingsRow(tx));
}

const FIELDS = [
  "timeZone",
  "calcDay",
  "calcTime",
  "chaseDay",
  "chaseTime",
  "fxDeviationPercent",
  "managersConversationId",
] as const;

/**
 * Applies a manager's patch (the caller holds the HR lens). 409 `not_set_up` before setup; 400 for an unknown time zone
 * or a managers conversation the caller cannot see. Audited `hr.settings_updated { changed }` (field names only) when
 * something changed.
 */
export async function writeHrSettings(
  core: Pick<Core, "audit">,
  tx: Tx,
  patch: HrSettingsPatch,
): Promise<HrSettings> {
  const row = await readHrSettingsRow(tx);
  if (!row) throw new HttpError(409, "not_set_up", "Set HR up first");
  if (patch.timeZone !== undefined && !isKnownTimeZone(patch.timeZone)) {
    throw new HttpError(400, "bad_request", "Unknown time zone");
  }
  if (patch.managersConversationId) {
    const [conv] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.id, patch.managersConversationId))
      .limit(1);
    if (!conv) throw new HttpError(400, "conversation_not_found", "That conversation does not exist");
  }
  const changed = FIELDS.filter((k) => patch[k] !== undefined && patch[k] !== row[k]);
  if (changed.length === 0) return toSettingsView(tx, row);
  const values: Partial<HrSettingsRow> = {};
  for (const k of changed) Object.assign(values, { [k]: patch[k] });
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
  return toSettingsView(tx, updated);
}
