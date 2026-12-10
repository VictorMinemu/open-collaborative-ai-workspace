"use client";

import {
  ApprovalRequestUpdatedEvent,
  EventTypes,
  InboxList,
  QuestionUpdatedEvent,
  topic,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { useMe } from "./queries";
import { useTopic } from "./realtime";

/**
 * The viewer's Approvals inbox (07.24 D-01, D-02, D-04; UI-SPEC § 1, § 3): `GET /api/v1/approvals-inbox`, every pending
 * decision that is the viewer's and every unanswered question asked of them, from any agent and any conversation. The
 * server decides what is listed (the owning modules' decider rules, the resolver's readable set, D-36); these hooks only
 * read and render its answer. Read-only on purpose: an item is decided through the same route its in-chat card uses
 * (`useDecideApproval`, D-03), never from here.
 */

export const inboxKeys = { all: ["approvals-inbox"] as const };

/** 4xx answers are decisions (401, 403), never retried; a network or server error is tried once more. */
function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/**
 * The inbox, live. Read fresh whenever a surface showing it mounts (`refetchOnMount: "always"`, the 07.5-13 lesson: a
 * phone drawer unmounts with its count, so a cached value would lag), then kept current by `useInboxLiveUpdates`.
 */
export function useInbox() {
  useInboxLiveUpdates();
  return useQuery({
    queryKey: inboxKeys.all,
    queryFn: ({ signal }) => api.get("/api/v1/approvals-inbox", { schema: InboxList, signal }),
    retry: noRetryOn4xx,
    staleTime: 30_000,
    refetchOnMount: "always",
  });
}

/** How many decisions and questions wait for the viewer (the Approvals entry's count): the inbox `total`, 0 meanwhile. */
export function useInboxTotal(): number {
  return useInbox().data?.total ?? 0;
}

const NONE: Readonly<Record<string, number>> = Object.freeze({});

/** Pending items per readable conversation (the "Needs you" markers, D-04); never a conversation the viewer can't read. */
export function useInboxByConversation(): Readonly<Record<string, number>> {
  return useInbox().data?.byConversation ?? NONE;
}

/**
 * How many decisions and questions wait for the viewer, for the Agent nav entry (D-01; UI-SPEC § 4.3, R12): its dot
 * shows above 0 and its name says "{m} waiting for you". 0 meanwhile.
 */
export function useAgentNeedsYou(): number {
  return useInboxTotal();
}

/** The frames one inbox refresh already answered (see `inboxRefreshFor`). */
const refreshedFrames = new WeakSet<TopicFrame>();

/**
 * Whether a `user:` frame refreshes the inbox: `approval_request.updated {id, status}` or `question.updated
 * {questionId, state}` that parses, and only the first time this frame is seen. Every surface showing the inbox (each
 * agent chat row and team-bot DM row, the Agent nav, the Approvals entry) listens on the same stream and the realtime
 * client hands all of them one frame object, so one event refreshes the inbox once instead of once per row.
 */
export function inboxRefreshFor(frame: TopicFrame): boolean {
  if (frame.op !== "ev" || refreshedFrames.has(frame)) return false;
  const ok =
    frame.type === EventTypes.approvalRequestUpdated
      ? ApprovalRequestUpdatedEvent.safeParse(frame.data).success
      : frame.type === EventTypes.questionUpdated
        ? QuestionUpdatedEvent.safeParse(frame.data).success
        : false;
  if (ok) refreshedFrames.add(frame);
  return ok;
}

/**
 * `approval_request.updated {id, status}` and `question.updated {questionId, state}` on the viewer's own `user:` stream
 * (ids and states only): a request created, decided, expired or cancelled anywhere, or a question answered or expired,
 * refreshes the inbox. Frames that do not parse are ignored.
 */
export function useInboxLiveUpdates() {
  const qc = useQueryClient();
  const me = useMe({ enabled: false });
  const userId = me.data?.user.id ?? null;
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    if (inboxRefreshFor(frame)) void qc.invalidateQueries({ queryKey: inboxKeys.all });
  });
}
