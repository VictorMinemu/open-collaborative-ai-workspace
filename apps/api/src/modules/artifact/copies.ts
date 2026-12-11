import { randomUUID } from "node:crypto";
import { sanitizeFilename } from "@ocw/contracts";
import { attachments, messages, type TenantDb, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { type AttachmentRow, notLinkable } from "./model";
import { type AttachmentPart, attachmentKey, type ObjectStorage } from "./storage";

/**
 * 07.25 (D-05, D-30, D-33, D-44): server-side copies of a stored file into a conversation, what Send to a chat and Ask
 * use. The bytes never pass through the API or the browser: the store copies the object (`ObjectStorage.copy`) under the
 * new attachment's own id-only keys, so the copy is independent of its source (deleting or purging either never touches
 * the other). The caller has already decided that the viewer may read the source and post in the target; this module
 * only refuses a source key outside the caller's organization.
 *
 * Two modes:
 * - **Draft (no `tx`)**: a `pending` row is inserted in its own tenant transaction, the objects are copied outside any
 *   transaction, then a second transaction marks the row `ready`. A copy that fails half-way leaves the `pending` row,
 *   which the existing 24 h pending arm of the attachment sweep removes with every part. A `ready` copy nobody links is
 *   swept after 24 h too (the copy arm of `app.due_attachment_sweeps`, D-33).
 * - **In the caller's transaction (`tx`)**: the objects are copied first, then the row is inserted directly `ready` in
 *   `tx`, so it lives or dies with that transaction (a new agent chat's conversation exists only inside its creating
 *   transaction, `attachments.conversation_id` references it). When that transaction fails the caller removes the
 *   returned `objectKeys` (best effort; nothing references them).
 */

/** What is copied: a stored object of the caller's organization and the facts already known about it. */
export interface CopySource {
  /** The original's key, `org/<organizationId>/…` (ids only). */
  objectKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  /** The source attachment's webp renditions are copied too when it has them and `sourceAttachment` names it. */
  hasRenditions?: boolean;
  width?: number | null;
  height?: number | null;
  /** Byte size of the source's `large.webp` (06.1: the Work Zone prompt budget reads it without a storage call). */
  largeBytes?: number | null;
  /** Set when the source is an attachment (its rendition keys derive from these ids); absent for a Saved file. */
  sourceAttachment?: { conversationId: string; attachmentId: string };
}

export interface CreateCopiedAttachmentInput {
  db: Pick<TenantDb, "withTenant">;
  storage: ObjectStorage;
  organizationId: string;
  conversationId: string;
  /** The person the copy is made for: its uploader (an unsent copy is readable by them alone). */
  uploadedBy: string;
  source: CopySource;
  copiedFromKind: "attachment" | "saved";
  /** The caller's tenant transaction (in-transaction mode); omit for the draft mode. */
  tx?: Tx;
}

const RENDITION_PARTS = ["thumb.webp", "large.webp"] as const satisfies readonly AttachmentPart[];

/**
 * A server-side copy of `source` as a new attachment of `conversationId` (see the module doc for the two modes).
 * Returns the row and the keys of every object written for it. Throws, before any row or object is written, when the
 * source key is outside `organizationId`; a missing source object throws `ObjectNotFoundError`.
 */
export async function createCopiedAttachment(
  input: CreateCopiedAttachmentInput,
): Promise<{ attachment: AttachmentRow; objectKeys: string[] }> {
  const { organizationId, conversationId, source } = input;
  if (!source.objectKey.startsWith(`org/${organizationId}/`)) {
    throw new Error("createCopiedAttachment: the source object is outside the organization");
  }
  if (input.tx && tenantOf(input.tx).organizationId !== organizationId) {
    throw new Error("createCopiedAttachment: the transaction belongs to another organization");
  }
  const id = randomUUID();
  const renditions =
    source.hasRenditions === true && source.sourceAttachment !== undefined
      ? RENDITION_PARTS.map((part) => ({
          from: attachmentKey(
            organizationId,
            source.sourceAttachment!.conversationId,
            source.sourceAttachment!.attachmentId,
            part,
          ),
          to: attachmentKey(organizationId, conversationId, id, part),
        }))
      : [];
  const copies = [
    {
      from: source.objectKey,
      to: attachmentKey(organizationId, conversationId, id, "original"),
      contentType: source.contentType,
    },
    ...renditions.map((r) => ({ ...r, contentType: "image/webp" })),
  ];
  const objectKeys = copies.map((c) => c.to);
  const base = {
    id,
    organizationId,
    conversationId,
    uploaderId: input.uploadedBy,
    filename: sanitizeFilename(source.filename),
    declaredType: source.contentType,
    contentType: source.contentType,
    sizeBytes: source.sizeBytes,
    copiedFromKind: input.copiedFromKind,
  };
  const ready = {
    status: "ready" as const,
    sha256: source.sha256,
    hasRenditions: renditions.length > 0,
    width: renditions.length > 0 ? (source.width ?? null) : null,
    height: renditions.length > 0 ? (source.height ?? null) : null,
    largeBytes: renditions.length > 0 ? (source.largeBytes ?? null) : null,
  };
  const copyObjects = async () => {
    for (const c of copies) await input.storage.copy(c.from, c.to, c.contentType);
  };

  if (input.tx) {
    await copyObjects();
    const [row] = await input.tx
      .insert(attachments)
      .values({ ...base, ...ready, completedAt: new Date().toISOString() })
      .returning();
    if (!row) throw new Error("attachment insert returned no row");
    return { attachment: row, objectKeys };
  }

  const ctx = { organizationId, userId: input.uploadedBy };
  await input.db.withTenant(ctx, (tx) => tx.insert(attachments).values(base));
  await copyObjects();
  const row = await input.db.withTenant(ctx, async (tx) => {
    const [updated] = await tx
      .update(attachments)
      .set({ ...ready, completedAt: new Date().toISOString() })
      .where(and(eq(attachments.id, id), eq(attachments.status, "pending")))
      .returning();
    return updated;
  });
  // Swept or deleted between the two transactions: the copy is gone (the sweep removes what was written).
  if (!row) throw new Error("createCopiedAttachment: the pending copy disappeared before it was ready");
  return { attachment: row, objectKeys };
}

/**
 * Links a server-made copy to a message, in the message's transaction: only a `ready`, unlinked (no message, no Work
 * Zone prompt), unpurged copy of the message's own conversation. Anything else, including a browser upload or another
 * organization's id (invisible under RLS), is the one 409 `attachment_not_linkable`. The UPDATE takes the row lock, so it
 * serializes with the sweep, which re-checks the row under the same lock before purging it.
 */
export async function linkCopiedAttachment(tx: Tx, attachmentId: string, messageId: string): Promise<void> {
  const linked = await tx
    .update(attachments)
    .set({ messageId })
    .where(
      and(
        eq(attachments.id, attachmentId),
        eq(attachments.status, "ready"),
        isNotNull(attachments.copiedFromKind),
        isNull(attachments.messageId),
        isNull(attachments.workPromptId),
        isNull(attachments.purgedAt),
        eq(
          attachments.conversationId,
          sql`(select ${messages.conversationId} from ${messages} where ${messages.id} = ${messageId})`,
        ),
      ),
    )
    .returning({ id: attachments.id });
  if (linked.length !== 1) throw notLinkable();
}
