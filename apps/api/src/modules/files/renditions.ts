import { randomUUID } from "node:crypto";
import { fileRenditions as cache } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { FileViewer } from "../../lib/file-refs";
import { ObjectNotFoundError, type ObjectStorage } from "../artifact";
import type { FilesRouteCtx } from "./index";
import { readObject } from "./refs";

export type RenditionKind = typeof cache.$inferSelect.kind;
export type Source = { viewer: FileViewer; sha256: string; recheck?: (() => Promise<void>) | undefined };
const match = (source: Source, kind: RenditionKind) =>
  and(
    eq(cache.organizationId, source.viewer.organizationId),
    eq(cache.sourceSha256, source.sha256),
    eq(cache.kind, kind),
  );

/** A caller must already have decided the source as this viewer. A missing derived object can always be rebuilt. */
export async function readRendition(ctx: FilesRouteCtx, source: Source, kind: RenditionKind) {
  if (!ctx.storage) return null;
  const [row] = await ctx.core.db.withTenant(source.viewer, (tx) =>
    tx.update(cache).set({ lastUsedAt: sql`now()` }).where(match(source, kind)).returning(),
  );
  if (!row) return null;
  try {
    const bytes = await readObject(ctx.storage, row.objectKey, row.bytes);
    if (bytes?.length === row.bytes) return bytes;
  } catch (err) {
    if (!(err instanceof ObjectNotFoundError)) throw err;
  }
  await ctx.core.db.withTenant(source.viewer, (tx) => tx.delete(cache).where(eq(cache.id, row.id)));
  return null;
}

/** Use a fresh key per attempt. A race loser can remove only its own object. */
export async function writeRendition(ctx: FilesRouteCtx, source: Source, kind: RenditionKind, bytes: Buffer) {
  const storage = ctx.storage;
  if (!storage) return;
  const { organizationId } = source.viewer;
  const id = randomUUID();
  const objectKey = "org/" + organizationId + "/renditions/" + id;
  await storage.put(objectKey, bytes, "application/octet-stream");
  let stored = false;
  try {
    const rows = await ctx.core.db.withTenant(source.viewer, (tx) =>
      tx
        .insert(cache)
        .values({ id, organizationId, objectKey, bytes: bytes.length, kind, sourceSha256: source.sha256 })
        .onConflictDoNothing()
        .returning({ id: cache.id }),
    );
    stored = rows.length > 0;
  } finally {
    if (!stored)
      await storage
        .remove([objectKey])
        .catch(() => ctx.core.log.warn({ id }, "could not remove redundant rendition"));
  }
}

export async function sweepRenditions(core: Core, storage: ObjectStorage | null) {
  if (!storage) return;
  let cursor: string | null = null;
  for (;;) {
    const due: { rows: Array<{ organization_id: string }> } = await core.db.pool.query<{
      organization_id: string;
    }>("select organization_id from app.due_file_rendition_orgs($1::uuid)", [cursor]);
    for (const { organization_id: organizationId } of due.rows) {
      cursor = organizationId;
      for (;;) {
        const count = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
          // Hold the selected rows against a simultaneous touch. A failed Garage delete rolls back to retry tomorrow.
          const gone = await tx.execute(sql`delete from app.file_renditions where id in (
        select id from app.file_renditions where last_used_at<now()-interval '30 days'
        order by last_used_at limit 100 for update skip locked
      ) returning object_key`);
          if (gone.rows.length) await storage.remove(gone.rows.map((row) => String(row.object_key)));
          return gone.rows.length;
        });
        if (count < 100) break;
      }
    }
    if (due.rows.length < 100) break;
  }
}
