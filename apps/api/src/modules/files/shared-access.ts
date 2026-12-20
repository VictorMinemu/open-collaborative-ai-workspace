import {
  FILE_LIMITS,
  FileShareRole,
  Id,
  isTextFile,
  ReviewDigest,
  ReviewRevision,
  SharedFile,
  SharedFileRef,
  viewerKindOf,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { FileViewer, SharedItem } from "../../lib/file-refs";
import { attachmentKey, shareableAttachment } from "../artifact";
import { shareableMemory } from "../memory";
import { sharePrincipals, sharingTeam } from "../organization";
import type { FileRefResolverDeps } from "./refs";
import { savedKey } from "./saved";

const Projection = z.strictObject({
  item_id: Id,
  grant_id: Id,
  issuer_id: Id,
  role: FileShareRole,
  root: z.enum(["saved", "attachment", "memory"]),
  source_id: Id,
  generation: ReviewRevision,
  version: ReviewRevision,
  source_digest: ReviewDigest,
  name: z.string().nullable(),
  media_type: z.string().nullable(),
  bytes: z.coerce.number().int().nonnegative().nullable(),
  updated_at: z.coerce.date().nullable(),
  relative_folder: z.string(),
  write_id: Id.nullable(),
  team_id: Id.nullable(),
  channel_id: Id.nullable(),
});
type Projection = z.infer<typeof Projection>;

/** A projection yields coordinates, never a decision. Check one complete grant against the root, issuer and viewer. */
async function decide(
  deps: FileRefResolverDeps,
  tx: Tx,
  viewer: FileViewer,
  row: Projection,
): Promise<SharedItem | null> {
  const { organizationId, userId } = viewer;
  const {
    issuer_id: issuerId,
    grant_id: grantId,
    source_digest: digest,
    source_id: sourceId,
    root,
    role,
    version,
    generation,
  } = row;
  if (tenantOf(tx).organizationId !== organizationId || tenantOf(tx).userId !== userId || issuerId === userId)
    return null;
  const group = row.team_id ? await sharingTeam(tx, row.team_id) : null;
  if (row.team_id && !group?.members.some((m) => m.id === userId)) return null;
  const rights = await sharePrincipals(deps.core, tx, issuerId, [userId], group?.team);
  if (!rights.allowed || !rights.readers.has(userId)) return null;
  if (row.channel_id)
    for (const person of [issuerId, userId]) {
      if (!(await deps.access.isReadable(tx, person, row.channel_id, { kinds: ["channel"] }))) return null;
    }
  let name: string, type: string, size: number, updatedAt: string, bytes: SharedItem["bytes"];
  if (root === "saved") {
    if (!deps.storage || !row.name || !row.media_type || row.bytes === null || !row.updated_at) return null;
    const [origin] = (await tx.execute(sql`select parent_id from app.shared_upload_parent(${row.item_id})`))
      .rows;
    if (!origin) return null;
    if (origin.parent_id !== null) {
      const upload = await shareableAttachment(tx, deps.access, issuerId, Id.parse(origin.parent_id), [
        userId,
      ]);
      if (role !== "viewer" || !upload || upload.digest !== digest || upload.file.sizeBytes !== row.bytes)
        return null;
    }
    const key = savedKey(organizationId, issuerId, sourceId, version);
    name = row.name;
    type = row.media_type;
    size = row.bytes;
    updatedAt = row.updated_at.toISOString();
    bytes = { kind: "object", key: row.write_id ? `${key}-${row.write_id}` : key };
  } else if (root === "memory") {
    const note = await shareableMemory(tx, deps.memory, issuerId, sourceId, [userId]);
    if (role !== "viewer" || !note || note.version !== version || note.digest !== digest) return null;
    name = note.name;
    type = "text/markdown";
    size = note.bytes;
    updatedAt = new Date(note.updatedAt).toISOString();
    bytes = { kind: "text", content: note.content };
  } else {
    const upload = await shareableAttachment(tx, deps.access, issuerId, sourceId, [userId]);
    if (!deps.storage || role !== "viewer" || !upload || upload.digest !== digest || version !== 1)
      return null;
    const f = upload.file;
    name = f.filename;
    type = f.contentType ?? f.declaredType;
    size = f.sizeBytes;
    updatedAt = new Date(f.createdAt).toISOString();
    bytes = { kind: "object", key: attachmentKey(organizationId, f.conversationId, f.id, "original") };
  }
  const ref: SharedFileRef = { root: "shared", itemId: row.item_id, generation, version };
  const file = SharedFile.safeParse({
    ref,
    name,
    type,
    bytes: size,
    updatedAt,
    role,
    viewer: viewerKindOf(name),
    canEdit:
      role === "editor" && root === "saved" && size <= FILE_LIMITS.textEditMaxBytes && isTextFile(name),
    canDownload: true,
    relativeFolder: row.relative_folder,
  });
  if (!file.success) return null;
  return { file: file.data, issuerId, grantId, digest, sourceId, root, bytes };
}

export async function resolveSharedItem(
  deps: FileRefResolverDeps,
  tx: Tx,
  viewer: FileViewer,
  ref: SharedFileRef,
) {
  if (
    !SharedFileRef.safeParse(ref).success ||
    tenantOf(tx).userId !== viewer.userId ||
    tenantOf(tx).organizationId !== viewer.organizationId
  )
    return null;
  const [candidate] = (await tx.execute(sql`select * from app.shared_file_candidates(${ref.itemId},null,1)`))
    .rows;
  const parsed = Projection.safeParse(candidate);
  if (!parsed.success || parsed.data.generation !== ref.generation || parsed.data.version !== ref.version)
    return null;
  return decide(deps, tx, viewer, parsed.data);
}

/** The cursor only advances over entirely decided items. No unapproved count or name reaches any caller. */
export async function* authorizedShared(
  deps: FileRefResolverDeps,
  tx: Tx,
  viewer: FileViewer,
  after: string | null = null,
) {
  if (tenantOf(tx).userId !== viewer.userId || tenantOf(tx).organizationId !== viewer.organizationId) return;
  let cursor = after;
  for (;;) {
    const { rows } = await tx.execute(sql`select * from app.shared_file_candidates(null,${cursor},50)`);
    for (const candidate of rows) {
      cursor = Id.parse(candidate.item_id);
      const parsed = Projection.safeParse(candidate);
      if (!parsed.success) continue;
      const item = await decide(deps, tx, viewer, parsed.data);
      if (item) yield item;
    }
    if (rows.length < 50) return;
  }
}
