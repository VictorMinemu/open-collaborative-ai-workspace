"use client";

import {
  ADAPTIVE_LIMITS,
  AdaptiveActivationDecision,
  AdaptiveActivationPreview,
  type AdaptiveCandidate,
  AdaptiveCandidates,
  AdaptiveConsent,
  AdaptiveDisclosure,
  AdaptiveEnrollmentRequest,
  AdaptiveList,
  AdaptiveNomination,
  AdaptiveOptions,
  type AdaptiveOutcome,
  AdaptiveOutcomes,
  type AdaptiveReason,
  AdaptiveReport,
  AdaptiveStatus,
  AdaptiveUndoActivation,
  adaptiveActivationChoices,
  adaptiveEnrollmentChoices,
  EventTypes,
  Member,
  MemberList,
  Ok,
  privateAction,
  ReviewLabel,
  ROLE_LABELS,
  reviewChoiceLabel,
  reviewChoices,
  topic,
} from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PrivateChange } from "@/components/keychain/private-confirmation";
import { isApiError } from "./api";
import { reviewDate } from "./delegation-queries";
import { privateRequest } from "./private-actions";
import { useMe } from "./queries";
import { useTopic } from "./realtime";

export const reasonText = {
  eligible:
    "The evidence meets the current limits. Only a separate administrator decision can change review.",
  pending: "An earlier lookup is still waiting for a result.",
  not_enrolled: "The member must review the disclosure first.",
  changed: "The action or its permissions changed. Review the current setup.",
  excluded: "This operation requires human review.",
  veto: "Past incidents still require review.",
  unresolved: "A result could not be confirmed. Do not resend the lookup.",
  insufficient_cases: "More completed human reviews are needed.",
  insufficient_dates: "Reviews must cover at least 14 different UTC dates.",
  insufficient_period: "The first and last qualifying results must be at least 14 days apart.",
  insufficient_reviewers: "Two independent reviewers must have made decisions.",
  insufficient_weight:
    "The weighted lower confidence bound must reach 95%. Fast decisions carry less weight.",
  stale: "The latest qualifying manual result is over 72 hours old.",
  invalid: "Evidence could not be verified.",
  expired: "The activation expired.",
  suspended: "The rule is suspended.",
  reported: "The member reported an incorrect result.",
  failed: "The lookup failed.",
  denied: "A reviewer rejected this lookup.",
  timeout: "The lookup timed out. Its result is uncertain.",
  undone: "A person ended automatic review for this lookup.",
  feedback: "A member gave negative feedback.",
} satisfies Record<AdaptiveReason, string>;

export function mayReviewActivation(v: AdaptiveStatus) {
  return (
    (v.state === "learning" || v.state === "held") &&
    !!v.enrolledAt &&
    !v.activationId &&
    v.evidence.reason === "eligible" &&
    !!v.evidence.firstAt &&
    !!v.evidence.lastAt &&
    // A calendar-date count can cross midnight with less than a full day elapsed.
    // Check the server's two endpoints here. Only the API judges freshness against its clock.
    Date.parse(v.evidence.lastAt) - Date.parse(v.evidence.firstAt) >=
      ADAPTIVE_LIMITS.elapsedDays * 86_400_000 &&
    v.evidence.reviewers >= 2 &&
    v.evidence.cases >= 30 &&
    v.evidence.dates >= ADAPTIVE_LIMITS.distinctDates &&
    v.evidence.lowerBound !== null &&
    v.evidence.lowerBound >= 0.95
  );
}
export function reportBody(item: AdaptiveOutcome) {
  const { ruleId, revision, occurrenceId, actionHash } = item;
  return item.mode === "automatic" && item.result === "succeeded" && !item.reported
    ? AdaptiveReport.parse({ ruleId, revision, occurrenceId, actionHash })
    : null;
}
const root = "/api/v1/adaptive";
export function versionOf(v: AdaptiveStatus) {
  return { ruleId: v.ruleId, revision: v.revision };
}
export const submitLookup = (agentId: string, installationId: string, id: number, signal: AbortSignal) =>
  privateRequest(`${root}/nominate`, AdaptiveCandidates.shape.items.element, {
    signal,
    body: AdaptiveNomination.parse({
      agentId,
      installationId,
      descriptor: "inventory_availability",
      arguments: { id },
    }),
  });
export const withdrawLookup = (v: AdaptiveCandidate, signal: AbortSignal) =>
  privateRequest(`${root}/withdraw`, Ok, { signal, body: { id: v.nominationId } });
export const consentLookup = (v: AdaptiveStatus, signal: AbortSignal) =>
  privateRequest(`${root}/consent`, AdaptiveDisclosure, {
    signal,
    body: AdaptiveConsent.parse({ ...versionOf(v), acknowledged: true, commitment: v.commitment }),
  });
export const endLookup = (v: AdaptiveStatus, signal: AbortSignal) =>
  privateRequest(`${root}/end`, Ok, { signal, body: versionOf(v) });
export const undoLookup = (v: AdaptiveStatus, signal: AbortSignal) =>
  privateRequest(`${root}/undo`, Ok, {
    signal,
    body: AdaptiveUndoActivation.parse({ ...versionOf(v), activationId: v.activationId }),
  });
export async function reportLookup(v: AdaptiveOutcome, signal: AbortSignal) {
  const body = reportBody(v);
  if (!body) throw new Error("This result cannot be reported");
  return privateRequest(`${root}/report`, Ok, { signal, body });
}
export async function reviewLookup(v: AdaptiveStatus, durationDays: number, signal: AbortSignal) {
  if (!mayReviewActivation(v)) throw new Error("Review required");
  return privateRequest(`${root}/activate/preview`, AdaptiveActivationPreview, {
    signal,
    body: { ...versionOf(v), durationDays },
  });
}

// The enrollment picker is the only consumer of these directory fields.
// Drop addresses, profile text and avatar URLs before caching the response.
const reviewerMember = Member.pick({
  userId: true,
  displayName: true,
  role: true,
  joinedAt: true,
  status: true,
});
const reviewerDirectory = MemberList.extend({ members: reviewerMember.array() });

export function reviewerChoices(
  members: readonly Pick<Member, "userId" | "displayName" | "role" | "joinedAt" | "status">[],
  requester: AdaptiveCandidate["requester"],
) {
  const active = members
    .filter(
      (p) =>
        p.status === "active" && p.userId !== requester.id && ReviewLabel.safeParse(p.displayName).success,
    )
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.userId.localeCompare(b.userId));
  const choices = reviewChoices(
    active.map((p) => ({ id: p.userId, name: p.displayName.trim(), role: p.role, joinedAt: p.joinedAt })),
    (p) => `${ROLE_LABELS[p.role]} · joined ${reviewDate(p.joinedAt)}`,
    [requester.name],
  );
  return choices.map((choice) => ({ id: choice.id, name: reviewChoiceLabel(choice) }));
}

export async function enrollChange(
  org: string,
  v: AdaptiveCandidate,
  people: { id: string; name: string }[],
): Promise<PrivateChange> {
  const body = AdaptiveEnrollmentRequest.parse({
    nominationId: v.nominationId,
    revision: v.revision,
    commitment: v.commitment,
    requesterId: v.requester.id,
    agentId: v.agent.id,
    installationId: v.installationId,
    descriptor: "inventory_availability",
    arguments: v.arguments,
    reviewers: people.map((p) => p.id),
  });
  const action = await privateAction("adaptive.enroll", org, body.revision, adaptiveEnrollmentChoices(body));
  return {
    action,
    summary: `Invite ${v.requester.name} to review ${v.agent.name} reading record ${v.arguments.id} at ${v.installation} (${v.destination}). Reviewers include ${people.map((p) => p.name).join(", ")}. A person still reviews each matching request.`,
    async apply(proof, signal) {
      await privateRequest(`${root}/enroll`, AdaptiveDisclosure, { signal, proof, body });
    },
  };
}
export async function activateChange(v: AdaptiveActivationPreview): Promise<PrivateChange> {
  const { rule, receipt, incidents } = v;
  if (!mayReviewActivation(rule) || Date.parse(receipt.expiresAt) <= Date.now())
    throw new Error("Review updated evidence");
  const body = AdaptiveActivationDecision.parse({
    ...versionOf(rule),
    receiptId: receipt.receiptId,
    commitment: receipt.commitment,
    reason: incidents.length ? "reviewed_incidents" : "verified_history",
    acknowledgedIncidents: incidents.map((i) => i.id),
  });
  const action = await privateAction(
    "adaptive.activate",
    rule.ruleId,
    rule.revision,
    adaptiveActivationChoices(body),
  );
  return {
    action,
    summary: `Allow only ${rule.agent.name} for ${rule.requester.name} to look up record ${rule.arguments.id} at ${rule.installation} (${rule.destination}) without the additional review until ${reviewDate(v.validUntil)}. ${incidents.length ? `You reviewed ${incidents.length} past incidents. ` : ""}Mandatory approvals still apply.`,
    async apply(proof, signal) {
      await privateRequest(`${root}/activate`, AdaptiveStatus, { signal, proof, body });
    },
  };
}

const channelName = "ocw-lookup-review";
export const adaptiveKey = (org: string, user: string, session: string, admin: boolean) =>
  ["adaptive", org, user, session, admin ? "review" : "mine"] as const;
const read = { retry: false, gcTime: 0, staleTime: 0, refetchOnMount: "always" as const };
export function useAdaptive(admin: boolean) {
  const me = useMe({ enabled: false });
  const who = me.isError ? null : me.data;
  const org = who?.organization.id ?? "",
    user = who?.user.id ?? "",
    session = who?.sessionId ?? "";
  const key = adaptiveKey(org, user, session, admin);
  const qc = useQueryClient();
  const rules = useQuery({
    ...read,
    queryKey: [...key, "rules"],
    enabled: !!session,
    queryFn: ({ signal }) =>
      privateRequest(admin ? `${root}/review/rules` : root, AdaptiveList, { signal, method: "GET" }),
  });
  const candidates = useQuery({
    ...read,
    queryKey: [...key, "proposals"],
    enabled: !!session,
    queryFn: ({ signal }) =>
      privateRequest(admin ? `${root}/review` : `${root}/nominations`, AdaptiveCandidates, {
        signal,
        method: "GET",
      }),
  });
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ["adaptive", org, user] });
    void qc.invalidateQueries({ queryKey: ["approvals", "reliability"] });
  }, [qc, org, user]);
  const changed = useCallback(
    (message: string) => {
      setError("");
      refresh();
      setNotice(message);
      if (typeof BroadcastChannel !== "undefined") {
        const channel = new BroadcastChannel(channelName);
        channel.postMessage("changed");
        channel.close();
      }
    },
    [refresh],
  );
  const failed = useCallback(
    (status: number) => {
      setError(
        status === 409
          ? "Review updated evidence. This decision has changed."
          : "The result could not be confirmed. Check the current status before trying again.",
      );
      setNotice("");
      refresh();
    },
    [refresh],
  );
  const run = async <T>(
    operation: (signal: AbortSignal) => Promise<T>,
    onSuccess: string | ((value: T) => void),
  ) => {
    if (!session || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await operation(controller.signal);
      if (!controller.signal.aborted) {
        if (typeof onSuccess === "string") changed(onSuccess);
        else onSuccess(result);
      }
    } catch (e) {
      if (!controller.signal.aborted) failed(isApiError(e) ? e.status : 0);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  };
  useTopic(user ? topic("user", user) : null, (frame) => {
    if (frame.op === "ev" && frame.type === EventTypes.approvalRequestUpdated) refresh();
  });
  useTopic(org ? topic("org", org) : null, (frame) => {
    if (
      frame.op === "ev" &&
      (frame.type === EventTypes.permissionRulesUpdated ||
        frame.type === EventTypes.memberUpdated ||
        frame.type === EventTypes.agentUpdated ||
        frame.type === EventTypes.agentDeleted ||
        frame.type === EventTypes.unitsUpdated)
    )
      refresh();
  });
  useEffect(() => {
    if (!session) return;
    const bus = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(channelName) : null;
    if (bus) bus.onmessage = refresh;
    function dismiss() {
      request.current?.abort();
      request.current = null;
      setBusy(false);
    }
    function hide() {
      if (document.hidden) dismiss();
    }
    window.addEventListener("online", refresh);
    window.addEventListener("pagehide", dismiss);
    document.addEventListener("visibilitychange", hide);
    return () => {
      request.current?.abort();
      request.current = null;
      bus?.close();
      window.removeEventListener("online", refresh);
      window.removeEventListener("pagehide", dismiss);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [session, refresh]);
  useEffect(() => {
    const deadlines = [
      ...(rules.data?.items ?? []).map((v) => v.expiresAt),
      ...(candidates.data?.items ?? []).map((v) => v.expiresAt),
    ];
    const now = Date.now(),
      next = Math.min(...deadlines.map((t) => (t ? Date.parse(t) : 0)).filter((t) => t > now));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(refresh, Math.min(2_000_000_000, next - now + 100));
    return () => window.clearTimeout(timer);
  }, [rules.data, candidates.data, refresh]);
  const unavailable = !session || rules.isError || candidates.isError;
  const loading = rules.isFetching || candidates.isFetching;
  return {
    org,
    user,
    session,
    key,
    refresh() {
      // An explicit refresh supersedes old text. Background events from
      // this very decision must leave the announcement in place.
      setNotice("");
      setError("");
      refresh();
    },
    changed,
    failed,
    busy,
    run,
    error,
    notice,
    loading,
    unavailable,
    items: unavailable || loading ? [] : (rules.data?.items ?? []),
    proposals: unavailable || loading ? [] : (candidates.data?.items ?? []),
  };
}
export type AdaptiveQueries = ReturnType<typeof useAdaptive>;
export function useReviewerRoster(q: AdaptiveQueries) {
  return useQuery({
    ...read,
    queryKey: [...q.key, "reviewer-roster"],
    enabled: !!q.session && q.key[4] === "review",
    queryFn: ({ signal }) => privateRequest("/api/v1/members", reviewerDirectory, { method: "GET", signal }),
  });
}
export function useLookupOptions(q: AdaptiveQueries, agentId: string) {
  return useQuery({
    ...read,
    queryKey: [...q.key, "options", agentId],
    enabled: !!q.session && !!agentId,
    queryFn: ({ signal }) =>
      privateRequest(`${root}/options?agentId=${encodeURIComponent(agentId)}`, AdaptiveOptions, {
        method: "GET",
        signal,
      }),
  });
}
export function useLookupResults(q: AdaptiveQueries, v: AdaptiveStatus, enabled: boolean) {
  return useQuery({
    ...read,
    queryKey: [...q.key, "outcomes", v.ruleId, v.revision],
    enabled: enabled && !!q.session,
    queryFn: ({ signal }) =>
      privateRequest(`${root}/outcomes?ruleId=${encodeURIComponent(v.ruleId)}`, AdaptiveOutcomes, {
        method: "GET",
        signal,
      }),
  });
}
