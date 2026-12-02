import {
  DEFAULT_WORK_ZONE_USER_PREFERENCES,
  type PermissionMode,
  UpdateWorkZoneUserPreferencesRequest,
  WorkZoneUserPreferences,
} from "@ocw/contracts";
import { type Tx, tenantOf, workZoneUserPreferences } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { type App, authOf, type Core, tenant } from "../../core";
import { orgResource, type PermissionService } from "../organization";

/**
 * Phase 07.13.1.1.3 (D-01 … D-03; ADR-0050): a member's own Work Zone start preference: the permission mode their new
 * sessions are preselected in, whether their last used mode wins over it, and that last used mode. Per caller: there is
 * no way to name another member (the row is also theirs alone in the database, `personal_owner_only`). Decided with
 * `work_session.create`, the grain that lets a person start a session from the New session dialog (Work Zone module
 * deny included). It only preselects the dialog: the start mode is decided by `createWorkSession` exactly as before
 * (ADR-0012), which never reads this preference.
 */

const EDITABLE = ["defaultPermissionMode", "rememberLastMode"] as const;

type PreferenceRow = typeof workZoneUserPreferences.$inferSelect;

const toPreferences = (row: PreferenceRow): WorkZoneUserPreferences => ({
  defaultPermissionMode: row.defaultPermissionMode,
  rememberLastMode: row.rememberLastMode,
  lastPermissionMode: row.lastPermissionMode ?? null,
});

/** The member's preference (the defaults when never saved). RLS also keeps the read to the tenant and to the caller. */
export async function loadWorkZonePreferences(tx: Tx, userId: string): Promise<WorkZoneUserPreferences> {
  const [row] = await tx
    .select()
    .from(workZoneUserPreferences)
    .where(eq(workZoneUserPreferences.userId, userId))
    .limit(1);
  return row ? toPreferences(row) : { ...DEFAULT_WORK_ZONE_USER_PREFERENCES };
}

/** The member's row, locked until the transaction ends (review WR-01: overlapping saves run one after the other). */
async function lockedRow(tx: Tx, userId: string): Promise<PreferenceRow | undefined> {
  const [row] = await tx
    .select()
    .from(workZoneUserPreferences)
    .where(eq(workZoneUserPreferences.userId, userId))
    .for("update")
    .limit(1);
  return row;
}

/** The editable keys `body` would change on `prefs`, sorted. */
const changedKeys = (prefs: WorkZoneUserPreferences, body: UpdateWorkZoneUserPreferencesRequest) =>
  EDITABLE.filter((k) => body[k] !== undefined && body[k] !== prefs[k]).sort();

/**
 * D-03: record `mode` as the acting person's last used Work Zone mode, in the caller's transaction. The person is always
 * the transaction's own user (`tenantOf(tx).userId`); never called from a transaction without one. Two callers only:
 * `createWorkSession` on the person's own start with a mode they chose, and the settings path (`PATCH /settings`, the
 * `/permissions` slash command) once a mode change is accepted. Never recorded: a start without a mode, a mode the
 * dialog lowered on its own (`rememberMode: false`), a bot's, a proposal's or an automation's start, a refused change
 * and anything a device reports. No audit row of its own (the start and the settings change are already audited); no
 * write when the stored value is already `mode`.
 */
export async function recordLastPermissionMode(tx: Tx, mode: PermissionMode): Promise<void> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw new Error("recordLastPermissionMode needs a person's tenant transaction");
  const updatedAt = new Date().toISOString();
  await tx
    .insert(workZoneUserPreferences)
    .values({ organizationId, userId, lastPermissionMode: mode, updatedAt })
    .onConflictDoUpdate({
      target: [workZoneUserPreferences.organizationId, workZoneUserPreferences.userId],
      set: { lastPermissionMode: mode, updatedAt },
      setWhere: sql`${workZoneUserPreferences.lastPermissionMode} is distinct from ${mode}`,
    });
}

export function registerWorkZonePreferenceRoutes(app: App, core: Core, perms: PermissionService): void {
  const tags = ["work-session"];

  app.get(
    "/me/work-zone-preferences",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: { tags, response: { 200: WorkZoneUserPreferences } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "work_session.create", orgResource());
        return loadWorkZonePreferences(tx, authOf(req).userId);
      }),
  );

  app.put(
    "/me/work-zone-preferences",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: {
        tags,
        body: UpdateWorkZoneUserPreferencesRequest,
        response: { 200: WorkZoneUserPreferences },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "work_session.create", orgResource());
        const auth = authOf(req);
        const body = req.body;
        // Review WR-01: the row is read under a lock, so an overlapping save waits and then sees this one's result;
        // `changed` and the audit's from / to come from that locked row, never from a stale read.
        let row = await lockedRow(tx, auth.userId);
        if (!row) {
          // Nothing to change against the defaults: no row is written (a first GET writes none either).
          if (changedKeys(DEFAULT_WORK_ZONE_USER_PREFERENCES, body).length === 0)
            return { ...DEFAULT_WORK_ZONE_USER_PREFERENCES };
          // The defaults row, unless an overlapping save just created it (that one is then waited for and locked).
          await tx
            .insert(workZoneUserPreferences)
            .values({ organizationId: tenantOf(tx).organizationId, userId: auth.userId })
            .onConflictDoNothing();
          row = await lockedRow(tx, auth.userId);
          if (!row) throw new Error("work_zone_user_preferences row missing after insert");
        }
        const before = toPreferences(row);
        // D-02: any `PermissionMode` may be saved; whether it is available is decided at start, per device.
        const changed = changedKeys(before, body);
        if (changed.length === 0) return before;
        // Only the keys this body changes: `last_permission_mode` is the API's alone (D-03).
        const [saved] = await tx
          .update(workZoneUserPreferences)
          .set({
            ...(changed.includes("defaultPermissionMode")
              ? { defaultPermissionMode: body.defaultPermissionMode }
              : {}),
            ...(changed.includes("rememberLastMode") ? { rememberLastMode: body.rememberLastMode } : {}),
            updatedAt: new Date().toISOString(),
          })
          .where(eq(workZoneUserPreferences.userId, auth.userId))
          .returning();
        if (!saved) throw new Error("work_zone_user_preferences row missing on update");
        const after = toPreferences(saved);
        const modeChanged = changed.includes("defaultPermissionMode");
        await core.audit.record(tx, {
          action: "work_zone_preferences.updated",
          resourceType: "work_zone_user_preferences",
          resourceId: auth.userId,
          sessionId: auth.sessionId,
          metadata: {
            changed,
            ...(modeChanged ? { from: before.defaultPermissionMode, to: after.defaultPermissionMode } : {}),
          },
        });
        return after;
      }),
  );
}
