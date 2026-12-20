import { FILE_LIMITS, type FileRef, FileShareSourceItem, isTextFile } from "@ocw/contracts";
import { savedFiles, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { shareableAttachment } from "../artifact";
import { shareableMemory } from "../memory";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";
import { authoredSavedVersion, savedUploadParent } from "./saved-provenance";

export type ShareSource = {
  item: FileShareSourceItem;
  canEdit: boolean;
  ref: Exclude<FileRef, { root: "sandbox" }>;
  digest: string;
  stamp: string;
  ancestry: string[];
  memoryScopeId?: string;
  conversationId?: string;
  folder?: string;
  uploadId?: string;
};

function item(id: string, name: string, version: number, bytes: number) {
  const value = FileShareSourceItem.safeParse({ id, name, version, bytes });
  if (!value.success) throw fileNotFound();
  return value.data;
}

/** The source is always evaluated as its actual issuer. The reader set is
 * independently authorized by its root. No support for mutable sandbox paths. */
export async function decideShareSource(
  ctx: FilesRouteCtx,
  tx: Tx,
  ref: FileRef,
  readers: readonly string[] = [],
): Promise<ShareSource> {
  const owner = tenantOf(tx).userId;
  if (!owner || ref.root === "sandbox") throw fileNotFound();
  if (ref.root === "memory") {
    const note = await shareableMemory(tx, ctx.memory, owner, ref.fileId, readers);
    if (!note) throw fileNotFound();
    return {
      ref,
      item: item(ref.fileId, note.name, note.version, note.bytes),
      canEdit: false,
      memoryScopeId: note.scopeId,
      digest: note.digest,
      stamp: note.stamp,
      ancestry: [],
    };
  }
  if (ref.root === "attachment") {
    const upload = await shareableAttachment(tx, ctx.access, owner, ref.attachmentId, readers);
    if (!upload) throw fileNotFound();
    const file = upload.file;
    return {
      ref,
      item: item(file.id, file.filename, 1, file.sizeBytes),
      canEdit: false,
      conversationId: file.conversationId,
      digest: upload.digest,
      stamp: upload.stamp,
      ancestry: [],
    };
  }
  const [saved] = await tx
    .select({ file: savedFiles, stamp: sql<string>`xmin::text` })
    .from(savedFiles)
    .where(and(eq(savedFiles.id, ref.savedFileId), eq(savedFiles.ownerUserId, owner)))
    .for("share");
  if (!saved) throw fileNotFound();
  const { file, stamp } = saved;
  const proof = await authoredSavedVersion(tx, file);
  const uploadId = proof ? null : await savedUploadParent(tx, file);
  const upload = uploadId ? await shareableAttachment(tx, ctx.access, owner, uploadId, readers) : null;
  if (!proof && (!upload || upload.digest !== file.sha256 || upload.file.sizeBytes !== file.sizeBytes))
    throw fileNotFound();
  return {
    ref,
    item: item(file.id, file.name, file.version, file.sizeBytes),
    canEdit: !!proof && isTextFile(file.name) && file.sizeBytes <= FILE_LIMITS.textEditMaxBytes,
    digest: file.sha256,
    stamp: upload ? `${stamp}.${upload.stamp}` : stamp,
    ancestry: [],
    folder: file.folder,
    ...(uploadId ? { uploadId } : {}),
  };
}
