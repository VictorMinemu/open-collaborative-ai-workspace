"use client";

import {
  BotSkillCandidate,
  BotSkillsView,
  DeviceList,
  type Notice,
  type PatchInstallRequest,
  type ReviewDecisionRequest,
  SessionSkillsView,
  type SkillChannel,
  SkillDetailView,
  SkillDiffView,
  SkillFileContentView,
  SkillOfferDecision,
  SkillReviewRef,
  SkillReviewView,
} from "@ocw/contracts";
import {
  keepPreviousData,
  QueryClient,
  QueryClientContext,
  queryOptions,
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useContext, useMemo, useState } from "react";
import { toast } from "sonner";
import type { ReviewFileText } from "@/components/skills/review-file-list";
import { api, isApiError } from "./api";
import { inboxKeys } from "./inbox-queries";
import { useUpdateNotice } from "./notice-queries";
import { reviewFileTextsOf } from "./skill-publish-checks";
import { GENERIC_REFUSAL, OFFLINE_SENTENCE, refusalText, STORE_REFUSAL_SENTENCES } from "./skills-model";
import { wzKeys } from "./workzone-queries";

/**
 * 07.27-35 (D-17, D-18, D-23, D-24, D-27, D-46; UI-SPEC R10, R12, R14, R18, § 4.2, § 6.3, § 6.4, § 9, § 12): the skill
 * reads and acts the existing surfaces mount: a `skill.offered` notice's Install / Reject, the review sheet over
 * Approvals, a bot's Skills section and the Work Zone footer chip. Every act is one server call and the web decides
 * nothing: the answers are the server's per-viewer views, parsed with the contracts.
 *
 * Every key starts with `"skills"`, so the person's `skill.updated`, `skill_offer.updated` and `skill_review.updated`
 * frames (plan 33's `onSkillsFrame`, which invalidates `["skills", …]`) refresh them all; no hook here subscribes on its
 * own.
 */

export const skillSurfaceKeys = {
  all: ["skills"] as const,
  offer: (skillId: string) => ["skills", "offer", skillId] as const,
  review: (reviewId: string) => ["skills", "review", reviewId] as const,
  reviewOfApproval: (approvalId: string) => ["skills", "review-of-approval", approvalId] as const,
  reviewFile: (skillId: string, seq: number, path: string) =>
    ["skills", "review-file", skillId, seq, path] as const,
  reviewDiff: (skillId: string, from: number, to: number) =>
    ["skills", "review-diff", skillId, from, to] as const,
  bot: (agentId: string) => ["skills", "bot", agentId] as const,
  botCandidates: (agentId: string, q: string) => ["skills", "bot-candidates", agentId, q] as const,
  session: (sessionId: string) => ["skills", "session", sessionId] as const,
};

/** 4xx answers are decisions (403, 404), never retried; a network or server error is tried once more. */
function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** A failed act's sentence: offline, a skill refusal's words (with `vars`), else `fallback`. */
export function skillActError(
  err: unknown,
  fallback: string,
  vars: Readonly<Record<string, string | number | null | undefined>> = {},
): string {
  if (!isApiError(err)) return fallback;
  if (err.isNetwork) return OFFLINE_SENTENCE;
  if (err.code && Object.hasOwn(STORE_REFUSAL_SENTENCES, err.code)) return refusalText(err.code, vars);
  return fallback;
}

const enc = encodeURIComponent;

// ---------------------------------------------------------------- the offer on a notice (D-18, § 4.2)

/** What the viewer's offer row shows: the acts (`pending`), what happened, or that the skill is no longer theirs. */
export type SkillOfferShown = "pending" | "installed" | "rejected" | "unshared";

export interface SkillOfferView {
  state: SkillOfferShown;
  /** The skill's display title (for the toasts); null once it is no longer shared. */
  title: string | null;
  /** Who shared it ("{person} · Skills"); null when not known. */
  by: string | null;
}

/**
 * The viewer's offer from the skill page's own answer (`GET /skills/:id`, per viewer, R4): its `offer.state`, `pending`
 * for a reader without an offer row yet (someone who joined a shared team later; the offer route makes the row), and
 * `unshared` when the skill is no longer readable (the one 404).
 */
export async function fetchSkillOffer(skillId: string, signal?: AbortSignal): Promise<SkillOfferView> {
  try {
    const detail = await api.get(`/api/v1/skills/${enc(skillId)}`, { schema: SkillDetailView, signal });
    const state = detail.offer?.state ?? "offered";
    return {
      state: state === "offered" ? "pending" : state,
      title: detail.title,
      by: detail.offer?.by.name ?? null,
    };
  } catch (err) {
    if (isApiError(err, 404)) return { state: "unshared", title: null, by: null };
    throw err;
  }
}

export function useSkillOffer(skillId: string, { enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: skillSurfaceKeys.offer(skillId),
    queryFn: ({ signal }) => fetchSkillOffer(skillId, signal),
    enabled,
    retry: noRetryOn4xx,
    staleTime: 30_000,
  });
}

export interface DecideSkillOfferInput {
  skillId: string;
  outcome: "install" | "reject";
  /** For the toast ("Installed «{title}»…"). */
  title: string;
  /** The notice the offer came in: moved to Done once the server took the act. */
  notice?: Notice;
}

/**
 * Install or Reject (D-18): `POST /skill-offers/:skillId/install | reject`, one call. On success the offer reads its new
 * state, the notice moves to Done (no "Moved to Done" toast: the offer's own sentence says what happened) and the toast
 * says it; a refusal or the browser offline is a toast and the row keeps its acts (a 404: the skill is no longer shared).
 */
export function useDecideSkillOffer() {
  const qc = useQueryClient();
  const notices = useUpdateNotice();
  return useMutation({
    mutationFn: ({ skillId, outcome }: DecideSkillOfferInput) =>
      api.post(`/api/v1/skill-offers/${enc(skillId)}/${outcome}`, { schema: SkillOfferDecision }),
    onSuccess: (decided, { skillId, title, notice }) => {
      qc.setQueryData<SkillOfferView>(skillSurfaceKeys.offer(skillId), (prev) => ({
        state: decided.state === "offered" ? "pending" : decided.state,
        title: prev?.title ?? title,
        by: prev?.by ?? null,
      }));
      if (notice) notices.mutate({ notice, update: { state: "done" }, undo: true });
      if (decided.state === "installed") toast.success(`Installed «${title}». Your agents can use it now.`);
      else toast("Rejected. It stays in Shared with me if you change your mind.");
    },
    onError: (err, { skillId, outcome }) => {
      if (isApiError(err, 404)) {
        qc.setQueryData<SkillOfferView>(skillSurfaceKeys.offer(skillId), {
          state: "unshared",
          title: null,
          by: null,
        });
      }
      toast.error(
        skillActError(
          err,
          outcome === "install"
            ? "Couldn't install the skill. Try again."
            : "Couldn't reject the offer. Try again.",
        ),
      );
    },
    onSettled: (_d, _e, { skillId }) => qc.invalidateQueries({ queryKey: ["skills", "offer", skillId] }),
  });
}

// ---------------------------------------------------------------- the review sheet (D-27, D-46, § 6.3, § 6.4)

/** `GET /skill-reviews/:id`: the header and, for deciders, the details. */
export function fetchSkillReview(reviewId: string, signal?: AbortSignal): Promise<SkillReviewView> {
  return api.get(`/api/v1/skill-reviews/${enc(reviewId)}`, { schema: SkillReviewView, signal });
}

export function useSkillReview(reviewId: string | null) {
  return useQuery({
    queryKey: skillSurfaceKeys.review(reviewId ?? ""),
    queryFn: reviewId ? ({ signal }) => fetchSkillReview(reviewId, signal) : skipToken,
    retry: noRetryOn4xx,
  });
}

/** Reads a review again now (after a refused decision: who decided it, or the version that moved). */
export function refetchSkillReview(qc: QueryClient, reviewId: string): Promise<SkillReviewView> {
  return qc.fetchQuery({
    queryKey: skillSurfaceKeys.review(reviewId),
    queryFn: ({ signal }) => fetchSkillReview(reviewId, signal),
    staleTime: 0,
    retry: noRetryOn4xx,
  });
}

/**
 * The review a `skill.publish` Approvals item stands for (`GET /skill-reviews/by-approval/:approvalId`): the item knows
 * only its request id. The engine's visibility decides; anyone else gets the one 404.
 */
export function useSkillReviewOfApproval(approvalId: string | null) {
  return useQuery({
    queryKey: skillSurfaceKeys.reviewOfApproval(approvalId ?? ""),
    queryFn: approvalId
      ? ({ signal }) =>
          api.get(`/api/v1/skill-reviews/by-approval/${enc(approvalId)}`, { schema: SkillReviewRef, signal })
      : skipToken,
    select: (ref) => ref.reviewId,
    retry: noRetryOn4xx,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** A path's segments encoded one by one (the files route takes the tail as a `SkillPath`). */
const pathTail = (path: string) => path.split("/").map(enc).join("/");

/**
 * The bodies of the files the reviewer opens, through the files route of the reviewed version, one read per path (the
 * review view carries none). A file the reviewer cannot read shows the sheet's own "Couldn't load this file."
 */
export function useReviewFileTexts(review: SkillReviewView | null | undefined) {
  const qc = useQueryClient();
  const [loaded, setTexts] = useState<Readonly<Record<string, ReviewFileText>>>({});
  const skillId = review?.skillId ?? null;
  const seq = review?.version.seq ?? null;
  // 07.27-39: the review's details carry every text file (a reviewer may not read a personal skill's files route).
  const inline = useMemo(() => reviewFileTextsOf(review), [review]);
  const texts = useMemo(() => {
    const out: Record<string, ReviewFileText> = { ...loaded };
    for (const [path, text] of Object.entries(inline)) out[path] = { state: "ready", text };
    return out;
  }, [loaded, inline]);
  const load = useCallback(
    (path: string) => {
      if (!skillId || seq === null || inline[path] !== undefined) return;
      setTexts((prev) => ({ ...prev, [path]: { state: "loading" } }));
      qc.fetchQuery({
        queryKey: skillSurfaceKeys.reviewFile(skillId, seq, path),
        queryFn: ({ signal }) =>
          api.get(`/api/v1/skills/${enc(skillId)}/versions/${seq}/files/${pathTail(path)}`, {
            schema: SkillFileContentView,
            signal,
          }),
        retry: noRetryOn4xx,
      }).then(
        (file) =>
          setTexts((prev) => ({
            ...prev,
            [path]: file.text === undefined ? { state: "error" } : { state: "ready", text: file.text },
          })),
        () => setTexts((prev) => ({ ...prev, [path]: { state: "error" } })),
      );
    },
    [qc, skillId, seq, inline],
  );
  return { texts, load };
}

/** The changes against the scope's stable version (`GET /skills/:id/diff`), only when the review has a base. */
export function useSkillReviewDiff(review: SkillReviewView | null | undefined) {
  const base = review?.details?.changes.base ?? null;
  const skillId = review?.skillId ?? "";
  const to = review?.version.seq ?? 0;
  return useQuery({
    queryKey: skillSurfaceKeys.reviewDiff(skillId, base?.seq ?? 0, to),
    queryFn:
      review && base
        ? ({ signal }) =>
            api.get(`/api/v1/skills/${enc(skillId)}/diff?from=${base.seq}&to=${to}`, {
              schema: SkillDiffView,
              signal,
            })
        : skipToken,
    retry: noRetryOn4xx,
  });
}

/** What a refused decision means for the sheet (§ 6.3 "Errors"). */
export type SkillReviewFailure =
  | { kind: "already" }
  | { kind: "expired" }
  | { kind: "withdrawn" }
  | { kind: "stale"; text: string }
  | { kind: "toast"; text: string };

export function reviewDecisionFailure(err: unknown): SkillReviewFailure {
  if (!isApiError(err)) return { kind: "toast", text: "Couldn't save the decision. Try again." };
  if (err.isNetwork) return { kind: "toast", text: OFFLINE_SENTENCE };
  switch (err.code) {
    case "skill_review_decided":
      return { kind: "already" };
    case "skill_review_expired":
      return { kind: "expired" };
    case "skill_review_withdrawn":
    case "skill_review_gone":
      return { kind: "withdrawn" };
    case "skill_review_stale":
      return { kind: "stale", text: refusalText("skill_review_stale") };
  }
  const text = skillActError(err, "Couldn't save the decision. Try again.");
  return { kind: "toast", text: text === GENERIC_REFUSAL ? "Couldn't save the decision. Try again." : text };
}

/** Where a review sends the skill, in the toast's words: "Sales", "the company", the project's name. */
export function reviewTargetWords(review: SkillReviewView): string {
  return review.target.kind === "org" ? "the company" : (review.target.name ?? "the team");
}

/** The toast once the server took the decision (§ 6.3 Approve / Reject…). */
export function reviewDecidedText(review: SkillReviewView, outcome: "approve" | "reject"): string {
  if (outcome === "reject") return `Rejected. ${review.requestedBy.name} was told.`;
  const what = `«${review.title}» ${review.version.version}`;
  return review.kind === "promote"
    ? `Approved. ${what} is stable in ${reviewTargetWords(review)}.`
    : `Approved. ${what} is published to ${reviewTargetWords(review)}.`;
}

export type DecideSkillReviewInput = Pick<
  ReviewDecisionRequest,
  "outcome" | "readScripts" | "reason" | "manifestSha"
>;

/**
 * One decision (`POST /skill-reviews/:id/decision`), always bound to the `manifestSha` of the view the sheet shows: a
 * version that moved since is refused (`skill_review_stale`) and nothing changes. The answer is the decided review;
 * the inbox is read again either way.
 */
export function useDecideSkillReview(reviewId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: DecideSkillReviewInput) => {
      if (!reviewId) return Promise.reject(new Error("no review"));
      const sent: ReviewDecisionRequest = {
        outcome: body.outcome,
        manifestSha: body.manifestSha,
        ...(body.readScripts !== undefined ? { readScripts: body.readScripts } : {}),
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
      };
      return api.post(`/api/v1/skill-reviews/${enc(reviewId)}/decision`, {
        body: sent,
        schema: SkillReviewView,
      });
    },
    onSuccess: (view) => qc.setQueryData(skillSurfaceKeys.review(view.id), view),
    onSettled: () => qc.invalidateQueries({ queryKey: inboxKeys.all }),
  });
}

// ---------------------------------------------------------------- a bot's Skills section (D-17, D-22, § 9)

/** `GET /agents/:id/skills`: required and installed, and whether the viewer may configure them. */
export function useBotSkills(agentId: string | null) {
  return useQuery({
    queryKey: skillSurfaceKeys.bot(agentId ?? ""),
    queryFn: agentId
      ? ({ signal }) => api.get(`/api/v1/agents/${enc(agentId)}/skills`, { schema: BotSkillsView, signal })
      : skipToken,
    retry: noRetryOn4xx,
    staleTime: 30_000,
  });
}

const BotSkillCandidates = BotSkillCandidate.array().max(50);

export const botSkillCandidatesQuery = (agentId: string, q: string) =>
  queryOptions({
    queryKey: skillSurfaceKeys.botCandidates(agentId, q),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/agents/${enc(agentId)}/skills/candidates?q=${enc(q)}`, {
        schema: BotSkillCandidates,
        signal,
      }),
    retry: noRetryOn4xx,
    staleTime: 15_000,
  });

/** `GET /agents/:id/skills/candidates?q=`: the skills the viewer reads, each with whether the bot can take it. */
export function useBotSkillCandidates(agentId: string, q: string, { enabled }: { enabled: boolean }) {
  return useQuery({ ...botSkillCandidatesQuery(agentId, q), enabled, placeholderData: keepPreviousData });
}

/**
 * Install, version and remove on a bot (`POST`, `PATCH`, `DELETE /agents/:id/skills…`), each one call that
 * `bot.configure` and the audience rule decide on the server. `busySkillId` is the row in flight; every outcome reads
 * the bot's lists again.
 */
export function useBotSkillMutations(agentId: string, agentName: string) {
  const qc = useQueryClient();
  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: skillSurfaceKeys.bot(agentId) }),
      qc.invalidateQueries({ queryKey: ["skills", "bot-candidates", agentId] }),
    ]);
  const vars = { agent: agentName };
  const install = useMutation({
    mutationFn: ({ skillId }: { skillId: string; title: string }) =>
      api.post(`/api/v1/agents/${enc(agentId)}/skills`, { body: { skillId } }),
    onSuccess: (_d, { title }) => toast.success(`Installed «${title}» on ${agentName}.`),
    onError: (err) => toast.error(skillActError(err, "Couldn't install the skill. Try again.", vars)),
    onSettled: refresh,
  });
  const channel = useMutation({
    mutationFn: ({ skillId, channel }: { skillId: string; channel: SkillChannel }) => {
      const body: PatchInstallRequest = { channel, pinnedVersionId: null };
      return api.patch(`/api/v1/agents/${enc(agentId)}/skills/${enc(skillId)}`, { body });
    },
    onSuccess: (_d, { channel }) =>
      toast(
        channel === "candidate" ? `${agentName} now tries new versions.` : `${agentName} now follows stable.`,
      ),
    onError: (err) => toast.error(skillActError(err, "Couldn't change the version. Try again.", vars)),
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: ({ skillId }: { skillId: string; title: string }) =>
      api.del(`/api/v1/agents/${enc(agentId)}/skills/${enc(skillId)}`),
    onSuccess: (_d, { title }) => toast(`Removed «${title}» from ${agentName}.`),
    onError: (err) => toast.error(skillActError(err, "Couldn't remove the skill. Try again.", vars)),
    onSettled: refresh,
  });
  const busySkillId =
    (install.isPending ? install.variables?.skillId : null) ??
    (channel.isPending ? channel.variables?.skillId : null) ??
    (remove.isPending ? remove.variables?.skillId : null) ??
    null;
  return { install, channel, remove, busySkillId };
}

// ---------------------------------------------------------------- the Work Zone chip (D-23, D-24, § 12)

/** Stands in when the footer renders outside a QueryClientProvider (static previews and tests): never fetches. */
const idleClient = new QueryClient();

/**
 * `GET /work-sessions/:id/skills`: what the session loaded, as this viewer may see it (a per-viewer route, never the
 * `ws:` session object). An older API (404) or no provider gives no data, so the footer shows no chip.
 */
export function useSessionSkills(sessionId: string) {
  const provided = useContext(QueryClientContext);
  return useQuery(
    {
      enabled: provided !== undefined,
      queryKey: skillSurfaceKeys.session(sessionId),
      queryFn: ({ signal }) =>
        api.get(`/api/v1/work-sessions/${enc(sessionId)}/skills`, { schema: SessionSkillsView, signal }),
      retry: noRetryOn4xx,
      staleTime: 30_000,
    },
    provided ?? idleClient,
  );
}

/**
 * The name of a session's device owner, for "Ask {owner} to update the runtime on {device}.", from the devices list the
 * Work Zone already reads (same key and answer as `useDevices`); null while unknown or outside a provider.
 */
export function useDeviceOwnerName(deviceId: string): string | null {
  const provided = useContext(QueryClientContext);
  const devices = useQuery(
    {
      enabled: provided !== undefined,
      queryKey: wzKeys.devices,
      queryFn: ({ signal }) => api.get("/api/v1/devices", { schema: DeviceList, signal }),
      select: (d) => d.devices.find((x) => x.id === deviceId)?.ownerName ?? null,
    },
    provided ?? idleClient,
  );
  return devices.data ?? null;
}
