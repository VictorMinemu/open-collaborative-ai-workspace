import { AGENT_CHAT_PAGE_SIZE, type AgentChatListResponse, type AgentChatSummary } from "@ocw/contracts";
import { agentChats, agents, conversationMembers, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { badRequest, notFound } from "../../lib/errors";
import type { ConversationAccess, ReadableKind } from "./access";
import { type AgentChatRow, agentChatSummary } from "./agent-chats";

/**
 * Phase 07.23 (D-02, D-04, D-05, R3, R6, R9, R16; AGS-03, AGS-04): the chat list of a person's personal agent and its
 * management. The owner lists their chats with one agent (the agent's DM included as its first chat), reads one,
 * renames it (the owner's title always wins), picks its emoji, pins it, archives it and marks every chat read.
 *
 * Who decides: every read passes the resolver's `channel.read` through the one readable set (`access.readableIds` for
 * the list, `access.readable` in the routes for one chat); on top of that a chat is listed and changed only for its
 * owner (`agent_chats.owner_user_id`, also the database's owner backstop). The routes answer 404 for everyone else.
 *
 * No audit rows: renaming, re-emojiing, pinning, archiving and reading are the owner organising their own private list.
 * They change no access, no content and no permission, so they are not the sensitive actions principle 12 covers
 * (T-07.23-10-05, accepted). Every change still tells the owner's other tabs and devices (`agent_chat.updated`, ids
 * only).
 */

/** The conversations a chat row can belong to: the agent's DM (its first chat) and the agent chats. */
const CHAT_KINDS: readonly ReadableKind[] = ["dm", "agent_chat"];

/** Opaque keyset cursor of the list: (last activity with microseconds, conversation id), newest first. */
const ListCursor = z.object({ t: z.string().min(1).max(64), i: z.uuid() });
type ListCursor = z.infer<typeof ListCursor>;
const encodeCursor = (c: ListCursor) => Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
function decodeCursor(raw: string): ListCursor {
  try {
    const parsed = ListCursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    if (Number.isNaN(Date.parse(parsed.t))) throw new Error("bad time");
    return parsed;
  } catch {
    throw badRequest("Invalid cursor", "invalid_cursor");
  }
}

/**
 * The list rows (R3) of `rows`, chats of `ownerUserId`'s already decided readable for them, in the same order: the
 * owner's pin (`conversation_members.pinned_at`) and unread state (a live top-level message after their read cursor
 * that is not their own and not a system line, the math of `unreadAgentChatCounts` / `listDms`) in one query, and
 * whether a bot turn is running in the chat. Search (plan 12) builds its result rows with it.
 */
export async function agentChatSummaries(
  tx: Tx,
  ownerUserId: string,
  rows: readonly AgentChatRow[],
): Promise<AgentChatSummary[]> {
  if (rows.length === 0) return [];
  const ids = sql.join(
    rows.map((r) => sql`${r.conversationId}::uuid`),
    sql`, `,
  );
  const res = await tx.execute(sql`
    select cm.conversation_id as id, cm.pinned_at as pinned_at,
      exists (
        select 1 from app.messages m
        where m.organization_id = cm.organization_id and m.conversation_id = cm.conversation_id
          and m.thread_id is null and m.deleted_at is null and m.seq > cm.last_read_seq
          and not (m.author_kind = 'user' and m.author_id = ${ownerUserId}::uuid)
          and m.author_kind <> 'system'
      ) as unread
    from app.conversation_members cm
    where cm.member_kind = 'user' and cm.member_id = ${ownerUserId}::uuid and cm.conversation_id in (${ids})`);
  const viewer = new Map<string, { pinnedAt: string | null; unread: boolean }>();
  for (const r of res.rows as Array<{ id: string; pinned_at: Date | string | null; unread: boolean }>) {
    viewer.set(r.id, {
      pinnedAt: r.pinned_at === null ? null : new Date(r.pinned_at).toISOString(),
      unread: r.unread === true,
    });
  }
  return rows.map((row) => {
    const v = viewer.get(row.conversationId);
    return agentChatSummary(row, {
      pinnedAt: v?.pinnedAt ?? null,
      unread: v?.unread ?? false,
      running: false,
    });
  });
}

/**
 * `GET /agents/:id/chats` (D-05, R3, R6): `ownerUserId`'s chats with their personal agent `agentId` (the caller decided
 * that the agent is theirs), the DM included as its first chat. Not archived: the pinned chats in full in `pinned`,
 * newest pin first (first page only), then the others newest activity first, in keyset pages of
 * `AGENT_CHAT_PAGE_SIZE`. `archived`: only the archived chats, pinned or not, in `chats`. A chat is a candidate only
 * when the resolver lets its owner read it (`access.readableIds`, the system's archive of a DM included: only the
 * owner's archive hides a chat).
 */
export async function listAgentChats(
  tx: Tx,
  access: ConversationAccess,
  p: { agentId: string; ownerUserId: string; archived: boolean; cursor?: string | undefined },
): Promise<AgentChatListResponse> {
  const cursor = p.cursor ? decodeCursor(p.cursor) : null;
  const readable = await access.readableIds(tx, p.ownerUserId, { kinds: CHAT_KINDS, includeArchived: true });
  if (readable.length === 0) return { pinned: [], chats: [], nextCursor: null };
  const me = conversationMembers;
  const mine = and(
    eq(me.conversationId, agentChats.conversationId),
    eq(me.memberKind, "user"),
    eq(me.memberId, p.ownerUserId),
  );
  const scope = and(
    eq(agentChats.agentId, p.agentId),
    eq(agentChats.ownerUserId, p.ownerUserId),
    inArray(agentChats.conversationId, readable),
    p.archived ? isNotNull(agentChats.archivedAt) : isNull(agentChats.archivedAt),
  );

  const pinnedRows =
    p.archived || cursor
      ? []
      : await tx
          .select({ chat: agentChats })
          .from(agentChats)
          .innerJoin(me, mine)
          .where(and(scope, isNotNull(me.pinnedAt)))
          .orderBy(desc(me.pinnedAt), desc(agentChats.conversationId));

  const rows = await tx
    .select({ chat: agentChats, at: sql<string>`${agentChats.lastActivityAt}::text` })
    .from(agentChats)
    .innerJoin(me, mine)
    .where(
      and(
        scope,
        // Pinned chats are listed apart, except among the archived ones.
        p.archived ? undefined : isNull(me.pinnedAt),
        cursor
          ? or(
              sql`${agentChats.lastActivityAt} < ${cursor.t}::timestamptz`,
              and(
                sql`${agentChats.lastActivityAt} = ${cursor.t}::timestamptz`,
                sql`${agentChats.conversationId} < ${cursor.i}::uuid`,
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(agentChats.lastActivityAt), desc(agentChats.conversationId))
    .limit(AGENT_CHAT_PAGE_SIZE + 1);
  const page = rows.slice(0, AGENT_CHAT_PAGE_SIZE);
  const last = page.at(-1);

  const summaries = await agentChatSummaries(tx, p.ownerUserId, [
    ...pinnedRows.map((r) => r.chat),
    ...page.map((r) => r.chat),
  ]);
  return {
    pinned: summaries.slice(0, pinnedRows.length),
    chats: summaries.slice(pinnedRows.length),
    nextCursor:
      rows.length > AGENT_CHAT_PAGE_SIZE && last
        ? encodeCursor({ t: last.at, i: last.chat.conversationId })
        : null,
  };
}

/**
 * The chat row of `conversationId` when it is `ownerUserId`'s chat with a live agent of theirs, else 404 (another
 * person's chat, a channel, a person's DM, a team bot's DM, a deleted agent: all the same). The caller has already
 * decided `channel.read` through the resolver.
 */
async function ownedChat(tx: Tx, conversationId: string, ownerUserId: string): Promise<AgentChatRow> {
  const [found] = await tx
    .select({ chat: agentChats })
    .from(agentChats)
    .innerJoin(agents, and(eq(agents.id, agentChats.agentId), isNull(agents.deletedAt)))
    .where(and(eq(agentChats.conversationId, conversationId), eq(agentChats.ownerUserId, ownerUserId)))
    .limit(1);
  if (!found) throw notFound("Chat not found");
  return found.chat;
}

/**
 * `GET /agent-chats/:id` (R9, the `/agent/c/<id>` route): one of `ownerUserId`'s chats as its list row, which names its
 * agent. The caller has decided `channel.read` (the resolver); anyone but the owner gets 404.
 */
export async function getAgentChat(
  tx: Tx,
  conversationId: string,
  ownerUserId: string,
): Promise<AgentChatSummary> {
  const row = await ownedChat(tx, conversationId, ownerUserId);
  const [summary] = await agentChatSummaries(tx, ownerUserId, [row]);
  if (!summary) throw notFound("Chat not found");
  return summary;
}
