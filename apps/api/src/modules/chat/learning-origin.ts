import { hasDmKey, isDirectKind, type LearningInput, type Message } from "@ocw/contracts";
import { agentChats, conversations, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { MessageRow, PostInput } from "./service";

export const excludedChatOrigin = {
  learningInput: "excluded",
  learningFeedback: null,
  learningInvocationId: null,
} as const;
const isOriginalText = (text: string) => Boolean(text.trim()) && !/^\s*[>/]/mu.test(text);

export async function cleanLearningChat(
  tx: Tx,
  conv: { id: string; kind: string },
  userId: string,
): Promise<boolean> {
  if (conv.kind === "channel") return true;
  if (!isDirectKind(conv.kind)) return false;
  const [chat] = await tx.select().from(agentChats).where(eq(agentChats.conversationId, conv.id)).limit(1);
  if (!chat) return hasDmKey(conv.kind);
  return (
    chat.ownerUserId === userId &&
    !chat.tainted &&
    !chat.archivedAt &&
    (chat.originKind === "human" || chat.originKind === "dm")
  );
}

/** Only the server's persisted invocation and the use it recorded on delivery can identify the version.
 * The display name or another use somewhere in the same conversation is insufficient. */
export async function verifiedInvocation(
  tx: Tx,
  a: { userId: string; conversationId: string; messageId: string },
) {
  const eligible = await invocationReceipts(tx, a.userId, [a.messageId]);
  const receipt = eligible.get(a.messageId);
  if (receipt?.conversationId !== a.conversationId) return null;
  const { skillId, versionId, agentId } = receipt;
  return { skillId, versionId, agentId };
}

export async function feedbackMessages(tx: Tx, list: Message[], viewerId: string) {
  const ids = list
    .filter((m) => m.authorId === viewerId && m.invokedSkill?.state === "used" && !m.threadId)
    .slice(-10)
    .map((m) => m.id);
  return invocationReceipts(tx, viewerId, ids);
}

async function invocationReceipts(tx: Tx, userId: string, ids: string[]) {
  const receipts = new Map<
    string,
    { skillId: string; versionId: string; agentId: string; conversationId: string }
  >();
  if (
    ids.length === 0 ||
    (tenantOf(tx).userId !== userId &&
      !(await tx.execute(sql`select 1 where current_setting('app.user_id',true)=${userId}`)).rows.length)
  )
    return receipts;
  const result = await tx.execute<{
    message_id: string;
    conversation_id: string;
    skill_id: string;
    version_id: string;
    agent_id: string;
  }>(sql`
  select distinct m.id as message_id,m.conversation_id,u.skill_id,u.version_id,u.agent_id from app.messages m
    join app.conversations c on c.id=m.conversation_id
    join app.skill_uses u on u.organization_id=m.organization_id and u.message_id=m.id
      and u.conversation_id=m.conversation_id and u.user_id=m.author_id and u.surface='bot'
    join app.skill_versions v on v.organization_id=u.organization_id and v.id=u.version_id and v.skill_id=u.skill_id
    join app.skills k on k.id=u.skill_id
   where m.id=any(${`{${ids.join(",")}}`}::uuid[]) and m.author_kind='user' and m.author_id=${userId}
     and m.deleted_at is null and m.edited_at is null and m.quoted_message_id is null and m.status='sent'
     and not exists (select from app.message_file_refs f where f.message_id=m.id and f.root='shared')
     and m.created_at>now()-interval '30 days' and m.thread_id is null and not v.outside_content
     and (c.kind<>'channel' or k.scope<>'personal')
     and exists(select 1 from app.skills_for_audience(array[u.skill_id],
       array(select p.member_id from app.conversation_members p where p.conversation_id=c.id and p.member_kind='user'),
       c.kind='channel' and c.visibility<>'private'))
     and m.origin_kind is null and m.answers_question_id is null and m.turn_event_id is null
     and not exists (select from app.message_context_refs r where r.message_id=m.id and r.organization_id=m.organization_id)
     and m.invoked_skill->>'state'='used' and m.invoked_skill->>'skillId'=u.skill_id::text
     and m.invoked_skill->>'version'=v.manifest_sha256 and u.agent_id is not null`);
  const eligible = new Map<string, boolean>();
  for (const row of result.rows) {
    if (!eligible.has(row.conversation_id)) {
      const [conv] = await tx
        .select({ id: conversations.id, kind: conversations.kind })
        .from(conversations)
        .where(eq(conversations.id, row.conversation_id));
      eligible.set(row.conversation_id, !!conv && (await cleanLearningChat(tx, conv, userId)));
    }
    if (
      !eligible.get(row.conversation_id) ||
      result.rows.some((r) => r !== row && r.message_id === row.message_id)
    )
      continue;
    receipts.set(row.message_id, {
      skillId: row.skill_id,
      versionId: row.version_id,
      agentId: row.agent_id,
      conversationId: row.conversation_id,
    });
  }
  return receipts;
}

export async function recordChatOrigin(tx: Tx, input: PostInput) {
  const { author, conv, learningInput: hint } = input;
  const auth = tenantOf(tx);
  if (
    hint?.kind !== "typed" ||
    author.kind !== "user" ||
    auth.userId !== author.id ||
    !input.sessionId ||
    auth.sessionId !== input.sessionId ||
    !["web", "desktop"].includes(input.clientKind) ||
    input.origin ||
    input.quotedMessageId ||
    input.answersQuestionId ||
    input.card ||
    input.fileRef ||
    input.hasSharedRef ||
    input.attachmentIds?.length ||
    input.threadRootId ||
    !isOriginalText(input.body) ||
    !(await cleanLearningChat(tx, conv, author.id))
  )
    return excludedChatOrigin;
  const proof = hint.feedback;
  if (
    proof &&
    !(await verifiedInvocation(tx, {
      userId: author.id,
      conversationId: conv.id,
      messageId: proof.invocationMessageId,
    }))
  )
    return excludedChatOrigin;
  return {
    learningInput: "typed" as const,
    learningFeedback: proof?.kind ?? null,
    learningInvocationId: proof?.invocationMessageId ?? null,
  };
}

/** An edit can invalidate an attribution. It cannot create or redirect it. */
export function editedChatOrigin(tx: Tx, m: MessageRow, body: string, hint?: LearningInput) {
  const auth = tenantOf(tx);
  if (
    m.learningInput !== "typed" ||
    m.quotedMessageId ||
    m.authorKind !== "user" ||
    m.authorId !== auth.userId ||
    !auth.sessionId ||
    !["web", "desktop"].includes(auth.clientKind ?? "") ||
    hint?.kind !== "typed" ||
    !isOriginalText(body) ||
    (hint.feedback &&
      (hint.feedback.invocationMessageId !== m.learningInvocationId ||
        hint.feedback.kind !== m.learningFeedback))
  )
    return excludedChatOrigin;
  return {};
}
