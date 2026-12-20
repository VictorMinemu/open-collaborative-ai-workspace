import {
  type SessionSkillsAppliedFrame,
  type SessionSkillsField,
  SKILLS_PENDING_CODE,
  SKILLS_PENDING_TEXT,
  type WorkSessionStatus,
} from "@ocw/contracts";
import { devices, type Tx, workProjectRepos, workSessions } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { conflict } from "../../lib/errors";
import type { ObjectStorage } from "../artifact";
import type { DeviceHub, DeviceRef } from "../device";
import {
  type BundleForSessionInput,
  bundleForSession,
  bundleSkillIds,
  type SessionBundle,
  sessionSkillSet,
  withSessionCreator,
} from "../skills";
import type { SessionRow } from "./service";
import { ACTIVE_STATES } from "./states";

/**
 * Phase 07.27-31 (SKL-05; D-21, D-23, D-37, D-47): a running Work Zone session's skills follow its audience.
 *
 * - `refreshSessionSkills` re-decides the session's bundle (`sessionSkillSet`, the D-21 rule of 07.27-13) and, when it
 *   changes, records it (`work_sessions.skill_bundle_id`, the planned bundle) and sends it to the session's device in a
 *   `session.configure { settings: {}, reason: "access_changed", skills }`, which the daemon applies between turns (it
 *   never cuts one). `exact` (every re-authorization: device grants, the device shared, Assign to me, bot and policy
 *   sweeps) rebuilds when the set of skills differs; `backstop` (before the arbiter takes a queued prompt) rebuilds only
 *   when the planned bundle holds a skill the audience may no longer load, which catches the audience changes that send
 *   no signal (a session's visibility, a team assigned to a project, a unit membership); `resend` (a reconnect while
 *   pending) sends it again. A new version of a kept skill or a skill added to the rules waits for the next start, as
 *   the session view says.
 * - Until the device acks the planned bundle (`work_sessions.skill_bundle_applied_id`), `skillsPending`: the arbiter
 *   dispatches nothing and a new prompt is refused `409 skills_pending` (`assertSkillsReady`), so a turn never runs
 *   with skills its readers may not all read.
 * - `applySkillsAck` takes `session.skills.applied` only from the session's own device and only for the session's
 *   planned bundle; `ok: false` drops every skill of the session (`skills: null`) instead of keeping older ones.
 *
 * Bundles are built and compared through the session creator's lens (`withSessionCreator`), so they never depend on
 * who caused the change. Frames carry ids, a hash and names only; logs carry ids and a closed code only; no audit row
 * (the audience change that caused a refresh is audited where it happens).
 */

export type SkillsRefreshMode = "exact" | "backstop" | "resend";

export interface SkillsRefreshDeps {
  folderGeneration?: import("@ocw/contracts").FolderExecution;
  hub: Pick<DeviceHub, "enqueue">;
  /** Where bundles are stored; null = bundles are not served here (no storage, or the skills module is not wired). */
  storage: ObjectStorage | null;
  log: FastifyBaseLogger;
  /** The session's snapshot after a change (`WorkSessionService.emitSession`). */
  emitSession(tx: Tx, sessionId: string): Promise<unknown>;
}

export type SkillsSession = Pick<
  SessionRow,
  | "id"
  | "organizationId"
  | "deviceId"
  | "projectId"
  | "createdBy"
  | "startedByAgentId"
  | "status"
  | "skillBundleId"
  | "skillBundleAppliedId"
>;

/** Statuses whose prompts take their own path: a start carries its bundle and a restart computes it again. */
const START_PATHS: ReadonlySet<WorkSessionStatus> = new Set<WorkSessionStatus>([
  "provisioning",
  "failed",
  "completed",
  "archived",
]);

/**
 * The session's device has not acked the session's planned bundle yet. A device without skills support never has a
 * bundle (the start clears both ids), so the pair is null and null.
 */
export function skillsPending(s: Pick<SessionRow, "skillBundleId" | "skillBundleAppliedId">): boolean {
  return (s.skillBundleId ?? null) !== (s.skillBundleAppliedId ?? null);
}

/** 409 `skills_pending` with the fixed sentence while a session past its start waits for its bundle (D-47). */
export function assertSkillsReady(
  s: Pick<SessionRow, "status" | "skillBundleId" | "skillBundleAppliedId">,
): void {
  if (!START_PATHS.has(s.status) && skillsPending(s))
    throw conflict(SKILLS_PENDING_TEXT, SKILLS_PENDING_CODE);
}

const field = (b: SessionBundle): SessionSkillsField => ({
  bundleId: b.bundleId,
  sha256: b.sha256,
  names: b.names,
});

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * Re-decides the LOCKED session's bundle (see the file header for the modes) and sends it when it changed. Nothing
 * happens for a session that is not live, a device that never announced `hello.skills`, or a server that serves no
 * bundles. A bundle that cannot be built (storage down) drops every skill: the safe direction.
 */
export async function refreshSessionSkills(
  tx: Tx,
  deps: SkillsRefreshDeps,
  s: SkillsSession,
  mode: SkillsRefreshMode,
): Promise<{ changed: boolean }> {
  const unchanged = { changed: false };
  const storage = deps.storage;
  if (!storage || !ACTIVE_STATES.includes(s.status)) return unchanged;
  const [d] = await tx
    .select({ skills: devices.skillsVersion })
    .from(devices)
    .where(eq(devices.id, s.deviceId));
  if (!d || d.skills === null) return unchanged;
  const [repo] = await tx
    .select({ unitId: workProjectRepos.unitId })
    .from(workProjectRepos)
    .where(eq(workProjectRepos.projectId, s.projectId))
    .limit(1);
  const input: BundleForSessionInput = {
    organizationId: s.organizationId,
    sessionId: s.id,
    creatorUserId: s.createdBy,
    projectUnitId: repo?.unitId ?? null,
    startedByAgentId: s.startedByAgentId,
  };
  const planned = s.skillBundleId ?? null;

  const decided = await withSessionCreator(tx, s.createdBy, async () => {
    if (mode !== "resend") {
      const set = await sessionSkillSet(tx, input);
      const held = await bundleSkillIds(tx, planned);
      // A bundle whose versions cannot all be read here is never one to keep.
      const keep =
        held !== null &&
        (mode === "exact" ? sameIds(held, set.skillIds) : held.every((id) => set.skillIds.includes(id)));
      if (keep) return { rebuild: false as const };
    }
    try {
      return {
        rebuild: true as const,
        bundle: await tx.transaction((sp) => bundleForSession(sp, storage, input)),
      };
    } catch (err) {
      deps.log.warn(
        { err, workSessionId: s.id, deviceId: s.deviceId, code: "skill_bundle_failed" },
        "session skills bundle not built; the session drops its skills",
      );
      return { rebuild: true as const, bundle: null };
    }
  });
  if (!decided.rebuild) return unchanged;

  const bundleId = decided.bundle?.bundleId ?? null;
  if (mode !== "resend" && bundleId === planned) return unchanged;
  if (bundleId !== planned) {
    await tx.update(workSessions).set({ skillBundleId: bundleId }).where(eq(workSessions.id, s.id));
    s.skillBundleId = bundleId;
  }
  await deps.hub.enqueue(tx, {
    deviceId: s.deviceId,
    workSessionId: s.id,
    kind: "session.configure",
    payload: {
      ...(deps.folderGeneration ? { folderGeneration: deps.folderGeneration } : {}),
      settings: {},
      reason: "access_changed",
      skills: decided.bundle ? field(decided.bundle) : null,
    },
  });
  deps.log.info(
    { workSessionId: s.id, deviceId: s.deviceId, bundleId, mode, code: "skills_refreshed" },
    "session skills bundle sent",
  );
  await deps.emitSession(tx, s.id);
  return { changed: true };
}

/**
 * `session.skills.applied` for the LOCKED session (D-37, D-47): only from the session's own device and only for its
 * planned bundle (a stale id, another device's or an older frame changes nothing). `ok: true` records the bundle as
 * applied and asks the caller to run the arbiter; `ok: false` drops every skill of the session (`skills: null`, whose
 * own ack then opens the gate). A device that could not remove its skills keeps the gate closed.
 */
export async function applySkillsAck(
  tx: Tx,
  deps: SkillsRefreshDeps,
  device: DeviceRef,
  s: SkillsSession,
  frame: SessionSkillsAppliedFrame,
): Promise<{ dispatch: boolean }> {
  const ignored = { dispatch: false };
  const bundleId = frame.bundleId ?? null;
  const ids = { workSessionId: s.id, deviceId: device.deviceId, bundleId };
  if (s.deviceId !== device.deviceId || !ACTIVE_STATES.includes(s.status)) {
    deps.log.warn({ ...ids, code: "skills_ack_ignored" }, "skills acknowledgement ignored");
    return ignored;
  }
  if (bundleId !== (s.skillBundleId ?? null)) {
    deps.log.info({ ...ids, code: "skills_ack_stale" }, "stale skills acknowledgement ignored");
    return ignored;
  }
  if (frame.ok) {
    if ((s.skillBundleAppliedId ?? null) !== bundleId) {
      await tx.update(workSessions).set({ skillBundleAppliedId: bundleId }).where(eq(workSessions.id, s.id));
      s.skillBundleAppliedId = bundleId;
      await deps.emitSession(tx, s.id);
    }
    return { dispatch: true };
  }
  if (bundleId === null) {
    deps.log.warn({ ...ids, code: "skills_not_removed" }, "the device could not remove a session's skills");
    return ignored;
  }
  await tx.update(workSessions).set({ skillBundleId: null }).where(eq(workSessions.id, s.id));
  s.skillBundleId = null;
  await deps.hub.enqueue(tx, {
    deviceId: s.deviceId,
    workSessionId: s.id,
    kind: "session.configure",
    payload: {
      ...(deps.folderGeneration ? { folderGeneration: deps.folderGeneration } : {}),
      settings: {},
      reason: "access_changed",
      skills: null,
    },
  });
  deps.log.warn({ ...ids, code: "skill_bundle_not_applied" }, "the device could not load a session's skills");
  await deps.emitSession(tx, s.id);
  return ignored;
}
