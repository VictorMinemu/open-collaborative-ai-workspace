import {
  EventTypes,
  MAX_REACTIONS_PER_MESSAGE,
  Ok,
  ReactionParams,
  type ReactionSummary,
  type ReactionUpdatedEvent,
} from "@ocw/contracts";
import { messageReactions, messages, type Tx } from "@ocw/db";
import { and, asc, countDistinct, eq, inArray } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf, tenant } from "../../core";
import { conflict, gone, notFound } from "../../lib/errors";
import { channelResource, type PermissionService } from "../organization";
import type { ChatRouteCtx } from "./index";
import { MESSAGE_ACTION_KINDS } from "./readable-kinds";
import { type ChatDeps, channelFacts, convTopic, getConversation, type MessageRow } from "./service";

/**
 * Emoji reactions (CHAT-07). One row per (message, emoji, member); toggled with PUT/DELETE on the emoji path
 * segment (Fastify decodes the percent-encoding, the `Emoji` contract refuses anything that is not one emoji).
 * Every real change appends `reaction.updated` with the absolute count on `conv:<id>` (P-04: no viewer field);
 * pages hydrate `reactions` with `mine` per viewer through `reactionsFor`.
 */

const NOT_FOUND = "Message not found";
/** First reactors carried by a summary or an event (names resolve from the directory on the client). */
const MEMBERS_SHOWN = 20;

type MemberRef = ReactionSummary["members"][number];

/**
 * Reactions of `messageIds` as `viewerId` sees them: per message, emoji ordered by their first reaction, each with
 * its count, `mine`, and the first 20 reactors.
 */
export async function reactionsFor(
  tx: Tx,
  messageIds: string[],
  viewerId: string,
): Promise<Map<string, ReactionSummary[]>> {
  const out = new Map<string, ReactionSummary[]>();
  if (messageIds.length === 0) return out;
  const rows = await tx
    .select({
      messageId: messageReactions.messageId,
      emoji: messageReactions.emoji,
      memberKind: messageReactions.memberKind,
      memberId: messageReactions.memberId,
    })
    .from(messageReactions)
    .where(inArray(messageReactions.messageId, messageIds))
    .orderBy(asc(messageReactions.createdAt), asc(messageReactions.memberId));
  const byMessage = new Map<string, Map<string, ReactionSummary>>();
  for (const r of rows) {
    let emojis = byMessage.get(r.messageId);
    if (!emojis) {
      emojis = new Map();
      byMessage.set(r.messageId, emojis);
    }
    let s = emojis.get(r.emoji);
    if (!s) {
      s = { emoji: r.emoji, count: 0, mine: false, members: [] };
      emojis.set(r.emoji, s);
    }
    s.count += 1;
    if (r.memberKind === "user" && r.memberId === viewerId) s.mine = true;
    if (s.members.length < MEMBERS_SHOWN) s.members.push({ kind: r.memberKind, id: r.memberId });
  }
  for (const [id, emojis] of byMessage) out.set(id, [...emojis.values()]);
  return out;
}

/** Count and first reactors of one emoji on one message (the event's absolute state). */
async function emojiState(tx: Tx, messageId: string, emoji: string) {
  const rows = await tx
    .select({ kind: messageReactions.memberKind, id: messageReactions.memberId })
    .from(messageReactions)
    .where(and(eq(messageReactions.messageId, messageId), eq(messageReactions.emoji, emoji)))
    .orderBy(asc(messageReactions.createdAt), asc(messageReactions.memberId));
  const members: MemberRef[] = rows.slice(0, MEMBERS_SHOWN).map((r) => ({ kind: r.kind, id: r.id }));
  return { count: rows.length, members };
}

async function emit(
  tx: Tx,
  deps: ChatDeps,
  message: MessageRow,
  emoji: string,
  actor: MemberRef,
  added: boolean,
) {
  const ev: ReactionUpdatedEvent = {
    messageId: message.id,
    conversationId: message.conversationId,
    threadId: message.threadId,
    emoji,
    ...(await emojiState(tx, message.id, emoji)),
    actor,
    added,
  };
  await deps.realtime.appendEvent(tx, convTopic(message.conversationId), EventTypes.reactionUpdated, ev);
}

async function hasRoom(tx: Tx, message: MessageRow, emoji: string) {
  const [existing] = await tx
    .select({ emoji: messageReactions.emoji })
    .from(messageReactions)
    .where(and(eq(messageReactions.messageId, message.id), eq(messageReactions.emoji, emoji)))
    .limit(1);
  if (!existing) {
    // A new distinct emoji on this message: the cap applies (the row lock above serialises writers).
    const [d] = await tx
      .select({ n: countDistinct(messageReactions.emoji) })
      .from(messageReactions)
      .where(eq(messageReactions.messageId, message.id));
    if (Number(d?.n ?? 0) >= MAX_REACTIONS_PER_MESSAGE) {
      return false;
    }
  }
  return true;
}

async function addReaction(tx: Tx, deps: ChatDeps, message: MessageRow, emoji: string, actor: MemberRef) {
  const inserted = await tx
    .insert(messageReactions)
    .values({
      organizationId: message.organizationId,
      messageId: message.id,
      conversationId: message.conversationId,
      emoji,
      memberKind: actor.kind,
      memberId: actor.id,
    })
    .onConflictDoNothing()
    .returning({ emoji: messageReactions.emoji });
  if (inserted.length === 0) return false;
  await emit(tx, deps, message, emoji, actor, true);
  return true;
}

/** Only the person who originated the current turn can receive the reaction. Hold the same
 * message lock as the human route through the claim and the idempotent insert. */
export async function prepareAgentReaction(
  tx: Tx,
  deps: ChatDeps,
  perms: PermissionService,
  t: { agentId: string; userId: string; conversationId: string; messageId: string },
  emoji: string,
) {
  const [message] = await tx
    .select()
    .from(messages)
    .where(eq(messages.id, t.messageId))
    .limit(1)
    .for("update");
  if (
    !message ||
    message.deletedAt ||
    message.authorKind !== "user" ||
    message.authorId !== t.userId ||
    message.conversationId !== t.conversationId
  )
    return null;
  const conv = await getConversation(tx, t.conversationId, MESSAGE_ACTION_KINDS);
  if (!conv || conv.archivedAt || !(await hasRoom(tx, message, emoji))) return null;
  const agent = channelResource(await channelFacts(tx, conv, { kind: "agent", id: t.agentId }));
  const person = channelResource(await channelFacts(tx, conv, { kind: "user", id: t.userId }));
  const can = await perms.decide(
    tx,
    { kind: "agent", agentId: t.agentId, onBehalfOfUserId: t.userId },
    "channel.post",
    agent,
    person,
  );
  if (!can.allowed) return null;
  return async () => {
    await addReaction(tx, deps, message, emoji, { kind: "agent", id: t.agentId });
  };
}

export function registerReactionRoutes(app: App, ctx: ChatRouteCtx): void {
  const { core, deps, access, perms } = ctx;
  const tags = ["chat"];

  /**
   * The message, locked for the rest of the transaction, once the caller may react to it: readable (hidden =
   * missing = 404), not archived (410), `channel.post` decided by the resolver (member, not archived), not a
   * tombstone (409). An agent chat's owner reacts there like in the DM (07.23 D-02).
   */
  async function reactable(req: FastifyRequest, tx: Tx, id: string): Promise<MessageRow> {
    const [message] = await tx.select().from(messages).where(eq(messages.id, id)).limit(1).for("update");
    if (!message) throw notFound(NOT_FOUND);
    const { conv, facts } = await access.readable(req, tx, message.conversationId, {
      kinds: MESSAGE_ACTION_KINDS,
      notFoundMessage: NOT_FOUND,
    });
    if (conv.archivedAt) throw gone("This conversation is archived", "channel_archived");
    await perms.assertCan(req, tx, "channel.post", channelResource(facts));
    if (message.deletedAt) throw conflict("This message was deleted", "message_deleted");
    return message;
  }

  app.put(
    "/messages/:id/reactions/:emoji",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: ReactionParams, response: { 200: Ok } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const me = authOf(req).userId;
        const { emoji } = req.params;
        const message = await reactable(req, tx, req.params.id);
        if (!(await hasRoom(tx, message, emoji)))
          throw conflict(
            `A message can have at most ${MAX_REACTIONS_PER_MESSAGE} different reactions`,
            "too_many_reactions",
          );
        const added = await addReaction(tx, deps, message, emoji, { kind: "user", id: me });
        if (added && emoji === "👎" && message.authorKind === "agent" && message.authorId)
          await core.chatAgent.observeNegativeAgentReaction(tx, message.id, message.authorId);
        return { ok: true as const };
      }),
  );

  app.delete(
    "/messages/:id/reactions/:emoji",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: { tags, params: ReactionParams, response: { 200: Ok } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const me = authOf(req).userId;
        const { emoji } = req.params;
        const message = await reactable(req, tx, req.params.id);
        const removed = await tx
          .delete(messageReactions)
          .where(
            and(
              eq(messageReactions.messageId, message.id),
              eq(messageReactions.emoji, emoji),
              eq(messageReactions.memberKind, "user"),
              eq(messageReactions.memberId, me),
            ),
          )
          .returning({ emoji: messageReactions.emoji });
        if (removed.length > 0) await emit(tx, deps, message, emoji, { kind: "user", id: me }, false);
        return { ok: true as const };
      }),
  );
}
