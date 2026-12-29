import { INBOX_LIMIT, type InboxItem, type InboxList, type InboxPointer } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { QuestionCards } from "../../lib/chat-agent-bridge";
import type { ApprovalService } from "../approval";
import { archivedChatsOf, type ConversationAccess, inboxAgentsOf, pointersFor } from "../chat";
import type { AdvancedInboxSource } from "../connectors";

/**
 * The viewer's approvals inbox (07.24, AGS2-01, AGS2-03; D-01, D-02, D-03, D-04, D-36): every pending request the viewer
 * may decide, every unanswered question asked of the viewer and any open connection request they can administer.
 * Aggregation only: who decides is each kind's own `canDecide` in the approval module and the question provider's own
 * "asked of the viewer" rule (both asked through public interfaces, never a SQL of this module's), where an item points
 * is the chat module's readable set (`pointersFor`), and every item is decided through the route its in-chat card already
 * uses. This module reads; it never writes.
 */
export interface InboxService {
  list(tx: Tx, viewerUserId: string): Promise<InboxList>;
}

/**
 * Questions read per inbox (every open one of the viewer, for the count and the markers): the approval scan's bound.
 * A person has at most `ASK_LIMITS.openPerConversation` open questions per conversation.
 */
const QUESTION_SCAN_LIMIT = 1000;

export function createInboxService(deps: {
  approvals: Pick<ApprovalService, "pendingForViewer">;
  advancedConnections: () => AdvancedInboxSource | null;
  access: Pick<ConversationAccess, "readableIds">;
  /** The question provider agent-channel registers (`core.chatAgent.questionCards`); none = no question items. */
  questions: () => Pick<QuestionCards, "pendingFor"> | null;
}): InboxService {
  return {
    async list(tx, viewerUserId) {
      const approvals = await deps.approvals.pendingForViewer(tx, viewerUserId, { limit: INBOX_LIMIT });
      const questions =
        (await deps.questions()?.pendingFor(tx, viewerUserId, { limit: QUESTION_SCAN_LIMIT })) ?? [];
      const advanced = await deps.advancedConnections()?.pendingFor(tx, viewerUserId);
      // One readable-set decision for every card at once (D-36).
      const pointers = await pointersFor(tx, deps.access, viewerUserId, [
        ...approvals.items.flatMap((p) => (p.cardMessageId ? [p.cardMessageId] : [])),
        ...questions.map((q) => q.cardMessageId),
        ...(advanced?.cardMessageId ? [advanced.cardMessageId] : []),
      ]);
      const pointerOf = (cardMessageId: string | null): InboxPointer | null =>
        (cardMessageId && pointers.get(cardMessageId)) || null;

      const approvalItems: Ranked[] = approvals.items.map((p) => ({
        rankAt: p.summary.expiresAt,
        id: p.summary.id,
        item: withoutWhere({
          type: "approval",
          approval: p.summary,
          decision: p.decision,
          pointer: pointerOf(p.cardMessageId),
        }),
      }));
      // A question is answered only from its card (`POST /cards/:messageId/answer` reads the conversation first): one
      // in a conversation the viewer can no longer read cannot be answered by them, so it is not theirs to list (D-02).
      const agents = await inboxAgentsOf(
        tx,
        questions.map((q) => q.view.agentId),
      );
      const questionItems: Ranked[] = questions.flatMap((q) => {
        const pointer = pointerOf(q.cardMessageId);
        const agent = agents.get(q.view.agentId);
        if (!pointer || !agent) return [];
        return [
          {
            rankAt: q.view.expiresAt,
            id: q.view.id,
            item: { type: "question" as const, question: q.view, agent, pointer },
          },
        ];
      });

      // ADR-0156: what waits in a chat the viewer archived is put away with it.
      const waiting = [...approvalItems, ...questionItems];
      const archived = await archivedChatsOf(
        tx,
        viewerUserId,
        waiting.flatMap(({ item }) => (item.pointer ? [item.pointer.conversationId] : [])),
      );
      const all = waiting.filter(({ item }) => !item.pointer || !archived.has(item.pointer.conversationId));
      const putAway = waiting.length - all.length;
      if (advanced) {
        const { id, waitingCount, openedAt, expiresAt, cardMessageId } = advanced;
        const target = pointerOf(cardMessageId);
        // Count and dates only. A chat title could itself name a requester or service.
        const pointer = target ? { ...target, where: { kind: target.where.kind, name: null } } : null;
        all.push({
          id,
          rankAt: openedAt,
          item: { type: "connection_request", request: { id, waitingCount, openedAt, expiresAt }, pointer },
        });
      }
      all.sort(byTime);
      const byConversation: Record<string, number> = {};
      for (const { item } of all) {
        // D-36: only a pointed item (a conversation the viewer reads) counts towards a marker.
        if (item.pointer) {
          const id = item.pointer.conversationId;
          byConversation[id] = (byConversation[id] ?? 0) + 1;
        }
      }
      return {
        items: all.slice(0, INBOX_LIMIT).map((r) => r.item),
        total: approvals.total + questionItems.length - putAway + (advanced ? 1 : 0),
        byConversation,
      };
    },
  };
}

interface Ranked {
  rankAt: string;
  id: string;
  item: InboxItem;
}

function byTime(a: Ranked, b: Ranked): number {
  const t = Date.parse(a.rankAt) - Date.parse(b.rankAt);
  if (t !== 0) return t;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * D-36: an item with no pointer (the viewer cannot read the conversation it was raised in) says nothing about that
 * conversation. Its headline loses `origin` (the conversation's kind and name), and a `tool.call` headline loses its
 * `context`, which is the origin's label by construction ("# legal", "DM"). Items with a pointer are left as they are.
 */
function withoutWhere(item: InboxItem): InboxItem {
  if (item.pointer !== null || item.type !== "approval") return item;
  const { subagent: _subagent, ...approval } = item.approval;
  if (approval.quorum) {
    const { quorum: _quorum, headline: _headline, ...safe } = approval;
    return {
      ...item,
      decision: "open",
      approval: {
        ...safe,
        requestedBy: { agentId: null, userId: null, displayName: "Action request" },
        decidedBy: null,
        decisionNote: null,
      },
    };
  }
  if (!item.approval.headline) return { ...item, approval };
  const { origin: _origin, ...headline } = item.approval.headline;
  return {
    ...item,
    approval: {
      ...approval,
      headline: item.approval.kind === "tool.call" ? { ...headline, context: null } : headline,
    },
  };
}
