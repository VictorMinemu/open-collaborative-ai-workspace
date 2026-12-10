import { INBOX_LIMIT, type InboxItem, type InboxList } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { ApprovalService } from "../approval";

/**
 * The viewer's approvals inbox (07.24, AGS2-01; D-01, D-02, D-03, D-36): every pending request the viewer may decide,
 * from any agent and any conversation, in one list. Aggregation only: who decides is each kind's own `canDecide` in
 * the approval module (asked through its public interface, never a SQL of this module's), and every item is decided
 * through the route its in-chat card already uses. This module reads; it never writes.
 */
export interface InboxService {
  list(tx: Tx, viewerUserId: string): Promise<InboxList>;
}

export function createInboxService(deps: {
  approvals: Pick<ApprovalService, "pendingForViewer">;
}): InboxService {
  return {
    async list(tx, viewerUserId) {
      const { items, total } = await deps.approvals.pendingForViewer(tx, viewerUserId, {
        limit: INBOX_LIMIT,
      });
      return {
        // Pointers (and the per-conversation counts) come with plan 07.24-16, only for conversations the viewer reads;
        // until then no item has one, so every item drops where it was raised (D-36).
        items: items.map((p) =>
          withoutWhere({ type: "approval", approval: p.summary, decision: p.decision, pointer: null }),
        ),
        total,
        byConversation: {},
      };
    },
  };
}

/**
 * D-36: an item with no pointer (the viewer cannot read the conversation it was raised in) says nothing about that
 * conversation. Its headline loses `origin` (the conversation's kind and name), and a `tool.call` headline loses its
 * `context`, which is the origin's label by construction ("# legal", "DM"). Items with a pointer are left as they are.
 */
function withoutWhere(item: InboxItem): InboxItem {
  if (item.pointer !== null || item.type !== "approval" || !item.approval.headline) return item;
  const { origin: _origin, ...headline } = item.approval.headline;
  return {
    ...item,
    approval: {
      ...item.approval,
      headline: item.approval.kind === "tool.call" ? { ...headline, context: null } : headline,
    },
  };
}
