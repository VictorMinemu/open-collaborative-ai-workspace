import {
  BOT_QUEUE_LIVE_STATES,
  EditMessageRequest,
  EventTypes,
  IdParams,
  isPrivateBotChat,
  type LearningInput,
  Message,
  MessageCopy,
  type MessageDeletedEvent,
  type MessageMention,
  Ok,
  type PinUpdatedEvent,
  QuotePreview,
  type ThreadUpdatedEvent,
} from "@ocw/contracts";
import {
  attachments,
  boardCards,
  botChatQueue,
  messagePins,
  messageReactions,
  messages,
  messageVersions,
  type Tx,
} from "@ocw/db";
import { and, count, eq, inArray, ne, sql } from "drizzle-orm";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, forbidden, gone, notFound } from "../../lib/errors";
import { channelResource, type PermissionService } from "../organization";
import type { ConversationAccess } from "./access";
import { type Directory, loadDirectory } from "./directory";
import { editedChatOrigin, excludedChatOrigin } from "./learning-origin";
import { type ResolveMentionOptions, resolveMentions, unitMentionGate } from "./mentions";
import { previewOf } from "./quotes";
import { MESSAGE_ACTION_KINDS } from "./readable-kinds";
import { assertSafeChatText } from "./secret-guard";
import {
  type ChatDeps,
  convTopic,
  iso,
  lockNextSeq,
  type MessageRow,
  replyParticipantsFor,
  toMessage,
  withAttachments,
} from "./service";
import { transferMessage } from "./transfer-rendering";
import { transferText } from "./transfer-text";
import { visibleMarkdown } from "./visible-markdown";
import { isWorkCardNotice } from "./work-cards";

/**
 * Message actions (CHAT-06, D-01): edit and soft delete with an append-only version history. Every change locks
 * the message row, stores the prior body in `app.message_versions` (UPDATE/DELETE revoked from the app role),
 * appends the realtime event and audits ids plus the version, never a body (T-04-01-03), all in the request
 * transaction. Access is decided by `createConversationAccess` (P-03): hidden and missing are the same 404.
 */

export interface MessageActionsContext {
  core: Core;
  deps: ChatDeps;
  access: ConversationAccess;
  perms: PermissionService;
}

const NOT_FOUND = "Message not found";

/** The message row without a lock (its conversation never changes); 404 when it does not exist in the tenant. */
async function peekMessage(tx: Tx, id: string): Promise<{ id: string; conversationId: string }> {
  const [row] = await tx
    .select({ id: messages.id, conversationId: messages.conversationId })
    .from(messages)
    .where(eq(messages.id, id))
    .limit(1);
  if (!row) throw notFound("Message not found");
  return row;
}

/** True when the message is the root of a board card (07.1). */
import { notifyMiniAppBoards } from "./board/mini-app-events";

async function isCardRoot(tx: Tx, messageId: string): Promise<boolean> {
  const [card] = await tx
    .select({ messageId: boardCards.messageId })
    .from(boardCards)
    .where(eq(boardCards.messageId, messageId))
    .limit(1);
  return card !== undefined;
}

/** The message row, locked for the rest of the transaction; 404 when it does not exist in the tenant. */
async function lockMessage(tx: Tx, id: string): Promise<MessageRow> {
  const [row] = await tx.select().from(messages).where(eq(messages.id, id)).limit(1).for("update");
  if (!row) throw notFound("Message not found");
  return row;
}

async function nextVersion(tx: Tx, messageId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(messageVersions)
    .where(eq(messageVersions.messageId, messageId));
  return Number(row?.n ?? 0) + 1;
}

/**
 * The DTO of a message as the API returns it: thread roots carry their reply participants, and every message its
 * attachments (an edit keeps the files, CHAT-12).
 */
export async function dtoOf(tx: Tx, row: MessageRow, dir: Directory): Promise<Message> {
  const participants =
    row.threadId || row.replyCount === 0
      ? row.threadId
        ? undefined
        : []
      : ((await replyParticipantsFor(tx, [row.id], dir)).get(row.id) ?? []);
  const [dto] = await withAttachments(tx, [toMessage(row, dir, participants)]);
  if (!dto) throw new Error("message DTO missing");
  return !row.deletedAt && row.authorKind === "user" && (await transferMessage(tx, row))
    ? { ...dto, plainText: true }
    : dto;
}

/**
 * Replaces the body of a locked message: version N+1 keeps the old body and mentions, mentions are re-resolved
 * from the new body, `message.updated` goes to `conv:<id>` without viewer fields (P-04) and `message.edited` is
 * audited. Never notifies a bot (Pitfall 8). `previousMentions` lets notifications target only new mentions.
 */
export async function editMessage(
  tx: Tx,
  deps: ChatDeps,
  dir: Directory,
  input: {
    message: MessageRow;
    learningInput?: LearningInput | undefined;
    body: string;
    editor: { kind: "user"; id: string };
    /** Phase 07.17 (PD-13): the editor's `unitMentionGate` (absent = no unit resolves, as in a DM). */
    mentionOptions?: ResolveMentionOptions;
  },
): Promise<{ row: MessageRow; version: number; previousMentions: MessageMention[] }> {
  assertSafeChatText(input.body);
  const { message } = input;
  const plain = await transferMessage(tx, message);
  if (plain && !transferText(input.body))
    throw badRequest("Use plain text without links or private information.");
  const version = await nextVersion(tx, message.id);
  await tx.insert(messageVersions).values({
    organizationId: message.organizationId,
    messageId: message.id,
    version,
    kind: "edit",
    body: message.body,
    mentions: message.mentions,
    editedByKind: input.editor.kind,
    editedBy: input.editor.id,
  });
  const [row] = await tx
    .update(messages)
    .set({
      ...editedChatOrigin(tx, message, input.body, input.learningInput),
      body: input.body,
      mentions: plain ? [] : resolveMentions(input.body, dir, input.mentionOptions),
      editedAt: sql`now()`,
    })
    .where(eq(messages.id, message.id))
    .returning();
  if (!row) throw new Error("message update returned no row");
  await deps.realtime.appendEvent(tx, convTopic(row.conversationId), EventTypes.messageUpdated, {
    message: await dtoOf(tx, row, dir),
  });
  await deps.audit.record(tx, {
    action: "message.edited",
    resourceType: "message",
    resourceId: row.id,
    metadata: { messageId: row.id, conversationId: row.conversationId, version },
  });
  return { row, version, previousMentions: message.mentions };
}

/**
 * Tombstones a locked message (P-05): version N+1 keeps the old body and mentions, the row keeps its place with
 * an empty body, its reactions and pins go (a removed pin emits `pin.updated`), its attachments are marked
 * deleted, a reply leaves its thread's count, and `message.deleted` plus the `message.deleted` audit (with
 * `moderated`) are written.
 */
export async function deleteMessage(
  tx: Tx,
  deps: ChatDeps,
  input: { message: MessageRow; by: { kind: "user"; id: string }; moderated: boolean },
): Promise<{ version: number }> {
  const { message, by } = input;
  const topic = convTopic(message.conversationId);
  const version = await nextVersion(tx, message.id);
  await tx.insert(messageVersions).values({
    organizationId: message.organizationId,
    messageId: message.id,
    version,
    kind: "delete",
    body: message.body,
    mentions: message.mentions,
    editedByKind: by.kind,
    editedBy: by.id,
  });
  const [row] = await tx
    .update(messages)
    // Work notices have no learning provenance. The database retires their
    // binding on tombstone and keeps every other attribute immutable.
    .set({
      ...(isWorkCardNotice(message) ? {} : excludedChatOrigin),
      body: "",
      mentions: [],
      deletedAt: sql`now()`,
      deletedBy: by.id,
    })
    .where(eq(messages.id, message.id))
    .returning();
  if (!row?.deletedAt) throw new Error("message delete returned no row");

  await tx.delete(messageReactions).where(eq(messageReactions.messageId, message.id));
  const unpinned = await tx
    .delete(messagePins)
    .where(eq(messagePins.messageId, message.id))
    .returning({ conversationId: messagePins.conversationId });
  for (const pin of unpinned) {
    const ev: PinUpdatedEvent = {
      conversationId: pin.conversationId,
      messageId: message.id,
      pinned: false,
      by: { kind: by.kind, id: by.id },
    };
    await deps.realtime.appendEvent(tx, topic, EventTypes.pinUpdated, ev);
  }
  await tx
    .update(attachments)
    .set({ status: "deleted", deletedAt: sql`now()` })
    .where(and(eq(attachments.messageId, message.id), ne(attachments.status, "deleted")));

  const deleted: MessageDeletedEvent = {
    messageId: row.id,
    conversationId: row.conversationId,
    threadId: row.threadId,
    deletedAt: iso(row.deletedAt),
    replyCount: row.replyCount,
  };
  await deps.realtime.appendEvent(tx, topic, EventTypes.messageDeleted, deleted);

  // A deleted reply no longer counts in its thread (the root shows what is left to read).
  if (row.threadId) {
    const [root] = await tx
      .update(messages)
      .set({ replyCount: sql`greatest(${messages.replyCount} - 1, 0)` })
      .where(eq(messages.id, row.threadId))
      .returning();
    if (root) {
      const dir = await loadDirectory(tx);
      const ev: ThreadUpdatedEvent = {
        rootId: root.id,
        replyCount: root.replyCount,
        lastReplyAt: root.lastReplyAt === null ? null : iso(root.lastReplyAt),
        replyParticipants: (await replyParticipantsFor(tx, [root.id], dir)).get(root.id) ?? [],
      };
      await deps.realtime.appendEvent(tx, topic, EventTypes.threadUpdated, ev);
    }
  }

  await deps.audit.record(tx, {
    action: "message.deleted",
    resourceType: "message",
    resourceId: row.id,
    metadata: { messageId: row.id, conversationId: row.conversationId, version, moderated: input.moderated },
  });
  if (!row.threadId && (await isCardRoot(tx, row.id)))
    await notifyMiniAppBoards(tx, deps.realtime, { kind: "rows", channelId: row.conversationId });
  return { version };
}

async function refuseQueuedChange(tx: Tx, messageId: string) {
  const [waiting] = await tx
    .select({ id: botChatQueue.id })
    .from(botChatQueue)
    .where(
      and(eq(botChatQueue.messageId, messageId), inArray(botChatQueue.state, [...BOT_QUEUE_LIVE_STATES])),
    )
    .limit(1);
  if (waiting) throw conflict("Remove the message from the queue before changing it.", "message_queued");
}

export function registerMessageActionRoutes(app: App, ctx: MessageActionsContext): void {
  const { core, deps, access, perms } = ctx;
  const tags = ["chat"];

  app.get(
    "/messages/:id/quote-preview",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: IdParams, response: { 200: QuotePreview } },
    },
    async (req, reply) => {
      reply.header("cache-control", "private, no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const target = await peekMessage(tx, req.params.id);
        await access.readable(req, tx, target.conversationId, {
          kinds: MESSAGE_ACTION_KINDS,
          notFoundMessage: NOT_FOUND,
        });
        const [source] = await tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.id, target.id),
              sql`${messages.deletedAt} is null`,
              inArray(messages.status, ["sent", "completed"]),
            ),
          );
        if (!source) return { state: "unavailable" as const };
        return previewOf(source, await loadDirectory(tx));
      });
    },
  );

  app.get(
    "/messages/:id/copy-message",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: IdParams, response: { 200: MessageCopy } },
    },
    async (req, reply) => {
      reply.header("cache-control", "private, no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const target = await peekMessage(tx, req.params.id);
        await access.readable(req, tx, target.conversationId, {
          kinds: MESSAGE_ACTION_KINDS,
          notFoundMessage: NOT_FOUND,
        });
        // Read the version and its body in the same snapshot, after checking access.
        const [row] = await tx
          .select({
            body: messages.body,
            revision: sql<number>`(select count(*)::integer+1 from app.message_versions v where v.message_id=${target.id}::uuid)`,
          })
          .from(messages)
          .where(
            and(
              eq(messages.id, target.id),
              sql`${messages.deletedAt} is null`,
              inArray(messages.status, ["sent", "completed"]),
            ),
          );
        if (!row?.body) throw notFound(NOT_FOUND);
        return { markdown: visibleMarkdown(row.body), revision: row.revision };
      });
    },
  );

  app.patch(
    "/messages/:id",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: IdParams, body: EditMessageRequest, response: { 200: Message } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        const message = await lockMessage(tx, req.params.id);
        const { conv } = await access.readable(req, tx, message.conversationId, {
          kinds: MESSAGE_ACTION_KINDS,
          notFoundMessage: NOT_FOUND,
        });
        if (conv.archivedAt) throw gone("This conversation is archived", "channel_archived");
        // Only the author edits, in every conversation kind; an admin never edits someone else's words (D-01).
        if (message.authorKind !== "user" || message.authorId !== auth.userId) {
          throw forbidden("Only the author can edit this message", "not_author");
        }
        // A board card's root is edited from the board only, so the card and its message never drift (Pitfall 5).
        if (await isCardRoot(tx, message.id))
          throw badRequest("Edit this card from the board", "board_card_use_board");
        if (message.deletedAt) throw conflict("This message was deleted", "message_deleted");
        if (isPrivateBotChat(conv.kind)) await refuseQueuedChange(tx, message.id);
        const dir = await loadDirectory(tx);
        assertSafeChatText(req.body.body);
        if (req.body.body === message.body) return dtoOf(tx, message, dir);
        const { row, previousMentions } = await editMessage(tx, deps, dir, {
          message,
          learningInput: req.body.learningInput,
          body: req.body.body,
          editor: { kind: "user", id: auth.userId },
          // Phase 07.17 (PD-13): the stored list follows the text under the author's own rules.
          mentionOptions: await unitMentionGate(tx, perms, {
            body: req.body.body,
            dir,
            conversationKind: conv.kind,
            humanUserId: auth.userId,
            agentAuthor: false,
          }),
        });
        const dto = await dtoOf(tx, row, dir);
        // Observers (notifications) in the edit transaction: only people the edit newly mentions are notified,
        // never @channel/@here and never a bot (Pitfall 8). The kind they see is the one a new message reports
        // (`messageKindOf`): an agent chat is its owner's private bot chat (`isPrivateBotChat`), a `dm` (07.23 D-02).
        await core.chatEvents.messageEdited(tx, {
          conv: {
            id: conv.id,
            kind: conv.kind === "group" ? "group" : isPrivateBotChat(conv.kind) ? "dm" : "channel",
            organizationId: conv.organizationId,
          },
          message: dto,
          editorId: auth.userId,
          previousMentions,
        });
        return dto;
      }),
  );

  app.delete(
    "/messages/:id",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: IdParams, response: { 200: Ok } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const auth = authOf(req);
        // Readable first: an admin never learns about (or moderates) a conversation hidden from them (D-01).
        const target = await peekMessage(tx, req.params.id);
        // An agent chat (07.23 D-02) is a direct conversation (facts state `dm`): its owner deletes their own messages,
        // and `message.delete_any` never reaches the agent's (D-01).
        const { conv, facts } = await access.readable(req, tx, target.conversationId, {
          kinds: MESSAGE_ACTION_KINDS,
          notFoundMessage: NOT_FOUND,
        });
        // A board card's root is also written by the board under the conversation's stream lock, which takes the
        // stream before the root (stream -> card -> message). Taking the stream first here keeps that order, so a
        // delete racing a card text edit waits instead of deadlocking (07.1-14). Other messages keep message ->
        // stream, the order of the generic edit.
        if (await isCardRoot(tx, target.id)) await lockNextSeq(tx, convTopic(target.conversationId));
        const message = await lockMessage(tx, target.id);
        if (conv.archivedAt) throw gone("This conversation is archived", "channel_archived");
        if (message.deletedAt) throw conflict("This message was already deleted", "message_deleted");
        const own = message.authorKind === "user" && message.authorId === auth.userId;
        // Someone else's message: the resolver decides moderation (admins; never in a DM, policy precondition).
        if (!own) await perms.assertCan(req, tx, "message.delete_any", channelResource(facts));
        if (isPrivateBotChat(conv.kind)) await refuseQueuedChange(tx, message.id);
        await deleteMessage(tx, deps, { message, by: { kind: "user", id: auth.userId }, moderated: !own });
        return { ok: true as const };
      }),
  );
}
