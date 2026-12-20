import { type AgentReactionSignal, PRIVATE_BOT_CHAT_KINDS } from "@ocw/contracts";
import {
  agents,
  conversationMembers,
  conversations,
  messageReactions,
  messages,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, gte, inArray, isNull, ne, notExists, sql } from "drizzle-orm";
import { channelResource, decidePermission, loadPrincipalFacts, loadRules } from "../organization";
import { channelFacts } from "./service";

const thumbs = ["👍", "👎"];
const fields = {
  messageId: messageReactions.messageId,
  emoji: messageReactions.emoji,
  at: messageReactions.createdAt,
};
const signal = (r: { messageId: string; emoji: string; at: string }): AgentReactionSignal => ({
  messageId: r.messageId,
  direction: r.emoji === "👍" ? "up" : "down",
  reactedAt: new Date(r.at).toISOString(),
});

/** Same asking human and bot, restricted to the conversation history the turn already reads. No
 * separate delivery and no additional text, author, actor or membership data. Removed reactions vanish. */
export async function reactionSignalsInHistory(
  tx: Tx,
  p: { userId: string; agentId: string; messageIds: readonly string[] },
): Promise<AgentReactionSignal[]> {
  if (!p.messageIds.length) return [];
  const rows = await tx
    .select(fields)
    .from(messageReactions)
    .innerJoin(messages, eq(messages.id, messageReactions.messageId))
    .where(
      and(
        inArray(messages.id, [...p.messageIds]),
        eq(messages.authorKind, "agent"),
        eq(messages.authorId, p.agentId),
        isNull(messages.deletedAt),
        eq(messageReactions.memberKind, "user"),
        eq(messageReactions.memberId, p.userId),
        inArray(messageReactions.emoji, thumbs),
      ),
    )
    .orderBy(desc(messageReactions.createdAt), desc(messageReactions.messageId))
    .limit(12);
  return rows.map(signal);
}

/** 07.29 reads private feedback through this interface only. Never return a shared conversation's
 * signals, a reaction by a bot or somebody else's reactions to a personal bot. No implied skill edit. */
export async function ownerReactionSignals(
  tx: Tx,
  p: { agentId: string; userId: string; since: Date; limit?: number },
): Promise<AgentReactionSignal[]> {
  if (tenantOf(tx).userId !== p.userId || !Number.isFinite(p.since.getTime())) return [];
  const limit = Number.isSafeInteger(p.limit) ? Math.min(100, Math.max(0, p.limit ?? 0)) : 50;
  if (!limit) return [];
  const rows = await tx
    .select({ ...fields, conv: conversations })
    .from(messageReactions)
    .innerJoin(messages, eq(messages.id, messageReactions.messageId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(agents, eq(agents.id, messages.authorId))
    .where(
      and(
        eq(agents.id, p.agentId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, p.userId),
        isNull(agents.deletedAt),
        ne(agents.status, "disabled"),
        eq(messages.authorKind, "agent"),
        isNull(messages.deletedAt),
        isNull(conversations.archivedAt),
        inArray(conversations.kind, [...PRIVATE_BOT_CHAT_KINDS]),
        eq(messageReactions.memberKind, "user"),
        eq(messageReactions.memberId, p.userId),
        inArray(messageReactions.emoji, thumbs),
        gte(messageReactions.createdAt, p.since.toISOString()),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(conversationMembers)
            .where(
              and(
                eq(conversationMembers.conversationId, conversations.id),
                eq(conversationMembers.memberKind, "user"),
                ne(conversationMembers.memberId, p.userId),
              ),
            ),
        ),
      ),
    )
    .orderBy(desc(messageReactions.createdAt), desc(messageReactions.messageId))
    .limit(limit);
  if (!rows.length) return [];
  const principal = await loadPrincipalFacts(tx, { kind: "user", userId: p.userId });
  const rules = await loadRules(tx);
  const access = new Map<string, boolean>();
  const out: AgentReactionSignal[] = [];
  for (const r of rows) {
    if (!access.has(r.conv.id)) {
      const facts = await channelFacts(tx, r.conv, { kind: "user", id: p.userId });
      access.set(
        r.conv.id,
        decidePermission(principal, channelResource(facts), rules, "channel.read").allowed,
      );
    }
    if (access.get(r.conv.id)) out.push(signal(r));
  }
  return out;
}
