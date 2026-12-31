import {
  type DeviceGrant,
  EventTypes,
  Ok,
  PERMISSION_MODE_RANK,
  type PermissionMode,
  ProjectGrant,
  ProjectGrantList,
  ProjectGrantListParams,
  ProjectGrantParams,
  PutDeviceGrantRequest,
} from "@ocw/contracts";
import {
  deviceGrants,
  devices,
  projectGrants,
  projects,
  type Tx,
  tenantOf,
  workHostGrants,
  workProjectRepos,
} from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { loadDeviceAccess } from "./access";
import { assertPrincipal, FULL_ACCESS_OPT_IN_MESSAGE, namedGrants } from "./grants";
import type { DeviceHub } from "./hub";
import { deviceFacts } from "./routes";

/**
 * Sharing one folder (ADR-0127): the device's owner lets chosen members or org units work in this folder, each capped at
 * a permission mode, without opening the rest of the device. The same rules as the device's own grants (`grants.ts`):
 * soft revocation, audited, and the device's live sessions re-checked after every change. A folder of a team project is
 * never shared this way: the team project decides there. A start on someone else's device still needs its owner's consent
 * (ADR-0085); a grant here never gives it.
 */

type FolderRow = { p: typeof projects.$inferSelect; d: typeof devices.$inferSelect };

/** Current grants of the given folders, by folder. */
export async function loadFolderGrants(
  tx: Tx,
  projectIds: readonly string[],
): Promise<Map<string, DeviceGrant[]>> {
  if (projectIds.length === 0) return new Map();
  const rows = await tx
    .select()
    .from(projectGrants)
    .where(and(inArray(projectGrants.projectId, [...projectIds]), isNull(projectGrants.revokedAt)))
    .orderBy(asc(projectGrants.createdAt), asc(projectGrants.principalId));
  const named = await namedGrants(tx, rows);
  const out = new Map<string, DeviceGrant[]>();
  rows.forEach((r, i) => {
    out.set(r.projectId, [...(out.get(r.projectId) ?? []), named[i]!]);
  });
  return out;
}

/**
 * Ends the sharing of folders whose grants no longer decide: one that joined a team project (`linked`), or that its
 * owner took off the device (`removed`; it comes back unshared). The owner said "start without asking me" to the people
 * of the folder, so that consent ends with it. Returns whether anybody lost a grant; the caller then has the device's
 * live sessions checked again, after its transaction commits.
 */
export async function endFolderSharing(
  tx: Tx,
  core: Pick<Core, "audit">,
  folder: { projectId: string; deviceId: string },
  reason: "linked" | "removed",
): Promise<boolean> {
  const { projectId, deviceId } = folder;
  // Linked: the team project may well include them, so no revoked row may stay to refuse them there.
  const ended =
    reason === "linked"
      ? await tx
          .delete(projectGrants)
          .where(eq(projectGrants.projectId, projectId))
          .returning({ revokedAt: projectGrants.revokedAt })
      : await tx
          .update(projectGrants)
          .set({ revokedAt: sql`now()` })
          .where(and(eq(projectGrants.projectId, projectId), isNull(projectGrants.revokedAt)))
          .returning({ revokedAt: projectGrants.revokedAt });
  if (ended.length === 0) return false;
  const { rows } = await tx.execute<{ id: string }>(
    sql`select id from app.retire_folder_host_grants(${projectId}::uuid)`,
  );
  await core.audit.record(tx, {
    action: "project.sharing_ended",
    resourceType: "project",
    resourceId: projectId,
    deviceId,
    metadata: { reason, grants: ended.length },
  });
  await auditConsentEnd(
    tx,
    core,
    folder,
    rows.map((r) => r.id),
  );
  return true;
}

/**
 * While nobody else can use the folder, "start without asking me" does not outlive them: whoever is let in later was
 * not meant by it. Runs after a person is removed and before one is added (the device may have stopped being shared in
 * between). On a device others still use, the owner's permission stays theirs to revoke. Runs as the owner, who alone
 * sees these rows (RLS).
 */
async function endUnusedConsent(tx: Tx, core: Pick<Core, "audit">, { p, d }: FolderRow): Promise<void> {
  const live = (await loadFolderGrants(tx, [p.id])).get(p.id) ?? [];
  if (live.length > 0) return;
  if (!p.personal) {
    const others = await tx
      .select({ id: deviceGrants.principalId })
      .from(deviceGrants)
      .where(and(eq(deviceGrants.deviceId, d.id), isNull(deviceGrants.revokedAt)))
      .limit(1);
    if (d.shared || others.length > 0) return;
  }
  const retired = await tx
    .update(workHostGrants)
    .set({ revokedAt: sql`clock_timestamp()`, revision: sql`${workHostGrants.revision} + 1` })
    .where(
      and(
        eq(workHostGrants.projectId, p.id),
        isNull(workHostGrants.teamUnitId),
        isNull(workHostGrants.revokedAt),
      ),
    )
    .returning({ id: workHostGrants.id });
  await auditConsentEnd(
    tx,
    core,
    { projectId: p.id, deviceId: d.id },
    retired.map((r) => r.id),
  );
}

async function auditConsentEnd(
  tx: Tx,
  core: Pick<Core, "audit">,
  { projectId, deviceId }: { projectId: string; deviceId: string },
  ids: readonly string[],
): Promise<void> {
  for (const id of ids)
    await core.audit.record(tx, {
      action: "work_host_grant.revoked",
      resourceType: "work_host_grant",
      resourceId: id,
      deviceId,
      metadata: { projectId },
    });
}

/** A shareable folder of the caller's own device, or the refusal (`hideAs404`: the same 404 as a missing one). */
async function shareableFolder(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  id: string,
  opts: { lock: boolean; hideAs404: boolean },
): Promise<FolderRow> {
  const { userId } = authOf(req);
  const q = tx
    .select({ p: projects, d: devices })
    .from(projects)
    .innerJoin(devices, eq(devices.id, projects.deviceId))
    .where(
      and(
        eq(projects.id, id),
        eq(projects.kind, "folder"),
        isNull(projects.folderPreparationId),
        isNull(projects.removedAt),
        isNull(devices.revokedAt),
      ),
    );
  const [row] = opts.lock ? await q.for("update", { of: projects }) : await q;
  if (!row) throw notFound("Project not found", "project_not_found");
  await perms.assertCan(
    req,
    tx,
    "device.update",
    deviceFacts(row.d, userId, await loadDeviceAccess(tx, userId)),
    { hideAs404: opts.hideAs404 },
  );
  const [linked] = await tx
    .select({ unitId: workProjectRepos.unitId })
    .from(workProjectRepos)
    .where(eq(workProjectRepos.projectId, row.p.id));
  if (linked)
    throw conflict("This folder belongs to a team project. Share it from the project.", "project_linked");
  return row;
}

// As a device grant does: it opens or closes sessions, so every list that may change reads again.
const announce = (tx: Tx, core: Pick<Core, "realtime">, row: FolderRow) =>
  core.realtime.appendEvent(tx, `org:${tenantOf(tx).organizationId}`, EventTypes.deviceUpdated, {
    deviceId: row.d.id,
    status: row.d.status,
    changed: true,
  });

/** Lets a member or a unit use the folder up to `maxMode`, audited. Returns whether anything changed. */
async function grantFolder(
  req: FastifyRequest,
  tx: Tx,
  core: Pick<Core, "audit" | "realtime">,
  row: FolderRow,
  kind: "user" | "unit",
  principalId: string,
  maxMode: PermissionMode,
): Promise<boolean> {
  const auth = authOf(req);
  const projectId = row.p.id;
  await assertPrincipal(tx, kind, principalId, row.d.ownerUserId);
  // As on the device (D-05): a Full access cap only while the device reports its owner's local opt-in.
  if (maxMode === "fullAccess" && !row.d.fullAccessOptIn)
    throw conflict(FULL_ACCESS_OPT_IN_MESSAGE, "device_opt_in");
  const [current] = await tx
    .select({ maxMode: projectGrants.maxMode })
    .from(projectGrants)
    .where(
      and(
        eq(projectGrants.projectId, projectId),
        eq(projectGrants.principalKind, kind),
        eq(projectGrants.principalId, principalId),
        isNull(projectGrants.revokedAt),
      ),
    );
  const changed = current?.maxMode !== maxMode;
  if (changed) {
    // Before the first person is let in: a yes left from when others could use the folder does not cover them.
    await endUnusedConsent(tx, core, row);
    await tx
      .insert(projectGrants)
      .values({
        organizationId: auth.organizationId,
        projectId,
        deviceId: row.d.id,
        principalKind: kind,
        principalId,
        maxMode,
        createdBy: auth.userId,
      })
      .onConflictDoUpdate({
        target: [projectGrants.projectId, projectGrants.principalKind, projectGrants.principalId],
        set: current
          ? { maxMode }
          : {
              maxMode,
              createdBy: auth.userId,
              createdAt: sql`now()`,
              revokedAt: null,
              revokedBy: null,
            },
      });
    await core.audit.record(tx, {
      action: current ? "project.grant_updated" : "project.grant_added",
      resourceType: "project",
      resourceId: projectId,
      deviceId: row.d.id,
      metadata: {
        principalKind: kind,
        principalId,
        maxMode,
        ...(current
          ? {
              previousMaxMode: current.maxMode,
              lowered: PERMISSION_MODE_RANK[maxMode] < PERMISSION_MODE_RANK[current.maxMode],
            }
          : {}),
      },
    });
    await announce(tx, core, row);
  }
  return changed;
}

/**
 * ADR-0205: the caller shares the folder of their own computer with these members, at Ask first, inside a larger change
 * (a session's audience). Refused like the Share dialog's own route, except that whoever reads the session already knows
 * the project, so a caller who may not share it gets a 403. Returns the device, whose live sessions the caller has
 * checked again once its transaction commits.
 */
export async function shareFolderWithMembers(
  req: FastifyRequest,
  tx: Tx,
  core: Pick<Core, "audit" | "realtime">,
  perms: PermissionService,
  projectId: string,
  userIds: readonly string[],
): Promise<{ deviceId: string }> {
  const row = await shareableFolder(req, tx, perms, projectId, { lock: true, hideAs404: false });
  for (const userId of userIds) await grantFolder(req, tx, core, row, "user", userId, "default");
  return { deviceId: row.d.id };
}

export function registerProjectGrantRoutes(
  app: App,
  core: Core,
  hub: DeviceHub,
  perms: PermissionService,
): void {
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };
  const tags = ["device"];

  const ownFolder = (req: FastifyRequest, tx: Tx, id: string, lock: boolean) =>
    shareableFolder(req, tx, perms, id, { lock, hideAs404: true });

  const accessChanged = (row: FolderRow) =>
    hub.sessionHandler?.onAccessChanged(
      { deviceId: row.d.id, organizationId: row.d.organizationId },
      "access_changed",
    );

  app.get(
    "/projects/:projectId/grants",
    { ...user, schema: { tags, params: ProjectGrantListParams, response: { 200: ProjectGrantList } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { p } = await ownFolder(req, tx, req.params.projectId, false);
        return { grants: (await loadFolderGrants(tx, [p.id])).get(p.id) ?? [] };
      }),
  );

  app.put(
    "/projects/:projectId/grants/:kind/:principalId",
    {
      ...user,
      schema: {
        tags,
        params: ProjectGrantParams,
        body: PutDeviceGrantRequest,
        response: { 200: ProjectGrant },
      },
    },
    async (req) => {
      const { projectId, kind, principalId } = req.params;
      const { maxMode } = req.body;
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await ownFolder(req, tx, projectId, true);
        const changed = await grantFolder(req, tx, core, row, kind, principalId, maxMode);
        const grant = (await loadFolderGrants(tx, [projectId]))
          .get(projectId)
          ?.find((g) => g.principalKind === kind && g.principalId === principalId);
        return { row, grant: grant!, changed };
      });
      if (result.changed) await accessChanged(result.row);
      return result.grant;
    },
  );

  app.delete(
    "/projects/:projectId/grants/:kind/:principalId",
    { ...user, schema: { tags, params: ProjectGrantParams, response: { 200: Ok } } },
    async (req) => {
      const { projectId, kind, principalId } = req.params;
      const row = await core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const folder = await ownFolder(req, tx, projectId, true);
        // Soft revocation, as on the device: the row stays so the removed person's turns are refused, never floored.
        const [removed] = await tx
          .update(projectGrants)
          .set({ revokedAt: sql`now()`, revokedBy: auth.userId })
          .where(
            and(
              eq(projectGrants.projectId, projectId),
              eq(projectGrants.principalKind, kind),
              eq(projectGrants.principalId, principalId),
              isNull(projectGrants.revokedAt),
            ),
          )
          .returning({ maxMode: projectGrants.maxMode });
        if (!removed) throw notFound("Grant not found");
        await core.audit.record(tx, {
          action: "project.grant_removed",
          resourceType: "project",
          resourceId: projectId,
          deviceId: folder.d.id,
          metadata: { principalKind: kind, principalId, maxMode: removed.maxMode },
        });
        await endUnusedConsent(tx, core, folder);
        await announce(tx, core, folder);
        return folder;
      });
      await accessChanged(row);
      return { ok: true as const };
    },
  );
}
