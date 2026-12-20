"use client";

import {
  type ApprovalDetail,
  Id,
  type MiniAppReview,
  type MiniAppReviewKind,
  type QuorumProgress,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { useDecideApproval } from "@/lib/approval-queries";
import { draftLink } from "@/lib/mini-app-queries";
import { reviewError, useMiniAppReview, withdrawRelease } from "@/lib/mini-app-review-queries";
import { useMe } from "@/lib/queries";
import { MiniAppPublicReview, validPublicReview } from "./mini-app-public-review";
import { operationLabels, ReleaseImpact } from "./release-impact";

type Vote = "approved" | "denied";

export function ApprovalState({ progress }: { progress: QuorumProgress }) {
  const messages = {
    pending: progress.ownDecision
      ? "Your decision is recorded. Waiting for other reviewers."
      : "Waiting for eligible reviewers.",
    approved: "Approved.",
    denied: "Rejected.",
    expired: "This review expired.",
    cancelled: "This review was withdrawn.",
    applied: "Approved and applied.",
    review_again: "The data changed after this preview.",
  };
  return (
    <div role="status" className="space-y-1 text-sm">
      <p className="font-medium tabular-nums">
        {progress.completed} of {progress.required} approvals
      </p>
      <p className="text-muted-foreground">{messages[progress.state]}</p>
    </div>
  );
}

export function ApprovalControls({
  kind,
  progress,
  inspected,
  busy,
  onDecision,
}: {
  kind: MiniAppReviewKind;
  progress: QuorumProgress;
  inspected: boolean;
  busy: boolean;
  onDecision: (vote: Vote) => void;
}) {
  if (!inspected || progress.state !== "pending" || !progress.canDecide || progress.ownDecision) return null;
  const label = {
    publish: "Approve release",
    migration: "Approve migration",
    recovery: "Approve recovery",
    public: "Approve public access",
  };
  return (
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => onDecision("denied")}>
        Reject
      </Button>
      <Button className="min-h-11" disabled={busy} onClick={() => onDecision("approved")}>
        {label[kind]}
      </Button>
    </div>
  );
}

export function sameReview(
  detail: Pick<ApprovalDetail, "id" | "kind" | "mode" | "status" | "headline" | "quorum" | "requestedBy">,
  review: MiniAppReview,
) {
  const ref = detail.headline?.miniAppReview;
  if (review.impact.kind === "public" && !validPublicReview(review)) return false;
  return (
    detail.mode === "server_apply" &&
    detail.status === "pending" &&
    detail.id === review.approvalId &&
    detail.kind === "mini_app." + review.impact.kind &&
    review.status === "pending" &&
    detail.quorum?.state === "pending" &&
    // Human quorum summaries redact the requester. Only the separate,
    // authorized review identifies the person who can withdraw it.
    detail.requestedBy.agentId === null &&
    (detail.requestedBy.userId === null || detail.requestedBy.userId === review.requestedBy) &&
    ref?.appId === review.appId &&
    ref.previewId === review.previewId
  );
}

export function MiniAppApprovalView({
  detail,
  refetch,
  announce,
}: {
  detail: ApprovalDetail;
  refetch: () => Promise<unknown>;
  announce: (text: string) => void;
}) {
  const ref = detail.headline?.miniAppReview;
  const viewer = useMe().data?.user.id;
  const progress = detail.quorum;
  const pending = !!ref && progress?.state === "pending" && detail.status === "pending";
  const query = useMiniAppReview(ref?.appId ?? "", ref?.previewId ?? "", pending);
  const approve = useDecideApproval();
  const cache = useQueryClient();
  const working = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const review =
    pending && !query.isError && query.data && sameReview(detail, query.data) ? query.data : undefined;
  const owner =
    !!viewer && (ref?.canWithdraw === true || viewer === (review?.requestedBy ?? detail.requestedBy.userId));
  const canWithdraw = !!ref && owner && detail.status === "pending" && ref.canWithdraw === true;
  const ready =
    !!review &&
    !problem &&
    review.canDecide &&
    detail.viewerCan.includes("decide") &&
    !owner &&
    !!progress?.canDecide &&
    review.impact.reversible &&
    !review.impact.rejected &&
    Date.parse(review.expiresAt) > Date.now();
  async function act(outcome: Vote | "withdraw") {
    if (working.current || !ref || (outcome === "withdraw" ? !canWithdraw : !ready)) return;
    working.current = true;
    setBusy(true);
    try {
      if (outcome === "withdraw") {
        await withdrawRelease(ref);
        announce("Review withdrawn.");
      } else {
        const result = await approve.mutateAsync({
          id: detail.id,
          actionHash: detail.actionHash,
          outcome,
          scope: "once",
        });
        announce(result.status === "failed" ? "Review again." : "Decision recorded.");
      }
      await refetch();
      void cache.invalidateQueries({ queryKey: ["mini-apps"] });
      void cache.invalidateQueries({ queryKey: ["approvals"] });
    } catch (error) {
      setProblem(reviewError(error));
      await refetch();
    } finally {
      working.current = false;
      setBusy(false);
      heading.current?.focus();
    }
  }
  async function again() {
    if (working.current || !pending) return;
    working.current = true;
    setBusy(true);
    try {
      await refetch();
      const result = await query.refetch();
      setProblem(result.isError ? reviewError(result.error) : undefined);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  return (
    <section
      data-testid="approval-review"
      aria-label="Review request"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto grid max-w-2xl min-w-0 gap-4">
          <h2
            ref={heading}
            tabIndex={-1}
            data-testid="approval-title"
            className="min-w-0 break-words rounded-sm font-semibold text-xl outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
          >
            Review request
          </h2>
          {progress ? <ApprovalState progress={progress} /> : <p role="alert">This app is unavailable.</p>}
          {pending && query.isPending && <p role="status">Checking changes…</p>}
          {review && !problem && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  {operationLabels[review.impact.kind]}
                  {owner ? " requested by you" : ""}
                </span>
                {review.request.kind === "release" && (
                  <Link
                    className="inline-flex min-h-11 items-center text-primary underline"
                    href={draftLink(review.appId, review.versionId)}
                  >
                    Review draft
                  </Link>
                )}
              </div>
              {review.impact.kind === "public" && review.projection && review.base ? (
                <MiniAppPublicReview
                  projection={review.projection}
                  releaseNumber={review.base.generation}
                  rowIds={
                    review.request.kind === "public" && review.request.proposal.mode === "read"
                      ? review.request.proposal.rows
                      : undefined
                  }
                />
              ) : (
                <ReleaseImpact review={review} />
              )}
              <details className="text-muted-foreground text-sm">
                <summary className="cursor-pointer">Decision hash</summary>
                <p className="select-all break-all font-mono text-xs">{detail.actionHash}</p>
              </details>
            </>
          )}
          {pending && (problem || query.isError || (!review && !query.isPending)) && (
            <div className="space-y-2">
              <p role="alert">{problem ?? reviewError(query.error)}</p>
              <Button variant="outline" disabled={busy} onClick={() => void again()}>
                Review again
              </Button>
            </div>
          )}
          {ref && !pending && owner && (
            <Link className="text-primary underline" href={"/mini-apps/" + ref.appId}>
              Review again
            </Link>
          )}
        </div>
      </div>
      {progress && (ready || canWithdraw) && (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t p-3">
          {review && (
            <ApprovalControls
              kind={review.impact.kind}
              progress={progress}
              inspected={ready}
              busy={busy}
              onDecision={(v) => void act(v)}
            />
          )}
          {canWithdraw && (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => void act("withdraw")}
            >
              Withdraw request
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

export function ReviewLink({ appId, id }: { appId: string; id: string }) {
  const valid = Id.safeParse(appId).success && Id.safeParse(id).success;
  const q = useMiniAppReview(appId, id, valid);
  return (
    <div className="grid min-w-0 gap-3 p-5">
      {!valid || q.isError ? (
        <p role="alert">This app is unavailable.</p>
      ) : q.data?.approvalId ? (
        <Link className={buttonVariants()} href={"/approvals/" + q.data.approvalId}>
          Review request
        </Link>
      ) : (
        <p role="status">{q.isPending ? "Checking changes…" : "This app is unavailable."}</p>
      )}
    </div>
  );
}
