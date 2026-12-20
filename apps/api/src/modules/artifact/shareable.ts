import { BOT_HISTORY_EXCLUDED_STATES } from "@ocw/contracts";
import { agentChats, attachments, botChatQueue, messages, type Tx } from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { ConversationAccess } from "../chat";
import { readableAttachment } from "./attachments";

/** Only a direct human upload on a live message is a stable reference. The
 * owner's Saved copy cannot broaden the original message's readership. */
export async function shareableAttachment(
  tx: Tx,
  conversations: ConversationAccess,
  owner: string,
  id: string,
  readers: readonly string[],
) {
  const [source] = await tx
    .select({
      file: attachments,
      messageId: messages.id,
      threadId: messages.threadId,
      stamp: sql<string>`${attachments}.xmin::text||'.'||${messages}.xmin::text`,
    })
    .from(attachments)
    .innerJoin(
      messages,
      and(eq(messages.id, attachments.messageId), eq(messages.conversationId, attachments.conversationId)),
    )
    .where(
      and(
        eq(attachments.id, id),
        eq(attachments.status, "ready"),
        isNull(attachments.purgedAt),
        isNull(attachments.deletedAt),
        eq(attachments.uploaderId, owner),
        isNull(attachments.workPromptId),
        isNull(attachments.eventId),
        isNull(attachments.copiedFromKind),
        isNotNull(attachments.sha256),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, owner),
        isNotNull(messages.sessionId),
        inArray(messages.clientKind, ["web", "desktop", "mobile"]),
        isNull(messages.deletedAt),
        eq(messages.status, "sent"),
        isNull(messages.originKind),
        isNull(messages.systemEvent),
        isNull(messages.invokedSkill),
        isNull(messages.answersQuestionId),
        sql`not app.transfer_untrusted(${messages.conversationId},coalesce(${messages.threadId},${messages.id}))`,
        sql`not exists(select from ${botChatQueue} where ${botChatQueue.messageId}=${messages.id} and ${botChatQueue.state} in ${[...BOT_HISTORY_EXCLUDED_STATES]})`,
        sql`not exists(select from ${agentChats} where ${agentChats.conversationId}=${messages.conversationId} and ${agentChats.originKind}='import')`,
      ),
    )
    .for("share");
  if (!source?.file.sha256) return null;
  if (source.threadId) {
    const [root] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, source.threadId),
          eq(messages.conversationId, source.file.conversationId),
          isNull(messages.deletedAt),
        ),
      )
      .for("share");
    if (!root) return null;
  }
  for (const userId of new Set([owner, ...readers])) {
    const row = await readableAttachment(tx, { conversations, userId }, id);
    if (row?.sha256 !== source.file.sha256 || row.messageId !== source.messageId) return null;
  }
  return { ...source, digest: source.file.sha256 };
}
