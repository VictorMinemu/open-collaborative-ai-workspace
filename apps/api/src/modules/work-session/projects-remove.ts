import { EventTypes, Ok, type WorkSessionStatus } from "@ocw/contracts";
import { devices, projects, type Tx, tenantOf, workProjectRepos, workSessions } from "@ocw/db";
import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { deviceFacts, endFolderSharing, loadDeviceAccess } from "../device";
import { deleteUnit, lockUnits, orgTopic, type PermissionService, requireUnit } from "../organization";
import { archiveWorkSession, type WorkSessionControllerDeps } from "./controller";
import { projectFor, repoSessionCount, unlinkRepo } from "./projects";

/**
 * Deleting a project (ADR-0132). OCW forgets it: the team project's unit goes, its folders are unlinked, and the ones on
 * the caller's own computers leave OCW, so they can be added again. A folder and its files are never touched. A folder
 * on someone else's computer is only unlinked, as Unlink does: taking it out of OCW is its owner's decision.
 */

type FolderRow = { p: typeof projects.$inferSelect; d: typeof devices.$inferSelect };

/** A turn may be working in the folder: the person stops it first. */
const WORKING: readonly WorkSessionStatus[] = ["provisioning", "running", "waiting_approval"];

const busy = (name: string) =>
  conflict(`A session is working in ${name}. Stop it first, then try again.`, "folder_busy");

/** What is left after archiving is a session the caller can't see, or one that has just started. */
const stillOpen = (name: string) =>
  conflict(
    `Someone's session is still open in ${name}. Ask them to archive it, then try again.`,
    "folder_busy",
  );

/** Everyone who read a session through this folder is judged again once it is committed. */
function recheckAccess(tx: Tx, deps: WorkSessionControllerDeps, deviceId: string): void {
  const { organizationId, afterCommit } = tenantOf(tx);
  afterCommit(() => deps.svc.onAccessChanged({ deviceId, organizationId }, "access_changed"));
}

/**
 * Takes a folder out of OCW: its sessions are archived (their history stays), its sharing ends and its device is told to
 * forget it now, or when it is back (`forgotten_at`).
 */
async function removeFolder(
  tx: Tx,
  core: Core,
  deps: WorkSessionControllerDeps,
  { p, d }: FolderRow,
): Promise<void> {
  const sessions = await tx
    .select()
    .from(workSessions)
    .where(and(eq(workSessions.projectId, p.id), ne(workSessions.status, "archived")))
    .orderBy(asc(workSessions.id))
    .for("update");
  if (sessions.some((s) => WORKING.includes(s.status))) throw busy(p.name);
  for (const s of sessions) await archiveWorkSession(tx, deps, s);
  await tx
    .update(projects)
    .set({ removedAt: sql`coalesce(${projects.removedAt}, now())`, forgottenAt: sql`now()` })
    .where(eq(projects.id, p.id));
  // Counted whatever the caller can see: the audience rules hide some sessions from the computer's owner too. Also a
  // start that won the race for the folder's row, which is visible only now.
  if ((await repoSessionCount(tx, p.id)) > 0) throw stillOpen(p.name);
  const { organizationId, afterCommit } = tenantOf(tx);
  await endFolderSharing(tx, core, { projectId: p.id, deviceId: d.id }, "removed");
  recheckAccess(tx, deps, d.id);
  await core.audit.record(tx, {
    action: "project.removed",
    resourceType: "project",
    resourceId: p.id,
    deviceId: d.id,
    metadata: { sessions: sessions.length },
  });
  await core.realtime.appendEvent(tx, orgTopic(organizationId), EventTypes.projectUpdated, {
    deviceId: d.id,
    count: 1,
  });
  afterCommit(() => deps.startDeps.hub.forgetProjects(d.id, [p.localId]));
}

export function registerProjectRemovalRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  controller: WorkSessionControllerDeps,
  approvals: Pick<ApprovalService, "closeGone">,
): void {
  const tags = ["work-session"];
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };

  /** `work_project.manage` on the project, as archiving it: its leads, the leads above it and admins. */
  app.delete(
    "/work-projects/:unitId",
    { ...user, schema: { tags, params: z.object({ unitId: z.uuid() }), response: { 200: Ok } } },
    async (req: FastifyRequest<{ Params: { unitId: string } }>) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        await lockUnits(tx);
        const { unit } = await projectFor(
          req,
          tx,
          perms,
          req.params.unitId,
          "work_project.manage",
          "project",
        );
        const folders = await tx
          .select({ p: projects, d: devices })
          .from(workProjectRepos)
          .innerJoin(projects, eq(projects.id, workProjectRepos.projectId))
          .innerJoin(devices, eq(devices.id, projects.deviceId))
          .where(eq(workProjectRepos.unitId, unit.id))
          .orderBy(asc(projects.id));
        for (const folder of folders) {
          await unlinkRepo(tx, core, unit.id, { projectId: folder.p.id, deviceId: folder.d.id });
          if (folder.d.ownerUserId === userId && !folder.d.revokedAt)
            await removeFolder(tx, core, controller, folder);
          else recheckAccess(tx, controller, folder.d.id);
        }
        await deleteUnit(core, tx, approvals, await requireUnit(tx, unit.id));
        return { ok: true as const };
      }),
  );

  /** A folder outside team projects, by the owner of its device only; anyone else gets the same 404. */
  app.delete(
    "/projects/:projectId",
    { ...user, schema: { tags, params: z.object({ projectId: z.uuid() }), response: { 200: Ok } } },
    async (req: FastifyRequest<{ Params: { projectId: string } }>) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        const [row] = await tx
          .select({ p: projects, d: devices, linked: workProjectRepos.unitId })
          .from(projects)
          .innerJoin(devices, eq(devices.id, projects.deviceId))
          .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, projects.id))
          .where(
            and(
              eq(projects.id, req.params.projectId),
              eq(projects.kind, "folder"),
              isNull(projects.folderPreparationId),
              isNull(projects.removedAt),
              isNull(devices.revokedAt),
            ),
          );
        if (row?.d.ownerUserId !== userId) throw notFound("Project not found", "project_not_found");
        await perms.assertCan(
          req,
          tx,
          "device.update",
          deviceFacts(row.d, userId, await loadDeviceAccess(tx, userId)),
          { hideAs404: true },
        );
        if (row.linked)
          throw conflict(
            "This folder belongs to a team project. Delete it from the project.",
            "project_linked",
          );
        await removeFolder(tx, core, controller, row);
        return { ok: true as const };
      }),
  );
}
