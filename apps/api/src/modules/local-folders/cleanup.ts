import { FOLDER_LIMITS as L } from "@ocw/contracts";
import {
  orgMembers,
  localFolderResults as results,
  type Tx,
  localFolderTransfers as transfers,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { JobData } from "../../lib/jobs";
import { type FolderServices, folderAudit, lockFolder } from "./grants";
import { lockLease } from "./leases";
import { disposeResult } from "./retention";
import { ATTEMPTS, folderObjectKey, STREAM_LIMIT } from "./transfers";
import { watchFolderObject } from "./watch-object";

type Sweep = JobData<"local_folder.sweep">;
const same = (key: Sweep) =>
  and(
    eq(transfers.organizationId, key.organizationId),
    eq(transfers.ownerUserId, key.ownerId),
    eq(transfers.preparationId, key.preparationId),
    eq(transfers.objectId, key.objectId),
  );

async function claim(tx: Tx, s: FolderServices, key: Sweep, now: number) {
  const { ownerId, preparationId, objectId } = key;
  const [edge] = await tx
    .select({ folderId: transfers.folderId })
    .from(transfers)
    .where(and(same(key), eq(transfers.direction, "upload"), isNull(transfers.purgedAt)))
    .limit(1);
  if (!edge) return null;
  const root = await lockFolder(tx, edge.folderId);
  const l = root && (await lockLease(tx, preparationId));
  if (!l || !root || l.folderId !== root.id || l.ownerUserId !== ownerId) return null;
  // One physical upload plus at most ATTEMPTS readers for its operation.
  const rows = await tx
    .select()
    .from(transfers)
    .where(same(key))
    .limit(ATTEMPTS + 2)
    .for("update");
  const upload = rows.find((r) => r.direction === "upload");
  if (
    !upload ||
    upload.purgedAt ||
    rows.length > ATTEMPTS + 1 ||
    rows.some(
      (r) =>
        r.generation !== l.generation ||
        r.folderId !== l.folderId ||
        r.originDeviceId !== l.originDeviceId ||
        r.serviceDeviceId !== l.serviceDeviceId ||
        r.purpose !== upload.purpose,
    )
  )
    return null;
  const later = async (at = now + L.claimMs) => {
    await watchFolderObject(tx, s, preparationId, objectId, Math.max(now + 1000, at));
    return null;
  };
  // The service may be offline for longer than either retention window.
  // Never infer that it has stopped or that an uncertain handoff is disposable.
  if (l.phase !== "released") return later();
  const [result] = await tx
    .select()
    .from(results)
    .where(eq(results.preparationId, preparationId))
    .for("update");
  if (
    l.disposition === "pending" &&
    upload.purpose === "result" &&
    (!result || result.objectId === objectId)
  ) {
    if (!result || result.handoffId !== l.handoffId || result.purgedAt || result.decidedAt) return later();
    const [member] = await tx
      .select({ id: orgMembers.userId })
      .from(orgMembers)
      .where(and(eq(orgMembers.userId, ownerId), isNull(orgMembers.deactivatedAt)));
    const until = Date.parse(result.expiresAt);
    if (member && until > now) return later(Math.min(until, now + L.claimMs));
    if (!(await disposeResult(tx, s, { root, l, result }, "expired", now))) return later();
  }
  if (!upload.completedAt && Date.parse(upload.createdAt) + L.abandonedMs > now)
    return later(Date.parse(upload.createdAt) + L.abandonedMs);
  for (const row of rows) {
    if (row.claimedAt && !row.completedAt) {
      const end = Math.min(Date.parse(row.claimedAt) + STREAM_LIMIT, Date.parse(row.expiresAt));
      if (end > now) return later(end);
    }
  }
  if (!s.storage) return later();
  // Fence all reads before dropping locks. Retries follow this very same key.
  await tx
    .update(transfers)
    .set({ supersededAt: new Date(now).toISOString() })
    .where(and(same(key), isNull(transfers.supersededAt)));
  return { id: upload.id, folderId: l.folderId, generation: l.generation, origin: l.originDeviceId };
}

/** One minted object per job. Missing objects are already removed, but
 * charge their capacity until the matching immutable ledger is confirmed.
 * Neither Garage calls nor large buffers are held inside the transaction. */
export async function sweepFolderTransfers(s: FolderServices, key: Sweep, now = Date.now()) {
  const { organizationId, ownerId, preparationId, objectId } = key;
  const tenant = { organizationId, userId: ownerId };
  const path = folderObjectKey(organizationId, objectId);
  if ((await s.core.identity.organizationName(organizationId)) === null) {
    // Jobs are inserted only in the transaction that allocated these random
    // object IDs. An actual tenant cascade removes all the generation edges.
    if (!s.storage) throw Error("Private storage unavailable");
    await s.storage.remove([path]);
    return;
  }
  const held = await s.core.db.withTenant(tenant, (tx) => claim(tx, s, key, now));
  if (!held || !s.storage) return;
  await s.storage.remove([path]);
  await s.core.db.withTenant(tenant, async (tx) => {
    const root = await lockFolder(tx, held.folderId);
    const l = root && (await lockLease(tx, preparationId));
    if (
      l?.phase !== "released" ||
      l.ownerUserId !== ownerId ||
      l.generation !== held.generation ||
      l.folderId !== held.folderId
    )
      return;
    const stamp = new Date(now).toISOString();
    const [purged] = await tx
      .update(transfers)
      .set({ purgedAt: stamp })
      .where(
        and(
          same(key),
          eq(transfers.id, held.id),
          eq(transfers.direction, "upload"),
          isNull(transfers.purgedAt),
          sql`${transfers.supersededAt} is not null`,
        ),
      )
      .returning({ id: transfers.id });
    if (!purged) return;
    await tx
      .update(transfers)
      .set({ purgedAt: stamp })
      .where(and(same(key), eq(transfers.direction, "download"), isNull(transfers.purgedAt)));
    await tx
      .update(results)
      .set({ purgedAt: stamp })
      .where(
        and(
          eq(results.preparationId, preparationId),
          eq(results.objectId, objectId),
          sql`${results.decidedAt} is not null`,
          isNull(results.purgedAt),
        ),
      );
    await folderAudit(tx, s, "purge_object", held.folderId, held.origin, true);
  });
}
