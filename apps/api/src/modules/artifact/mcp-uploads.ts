import { attachments, messages, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { uuidArray } from "../organization";

/** Unsent, transformed, Work Zone, orphaned and expired uploads never enter the page.
 * The source conversation set has already been intersected across authorized readers. */
export async function selectedUploads(
  tx: Tx,
  input: {
    conversations: readonly string[];
    allowedIds: readonly string[] | null;
    limit: number;
    offset: number;
    lock?: boolean;
  },
) {
  const query = tx
    .select({
      id: attachments.id,
      hash: attachments.sha256,
      conversationId: attachments.conversationId,
      messageId: messages.id,
      threadId: messages.threadId,
    })
    .from(attachments)
    .innerJoin(
      messages,
      and(
        eq(attachments.messageId, messages.id),
        eq(attachments.conversationId, messages.conversationId),
        eq(attachments.organizationId, messages.organizationId),
      ),
    )
    .where(
      and(
        sql`${attachments.conversationId}=any(${uuidArray(input.conversations)})`,
        input.allowedIds ? sql`${attachments.id}=any(${uuidArray(input.allowedIds)})` : undefined,
        eq(attachments.status, "ready"),
        isNotNull(attachments.sha256),
        isNull(attachments.deletedAt),
        isNull(attachments.purgedAt),
        isNull(attachments.workPromptId),
        isNull(messages.deletedAt),
        inArray(messages.status, ["sent", "completed"]),
        sql`not exists (select 1 from app.message_file_refs r where r.message_id=${messages.id})
       and not exists (select 1 from app.message_cards c where c.message_id=${messages.id})
       and (${messages.threadId} is null or exists (select 1 from app.messages p
        where p.id=${messages.threadId} and p.conversation_id=${messages.conversationId} and p.organization_id=${messages.organizationId}
        and p.deleted_at is null and p.thread_id is null and p.status in ('sent','completed')))`,
      ),
    )
    .orderBy(desc(attachments.createdAt), attachments.id)
    .limit(input.limit)
    .offset(input.offset);
  const rows = await (input.lock ? query.for("share") : query);
  if (input.lock)
    for (const row of rows)
      if (row.threadId) {
        const [root] = await tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.id, row.threadId),
              eq(messages.conversationId, row.conversationId),
              isNull(messages.threadId),
              isNull(messages.deletedAt),
              inArray(messages.status, ["sent", "completed"]),
            ),
          )
          .for("share");
        if (!root) return [];
      }
  return rows;
}
