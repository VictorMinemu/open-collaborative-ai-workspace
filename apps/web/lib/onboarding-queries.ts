"use client";

import {
  type MemoryScope,
  type OnboardingActionRequest,
  OnboardingLocale,
  OnboardingState,
  PROFILE_FILE_NAME,
  type ProfileSaveRequest,
  ProfileSaveResponse,
} from "@ocw/contracts";
import {
  type QueryClient,
  queryOptions,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { refreshCard } from "./card-queries";
import { inboxKeys } from "./inbox-queries";
import { memoryKeys, useMemoryScopes } from "./memory-queries";

/**
 * Phase 07.26 (D-01, D-02, D-06, D-11, D-60; UI-SPEC § 1, § 2.2, § 9): the owner's interview with a personal agent and
 * the profile card's Save. The API decides everything (who may see the row, what a start, a skip or a save does); these
 * hooks only read and write it. Nothing is optimistic: the strip and the card change only from the server's answer.
 */

export const onboardingKeys = {
  all: ["onboarding"] as const,
  /** § 3.8: the owner's onboarding row for one agent. */
  state: (agentId: string) => ["onboarding", agentId] as const,
  /** The start / skip / decline mutations of one agent (the strips read which one is in flight). */
  action: (agentId: string) => ["onboarding", agentId, "action"] as const,
};

const onboardingPath = (agentId: string) => `/api/v1/agents/${encodeURIComponent(agentId)}/onboarding`;

/** 4xx answers are decisions (404 = a team bot or someone else's agent), never retried. */
function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** `GET /agents/:id/onboarding`; a 404 reads as null (no offer, no strip: D-11). */
export function onboardingQuery(agentId: string) {
  return queryOptions({
    queryKey: onboardingKeys.state(agentId),
    queryFn: async ({ signal }): Promise<OnboardingState | null> => {
      try {
        return await api.get(onboardingPath(agentId), { schema: OnboardingState, signal });
      } catch (err) {
        if (isApiError(err, 404)) return null;
        throw err;
      }
    },
    retry: noRetryOn4xx,
  });
}

/** The owner's interview state with `agentId` (plan 31 enables it only in the owner's chats with a personal agent). */
export function useOnboarding(agentId: string, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({ ...onboardingQuery(agentId), enabled: enabled && !!agentId });
}

/** The browser's language when it is a tag the API accepts (a hint for the interview's language, D-02). */
export function browserLocale(): string | undefined {
  if (typeof navigator === "undefined") return undefined;
  const parsed = OnboardingLocale.safeParse(navigator.language);
  return parsed.success ? parsed.data : undefined;
}

/** `POST /agents/:id/onboarding` (start, skip, decline): the answer replaces the cached state, never a guess. */
export function useOnboardingAction(agentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: onboardingKeys.action(agentId),
    mutationFn: (body: OnboardingActionRequest) =>
      api.post(onboardingPath(agentId), { body, schema: OnboardingState }),
    onSuccess: (next) => qc.setQueryData(onboardingKeys.state(agentId), next),
  });
}

/** The action in flight for `agentId` (from any mounted strip), or null. */
export function useOnboardingPending(agentId: string): OnboardingActionRequest["action"] | null {
  const pending = useMutationState({
    filters: { mutationKey: onboardingKeys.action(agentId), status: "pending" },
    select: (m) => (m.state.variables as OnboardingActionRequest | undefined)?.action ?? null,
  });
  return pending.find((a) => a !== null) ?? null;
}

/** Which strip the composer's note slot shows (UI-SPEC § 1.2, § 1.6); null while loading and after the interview. */
export type InterviewStripKind = "offer" | "running";

/**
 * The strip rule plan 31 calls. The offer only in the agent's first chat (its DM) while the API says `offered` (an
 * agent from before 07.26 with no row); the running strip only in the conversation the row names (the interview lives
 * in one conversation). Nothing while the row loads, failed to load or is done or skipped (N2).
 */
export function interviewStripFor(
  state: OnboardingState | null | undefined,
  ctx: { conversationId: string; firstChat: boolean },
): InterviewStripKind | null {
  if (!state) return null;
  if (state.status === "running") {
    return state.conversationId !== null && state.conversationId === ctx.conversationId ? "running" : null;
  }
  if (state.status === null && state.offered && ctx.firstChat) return "offer";
  return null;
}

// ---------------------------------------------------------------- the profile card's Save (D-06, D-07, D-47)

/**
 * `POST /memory/profile-proposals/:id/save`: `:id` is the `memory.profile` approval request the card mirrors
 * (`card.approval.id`, 07.26-10's clarification). `content` absent saves the card as proposed (Save); present, the
 * edited Markdown (Edit → Save profile).
 */
export function saveProfile(approvalId: string, body: ProfileSaveRequest) {
  return api.post(`/api/v1/memory/profile-proposals/${encodeURIComponent(approvalId)}/save`, {
    body,
    schema: ProfileSaveResponse,
  });
}

/**
 * After a saved profile: the card reads its decided state from the server, the Approvals row leaves, the memory scope's
 * files show the new PROFILE.md and the strip leaves (the row is `done`).
 */
export async function afterProfileSaved(
  qc: QueryClient,
  messageId: string,
  saved: ProfileSaveResponse,
): Promise<void> {
  await Promise.all([
    refreshCard(qc, messageId),
    qc.invalidateQueries({ queryKey: inboxKeys.all }),
    qc.invalidateQueries({ queryKey: memoryKeys.files(saved.scopeId) }),
    qc.invalidateQueries({ queryKey: memoryKeys.file(saved.scopeId, PROFILE_FILE_NAME) }),
    qc.invalidateQueries({ queryKey: onboardingKeys.all }),
  ]);
}

/** The card's one-tap Save of the profile it shows (`messageId` is the card's message). */
export function useProfileSave(messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ approvalId, body }: { approvalId: string; body: ProfileSaveRequest }) =>
      saveProfile(approvalId, body),
    // Not awaited: the person's Save is done when the server answered; the refreshes follow.
    onSuccess: (saved) => void afterProfileSaved(qc, messageId, saved),
  });
}

/** The viewer's personal memory scope with `agentId` (where `PROFILE.md` lives), from the scopes they can read. */
export function personalScopeIdOf(
  scopes: readonly Pick<MemoryScope, "id" | "kind" | "agentId">[] | undefined,
  agentId: string | null | undefined,
): string | null {
  if (!scopes || !agentId) return null;
  return scopes.find((s) => s.kind === "personal" && s.agentId === agentId)?.id ?? null;
}

/** `personalScopeIdOf` over `GET /memory/scopes` (null while it loads or when there is none yet). */
export function usePersonalScopeId(agentId: string | null | undefined): string | null {
  const scopes = useMemoryScopes();
  return personalScopeIdOf(scopes.data?.scopes, agentId);
}

/** The Edit dialog's read of the current `PROFILE.md` for the conflict view (never the card's text). */
export const profileEditKeys = {
  current: (approvalId: string) => ["profile-edit", approvalId, "current"] as const,
};
