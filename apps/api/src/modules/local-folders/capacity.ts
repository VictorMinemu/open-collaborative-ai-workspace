import { FOLDER_LIMITS as L } from "@ocw/contracts";
import { localFolderLeases as leases, type Tx, tenantOf, localFolderTransfers as transfers } from "@ocw/db";
import { and, eq, isNull, notExists, sql } from "drizzle-orm";

/** Called in the allocation transaction after the generation lock. Existing
 * objects, including ambiguous uploads, remain charged until confirmed purge.
 * Each live writer also reserves room for its largest possible return. */
export async function canReserveObject(
  tx: Tx,
  ownerId: string,
  bytes: number,
  kind: "acquire" | "handoff" | "retry",
) {
  const { organizationId, userId } = tenantOf(tx);
  if (!ownerId || ownerId !== userId || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > L.archive)
    return false;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"folder-capacity:" + organizationId + ":" + ownerId},736))`,
  );
  const [allocated] = await tx
    .select({ size: sql<number>`coalesce(sum(${transfers.bytes}),0)`.mapWith(Number) })
    .from(transfers)
    .where(
      and(eq(transfers.ownerUserId, ownerId), eq(transfers.direction, "upload"), isNull(transfers.purgedAt)),
    );
  const [reserved] = await tx
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(leases)
    .where(
      and(
        eq(leases.ownerUserId, ownerId),
        isNull(leases.releasedAt),
        isNull(leases.discardedBy),
        notExists(
          tx
            .select({ id: transfers.id })
            .from(transfers)
            .where(
              and(
                eq(transfers.preparationId, leases.preparationId),
                eq(transfers.purpose, "result"),
                eq(transfers.direction, "upload"),
                isNull(transfers.purgedAt),
              ),
            ),
        ),
      ),
    );
  const n = (reserved?.n ?? 0) + (kind === "acquire" ? 1 : kind === "handoff" ? -1 : 0);
  return n >= 0 && (allocated?.size ?? 0) + n * L.archive + bytes <= L.capacity;
}
