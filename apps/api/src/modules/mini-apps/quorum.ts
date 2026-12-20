import {
  type ApprovalRequestStatus,
  type QuorumGroup,
  QuorumObligation,
  QuorumPolicy,
  QuorumProgress,
  type QuorumSeatGroup,
} from "@ocw/contracts";
import { approvalReviewBindings, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { HttpError } from "../../lib/errors";
import { type ApprovalRow, recordReviewVote, reviewVotes } from "../approval";
import { orgResource } from "../organization";
import { reviewerGroups, reviewProgress, seatProgress } from "../tool-approval";
import { type MiniApps, stale, unavailable } from "./context";
import type { ReviewRow } from "./impact";
import { appHash } from "./mini-app-version";
import { publicReviewers } from "./public-preview";
import { releasePolicies } from "./release-policy";

const impossible = () =>
  new HttpError(409, "mini_app_quorum_unavailable", "This review needs more eligible administrators.");
const admin: QuorumGroup = { seats: 1, selectors: [{ kind: "org_role", role: "admin" }] };
const sorted = (ids: readonly string[]) => [...new Set(ids)].sort();
const storedObligations = z.array(QuorumObligation).min(1).max(100);
type Roster = { commitment: string; eligibleIds: string[]; obligations: QuorumObligation[] };

/** Every seat must be an independent, active publisher. Resolve the exact policy descriptor
 * for the human requester and intersect every rule with the same live administrator set. */
export async function releaseRoster(tx: Tx, ctx: MiniApps, review: ReviewRow): Promise<Roster> {
  const { id, requestedBy, kind, policyHash, planHash } = review;
  const { policies, descriptor, policyHash: liveHash } = await releasePolicies(tx, requestedBy, kind);
  if (policyHash !== liveHash) throw stale();
  const exclude = [requestedBy];
  const resolve = async (groups: QuorumGroup[], unit: string | null) => {
    try {
      return await reviewerGroups(tx, groups, unit, exclude);
    } catch (error) {
      if (error instanceof HttpError) throw impossible();
      throw error;
    }
  };
  const candidates = (await resolve([admin], null))[0]?.eligibleIds ?? [];
  const canUse = await ctx.perms.usersAllowed(tx, {
    candidates,
    permission: "mini_app.use",
    resourceFor: orgResource,
  });
  const eligible = await ctx.perms.usersAllowed(tx, {
    candidates: canUse,
    permission: "mini_app.publish",
    resourceFor: orgResource,
  });
  const publishers = new Set(kind === "public" ? await publicReviewers(tx, ctx, review, eligible) : eligible);
  const obligations: QuorumObligation[] = [];
  for (const policy of policies) {
    let groups: QuorumGroup[] = [];
    if (policy.quorum !== null) {
      const parsed = QuorumPolicy.safeParse(policy.quorum);
      // No amount descriptor exists for a release. Neither a draft value nor a title is money.
      if (!parsed.success || parsed.data.amount) throw impossible();
      groups = parsed.data.groups;
    } else if (policy.mode !== "never") {
      if (policy.approverKind === "users")
        groups = [
          { seats: 1, selectors: policy.approverUserIds.map((userId) => ({ kind: "user", userId })) },
        ];
      else if (policy.approverKind === "admins") groups = [admin];
      else if (policy.approverKind === "unit_leads") {
        if (!policy.scopeUnitId) throw impossible();
        groups = [{ seats: 1, selectors: [{ kind: "unit_lead", unitId: policy.scopeUnitId }] }];
      }
    }
    if (groups.length)
      obligations.push({ policyId: policy.id, groups: await resolve(groups, policy.scopeUnitId) });
  }
  if (!obligations.length)
    obligations.push({ policyId: id, groups: [{ seats: 1, eligibleIds: candidates }] });
  for (const obligation of obligations)
    for (const group of obligation.groups)
      group.eligibleIds = sorted(
        group.eligibleIds.filter((user) => user !== requestedBy && publishers.has(user)),
      );
  const all = obligations.flatMap((o) => o.groups);
  const eligibleIds = sorted(all.flatMap((g) => g.eligibleIds));
  const capacity = seatProgress(all, eligibleIds);
  if (
    !eligibleIds.length ||
    eligibleIds.length > 100 ||
    obligations.length > 100 ||
    capacity.completed !== capacity.required
  )
    throw impossible();
  const commitment = appHash("quorum", {
    descriptor,
    id,
    planHash,
    policyHash,
    requestedBy,
    obligations,
    eligibleIds,
  });
  return { obligations, eligibleIds, commitment };
}

export async function boundReview(tx: Tx, review: ReviewRow) {
  if (!review.approvalId) throw unavailable();
  const [stored] = await tx
    .select()
    .from(approvalReviewBindings)
    .where(eq(approvalReviewBindings.approvalId, review.approvalId));
  if (!stored || stored.userId !== review.requestedBy || stored.requesterRequired || stored.confirmedAt)
    throw unavailable();
  return { ...stored, obligations: storedObligations.parse(stored.obligations) };
}

export async function liveReview(tx: Tx, ctx: MiniApps, review: ReviewRow) {
  if (review.status !== "pending" || new Date(review.expiresAt).getTime() <= Date.now()) throw stale();
  return recheckRoster(tx, ctx, review);
}
export async function recheckRoster(tx: Tx, ctx: MiniApps, review: ReviewRow) {
  const binding = await boundReview(tx, review);
  if (binding.invalidatedAt) throw stale();
  const roster = await releaseRoster(tx, ctx, review);
  if (
    binding.commitment !== roster.commitment ||
    appHash("seats", binding.obligations) !== appHash("seats", roster.obligations) ||
    [binding.eligibleIds, review.reviewers].some((ids) => ids.join(",") !== roster.eligibleIds.join(","))
  )
    throw stale();
  return roster;
}

/** The platform checks each policy with maximum matching. Also match their union to prevent
 * a broad inherited rule from consuming a person needed for a narrower seat. */
function progress(obligations: QuorumObligation[], voters: string[], requester: string) {
  const perPolicy = reviewProgress(obligations, voters, requester, false, false);
  const groups: QuorumSeatGroup[] = obligations.flatMap((o) => o.groups);
  const total = seatProgress(groups, voters);
  return { ...total, satisfied: perPolicy.satisfied && total.required === total.completed };
}

export async function reviewSeat(
  tx: Tx,
  ctx: MiniApps,
  row: ApprovalRow,
  review: ReviewRow,
  userId: string,
  outcome: "approved" | "denied",
) {
  if (userId !== tenantOf(tx).userId || userId === review.requestedBy || row.id !== review.approvalId)
    throw unavailable();
  const live = await liveReview(tx, ctx, review);
  if (!live.eligibleIds.includes(userId)) throw unavailable();
  await recordReviewVote(tx, row, userId, outcome, false);
  const votes = await reviewVotes(tx, row.id);
  const yes = votes.filter((v) => v.decision === "approve").map((v) => v.id);
  if (
    outcome === "approved" &&
    votes.some((v) => v.decision !== "approve" || !live.eligibleIds.includes(v.id))
  )
    throw stale();
  const { satisfied } = progress(live.obligations, yes, review.requestedBy);
  return { pending: outcome === "approved" && !satisfied, personal: false };
}

export async function finalCommitment(
  tx: Tx,
  ctx: MiniApps,
  row: ApprovalRow,
  review: ReviewRow,
  userId: string,
) {
  const live = await liveReview(tx, ctx, review);
  const votes = await reviewVotes(tx, row.id);
  if (
    !votes.some((v) => v.id === userId) ||
    votes.some((v) => v.decision !== "approve" || !live.eligibleIds.includes(v.id)) ||
    !progress(
      live.obligations,
      votes.map((v) => v.id),
      review.requestedBy,
    ).satisfied
  )
    throw stale();
  return live.commitment;
}

export async function releaseProgress(
  tx: Tx,
  ctx: MiniApps,
  review: ReviewRow,
  viewer: string,
  status: ApprovalRequestStatus,
) {
  const stored = await boundReview(tx, review);
  const votes = await reviewVotes(tx, stored.approvalId);
  const own = votes.find((v) => v.id === viewer);
  const active = status === "pending" ? await liveReview(tx, ctx, review).catch(() => null) : null;
  const { required, completed } = progress(
    stored.obligations,
    votes.filter((v) => v.decision === "approve").map((v) => v.id),
    review.requestedBy,
  );
  const state = status === "failed" || (status === "pending" && !active) ? "review_again" : status;
  return QuorumProgress.parse({
    required,
    completed,
    groups: [{ required, completed }],
    ownDecision: own ? (own.decision === "approve" ? "approved" : "denied") : null,
    canDecide: !!active?.eligibleIds.includes(viewer) && !own,
    state,
    amount: null,
  });
}
