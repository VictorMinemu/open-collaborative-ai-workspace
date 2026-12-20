import { createHash } from "node:crypto";
import { PERSONAL_EXPORT_LIMITS as limits } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { reviewEvent } from "../../lib/delegation-boundary";
import { streamStoredZip } from "../../lib/zip-stream";
import { changed, type ExportContext } from "./context";
import { loadInventory, recheckInventory } from "./inventory";
import { readAsOwner } from "./lease";
import type { prepareManifest } from "./manifest";
import { type ExportLease, writePart } from "./part-ledger";
import { type ExportPart, readPart } from "./part-store";
import { lockExport } from "./request";

type Prepared = Awaited<ReturnType<typeof prepareManifest>>;
async function stage(ctx: ExportContext, lease: ExportLease, archive: Prepared, signal: AbortSignal) {
  const { core, storage } = ctx;
  const part = Buffer.allocUnsafe(Math.min(archive.prepared.size, limits.partBytes));
  let offset = 0,
    total = 0;
  const parts: ExportPart[] = [];
  const hash = createHash("sha256");
  async function flush() {
    signal.throwIfAborted();
    const bytes = part.subarray(0, offset);
    parts.push(await writePart(core, storage, lease, parts.length + 1, bytes, signal));
    offset = 0;
  }
  for await (const chunk of streamStoredZip(archive.prepared, signal)) {
    signal.throwIfAborted();
    hash.update(chunk);
    total += chunk.length;
    let at = 0;
    while (at < chunk.length) {
      const length = Math.min(chunk.length - at, part.length - offset);
      part.set(chunk.subarray(at, at + length), offset);
      at += length;
      offset += length;
      if (offset === part.length) await flush();
    }
  }
  if (offset) await flush();
  if (total !== archive.prepared.size || !parts.length) throw changed();
  return { parts, bytes: total, digest: hash.digest("hex") };
}

export async function publishExport(
  ctx: ExportContext,
  lease: ExportLease,
  archive: Prepared,
  signal: AbortSignal,
) {
  const { exportId, generationId, attemptId, leaseId } = lease;
  const { parts, bytes, digest } = await stage(ctx, lease, archive, signal);
  const verified = createHash("sha256");
  let count = 0;
  for (const part of parts) {
    signal.throwIfAborted();
    const data = await readPart(ctx.storage, part, signal);
    count += data.length;
    verified.update(data);
  }
  if (count !== bytes || verified.digest("hex") !== digest) throw new Error("Archive verification failed");
  return readAsOwner(ctx, lease, async (tx) => {
    signal.throwIfAborted();
    const job = await lockExport(tx, exportId);
    if (job?.status !== "preparing" || job.selectionDigest !== archive.selectionDigest) throw changed();
    await recheckInventory(ctx, tx, await loadInventory(tx, job));
    signal.throwIfAborted();
    const [progress] = (
      await tx.execute(
        sql`select app.export_progress(${exportId},${generationId},${attemptId},${leaseId},${archive.included}) as ok`,
      )
    ).rows;
    if (progress?.ok !== true) throw changed();
    const [result] = (
      await tx.execute(sql`select app.publish_export(${exportId},${generationId},${attemptId},${leaseId},
    ${archive.selectionDigest},${sql.param(parts.map((p) => p.partId))}::uuid[],${bytes},${digest}) as ok`)
    ).rows;
    if (result?.ok !== true) throw changed();
    await ctx.core.audit.record(tx, {
      ...reviewEvent("personal_export.build", { resourceId: exportId, requesterId: job.ownerId }),
      actorKind: "system",
      userId: job.ownerId,
    });
    return true;
  });
}
