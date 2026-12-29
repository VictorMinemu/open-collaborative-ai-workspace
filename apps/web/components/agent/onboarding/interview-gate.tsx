"use client";

import {
  type ConnectLanguage,
  connectLanguage,
  MemoryScopeList,
  type OnboardingState,
  PROFILE_FILE_NAME,
} from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { UserRound } from "lucide-react";
import Link from "next/link";
import { Button, buttonVariants } from "@/components/ui/button";
import { api, isApiError } from "@/lib/api";
import { memoryKeys, useMemoryFile } from "@/lib/memory-queries";
import { personalScopeIdOf, useOnboarding } from "@/lib/onboarding-queries";
import { cn } from "@/lib/utils";
import { type AgentRoute, welcomePath } from "../model";

/**
 * Phase 35 (D-17, D-18; UI-SPEC revision block, "The interview gate"): leaving the stage does not unlock the agent.
 * While an agent's interview is `running`, every Agent section route of that agent lands on the stage, except the stage
 * itself and the interview conversation; the right dock, the chat window and quick chat show `InterviewGateNotice`
 * instead of any other chat of that agent.
 *
 * This is product flow, not access control (T-35-19-01): the API keeps serving every chat to its owner. It reads only
 * the owner's existing onboarding row (`useOnboarding`); a pending read waits, a failed read opens, and a done, skipped
 * or row-less agent (D-18: the one-time offer and its decline) is never gated.
 *
 * D-20: only the first interview locks the agent, the one before any confirmed `PROFILE.md` exists. A `/perfil` re-run
 * after a saved profile never gates. The profile's existence comes from the existing memory reads (the owner's personal
 * scope with the agent, then `PROFILE.md` there; 404 = none), fetched only while an interview runs.
 */

/** What the gate knows about one agent's interview: the onboarding read, reduced. */
export interface InterviewGateRead {
  pending: boolean;
  failed: boolean;
  /** The owner's row; null for a 404 (a team bot or someone else's agent). */
  state: OnboardingState | null | undefined;
  /** D-20: a confirmed `PROFILE.md` already exists, so a running interview is a re-run and never gates. */
  hasProfile?: boolean;
}

export type InterviewGateDecision = "pending" | "open" | "stage";

/** The routes that belong to one agent (viewer-wide pages, quick chat and unknown routes are never gated). */
const AGENT_SCOPED: ReadonlySet<AgentRoute["kind"]> = new Set([
  "home",
  "agent",
  "chat",
  "chatById",
  "new",
  "scheduled",
  "whatsapp",
  "files",
  "import",
  "follow-ups",
  "missions",
]);

/**
 * The gate for `route` of the agent whose interview `read` describes. `home` stands for `/agent` with that agent
 * selected. The stage (`welcome`) decides on its own read and is always open.
 */
export function interviewGate(route: AgentRoute, read: InterviewGateRead): InterviewGateDecision {
  if (!AGENT_SCOPED.has(route.kind)) return "open";
  if (read.failed) return "open";
  if (read.pending) return "pending";
  const state = read.state;
  if (state?.status !== "running") return "open";
  if (read.hasProfile) return "open";
  if ((route.kind === "chat" || route.kind === "chatById") && route.chatId === state.conversationId)
    return "open";
  return "stage";
}

const NO_AGENT: InterviewGateRead = { pending: false, failed: false, state: null };

/**
 * `useOnboarding(agentId)` reduced for the gate, and the decision for a route. `agentId` null (no agent, the Bots
 * module off) reads as open and makes no request.
 */
export function useInterviewGate(agentId: string | null) {
  const q = useOnboarding(agentId ?? "", { enabled: !!agentId });
  const running = !!agentId && q.data?.status === "running";
  // D-20: the owner's memory scopes (the same query and cache as `useMemoryScopes`) and PROFILE.md, only while running.
  const scopes = useQuery({
    queryKey: memoryKeys.scopes,
    queryFn: ({ signal }) => api.get("/api/v1/memory/scopes", { schema: MemoryScopeList, signal }),
    retry: false,
    enabled: running,
  });
  const scopeId = running ? personalScopeIdOf(scopes.data?.scopes, agentId) : null;
  const profile = useMemoryFile(scopeId, scopeId ? PROFILE_FILE_NAME : null);
  const read = gateRead(agentId, q, running, scopes, scopeId, profile);
  return {
    read,
    /** The interview conversation while it runs, else null. */
    conversationId: read.state?.status === "running" ? read.state.conversationId : null,
    decide: (route: AgentRoute) => interviewGate(route, read),
  };
}

interface QueryLike<T> {
  isPending: boolean;
  isError: boolean;
  data?: T | undefined;
  error?: unknown;
}

/** The reads folded into one: any pending read waits, any failed read opens (a missing PROFILE.md is no profile). */
function gateRead(
  agentId: string | null,
  row: QueryLike<OnboardingState | null>,
  running: boolean,
  scopes: QueryLike<unknown>,
  scopeId: string | null,
  profile: QueryLike<unknown>,
): InterviewGateRead {
  if (!agentId) return NO_AGENT;
  if (row.isPending) return { pending: true, failed: false, state: undefined };
  if (row.isError) return { pending: false, failed: true, state: undefined };
  const state = row.data;
  if (!running) return { pending: false, failed: false, state };
  if (scopes.isPending) return { pending: true, failed: false, state };
  if (scopes.isError) return { pending: false, failed: true, state };
  // No personal scope with the agent yet: no profile was ever confirmed.
  if (!scopeId) return { pending: false, failed: false, state, hasProfile: false };
  if (profile.isPending) return { pending: true, failed: false, state };
  if (profile.isError) {
    if (isApiError(profile.error, 404)) return { pending: false, failed: false, state, hasProfile: false };
    return { pending: false, failed: true, state };
  }
  return { pending: false, failed: false, state, hasProfile: profile.data != null };
}

export const GATE_COPY: Record<ConnectLanguage, { heading: string; body: string; action: string }> = {
  es: {
    heading: "{agent} todavía te está conociendo",
    body: "Termina la entrevista y tendrás el resto de sus chats.",
    action: "Seguir la entrevista",
  },
  en: {
    heading: "{agent} is still getting to know you",
    body: "Finish the interview to use its other chats.",
    action: "Continue the interview",
  },
};

/** The browser's language by the strip's rule (English outside a browser). */
function gateLanguage(): ConnectLanguage {
  return connectLanguage(typeof navigator === "undefined" ? null : navigator.language);
}

/**
 * The short notice a surface shows instead of another chat of an agent whose interview runs. Styled as the surfaces'
 * own unavailable states (no new token). The agent's name is plain text, kept to two lines (T-35-19-03). The action is
 * a link to the stage, or `onContinue` when the surface must do something else (the window, quick chat, the sheet).
 * `compact` (quick chat's 168 px card) drops the icon and tightens the spacing so the action stays in view.
 */
export function InterviewGateNotice({
  agentName,
  agentId,
  onContinue,
  lang,
  compact = false,
}: {
  agentName: string;
  agentId: string;
  onContinue?: () => void;
  lang?: ConnectLanguage;
  compact?: boolean;
}) {
  const copy = GATE_COPY[lang ?? gateLanguage()];
  const [before, after = ""] = copy.heading.split("{agent}");
  const action = cn(buttonVariants({ size: "sm" }), "max-lg:h-11 max-lg:px-4");
  return (
    <div
      role="status"
      data-testid="interview-gate-notice"
      data-compact={compact ? "true" : undefined}
      className={cn(
        "flex min-h-0 flex-1 flex-col items-center justify-center text-center",
        compact ? "gap-2 px-4 py-2" : "gap-3 p-6",
      )}
    >
      {compact ? null : (
        <span
          aria-hidden
          className="flex size-9 items-center justify-center rounded-full bg-muted text-muted-foreground"
        >
          <UserRound className="size-4" />
        </span>
      )}
      <div className={cn("flex flex-col", compact ? "max-w-md gap-0.5" : "max-w-xs gap-1")}>
        <p
          className={cn(
            "font-semibold text-sm [overflow-wrap:anywhere]",
            compact ? "line-clamp-1" : "line-clamp-2",
          )}
        >
          {before}
          <span data-testid="interview-gate-agent">{agentName}</span>
          {after}
        </p>
        <p className="text-[13px] text-muted-foreground">{copy.body}</p>
      </div>
      {onContinue ? (
        <Button
          size="sm"
          className="max-lg:h-11 max-lg:px-4"
          onClick={onContinue}
          data-testid="interview-gate-continue"
        >
          {copy.action}
        </Button>
      ) : (
        <Link href={welcomePath(agentId)} className={action} data-testid="interview-gate-continue">
          {copy.action}
        </Link>
      )}
    </div>
  );
}
