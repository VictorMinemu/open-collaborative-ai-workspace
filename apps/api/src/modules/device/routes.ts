import { randomInt } from "node:crypto";
import {
  type AccountPoolPreview,
  CreateEnrollmentResponse,
  compatibilityOf,
  type Device,
  DeviceList,
  type DeviceRuntimeCompatibility,
  EventTypes,
  IdParams,
  Ok,
  PERMISSION_MODE_RANK,
  type Project,
  ProjectList,
  type RepoTeamProject,
  type RuntimeCompatibilityManifest,
  RuntimeInfo,
  type RuntimeServedBuild,
  type RuntimeUpdatesLevel,
  SCRATCH_LIMITS,
  UpdateDeviceRequest,
} from "@ocw/contracts";
import {
  deviceEnrollments,
  devices,
  orgMembers,
  orgUnits,
  projects,
  type Tx,
  workProjectRepos,
  workProjectSettings,
  workZonePolicies,
} from "@ocw/db";
import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, forbidden, notFound } from "../../lib/errors";
import type { invalidateUseBindings as revokeKeyBindings } from "../keychain";
import {
  createPermissionService,
  deviceResource,
  memberDirectory,
  type PermissionService,
  workProjectResource,
} from "../organization";
import type { activeSessionsByDevice as readActiveSessions } from "../work-session";
import { type DeviceAccess, liveScratchSessions, loadDeviceAccess } from "./access";
import { noStore } from "./device-grant";
import { normalizePairingCode } from "./enroll";
import { FULL_ACCESS_OPT_IN_MESSAGE, loadGrants, registerDeviceGrantRoutes } from "./grants";
import type { DeviceHub } from "./hub";
import {
  registerDeviceMaintenanceRoutes,
  storedMaintenance,
  toDeviceRuntimeMaintenance,
} from "./maintenance";
import { registerDevicePairingRoutes } from "./pairing";
import { loadFolderGrants, registerProjectGrantRoutes } from "./project-grants";
import { type OfflineCheck, reconcileAfterCommit } from "./session-reconciliation";

export const ENROLLMENT_TTL_MS = 10 * 60_000;
/** Crockford-ish alphabet without look-alikes (0/O, 1/I/L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generatePairingCode(): string {
  let raw = "";
  for (let i = 0; i < 8; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export { normalizePairingCode };

const runtimesOf = (value: unknown) => z.array(RuntimeInfo).catch([]).parse(value);

type DeviceRow = typeof devices.$inferSelect;

/**
 * Resolver facts for a device row: owner / grantee / full_access_grantee relations and the revoked state. With
 * `access` (loadDeviceAccess) the member's cap decides (everyone-share, user and unit grants, P-06); without it the
 * legacy rule applies (grantee when shared).
 */
export function deviceFacts(
  row: Pick<DeviceRow, "id" | "ownerUserId" | "shared" | "shareMaxMode" | "revokedAt">,
  userId: string,
  access?: DeviceAccess,
) {
  return deviceResource(
    {
      ownerUserId: row.ownerUserId,
      shared: row.shared,
      revoked: row.revokedAt !== null,
      ...(access ? { cap: access.capOf(row) } : {}),
    },
    userId,
  );
}

/**
 * 07.11 (D-04, PD-05): the manifest's verdict per installed runtime, for everyone who already sees the device (it is
 * derived from the versions they see). A runtime that is not installed has no key; an unparsable version is `unknown`.
 */
export function deviceRuntimeCompatibility(
  manifest: RuntimeCompatibilityManifest,
  runtimes: RuntimeInfo[],
): DeviceRuntimeCompatibility {
  const out: DeviceRuntimeCompatibility = {};
  for (const r of runtimes) {
    if (r.installed) out[r.id] = r.unavailable ? "broken" : compatibilityOf(manifest, r.id, r.version);
  }
  return out;
}

/**
 * Permissions a device card renders controls for (`Device.viewerCan`). 07.11: `device.maintain` (the owner or an
 * admin) also decides whether the device carries `runtimeMaintenance` (D-06, D-11, PD-05).
 */
const DEVICE_VIEWER_CAN = ["device.use", "device.update", "device.revoke", "device.maintain"] as const;

async function listDevices(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  userId: string,
  manifest: RuntimeCompatibilityManifest,
  orgLevelOf: (tx: Tx) => Promise<RuntimeUpdatesLevel>,
  servedOf: () => Promise<RuntimeServedBuild | null>,
  accountSourcesOf: (tx: Tx, deviceIds: readonly string[]) => Promise<Map<string, AccountPoolPreview> | null>,
  activeSessionsByDevice: typeof readActiveSessions,
): Promise<Device[]> {
  const access = await loadDeviceAccess(tx, userId);
  const candidates = await tx
    .select()
    .from(devices)
    .where(isNull(devices.revokedAt))
    .orderBy(asc(devices.createdAt));
  const readable = new Set(
    (await perms.filter(req, tx, candidates, "device.read", (r) => deviceFacts(r, userId, access))).map(
      (r) => r.id,
    ),
  );
  // ADR-0127: and the devices with a folder shared with the caller, marked: only those folders are theirs to use.
  const rows = candidates.filter((r) => readable.has(r.id) || access.grantedDevices.has(r.id));
  const ids = rows.map((r) => r.id);
  const sessions = await activeSessionsByDevice(tx, userId, ids, (items, permission, resource) =>
    perms.filter(req, tx, items, permission, resource),
  );
  const dir = await memberDirectory(tx);
  const counts = await tx
    .select({ deviceId: projects.deviceId, n: count() })
    .from(projects)
    .where(and(eq(projects.kind, "folder"), isNull(projects.folderPreparationId), isNull(projects.removedAt)))
    .groupBy(projects.deviceId);
  const temporary = (await perms.can(req, tx, "work_zone.manage"))
    ? new Map(
        (
          await tx
            .select({ id: devices.id, n: sql<number>`app.scratch_live(${devices.id})` })
            .from(devices)
            .where(eq(devices.hostKind, "service"))
        ).map((r) => [r.id, r.n]),
      )
    : new Map<string, number>();
  const byDevice = new Map(counts.map((c) => [c.deviceId, Number(c.n)]));
  // 07.18.1 (D-12): what serves each runtime of every listed device, one batch read (counts and strategy only).
  const sources = await accountSourcesOf(tx, ids);
  const out: Device[] = [];
  const managed = new Set<string>();
  /** Read once per request, only when some device shows its maintenance (07.17.1 PD-15: with the served build). */
  let orgLevel: RuntimeUpdatesLevel | undefined;
  let served: RuntimeServedBuild | null | undefined;
  for (const r of rows) {
    const viewerCan = await perms.viewerCan(req, tx, deviceFacts(r, userId, access), DEVICE_VIEWER_CAN);
    // The list of grants is for the owner (device.update) and admins (device.revoke) only (T-03.2-05-05).
    if (viewerCan.includes("device.update") || viewerCan.includes("device.revoke")) managed.add(r.id);
    // ADR-0127: how many folders the device holds is not for a person who was given only some of them.
    const projectsOnly = access.grantedDevices.has(r.id) && !viewerCan.includes("device.use");
    const device = toDevice(
      r,
      dir.get(r.ownerUserId)?.displayName ?? null,
      projectsOnly ? 0 : (byDevice.get(r.id) ?? 0),
    );
    // 07.11 (PD-05): install method, location, update command, state and levels only for the owner and admins.
    const stored = viewerCan.includes("device.maintain") ? storedMaintenance(r.runtimeMaintenance) : null;
    if (stored) {
      orgLevel ??= await orgLevelOf(tx);
      if (served === undefined) served = await servedOf();
    }
    const activeSessions = sessions.get(r.id) ?? [];
    out.push({
      ...device,
      activeSessions,
      activeSessionCount: activeSessions.length,
      ...(temporary.has(r.id) ? { scratchCount: temporary.get(r.id) } : {}),
      viewerMaxMode: access.capOf(r),
      viewerCan,
      ...(projectsOnly ? { projectsOnly: true } : {}),
      runtimeCompatibility: deviceRuntimeCompatibility(manifest, device.runtimes),
      ...(sources?.has(r.id) ? { accountSources: sources.get(r.id)! } : {}),
      ...(stored && orgLevel
        ? { runtimeMaintenance: toDeviceRuntimeMaintenance(stored, orgLevel, served ?? null) }
        : {}),
    });
  }
  const grants = await loadGrants(tx, [...managed]);
  for (const d of out) if (managed.has(d.id)) d.grants = grants.get(d.id) ?? [];
  return out;
}

export function toDevice(r: DeviceRow, ownerName: string | null, projectCount: number): Device {
  return {
    id: r.id,
    ownerUserId: r.ownerUserId,
    scratchEnabled: r.scratchEnabled,
    supportsScratch: r.supportsScratch,
    ownerName,
    name: r.name,
    platform: r.platform,
    status: r.status,
    shared: r.shared,
    fullAccessOptIn: r.fullAccessOptIn,
    // 07.16 (D-19, PD-18): device-reported facts, read-only here (written only from the device's frames).
    hostKind: r.hostKind ?? null,
    isolatedServer: r.isolatedServer,
    shareMaxMode: r.shareMaxMode,
    lastSeenAt: r.lastSeenAt ? new Date(r.lastSeenAt).toISOString() : null,
    runtimes: runtimesOf(r.runtimeInfo),
    daemonVersion: r.daemonVersion,
    // 07.18.1 (D-02): written only from the device's own hello.
    modelProxy: r.modelProxyVersion !== null,
    projectCount,
    revokedAt: r.revokedAt ? new Date(r.revokedAt).toISOString() : null,
    createdAt: new Date(r.createdAt).toISOString(),
    // 07.22 (D-04, UI-SPEC R1, principle 7): what the device announced about creating project folders, and the
    // per-device switch. Booleans only: the projects folder itself never leaves the device. null = the runtime never
    // announced it (too old).
    projectCreate:
      r.projectCreateVersion === null
        ? null
        : {
            supported: true,
            rootConfigured: r.projectRootConfigured,
            enabled: r.projectCreateEnabled,
            clone: r.projectCloneSupported,
          },
  };
}

/**
 * ADR-0106, ADR-0127: how each unlinked folder is shared. `sharedBy` names the owner of someone else's device; how many
 * people and teams a folder is shared with is for its device's owner alone.
 */
export async function folderSharing(
  tx: Tx,
  userId: string,
  rows: readonly { p: typeof projects.$inferSelect; d: DeviceRow }[],
): Promise<Map<string, Pick<Project, "personal" | "sharedBy" | "sharedWith">>> {
  if (rows.length === 0) return new Map();
  const mine = rows.filter((r) => r.d.ownerUserId === userId).map((r) => r.p.id);
  const grants = await loadFolderGrants(tx, mine);
  const dir = mine.length < rows.length ? await memberDirectory(tx) : null;
  return new Map(
    rows.map(({ p, d }) => [
      p.id,
      {
        personal: p.personal,
        ...(d.ownerUserId === userId
          ? { sharedWith: grants.get(p.id)?.length ?? 0 }
          : { sharedBy: { userId: d.ownerUserId, name: dir?.get(d.ownerUserId)?.displayName ?? null } }),
      },
    ]),
  );
}

function toProject(
  { p, d }: { p: typeof projects.$inferSelect; d: DeviceRow },
  teamProject: RepoTeamProject | null = null,
  sharing: Pick<Project, "personal" | "sharedBy" | "sharedWith"> = {},
): Project {
  return {
    id: p.id,
    deviceId: d.id,
    deviceName: d.name,
    deviceOnline: d.status === "online",
    kind: p.kind,
    expiresAt: p.expiresAt ? new Date(p.expiresAt).toISOString() : null,
    name: p.name,
    gitRemote: p.gitRemote,
    defaultBranch: p.defaultBranch,
    available: p.removedAt === null,
    createdAt: new Date(p.createdAt).toISOString(),
    teamProject,
    ...(p.git !== null ? { git: p.git } : {}),
    ...sharing,
  };
}

export function registerDeviceRoutes(
  app: App,
  core: Core,
  hub: DeviceHub,
  invalidateUseBindings: typeof revokeKeyBindings,
  activeSessionsByDevice: typeof readActiveSessions,
  checkOffline: OfflineCheck,
): void {
  const perms = createPermissionService(core);
  const requireUser = core.identity.requireUser;
  const user = { config: { authz: "user" as const }, preHandler: requireUser };

  registerDeviceGrantRoutes(app, core, hub, perms);
  registerProjectGrantRoutes(app, core, hub, perms);
  registerDeviceMaintenanceRoutes(app, core, hub, perms);
  registerDevicePairingRoutes(app, core, perms, checkOffline);

  app.post(
    "/devices/enrollments",
    {
      config: { authz: "user" },
      preHandler: [requireUser, perms.requirePermission("device.pair")],
      onRequest: async (_req, reply) => noStore(reply),
      schema: { tags: ["device"], response: { 200: CreateEnrollmentResponse } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const code = generatePairingCode();
        const expiresAt = new Date(Date.now() + ENROLLMENT_TTL_MS).toISOString();
        await tx.insert(deviceEnrollments).values({
          codeHash: sha256Hex(normalizePairingCode(code)),
          organizationId: auth.organizationId,
          userId: auth.userId,
          expiresAt,
        });
        await core.audit.record(tx, {
          action: "device.enrollment_created",
          resourceType: "device_enrollment",
          metadata: { expiresAt },
        });
        return { code, expiresAt };
      }),
  );

  app.get(
    "/devices",
    {
      config: { authz: "user" },
      preHandler: [requireUser, perms.requirePermission("device.read")],
      schema: { tags: ["device"], response: { 200: DeviceList } },
    },
    async (req) => ({
      devices: await core.db.withTenant(tenant(req), (tx) =>
        listDevices(
          req,
          tx,
          perms,
          authOf(req).userId,
          hub.runtimeManifest,
          (t) => hub.runtimePolicy(t),
          () => hub.servedRuntime(),
          (t, ids) => hub.accountSourcesFor(t, ids),
          activeSessionsByDevice,
        ),
      ),
    }),
  );

  app.patch(
    "/devices/:id",
    {
      ...user,
      schema: { tags: ["device"], params: IdParams, body: UpdateDeviceRequest, response: { 200: Ok } },
    },
    async (req) => {
      const { name, shared, shareMaxMode, projectCreateEnabled, scratchEnabled } = req.body;
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const [row] = await tx.select().from(devices).where(eq(devices.id, req.params.id)).for("update");
        if (!row || row.revokedAt) throw notFound("Device not found");
        const facts = deviceFacts(row, auth.userId, await loadDeviceAccess(tx, auth.userId));
        // 07.22 (D-04, R1): the project creation switch alone is also for Work Zone admins (`work_zone.manage`) on
        // anyone's device; every other field stays the owner's (`device.update`, ADR-0012). A refusal names
        // `device.update`.
        const ownerFields = name !== undefined || shared !== undefined || shareMaxMode !== undefined;
        const switchOnly =
          (projectCreateEnabled !== undefined || scratchEnabled !== undefined) && !ownerFields;
        if (scratchEnabled !== undefined) {
          await perms.assertCan(req, tx, "work_zone.manage");
          if (scratchEnabled && row.hostKind !== "service")
            throw forbidden("Temporary folders require a server.", "scratch_disabled");
        }
        if (
          !(await perms.can(req, tx, "device.update", facts)) &&
          !(switchOnly && (await perms.can(req, tx, "work_zone.manage")))
        ) {
          await perms.assertCan(req, tx, "device.update", facts);
        }
        // D-05 / D-02: the everyone cap reaches Full access only while the device reports its local opt-in.
        if (shareMaxMode === "fullAccess" && !row.fullAccessOptIn) {
          throw conflict(FULL_ACCESS_OPT_IN_MESSAGE, "device_opt_in");
        }
        const changes = {
          ...(name !== undefined ? { name } : {}),
          ...(shared !== undefined ? { shared } : {}),
          ...(shareMaxMode !== undefined ? { shareMaxMode } : {}),
        };
        // A body with no known key (unknown keys are stripped, e.g. `hostKind`) changes nothing; an empty SET is a
        // query error (07.16-05: it answered 500).
        const switchChanged =
          projectCreateEnabled !== undefined && projectCreateEnabled !== row.projectCreateEnabled;
        const writes = {
          ...changes,
          ...(scratchEnabled !== undefined ? { scratchEnabled } : {}),
          ...(switchChanged ? { projectCreateEnabled } : {}),
        };
        if (Object.keys(writes).length > 0)
          await tx.update(devices).set(writes).where(eq(devices.id, row.id));
        // The switch has its own audit event below; `device.updated` keeps every other request (an empty one too).
        if (ownerFields || projectCreateEnabled === undefined || scratchEnabled !== undefined) {
          const { projectCreateEnabled: _switch, ...rest } = req.body;
          await core.audit.record(tx, {
            action: "device.updated",
            resourceType: "device",
            resourceId: row.id,
            deviceId: row.id,
            metadata: {
              ...rest,
              ...(shareMaxMode !== undefined && shareMaxMode !== row.shareMaxMode
                ? { previousShareMaxMode: row.shareMaxMode }
                : {}),
            },
          });
        }
        if (switchChanged) {
          await core.audit.record(tx, {
            action: "device.project_create_changed",
            resourceType: "device",
            resourceId: row.id,
            deviceId: row.id,
            metadata: { deviceId: row.id, enabled: projectCreateEnabled },
          });
        }
        await core.realtime.appendEvent(tx, `org:${auth.organizationId}`, EventTypes.deviceUpdated, {
          deviceId: row.id,
          status: row.status,
          changed: true,
        });
        // Access shrinks when the everyone share ends or its cap (also the controller floor, P-07) is lowered.
        const shrank =
          (shared === false && row.shared) ||
          (shareMaxMode !== undefined &&
            PERMISSION_MODE_RANK[shareMaxMode] < PERMISSION_MODE_RANK[row.shareMaxMode]);
        // 07.27-31 (D-47): the audience grows when the everyone share starts (the skills bundle drops personal skills).
        const grew = shared === true && !row.shared;
        return { row, shrank, grew };
      });
      // ADR-0012 §2: re-check the device's live sessions once the change is committed (stop or downgrade); 07.27-31:
      // and their skills bundle when the audience grew.
      if (result.shrank || result.grew) {
        await hub.sessionHandler?.onAccessChanged(
          { deviceId: result.row.id, organizationId: result.row.organizationId },
          "access_changed",
        );
      }
      return { ok: true as const };
    },
  );

  app.delete(
    "/devices/:id",
    { ...user, schema: { tags: ["device"], params: IdParams, response: { 200: Ok } } },
    async (req) => {
      const auth = authOf(req);
      await core.db.withTenant(tenant(req), async (tx) => {
        // Binding locks a pending grant before the device. Match that order, and
        // never consume a recovery grant on a denied or losing request.
        const pending = and(
          eq(deviceEnrollments.organizationId, auth.organizationId),
          eq(deviceEnrollments.targetDeviceId, req.params.id),
          isNull(deviceEnrollments.consumedAt),
        );
        await tx
          .select({ id: deviceEnrollments.approvalId })
          .from(deviceEnrollments)
          .where(pending)
          .orderBy(asc(deviceEnrollments.approvalId))
          .for("update");
        const [row] = await tx
          .select()
          .from(devices)
          .where(and(eq(devices.id, req.params.id), eq(devices.organizationId, auth.organizationId)))
          .for("update");
        if (!row) throw notFound("Device not found");
        if (row.revokedAt) throw conflict("Device already revoked");
        const [actor] = await tx
          .select({ id: orgMembers.id })
          .from(orgMembers)
          .where(
            and(
              eq(orgMembers.organizationId, auth.organizationId),
              eq(orgMembers.userId, auth.userId),
              isNull(orgMembers.deactivatedAt),
            ),
          )
          .for("share");
        if (!actor) throw forbidden("Active membership required");
        await perms.assertCan(
          req,
          tx,
          "device.revoke",
          deviceFacts(row, auth.userId, await loadDeviceAccess(tx, auth.userId)),
        );
        await tx
          .update(devices)
          .set({
            revokedAt: sql`clock_timestamp()`,
            status: "offline",
            currentConnectionId: null,
            // Legacy rows must stay at zero. At exhaustion revoked_at is terminal.
            keyGeneration: row.identityState === "bound" ? Math.min(row.keyGeneration + 1, 2_147_483_647) : 0,
          })
          .where(eq(devices.id, row.id));
        await tx.update(deviceEnrollments).set({ consumedAt: sql`clock_timestamp()` }).where(pending);
        await invalidateUseBindings(tx, { kind: "device", id: row.id });
        await core.audit.record(tx, {
          action: "device.revoked",
          resourceType: "device",
          resourceId: row.id,
          deviceId: row.id,
          metadata: { name: row.name, ownerUserId: row.ownerUserId },
        });
        await core.realtime.appendEvent(tx, `org:${auth.organizationId}`, EventTypes.deviceUpdated, {
          deviceId: row.id,
          status: "revoked",
          changed: true,
        });
        await reconcileAfterCommit(
          core,
          tx,
          { deviceId: row.id, organizationId: row.organizationId, ownerUserId: row.ownerUserId },
          async (revoked) => {
            await hub.disconnect(revoked.deviceId, 4403, "device revoked");
            await checkOffline(revoked);
          },
        );
      });
      return { ok: true as const };
    },
  );

  app.get(
    "/projects",
    {
      config: { authz: "user" },
      preHandler: [requireUser, perms.requirePermission("work_session.read")],
      schema: { tags: ["device"], response: { 200: ProjectList } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const userId = authOf(req).userId;
        const rows = await tx
          .select({
            p: projects,
            d: devices,
            // Phase 07.9 (R5): the team project the repository is linked to, its default and the caller's access.
            unitId: workProjectRepos.unitId,
            unitName: orgUnits.name,
            unitPath: orgUnits.path,
            defaultVisibility: workProjectSettings.defaultVisibility,
            access: sql<string | null>`case when ${workProjectRepos.unitId} is null then null
              else app.work_project_access(${workProjectRepos.unitId}, ${userId}::uuid) end`,
          })
          .from(projects)
          .innerJoin(devices, eq(devices.id, projects.deviceId))
          .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, projects.id))
          .leftJoin(orgUnits, eq(orgUnits.id, workProjectRepos.unitId))
          .leftJoin(workProjectSettings, eq(workProjectSettings.unitId, workProjectRepos.unitId))
          // Phase 07.22 (D-17): the folders of an archived team project leave New session (no new session there).
          .where(
            and(
              eq(projects.kind, "folder"),
              isNull(projects.folderPreparationId),
              isNull(devices.revokedAt),
              isNull(workProjectSettings.archivedAt),
            ),
          )
          .orderBy(asc(projects.name));
        // Projects on devices the caller may use: their own, shared with everyone, or granted (device.use).
        const access = await loadDeviceAccess(tx, userId);
        // ADR-0127: or this one folder, shared with the caller.
        const usable = await perms.filter(req, tx, rows, "device.use", ({ p, d }) =>
          deviceFacts(d, userId, access.onProject(p.id)),
        );
        const sharing = await folderSharing(
          tx,
          userId,
          usable.filter((r) => r.unitId === null),
        );
        // D-13: a repository in a team project also needs project access (the resolver's `work_project` rule).
        const linked = usable.filter((r) => r.unitId !== null && r.unitPath !== null);
        const openLinked = new Set(
          (
            await perms.filter(req, tx, linked, "work_session.read", (r) =>
              workProjectResource({ id: r.unitId ?? "", path: r.unitPath ?? [], access: r.access }, userId),
            )
          ).map((r) => r.p.id),
        );
        // D-14: the device owner always lists their own repositories; one in a project they cannot open comes
        // without the project (`teamProjectHidden`), and starting a session there is still refused (`not_in_project`).
        const folders = usable
          .filter((r) => r.unitId === null || openLinked.has(r.p.id) || r.d.ownerUserId === userId)
          .map((r) => {
            if (r.unitId !== null && !openLinked.has(r.p.id)) {
              return { ...toProject(r, null), teamProjectHidden: true };
            }
            return toProject(
              r,
              r.unitId !== null && r.unitName !== null
                ? { id: r.unitId, name: r.unitName, defaultVisibility: r.defaultVisibility ?? "project" }
                : null,
              sharing.get(r.p.id),
            );
          });
        const servers = await tx
          .select({ d: devices, n: sql<number>`app.scratch_live(${devices.id})` })
          .from(devices)
          .where(
            and(isNull(devices.revokedAt), eq(devices.hostKind, "service"), eq(devices.scratchEnabled, true)),
          )
          .orderBy(asc(devices.name), asc(devices.id));
        const allowed = await perms.filter(req, tx, servers, "device.use", ({ d }) =>
          deviceFacts(d, userId, access),
        );
        const [policy] = await tx
          .select({ days: workZonePolicies.scratchRetentionDays })
          .from(workZonePolicies)
          .limit(1);
        const mine = await liveScratchSessions(tx, userId);
        return {
          projects: folders,
          scratch: {
            days: policy?.days ?? SCRATCH_LIMITS.defaultDays,
            live: mine,
            cap: SCRATCH_LIMITS.perPerson,
            devices: allowed.map(({ d, n }) => ({
              id: d.id,
              name: d.name,
              online: d.status === "online",
              supported: d.supportsScratch && d.projectRootConfigured,
              full: n >= SCRATCH_LIMITS.perDevice,
            })),
          },
        };
      }),
  );
}
