import {
  EventTypes,
  NOTICE_LIMITS,
  type Notice,
  type NoticeClearAllResult,
  type NoticeCount,
  type NoticeLink,
  type NoticeList,
  type NoticeStateUpdate,
  type NoticesClearedEvent,
  type NoticeTab,
  type NoticeUpdatedEvent,
} from "@ocw/contracts";
import { notices, type Tx } from "@ocw/db";
import { and, asc, count, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { badRequest, notFound } from "../../lib/errors";

/**
 * Phase 07.24 (D-05, D-07, D-09): a person's own notices. Every query here runs in the person's tenant transaction AND
 * filters `user_id = <the caller>`: the strict owner-only RLS policy (`notices_owner_only`) is the backstop, never the
 * only filter. Nothing here writes a notice (lib/notices.ts does, through `app.insert_notice`). Reading and marking
 * one's own notices is personal reading state, like read markers, and is not audited; only Clear all is (D-09).
 */

type NoticeRow = typeof notices.$inferSelect;

const NOT_FOUND = "Notice not found";

const iso = (v: string | null): string | null => (v === null ? null : new Date(v).toISOString());

function linkOf(row: NoticeRow): NoticeLink | null {
  switch (row.linkKind) {
    case "conversation":
      return row.linkConversationId ? { kind: "conversation", conversationId: row.linkConversationId } : null;
    case "message":
      return row.linkConversationId && row.linkRefId
        ? { kind: "message", conversationId: row.linkConversationId, messageId: row.linkRefId }
        : null;
    case "automation":
      return row.linkRefId ? { kind: "automation", automationId: row.linkRefId } : null;
    case "scheduled":
      // The agent is the notice's own; once that agent is deleted (`agent_id` set null) there is nowhere to go.
      return row.linkRefId && row.agentId
        ? { kind: "scheduled", automationId: row.linkRefId, agentId: row.agentId }
        : null;
    case "account_pool":
      return { kind: "account_pool" };
    default:
      return null;
  }
}

/** A stored notice as its owner reads it. */
export function toNotice(row: NoticeRow): Notice {
  return {
    id: row.id,
    kind: row.kind,
    source: row.source,
    agentId: row.agentId,
    title: row.title,
    body: row.body,
    link: linkOf(row),
    state: row.state,
    silent: row.silent,
    snoozedUntil: iso(row.snoozedUntil),
    seenAt: iso(row.seenAt),
    doneAt: iso(row.doneAt),
    createdAt: iso(row.createdAt) as string,
  };
}

/**
 * Opaque keyset cursor: the tab it was minted for, the last row's sort instant at full precision (microseconds: a JS
 * Date would drop them and skip rows) and its id. Strict: anything else is 400, never a different page.
 */
const Cursor = z.strictObject({
  k: z.enum(["open", "snoozed", "done"]),
  t: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  id: z.uuid(),
});
type Cursor = z.infer<typeof Cursor>;
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decodeCursor(raw: string, tab: NoticeTab): Cursor {
  let cursor: Cursor;
  try {
    cursor = Cursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  } catch {
    throw badRequest("Invalid cursor", "invalid_cursor");
  }
  if (cursor.k !== tab) throw badRequest("Invalid cursor", "invalid_cursor");
  return cursor;
}

/**
 * Each tab's states and order (UI-SPEC R6): Open (open and seen, newest first), Snoozed (the soonest back first), Done
 * (the latest done first); the id breaks ties in the same direction.
 */
const TABS = {
  open: { states: ["open", "seen"], column: notices.createdAt, direction: "desc" },
  snoozed: { states: ["snoozed"], column: notices.snoozedUntil, direction: "asc" },
  done: { states: ["done"], column: notices.doneAt, direction: "desc" },
} as const satisfies Record<
  NoticeTab,
  { states: readonly Notice["state"][]; column: unknown; direction: string }
>;

/** One page (`NOTICE_LIMITS.pageSize`) of `userId`'s notices in `tab`, after `cursor` when given. */
export async function listNotices(
  tx: Tx,
  userId: string,
  p: { tab: NoticeTab; cursor?: string | undefined },
): Promise<NoticeList> {
  const tab = TABS[p.tab];
  const after = p.cursor ? decodeCursor(p.cursor, p.tab) : null;
  const key = sql<string>`to_char(${tab.column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  let page: SQL | undefined;
  if (after) {
    page =
      tab.direction === "desc"
        ? sql`(${tab.column}, ${notices.id}) < (${after.t}::timestamptz, ${after.id}::uuid)`
        : sql`(${tab.column}, ${notices.id}) > (${after.t}::timestamptz, ${after.id}::uuid)`;
  }
  const order =
    tab.direction === "desc" ? [desc(tab.column), desc(notices.id)] : [asc(tab.column), asc(notices.id)];
  const rows = await tx
    .select({ row: notices, key })
    .from(notices)
    .where(and(eq(notices.userId, userId), inArray(notices.state, [...tab.states]), page))
    .orderBy(...order)
    .limit(NOTICE_LIMITS.pageSize + 1);
  const items = rows.slice(0, NOTICE_LIMITS.pageSize);
  const last = items.at(-1);
  return {
    items: items.map((r) => toNotice(r.row)),
    nextCursor:
      rows.length > NOTICE_LIMITS.pageSize && last
        ? encodeCursor({ k: p.tab, t: last.key, id: last.row.id })
        : null,
  };
}

/** The badge: `userId`'s open notices not seen yet, without the ones that arrived silently under the digest (D-08). */
export async function countUnseen(tx: Tx, userId: string): Promise<NoticeCount> {
  const [row] = await tx
    .select({ n: count() })
    .from(notices)
    .where(
      and(
        eq(notices.userId, userId),
        eq(notices.state, "open"),
        isNull(notices.seenAt),
        eq(notices.silent, false),
      ),
    );
  return { unseen: Number(row?.n ?? 0) };
}

/**
 * `PATCH /me/notices/:id` (D-07): Seen (stays in Open, dimmed: `seen_at` kept from the first time), Done (to the Done
 * tab, `done_at` now), Open (Move back from Snoozed or Done; `done_at` and `snoozed_until` cleared, `seen_at` kept) and
 * Snoozed (to the Snoozed tab until `snoozedUntil`, `seen_at` kept). A snooze schedules one `notice.unsnooze` in the same
 * transaction, ids only, starting at that instant; a later re-snooze, Move back or Done leaves that job stale and
 * `app.unsnooze_notice` then changes nothing (plan 07). Anyone else's id is 404 and changes nothing (and queues
 * nothing). The owner's other tabs and devices hear `notice.updated` on her `user:` stream; nothing is audited (D-09).
 */
export async function updateState(
  tx: Tx,
  deps: Pick<Core, "realtime" | "jobs">,
  userId: string,
  id: string,
  update: NoticeStateUpdate,
): Promise<Notice> {
  if (update.state === "snoozed") return snooze(tx, deps, userId, id, new Date(update.snoozedUntil));
  const set =
    update.state === "seen"
      ? {
          state: "seen" as const,
          seenAt: sql`coalesce(${notices.seenAt}, now())`,
          doneAt: null,
          snoozedUntil: null,
        }
      : update.state === "done"
        ? { state: "done" as const, doneAt: sql`coalesce(${notices.doneAt}, now())`, snoozedUntil: null }
        : { state: "open" as const, doneAt: null, snoozedUntil: null };
  const [row] = await tx
    .update(notices)
    .set({ ...set, updatedAt: sql`now()` })
    .where(and(eq(notices.id, id), eq(notices.userId, userId)))
    .returning();
  if (!row) throw notFound(NOT_FOUND);
  const ev: NoticeUpdatedEvent = { noticeId: row.id, state: row.state };
  await deps.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticeUpdated, ev);
  return toNotice(row);
}

/**
 * Snooze (D-07): the contract already bounded `until` (after now, at most `snoozeMaxDays` ahead). It is stored at the
 * millisecond the job starts at (a client may send microseconds or an offset): a job can then never start before its
 * notice is due, so `app.unsnooze_notice`'s due check never turns a timely job into a lost return. The singleton key
 * names the notice and the instant (`<noticeId>:<epoch seconds>`) so each snooze's job is traceable.
 */
async function snooze(
  tx: Tx,
  deps: Pick<Core, "realtime" | "jobs">,
  userId: string,
  id: string,
  until: Date,
): Promise<Notice> {
  const [row] = await tx
    .update(notices)
    .set({
      state: "snoozed",
      snoozedUntil: until.toISOString(),
      doneAt: null,
      updatedAt: sql`now()`,
    })
    .where(and(eq(notices.id, id), eq(notices.userId, userId)))
    .returning();
  if (!row) throw notFound(NOT_FOUND);
  // Ids only (T-0724-22-I): the queue's strict schema refuses anything else.
  await deps.jobs.sendInTx(
    tx,
    "notice.unsnooze",
    { organizationId: row.organizationId, noticeId: row.id },
    {
      startAfter: until,
      singletonKey: `${row.id}:${Math.floor(until.getTime() / 1000)}`,
    },
  );
  const ev: NoticeUpdatedEvent = { noticeId: row.id, state: row.state };
  await deps.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticeUpdated, ev);
  return toNotice(row);
}

/** One of `userId`'s notices; anyone else's id (or an unknown one) is 404. */
export async function getNotice(tx: Tx, userId: string, id: string): Promise<Notice> {
  const [row] = await tx
    .select()
    .from(notices)
    .where(and(eq(notices.id, id), eq(notices.userId, userId)))
    .limit(1);
  if (!row) throw notFound(NOT_FOUND);
  return toNotice(row);
}

/**
 * `POST /me/notices/clear-all` (D-07, D-09): every open and seen notice of `userId` is marked done in one statement;
 * snoozed and done ones and anyone else's are untouched. When something moved, the owner's `user:` stream hears one
 * `notices.cleared { count }` (her other tabs refetch) and one audit row, actor the owner, records it with the count
 * only (never an id list, a title or a body). Nothing open answers `{ count: 0 }`: no event, no audit row.
 */
export async function clearAll(
  tx: Tx,
  deps: Pick<Core, "realtime" | "audit">,
  userId: string,
): Promise<NoticeClearAllResult> {
  const cleared = await tx
    .update(notices)
    .set({ state: "done", doneAt: sql`now()`, snoozedUntil: null, updatedAt: sql`now()` })
    .where(and(eq(notices.userId, userId), inArray(notices.state, ["open", "seen"])))
    .returning({ id: notices.id });
  const count = cleared.length;
  if (count === 0) return { count };
  const ev: NoticesClearedEvent = { count };
  await deps.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticesCleared, ev);
  await deps.audit.record(tx, {
    action: "notice.cleared_all",
    actorKind: "user",
    actorId: userId,
    userId,
    resourceType: "notice",
    resourceId: null,
    metadata: { count },
  });
  return { count };
}
