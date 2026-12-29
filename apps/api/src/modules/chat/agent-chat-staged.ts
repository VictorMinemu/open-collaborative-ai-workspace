import { attachments, conversations, type TenantDb, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import {
  attachmentKey,
  createCopiedAttachment,
  notLinkable,
  ObjectNotFoundError,
  type ObjectStorage,
} from "../artifact";
import { dmKey } from "./dm";

/**
 * Files on a new agent chat (quick 261228-grd). The chat is created by its first message (`POST /agents/:id/chats`, no
 * empty chats), so its composer has no conversation to upload into. It uploads into the agent's DM instead: the owner
 * and the same personal agent, the exact audience of every chat with it. The create route then hands the ids here,
 * inside its creating transaction, after the new conversation exists:
 *
 * - each id must be the owner's own upload in that agent's DM, `ready`, never sent (no message, no Work Zone prompt),
 *   not purged. Anything else (another conversation, a sent file, someone else's upload, an unknown id: RLS hides
 *   another organization's row) answers 409 `attachment_not_linkable`, like any id the message route cannot link, and
 *   the whole create rolls back;
 * - each is copied into the new chat (`createCopiedAttachment` in the caller's transaction: objects first, then the row
 *   `ready`, renditions included), in the order given;
 * - the staged upload is marked `deleted` in the same transaction (the sweep removes its objects after 30 days), so one
 *   staged file joins one chat.
 *
 * Returns the copies' ids (for the message) and every object key written (the caller removes them when the transaction
 * fails). Nothing here logs a name.
 */
export async function copyStagedUploads(
  tx: Tx,
  deps: { db: Pick<TenantDb, "withTenant">; storage: ObjectStorage | null },
  input: { agentId: string; ownerUserId: string; conversationId: string; attachmentIds: readonly string[] },
  objectKeys: string[],
): Promise<string[]> {
  const ids = [...new Set(input.attachmentIds)];
  if (ids.length === 0) return [];
  if (!deps.storage) throw new HttpError(503, "attachments_disabled", "File attachments are not configured");
  const { organizationId } = tenantOf(tx);
  const [dm] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(eq(conversations.kind, "dm"), eq(conversations.dmKey, dmKey(input.agentId, input.ownerUserId))),
    )
    .limit(1);
  if (!dm) throw notLinkable();
  const rows = await tx
    .select()
    .from(attachments)
    .where(
      and(
        inArray(attachments.id, ids),
        eq(attachments.conversationId, dm.id),
        eq(attachments.uploaderId, input.ownerUserId),
        eq(attachments.status, "ready"),
        isNull(attachments.messageId),
        isNull(attachments.workPromptId),
        isNull(attachments.purgedAt),
      ),
    )
    .for("update");
  const byId = new Map(rows.map((r) => [r.id, r]));
  if (ids.some((id) => !byId.has(id))) throw notLinkable();

  const copies: string[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row?.sha256) throw notLinkable();
    try {
      const copy = await createCopiedAttachment({
        db: deps.db,
        storage: deps.storage,
        organizationId,
        conversationId: input.conversationId,
        uploadedBy: input.ownerUserId,
        source: {
          objectKey: attachmentKey(organizationId, dm.id, row.id, "original"),
          filename: row.filename,
          contentType: row.contentType ?? "application/octet-stream",
          sizeBytes: row.sizeBytes,
          sha256: row.sha256,
          hasRenditions: row.hasRenditions,
          width: row.width,
          height: row.height,
          largeBytes: row.largeBytes,
          sourceAttachment: { conversationId: dm.id, attachmentId: row.id },
        },
        copiedFromKind: "attachment",
        tx,
      });
      objectKeys.push(...copy.objectKeys);
      copies.push(copy.attachment.id);
    } catch (err) {
      // The staged object is gone from storage (swept or removed): the file cannot be added.
      if (err instanceof ObjectNotFoundError) throw notLinkable();
      throw err;
    }
  }
  await tx
    .update(attachments)
    .set({ status: "deleted", deletedAt: sql`now()` })
    .where(and(inArray(attachments.id, ids), isNull(attachments.messageId)));
  return copies;
}
