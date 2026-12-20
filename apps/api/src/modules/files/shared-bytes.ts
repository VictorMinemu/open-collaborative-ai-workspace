import { createHash } from "node:crypto";
import { canonicalJson, type SharedFileRef } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import type { FileViewer, SharedItem } from "../../lib/file-refs";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";

type SharedReadContext = Pick<FilesRouteCtx, "core" | "fileRefs" | "storage">;

export const SHARED_CHUNK = 256 * 1024;
export function projectionBinding(viewer: FileViewer, item: SharedItem) {
  return sha256Hex(
    canonicalJson([
      "ocw.shared-preview.v1",
      viewer.organizationId,
      viewer.userId,
      item.issuerId,
      item.grantId,
      item.file.ref,
      item.file.role,
      item.digest,
    ]),
  );
}
/** Token frames have their own signed session binding. A cookie request also checks its live session between chunks. */
export async function currentProjection(
  ctx: SharedReadContext,
  viewer: FileViewer & { sessionId?: string | null },
  ref: SharedFileRef,
) {
  const item = await ctx.core.db.withTenant(
    { organizationId: viewer.organizationId, userId: viewer.userId, sessionId: viewer.sessionId ?? null },
    async (tx) => {
      if (
        viewer.sessionId &&
        (await tx.execute(sql`select app.delg_live_session() is not null as live`)).rows[0]?.live !== true
      )
        return null;
      return ctx.fileRefs?.resolveSharedItem?.(viewer, ref, tx);
    },
  );
  if (!item) throw fileNotFound();
  return item;
}
export async function assertSharedCurrent(ctx: SharedReadContext, viewer: FileViewer, item: SharedItem) {
  const live = await currentProjection(ctx, viewer, item.file.ref);
  if (projectionBinding(viewer, live) !== projectionBinding(viewer, item)) throw fileNotFound();
}

/** A chunk is never placed in an HTTP buffer or renderer before its post-wait check. */
export async function sharedPart(
  ctx: SharedReadContext,
  viewer: FileViewer,
  item: SharedItem,
  offset: number,
  length: number,
  signal?: AbortSignal,
) {
  if (
    signal?.aborted ||
    offset < 0 ||
    length < 0 ||
    length > SHARED_CHUNK ||
    offset + length > item.file.bytes
  )
    throw fileNotFound();
  await assertSharedCurrent(ctx, viewer, item);
  if (!length) return Buffer.alloc(0);
  let data: Buffer;
  if (item.bytes.kind === "text")
    data = Buffer.from(item.bytes.content, "utf8").subarray(offset, offset + length);
  else {
    if (!ctx.storage?.readRange) throw fileNotFound();
    try {
      data = Buffer.from(await ctx.storage.readRange(item.bytes.key, offset, length, signal));
    } catch {
      throw fileNotFound();
    }
  }
  if (data.length !== length || signal?.aborted) throw fileNotFound();
  await assertSharedCurrent(ctx, viewer, item);
  return data;
}

export async function sharedBytes(
  ctx: SharedReadContext,
  viewer: FileViewer,
  item: SharedItem,
  limit: number,
  partial = false,
) {
  const size = Math.min(limit, item.file.bytes);
  if (!partial && size !== item.file.bytes) throw fileNotFound();
  const parts: Buffer[] = [];
  for (let offset = 0; offset < size; offset += SHARED_CHUNK) {
    parts.push(await sharedPart(ctx, viewer, item, offset, Math.min(size - offset, SHARED_CHUNK)));
  }
  const bytes = Buffer.concat(parts);
  if (size === item.file.bytes && createHash("sha256").update(bytes).digest("hex") !== item.digest)
    throw fileNotFound();
  await assertSharedCurrent(ctx, viewer, item);
  return bytes;
}
