import { NOTICE_LIMITS, type Notice, type NoticeLink, type NoticeList, type NoticeTab } from "@ocw/contracts";
import { notices, type Tx } from "@ocw/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import { notFound } from "../../lib/errors";

/**
 * Phase 07.24 (D-05, D-07, D-09): a person's own notices. Every query here runs in the person's tenant transaction AND
 * filters `user_id = <the caller>`: the strict owner-only RLS policy (`notices_owner_only`) is the backstop, never the
 * only filter. Nothing here writes a notice (lib/notices.ts does, through `app.insert_notice`) and nothing is audited:
 * reading and marking one's own notices is personal reading state, like read markers (D-09).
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

/** The states each tab lists: seen notices stay in Open, dimmed (UI-SPEC CD-1). */
const TAB_STATES: Readonly<Record<NoticeTab, Array<Notice["state"]>>> = {
  open: ["open", "seen"],
  snoozed: ["snoozed"],
  done: ["done"],
};

/** One page of `userId`'s notices in `tab`, newest first. */
export async function listNotices(tx: Tx, userId: string, p: { tab: NoticeTab }): Promise<NoticeList> {
  const rows = await tx
    .select()
    .from(notices)
    .where(and(eq(notices.userId, userId), inArray(notices.state, TAB_STATES[p.tab])))
    .orderBy(desc(notices.createdAt), desc(notices.id))
    .limit(NOTICE_LIMITS.pageSize);
  return { items: rows.map(toNotice), nextCursor: null };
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
