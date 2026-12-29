import {
  type AgentCard,
  APP_COMPANY_KIND,
  APP_SHARE_KIND,
  type ApprovalDetail,
  type ApprovalRequestStatus,
  ApprovalRequestUpdatedEvent,
  EventTypes,
  QuestionUpdatedEvent,
  SETTINGS_CHANGE_KIND,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import { oncePerClient, refreshAfterReplay } from "./replay-refresh";

export type ApprovalRole = "decider" | "requester";

export const approvalKeys = {
  all: ["approvals"] as const,
  list: (role: ApprovalRole, status: ApprovalRequestStatus | null, kinds: string | null = null) =>
    ["approvals", "list", role, status ?? "any", kinds ?? "all"] as const,
  detail: (id: string) => ["approvals", "detail", id] as const,
  /** Prefix of every count (the live handler invalidates them all at once). */
  count: ["approvals", "count"] as const,
  countOf: (kinds: string) => ["approvals", "count", kinds] as const,
};

export const inboxKeys = { all: ["approvals-inbox"] as const };

/** A single event can reach several listeners on the same user stream. */
const firstInboxDelivery = oncePerClient();

type InboxUpdate = TopicFrame & { op: "ev" } & (
    | { type: typeof EventTypes.approvalRequestUpdated; data: ApprovalRequestUpdatedEvent }
    | { type: typeof EventTypes.questionUpdated; data: QuestionUpdatedEvent }
  );

export function inboxRefreshFor(qc: QueryClient, frame: TopicFrame): frame is InboxUpdate {
  if (frame.op !== "ev") return false;
  const ok =
    frame.type === EventTypes.approvalRequestUpdated
      ? ApprovalRequestUpdatedEvent.safeParse(frame.data).success
      : frame.type === EventTypes.questionUpdated
        ? QuestionUpdatedEvent.safeParse(frame.data).success
        : false;
  return ok && firstInboxDelivery(qc, frame);
}

/** Missed user events refresh all visible approval cards. A single new vote
 * refreshes only the affected request, even while its status stays pending. */
function approvalCardFilter(id?: string): QueryFilters {
  return {
    queryKey: ["chat", "card"],
    predicate: (q) => {
      const approval = (q.state.data as AgentCard | undefined)?.approval;
      return !!approval && (id === undefined || approval.id === id);
    },
  };
}

export function invalidateApprovalCards(qc: QueryClient, id?: string) {
  void qc.invalidateQueries(approvalCardFilter(id));
}

export function isProtectedReview(detail?: ApprovalDetail) {
  return (
    detail?.kind === "automation.change" ||
    detail?.kind === "work_zone.change" ||
    detail?.kind === SETTINGS_CHANGE_KIND ||
    detail?.kind === APP_SHARE_KIND ||
    detail?.kind === APP_COMPANY_KIND ||
    detail?.view?.type === "delegation" ||
    detail?.view?.type === "adaptive"
  );
}

export function onApprovalFrame(qc: QueryClient, frame: TopicFrame) {
  if (!inboxRefreshFor(qc, frame)) return;
  refreshAfterReplay(qc, { queryKey: inboxKeys.all });
  if (frame.type !== EventTypes.approvalRequestUpdated) return;
  const { id } = frame.data;
  refreshAfterReplay(qc, { queryKey: ["approvals", "list"] });
  refreshAfterReplay(qc, { queryKey: approvalKeys.count });
  const match = { queryKey: approvalKeys.detail(id), exact: true };
  const review = qc.getQueryCache().find<ApprovalDetail>(match);
  // Cancelling an access check normally restores the previous successful
  // result. Keep protected content hidden until the replacement read resolves.
  if (review && review.state.fetchStatus !== "idle" && isProtectedReview(review.state.data)) {
    review.reset();
  }
  refreshAfterReplay(qc, match);
  refreshAfterReplay(qc, approvalCardFilter(id));
  return id;
}

export function onApprovalsResync(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: approvalKeys.all });
  void qc.invalidateQueries({ queryKey: inboxKeys.all });
  invalidateApprovalCards(qc);
}
