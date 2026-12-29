"use client";

import {
  type AcceptInvitationRequest,
  type CreateInvitationRequest,
  Invitation,
  InvitationList,
  MemberList,
  MeResponse,
  Ok,
  PublicInvitation,
  type SetupRequest,
  SetupStatusResponse,
  type SignInRequest,
} from "@ocw/contracts";
import { QueryCache, type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api, isApiError, isUnavailable, setUnauthorizedHandler } from "./api";
import { admissionScope, clearAdmissions } from "./work-admission";
import { clearHeldPrompts } from "./work-outbox";

export const queryKeys = {
  me: ["me"] as const,
  setupStatus: ["setup-status"] as const,
  members: ["members"] as const,
  invitations: ["invitations"] as const,
  publicInvitation: (id: string) => ["public-invitation", id] as const,
};

/** Do not retry auth / validation failures; retry transient errors once, quickly, so "can't reach" shows fast. */
function retryUnlessClientError(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

// ---- identity ----

/**
 * The signed-in member, or null. A `/me` that answered 401 means the session ended (revoked, signed out elsewhere,
 * deactivated) even though the cache still holds the last `/me`: TanStack Query keeps data on error. Every auth
 * guard decides with this one rule, so the app never renders a dead session and the sign-in page never sends it
 * back to the app (that ping-pong mounted the whole shell and its queries every frame, 07.8-29).
 */
export function signedInMe(me: { data?: MeResponse; error: unknown }): MeResponse | null {
  return me.data && !isApiError(me.error, 401) ? me.data : null;
}

/**
 * A 401 from any REST call (an upload, a mutation) re-fetches `/me` instead of leaving the screen stuck: if the
 * session really ended, `/me` answers 401 and the workspace guard opens sign-in (with `next`); if it did not,
 * nothing changes. A refetch already running is reused, so a burst of 401s costs one `/me`. Returns the release.
 */
export function recheckSessionOnUnauthorized(qc: QueryClient): () => void {
  const stop = setUnauthorizedHandler(() => {
    void qc.invalidateQueries({ queryKey: queryKeys.me }, { cancelRefetch: false });
  });
  // The start dialog may have unmounted before revocation or a workspace switch.
  let session = qc.getQueryData<MeResponse>(queryKeys.me)?.sessionId;
  const unsubscribe = qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.query.queryKey[0] !== queryKeys.me[0]) return;
    const state = qc.getQueryState<MeResponse>(queryKeys.me);
    if (isApiError(state?.error, 401)) clearAdmissions();
    else if (state?.data?.organization && state.data.user) {
      const next = state.data.sessionId;
      clearAdmissions(session && session !== next ? undefined : admissionScope(state.data));
      session = next;
    }
  });
  return () => {
    unsubscribe();
    stop();
  };
}

/**
 * What is on screen stays there while the server does not answer: a refresh nobody answered leaves the data it had, to
 * be read again (`refetchUnanswered`), and only a query with nothing to show fails. A refusal is an answer and fails.
 */
export function keepLoadedCache(): QueryCache {
  return new QueryCache({
    onError: (error, query) => {
      if (query.state.data === undefined || !isUnavailable(error)) return;
      query.setState({ status: "success", error: null });
    },
  });
}

/** What nobody answered is read again once the server is back. */
export function refetchUnanswered(qc: QueryClient): void {
  void qc.refetchQueries({
    type: "active",
    predicate: ({ state }) => state.isInvalidated || (state.status === "error" && isUnavailable(state.error)),
  });
}

/** Pass `enabled: false` to only observe the cached value (never triggers a request). */
export function useMe({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    enabled,
    queryKey: queryKeys.me,
    queryFn: ({ signal }) => api.get("/api/v1/me", { schema: MeResponse, signal }),
    retry: retryUnlessClientError,
    staleTime: 60_000,
  });
}

export function useSetupStatus(enabled = true) {
  return useQuery({
    enabled,
    queryKey: queryKeys.setupStatus,
    queryFn: ({ signal }) => api.get("/api/v1/setup/status", { schema: SetupStatusResponse, signal }),
    retry: retryUnlessClientError,
    staleTime: 30_000,
  });
}

export function useSetup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SetupRequest) => api.post("/api/v1/setup", { body, schema: MeResponse }),
    onSuccess: (me) => {
      qc.setQueryData(queryKeys.me, me);
      qc.setQueryData(queryKeys.setupStatus, { setupComplete: true });
    },
  });
}

export function useSignIn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: SignInRequest) => {
      try {
        await api.post("/api/auth/sign-in/email", { body });
      } catch (err) {
        if (isApiError(err) && (err.status === 401 || err.status === 400)) {
          throw new ApiRequestError(err.status, err.code, "Incorrect email or password");
        }
        throw err;
      }
      return api.get("/api/v1/me", { schema: MeResponse });
    },
    onSuccess: (me) => qc.setQueryData(queryKeys.me, me),
  });
}

export function useSignOut() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post("/api/auth/sign-out", { body: {} }),
    onSettled: () => {
      clearAdmissions();
      clearHeldPrompts();
      qc.clear();
    },
  });
}

// ---- invitations ----

export function usePublicInvitation(id: string) {
  return useQuery({
    queryKey: queryKeys.publicInvitation(id),
    queryFn: ({ signal }) => api.get(`/api/v1/invitations/${id}`, { schema: PublicInvitation, signal }),
    retry: retryUnlessClientError,
  });
}

export function useAcceptInvitation(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AcceptInvitationRequest) =>
      api.post(`/api/v1/invitations/${id}/accept`, { body, schema: MeResponse }),
    onSuccess: (me) => qc.setQueryData(queryKeys.me, me),
  });
}

export function useInvitations(enabled = true) {
  return useQuery({
    queryKey: queryKeys.invitations,
    queryFn: ({ signal }) => api.get("/api/v1/invitations", { schema: InvitationList, signal }),
    retry: retryUnlessClientError,
    enabled,
  });
}

export function useCreateInvitation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateInvitationRequest) =>
      api.post("/api/v1/invitations", { body, schema: Invitation }),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.invitations }),
  });
}

export function useRevokeInvitation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del(`/api/v1/invitations/${id}`, { schema: Ok }),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.invitations }),
  });
}

// ---- organization ----

export function useMembers() {
  return useQuery({
    queryKey: queryKeys.members,
    queryFn: ({ signal }) => api.get("/api/v1/members", { schema: MemberList, signal }),
    retry: retryUnlessClientError,
  });
}
