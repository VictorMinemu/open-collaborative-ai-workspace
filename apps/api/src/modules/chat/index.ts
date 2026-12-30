import type { CoordinationBrief } from "@ocw/contracts";
import { privatePerson } from "../identity";
import { prepareContextRefs, withContextRefs, writeMessageContextRefs } from "./context-refs";

export { aboutContextFor, contextRefsFor, readChannelContext } from "./context-refs";

import { registerBotSettingsRoutes, withTurnModel } from "./bot-settings";

export { resolveChatTurnModel } from "./bot-settings";

import { queueOrDeliver, withBotQueue } from "./bot-queue";
import { registerBotQueueRoutes } from "./bot-queue-routes";
import { registerBotQueueSweep } from "./bot-queue-sweep";

export {
  botChatKey,
  botQueueView,
  dispatchQueueHead,
  lockBotQueue,
  lostTurnOf,
  publishQueueChanged,
  redeliverLostTurn,
  runningTurnOf,
  TURN_RUNNING_MINUTES,
} from "./bot-queue";
export { markSteering, settleSteer } from "./bot-steer";

import {
  checkMemberPost,
  deliverMemberQuestion,
  type MemberPost,
  type MemberPosting,
  memberPosting,
} from "./member-post";

export {
  mcpConversationSource,
  mcpMessageSource,
  mcpSearchSources,
  readForMcp,
  retainsChatSources,
  visibleMcpBody,
} from "./mcp-read";
export type { MemberCaller, MemberPosting } from "./member-post";

import { dependentMcpTopics } from "../work-session";
import { assertSafeChatText } from "./secret-guard";

export { assertSafeChatText } from "./secret-guard";
export { sharingChannelReaders, sharingChannels } from "./sharing";

import {
  AddConversationMemberRequest,
  type AgentTypingEvent,
  ChannelList,
  ChannelMemberList,
  ChannelSummary,
  type ChannelSummary as ChannelSummaryDto,
  COMPACT_COMMANDS,
  type ConversationReadEvent,
  CreateChannelRequest,
  CreateDmRequestFields,
  DmList,
  DmSummary,
  EphemeralTypes,
  EventTypes,
  type FileRef,
  Id,
  IdParams,
  isFlatKind,
  isPrivateBotChat,
  MAX_GROUP_PARTICIPANTS,
  MarkReadRequest,
  MarkUnreadRequest,
  MemberParams,
  Message,
  MessagePage,
  mentionAllOf,
  Ok,
  PageQueryFields,
  PostMessageRequest,
  pageCursorCount,
  ThreadResponse,
  UpdateChannelRequest,
} from "@ocw/contracts";
import {
  conversationMembers,
  conversations,
  messages,
  orgMembers,
  orgUnits,
  type TenantCtx,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type ApiModule, authOf, type Core, tenant } from "../../core";
import type { AgentMention, AgentPosterIn, ThreadContext } from "../../lib/chat-agent-bridge";
import { badRequest, conflict, forbidden, gone, HttpError, notFound } from "../../lib/errors";
import { createObjectStorage, objectStorageConfigured } from "../artifact";
import {
  AuthzDeniedError,
  agentResource,
  type ChannelFacts,
  channelMemberResource,
  channelResource,
  createPermissionService,
} from "../organization";
import { createConversationAccess } from "./access";
import { type PostHumanMessageIn, registerAgentChatRoutes } from "./agent-chat-routes";
import { touchAgentChat } from "./agent-chats";
import { notifyMiniAppBoards } from "./board/mini-app-events";
import { registerAppBoardPoster } from "./board/mini-app-writes";
import { type AfterHumanPost, registerBoardRoutes } from "./board/routes";
import { registerRecordTemplateRoutes } from "./board/templates";
import { type PostHumanMessageWith, type QuestionAnswerPost, registerCardActionRoutes } from "./card-actions";
import {
  agentFactsOf,
  authorOf,
  type Directory,
  type DirectoryEntry,
  isUnitPersona,
  loadDirectory,
} from "./directory";
import { ensureDm, ensureGroup, ensureHumanDm, listDms } from "./dm";
import { registerExportRoutes } from "./export-routes";
import {
  checkSharedPointer,
  dropCopiedObjects,
  fileNotFound,
  matchesSharedRetry,
  prepareFileRef,
  type ResolvedFileRef,
  resolveQuestionFile,
  withFileRefs,
  writeSharedPointer,
} from "./file-refs";
import { claimMentionAll, isOwnRetry } from "./mention-all";
import { resolveMentions, unitMentionGate } from "./mentions";
import { type MessageActionsContext, registerMessageActionRoutes } from "./message-actions";
import { registerOriginRoutes, taskOriginNames, withOrigin } from "./origin";

export { cleanLearningChat, verifiedInvocation } from "./learning-origin";

import { registerPinRoutes } from "./pins";
import { withQuotes } from "./quotes";

export { ownerReactionSignals, reactionSignalsInHistory } from "./reaction-signals";
export { prepareAgentReaction } from "./reactions";

import { registerReactionRoutes } from "./reactions";
import { replyModeCandidates } from "./reply-mode";
import { registerSaveRoutes } from "./saves";
import {
  addMember,
  type ChannelRow,
  type ChatDeps,
  type ConversationRow,
  channelFacts,
  channelRow,
  convTopic,
  createChannel,
  ensureGeneral,
  GENERAL_SLUG,
  getChannel,
  getConversation,
  getMembership,
  getMessage,
  hydrateViewer,
  listChannelMembers,
  listChannels,
  listMessages,
  listMessagesAfter,
  listMessagesAround,
  loadThread,
  lockNextSeq,
  type MessageRow,
  memberUnitIdsOf,
  notifyListChanged,
  type PostResult,
  postMessage,
  removeMember,
  replyParticipantsFor,
  toMessage,
  unreadCountsFor,
  withUnreadCounts,
} from "./service";
import { registerChatTestRoutes } from "./test-routes";
import { registerThreadRoutes } from "./threads";
import { type WorkCardReader, withWorkCards } from "./work-cards";

export { type ConversationAccess, createConversationAccess, readableConversation } from "./access";
/**
 * Phase 07.23 (R3): the chat list's row builder (unread, pinned, running), for search (plan 12). 07.25 (D-22): the
 * viewer's conversations with one personal agent, for Files › Uploads.
 */
export { agentChatSummaries, agentConversationIds } from "./agent-chat-list";
/** Phase 07.23 (D-05, R15): the caller's own personal agent or 404, for the per-agent chat search (plan 12). */
export { ownPersonalAgent } from "./agent-chat-routes";
/**
 * Phase 07.23 (D-02, D-03, D-15): agent chats through the chat module's public interface — automations (plan 13) and
 * `ocw_chat_open` (plan 26) create them, the agent module (plan 11) and the list (plan 10) read their unread counts.
 */
export {
  type AgentChatRow,
  agentChatOf,
  agentChatSummary,
  announceAgentChat,
  type CreateAgentChatInput,
  createAgentChat,
  FIRST_CHAT_TITLE,
  heuristicChatTitle,
  markChatTainted,
  touchAgentChat,
  unreadAgentChatCounts,
} from "./agent-chats";
export { type EvidenceReaders, evidenceConversation, evidenceMessages } from "./background-evidence";
export type { BoardBroadcastClaim, BoardGuardCtx, BoardPrincipal } from "./board/access";
export { readableBoard, writableBoard } from "./board/access";
export { boardDateFieldDefs, cardDateLine, type DueBoardCard, dueBoardCards } from "./board/due-cards";
/** Phase 07.24 (D-17, D-34): the due cards of a board's date field, for "N days before a date" automations. */
export { followUpCard, followUpCards } from "./board/follow-up";
/** Board channels (Phase 07.1): the route guards and the board service, for 07.1-05/06/07/10. */
export { type MiniAppBoardChange, miniAppBoardAudience, observeMiniAppBoards } from "./board/mini-app-events";
export { lockMiniAppBoards, projectMiniAppBoard, readMiniAppBoard } from "./board/mini-app-projection";
export { prepareMiniAppBoardBroadcast, writeMiniAppBoard } from "./board/mini-app-writes";
export {
  type AgentBoardActor,
  type BoardAuthor,
  createAgentBoardCard,
  createBoard,
  createBoardCard,
  readAgentBoard,
  readBoardSnapshot,
  updateBoardCard,
} from "./board/service";
/** Agent Cards (06-13, P-11): the agent-channel module updates cards through `patchCard`; ai-chat adds them to snapshots. */
export {
  announceCardMessage,
  type CardRow,
  cardMessageOf,
  cardOf,
  mirrorCardClosed,
  mirrorCardDecision,
  mirrorCardSettled,
  mirrorCardUsed,
  PlatformCardUpdate,
  patchCard,
  updatePlatformCard,
  withCards,
} from "./card-actions";
/** Phase 07.7 (D-15): a consult hop's state on its messages; agent-channel announces every change. */
export { announceConsults, consultsFor, withConsults } from "./consults";
export { agentFactsOf, authorOf, type Directory, type DirectoryEntry, loadDirectory } from "./directory";
export {
  dmAgentOf,
  dmKey,
  ensureAgentDm,
  ensureDm,
  ensureGroup,
  ensureHumanDm,
  groupLabel,
  listDms,
  setAgentDmsArchived,
} from "./dm";
export { storedSharedPointer } from "./file-refs";
export { privateReviewChat } from "./growth-delivery";
/** Phase 07.24 (D-02, D-04, D-36): the Approvals inbox's "Go to message", for readable conversations only. */
export { archivedChatsOf, inboxAgentsOf, pointersFor } from "./inbox-pointers";
export { resolveMentions } from "./mentions";
export { BOT_TURN_KINDS, MESSAGE_ACTION_KINDS } from "./readable-kinds";
export { REPLY_MODE_PER_MINUTE, replyModeCandidates } from "./reply-mode";
export { conversationRefs } from "./saves";
/**
 * For the ai-chat module (Phase 5): stream seq allocation and the message DTO it shares with chat. Phase 6 (P-03, P-09):
 * the access expression of AI chats and the participation helpers.
 */
export {
  type AiAccess,
  addMember,
  aiAccessOf,
  aiAccessSql,
  aiGrantMatchSql,
  type ConversationRow,
  // Phase 07.20 (07.20-05, D-05): the HR workers channel is created with POST /channels' own rules.
  type CreateChannelInput,
  // Phase 07.6 (07.6-05): an automation's target is decided for its creator and its bot on the channel's facts.
  channelFacts,
  convTopic,
  createChannel,
  getMembership,
  iso,
  lockAgentReplyStream,
  lockNextSeq,
  type MessageRow,
  removeMember,
  toMessage,
  unreadCountsFor,
} from "./service";
export { listThreadsFor } from "./threads";
export { plainTransfers } from "./transfer-rendering";
export { handOff, postReviewedMessage, type ReviewedMessage } from "./transfer-thread";

/** What the chat module hands to its route files (message actions, reactions, pins, saves). */
export type ChatRouteCtx = MessageActionsContext;

/** The poster's zone on a delivery, only when the client sent one (absent = UTC in the turn). */
const zoneOf = (author: { clientTimeZone?: string }) =>
  author.clientTimeZone ? { clientTimeZone: author.clientTimeZone } : {};

/**
 * Conversation kinds served by the message routes, read markers, the `conv:` topic and bot replies (D-03,
 * D-06: group DMs; Phase 07.23 D-02: agent chats, read by their owner alone like a bot DM).
 */
const MESSAGE_KINDS = ["channel", "dm", "group", "agent_chat"] as const;
/** Kinds a bot reply may land in (P-10): the message kinds plus AI chats whose owner added the persona. */
const AGENT_POST_KINDS = [...MESSAGE_KINDS, "ai_chat"] as const;
/** Kinds whose `conv:<id>` stream a reader may subscribe to: the message kinds plus AI chats (P-03, owner only). */
const CONV_TOPIC_KINDS = ["channel", "dm", "group", "ai_chat", "agent_chat"] as const;

/**
 * Phase 07.27-30 (D-32; UI-SPEC § 11.4): a post that is only the compaction command, typed: the body is `/compact` (any
 * case, surrounding spaces trimmed; `COMPACT_COMMANDS` stores the word without its slash) and nothing else rides with it
 * (no attachment, file or thread). Pure: whether the conversation has a compaction is the registered handler's call.
 */
function isTypedCompact(body: {
  quotedMessageId?: string | undefined;
  contextRefs?: readonly unknown[] | undefined;
  body: string;
  attachmentIds?: readonly string[] | undefined;
  fileRef?: unknown;
  sharedRef?: unknown;
  threadRootId?: string | undefined;
}): boolean {
  if (
    body.quotedMessageId ||
    body.contextRefs?.length ||
    (body.attachmentIds?.length ?? 0) > 0 ||
    body.fileRef !== undefined ||
    body.sharedRef !== undefined ||
    body.threadRootId !== undefined
  )
    return false;
  const text = body.body.trim().toLowerCase();
  return COMPACT_COMMANDS.some((c) => text === `/${c}`);
}

/** The 202 answer of a typed `/compact` (the same body as `POST /conversations/:id/compact`). */
const TypedCompactAccepted = z.strictObject({ compactionId: Id });

/**
 * The unit a channel is placed in (create or move, CHAT-02, T-04-08-01): it must exist in the tenant (another
 * organization's unit is simply missing: 404 `unit_not_found`), and unless `mayManageUnits` (the resolver's
 * `unit.manage` at organization scope) it must lie on the path of one of the caller's own units (403
 * `unit_not_allowed`): a member of Product → Mobile may use Mobile or Product, never Finance.
 */
async function placeableUnit(
  tx: Tx,
  unitId: string,
  userId: string,
  mayManageUnits: boolean,
): Promise<typeof orgUnits.$inferSelect> {
  const [u] = await tx.select().from(orgUnits).where(eq(orgUnits.id, unitId)).limit(1);
  if (!u) throw notFound("Unit not found", "unit_not_found");
  if (mayManageUnits) return u;
  if (!(await memberUnitIdsOf(tx, userId)).includes(u.id)) {
    throw forbidden(
      "You can only place a channel in your own department, team or project",
      "unit_not_allowed",
    );
  }
  return u;
}

/**
 * The kind observers (notifications, CHAT-08) see for a conversation served by the message routes (they only load
 * MESSAGE_KINDS). Phase 07.23 (D-02): an agent chat is a person's private chat with their bot, so it is a `dm` to them.
 */
const messageKindOf = (conv: ConversationRow): "channel" | "dm" | "group" =>
  conv.kind === "group" ? "group" : isPrivateBotChat(conv.kind) ? "dm" : "channel";

/**
 * Flat conversations: no threads, bot replies at the top level. Direct conversations (1:1 and group, D-04, D-06), AI
 * chats (P-10; the generic message routes never load them) and agent chats (07.23 D-02): `isFlatKind`.
 */
const isDirect = isFlatKind;

/** The `conv:` copy of `conversation.updated` when a channel moved to another unit (PATCH /channels/:id). */
const ChannelMovedPayload = z.object({ conversationId: z.string(), unitId: z.string().nullable() });

/** The `conv:` copy of `conversation.member_removed` (see removeMember). */
const MemberRemovedPayload = z.object({
  conversationId: z.string(),
  member: z.object({ kind: z.enum(["user", "agent"]), id: z.string() }),
});

/**
 * chat module (B1): channels, membership, messages, single-level threads, server-side @mentions, the `conv`
 * topic authorizer and the chat side of the chat ↔ agent-channel bridge (lib/chat-agent-bridge.ts).
 */
export function createChatModule(
  core: Core,
  { readWorkCard }: { readWorkCard?: WorkCardReader } = {},
): ApiModule & MemberPosting {
  const deps: ChatDeps = { audit: core.audit, realtime: core.realtime };
  const perms = createPermissionService(core);
  const access = createConversationAccess(core);
  /** Object storage (ADR-0015) is optional: without it no file can be uploaded, so none can be attached (P-10). */
  const storageConfigured = objectStorageConfigured(core.env, core.secretStore);
  /**
   * Phase 07.25-29 (D-30): the module's own store client, for the copy a question about a file carries and for removing
   * it when the post fails (null without object storage), built like agent-channel's.
   */
  const storage = createObjectStorage(core.env, core.secretStore);

  /** The channel permissions the web needs per channel (header menu, composer, members panel, message actions). */
  const VIEWER_CAN = [
    "channel.post",
    "channel.members.add",
    "channel.members.remove",
    "channel.archive",
    "message.delete_any",
    "channel.update",
    "channel.mention_all",
  ] as const;

  async function withViewerCan(req: FastifyRequest, tx: Tx, row: ChannelRow): Promise<ChannelSummaryDto> {
    return {
      ...row.summary,
      viewerCan: await perms.viewerCan(req, tx, channelResource(row.facts), VIEWER_CAN),
    };
  }

  /** One channel as the caller sees it, with `viewerCan` and the caller's badges. */
  async function summaryOf(req: FastifyRequest, tx: Tx, id: string): Promise<ChannelSummaryDto> {
    const [one] = await withUnreadCounts(tx, authOf(req).userId, [
      await withViewerCan(req, tx, await channelRow(tx, id, authOf(req).userId)),
    ]);
    if (!one) throw notFound("Channel not found");
    return one;
  }

  /**
   * Moves the caller's read cursor of a readable conversation (CHAT-09, Pitfall 2) and tells the caller's other tabs
   * and devices with `conversation.read` on `user:<me>` (P-04). `forward` keeps the highest cursor (read) and clears
   * the notifications it covers through the chat-events seam; `exact` sets it (mark unread) and never un-reads a
   * notification. A non-member has no cursor (nothing moves: false); a call that changes nothing announces nothing.
   */
  async function moveReadCursor(
    tx: Tx,
    userId: string,
    conversationId: string,
    to: { forward: number } | { exact: number },
  ): Promise<boolean> {
    const mine = and(
      eq(conversationMembers.conversationId, conversationId),
      eq(conversationMembers.memberKind, "user"),
      eq(conversationMembers.memberId, userId),
    );
    // Lock order (cursor row → notifications → user stream) matches the notification writer (rows → stream).
    const [row] = await tx
      .select({ lastReadSeq: conversationMembers.lastReadSeq })
      .from(conversationMembers)
      .where(mine)
      .for("update");
    if (!row) return false;
    const before = (await unreadCountsFor(tx, userId, [conversationId])).get(conversationId);
    const prev = Number(row.lastReadSeq);
    const next = "forward" in to ? Math.max(prev, to.forward) : to.exact;
    if (next !== prev) await tx.update(conversationMembers).set({ lastReadSeq: next }).where(mine);
    if ("forward" in to) {
      await core.chatEvents.conversationRead(tx, { userId, conversationId, lastReadSeq: next });
    }
    // Serialise with notification writes on the same stream, so a mention committed before this event is counted
    // here and one committed after reaches the client after it (as a `notification.created` delta).
    await lockNextSeq(tx, `user:${userId}`);
    const after = (await unreadCountsFor(tx, userId, [conversationId])).get(conversationId) ?? {
      unreadCount: 0,
      mentionCount: 0,
    };
    if (
      next === prev &&
      before?.unreadCount === after.unreadCount &&
      before?.mentionCount === after.mentionCount
    ) {
      return true;
    }
    const [latest] = await tx
      .select({ seq: sql<number>`coalesce(max(${messages.seq}), 0)`.mapWith(Number) })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), isNull(messages.threadId)));
    const ev: ConversationReadEvent = {
      conversationId,
      lastReadSeq: next,
      ...after,
      latestMessageSeq: latest?.seq ?? 0,
    };
    await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.conversationRead, ev);
    return true;
  }

  /**
   * The channel and the caller's facts when the resolver lets the caller read it. Missing and hidden
   * channels are the same 404, so a private channel never reveals that it exists. Delegates to the one
   * readable-set authority (P-03).
   */
  function readableChannel(
    req: FastifyRequest,
    tx: Tx,
    conv: ConversationRow | null,
    notFoundMessage = "Channel not found",
  ): Promise<{ conv: ConversationRow; facts: ChannelFacts }> {
    return access.readableRow(req, tx, conv, notFoundMessage);
  }

  // ---------------------------------------------------------------- realtime: conv:<id>
  // Subscribing to a channel's stream is reading it: the resolver decides channel.read for the user.
  core.realtime.registerTopicAuthorizer("conv", (auth, conversationId) =>
    core.db.withTenant({ organizationId: auth.organizationId, userId: auth.userId }, async (tx) => {
      const conv = await getConversation(tx, conversationId, CONV_TOPIC_KINDS);
      if (!conv) return false;
      return access.isReadable(tx, auth.userId, conv.id, { kinds: CONV_TOPIC_KINDS });
    }),
  );

  // Live re-authorisation (RT-01, 03-04 D-05): a user removed from a channel (or who left it) has that channel's
  // live subscription re-decided by the authorizer above. The `user:` copy of the event and agent members need
  // nothing: agents do not hold browser subscriptions.
  core.realtime.registerSubscriptionInvalidator(
    EventTypes.conversationMemberRemoved,
    async (topic, payload, tx) => {
      if (!topic.startsWith("conv:")) return null;
      const parsed = MemberRemovedPayload.safeParse(payload);
      if (!parsed.success || parsed.data.member.kind !== "user") return null;
      return {
        userIds: [parsed.data.member.id],
        topics: [topic, ...(await dependentMcpTopics(tx, "conversation", parsed.data.conversationId))],
      };
    },
  );

  // A channel moved to another unit: unit-scoped rules may now hide it (or show it) to anyone subscribed, so every
  // live subscription to its stream is re-decided by the authorizer above (CHAT-02, T-04-08-02).
  core.realtime.registerSubscriptionInvalidator(
    EventTypes.conversationUpdated,
    async (topic, payload, tx) => {
      const parsed = ChannelMovedPayload.safeParse(payload);
      return topic.startsWith("conv:") && parsed.success
        ? { topics: [topic, ...(await dependentMcpTopics(tx, "conversation", parsed.data.conversationId))] }
        : null;
    },
  );

  // Retained message versions outlive the conversation tab. Invalidate those streams first.
  for (const eventType of [EventTypes.messageUpdated, EventTypes.messageDeleted]) {
    core.realtime.registerSubscriptionInvalidator(eventType, async (topic, payload, tx) => {
      if (!topic.startsWith("conv:")) return null;
      const parsed = z
        .union([z.object({ messageId: z.uuid() }), z.object({ message: z.object({ id: z.uuid() }) })])
        .safeParse(payload);
      if (!parsed.success) return { topics: await dependentMcpTopics(tx, "conversation", topic.slice(5)) };
      const id = "messageId" in parsed.data ? parsed.data.messageId : parsed.data.message.id;
      const topics = await dependentMcpTopics(tx, "message", id);
      return topics.length ? { topics } : null;
    });
  }

  // ---------------------------------------------------------------- bridge: chat → agent-channel
  /**
   * Hands one delivery of a fresh human post to agent-channel, telling the bots which file the question is about when it
   * carries one (07.25-29, D-20: `aboutFile` from the reference row written with it). A sandbox file is named only to
   * the bot whose sandbox holds it: when the delivery reaches other bots too, it is split in two, the same mention for
   * each part and `aboutFile` on that bot's part alone.
   */
  async function emitHumanMention(tx: Tx, mention: AgentMention, result: PostResult): Promise<void> {
    const after = tenantOf(tx).afterCommit;
    const q = result.aboutFile;
    if (!q) return core.chatAgent.emitAgentMention(tx, mention, after);
    if (q.onlyAgentId === null) {
      return core.chatAgent.emitAgentMention(tx, { ...mention, aboutFile: q.about }, after);
    }
    const told = mention.agentIds.filter((id) => id === q.onlyAgentId);
    const others = mention.agentIds.filter((id) => id !== q.onlyAgentId);
    if (told.length > 0) {
      await core.chatAgent.emitAgentMention(tx, { ...mention, agentIds: told, aboutFile: q.about }, after);
    }
    if (others.length > 0) await core.chatAgent.emitAgentMention(tx, { ...mention, agentIds: others }, after);
  }

  /**
   * Agent mentions in a fresh human message: an agent that is not a member yet is auto-added when the
   * resolver lets the poster add members (otherwise it is skipped and not delivered), disabled agents are
   * ignored, then ONE delivery (`emitHumanMention`) carries every addressed agent. Runs inside the message
   * transaction, so a rolled-back message is never delivered.
   */
  async function dispatchAgentMentions(
    tx: Tx,
    dir: Directory,
    result: PostResult,
    author: { id: string; clientTimeZone?: string },
  ): Promise<string[]> {
    const conv = await getChannel(tx, result.row.conversationId);
    if (!conv) return [];
    const agentIds: string[] = [];
    let authorRes: ReturnType<typeof channelResource> | undefined;
    for (const m of result.row.mentions) {
      if (m.kind !== "agent") continue;
      const agent = dir.agents.get(m.id);
      if (!agent || agent.status === "disabled") continue;
      // A personal bot lives only in its owner's DM (D-01): never auto-added to, or asked in, a channel.
      if (agent.scope === "personal") continue;
      // A bot answers only who may see it: `bot.read`, including unit personas (AGENT-01, T-06-07-02) and module
      // rules (ADR-0024). Never added or asked by anyone else.
      if (!(await authorReads(tx, agent, author.id))) continue;
      if (!(await getMembership(tx, conv.id, "agent", agent.id))) {
        authorRes ??= channelResource(await channelFacts(tx, conv, { kind: "user", id: author.id }));
        const d = await perms.decide(
          tx,
          { kind: "user", userId: author.id },
          "channel.members.add",
          authorRes,
        );
        if (!d.allowed) continue;
        await addMember(tx, deps, conv, { kind: "agent", id: agent.id }, { reason: "mentioned" });
      }
      agentIds.push(agent.id);
    }
    if (agentIds.length === 0) return [];
    const mention: AgentMention = {
      organizationId: conv.organizationId,
      conversationId: conv.id,
      threadRootId: result.root?.id ?? result.row.id,
      messageId: result.row.id,
      agentIds,
      author: { kind: "user", id: author.id, displayName: authorOf(dir, "user", author.id).displayName },
      body: result.row.body,
      createdAt: result.message.createdAt,
      delivery: "thread",
      ...zoneOf(author),
    };
    await emitHumanMention(tx, mention, result);
    return agentIds;
  }

  /** The human may see (and so mention or be answered by) this bot: `bot.read` on its agent resource. */
  async function authorReads(tx: Tx, bot: DirectoryEntry, userId: string) {
    const d = await perms.decide(
      tx,
      { kind: "user", userId },
      "bot.read",
      agentResource({ ...agentFactsOf(bot), disabled: false }, userId),
    );
    return d.allowed;
  }

  /**
   * D-12: a human message that addressed no bot goes to the team bots of this conversation whose reply mode
   * is `all`, in the message's thread (the message itself, or its root for a thread reply). One
   * `emitAgentMention` with `trigger: "reply_mode"`; delivery decides the org policy, the per-minute cap and
   * the daily limit. Runs inside the message transaction.
   */
  async function dispatchReplyMode(
    tx: Tx,
    dir: Directory,
    conv: ConversationRow,
    result: PostResult,
    author: { id: string; clientTimeZone?: string },
  ): Promise<string[]> {
    const candidates = await replyModeCandidates(tx, dir, {
      conversationId: conv.id,
      parentConversationId: conv.parentConversationId,
      authorKind: "user",
      mentions: result.row.mentions,
    });
    // A bot answers only who may see it: `bot.read`, including unit personas (AGENT-01) and module rules (ADR-0024).
    const agentIds: string[] = [];
    for (const id of candidates) {
      const bot = dir.agents.get(id);
      if (!bot || !(await authorReads(tx, bot, author.id))) continue;
      agentIds.push(id);
    }
    if (agentIds.length === 0) return [];
    const mention: AgentMention = {
      organizationId: conv.organizationId,
      conversationId: conv.id,
      threadRootId: result.root?.id ?? result.row.id,
      messageId: result.row.id,
      agentIds,
      author: { kind: "user", id: author.id, displayName: authorOf(dir, "user", author.id).displayName },
      body: result.row.body,
      createdAt: result.message.createdAt,
      delivery: "thread",
      trigger: "reply_mode",
      ...zoneOf(author),
    };
    await emitHumanMention(tx, mention, result);
    return agentIds;
  }

  /**
   * D-06: in a group DM a team bot answers only when @mentioned, never through reply mode `all`, and only if it
   * is already a member (a mention never adds anyone: membership is fixed). Each addressed bot must be live
   * and usable by the author (`bot.read`). One flat delivery (like a DM: whole-conversation history, top-level
   * reply), inside the message transaction.
   */
  async function dispatchGroupMentions(
    tx: Tx,
    dir: Directory,
    conv: ConversationRow,
    result: PostResult,
    author: { id: string; clientTimeZone?: string },
  ): Promise<string[]> {
    const agentIds: string[] = [];
    for (const m of result.row.mentions) {
      if (m.kind !== "agent" || agentIds.includes(m.id)) continue;
      const bot = dir.agents.get(m.id);
      if (!bot || bot.deleted || bot.status === "disabled" || bot.scope === "personal") continue;
      if (!(await getMembership(tx, conv.id, "agent", bot.id))) continue;
      if (await authorReads(tx, bot, author.id)) agentIds.push(bot.id);
    }
    if (agentIds.length === 0) return [];
    const mention: AgentMention = {
      organizationId: conv.organizationId,
      conversationId: conv.id,
      threadRootId: result.row.id,
      messageId: result.row.id,
      agentIds,
      author: { kind: "user", id: author.id, displayName: authorOf(dir, "user", author.id).displayName },
      body: result.row.body,
      createdAt: result.message.createdAt,
      delivery: "dm",
      ...zoneOf(author),
    };
    await emitHumanMention(tx, mention, result);
    return agentIds;
  }

  /**
   * Phase 07.24 (D-12, D-35): a person's answer to a question card goes to exactly the bot that asked, as that person's
   * next turn (origin `question_answer`, ref = the question), whatever the message mentions and without reply mode: in
   * the card's thread in a channel, flat in a direct conversation. Only while the bot is live and the author may still
   * use it (`bot.read`). The turn starts tainted when the question was asked after outside content (sticky taint; the
   * thread rules of delivery still apply on top). Inside the message transaction.
   */
  async function dispatchQuestionAnswer(
    tx: Tx,
    dir: Directory,
    conv: ConversationRow,
    result: PostResult,
    author: { id: string; clientTimeZone?: string },
    answer: QuestionAnswerPost,
  ): Promise<string | null> {
    const bot = dir.agents.get(answer.agentId);
    if (!bot || bot.deleted || bot.status === "disabled") return null;
    if (!(await authorReads(tx, bot, author.id))) return null;
    const flat = isDirect(conv.kind);
    const mention: AgentMention = {
      organizationId: conv.organizationId,
      conversationId: conv.id,
      threadRootId: flat ? result.row.id : (result.root?.id ?? result.row.id),
      messageId: result.row.id,
      agentIds: [bot.id],
      author: { kind: "user", id: author.id, displayName: authorOf(dir, "user", author.id).displayName },
      body: result.row.body,
      createdAt: result.message.createdAt,
      delivery: flat ? "dm" : "thread",
      origin: { kind: "question_answer", ref: answer.questionId },
      answersQuestion: { questionId: answer.questionId, question: answer.question },
      taintedAtStart: answer.outsideContent,
      ...zoneOf(author),
    };
    await core.chatAgent.emitAgentMention(tx, mention, tenantOf(tx).afterCommit);
    return bot.id;
  }

  /**
   * The side effects of a fresh human post, in its transaction: observers (notifications, CHAT-08) through the seam,
   * then the bot deliveries — the DM's bot, a group's mentioned bots, or a channel's mentioned bots and, when none was
   * addressed, its reply-mode bots. Shared by the message route and board cards (07.1-03), so a card notifies and wakes
   * bots exactly like a message.
   */
  const afterHumanPost: AfterHumanPost = async (tx, conv, dir, result, author, mentionAll) => {
    await core.chatEvents.messagePosted(tx, {
      conv: { id: conv.id, kind: messageKindOf(conv), organizationId: conv.organizationId },
      message: result.message,
      author: { kind: "user", id: author.id },
      mentions: result.row.mentions,
      // Reserved handles never resolve as people or bots, so a broadcast never wakes a bot.
      mentionAll,
      threadRootId: result.root?.id ?? null,
    });
    // Phase 07.23 (D-02): a person's private chat with their bot — the DM or one of its agent chats — is delivered
    // exactly like the DM, and the chat's row (the DM's first-chat row included) records the activity.
    if (isPrivateBotChat(conv.kind)) {
      await queueOrDeliver(tx, core, dir, result, author);
      await touchAgentChat(
        tx,
        { ...deps, chatEvents: core.chatEvents },
        { conversationId: conv.id, by: "user", messageId: result.row.id },
      );
    } else if (conv.kind === "group") await dispatchGroupMentions(tx, dir, conv, result, author);
    else if ((await dispatchAgentMentions(tx, dir, result, author)).length === 0) {
      await dispatchReplyMode(tx, dir, conv, result, author);
    }
  };

  /**
   * A person's post in a conversation the caller already proved readable (`readableChannel`): the post right, the flat
   * rule, files, `@channel`, the message itself and its side effects (`afterHumanPost`). The body of
   * `POST /conversations/:id/messages`, shared with the agent chat create route (07.23 D-02: a chat is created by its
   * first message, which is posted exactly like any later one).
   */
  async function submitHumanMessage(
    poster: { request: FastifyRequest } | { member: MemberPost },
    tx: Tx,
    conv: ConversationRow,
    facts: ChannelFacts,
    body: PostMessageRequest,
    answer?: QuestionAnswerPost,
    file?: ResolvedFileRef,
    ordinary?: true,
    caseBrief?: CoordinationBrief,
  ) {
    const member = "member" in poster ? poster.member : null;
    const auth =
      "request" in poster
        ? authOf(poster.request)
        : { userId: poster.member.userId, clientKind: "agent" as const, sessionId: null };
    // 07.25-29 (D-30): every route decides a question's file as the asker before its transaction (`questionFile`).
    if (body.fileRef && !file) throw new Error("a question's fileRef must be resolved by its route first");
    if (conv.archivedAt) throw gone("This conversation is archived", "channel_archived");
    if ("request" in poster)
      await perms.assertCan(poster.request, tx, "channel.post", channelResource(facts));
    assertSafeChatText(body.body);
    if (isDirect(conv.kind) && body.threadRootId) {
      throw badRequest("Direct conversations have no threads", "dm_is_flat");
    }
    // Files (CHAT-12) need object storage; without it nothing is linkable, so say why (P-10).
    if (body.attachmentIds?.length && !storageConfigured) {
      throw new HttpError(503, "attachments_disabled", "File attachments are not configured");
    }
    // @channel / @here (CHAT-08, Pitfall 6, P-11): channels only, deny-able, one per channel per minute.
    const mentionAll = conv.kind === "channel" ? mentionAllOf(body.body) : null;
    if (mentionAll) {
      if (!("request" in poster)) throw forbidden("Broadcasts are unavailable");
      await perms.assertCan(poster.request, tx, "channel.mention_all", channelResource(facts));
      const retry =
        body.clientMessageId !== undefined && (await isOwnRetry(tx, auth.userId, body.clientMessageId));
      if (!retry) await claimMentionAll(core, conv.id);
    }
    const dir = await loadDirectory(tx);
    // Phase 07.17 (PD-13): `@team` resolves on channel posts only, for units the author may read.
    const unitOpts = await unitMentionGate(tx, perms, {
      body: body.body,
      dir,
      conversationKind: conv.kind,
      humanUserId: auth.userId,
      agentAuthor: false,
    });
    // 07.25-29 (D-20, D-30): the question's file, once every refusal above is past. A retry of a question already posted
    // copies nothing again (its reference was written with it).
    const retried =
      (file !== undefined || !!body.contextRefs?.length) &&
      body.clientMessageId !== undefined &&
      (await isOwnRetry(tx, auth.userId, body.clientMessageId));
    const fileRef =
      file && !retried
        ? await prepareFileRef(
            tx,
            { db: core.db, storage },
            {
              conv,
              file,
              viewerId: auth.userId,
              threadRootId: body.threadRootId ?? null,
              attachmentIds: body.attachmentIds ?? [],
            },
          )
        : undefined;
    const mentions = resolveMentions(body.body, dir, unitOpts);
    if (member) {
      if (
        answer ||
        file ||
        body.fileRef ||
        body.sharedRef ||
        body.quotedMessageId ||
        body.contextRefs?.length ||
        body.attachmentIds?.length ||
        mentions.some((m) => m.kind !== "user")
      )
        throw forbidden("Only plain text is available");
      await checkMemberPost(core, tx, perms, member, conv, dir, body);
    }
    if (body.sharedRef) await checkSharedPointer(tx, core, conv, auth.userId, body.sharedRef);
    const attached = await prepareContextRefs(
      tx,
      core,
      conv,
      auth.userId,
      retried ? [] : (body.contextRefs ?? []),
    );
    const result = await postMessage(tx, deps, dir, {
      conv,
      author: { kind: "user", id: auth.userId },
      learningInput:
        ordinary &&
        !member &&
        !answer &&
        !file &&
        !body.fileRef &&
        !body.sharedRef &&
        !body.quotedMessageId &&
        !body.contextRefs?.length
          ? body.learningInput
          : undefined,
      body: body.body,
      mentions,
      ...(member ? { origin: { kind: member.origin, refId: null, turnEventId: null } } : {}),
      threadRootId: body.threadRootId,
      quotedMessageId: body.quotedMessageId,
      hasSharedRef: !!body.sharedRef,
      clientMessageId: body.clientMessageId,
      clientKind: auth.clientKind,
      sessionId: auth.sessionId,
      attachmentIds: body.attachmentIds,
      ...(fileRef ? { fileRef } : {}),
      // 07.24 (D-12): an answer carries its question structurally (never a text prefix) and its origin.
      ...(answer
        ? {
            answersQuestionId: answer.questionId,
            origin: { kind: "question_answer" as const, refId: answer.questionId, turnEventId: null },
          }
        : {}),
    });
    if (member && (member.prior ? result.created || member.prior !== result.row.id : !result.created))
      throw conflict("This request has already been used");
    if (!result.created && !(await matchesSharedRetry(tx, result.row, body))) {
      throw conflict("This send key already identifies another message", "message_conflict");
    }
    if (result.created) {
      if (body.sharedRef) await writeSharedPointer(tx, result.row.id, conv.id, auth.userId, body.sharedRef);
      await writeMessageContextRefs(tx, result.row.id, auth.userId, attached);
      // The zone only travels with this message's deliveries (turn context); it is never stored.
      const author = { id: auth.userId, clientTimeZone: body.clientTimeZone };
      if (answer || member) {
        // The observers as for any post; the one delivery goes to the asking bot (no mention, reply-mode or DM
        // dispatch: the answer never wakes another bot).
        await core.chatEvents.messagePosted(tx, {
          conv: { id: conv.id, kind: messageKindOf(conv), organizationId: conv.organizationId },
          message: result.message,
          author: { kind: "user", id: author.id },
          mentions: result.row.mentions,
          mentionAll,
          threadRootId: result.root?.id ?? null,
        });
        if (isPrivateBotChat(conv.kind)) {
          await touchAgentChat(
            tx,
            { ...deps, chatEvents: core.chatEvents },
            { conversationId: conv.id, by: "user", messageId: result.row.id },
          );
        }
        if (answer) await dispatchQuestionAnswer(tx, dir, conv, result, author, answer);
        else if (member) await deliverMemberQuestion(tx, core, member, conv, dir, result);
      } else {
        await afterHumanPost(
          tx,
          conv,
          dir,
          caseBrief ? { ...result, caseBrief } : result,
          author,
          mentionAll,
        );
      }
    }
    if (member) return result.message;
    // Resolve the viewer's echo only after all shared effects and bot deliveries have been constructed.
    return (await withQuotes(tx, [result.message], auth.userId, dir))[0]!;
  }

  const postHumanMessageWith: PostHumanMessageWith = (request, ...args) =>
    submitHumanMessage({ request }, ...args);

  /** A person's post (`postHumanMessageWith` without an answer), with the file its question is about, if any. */
  const postHumanMessageIn: PostHumanMessageIn = (req, tx, conv, facts, body, file, brief) =>
    submitHumanMessage({ request: req }, tx, conv, facts, body, undefined, file, undefined, brief);

  /**
   * Phase 07.25-29 (D-30): a post's `fileRef` decided as the poster, before any transaction opens: 404 `file_not_found`
   * (nothing written) when they may not read it. No reference = undefined.
   */
  async function questionFile(
    req: FastifyRequest,
    ref: FileRef | undefined,
  ): Promise<ResolvedFileRef | undefined> {
    if (!ref) return undefined;
    const auth = authOf(req);
    const file = await resolveQuestionFile(
      core,
      { organizationId: auth.organizationId, userId: auth.userId },
      ref,
    );
    if (!file) throw fileNotFound();
    return file;
  }

  /**
   * Runs a post that may carry a question's file: the copy's objects are removed when the transaction fails (its row
   * rolled back with it).
   */
  async function withQuestionFile<T>(file: ResolvedFileRef | undefined, post: () => Promise<T>): Promise<T> {
    try {
      return await post();
    } catch (err) {
      await dropCopiedObjects(core, storage, file);
      throw err;
    }
  }

  /**
   * The poster's own view of the message they just posted with a file (07.25-29, D-20), read after the commit (the
   * resolver decides in its own transactions); a post without one is answered as it is.
   */
  async function posterView(req: FastifyRequest, file: ResolvedFileRef | undefined, message: Message) {
    if (!file) return message;
    const [mine] = await core.db.withTenant(tenant(req), (tx) =>
      withFileRefs(tx, core, authOf(req).userId, [message]),
    );
    return mine ?? message;
  }

  /**
   * An agent's post in the caller's transaction (the Agent Channel API through `postAgentMessage`, the approval module's
   * platform-owned mirrors through `postAgentMessageIn`): the same checks, events and audit either way.
   */
  const postAgentMessageIn: AgentPosterIn = async (tx, input) => {
    const dir = await loadDirectory(tx);
    const agent = dir.agents.get(input.agentId);
    if (!agent) throw notFound("Agent not found", "agent_not_found");
    const conv = await getConversation(tx, input.conversationId, AGENT_POST_KINDS);
    if (!conv) throw notFound("Conversation not found");
    if (conv.archivedAt) throw gone("This conversation is archived", "channel_archived");
    // DMs, group DMs and AI chats are flat (D-04, D-06, P-10): a bot reply always lands at the top level.
    const threadRootId = isDirect(conv.kind) ? null : input.threadRootId;
    // The bot itself: enabled, a member, and not denied by a rule (agent principal gate + preconditions).
    const agentRes = channelResource(await channelFacts(tx, conv, { kind: "agent", id: agent.id }));
    const posting = await perms.decide(tx, { kind: "agent", agentId: agent.id }, "channel.post", agentRes);
    if (!posting.allowed) {
      throw new AuthzDeniedError(
        posting.denial ?? { permission: "channel.post", layer: "agent", reason: "missing_permission" },
      );
    }
    // Confused deputy: a reply to a human, and any post for a delivered turn, is allowed only while that human (the
    // replied-to author and the turn's human, when given) may still read the channel.
    const answered = input.inReplyToMessageId ? await getMessage(tx, input.inReplyToMessageId) : null;
    const humans = new Set<string>();
    if (answered?.authorKind === "user" && answered.authorId) humans.add(answered.authorId);
    if (input.onBehalfOfUserId) humans.add(input.onBehalfOfUserId);
    for (const humanId of humans) {
      const humanRes = channelResource(await channelFacts(tx, conv, { kind: "user", id: humanId }));
      const reading = await perms.decide(
        tx,
        { kind: "agent", agentId: agent.id, onBehalfOfUserId: humanId },
        "channel.read",
        agentRes,
        humanRes,
      );
      if (!reading.allowed) {
        throw new AuthzDeniedError(
          reading.denial ?? { permission: "channel.read", layer: "user", reason: "missing_permission" },
        );
      }
    }
    // Phase 07.17 (D-17, PD-13): a bot's `@team` resolves on channel posts for units its turn's human may read, at most
    // three per message; no turn human = no units. Its people are resolved as before, and it never broadcasts.
    const unitOpts = input.researchReport
      ? null
      : await unitMentionGate(tx, perms, {
          body: input.body,
          dir,
          conversationKind: conv.kind,
          humanUserId: input.onBehalfOfUserId ?? null,
          agentAuthor: true,
        });
    const result = await postMessage(tx, deps, dir, {
      conv,
      author: { kind: "agent", id: agent.id },
      body: input.body,
      mentions: unitOpts === null ? [] : resolveMentions(input.body, dir, unitOpts),
      threadRootId,
      // A card's key lives in its own namespace, so a card and a plain reply never collide on one key.
      clientMessageId: input.card ? `card:${input.idempotencyKey}` : input.idempotencyKey,
      clientKind: "agent",
      lenientThreadRoot: true,
      card: input.card,
      cardPlatformOwned: input.cardPlatformOwned === true,
      onInserted: input.onInserted,
      // 07.23 (D-07, R8): the origin of the turn the post answers (or a platform post's own), stored once on the new
      // row together with the turn's event id; an idempotent retry keeps the stored row as it was.
      ...(input.origin
        ? {
            origin: {
              kind: input.origin.kind,
              refId: input.origin.refId,
              turnEventId: input.origin.turnEventId,
            },
          }
        : {}),
    });
    if (result.created) {
      // Phase 07.23 (D-02): the agent's post moves its chat's activity (and brings an archived chat back).
      if (isPrivateBotChat(conv.kind)) {
        await touchAgentChat(tx, deps, { conversationId: conv.id, by: "agent", messageId: result.row.id });
      }
      // Observers (notifications) in the same transaction; a bot is never a recipient, only an actor.
      if (!input.silent)
        await core.chatEvents.messagePosted(tx, {
          conv: {
            id: conv.id,
            kind: conv.kind === "ai_chat" ? "ai_chat" : messageKindOf(conv),
            organizationId: conv.organizationId,
          },
          message: result.message,
          author: { kind: "agent", id: agent.id },
          mentions: result.row.mentions,
          mentionAll: null,
          threadRootId: result.root?.id ?? null,
          ...(input.reachesOut ? { reachesOut: true } : {}),
        });
      await core.audit.record(tx, {
        action: "agent.message.posted",
        resourceType: "message",
        resourceId: result.row.id,
        actorKind: "agent",
        actorId: agent.id,
        agentId: agent.id,
        clientKind: "agent",
        metadata: { conversationId: conv.id, threadRootId: result.root?.id ?? null },
      });
      if (result.message.card) {
        // Ids, kind and status only: never the title, the fields or the summary.
        await core.audit.record(tx, {
          action: "agent_card.posted",
          resourceType: "message",
          resourceId: result.row.id,
          actorKind: "agent",
          actorId: agent.id,
          agentId: agent.id,
          clientKind: "agent",
          metadata: {
            messageId: result.row.id,
            conversationId: conv.id,
            agentId: agent.id,
            kind: result.message.card.kind,
            status: result.message.card.status,
          },
        });
      }
    }
    return {
      messageId: result.row.id,
      created: result.created,
      ...(result.message.card ? { cardVersion: result.message.card.version } : {}),
    };
  };
  core.chatAgent.providePostAgentMessageIn(postAgentMessageIn);
  core.chatAgent.providePostAgentMessage((ctx, input) =>
    core.db.withTenant(ctx, (tx) => postAgentMessageIn(tx, input)),
  );

  core.chatAgent.provideThreadContext((ctx, conversationId, threadRootId, limit) =>
    core.db.withTenant(ctx, async (tx): Promise<ThreadContext> => {
      const dir = await loadDirectory(tx);
      const conv = await getConversation(tx, conversationId, MESSAGE_KINDS);
      if (!conv) throw notFound("Conversation not found");
      const thread = await loadThread(tx, threadRootId);
      if (!thread || thread.root.conversationId !== conv.id) throw notFound("Thread not found");
      const members = await listChannelMembers(tx, conv.id, dir);
      // Deleted text never reaches a model (Pitfall 8): tombstones are left out of the bot's context.
      const head = thread.root.deletedAt === null ? [thread.root] : [];
      const replies = thread.replies
        .filter((r) => r.deletedAt === null)
        .slice(-Math.max(0, limit - head.length));
      const history = [...head, ...replies];
      return {
        conversationId: conv.id,
        threadRootId: thread.root.id,
        roster: members.map((m) => ({ kind: m.kind, id: m.id, displayName: m.displayName })),
        history: history.map((r) => {
          const a = authorOf(dir, r.authorKind, r.authorId);
          return {
            messageId: r.id,
            author: { kind: a.kind, id: a.id ?? "", displayName: a.displayName },
            body: r.body,
            createdAt: new Date(r.createdAt).toISOString(),
          };
        }),
      };
    }),
  );

  /**
   * One participant of `POST /dms` (D-06): an active member of this organization (RLS: another org's id is
   * simply missing → 404), or a live bot the caller may use (`bot.read`, hidden as 404). Personal bots only
   * ever live in their owner's 1:1 DM, never in a group (409 `personal_bot_dm_only`).
   */
  async function checkParticipant(
    req: FastifyRequest,
    tx: Tx,
    dir: Directory,
    p: { kind: "user" | "agent"; id: string },
    group: boolean,
  ): Promise<void> {
    if (p.kind === "user") {
      // Seeing who is in the organization is what lets a member pick someone to message.
      await perms.assertCan(req, tx, "member.read");
      const [m] = await tx
        .select({ deactivatedAt: orgMembers.deactivatedAt })
        .from(orgMembers)
        .where(eq(orgMembers.userId, p.id))
        .limit(1);
      if (!m) throw notFound("Member not found");
      if (m.deactivatedAt) throw badRequest("This member is deactivated", "member_deactivated");
      return;
    }
    const bot = dir.agents.get(p.id);
    if (!bot || bot.deleted) throw notFound("Bot not found");
    await perms.assertCan(req, tx, "bot.read", agentResource(agentFactsOf(bot), authOf(req).userId), {
      hideAs404: true,
    });
    if (group && bot.scope === "personal") {
      throw conflict("Personal bots only chat in their owner's private chat", "personal_bot_dm_only");
    }
    if (bot.status === "disabled") throw badRequest("This bot is disabled", "agent_disabled");
  }

  core.chatAgent.provideAgentTyping(async (ctx: TenantCtx, agentId, conversationId, threadRootId, turn) => {
    const data = await core.db.withTenant(ctx, async (tx): Promise<AgentTypingEvent | null> => {
      const dir = await loadDirectory(tx);
      const agent = dir.agents.get(agentId);
      if (!agent) return null;
      return {
        agentId,
        displayName: agent.displayName,
        avatarUrl: agent.avatarUrl,
        threadRootId,
        // 07.23 (D-09, R7): the running turn and who started it (ids only), when the Agent Channel named it.
        ...(turn ? { eventId: turn.eventId, requesterUserId: turn.requesterUserId } : {}),
      };
    });
    if (data)
      await core.realtime.publishEphemeral(convTopic(conversationId), EphemeralTypes.agentTyping, data);
  });

  registerAppBoardPoster(core, afterHumanPost);
  return {
    name: "chat",
    ...memberPosting(
      async (member, tx, { conv, facts, body }) =>
        (await submitHumanMessage({ member }, tx, conv, facts, body)).id,
    ),
    register(app) {
      registerBotQueueRoutes(app, core);
      registerBotSettingsRoutes(app, core);
      registerBotQueueSweep(core);
      const requireUser = core.identity.requireUser;
      const tags = ["chat"];
      // 07.23-20 (D-07, R8): a long task's origin chip is named for readers of the task's conversation.
      core.originNames?.register("task", taskOriginNames(core));

      // ---------------------------------------------------------------- channels
      app.get(
        "/channels",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, response: { 200: ChannelList } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const auth = authOf(req);
            await ensureGeneral(tx, deps, auth.userId);
            const rows = await listChannels(tx, auth.userId);
            const visible = await perms.filter(req, tx, rows, "channel.read", (r) =>
              channelResource(r.facts),
            );
            const withCan: ChannelSummaryDto[] = [];
            // Sequential: every decision shares the transaction's single connection (facts are memoised).
            for (const row of visible) withCan.push(await withViewerCan(req, tx, row));
            // CHAT-09: badges only on the rows the resolver kept (T-04-10-01).
            const channels = await withUnreadCounts(tx, auth.userId, withCan);
            return {
              channels,
              orgSeq: await core.realtime.lastSeq(tx, `org:${auth.organizationId}`),
              userSeq: await core.realtime.lastSeq(tx, `user:${auth.userId}`),
              memberUnitIds: await memberUnitIdsOf(tx, auth.userId),
            };
          }),
      );

      app.post(
        "/channels",
        {
          config: { authz: "user" },
          preHandler: [requireUser, perms.requirePermission("channel.create")],
          schema: { tags, body: CreateChannelRequest, response: { 200: ChannelSummary } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const auth = authOf(req);
            const { name, topic, visibility, layout } = req.body;
            // CHAT-02: the organization (null) or a unit on one of the caller's own paths (admins: any unit).
            const unit = req.body.unitId
              ? await placeableUnit(tx, req.body.unitId, auth.userId, await perms.can(req, tx, "unit.manage"))
              : null;
            const row = await createChannel(
              tx,
              deps,
              { userId: auth.userId, sessionId: auth.sessionId },
              { name, topic, visibility, layout, unit, templateId: req.body.templateId ?? null },
            );
            return summaryOf(req, tx, row.id);
          }),
      );

      app.get(
        "/channels/:id",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, response: { 200: ChannelSummary } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const row = await channelRow(tx, req.params.id, authOf(req).userId);
            await perms.assertCan(req, tx, "channel.read", channelResource(row.facts), { hideAs404: true });
            const [one] = await withUnreadCounts(tx, authOf(req).userId, [await withViewerCan(req, tx, row)]);
            if (!one) throw notFound("Channel not found");
            return one;
          }),
      );

      /**
       * CHAT-02: move a channel to another unit (or back to the organization) and/or change its topic. The owner
       * (relation) or an admin (`channel.update`); the target unit follows the placement rule of creation. Audited
       * `channel.updated {from, to}`; `conversation.updated` on the channel and the sidebars' list topics.
       */
      app.patch(
        "/channels/:id",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, body: UpdateChannelRequest, response: { 200: ChannelSummary } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const auth = authOf(req);
            const { conv, facts } = await readableChannel(req, tx, await getChannel(tx, req.params.id));
            await perms.assertCan(req, tx, "channel.update", channelResource(facts));
            if (conv.archivedAt) throw gone("This channel is archived", "channel_archived");
            const { unitId, topic } = req.body;
            if (unitId !== undefined && unitId !== null && conv.slug === GENERAL_SLUG) {
              throw badRequest("#general belongs to the whole organization", "default_channel");
            }
            const target =
              unitId === undefined || unitId === null
                ? null
                : await placeableUnit(tx, unitId, auth.userId, await perms.can(req, tx, "unit.manage"));
            const from: Record<string, string | null> = {};
            const to: Record<string, string | null> = {};
            if (unitId !== undefined && (target?.id ?? null) !== conv.unitId) {
              from.unitId = conv.unitId;
              to.unitId = target?.id ?? null;
            }
            const nextTopic = topic === undefined ? undefined : topic || null;
            if (nextTopic !== undefined && nextTopic !== conv.topic) {
              from.topic = conv.topic;
              to.topic = nextTopic;
            }
            if (Object.keys(to).length > 0) {
              await tx
                .update(conversations)
                .set({
                  ...("unitId" in to ? { unitId: to.unitId } : {}),
                  ...("topic" in to ? { topic: to.topic } : {}),
                })
                .where(eq(conversations.id, conv.id));
              await core.audit.record(tx, {
                action: "channel.updated",
                resourceType: "conversation",
                resourceId: conv.id,
                sessionId: auth.sessionId,
                metadata: { from, to },
              });
              await core.realtime.appendEvent(tx, convTopic(conv.id), EventTypes.conversationUpdated, {
                conversationId: conv.id,
                ...to,
              });
              await notifyListChanged(tx, deps, conv, EventTypes.conversationUpdated);
              if (conv.layout === "board" && "unitId" in to)
                await notifyMiniAppBoards(tx, core.realtime, { kind: "policy", channelId: conv.id });
            }
            return summaryOf(req, tx, conv.id);
          }),
      );

      app.post(
        "/channels/:id/join",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, response: { 200: ChannelSummary } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const userId = authOf(req).userId;
            const { conv } = await readableChannel(req, tx, await getChannel(tx, req.params.id));
            if (conv.archivedAt) throw gone("This channel is archived", "channel_archived");
            await addMember(tx, deps, conv, { kind: "user", id: userId }, { reason: "joined" });
            return summaryOf(req, tx, conv.id);
          }),
      );

      app.post(
        "/channels/:id/leave",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, response: { 200: Ok } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const userId = authOf(req).userId;
            const { conv, facts } = await readableChannel(req, tx, await getChannel(tx, req.params.id));
            if (conv.slug === GENERAL_SLUG) throw badRequest("Everyone stays in #general", "default_channel");
            await perms.assertCan(req, tx, "channel.members.remove", channelMemberResource(facts, true));
            await removeMember(tx, deps, conv, { kind: "user", id: userId });
            return { ok: true as const };
          }),
      );

      app.post(
        "/channels/:id/archive",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, response: { 200: ChannelSummary } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const auth = authOf(req);
            // 404 when the channel is hidden from the caller; 403 with {permission, layer, reason} otherwise.
            const { conv, facts } = await readableChannel(req, tx, await getChannel(tx, req.params.id));
            const res = channelResource(facts);
            if (conv.slug === GENERAL_SLUG)
              throw badRequest("#general cannot be archived", "default_channel");
            await perms.assertCan(req, tx, "channel.archive", res);
            if (!conv.archivedAt) {
              const [row] = await tx
                .update(conversations)
                .set({ archivedAt: sql`now()` })
                .where(eq(conversations.id, conv.id))
                .returning();
              await core.audit.record(tx, {
                action: "channel.archived",
                resourceType: "conversation",
                resourceId: conv.id,
                sessionId: auth.sessionId,
                metadata: { name: conv.name },
              });
              await core.realtime.appendEvent(tx, convTopic(conv.id), EventTypes.conversationUpdated, {
                conversationId: conv.id,
                archivedAt: row?.archivedAt ? new Date(row.archivedAt).toISOString() : null,
              });
              await notifyListChanged(tx, deps, conv, EventTypes.conversationUpdated);
              if (conv.layout === "board")
                await notifyMiniAppBoards(tx, core.realtime, { kind: "access", channelId: conv.id });
            }
            return summaryOf(req, tx, conv.id);
          }),
      );

      app.post(
        "/channels/:id/read",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, body: MarkReadRequest, response: { 200: Ok } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const { conv } = await readableChannel(req, tx, await getChannel(tx, req.params.id));
            // greatest(...): a read never moves the cursor backwards (mark unread has its own route).
            await moveReadCursor(tx, authOf(req).userId, conv.id, { forward: req.body.seq });
            return { ok: true as const };
          }),
      );

      // ---------------------------------------------------------------- members
      app.get(
        "/channels/:id/members",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, response: { 200: ChannelMemberList } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const { conv } = await readableChannel(req, tx, await getChannel(tx, req.params.id));
            return { members: await listChannelMembers(tx, conv.id, await loadDirectory(tx)) };
          }),
      );

      app.post(
        "/channels/:id/members",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: {
            tags,
            params: IdParams,
            body: AddConversationMemberRequest,
            response: { 200: ChannelMemberList },
          },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const { conv, facts } = await readableChannel(req, tx, await getChannel(tx, req.params.id));
            if (conv.archivedAt) throw gone("This channel is archived", "channel_archived");
            await perms.assertCan(req, tx, "channel.members.add", channelResource(facts));
            const dir = await loadDirectory(tx);
            const target =
              req.body.kind === "agent" ? dir.agents.get(req.body.id) : dir.users.get(req.body.id);
            if (!target) throw notFound(req.body.kind === "agent" ? "Bot not found" : "Member not found");
            // A unit persona joins a channel only through someone who may see it (AGENT-01).
            if (isUnitPersona(target)) {
              await perms.assertCan(
                req,
                tx,
                "bot.read",
                agentResource(agentFactsOf(target), authOf(req).userId),
                {
                  hideAs404: true,
                },
              );
            }
            if (target.scope === "personal") {
              throw conflict("Personal bots only chat in their owner's private chat", "personal_bot_dm_only");
            }
            if (target.status === "disabled") throw badRequest("This bot is disabled", "agent_disabled");
            await addMember(tx, deps, conv, { kind: req.body.kind, id: req.body.id });
            return { members: await listChannelMembers(tx, conv.id, dir) };
          }),
      );

      app.delete(
        "/channels/:id/members/:kind/:memberId",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: MemberParams, response: { 200: ChannelMemberList } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const auth = authOf(req);
            const { conv, facts } = await readableChannel(req, tx, await getChannel(tx, req.params.id));
            // Self (leave), channel owner or admin: relations and role decided by the resolver.
            const self = req.params.kind === "user" && req.params.memberId === auth.userId;
            await perms.assertCan(req, tx, "channel.members.remove", channelMemberResource(facts, self));
            if (conv.slug === GENERAL_SLUG && req.params.kind === "user") {
              throw badRequest("Everyone stays in #general", "default_channel");
            }
            await removeMember(tx, deps, conv, { kind: req.params.kind, id: req.params.memberId });
            return { members: await listChannelMembers(tx, conv.id, await loadDirectory(tx)) };
          }),
      );

      // ---------------------------------------------------------------- messages
      app.get(
        "/conversations/:id/messages",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          // PageQueryFields: the one-cursor rule is checked below, after the readable check (hidden stays 404).
          schema: { tags, params: IdParams, querystring: PageQueryFields, response: { 200: MessagePage } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const { conv } = await readableChannel(
              req,
              tx,
              await getConversation(tx, req.params.id, MESSAGE_KINDS),
              "Conversation not found",
            );
            const q = req.query;
            if (pageCursorCount(q) > 1) {
              throw badRequest("Use at most one of before, after and around", "invalid_page_query");
            }
            // lastSeq first: anything committed after this read is replayed by the subscription.
            const lastSeq = await core.realtime.lastSeq(tx, convTopic(conv.id));
            const dir = await loadDirectory(tx);
            const me = authOf(req).userId;
            const decoratePage = async (list: Message[], rows: readonly MessageRow[]) => {
              const named = await withFileRefs(tx, core, me, await withOrigin(tx, core, me, list));
              return isPrivateBotChat(conv.kind)
                ? withContextRefs(tx, core, me, await withTurnModel(tx, await withBotQueue(tx, named)))
                : withWorkCards(tx, named, rows, me, readWorkCard);
            };
            if (q.around) {
              // Permalinks (CHAT-14): the anchor must belong to this conversation; a reply anchors on its root.
              const target = await getMessage(tx, q.around);
              if (!target || target.conversationId !== conv.id) throw notFound("Message not found");
              const anchor = target.threadId ? await getMessage(tx, target.threadId) : target;
              if (!anchor || anchor.conversationId !== conv.id) throw notFound("Message not found");
              const page = await listMessagesAround(
                tx,
                conv.id,
                dir,
                anchor,
                q.limit,
                me,
                perms,
                decoratePage,
              );
              return { ...page, threadRootId: target.threadId ? anchor.id : null, lastSeq };
            }
            if (q.after !== undefined) {
              const page = await listMessagesAfter(
                tx,
                conv.id,
                dir,
                q.after,
                q.limit,
                me,
                perms,
                decoratePage,
              );
              return { ...page, nextBefore: null, lastSeq };
            }
            const page = await listMessages(tx, conv.id, dir, q, me, perms, decoratePage);
            return { ...page, lastSeq };
          }),
      );

      app.post(
        "/conversations/:id/messages",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: {
            tags,
            params: IdParams,
            body: PostMessageRequest,
            response: { 200: Message, 202: TypedCompactAccepted },
          },
        },
        async (req, reply) => {
          // 07.25-29 (D-30): the question's file is decided before anything is written.
          if (req.body.sharedRef) await privatePerson(core, req);
          const file = await questionFile(req, req.body.fileRef);
          // 07.27-30 (D-32): a typed `/compact` in a bot conversation is agent-channel's compaction request (through the
          // bridge), decided in this transaction after the readable check; it posts nothing. Elsewhere it is text.
          const compact = isTypedCompact(req.body) ? core.chatAgent.compactCommand() : null;
          const outcome = await withQuestionFile(file, () =>
            core.db.withTenant(tenant(req), async (tx) => {
              const { conv, facts } = await readableChannel(
                req,
                tx,
                await getConversation(tx, req.params.id, MESSAGE_KINDS),
                "Conversation not found",
              );
              const accepted = compact ? await compact(tx, req, conv.id) : null;
              if (accepted) return { accepted };
              return {
                message: await postHumanMessageWith(req, tx, conv, facts, req.body, undefined, file, true),
              };
            }),
          );
          if ("accepted" in outcome)
            return reply.code(202).send(TypedCompactAccepted.parse(outcome.accepted));
          return posterView(req, file, outcome.message);
        },
      );

      // ---------------------------------------------------------------- direct conversations (D-03)
      app.get(
        "/dms",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, response: { 200: DmList } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const auth = authOf(req);
            const rows = await listDms(tx, auth.userId);
            // Membership is in the query; the resolver still decides each read (no second authority).
            const dms = await perms.filter(req, tx, rows, "channel.read", (r) =>
              channelResource({
                visibility: r.visibility,
                archived: r.archivedAt !== null,
                viewerRole: "member",
                kind: r.kind === "group" ? "group" : "dm",
              }),
            );
            return { dms, userSeq: await core.realtime.lastSeq(tx, `user:${auth.userId}`) };
          }),
      );

      /**
       * CHAT-04 (D-06): open a direct conversation with the given participants (the caller is implied and
       * removed from the list). One person → their DM; one bot → the bot DM (`bot.read` decided, personal bots
       * for their owner only); two or more → the group DM of exactly that set (≤ 9 with the caller, no personal
       * bots). Insert-or-get, so it answers the existing conversation when there is one.
       */
      app.post(
        "/dms",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, body: CreateDmRequestFields, response: { 200: DmSummary } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const auth = authOf(req);
            const seen = new Set<string>();
            const others = req.body.participants.filter((p) => {
              const key = `${p.kind}:${p.id.toLowerCase()}`;
              if (seen.has(key) || (p.kind === "user" && p.id.toLowerCase() === auth.userId)) return false;
              seen.add(key);
              return true;
            });
            if (others.length === 0) throw badRequest("You cannot message yourself", "cannot_dm_self");
            if (others.length > MAX_GROUP_PARTICIPANTS - 1) {
              throw badRequest(
                `A group can have at most ${MAX_GROUP_PARTICIPANTS} participants`,
                "too_many_participants",
              );
            }
            const dir = await loadDirectory(tx);
            for (const p of others) await checkParticipant(req, tx, dir, p, others.length > 1);
            let conv: ConversationRow;
            const only = others[0];
            if (others.length === 1 && only?.kind === "user") {
              ({ conv } = await ensureHumanDm(tx, deps, { userId: auth.userId, otherUserId: only.id }));
            } else if (others.length === 1 && only) {
              ({ conv } = await ensureDm(tx, deps, { agentId: only.id, userId: auth.userId }));
            } else {
              ({ conv } = await ensureGroup(tx, deps, {
                creatorId: auth.userId,
                members: others.map((p) => ({ kind: p.kind, id: p.id })),
              }));
            }
            // The caller reads what was opened (the resolver decides it, like every read).
            await readableChannel(req, tx, conv, "Conversation not found");
            const [summary] = await listDms(tx, auth.userId, { ids: [conv.id] });
            if (!summary) throw notFound("Conversation not found");
            return summary;
          }),
      );

      app.post(
        "/conversations/:id/read",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, body: MarkReadRequest, response: { 200: Ok } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const { conv } = await readableChannel(
              req,
              tx,
              await getConversation(tx, req.params.id, MESSAGE_KINDS),
              "Conversation not found",
            );
            // greatest(...): a read never moves the cursor backwards (mark unread has its own route).
            await moveReadCursor(tx, authOf(req).userId, conv.id, { forward: req.body.seq });
            return { ok: true as const };
          }),
      );

      /**
       * CHAT-09 (D-07, Pitfall 2): mark a conversation unread from one of its top-level messages. The caller's cursor
       * becomes exactly that message's seq - 1 (backwards included). Readable first (hidden = missing = 404); the
       * message must belong to it (otherwise 404, T-04-10-03); a thread reply is 400 `not_top_level`; only the
       * caller's own membership moves (T-04-10-02) and a non-member has none (400 `not_a_member`). Never un-reads a
       * notification; `conversation.read` tells the caller's other tabs and devices.
       */
      app.post(
        "/conversations/:id/unread",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, body: MarkUnreadRequest, response: { 200: Ok } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const { conv } = await readableChannel(
              req,
              tx,
              await getConversation(tx, req.params.id, MESSAGE_KINDS),
              "Conversation not found",
            );
            const message = await getMessage(tx, req.body.messageId);
            if (!message || message.conversationId !== conv.id) throw notFound("Message not found");
            if (message.threadId) {
              throw badRequest(
                "Mark a message of the conversation unread, not a thread reply",
                "not_top_level",
              );
            }
            const moved = await moveReadCursor(tx, authOf(req).userId, conv.id, {
              exact: Math.max(0, Number(message.seq) - 1),
            });
            if (!moved)
              throw badRequest("Join the conversation to keep track of what you read", "not_a_member");
            return { ok: true as const };
          }),
      );

      app.get(
        "/messages/:id/thread",
        {
          config: { authz: "user" },
          preHandler: requireUser,
          schema: { tags, params: IdParams, response: { 200: ThreadResponse } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const thread = await loadThread(tx, req.params.id);
            if (!thread) throw notFound("Thread not found");
            // Any conversation with messages, DMs and groups included (flat: a root with no replies); hidden =
            // missing = 404 (D-01).
            await readableChannel(
              req,
              tx,
              await getConversation(tx, thread.root.conversationId, MESSAGE_KINDS),
              "Thread not found",
            );
            const dir = await loadDirectory(tx);
            const participants =
              (await replyParticipantsFor(tx, [thread.root.id], dir)).get(thread.root.id) ?? [];
            const everyone = new Map<string, ReturnType<typeof authorOf>>();
            for (const r of [thread.root, ...thread.replies]) {
              const a = authorOf(dir, r.authorKind, r.authorId);
              everyone.set(`${a.kind}:${a.id}`, a);
            }
            const me = authOf(req).userId;
            // 07.23-20 (D-07, R8): origin names for this viewer, REST only; 07.25-29 (D-20): each question's file.
            const named = await withFileRefs(
              tx,
              core,
              me,
              await withOrigin(
                tx,
                core,
                me,
                await hydrateViewer(
                  tx,
                  [
                    toMessage(thread.root, dir, participants),
                    ...thread.replies.map((r) => toMessage(r, dir)),
                  ],
                  me,
                  dir,
                  perms,
                ),
              ),
            );
            const [root, ...replies] = await withWorkCards(
              tx,
              named,
              [thread.root, ...thread.replies],
              me,
              readWorkCard,
            );
            return {
              root: root ?? toMessage(thread.root, dir, participants),
              replies,
              participants: [...everyone.values()],
            };
          }),
      );

      // ---------------------------------------------------------------- message actions (CHAT-06)
      const routeCtx: ChatRouteCtx = { core, deps, access, perms };
      registerMessageActionRoutes(app, routeCtx);
      registerExportRoutes(app, routeCtx, storage);
      // ---------------------------------------------------------------- reactions (CHAT-07)
      registerReactionRoutes(app, routeCtx);
      // ---------------------------------------------------------------- pins (CHAT-13)
      registerPinRoutes(app, routeCtx);
      // ---------------------------------------------------------------- personal saves (CHAT-13)
      registerSaveRoutes(app, routeCtx);
      // ---------------------------------------------------------------- the Threads view (CHAT-02)
      registerThreadRoutes(app, routeCtx);
      // ---------------------------------------------------------------- Agent Cards (AGENT-04, P-11)
      registerCardActionRoutes(app, { ...routeCtx, postHumanMessageWith });
      // ---------------------------------------------------------------- board channels (Phase 07.1)
      registerBoardRoutes(app, { ...routeCtx, afterHumanPost });
      // ---------------------------------------------------------------- record templates (Phase 07.1, BOARD-06)
      registerRecordTemplateRoutes(app, routeCtx);
      // ---------------------------------------------------------------- agent chats (Phase 07.23, D-02)
      registerAgentChatRoutes(app, {
        ...routeCtx,
        postHumanMessageIn,
        moveReadCursor,
        questions: { questionFile, withQuestionFile, posterView },
        storage,
      });
      // ---------------------------------------------------------------- origin chip names (07.23-20, R8)
      registerOriginRoutes(app, { core, access });

      if (core.env.NODE_ENV === "test") registerChatTestRoutes(app, core);
    },
  };
}

export { scheduleChat } from "./agent-chat-list";
export { privateExportParent } from "./export-owned";
export { postReviewedMinutes, reviewedDestination, reviewedDestinations } from "./reviewed-minutes";
export { selectTransferSource } from "./transfer-source";
export {
  isWorkCardNotice,
  lockWorkCardRoot,
  postWorkCard,
  type WorkCardBinding,
  type WorkCardReader,
  type WorkCardReceipt,
  withWorkCards,
} from "./work-cards";
export { resolveWorkOrigin } from "./work-origin";
