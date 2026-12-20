import { randomUUID } from "node:crypto";
import { EventTypes, Id, ReviewRevision, type SharedFileEdit, SharedFileRef } from "@ocw/contracts";
import { fileShareEdits, type TenantCtx, type Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { auditedChange, reviewEvent } from "../../lib/delegation-boundary";
import { queueSharedIndex } from "../../lib/shared-index-events";
import type { FilesRouteCtx } from "./index";
import {
  announce,
  fileNotFound,
  fullBytes,
  lockSaved,
  putText,
  savedKey,
  savedMaxBytes,
  savedTextBytes,
  saveFailed,
  secretsAcknowledged,
  versionConflict,
} from "./saved";
import { countRevisionChanges } from "./saved-revisions";
import { lockFileReview, shareDeadline } from "./share-grants";
import { sharedDetail, shareViewer } from "./shared-list";

/** A stale writer can learn a newer version only through the current decision on this same projection. */
async function editor(ctx: FilesRouteCtx, tx: Tx, input: SharedFileEdit) {
  const viewer = shareViewer(tx);
  const exact = await ctx.fileRefs?.resolveSharedItem?.(viewer, input.ref, tx);
  if (exact?.file.canEdit && exact.root === "saved" && exact.bytes.kind === "object")
    return { item: exact, objectKey: exact.bytes.key };
  if (!exact) {
    const [latest] = (
      await tx.execute(
        sql`select generation,version from app.shared_file_candidates(${input.ref.itemId},null,1)`,
      )
    ).rows;
    if (latest) {
      const ref = SharedFileRef.parse({
        ...input.ref,
        generation: latest.generation,
        version: latest.version,
      });
      const current = await ctx.fileRefs?.resolveSharedItem?.(viewer, ref, tx);
      if (current?.file.canEdit && ref.version !== input.expectedVersion) throw versionConflict(ref.version);
    }
  }
  throw fileNotFound();
}

const attemptKey = (org: string, owner: string, source: string, expected: number, id: string) =>
  `${savedKey(org, owner, source, expected + 1)}-${id}`;
async function discard(ctx: FilesRouteCtx, organizationId: string, id: string, abandon: boolean) {
  const store = ctx.storage;
  if (!store) return;
  try {
    await ctx.core.db.withTenant({ organizationId }, async (tx) => {
      const [row] = (await tx.execute(sql`select * from app.discard_share_edit(${id},${abandon})`)).rows;
      if (!row) return;
      const key = attemptKey(
        organizationId,
        Id.parse(row.owner_id),
        Id.parse(row.saved_file_id),
        ReviewRevision.parse(row.expected_version),
        id,
      );
      // A failed delete rolls back the deletion marker. A retry can only name this attempt.
      await store.remove([key]);
    });
  } catch {
    ctx.core.log.warn({ organizationId, resourceId: id }, "Unable to remove an uncommitted file revision");
  }
}
export async function sweepSharedEdits(ctx: FilesRouteCtx) {
  if (!ctx.storage) return;
  const { rows } = await ctx.core.db.pool.query("select * from app.due_share_edits()");
  for (const { organization_id, id } of rows)
    await discard(ctx, Id.parse(organization_id), Id.parse(id), false);
}

export async function editShared(
  ctx: FilesRouteCtx,
  actor: TenantCtx,
  itemId: string,
  input: SharedFileEdit,
) {
  const { organizationId, userId } = actor;
  if (!userId || itemId !== input.ref.itemId) throw fileNotFound();
  const body = savedTextBytes(input.content);
  const id = randomUUID();
  const event = reviewEvent("file_share.write", {
    resourceId: itemId,
    requesterId: userId,
    revision: input.expectedVersion,
    correlationId: id,
  });
  const maxBytes = savedMaxBytes(ctx);
  async function checkQuota(tx: Tx) {
    const fit = await tx.execute(
      sql`select app.can_fit_shared_edit(${itemId},${body.length},${maxBytes}) as ok`,
    );
    if (fit.rows[0]?.ok !== true) throw fullBytes(maxBytes);
  }
  const { item, objectKey } = await auditedChange(ctx.core, actor, event, async (tx) => {
    await lockFileReview(tx);
    const { item, objectKey } = await editor(ctx, tx, input);
    secretsAcknowledged(input.content, input.acknowledgeSecrets);
    await checkQuota(tx);
    await tx.insert(fileShareEdits).values({
      id,
      organizationId,
      ownerId: item.issuerId,
      editorId: userId,
      itemId,
      savedFileId: item.sourceId,
      expectedVersion: input.expectedVersion,
      expectedGeneration: input.ref.generation,
      bytes: body.length,
      digest: sha256Hex(input.content),
      ...(await shareDeadline(tx)),
    });
    return { item, objectKey };
  });
  const key = attemptKey(organizationId, item.issuerId, item.sourceId, input.expectedVersion, id);
  try {
    const changes = await countRevisionChanges(ctx, { objectKey, sizeBytes: item.file.bytes }, input.content);
    await putText(ctx, key, body, item.file.type);
    return await auditedChange(ctx.core, actor, event, async (tx) => {
      await lockFileReview(tx);
      await lockSaved(tx, item.issuerId);
      await editor(ctx, tx, input);
      await checkQuota(tx);
      const [row] = (
        await tx.execute(
          sql`select app.commit_shared_edit(${id},${maxBytes},${changes.added},${changes.removed}) as version`,
        )
      ).rows;
      if (row?.version !== input.expectedVersion + 1) throw saveFailed();
      const updated = await sharedDetail(ctx, tx, {
        ...input.ref,
        generation: input.ref.generation + 1,
        version: input.expectedVersion + 1,
      });
      await ctx.core.audit.record(tx, event);
      await announce(ctx, tx, item.issuerId, EventTypes.savedFileUpdated, item.sourceId);
      await queueSharedIndex(ctx.core, tx, { editId: id });
      return updated.file;
    });
  } catch (error) {
    await discard(ctx, organizationId, id, true);
    throw error;
  }
}
