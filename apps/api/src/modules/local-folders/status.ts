import { FolderSessionStatusList } from "@ocw/contracts";
import { localFolderLeases as leases, localFolderResults as results, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { decideFolder, type FolderServices } from "./grants";

const iso = (at: string | null) => (at ? new Date(at).toISOString() : null);
/** Owner RLS and the live device decision both apply. No manifest,
 * storage key, file name, service grant or preview is a session field. */
export async function ownerSessions(tx: Tx, s: FolderServices) {
  const ownerId = tenantOf(tx).userId;
  if (!ownerId) return { sessions: [] };
  const rows = await tx
    .select({
      startId: leases.startId,
      folderId: leases.folderId,
      generation: leases.generation,
      preparationId: leases.preparationId,
      originDeviceId: leases.originDeviceId,
      serviceDeviceId: leases.serviceDeviceId,
      sessionId: leases.sessionId,
      phase: leases.phase,
      returnFailed: sql<boolean>`coalesce(${leases.stopReason}='return_unavailable',false)`,
      disposition: leases.disposition,
      baseline: leases.baseline,
      createdAt: leases.createdAt,
      lastContactAt: leases.lastContactAt,
      frozenAt: leases.frozenAt,
      dispatchedAt: leases.dispatchedAt,
      releasedAt: leases.releasedAt,
      originReleasedAt: leases.originReleasedAt,
      expiresAt: results.expiresAt,
      resultId: results.id,
    })
    .from(leases)
    .leftJoin(results, eq(results.preparationId, leases.preparationId))
    .where(
      and(
        eq(leases.ownerUserId, ownerId),
        or(
          isNull(leases.originReleasedAt),
          eq(leases.disposition, "pending"),
          gt(leases.releasedAt, sql`now()-interval '7 days'`),
        ),
      ),
    )
    .orderBy(desc(leases.createdAt), desc(leases.generation));
  const allowed = new Set<string>();
  for (const deviceId of new Set(rows.map((x) => x.originDeviceId)))
    if (await decideFolder(tx, s.permissions, { ownerId, deviceId, action: "manage" })) allowed.add(deviceId);
  return FolderSessionStatusList.parse({
    sessions: rows
      .filter((row) => allowed.has(row.originDeviceId))
      .map((row) => {
        const expired =
          row.disposition === "pending" && !!row.expiresAt && Date.parse(row.expiresAt) <= Date.now();
        if (expired) return { ...row, disposition: "expired" as const, expiresAt: null, resultId: null };
        return row;
      })
      .map((row) => ({
        ...row,
        createdAt: iso(row.createdAt),
        lastContactAt: iso(row.lastContactAt),
        frozenAt: iso(row.frozenAt),
        dispatchedAt: iso(row.dispatchedAt),
        releasedAt: iso(row.releasedAt),
        originReleasedAt: iso(row.originReleasedAt),
        expiresAt: row.disposition === "pending" ? iso(row.expiresAt) : null,
        returnFailed: row.returnFailed && !row.releasedAt,
        resultId: row.disposition === "pending" ? row.resultId : null,
      })),
  });
}
