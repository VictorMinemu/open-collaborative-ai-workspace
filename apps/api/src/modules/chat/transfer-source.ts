import {
  BOT_HISTORY_EXCLUDED_STATES,
  canonicalJson,
  isAiChatKind,
  isPrivateBotChat,
  PRIVATE_BOT_CHAT_KINDS,
  type TransferSource,
} from "@ocw/contracts";
import { agentChats, agentTurns, botChatQueue, botTasks, conversations, messages, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { notFound } from "../../lib/errors";
import { createPermissionService } from "../organization";
import { createConversationAccess } from "./access";
import { ownPersonalAgent } from "./agent-chat-routes";
import { transferText } from "./transfer-text";

const missing = () => notFound("Conversation unavailable.");
/** A task contributes its original visible question only. Never select its goal, progress or internal continuation. */
async function taskQuestion(tx: Tx, userId: string, taskId: string) {
  const [task] = await tx
    .select({
      agentId: botTasks.agentId,
      conversationId: botTasks.conversationId,
      messageId: agentTurns.messageId,
      version: sql<string>`${botTasks}.xmin::text`,
    })
    .from(botTasks)
    .innerJoin(
      agentTurns,
      and(
        eq(agentTurns.eventId, botTasks.startedEventId),
        eq(agentTurns.userId, botTasks.requesterUserId),
        eq(agentTurns.agentId, botTasks.agentId),
        eq(agentTurns.conversationId, botTasks.conversationId),
      ),
    )
    .where(
      and(
        eq(botTasks.id, taskId),
        eq(botTasks.requesterUserId, userId),
        eq(botTasks.kind, "task"),
        inArray(botTasks.status, ["running", "waiting", "done"]),
      ),
    )
    .for("share", { of: botTasks });
  if (!task) throw missing();
  return task;
}

/**
 * The source revision binds what the person reviewed (ADR-0074: audience, message revisions, references, permissions,
 * requester, session), not a physical row version. A chat's name, emoji and activity time are rewritten in the
 * background (ADR-0113's titler after the first post, ADR-0156's retries, every reply), so each source row is hashed
 * as its value without those columns; every other column, present or future, still binds the receipt. Selected messages
 * keep their own per-row revisions.
 */
export async function selectTransferSource(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  source: TransferSource,
  assertShareable: (conversationId: string) => Promise<string>,
  selected?: readonly string[],
) {
  const { userId } = authOf(req);
  const task = source.kind === "task" ? await taskQuestion(tx, userId, source.taskId) : null;
  const id = source.kind === "conversation" ? source.conversationId : task?.conversationId;
  if (!id) throw missing();
  const [locked] = await tx
    .select({ id: conversations.id, state: sql<string>`(to_jsonb(${conversations}.*) - 'name')::text` })
    .from(conversations)
    .where(and(eq(conversations.id, id), isNull(conversations.archivedAt)))
    .for("share");
  if (!locked) throw missing();
  const { conv } = await createConversationAccess(core).readable(req, tx, id, {
    kinds: [...PRIVATE_BOT_CHAT_KINDS, "ai_chat"],
  });
  let entitlement: string;
  if (isAiChatKind(conv.kind) && !task) {
    entitlement = await assertShareable(id);
  } else if (isPrivateBotChat(conv.kind)) {
    const [chat] = await tx
      .select({
        agentId: agentChats.agentId,
        origin: agentChats.originKind,
        state: sql<string>`(to_jsonb(${agentChats}.*) - '{title,title_source,title_attempts,title_retry_at,emoji,last_activity_at}'::text[])::text`,
      })
      .from(agentChats)
      .where(
        and(
          eq(agentChats.ownerUserId, userId),
          eq(agentChats.conversationId, id),
          isNull(agentChats.archivedAt),
          inArray(agentChats.originKind, ["human", "dm", "chat_open"]),
        ),
      )
      .for("share");
    if (!chat || (task && task.agentId !== chat.agentId)) throw missing();
    const agent = await ownPersonalAgent(req, tx, createPermissionService(core), chat.agentId);
    if (agent.status !== "ready") throw missing();
    entitlement = canonicalJson(chat);
  } else throw missing();
  const revision = sha256Hex(canonicalJson([source, locked.state, task, entitlement]));
  const visible = await tx
    .select({ id: messages.id, text: messages.body, version: sql<string>`${messages}.xmin::text` })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, id),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, userId),
        isNotNull(messages.sessionId),
        inArray(messages.clientKind, ["web", "desktop", "mobile"]),
        eq(messages.status, "sent"),
        isNull(messages.deletedAt),
        isNull(messages.originKind),
        isNull(messages.turnEventId),
        isNull(messages.answersQuestionId),
        isNull(messages.invokedSkill),
        isNull(messages.systemEvent),
        sql`jsonb_array_length(${messages.mentions})=0 and not exists (select from ${botChatQueue} where ${botChatQueue.messageId}=${messages.id} and ${botChatQueue.state} in ${[...BOT_HISTORY_EXCLUDED_STATES]})`,
        task ? eq(messages.id, task.messageId) : undefined,
        selected ? inArray(messages.id, [...selected]) : undefined,
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(100)
    .for("share");
  const excerpts = visible.flatMap(({ id, text, version }) =>
    transferText(text) ? [{ id, text, revision: sha256Hex(canonicalJson([id, version, text])) }] : [],
  );
  return { conversationId: id, revision, excerpts, taskMessageId: task?.messageId ?? null };
}
