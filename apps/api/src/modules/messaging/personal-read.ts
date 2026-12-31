import {
  hasHiddenCharacters,
  WHATSAPP_LIMITS,
  WhatsAppChatName,
  type WhatsAppChatView,
  type WhatsAppMessageView,
  type WhatsAppReadStatus,
  WhatsAppSenderName,
} from "@ocw/contracts";
import {
  automations,
  messagingPersonal,
  messagingPersonalChats,
  messagingPersonalCursors,
  messagingPersonalMessages,
  type Tx,
} from "@ocw/db";
import { and, asc, desc, eq, gt, gte, isNull, or, type SQL, sql } from "drizzle-orm";

// Phase 34 (D-02, D-03, D-04): the personal read model. Every read of a member's own WhatsApp goes through these
// functions, so the allowlist, the retention and the name rules live in one place. Each function takes the caller's
// transaction, already opened AS THE OWNER (`withTenant({ organizationId, userId: owner })`); none opens its own.
// The owner-only policies (34-01) are the backstop: in anyone else's transaction every query here returns nothing.
// The queries still add their own allowed and expiry predicates. The sealed chat address is never selected.

/** The neutral labels a chat gets when it has no name, or a name that looks like an address or a phone number. */
export const PERSONAL_CHAT_LABELS = { chat: "Chat", group: "Grupo" } as const;

/** Invisible and control characters (bidi overrides, zero-width joiners): a name carrying one is not shown. */
const HIDDEN_CHARS = /[\p{Cc}\p{Cf}]/u;
/** A letter, a digit or a symbol (emoji included): a name with none of them looks blank, or is only punctuation. */
const VISIBLE = /[\p{L}\p{N}\p{S}]/u;

/**
 * Whether a name may be shown as someone's name (34 review WR-02): no control or format character, nothing the text
 * check refuses (`hasHiddenCharacters`: Default_Ignorable, Hangul fillers, the braille blank), and something visible.
 * The read model and the send card's recipient use this one rule.
 */
export function showableName(name: string | null): name is string {
  return !!name && !HIDDEN_CHARS.test(name) && !hasHiddenCharacters(name) && VISIBLE.test(name);
}

/**
 * A display name the contracts accept, or null. One bad name never makes a whole answer fail to parse: a name that
 * carries a JID, a run of seven or more digits, or an invisible character is dropped here (T-34-03-03).
 */
function shownName(name: string | null, schema: typeof WhatsAppChatName | typeof WhatsAppSenderName) {
  if (!showableName(name)) return null;
  const parsed = schema.safeParse(name);
  return parsed.success ? parsed.data : null;
}
function chatName(name: string | null, group: boolean) {
  return (
    shownName(name, WhatsAppChatName) ?? (group ? PERSONAL_CHAT_LABELS.group : PERSONAL_CHAT_LABELS.chat)
  );
}
const isoOf = (v: string) => new Date(v).toISOString();
const isoOrNull = (v: string | null) => (v ? isoOf(v) : null);

/** Effective permission to read a chat: scope `all`, or scope `chosen` and the chat chosen. Nothing under `none`. */
const allowedChat = or(
  eq(messagingPersonal.scope, "all"),
  and(eq(messagingPersonal.scope, "chosen"), eq(messagingPersonalChats.allowed, true)),
) as SQL;
const personalOfChat = and(
  eq(messagingPersonal.organizationId, messagingPersonalChats.organizationId),
  eq(messagingPersonal.linkId, messagingPersonalChats.linkId),
  eq(messagingPersonal.ownerUserId, messagingPersonalChats.ownerUserId),
);
/** Visible text: unexpired and not a tombstone (the restrictive policy says the same). */
const visibleMessage = and(
  gt(messagingPersonalMessages.expiresAt, sql`now()`),
  isNull(messagingPersonalMessages.revokedAt),
) as SQL;
const chatOfMessage = and(
  eq(messagingPersonalChats.organizationId, messagingPersonalMessages.organizationId),
  eq(messagingPersonalChats.linkId, messagingPersonalMessages.linkId),
  eq(messagingPersonalChats.id, messagingPersonalMessages.chatId),
  eq(messagingPersonalChats.ownerUserId, messagingPersonalMessages.ownerUserId),
);

const PAGE = WHATSAPP_LIMITS.chatsPerPage;
const clampLimit = (limit: number | undefined, max: number) =>
  Math.max(1, Math.min(max, Math.trunc(limit ?? max)));

export type PersonalRefusal = { ok: false; code: "chat_not_allowed" | "expired" };
export type PersonalMessages = { ok: true; messages: WhatsAppMessageView[]; more: boolean };

const messageColumns = {
  id: messagingPersonalMessages.id,
  seq: messagingPersonalMessages.seq,
  chatId: messagingPersonalMessages.chatId,
  fromMe: messagingPersonalMessages.fromMe,
  senderName: messagingPersonalMessages.senderName,
  kind: messagingPersonalMessages.kind,
  body: messagingPersonalMessages.body,
  sentAt: messagingPersonalMessages.sentAt,
  editedAt: messagingPersonalMessages.editedAt,
  chatName: messagingPersonalChats.name,
  isGroup: messagingPersonalChats.isGroup,
};
type MessageRow = {
  id: string;
  chatId: string;
  fromMe: boolean;
  senderName: string | null;
  kind: WhatsAppMessageView["kind"];
  body: string | null;
  sentAt: string;
  editedAt: string | null;
  chatName: string | null;
  isGroup: boolean;
};
function messageView(m: MessageRow): WhatsAppMessageView {
  return {
    messageRef: m.id,
    chatRef: m.chatId,
    chatName: chatName(m.chatName, m.isGroup),
    sender: m.fromMe ? null : shownName(m.senderName, WhatsAppSenderName),
    fromMe: m.fromMe,
    at: isoOf(m.sentAt),
    kind: m.kind,
    text: m.body ?? "",
    edited: m.editedAt !== null,
  };
}

/** The chats the agent may read, newest activity first, 50 a page (`cursor` is the offset of the next page). */
export async function listAllowedChats(
  tx: Tx,
  input: { linkId: string; cursor?: number },
): Promise<{ chats: WhatsAppChatView[]; more: boolean; nextCursor: number | null }> {
  const offset = Math.max(0, Math.trunc(input.cursor ?? 0));
  const rows = await tx
    .select({
      id: messagingPersonalChats.id,
      name: messagingPersonalChats.name,
      isGroup: messagingPersonalChats.isGroup,
      lastAt: messagingPersonalChats.lastAt,
    })
    .from(messagingPersonalChats)
    .innerJoin(messagingPersonal, personalOfChat)
    .where(and(eq(messagingPersonalChats.linkId, input.linkId), allowedChat))
    .orderBy(sql`${messagingPersonalChats.lastAt} desc nulls last`, messagingPersonalChats.id)
    .limit(PAGE + 1)
    .offset(offset);
  const more = rows.length > PAGE;
  return {
    chats: rows.slice(0, PAGE).map((c) => ({
      chatRef: c.id,
      name: chatName(c.name, c.isGroup),
      group: c.isGroup,
      allowed: true,
      lastAt: isoOrNull(c.lastAt),
    })),
    more,
    nextCursor: more ? offset + PAGE : null,
  };
}

/** One row of the chat picker: `allowed` = readable now, `chosen` = in the member's chosen list. */
export type PersonalChatName = WhatsAppChatView & {
  chosen: boolean;
  suggested: boolean;
  hasMessages: boolean;
};

/**
 * Every chat name of the link, allowed or not (the member's picker and the agent's work-chat proposal), filtered by
 * `q` (case and accent insensitive, LIKE wildcards literal) and by groups, people or the chosen list; 50 a page with
 * the filtered total.
 */
export async function listChatNames(
  tx: Tx,
  input: { linkId: string; q?: string; filter?: "all" | "groups" | "people" | "chosen"; cursor?: number },
): Promise<{ chats: PersonalChatName[]; total: number; nextCursor: number | null }> {
  const offset = Math.max(0, Math.trunc(input.cursor ?? 0));
  const q = (input.q ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\\%_]/g, (c) => `\\${c}`);
  const conditions: (SQL | undefined)[] = [eq(messagingPersonalChats.linkId, input.linkId)];
  if (q)
    conditions.push(
      sql`app.unaccent(lower(coalesce(${messagingPersonalChats.name}, ''))) like '%' || app.unaccent(${q}) || '%'`,
    );
  if (input.filter === "groups") conditions.push(eq(messagingPersonalChats.isGroup, true));
  if (input.filter === "people") conditions.push(eq(messagingPersonalChats.isGroup, false));
  if (input.filter === "chosen") conditions.push(eq(messagingPersonalChats.allowed, true));
  const rows = await tx
    .select({
      id: messagingPersonalChats.id,
      name: messagingPersonalChats.name,
      isGroup: messagingPersonalChats.isGroup,
      lastAt: messagingPersonalChats.lastAt,
      chosen: messagingPersonalChats.allowed,
      allowed: sql<boolean>`(${allowedChat})`,
      suggested: sql<boolean>`coalesce(${messagingPersonalChats.id} = any(${messagingPersonal.suggested}), false)`,
      hasMessages: sql<boolean>`exists (select 1 from ${messagingPersonalMessages}
        where ${chatOfMessage} and ${visibleMessage})`,
      total: sql<number>`(count(*) over ())::int`,
    })
    .from(messagingPersonalChats)
    .innerJoin(messagingPersonal, personalOfChat)
    .where(and(...conditions))
    .orderBy(sql`${messagingPersonalChats.lastAt} desc nulls last`, messagingPersonalChats.id)
    .limit(PAGE)
    .offset(offset);
  const total =
    rows[0]?.total ??
    (offset > 0
      ? Number(
          (
            await tx
              .select({ n: sql<number>`count(*)::int` })
              .from(messagingPersonalChats)
              .innerJoin(messagingPersonal, personalOfChat)
              .where(and(...conditions))
          )[0]?.n ?? 0,
        )
      : 0);
  return {
    chats: rows.map((c) => ({
      chatRef: c.id,
      name: chatName(c.name, c.isGroup),
      group: c.isGroup,
      allowed: c.allowed,
      chosen: c.chosen,
      suggested: c.suggested,
      hasMessages: c.hasMessages,
      lastAt: isoOrNull(c.lastAt),
    })),
    total,
    nextCursor: offset + rows.length < total ? offset + rows.length : null,
  };
}

/** The chat when the owner allows reading it; null for a chat not allowed, unknown or someone else's. */
async function allowedChatRow(tx: Tx, linkId: string, chatRef: string) {
  const [row] = await tx
    .select({ id: messagingPersonalChats.id })
    .from(messagingPersonalChats)
    .innerJoin(messagingPersonal, personalOfChat)
    .where(
      and(eq(messagingPersonalChats.linkId, linkId), eq(messagingPersonalChats.id, chatRef), allowedChat),
    );
  return row ?? null;
}

/**
 * ADR-0190: where the link stands, from the owner's own rows and never from message content: the oldest visible
 * message of a chat the agent may read, the older-history request's state, the history window and whether any chat
 * has a name from the member's contacts. Null when the link has no personal settings.
 */
export async function readStatus(tx: Tx, linkId: string): Promise<WhatsAppReadStatus | null> {
  const [p] = await tx
    .select({ historyDays: messagingPersonal.historyDays, history: messagingPersonal.historyState })
    .from(messagingPersonal)
    .where(eq(messagingPersonal.linkId, linkId))
    .limit(1);
  if (!p) return null;
  const [oldest] = await tx
    .select({ at: sql<string | null>`min(${messagingPersonalMessages.sentAt})` })
    .from(messagingPersonalMessages)
    .innerJoin(messagingPersonalChats, chatOfMessage)
    .innerJoin(messagingPersonal, personalOfChat)
    .where(and(eq(messagingPersonalMessages.linkId, linkId), allowedChat, visibleMessage));
  const [named] = await tx
    .select({ id: messagingPersonalChats.id })
    .from(messagingPersonalChats)
    .where(and(eq(messagingPersonalChats.linkId, linkId), eq(messagingPersonalChats.nameSource, "contact")))
    .limit(1);
  return {
    historyDays: p.historyDays,
    history: p.history,
    oldestAt: oldest?.at ? isoOf(oldest.at) : null,
    contactNames: !!named,
  };
}

/**
 * The newest visible messages of one allowed chat, at most `limit` (≤ 50), newest first. `before` is a message ref
 * of that chat: the page continues below it; an anchor past retention (or deleted) answers `expired`.
 */
export async function readMessages(
  tx: Tx,
  input: { linkId: string; chatRef: string; before?: string; limit?: number },
): Promise<PersonalMessages | PersonalRefusal> {
  const chat = await allowedChatRow(tx, input.linkId, input.chatRef);
  if (!chat) return { ok: false, code: "chat_not_allowed" };
  const limit = clampLimit(input.limit, WHATSAPP_LIMITS.messagesPerRead);
  const conditions: SQL[] = [eq(messagingPersonalMessages.chatId, chat.id), visibleMessage];
  if (input.before) {
    const [anchor] = await tx
      .select({ sentAt: messagingPersonalMessages.sentAt, seq: messagingPersonalMessages.seq })
      .from(messagingPersonalMessages)
      .where(
        and(
          eq(messagingPersonalMessages.chatId, chat.id),
          eq(messagingPersonalMessages.id, input.before),
          visibleMessage,
        ),
      );
    if (!anchor) return { ok: false, code: "expired" };
    conditions.push(
      sql`(${messagingPersonalMessages.sentAt}, ${messagingPersonalMessages.seq}) < (${anchor.sentAt}::timestamptz, ${anchor.seq}::bigint)`,
    );
  }
  const rows = await tx
    .select(messageColumns)
    .from(messagingPersonalMessages)
    .innerJoin(messagingPersonalChats, chatOfMessage)
    .where(and(eq(messagingPersonalMessages.linkId, input.linkId), ...conditions))
    .orderBy(desc(messagingPersonalMessages.sentAt), desc(messagingPersonalMessages.seq))
    .limit(limit + 1);
  return { ok: true, messages: rows.slice(0, limit).map(messageView), more: rows.length > limit };
}

/**
 * Full-text search over the owner's allowed chats (or one of them), newest first, at most `limit` (≤ 50). Accent and
 * case insensitive: the query goes through the same `app.ocw_simple` configuration (unaccent) as the stored column.
 */
export async function searchMessages(
  tx: Tx,
  input: { linkId: string; query: string; chatRef?: string; limit?: number },
): Promise<PersonalMessages | PersonalRefusal> {
  if (input.chatRef && !(await allowedChatRow(tx, input.linkId, input.chatRef)))
    return { ok: false, code: "chat_not_allowed" };
  const query = input.query.trim().slice(0, WHATSAPP_LIMITS.searchQueryMax);
  if (!query) return { ok: true, messages: [], more: false };
  const limit = clampLimit(input.limit, WHATSAPP_LIMITS.messagesPerRead);
  const rows = await tx
    .select(messageColumns)
    .from(messagingPersonalMessages)
    .innerJoin(messagingPersonalChats, chatOfMessage)
    .innerJoin(messagingPersonal, personalOfChat)
    .where(
      and(
        eq(messagingPersonalMessages.linkId, input.linkId),
        allowedChat,
        visibleMessage,
        input.chatRef ? eq(messagingPersonalMessages.chatId, input.chatRef) : undefined,
        sql`${messagingPersonalMessages}.search @@ websearch_to_tsquery('app.ocw_simple', ${query})`,
      ),
    )
    .orderBy(desc(messagingPersonalMessages.sentAt), desc(messagingPersonalMessages.seq))
    .limit(limit + 1);
  return { ok: true, messages: rows.slice(0, limit).map(messageView), more: rows.length > limit };
}

/**
 * The owner's own `new`: the newest incoming messages of every allowed chat, newest first, at most `limit` (≤ 100),
 * optionally only those sent after `since`. Unlike a follow-up run's `readNew` it reads no cursor and moves none, so
 * the owner asking "anything new?" never hides a message from their follow-ups.
 */
export async function readRecent(
  tx: Tx,
  input: { linkId: string; since?: string; limit?: number },
): Promise<PersonalMessages> {
  const limit = clampLimit(input.limit, WHATSAPP_LIMITS.newPerRun);
  const rows = await tx
    .select(messageColumns)
    .from(messagingPersonalMessages)
    .innerJoin(messagingPersonalChats, chatOfMessage)
    .innerJoin(messagingPersonal, personalOfChat)
    .where(
      and(
        eq(messagingPersonalMessages.linkId, input.linkId),
        allowedChat,
        visibleMessage,
        eq(messagingPersonalMessages.fromMe, false),
        input.since ? gt(messagingPersonalMessages.sentAt, new Date(input.since).toISOString()) : undefined,
      ),
    )
    .orderBy(desc(messagingPersonalMessages.sentAt), desc(messagingPersonalMessages.seq))
    .limit(limit + 1);
  return { ok: true, messages: rows.slice(0, limit).map(messageView), more: rows.length > limit };
}

// ---------------------------------------------------------------- follow-up cursors (D-04)

/** Room left in a 32 KiB read answer for its envelope (action, flags, sizes). */
const ENVELOPE_BYTES = 2_048;
type FollowUp = { automationId: string; linkId: string; createdAt: string };

/**
 * What a follow-up has not considered yet: incoming messages (never the owner's own) of allowed chats, visible, sent at
 * or after the automation's creation and past the chat's cursor (seq order; no cursor = from the start). Only an
 * automation that runs as the owner of these rows and reads personal WhatsApp counts: another member's automation id
 * finds nothing, even in the owner's transaction.
 */
function newSince(input: FollowUp) {
  const automation = and(
    eq(automations.organizationId, messagingPersonalMessages.organizationId),
    eq(automations.id, input.automationId),
    eq(automations.runAsUserId, messagingPersonalMessages.ownerUserId),
    eq(automations.sourceKind, "personal_whatsapp"),
  ) as SQL;
  const cursor = and(
    eq(messagingPersonalCursors.organizationId, messagingPersonalMessages.organizationId),
    eq(messagingPersonalCursors.automationId, automations.id),
    eq(messagingPersonalCursors.chatId, messagingPersonalMessages.chatId),
  ) as SQL;
  const where = and(
    eq(messagingPersonalMessages.linkId, input.linkId),
    eq(messagingPersonalMessages.fromMe, false),
    visibleMessage,
    allowedChat,
    gte(messagingPersonalMessages.sentAt, input.createdAt),
    sql`${messagingPersonalMessages.seq} > coalesce(${messagingPersonalCursors.lastSeq}, 0)`,
  ) as SQL;
  return { automation, cursor, where };
}

/**
 * The runner's pre-check (no model): whether anything is new for this follow-up. One indexed `exists`-style query in
 * the run-as owner's transaction; false in anyone else's.
 */
export async function hasNewSince(tx: Tx, input: FollowUp): Promise<boolean> {
  const q = newSince(input);
  const rows = await tx
    .select({ one: sql<number>`1` })
    .from(messagingPersonalMessages)
    .innerJoin(messagingPersonalChats, chatOfMessage)
    .innerJoin(messagingPersonal, personalOfChat)
    .innerJoin(automations, q.automation)
    .leftJoin(messagingPersonalCursors, q.cursor)
    .where(q.where)
    .limit(1);
  return rows.length > 0;
}

/**
 * The new messages of a follow-up run, oldest first (seq order), at most `limit` (≤ `WHATSAPP_LIMITS.newPerRun`) and
 * at most `maxBytes` of serialized views (always at least one), and the chats' cursors moved to the highest seq
 * returned, in the caller's transaction: what is returned is considered once, and nothing past it is skipped (each
 * chat's returned messages are a prefix of its unread ones). Runs of one automation are serialized by a lock.
 */
export async function readNew(
  tx: Tx,
  input: FollowUp & { limit?: number; maxBytes?: number },
): Promise<{ messages: WhatsAppMessageView[]; more: boolean }> {
  const limit = clampLimit(input.limit, WHATSAPP_LIMITS.newPerRun);
  const maxBytes = Math.min(input.maxBytes ?? Infinity, WHATSAPP_LIMITS.answerBytes - ENVELOPE_BYTES);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`personal-follow-up:${input.automationId}`}, 0))`,
  );
  const q = newSince(input);
  const rows = await tx
    .select({
      ...messageColumns,
      organizationId: messagingPersonalMessages.organizationId,
      ownerUserId: messagingPersonalMessages.ownerUserId,
    })
    .from(messagingPersonalMessages)
    .innerJoin(messagingPersonalChats, chatOfMessage)
    .innerJoin(messagingPersonal, personalOfChat)
    .innerJoin(automations, q.automation)
    .leftJoin(messagingPersonalCursors, q.cursor)
    .where(q.where)
    .orderBy(asc(messagingPersonalMessages.seq))
    .limit(limit + 1);
  const messages: WhatsAppMessageView[] = [];
  const highest = new Map<string, { seq: number; organizationId: string; ownerUserId: string }>();
  let bytes = 0;
  for (const row of rows.slice(0, limit)) {
    const view = messageView(row);
    const size = Buffer.byteLength(JSON.stringify(view)) + 1;
    if (messages.length && bytes + size > maxBytes) break;
    bytes += size;
    messages.push(view);
    highest.set(row.chatId, {
      seq: row.seq,
      organizationId: row.organizationId,
      ownerUserId: row.ownerUserId,
    });
  }
  if (highest.size)
    await tx
      .insert(messagingPersonalCursors)
      .values(
        [...highest].map(([chatId, h]) => ({
          organizationId: h.organizationId,
          automationId: input.automationId,
          chatId,
          ownerUserId: h.ownerUserId,
          lastSeq: h.seq,
        })),
      )
      .onConflictDoUpdate({
        target: [messagingPersonalCursors.automationId, messagingPersonalCursors.chatId],
        set: {
          lastSeq: sql`greatest(${messagingPersonalCursors.lastSeq}, excluded.last_seq)`,
          updatedAt: sql`now()`,
        },
      });
  return { messages, more: rows.length > messages.length };
}
