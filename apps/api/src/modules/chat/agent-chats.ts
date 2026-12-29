import { randomUUID } from "node:crypto";
import {
  AGENT_CHAT_TITLE_MAX,
  AgentChatEmojiKey,
  type AgentChatOriginKind,
  type AgentChatSummary,
  type AgentChatTitleSource,
  type AgentChatUpdatedEvent,
  EventTypes,
  normalizeSessionTitle,
} from "@ocw/contracts";
import { agentChats, agents, conversationMembers, conversations, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { ChatEvents } from "../../lib/chat-events";
import { notFound } from "../../lib/errors";
import { type ChatDeps, iso } from "./service";

/**
 * Phase 07.23 (D-02, AGS-02; ADR-0059): a person's several chats with one of their personal agents. Each chat is a
 * conversation of kind `agent_chat` (its owner and its agent, private, flat) plus its row in `agent_chats` (title, emoji,
 * origin, the owner's archive, last activity). The agent's original DM stays `kind = 'dm'` and has a row too (its first
 * chat), so everything here that is keyed by the row works on the DM as well.
 *
 * The database keeps an agent chat its owner's alone (plan 03: the owner backstops on `agent_chats` and on the
 * conversation, the member and agent guards), so every write here runs as the owner or user-less.
 */

export type AgentChatRow = typeof agentChats.$inferSelect;

/** The title of the agent's first chat (its DM, R6). */
export const FIRST_CHAT_TITLE = "First chat";
/** Shown while nothing better is known (the AI chat default, `ai-chat/dto.ts` `DEFAULT_CHAT_TITLE`). */
const DEFAULT_TITLE = "New chat";
/** ADR-0014 fallback when the shape rule cannot hold: the first line cut to 32 characters on a word boundary. */
const FALLBACK_MAX = 32;

/**
 * The title a person-started chat starts with (`title_source = 'pending'` until the titler answers, D-04): the first
 * message's first non-empty line in the ADR-0014 shape when possible. A local copy of `heuristicTitle`
 * (`ai-chat/titles.ts:48`): the ai-chat module imports the chat module, so importing it back would cycle.
 */
export function heuristicChatTitle(firstMessage: string): string {
  const normalized = normalizeSessionTitle(firstMessage);
  if (normalized) return normalized.slice(0, AGENT_CHAT_TITLE_MAX);
  const line = (firstMessage.split(/\r?\n/u).find((l) => l.trim().length > 0) ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!line) return DEFAULT_TITLE;
  if (line.length <= FALLBACK_MAX) return line;
  const cut = line.slice(0, FALLBACK_MAX);
  const space = cut.lastIndexOf(" ");
  return (space > 0 ? cut.slice(0, space) : cut).trim();
}

/** A title as stored: trimmed, whitespace folded, 1-80 characters (`agent_chats_title_check`). */
function storedTitle(title: string): string {
  const t = title.replace(/\s+/gu, " ").trim().slice(0, AGENT_CHAT_TITLE_MAX).trim();
  return t.length > 0 ? t : DEFAULT_TITLE;
}

export interface CreateAgentChatInput {
  agentId: string;
  ownerUserId: string;
  title: string;
  titleSource: AgentChatTitleSource;
  emoji: AgentChatEmojiKey;
  /** How the chat starts (`dm` is reserved for the agent's DM, whose row `ensureDm` writes). */
  originKind: Exclude<AgentChatOriginKind, "dm">;
  /** The opening turn's event id (`chat_open`), the automation id (`automation`) or the import id (`import`, required). */
  originRef?: string | null;
  /** D-03: a bot-opened chat's idempotency key; the same key for the same agent returns the same chat. */
  openKey?: string | null;
  /** D-14: the opening turn had read outside content. An `import` chat is tainted whatever this says (07.26 D-52). */
  tainted?: boolean;
}

/**
 * A new agent chat between `ownerUserId` and their live personal agent `agentId`, in the caller's transaction (D-02).
 * The transaction runs as the owner or user-less (a job, the cell); anyone else is a programming error. A missing,
 * deleted or someone else's agent, or a team bot, is 404 `agent_not_found` (callers that answer people decide their own
 * refusals first). With `openKey`, a chat already opened with that key is returned (`created: false`); concurrent
 * opens with one key serialise on a transaction lock.
 *
 * Order (plan 03): the conversation with a pre-generated id and no RETURNING (its owner backstop hides it until its chat
 * row exists), then the `agent_chats` row, then the two members (the member guard admits only the row's owner and
 * agent). Audited `agent_chat.created` with ids only.
 */
export async function createAgentChat(
  tx: Tx,
  deps: ChatDeps,
  input: CreateAgentChatInput,
): Promise<{ conversationId: string; created: boolean }> {
  const ctx = tenantOf(tx);
  if (ctx.userId && ctx.userId !== input.ownerUserId) {
    throw new Error("an agent chat is created by its owner or a user-less transaction");
  }
  // 07.26 (D-52): an import's chat names its import and is always tainted (its turns read outside content).
  const importChat = input.originKind === "import";
  if (importChat && !input.originRef) throw new Error("an import chat needs its import as originRef");
  const [agent] = await tx
    .select({ scope: agents.scope, ownerUserId: agents.ownerUserId, deletedAt: agents.deletedAt })
    .from(agents)
    .where(eq(agents.id, input.agentId))
    .limit(1);
  if (
    !agent ||
    agent.deletedAt !== null ||
    agent.scope !== "personal" ||
    agent.ownerUserId !== input.ownerUserId
  ) {
    throw notFound("Agent not found", "agent_not_found");
  }
  const openKey = input.openKey ?? null;
  if (openKey !== null) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`agent_chat_open:${ctx.organizationId}:${input.agentId}:${openKey}`}, 0))`,
    );
    const [existing] = await tx
      .select({ conversationId: agentChats.conversationId })
      .from(agentChats)
      .where(and(eq(agentChats.agentId, input.agentId), eq(agentChats.openKey, openKey)))
      .limit(1);
    if (existing) return { conversationId: existing.conversationId, created: false };
  }

  const conversationId = randomUUID();
  await tx.insert(conversations).values({
    id: conversationId,
    organizationId: ctx.organizationId,
    kind: "agent_chat",
    name: null,
    visibility: "private",
    layout: "text",
    createdBy: input.ownerUserId,
  });
  await tx.insert(agentChats).values({
    conversationId,
    organizationId: ctx.organizationId,
    agentId: input.agentId,
    ownerUserId: input.ownerUserId,
    title: storedTitle(input.title),
    titleSource: input.titleSource,
    emoji: input.emoji,
    originKind: input.originKind,
    originRef: input.originRef ?? null,
    openKey,
    tainted: importChat || input.tainted === true,
  });
  // The owner first (the DM shape: the human `owner`, the bot a plain member).
  await tx.insert(conversationMembers).values([
    {
      conversationId,
      organizationId: ctx.organizationId,
      memberKind: "user",
      memberId: input.ownerUserId,
      role: "owner",
      joinedAt: sql`now()`,
    },
    {
      conversationId,
      organizationId: ctx.organizationId,
      memberKind: "agent",
      memberId: input.agentId,
      role: "member",
      joinedAt: sql`now() + interval '1 microsecond'`,
    },
  ]);
  await deps.audit.record(tx, {
    action: "agent_chat.created",
    resourceType: "conversation",
    resourceId: conversationId,
    agentId: input.agentId,
    metadata: { conversationId, agentId: input.agentId, originKind: input.originKind },
  });
  return { conversationId, created: true };
}

/**
 * The first-chat row of a personal agent's DM (R6), written by `ensureDm` when it creates the DM of a personal agent with
 * its owner (plan 03's backfill covers the DMs that existed before the migration). Only as the owner or user-less (the
 * owner backstop); a repeated call changes nothing. Its title waits for the titler (`pending`, D-04) like a chat the
 * person starts: their first post in the DM names it; until then it shows "First chat".
 */
export async function insertFirstChat(
  tx: Tx,
  p: { conversationId: string; agentId: string; ownerUserId: string },
): Promise<void> {
  await tx
    .insert(agentChats)
    .values({
      conversationId: p.conversationId,
      organizationId: tenantOf(tx).organizationId,
      agentId: p.agentId,
      ownerUserId: p.ownerUserId,
      title: FIRST_CHAT_TITLE,
      titleSource: "pending",
      emoji: "chat",
      originKind: "dm",
    })
    .onConflictDoNothing({ target: agentChats.conversationId });
}

/** The chat row of `conversationId` (an agent chat or a personal agent's DM) as this transaction sees it, or null. */
export async function agentChatOf(tx: Tx, conversationId: string): Promise<AgentChatRow | null> {
  const [row] = await tx
    .select()
    .from(agentChats)
    .where(eq(agentChats.conversationId, conversationId))
    .limit(1);
  return row ?? null;
}

/**
 * A new message in a chat (a person's post or the agent's): the chat's last activity moves to that message's time
 * (never backwards), the owner's archive is cleared (a new message brings the chat back, D-05), and the owner's other
 * tabs and devices hear `agent_chat.updated` (ids only, Pitfall 10) through `user:<owner>`, delivered once the
 * transaction commits. A conversation without a chat row (a channel, a person's DM, a team bot's DM) is left alone.
 * `by` says who wrote it. The owner's post in a chat whose title is still `pending` (D-04: a chat they started, or the
 * DM) tells the titler through `chatEvents.agentChatTitlePending`; it runs after the commit (ai-chat
 * `agent-chat-titles.ts`) and names the chat from what the person wrote, without waiting for the agent.
 */
export async function touchAgentChat(
  tx: Tx,
  deps: Pick<ChatDeps, "realtime"> & { chatEvents?: Pick<ChatEvents, "agentChatTitlePending"> },
  p: { conversationId: string; by: "user" | "agent"; messageId: string },
): Promise<void> {
  const [row] = await tx
    .update(agentChats)
    .set({
      lastActivityAt: sql`greatest(${agentChats.lastActivityAt}, coalesce((select m.created_at from app.messages m where m.id = ${p.messageId}::uuid), now()))`,
      archivedAt: null,
      // ADR-0156: a title job that died with its process is taken up by the sweep.
      ...(p.by === "user"
        ? {
            titleRetryAt: sql`case when ${agentChats.titleSource} = 'pending' then now() + interval '10 minutes' else ${agentChats.titleRetryAt} end`,
          }
        : {}),
    })
    .where(eq(agentChats.conversationId, p.conversationId))
    .returning({
      agentId: agentChats.agentId,
      ownerUserId: agentChats.ownerUserId,
      titleSource: agentChats.titleSource,
    });
  if (!row) return;
  const ev: AgentChatUpdatedEvent = { conversationId: p.conversationId, agentId: row.agentId };
  await deps.realtime.appendEvent(tx, `user:${row.ownerUserId}`, EventTypes.agentChatUpdated, ev);
  if (p.by === "user" && row.titleSource === "pending") {
    await deps.chatEvents?.agentChatTitlePending(tx, {
      organizationId: tenantOf(tx).organizationId,
      conversationId: p.conversationId,
      agentId: row.agentId,
      ownerUserId: row.ownerUserId,
    });
  }
}

/**
 * Something about the chat of `conversationId` changed that its list row shows (a turn of its agent ended, D-05, D-09):
 * the owner's other tabs and devices hear `agent_chat.updated` (ids only) through `user:<owner>`, delivered once the
 * transaction commits. A conversation without a chat row (a channel, a person's DM, a team bot's DM) is left alone
 * (false). Runs as the owner or user-less (the owner backstop).
 */
export async function announceAgentChat(
  tx: Tx,
  deps: Pick<ChatDeps, "realtime">,
  conversationId: string,
): Promise<boolean> {
  const row = await agentChatOf(tx, conversationId);
  if (!row) return false;
  const ev: AgentChatUpdatedEvent = { conversationId, agentId: row.agentId };
  await deps.realtime.appendEvent(tx, `user:${row.ownerUserId}`, EventTypes.agentChatUpdated, ev);
  return true;
}

/**
 * For each of `ownerUserId`'s personal agents with chats, how many of the owner's non-archived chats with it (its DM
 * included) hold something the owner has not read: a live top-level message after the owner's read cursor that is not
 * their own and not a system line (the unread math of `unreadCountsFor` / `listDms`). An agent with chats but nothing
 * unread answers 0; an agent without chat rows is absent.
 */
export async function unreadAgentChatCounts(tx: Tx, ownerUserId: string): Promise<Map<string, number>> {
  const res = await tx.execute(sql`
    select ac.agent_id as agent_id,
      count(*) filter (where exists (
        select 1 from app.messages m
        where m.organization_id = ac.organization_id and m.conversation_id = ac.conversation_id
          and m.thread_id is null and m.deleted_at is null and m.seq > cm.last_read_seq
          and not (m.author_kind = 'user' and m.author_id = ${ownerUserId}::uuid)
          and m.author_kind <> 'system'
      ))::int as unread
    from app.agent_chats ac
    join app.conversation_members cm
      on cm.organization_id = ac.organization_id and cm.conversation_id = ac.conversation_id
     and cm.member_kind = 'user' and cm.member_id = ac.owner_user_id
    where ac.owner_user_id = ${ownerUserId}::uuid and ac.archived_at is null
    group by ac.agent_id`);
  const out = new Map<string, number>();
  for (const r of res.rows as Array<{ agent_id: string; unread: number }>) {
    out.set(r.agent_id, Number(r.unread));
  }
  return out;
}

/** D-14, ADR-0157: outside content was posted in the chat, so every later turn there starts tainted. Never undone. */
export async function markChatTainted(tx: Tx, conversationId: string): Promise<void> {
  await tx.update(agentChats).set({ tainted: true }).where(eq(agentChats.conversationId, conversationId));
}

/**
 * One chat as its owner sees it in the list (R3). `pinnedAt`, `unread` and `running` are the viewer's and the moment's
 * (the caller knows them); the rest comes from the row.
 */
export function agentChatSummary(
  row: AgentChatRow,
  viewer: { pinnedAt: string | null; unread: boolean; running: boolean },
): AgentChatSummary {
  const emoji = AgentChatEmojiKey.safeParse(row.emoji);
  return {
    id: row.conversationId,
    agentId: row.agentId,
    title: row.title,
    titleSource: row.titleSource,
    emoji: emoji.success ? emoji.data : "chat",
    pinnedAt: viewer.pinnedAt,
    ...(!row.archivedAt && ["dm", "human", "chat_open"].includes(row.originKind)
      ? { canTransfer: true as const }
      : {}),
    archived: row.archivedAt !== null,
    lastActivityAt: iso(row.lastActivityAt),
    unread: viewer.unread,
    running: viewer.running,
    openedByAgent: row.originKind === "chat_open" || row.originKind === "automation",
    isFirstChat: row.originKind === "dm",
    ...(row.originKind === "human" && row.tainted && row.openKey?.startsWith("coordination:")
      ? { privateBrief: true as const }
      : {}),
  };
}
