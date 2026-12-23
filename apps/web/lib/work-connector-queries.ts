"use client";

import {
  ConnectCardView,
  EventTypes,
  WorkConnectorCallsResponse,
  WorkSessionEventPayload,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { type QueryClient, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api, isApiError } from "./api";
import { approvalKeys } from "./approval-cache";
import { connectRequestKeys } from "./connect-queries";
import { refreshAfterReplay } from "./replay-refresh";
import { useWorkSessionScope } from "./workzone-queries";

/**
 * Phase 07.42-16 (ADR-0117 §3, §6): the connector calls and the connect cards of a Work Zone session. The session's
 * stream only says that one changed (ids and a state); each viewer reads the names over their own route, and what one
 * person was shown is never another's: the keys hold the signed-in viewer (`currentCheckoutViewer`).
 */

const callsKey = (sessionId: string) => ["wz", "connector-calls", sessionId] as const;

const refused = (error: unknown) => isApiError(error) && error.status >= 400 && error.status < 500;
/** 60 card readings a minute per person: one too many is asked for again after this. */
const TOO_MANY_MS = 30_000;

const POLL_MS = 4_000;
const GOES_ON: ReadonlySet<string> = new Set(["awaiting_approval", "running"]);

/**
 * `GET /work-sessions/:id/connector-calls?promptId=`: the calls of one prompt, the oldest first. `poll`: away from the
 * session's own page nothing says that a call moved on, so it is asked again until every call ended.
 */
export function connectorCallsOptions(
  sessionId: string,
  promptId: string | null,
  viewer: string | null,
  { poll = false }: { poll?: boolean } = {},
) {
  return queryOptions({
    queryKey: [...callsKey(sessionId), promptId, viewer] as const,
    enabled: !!viewer && !!promptId,
    queryFn: ({ signal }) =>
      api.get(
        `/api/v1/work-sessions/${encodeURIComponent(sessionId)}/connector-calls?promptId=${encodeURIComponent(promptId ?? "")}`,
        { schema: WorkConnectorCallsResponse, signal },
      ),
    select: (answer) => answer.calls,
    // Read again on every event of a call, and on coming back: nobody listened meanwhile.
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnMount: "always",
    refetchInterval: ({ state }) =>
      poll && state.data?.calls.some((call) => GOES_ON.has(call.state)) ? POLL_MS : false,
    retry: (failures, error) => !refused(error) && failures < 2,
  });
}

/** `GET /connect/:requestId`: a session's connect card. 404 = not this viewer's to see, or gone. */
export function workConnectCardOptions(requestId: string, viewer: string | null) {
  return queryOptions({
    queryKey: [...connectRequestKeys.view(requestId), viewer] as const,
    enabled: !!viewer,
    queryFn: ({ signal }) =>
      api.get(`/api/v1/connect/${encodeURIComponent(requestId)}`, { schema: ConnectCardView, signal }),
    staleTime: Number.POSITIVE_INFINITY,
    // It can hold what only its asker may read: forgotten once the row leaves the page.
    gcTime: 0,
    retry: (failures, error) => (isApiError(error, 429) || !refused(error)) && failures < 2,
    retryDelay: (_failures, error) => (isApiError(error, 429) ? TOO_MANY_MS : 600),
  });
}

/**
 * The session's stream missed events while the connection was down, or the viewer's rights changed: both begin a new
 * scope. What is on screen stays (a key half typed in a card too) until the server answers.
 */
function useReadAgain(sessionId: string, queryKey: readonly unknown[]) {
  const qc = useQueryClient();
  const { generation } = useWorkSessionScope(sessionId);
  const seen = useRef(generation);
  const key = useRef(queryKey);
  key.current = queryKey;
  useEffect(() => {
    if (seen.current === generation) return;
    seen.current = generation;
    refreshAfterReplay(qc, { queryKey: key.current, exact: true });
  }, [qc, generation]);
}

export function useConnectorCalls(sessionId: string, promptId: string | null, how: { poll?: boolean } = {}) {
  const { viewer } = useWorkSessionScope(sessionId);
  const options = connectorCallsOptions(sessionId, promptId, viewer, how);
  useReadAgain(sessionId, options.queryKey);
  return useQuery(options);
}

/** The card for this viewer, or null: not read yet, or not theirs to see any more. */
export function useWorkConnectCard(sessionId: string, requestId: string): ConnectCardView | null {
  const { viewer } = useWorkSessionScope(sessionId);
  const options = workConnectCardOptions(requestId, viewer);
  useReadAgain(sessionId, options.queryKey);
  const card = useQuery(options);
  return isApiError(card.error, 404) ? null : (card.data ?? null);
}

/** A frame of the session's own stream: what it names is read again. Its content is never shown. */
export function onWorkConnectorFrame(qc: QueryClient, sessionId: string, frame: TopicFrame): void {
  if (frame.op !== "ev" || frame.type !== EventTypes.workSessionEvent || frame.topic !== `ws:${sessionId}`)
    return;
  const event = WorkSessionEventPayload.safeParse(frame.data).data?.event;
  if (event?.type === "connector.call") {
    refreshAfterReplay(qc, { queryKey: callsKey(sessionId) });
    if (event.approvalId)
      refreshAfterReplay(qc, { queryKey: approvalKeys.detail(event.approvalId), exact: true });
  } else if (event?.type === "connector.card")
    refreshAfterReplay(qc, { queryKey: connectRequestKeys.view(event.cardId) });
}
