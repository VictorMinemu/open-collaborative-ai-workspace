import { FILE_LIMITS, SAVED_REVISION_LIMITS } from "@ocw/contracts";
import { savedFileRevisions as revisions, type savedFiles, type Tx } from "@ocw/db";
import { and, desc, eq, lt, sql, sum } from "drizzle-orm";
import { lineChanges } from "../memory";
import type { FilesRouteCtx } from "./index";
import { readObject } from "./refs";

type SavedRow = typeof savedFiles.$inferSelect;
const forFile = (userId: string, id: string) =>
  and(eq(revisions.ownerUserId, userId), eq(revisions.savedFileId, id));

export async function revisionBytes(tx: Tx, userId: string) {
  const [row] = await tx
    .select({ bytes: sum(revisions.bytes) })
    .from(revisions)
    .where(eq(revisions.ownerUserId, userId));
  return Number(row?.bytes ?? 0);
}

/** The old object has its own immutable key. Read outside the advisory lock, then verify the version at the write. */
export async function countRevisionChanges(
  ctx: FilesRouteCtx,
  row: Pick<SavedRow, "objectKey" | "sizeBytes">,
  next: string,
) {
  if (!ctx.storage || row.sizeBytes > FILE_LIMITS.textEditMaxBytes) return { added: 0, removed: 0 };
  const bytes = await readObject(ctx.storage, row.objectKey, FILE_LIMITS.textEditMaxBytes);
  if (!bytes) return { added: 0, removed: 0 };
  const { added, removed } = lineChanges(bytes.toString("utf8"), next);
  return { added, removed };
}

export async function keepSavedRevision(tx: Tx, row: SavedRow, changes: { added: number; removed: number }) {
  await tx.insert(revisions).values({
    organizationId: row.organizationId,
    ownerUserId: row.ownerUserId,
    savedFileId: row.id,
    version: row.version,
    objectKey: row.objectKey,
    bytes: row.sizeBytes,
    sha256: row.sha256,
    createdAt: row.updatedAt,
    ...changes,
  });
}

/**
 * Under the same owner lock as a save. D-13 protects the union of the last 50 and the last 90 days.
 * Quota pressure can evict earlier copies globally, oldest first. Live files never enter this query.
 * Delete the minimum prefix whose cumulative bytes cover the excess, including the crossing row.
 */
export async function trimRevisions(tx: Tx, userId: string, maxRevisionBytes: number) {
  const deleted = await tx.execute(sql`
  with ranked as (
    select id,created_at,bytes,row_number() over(partition by saved_file_id order by version desc) as pos
    from app.saved_file_revisions where owner_user_id=${userId}::uuid
  ), recent as (
    select * from ranked where pos<=${SAVED_REVISION_LIMITS.versions}
      or created_at>=now()-${SAVED_REVISION_LIMITS.days}*interval '1 day'
  ), kept as (
    select id, sum(bytes) over(order by created_at desc,id desc) as running from recent
  )
  delete from app.saved_file_revisions r
    where owner_user_id=${userId}::uuid and not exists (
      select 1 from kept where id=r.id and running<=${maxRevisionBytes}
    ) returning object_key
 `);
  return deleted.rows.map((r) => String(r.object_key));
}

export async function revisionKeys(tx: Tx, userId: string, id: string) {
  const rows = await tx.select({ key: revisions.objectKey }).from(revisions).where(forFile(userId, id));
  return rows.map((r) => r.key);
}

export async function listSavedRevisions(tx: Tx, userId: string, id: string, cursor?: number) {
  const pageSize = 20;
  const rows = await tx
    .select({
      version: revisions.version,
      bytes: revisions.bytes,
      sha256: revisions.sha256,
      createdAt: revisions.createdAt,
      added: revisions.added,
      removed: revisions.removed,
    })
    .from(revisions)
    .where(and(forFile(userId, id), cursor ? lt(revisions.version, cursor) : undefined))
    .orderBy(desc(revisions.version))
    .limit(pageSize + 1);
  const page = rows.slice(0, pageSize).map((r) => ({ ...r, createdAt: new Date(r.createdAt).toISOString() }));
  return { revisions: page, nextCursor: rows.length > pageSize ? (page.at(-1)?.version ?? null) : null };
}

export async function findSavedRevision(tx: Tx, userId: string, id: string, version: number) {
  const [row] = await tx
    .select()
    .from(revisions)
    .where(and(forFile(userId, id), eq(revisions.version, version)))
    .limit(1);
  return row;
}
