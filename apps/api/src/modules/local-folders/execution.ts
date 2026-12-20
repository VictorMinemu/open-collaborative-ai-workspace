import { FolderExecution, FolderExecutionPermit } from "@ocw/contracts";
import { FolderExportStart } from "@ocw/contracts/folder-native";
import {
  localFolderLeases as leases,
  localFolderProjects,
  projects,
  type Tx,
  tenantOf,
  type workSessions,
} from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { withSessionCreator } from "../skills";
import { sessionFacts } from "../work-session";
import { folderServiceDeadline } from "./deadlines";
import { type FolderServices, lockFolder } from "./grants";
import { generationOf, lockLease } from "./leases";
import { destination } from "./snapshots";

export type BoundSession = typeof workSessions.$inferSelect;

/** The initial export consent includes the exact server, payer, supported
 * runtime, model, audience and origin. Changes to bot rights alone do not
 * cancel the human's independent snapshot. The source need not stay online. */
export async function activeExecution(tx: Tx, s: FolderServices, row: BoundSession) {
  const prep = row.folderPreparationId;
  if (
    !prep ||
    row.organizationId !== tenantOf(tx).organizationId ||
    row.startedByAgentId ||
    row.visibility !== "owner" ||
    row.worktree ||
    row.permissionMode === "fullAccess" ||
    row.permissionMode === "auto" ||
    row.status === "failed" ||
    row.status === "completed" ||
    row.status === "host_offline" ||
    !row.poolAccountId ||
    row.status === "archived"
  )
    return null;
  const payerId = row.poolAccountId;
  return withSessionCreator(tx, row.createdBy, async () => {
    const [edge] = await tx
      .select({ folderId: leases.folderId })
      .from(leases)
      .innerJoin(localFolderProjects, eq(localFolderProjects.preparationId, leases.preparationId))
      .innerJoin(projects, eq(projects.id, localFolderProjects.projectId))
      .where(
        and(
          eq(leases.preparationId, prep),
          eq(leases.sessionId, row.id),
          eq(leases.ownerUserId, row.createdBy),
          eq(leases.serviceDeviceId, row.deviceId),
          eq(projects.id, row.projectId),
          eq(projects.folderPreparationId, prep),
          eq(projects.localId, `folder:${prep}`),
          isNull(projects.removedAt),
        ),
      );
    if (!edge) return null;
    const root = await lockFolder(tx, edge.folderId);
    const l = await lockLease(tx, prep);
    if (
      !root ||
      root.revokedAt ||
      root.ownerUserId !== row.createdBy ||
      !l ||
      l.phase !== "executing" ||
      !l.lastContactAt ||
      l.closingAt ||
      l.stopId ||
      l.releasedAt ||
      l.sessionId !== row.id ||
      l.serviceDeviceId !== row.deviceId ||
      l.originDeviceId !== root.deviceId ||
      l.model !== row.model ||
      l.runtime !== row.runtime
    )
      return null;
    const deadline = folderServiceDeadline(Date.parse(l.lastContactAt), "execution");
    const intent = FolderExportStart.safeParse(l.intent);
    if (!intent.success || !Number.isFinite(deadline) || deadline <= Date.now()) return null;
    const who = { kind: "user" as const, userId: row.createdBy };
    const facts = await sessionFacts(tx, row.createdBy, row);
    for (const permission of ["work_session.read", "work_session.prompt"] as const)
      if (!(await s.permissions.decide(tx, who, permission, facts)).allowed) return null;
    const target = await destination(tx, s, root, row.deviceId, l.runtime, { lease: l, payerId });
    if (
      !target ||
      target.audienceHash !== intent.data.audienceHash ||
      target.payerHash !== intent.data.payerHash ||
      target.targetHash !== intent.data.targetHash ||
      target.view.serviceOwnerId !== l.serviceOwnerId ||
      !target.view.models.includes(l.model) ||
      !target.current() ||
      deadline <= Date.now()
    )
      return null;
    return FolderExecutionPermit.parse({
      generation: FolderExecution.parse(generationOf(l)),
      runtime: l.runtime,
      model: l.model,
      deadline: new Date(deadline).toISOString(),
    });
  });
}
