"use client";

import {
  CONNECTOR_PROPOSAL_LIMITS,
  ConnectorProposalAdminList,
  ConnectorProposalAdminView,
  ConnectorProposalList,
  type ConnectorProposalStatus,
  McpServer,
  type ProposalApproveRequest,
  type ProposalRejectRequest,
  type ProposalTestRequest,
  ProposalTestResponse,
} from "@ocw/contracts";
import {
  type QueryClient,
  queryOptions,
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { mcpKeys } from "./mcp-queries";

/**
 * Connector proposals (07.26 D-27, D-28, D-47): a member proposes an MCP server by its address; an admin with
 * `mcp.manage` tests it with the settings they choose and approves it (the server pins the proposal's URL), or rejects
 * it. No optimistic state: every act waits for the server, then the three key families are read again.
 */

/** `all`: no status filter, i.e. the pending proposals and those decided in the last 30 days (the route's default). */
export type ProposalListStatus = ConnectorProposalStatus | "all";

/** The § 3.8 keys, plus where the review sheet keeps its last test answer (never fetched, only written). */
export const proposalKeys = {
  lists: ["connector-proposals"] as const,
  list: (status: ProposalListStatus) => ["connector-proposals", status] as const,
  ones: ["connector-proposal"] as const,
  one: (id: string) => ["connector-proposal", id] as const,
  mine: ["my-connector-proposals"] as const,
  test: (id: string) => ["connector-proposal-test", id] as const,
};

function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** The query options behind the hooks (also what tests fetch through a client). */
export const proposalQueries = {
  list: (status: ProposalListStatus) =>
    queryOptions({
      queryKey: proposalKeys.list(status),
      queryFn: ({ signal }) =>
        api.get(`/api/v1/connector-proposals${status === "all" ? "" : `?status=${status}`}`, {
          schema: ConnectorProposalAdminList,
          signal,
        }),
      retry: noRetryOn4xx,
    }),
  one: (id: string) =>
    queryOptions({
      queryKey: proposalKeys.one(id),
      queryFn: ({ signal }) =>
        api.get(`/api/v1/connector-proposals/${id}`, { schema: ConnectorProposalAdminView, signal }),
      retry: noRetryOn4xx,
    }),
  mine: () =>
    queryOptions({
      queryKey: proposalKeys.mine,
      queryFn: ({ signal }) =>
        api.get("/api/v1/me/connector-proposals", { schema: ConnectorProposalList, signal }),
      retry: noRetryOn4xx,
    }),
};

/** The organization's proposals (admins: `mcp.manage`), by status. */
export function useConnectorProposals(status: ProposalListStatus, enabled = true) {
  return useQuery({ ...proposalQueries.list(status), enabled });
}

/** One proposal as an admin sees it (proposer, decider, discovery hint); null = nothing open. */
export function useConnectorProposal(id: string | null) {
  return useQuery({ ...proposalQueries.one(id ?? ""), enabled: id !== null });
}

/** The member's own proposals: waiting ones, then those decided in the last 30 days. */
export function useMyProposals() {
  return useQuery(proposalQueries.mine());
}

/** Every proposal view: the admin lists, each proposal and the member's own list. */
export function invalidateProposals(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: proposalKeys.lists });
  void qc.invalidateQueries({ queryKey: proposalKeys.ones });
  void qc.invalidateQueries({ queryKey: proposalKeys.mine });
}

/**
 * A test's answer as the review sheet keeps it: the answer, the settings key it ran with (`settingsKeyOf`, a hash:
 * never a header value) and when it arrived. Kept per proposal for the test's 15 minutes, so the gate survives a
 * re-render; the server still re-checks the test id on approval (D-28).
 */
export interface ProposalTestRecord {
  answer: ProposalTestResponse;
  key: string;
  testedAt: string;
}

const TEST_MS = CONNECTOR_PROPOSAL_LIMITS.testMinutes * 60_000;

/** The last test of this proposal (null = none, or forgotten). */
export function useProposalTestRecord(id: string) {
  return useQuery<ProposalTestRecord | null>({
    queryKey: proposalKeys.test(id),
    queryFn: skipToken,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: TEST_MS,
  });
}

/** Drops the kept test (approved, stale or refused: the next approval needs a new one). */
export function forgetProposalTest(qc: QueryClient, id: string) {
  qc.setQueryData<ProposalTestRecord | null>(proposalKeys.test(id), null);
}

/**
 * `POST /connector-proposals/:id/test` with the sheet's current settings (the URL is the proposal's). The answer is
 * kept with the settings key it ran with; the typed values leave with the request (the mutation is dropped at once).
 */
export function useTestProposal(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ["connector-proposal-test", id],
    gcTime: 0,
    mutationFn: ({ body }: { body: ProposalTestRequest; key: string }) =>
      api.post(`/api/v1/connector-proposals/${id}/test`, { body, schema: ProposalTestResponse }),
    onSuccess: (answer, { key }) => {
      const record: ProposalTestRecord = { answer, key, testedAt: new Date().toISOString() };
      qc.setQueryData<ProposalTestRecord | null>(proposalKeys.test(id), record);
    },
    onSettled: () => invalidateProposals(qc),
  });
}

/** `POST /connector-proposals/:id/approve`: the test id binds the approval to the tested settings; answers the server. */
export function useApproveProposal(id: string) {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (body: ProposalApproveRequest) =>
      api.post(`/api/v1/connector-proposals/${id}/approve`, { body, schema: McpServer }),
    onSettled: () => {
      invalidateProposals(qc);
      void qc.invalidateQueries({ queryKey: mcpKeys.servers });
    },
  });
}

/** `POST /connector-proposals/:id/reject` with the optional reason (≤ 280, plain text). */
export function useRejectProposal(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ProposalRejectRequest) =>
      api.post<unknown>(`/api/v1/connector-proposals/${id}/reject`, { body }),
    onSettled: () => invalidateProposals(qc),
  });
}

/** `POST /connector-proposals/:id/withdraw`: the proposer takes a waiting proposal back. */
export function useWithdrawProposal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<unknown>(`/api/v1/connector-proposals/${id}/withdraw`),
    onSettled: () => invalidateProposals(qc),
  });
}
