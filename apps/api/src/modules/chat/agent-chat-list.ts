import {
  AGENT_CHAT_PAGE_SIZE,
  type AgentChatListResponse,
  AgentChatOriginKind,
  type AgentChatSummary,
  type AgentChatUpdatedEvent,
  EventTypes,
  type UpdateAgentChatRequest,
} from "@ocw/contracts";
import { agentChats, agents, conversationMembers, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { badRequest, conflict, notFound } from "../../lib/errors";
import type { ConversationAccess, ReadableKind } from "./access";
import { type AgentChatRow, agentChatSummary } from "./agent-chats";
import { type ChatDeps, convTopic } from "./service";

/**
 * The chat module's read-cursor move (`moveReadCursor` in chat/index.ts): `forward` keeps the highest cursor, clears the
 * notifications it covers and tells the reader's other tabs and devices (`conversation.read`), exactly as reading one
 * conversation does. False when the user has no membership row.
 */
export type MoveReadCursor = (
  tx: Tx,
  userId: string,
  conversationId: string,
  to: { forward: number } | { exact: number },
) => Promise<boolean>;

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
 * whether a bot turn is running in the chat in another (D-05, D-09): one of the chat agent's turns there has neither a
 * done report (`done_at`, marked for every turn the cell reports) nor a stop (`stopped_at`) and is younger than 30
 * minutes (an older one is taken as lost, the window of a long task's lost turn). Search (plan 12) builds its result
 * rows with it.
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
  const agentIds = sql.join(
    [...new Set(rows.map((r) => r.agentId))].map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const live = await tx.execute(sql`
    select distinct t.conversation_id as id
    from app.agent_turns t
    where t.agent_id in (${agentIds}) and t.conversation_id in (${ids})
      and t.done_at is null and t.stopped_at is null and t.lost_at is null
      and t.created_at > now() - interval '30 minutes'`);
  const running = new Set((live.rows as Array<{ id: string }>).map((r) => r.id));
  return rows.map((row) => {
    const v = viewer.get(row.conversationId);
    return agentChatSummary(row, {
      pinnedAt: v?.pinnedAt ?? null,
      unread: v?.unread ?? false,
      running: running.has(row.conversationId),
    });
  });
}

/**
 * 07.25 D-22: what Files › Uploads lists from; the resolver decides readability, this only narrows to one bot's chats
 * owned by the viewer. `ownerUserId`'s DM with `agentId` (its first chat) and every agent chat with it, archived
 * included, each with its title. The same scope as `listAgentChats` (`access.readableIds` with `includeArchived` ∩
 * `agent_chats` of that agent and owner), unpaged: one person's chats with one bot are bounded by the chat list itself.
 * A team bot (no `agent_chats` rows) and anyone else's chats give nothing.
 */
export async function agentConversationIds(
  tx: Tx,
  access: ConversationAccess,
  p: { agentId: string; ownerUserId: string },
): Promise<Array<{ conversationId: string; title: string }>> {
  const readable = await access.readableIds(tx, p.ownerUserId, { kinds: CHAT_KINDS, includeArchived: true });
  if (readable.length === 0) return [];
  return tx
    .select({ conversationId: agentChats.conversationId, title: agentChats.title })
    .from(agentChats)
    .where(
      and(
        eq(agentChats.agentId, p.agentId),
        eq(agentChats.ownerUserId, p.ownerUserId),
        inArray(agentChats.conversationId, readable),
      ),
    );
}

/**
 * `GET /agents/:id/chats` (D-05, R3, R6): `ownerUserId`'s chats with their personal agent `agentId` (the caller decided
 * that the agent is theirs), the DM included as its first chat. Not archived: the pinned chats in full in `pinned`,
 * newest pin first (first page only), then the others newest activity first, in keyset pages of
 * `AGENT_CHAT_PAGE_SIZE`. `archived`: only the archived chats, pinned or not, in `chats`. A chat is a candidate only
 * when the resolver lets its owner read it (`access.readableIds`, the system's archive of a DM included: only the
 * owner's archive hides a chat). `ids` (ADR-0159): only those of the candidates, pinned or not, in `chats`, unpaged.
 */
export async function listAgentChats(
  tx: Tx,
  access: ConversationAccess,
  p: {
    agentId: string;
    ownerUserId: string;
    archived: boolean;
    cursor?: string | undefined;
    ids?: readonly string[] | undefined;
  },
): Promise<AgentChatListResponse> {
  const cursor = p.cursor && !p.ids ? decodeCursor(p.cursor) : null;
  const wanted = p.ids ? new Set(p.ids) : null;
  const readable = (
    await access.readableIds(tx, p.ownerUserId, { kinds: CHAT_KINDS, includeArchived: true })
  ).filter((id) => wanted?.has(id) ?? true);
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
    p.archived || cursor || wanted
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
        // Pinned chats are listed apart, except among the archived ones and the ones asked for by id.
        p.archived || wanted ? undefined : isNull(me.pinnedAt),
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

/** Tells the owner's other tabs and devices that one of their chats changed (ids only, Pitfall 10). */
async function announce(tx: Tx, deps: Pick<ChatDeps, "realtime">, row: AgentChatRow): Promise<void> {
  const ev: AgentChatUpdatedEvent = { conversationId: row.conversationId, agentId: row.agentId };
  await deps.realtime.appendEvent(tx, `user:${row.ownerUserId}`, EventTypes.agentChatUpdated, ev);
}

/**
 * `PATCH /agent-chats/:id` (D-04, D-05, T-07.23-10-02/-03): the owner changes one of their chats, the DM first chat
 * included. The caller has decided `channel.read` (the resolver); anyone but the owner gets 404 and nothing changes.
 *
 * - `title`: trimmed (the contract caps it at 80) and whitespace folded; `title_source` becomes `user`, which no
 *   automatic title overwrites (every automatic write is conditional on `pending`).
 * - `emoji`: a key of the closed list (the contract refuses anything else); the title source is left alone.
 * - `pinned`: the owner's own `conversation_members.pinned_at` (per member); pinning again keeps the first pin's time.
 * - `archived`: the owner's archive `agent_chats.archived_at`, never the conversation's own archive (the system's lock
 *   on posting): the owner can still post, and a new message brings the chat back (`touchAgentChat`).
 *
 * One `agent_chat.updated` per call.
 */
export async function updateAgentChat(
  tx: Tx,
  deps: Pick<ChatDeps, "realtime">,
  conversationId: string,
  ownerUserId: string,
  body: UpdateAgentChatRequest,
): Promise<AgentChatSummary> {
  const row = await ownedChat(tx, conversationId, ownerUserId);
  // The streams before the chat's row, as a post and the titler do: the other way round deadlocks with them.
  await deps.realtime.lockStreams(tx, [convTopic(row.conversationId), `user:${ownerUserId}`]);
  const mine = and(
    eq(agentChats.conversationId, row.conversationId),
    eq(agentChats.ownerUserId, ownerUserId),
  );
  // ADR-0156: notices, wake-ups and reminders land in the agent's first chat; it always stays in the list.
  if (body.archived && row.originKind === "dm")
    throw conflict("The first chat with an agent can't be archived", "first_chat");
  if (body.title !== undefined) {
    const title = body.title.replace(/\s+/gu, " ").trim();
    if (!title) throw badRequest("A chat needs a title", "invalid_title");
    await tx.update(agentChats).set({ title, titleSource: "user" }).where(mine);
  }
  if (body.emoji !== undefined) {
    await tx.update(agentChats).set({ emoji: body.emoji }).where(mine);
  }
  if (body.archived !== undefined) {
    await tx
      .update(agentChats)
      .set({ archivedAt: body.archived ? sql`coalesce(${agentChats.archivedAt}, now())` : null })
      .where(mine);
  }
  if (body.pinned !== undefined) {
    await tx
      .update(conversationMembers)
      .set({ pinnedAt: body.pinned ? sql`coalesce(${conversationMembers.pinnedAt}, now())` : null })
      .where(
        and(
          eq(conversationMembers.conversationId, row.conversationId),
          eq(conversationMembers.memberKind, "user"),
          eq(conversationMembers.memberId, ownerUserId),
        ),
      );
  }
  await announce(tx, deps, row);
  return getAgentChat(tx, row.conversationId, ownerUserId);
}

/**
 * `POST /agents/:id/chats/read-all` (R16): the owner's read cursor moves to the end of every chat they have with their
 * personal agent `agentId` (the caller decided that the agent is theirs), the DM and archived chats included, in the
 * caller's one transaction. Each cursor moves through the chat module's own read-cursor helper, so it does exactly what
 * reading that chat does (notifications covered, `conversation.read` to the owner's other tabs). Chats are taken in id
 * order (one lock order for concurrent calls); only the resolver's readable chats are candidates. One
 * `agent_chat.updated` per chat that was unread (its list row changes); a cursor that only passes the owner's own
 * messages moves silently, and a second call changes and announces nothing. Answers how many chats were unread.
 */
export async function readAllAgentChats(
  tx: Tx,
  deps: Pick<ChatDeps, "realtime"> & { access: ConversationAccess; moveReadCursor: MoveReadCursor },
  p: { agentId: string; ownerUserId: string },
): Promise<number> {
  const readable = await deps.access.readableIds(tx, p.ownerUserId, {
    kinds: CHAT_KINDS,
    includeArchived: true,
  });
  if (readable.length === 0) return 0;
  const me = conversationMembers;
  const rows = await tx
    .select({
      chat: agentChats,
      lastReadSeq: me.lastReadSeq,
      latest:
        sql<number>`(select coalesce(max(m.seq), 0) from app.messages m where m.organization_id = ${agentChats.organizationId} and m.conversation_id = ${agentChats.conversationId} and m.thread_id is null)`.mapWith(
          Number,
        ),
      // The list row's unread rule (`agentChatSummaries`).
      unread: sql<boolean>`exists (
        select 1 from app.messages m
        where m.organization_id = ${me.organizationId} and m.conversation_id = ${me.conversationId}
          and m.thread_id is null and m.deleted_at is null and m.seq > ${me.lastReadSeq}
          and not (m.author_kind = 'user' and m.author_id = ${p.ownerUserId}::uuid)
          and m.author_kind <> 'system'
      )`.mapWith(Boolean),
    })
    .from(agentChats)
    .innerJoin(
      me,
      and(
        eq(me.conversationId, agentChats.conversationId),
        eq(me.memberKind, "user"),
        eq(me.memberId, p.ownerUserId),
      ),
    )
    .where(
      and(
        eq(agentChats.agentId, p.agentId),
        eq(agentChats.ownerUserId, p.ownerUserId),
        inArray(agentChats.conversationId, readable),
      ),
    )
    .orderBy(agentChats.conversationId);
  let cleared = 0;
  for (const r of rows) {
    if (r.latest <= Number(r.lastReadSeq)) continue;
    await deps.moveReadCursor(tx, p.ownerUserId, r.chat.conversationId, { forward: r.latest });
    if (!r.unread) continue;
    await announce(tx, deps, r.chat);
    cleared++;
  }
  return cleared;
}

/** A schedule's destination is decided like a chat list read, including the backfilled DM. */
export async function scheduleChat(
  tx: Tx,
  access: ConversationAccess,
  params: { agentId: string; ownerUserId: string; automationId: string | null },
) {
  const visible = await agentConversationIds(tx, access, params);
  if (!visible.length) return null;
  const [row] = await tx
    .select({ conversationId: agentChats.conversationId })
    .from(agentChats)
    .where(
      and(
        eq(agentChats.agentId, params.agentId),
        eq(agentChats.ownerUserId, params.ownerUserId),
        inArray(
          agentChats.conversationId,
          visible.map((v) => v.conversationId),
        ),
        params.automationId
          ? and(
              eq(agentChats.originKind, AgentChatOriginKind.enum.automation),
              eq(agentChats.originRef, params.automationId),
            )
          : eq(agentChats.originKind, AgentChatOriginKind.enum.dm),
      ),
    )
    .orderBy(desc(agentChats.createdAt))
    .limit(1);
  return visible.find((chat) => chat.conversationId === row?.conversationId) ?? null;
}
