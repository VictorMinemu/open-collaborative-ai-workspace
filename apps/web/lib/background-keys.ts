"use client";
import { type QueryClient, type QueryFilters, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError, type Schema } from "./api";
import { currentBackgroundViewer, useBackgroundViewer } from "./background-viewer";

type Resource = "follow-ups" | "missions" | "pulse" | "my-pulse" | "sources" | "tasks" | "routines";
export const backgroundKey = (
  viewer: string | undefined,
  agentId: string,
  resource: Resource,
  id?: string | null,
) => ["background", viewer, agentId, resource, ...(id ? [id] : [])] as const;
/** Approval updates contain an opaque id. Re-read exactly those projections
 * which exposed it to this viewer. After missed events, refresh all of this viewer’s tasks with linked approvals. */
export function helperDecisionFilter(viewer: string, approvalId?: string): QueryFilters {
  return {
    queryKey: ["background", viewer],
    predicate: (q) => {
      if (q.queryKey[3] !== "tasks") return false;
      const data = q.state.data as { helpers?: Array<{ approvalId?: string | null }> } | null;
      return !!data?.helpers?.some(
        (h) => !!h.approvalId && (approvalId === undefined || h.approvalId === approvalId),
      );
    },
  };
}

export function invalidateHelperDecision(qc: QueryClient, viewer: string | undefined, approvalId?: string) {
  if (viewer) return qc.invalidateQueries(helperDecisionFilter(viewer, approvalId));
}

export function forgetBackground(qc: QueryClient, viewer: string, agentId: string) {
  const queryKey = ["background", viewer, agentId] as const;
  void qc.cancelQueries({ queryKey });
  qc.removeQueries({ queryKey });
}

export type ReadState<T> = { kind: "loading" | "unavailable" | "error" } | { kind: "ready"; data: T };
export function readState<T>({
  data,
  error,
  isFetching,
}: {
  data: T | undefined;
  error: unknown;
  isFetching: boolean;
}): ReadState<T> {
  if (error && isApiError(error) && [401, 403, 404, 410].includes(error.status))
    return { kind: "unavailable" };
  if (isFetching) return { kind: "loading" };
  if (error) return { kind: "error" };
  return data === undefined ? { kind: "loading" } : { kind: "ready", data };
}

/** Revocation replaces the cached projection itself, including any previous
 * data held while refetching. Other viewers and conversations stay independent. */
export function clearConversationDetails(qc: QueryClient, viewer: string, conversationId: string) {
  const entries = qc.getQueriesData<{ conversationId?: string; items?: Array<{ conversationId?: string }> }>({
    queryKey: ["background", viewer],
  });
  for (const [queryKey, data] of entries) {
    if (
      data?.conversationId !== conversationId &&
      !data?.items?.some((i) => i.conversationId === conversationId)
    )
      continue;
    void qc.cancelQueries({ queryKey, exact: true }, { revert: false });
    qc.setQueryData(queryKey, null);
  }
}
export async function guardedBackgroundRead<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (isApiError(error) && [401, 403, 404, 410].includes(error.status)) return null;
    throw error;
  }
}

/** The last response of a disabled or changed principal is never a placeholder for the next one. */
export function useBackgroundRead<T>(
  agentId: string,
  resource: Resource,
  id: string | null,
  path: string,
  schema: Schema<T>,
  enabled = true,
) {
  const viewer = useBackgroundViewer(),
    qc = useQueryClient();
  const key = backgroundKey(viewer, agentId, resource, id);
  const query = useQuery({
    queryKey: key,
    enabled: enabled && !!viewer && !!agentId,
    queryFn: async ({ signal }) => {
      const result = await guardedBackgroundRead(() => api.get(path, { schema, signal }));
      if (signal.aborted || !viewer || currentBackgroundViewer(qc) !== viewer)
        throw new Error("This item is unavailable.");
      return result;
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
  });
  const state: ReadState<T> =
    viewer && enabled && query.data !== null
      ? readState<T>({ data: query.data ?? undefined, error: query.error, isFetching: query.isFetching })
      : { kind: "unavailable" };
  return { key, state, viewer, retry: () => void query.refetch() };
}
