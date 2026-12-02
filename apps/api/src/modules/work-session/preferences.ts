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

/** The member's preference (the defaults when never saved). RLS also keeps the read to the tenant and to the caller. */
export async function loadWorkZonePreferences(tx: Tx, userId: string): Promise<WorkZoneUserPreferences> {
  const [row] = await tx
    .select()
    .from(workZoneUserPreferences)
    .where(eq(workZoneUserPreferences.userId, userId))
    .limit(1);
  if (!row) return { ...DEFAULT_WORK_ZONE_USER_PREFERENCES };
  return {
    defaultPermissionMode: row.defaultPermissionMode,
    rememberLastMode: row.rememberLastMode,
    lastPermissionMode: row.lastPermissionMode ?? null,
  };
}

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
        const before = await loadWorkZonePreferences(tx, auth.userId);
        // D-02: any `PermissionMode` may be saved; whether it is available is decided at start, per device.
        const next: WorkZoneUserPreferences = { ...before };
        if (req.body.defaultPermissionMode !== undefined)
          next.defaultPermissionMode = req.body.defaultPermissionMode;
        if (req.body.rememberLastMode !== undefined) next.rememberLastMode = req.body.rememberLastMode;
        const changed = EDITABLE.filter((k) => before[k] !== next[k]);
        if (changed.length === 0) return before;
        // Only the two editable columns: `last_permission_mode` is the API's alone (D-03).
        const values = {
          defaultPermissionMode: next.defaultPermissionMode,
          rememberLastMode: next.rememberLastMode,
          updatedAt: new Date().toISOString(),
        };
        await tx
          .insert(workZoneUserPreferences)
          .values({ organizationId: tenantOf(tx).organizationId, userId: auth.userId, ...values })
          .onConflictDoUpdate({
            target: [workZoneUserPreferences.organizationId, workZoneUserPreferences.userId],
            set: values,
          });
        const modeChanged = changed.includes("defaultPermissionMode");
        await core.audit.record(tx, {
          action: "work_zone_preferences.updated",
          resourceType: "work_zone_user_preferences",
          resourceId: auth.userId,
          sessionId: auth.sessionId,
          metadata: {
            changed: [...changed].sort(),
            ...(modeChanged ? { from: before.defaultPermissionMode, to: next.defaultPermissionMode } : {}),
          },
        });
        return next;
      }),
  );
}
