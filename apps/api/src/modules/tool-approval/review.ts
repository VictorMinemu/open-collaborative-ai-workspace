import type { Tx } from "@ocw/db";
import { conflict, forbidden } from "../../lib/errors";
import { type ApprovalRow, recordReviewVote, reviewVotes } from "../approval";
import { liveReview } from "./binding";
import type { ToolCallRow } from "./kind";
import { reviewProgress } from "./obligations";

export async function reviewState(tx: Tx, t: ToolCallRow, row: ApprovalRow) {
  const live = await liveReview(tx, t, row);
  if (!live) return null;
  const votes = await reviewVotes(tx, row.id);
  const approvals = votes.filter((v) => v.decision === "approve").map((v) => v.id);
  const progress = reviewProgress(
    live.review.obligations,
    approvals,
    t.requestedForUserId,
    live.review.requesterRequired,
    live.confirmed,
  );
  const voted = (id: string) => votes.find((v) => v.id === id)?.decision;
  const personal = (id: string) => id === t.requestedForUserId && live.review.requesterRequired;
  return {
    ...live,
    voted,
    personal,
    progress,
    complete: progress.satisfied && !votes.some((v) => v.decision === "deny"),
    canDecide: (id: string) =>
      row.status === "pending" && (personal(id) ? !live.confirmed : live.eligible.includes(id) && !voted(id)),
    alreadyDecided: (id: string) => (personal(id) ? live.confirmed : !!voted(id)),
  };
}
export async function reviewDecision(
  tx: Tx,
  t: ToolCallRow,
  row: ApprovalRow,
  actor: string,
  outcome: "approved" | "denied",
) {
  const live = await reviewState(tx, t, row);
  if (!live?.canDecide(actor)) throw forbidden("Review unavailable", "not_approver");
  const personal = live.personal(actor);
  await recordReviewVote(tx, row, actor, outcome, personal);
  const updated = await reviewState(tx, t, row);
  if (!updated) throw conflict("Review changed.", "approval_action_changed");
  return { pending: outcome === "approved" && !updated.complete, personal };
}
