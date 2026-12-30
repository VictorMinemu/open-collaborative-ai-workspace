import type { SessionSettingsPatch, WorkSession } from "@ocw/contracts";
import { type Tx, workSessions } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { AuthContext, Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import type { DeviceHub } from "../device";
import type { PermissionService } from "../organization";
import { sessionAdmission } from "./admission";
import { loadControlsContext } from "./context";
import {
  type ControlsContext,
  decideSettings,
  pickSettings,
  requestedSettings,
  storedSettings,
} from "./controls";
import { folderClosed } from "./folder-gate";
import { recordLastPermissionMode } from "./preferences";
import type { SessionRow, WorkSessionService } from "./service";
import { settingsDenied } from "./settings-denied";
import { readOnlySession } from "./start";

export interface SettingsChangeDeps {
  core: Pick<Core, "audit">;
  perms: PermissionService;
  svc: WorkSessionService;
  hub: DeviceHub;
}

/**
 * The one settings path (D-07, D-13, ADR-0012): `PATCH /settings`, settings slash commands and a change the
 * owner approved for their agent (`source` "agent", ADR-0129; the device sees the person's change). Call with the
 * session LOCKED and `work_session.configure` asserted. Policy ∩ opt-in ∩ cap ∩ grain ∩ catalog decide; the
 * change is stored, sent to the device as `session.configure`, audited (with its `source`) and emitted live.
 */
export async function changeSettings(
  tx: Tx,
  { core, perms, svc, hub }: SettingsChangeDeps,
  auth: { userId: string; clientKind: AuthContext["clientKind"] | null },
  s: SessionRow,
  patch: SessionSettingsPatch,
  source: "user" | "slash_command" | "agent",
): Promise<{ session: WorkSession; ctx: ControlsContext; changed: boolean }> {
  if (s.status === "archived") throw conflict("This session is archived", "session_archived");
  if (s.readOnly) throw readOnlySession();
  const folder = await svc.folderFields(tx, s, auth.userId);
  if (
    s.folderPreparationId &&
    ((patch.model !== undefined && patch.model !== s.model) || patch.permissionMode === "fullAccess")
  )
    throw folderClosed();
  const current = requestedSettings(s);
  const loaded = await loadControlsContext(tx, perms, {
    deviceId: s.deviceId,
    runtime: s.runtime,
    userId: auth.userId,
    inSession: true,
    projectId: s.projectId,
  });
  if (!loaded) throw notFound("Device not found");
  const { ctx } = loaded;
  const decision = decideSettings(current, patch, s.runtime, ctx);
  if (!decision.ok) throw settingsDenied(decision.field, decision.reason);
  const keys = [...decision.changed, ...decision.adjusted];
  if (keys.length === 0) return { session: (await svc.session(tx, s.id))!, ctx, changed: false };
  const next = decision.next;
  if (
    (await sessionAdmission(tx, perms, s, auth.userId, next.permissionMode ?? s.permissionMode)) !== "allowed"
  )
    throw conflict("The host must authorize this session.", "host_admission_required");
  await tx
    .update(workSessions)
    .set({
      model: next.model ?? null,
      permissionMode: next.permissionMode ?? s.permissionMode,
      settings: storedSettings(next),
      settingsPending: true,
      updatedAt: sql`now()`,
    })
    .where(eq(workSessions.id, s.id));
  // D-14: the device holds the change until the running turn ends and applies it before the next one.
  await hub.enqueue(tx, {
    deviceId: s.deviceId,
    workSessionId: s.id,
    kind: "session.configure",
    payload: { ...folder, settings: pickSettings(next, keys), reason: source === "agent" ? "user" : source },
  });
  await core.audit.record(tx, {
    action: "work_session.settings_changed",
    resourceType: "work_session",
    resourceId: s.id,
    sessionId: s.id,
    deviceId: s.deviceId,
    clientKind: auth.clientKind,
    metadata: {
      changed: decision.changed,
      from: pickSettings(current, keys),
      to: pickSettings(next, keys),
      adjusted: decision.adjusted,
      source,
    },
  });
  // D-04: entering and leaving Full access are audited on their own (actor, device, session, org).
  const from = current.permissionMode;
  const to = next.permissionMode ?? from;
  if ((from === "fullAccess") !== (to === "fullAccess")) {
    await core.audit.record(tx, {
      action: to === "fullAccess" ? "work_session.full_access_entered" : "work_session.full_access_left",
      resourceType: "work_session",
      resourceId: s.id,
      sessionId: s.id,
      deviceId: s.deviceId,
      clientKind: auth.clientKind,
      metadata: { from, to, source },
    });
  }
  // 07.13.1.1.3 (D-03): the caller's own accepted mode change (`source` user or slash command) is their last used
  // mode. A refused change threw above, and `decideSettings` never adjusts the mode, so this is the mode they picked.
  // A change the person's agent proposed is approved, not picked (ADR-0129): it leaves that preference alone.
  if (decision.changed.includes("permissionMode") && source !== "agent") {
    await recordLastPermissionMode(tx, next.permissionMode ?? s.permissionMode);
  }
  // 07.16 code review WR-07: a bot's session shows its mode and model on its live card; the card follows the change.
  await svc.syncBotCard(tx, s);
  return { session: (await svc.emitSession(tx, s.id))!, ctx, changed: true };
}
