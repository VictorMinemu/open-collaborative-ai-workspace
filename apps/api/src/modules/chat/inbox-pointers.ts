import {
  agentColorOf,
  type InboxAgent,
  type InboxPointer,
  type InboxWhere,
  isAgentCardRoute,
  isDirectKind,
} from "@ocw/contracts";
import { agentChats, agents, conversationMembers, conversations, messages, type Tx } from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { ConversationAccess } from "./access";
import { READABLE_KINDS } from "./readable-kinds";

/** The longest name an `InboxWhere` / `InboxAgent` carries (the contract's bounds). */
const WHERE_NAME_MAX = 200;
const AGENT_NAME_MAX = 80;

type ConversationKind = (typeof conversations.$inferSelect)["kind"];

interface CardRow {
  messageId: string;
  threadId: string | null;
  conversationId: string;
  kind: ConversationKind;
  name: string | null;
  parentId: string | null;
  rootMessageId: string | null;
  /** The agent chat's title (07.23): set for every agent chat, a personal agent's first chat (its DM) included. */
  chatTitle: string | null;
}

/**
 * Phase 07.24 (D-02, D-04, D-36; UI-SPEC § 3.2): "Go to message" for the Approvals inbox. For each card message among
 * `cardMessageIds`, a pointer to it, ONLY when `viewerUserId` can read the conversation it sits in (the readable set,
 * `access.readableIds`, every readable kind, archived conversations excluded). A card in a conversation the viewer
 * cannot read, a deleted card, another organization's card (RLS) or an unknown id gets no entry: the caller lists the
 * item without a pointer and says nothing about where it was raised.
 *
 * Each route has the shape the web app's permalinks have (`messageRouteOf` in `tool-approval/kind.ts`,
 * `apps/web/lib/permalink.ts`) and is returned only when `isAgentCardRoute` accepts it (a route it refuses = no
 * pointer). One call per inbox read, with every card id at once.
 */
export async function pointersFor(
  tx: Tx,
  access: Pick<ConversationAccess, "readableIds">,
  viewerUserId: string,
  cardMessageIds: readonly string[],
): Promise<Map<string, InboxPointer>> {
  const out = new Map<string, InboxPointer>();
  const ids = [...new Set(cardMessageIds)];
  if (ids.length === 0) return out;
  const cards: CardRow[] = await tx
    .select({
      messageId: messages.id,
      threadId: messages.threadId,
      conversationId: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      parentId: conversations.parentConversationId,
      rootMessageId: conversations.rootMessageId,
      chatTitle: agentChats.title,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    // RLS keeps an agent chat's row for its owner, the only person who reads that chat.
    .leftJoin(agentChats, eq(agentChats.conversationId, conversations.id))
    .where(and(inArray(messages.id, ids), isNull(messages.deletedAt)));
  if (cards.length === 0) return out;

  const readable = new Set(await access.readableIds(tx, viewerUserId, { kinds: READABLE_KINDS }));
  // A thread conversation is read through its channel (the readable set holds the parent, never the thread).
  const judged = (c: CardRow) => (c.kind === "thread" ? c.parentId : c.conversationId);
  const visible = cards.filter((c) => {
    const id = judged(c);
    return id !== null && readable.has(id);
  });
  if (visible.length === 0) return out;

  const parentNames = await namesOf(
    tx,
    visible.flatMap((c) => (c.kind === "thread" && c.parentId ? [c.parentId] : [])),
  );
  const dmAgents = await dmAgentNames(
    tx,
    visible.flatMap((c) => (c.kind === "dm" && c.chatTitle === null ? [c.conversationId] : [])),
  );

  for (const c of visible) {
    const target = targetOf(c, parentNames, dmAgents);
    if (target && isAgentCardRoute(target.route)) {
      out.set(c.messageId, {
        conversationId: target.conversationId,
        cardMessageId: c.messageId,
        route: target.route,
        where: target.where,
      });
    }
  }
  return out;
}

/**
 * ADR-0156: which of `conversationIds` are chats with their agent that the viewer archived. What waits in them is put
 * away with them: nothing is decided, and restoring the chat (or anything new in it) brings it back.
 */
export async function archivedChatsOf(
  tx: Tx,
  viewerUserId: string,
  conversationIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(conversationIds)];
  if (ids.length === 0) return new Set();
  const rows = await tx
    .select({ id: agentChats.conversationId })
    .from(agentChats)
    .where(
      and(
        inArray(agentChats.conversationId, ids),
        eq(agentChats.ownerUserId, viewerUserId),
        isNotNull(agentChats.archivedAt),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/** The conversation a pointer opens (a thread's channel), its route and the "in «…»" line; null when none fits. */
function targetOf(
  c: CardRow,
  parentNames: ReadonlyMap<string, string | null>,
  dmAgents: ReadonlyMap<string, string>,
): { conversationId: string; route: string; where: InboxWhere } | null {
  const m = c.messageId;
  // A personal agent's chats, its first one (still a `dm`) included, are named by their title (UI-SPEC § 3.2).
  if (c.chatTitle !== null && (c.kind === "agent_chat" || c.kind === "dm")) {
    // The Agent section's own permalink when the card-route rule admits it; else the DM permalink, which the web
    // forwards to the Agent section (07.23-25, `legacyDmRedirect`).
    const own = `/agent/c/${c.conversationId}?m=${m}`;
    return {
      conversationId: c.conversationId,
      route: isAgentCardRoute(own) ? own : `/chat/dm/${c.conversationId}?m=${m}`,
      where: { kind: "agent_chat", name: whereName(c.chatTitle) },
    };
  }
  switch (c.kind) {
    case "channel":
      // The card's thread (its own, when it is a top-level card): where its replies and decisions are.
      return {
        conversationId: c.conversationId,
        route: `/chat/${c.conversationId}?thread=${c.threadId ?? m}&m=${m}`,
        where: { kind: c.threadId ? "thread" : "channel", name: whereName(c.name) },
      };
    case "thread":
      if (!c.parentId || !c.rootMessageId) return null;
      return {
        conversationId: c.parentId,
        route: `/chat/${c.parentId}?thread=${c.rootMessageId}&m=${m}`,
        where: { kind: "thread", name: whereName(parentNames.get(c.parentId) ?? null) },
      };
    case "ai_chat":
      return {
        conversationId: c.conversationId,
        route: `/chat/ai/${c.conversationId}`,
        where: { kind: "ai_chat", name: null },
      };
    case "agent_chat":
      // An agent chat whose row the viewer does not see is not theirs (owner only, RLS): no pointer.
      return null;
    default:
      if (!isDirectKind(c.kind)) return null;
      return {
        conversationId: c.conversationId,
        route: `/chat/dm/${c.conversationId}?m=${m}`,
        // A team bot's DM: "in your DM with {Agent}"; a group DM names nobody.
        where:
          c.kind === "group"
            ? { kind: "group", name: null }
            : { kind: "dm", name: whereName(dmAgents.get(c.conversationId) ?? null) },
      };
  }
}

function whereName(name: string | null): string | null {
  const trimmed = name?.trim().slice(0, WHERE_NAME_MAX).trim();
  return trimmed ? trimmed : null;
}

async function namesOf(tx: Tx, ids: readonly string[]): Promise<Map<string, string | null>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: conversations.id, name: conversations.name })
    .from(conversations)
    .where(inArray(conversations.id, [...new Set(ids)]));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** The bot each DM is with (a DM that holds no bot is absent): the name the "in your DM with {Agent}" line shows. */
async function dmAgentNames(tx: Tx, dmIds: readonly string[]): Promise<Map<string, string>> {
  if (dmIds.length === 0) return new Map();
  const rows = await tx
    .select({ conversationId: conversationMembers.conversationId, name: agents.name })
    .from(conversationMembers)
    .innerJoin(agents, eq(agents.id, conversationMembers.memberId))
    .where(
      and(
        inArray(conversationMembers.conversationId, [...new Set(dmIds)]),
        eq(conversationMembers.memberKind, "agent"),
      ),
    );
  return new Map(rows.map((r) => [r.conversationId, r.name]));
}

/**
 * Phase 07.24 (UI-SPEC § 3.2): the agents that asked the viewer's questions, as the inbox names them (`InboxAgent`):
 * a colour for personal agents only (team bots carry no dot). Agents of another organization are absent (RLS).
 */
export async function inboxAgentsOf(tx: Tx, agentIds: readonly string[]): Promise<Map<string, InboxAgent>> {
  if (agentIds.length === 0) return new Map();
  const rows = await tx
    .select({ id: agents.id, name: agents.name, color: agents.color, scope: agents.scope })
    .from(agents)
    .where(inArray(agents.id, [...new Set(agentIds)]));
  const out = new Map<string, InboxAgent>();
  for (const r of rows) {
    const personal = r.scope === "personal";
    out.set(r.id, {
      id: r.id,
      name: r.name.trim().slice(0, AGENT_NAME_MAX).trim() || "Agent",
      color: personal ? agentColorOf(r) : null,
      personal,
    });
  }
  return out;
}
