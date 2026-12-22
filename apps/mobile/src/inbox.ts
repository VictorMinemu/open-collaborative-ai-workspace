import { type InboxItem, InboxList, inboxItemId } from "../../../packages/contracts/src/approvals-inbox";
import { NoticeCount, NoticeList, NoticeTab } from "../../../packages/contracts/src/notices";
import { type Access, MobileError, type Principal, sameOwner } from "./identity";

export function itemId(row: InboxItem) {
  return inboxItemId(row);
}
export function itemKey(row: InboxItem) {
  return row.type + "." + itemId(row);
}
export async function loadApprovals(access: Access) {
  const list = InboxList.strict().safeParse(await access.request("GET", "/approvals-inbox"));
  if (!list.success || list.data.total < list.data.items.length) throw new MobileError("invalid");
  const { items, total } = list.data;
  if (new Set(items.map(itemKey)).size !== items.length) throw new MobileError("invalid");
  for (const item of items) {
    if (item.type === "connection_request") continue;
    if (item.type === "approval") {
      if (item.approval.status !== "pending") throw new MobileError("changed");
    } else if (
      !item.pointer ||
      item.question.state !== "pending" ||
      item.question.askedUserId !== access.owner.userId ||
      !item.question.canAnswer ||
      item.question.agentId !== item.agent.id
    )
      throw new MobileError("denied");
  }
  return { approvals: items, total };
}

type Continuation = Readonly<{ tab: NoticeTab }>;
// A page handle may only be followed within the same live session and tab.
// Server cursors are opaque. They are never reconstructed from a notice or an alert.
const pages = new WeakMap<Continuation, { owner: Principal; cursor: string }>();
export type Inbox = Awaited<ReturnType<typeof loadInbox>>;
export async function loadInbox(access: Access, tab: NoticeTab = "open", next: Continuation | null = null) {
  if (!NoticeTab.safeParse(tab).success) throw new MobileError("invalid");
  let cursor = "";
  if (next) {
    const saved = pages.get(next);
    if (!saved || next.tab !== tab || !sameOwner(saved.owner, access.owner)) throw new MobileError("invalid");
    cursor = saved.cursor;
  }
  const path = "/me/notices?tab=" + tab + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
  const [approvals, raw, count] = await Promise.all([
    loadApprovals(access),
    access.request("GET", path),
    access.request("GET", "/me/notices/count"),
  ]);
  const notices = NoticeList.strict().safeParse(raw),
    total = NoticeCount.strict().safeParse(count);
  if (!notices.success || !total.success) throw new MobileError("invalid");
  const { items, nextCursor } = notices.data;
  if (
    new Set(items.map((n) => n.id)).size !== items.length ||
    items.some((n) => (n.state === "seen" ? "open" : n.state) !== tab)
  )
    throw new MobileError("invalid");
  let more: Continuation | null = null;
  if (nextCursor !== null) {
    if (!/^[A-Za-z0-9_-]{1,200}$/u.test(nextCursor) || nextCursor === cursor)
      throw new MobileError("invalid");
    more = Object.freeze({ tab });
    pages.set(more, { owner: access.owner, cursor: nextCursor });
  }
  return { ...approvals, notices: items, tab, unseen: total.data.unseen, next: more };
}
