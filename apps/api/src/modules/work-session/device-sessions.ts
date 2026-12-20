import type { WorkSession, WorkSessionTemplate } from "@ocw/contracts";
import { devices, orgUnits, type Tx, tenantOf, workProjectRepos, workSessions } from "@ocw/db";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { uuidArray } from "../organization";
import { sessionAccessSql, sessionResourceOf, sessionTemplateSql } from "./facts";
import { checkMcpAudience } from "./mcp-audience";
import { ACTIVE_STATES } from "./states";
import type { ViewerFilter } from "./viewer-fields";

const deviceColumns = {
  s: {
    id: workSessions.id,
    deviceId: workSessions.deviceId,
    status: workSessions.status,
    createdBy: workSessions.createdBy,
    mcpBound: workSessions.mcpBound,
  },
};

/** The card and list use the same audience and project path. The card never reads titles, prompts or settings. */
function sessionAudienceColumns(userId: string | null) {
  return {
    deviceRevoked: devices.revokedAt,
    deviceOwner: devices.ownerUserId,
    unitPath: orgUnits.path,
    access: userId === null ? sql<string[]>`'{}'::text[]` : sessionAccessSql(userId),
    template: userId === null ? sql<null>`null::text` : sessionTemplateSql(userId),
  };
}

interface AudienceRow {
  s: Pick<typeof workSessions.$inferSelect, "id" | "createdBy" | "mcpBound">;
  deviceOwner: string;
  deviceRevoked: string | null;
  unitPath: readonly string[] | null;
  access: string[];
  template: WorkSessionTemplate | null;
}

/** Narrow by the live audience first. The caller still decides work_session.read on each row's facts. */
export async function readableSessions<T extends AudienceRow>(
  tx: Tx,
  userId: string | null,
  select: (audience: ReturnType<typeof sessionAudienceColumns>) => Promise<T[]>,
) {
  const all = await select(sessionAudienceColumns(userId));
  const rows = userId === null ? all : all.filter((r) => (r.access ?? []).length > 0);
  if (userId)
    for (const row of rows)
      if (row.s.mcpBound) row.access = await checkMcpAudience(tx, row.s.id, userId, row.access);
  return rows.map((row) => ({
    ...row,
    facts: {
      sessionId: row.s.id,
      sessionTemplate: row.template ?? undefined,
      createdBy: row.s.createdBy,
      deviceOwnerUserId: row.deviceOwner,
      deviceRevoked: row.deviceRevoked !== null,
      unitPath: row.unitPath ?? [],
      access: row.access ?? [],
    },
  }));
}

/** Only the authenticated viewer's allowed active sessions leave the Work Session module. */
export async function activeSessionsByDevice(
  tx: Tx,
  userId: string,
  deviceIds: readonly string[],
  filter: ViewerFilter,
) {
  const grouped = new Map<string, Array<Pick<WorkSession, "id" | "status">>>();
  if (!userId || !deviceIds.length || tenantOf(tx).userId !== userId) return grouped;
  // A revocation may have committed since the route selected its device rows. History remains readable separately.
  const where = and(
    sql`${workSessions.deviceId} = any(${uuidArray(deviceIds)})`,
    isNull(devices.revokedAt),
    inArray(workSessions.status, ACTIVE_STATES),
  );
  const rows = await readableSessions(tx, userId, (audience) =>
    tx
      .select({ ...deviceColumns, ...audience })
      .from(workSessions)
      .innerJoin(devices, eq(devices.id, workSessions.deviceId))
      .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, workSessions.projectId))
      .leftJoin(orgUnits, eq(orgUnits.id, workProjectRepos.unitId))
      .where(where)
      .orderBy(desc(workSessions.updatedAt), asc(workSessions.id)),
  );
  const allowed = await filter(rows, "work_session.read", (r) => sessionResourceOf(r.facts, userId));
  for (const { s } of allowed) {
    const sessions = grouped.get(s.deviceId) ?? [];
    sessions.push({ id: s.id, status: s.status });
    grouped.set(s.deviceId, sessions);
  }
  return grouped;
}
