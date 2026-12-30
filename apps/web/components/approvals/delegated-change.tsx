"use client";

import {
  APP_COMPANY_KIND,
  APP_SHARE_KIND,
  type ApprovalDetail,
  type ApprovalRequestStatus,
  type DelegationReview,
  type QuorumProgress,
  SETTINGS_CHANGE_KIND,
} from "@ocw/contracts";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { failedReason, useDecideApproval } from "@/lib/approval-queries";
import { reviewDate } from "@/lib/delegation-queries";
import { SESSION_CHANGE, sessionChangeFailed } from "./session-change";

export function delegationOutcome(status: ApprovalRequestStatus, quorum?: QuorumProgress) {
  if (status === "denied") return "Rejected";
  if (status === "expired") return "Expired";
  if (status === "applied") {
    if (quorum?.ownDecision === "approved") return "Applied. You approved this change.";
    if (quorum?.requesterConfirmation?.confirmed) return "Applied. You confirmed this change.";
    return "Applied";
  }
  if (quorum?.state === "review_again" || quorum?.state === "cancelled") return "Review again";
  if (status === "failed") return "Could not apply";
  if (status === "approved") return "Approved. Waiting for the change to be applied.";
  if (!quorum) return "Waiting for approval";
  const remaining = quorum.required - quorum.completed;
  const recorded = quorum.requesterConfirmation?.confirmed || quorum.ownDecision === "approved";
  const waiting =
    remaining > 0
      ? `Waiting for ${remaining} ${remaining === 1 ? "reviewer" : "reviewers"}.`
      : "Waiting for the member’s approval.";
  return (recorded ? "Your approval was recorded. " : "") + waiting;
}
const text = "whitespace-pre-wrap wrap-anywhere text-sm leading-5 md:leading-6";
function Value({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 md:grid md:gap-1">
      <dt className="font-medium text-muted-foreground text-xs">{label}</dt>
      <dd dir="auto" className={text}>
        {value}
      </dd>
    </div>
  );
}
export function DelegatedChangeView({ review }: { review: DelegationReview }) {
  const { change, actor, requester, scopeName } = review;
  return (
    <section className="grid min-w-0 gap-3 md:gap-4">
      <div className="grid min-w-0 gap-1">
        <p className={text}>{`${actor.name}, acting on behalf of ${requester.name}`}</p>
        <h2 className="wrap-anywhere font-semibold">
          {change.operation === "create"
            ? `Create ${change.after.name} in ${scopeName}`
            : `Edit ${change.before.name}`}
        </h2>
      </div>
      {change.operation === "configure" && (
        <dl className="grid min-w-0 gap-1 md:gap-2 rounded-xl border p-3 md:grid-cols-3">
          <Value label="Username" value={`@${change.username}`} />
          <Value label="Scope" value={change.unitName ?? "This organization"} />
          <Value
            label="Owner"
            value={
              change.ownerAssignment === "requester"
                ? requester.name
                : change.ownerAssignment === "another_member"
                  ? "Another member"
                  : "No individual owner"
            }
          />
        </dl>
      )}
      {change.operation === "create" ? (
        <dl className="grid min-w-0 gap-1.5 rounded-xl border p-3 md:gap-3 md:p-4">
          <Value label="Name" value={change.after.name} />
          <Value label="Username" value={`@${change.username}`} />
          <Value label="Description" value={change.after.description ?? "None"} />
          <Value label="Scope" value={scopeName} />
          <Value label="Owner" value={change.owner?.name ?? "No individual owner"} />
          <Value label="Model" value={`${change.modelProvider} · ${change.modelId}`} />
          <Value label="Instructions" value={change.instructions} />
          <Value label="Capabilities" value="None" />
          <Value label="Initial state" value="Provisioning" />
        </dl>
      ) : (
        <div className="grid min-w-0 gap-3 md:grid-cols-2">
          {(["before", "after"] as const).map((key) => (
            <div
              key={key}
              className="grid min-w-0 content-start gap-1.5 rounded-xl border p-3 md:gap-3 md:p-4"
            >
              <h3 className="font-medium text-sm">{key === "before" ? "Current" : "Proposed"}</h3>
              <dl className="grid min-w-0 gap-1.5 md:gap-3">
                <Value label="Name" value={change[key].name} />
                <Value
                  label="Description"
                  value={
                    change[key].description ??
                    (key === "after" && change.before.description !== null ? "Removed" : "None")
                  }
                />
              </dl>
            </div>
          ))}
        </div>
      )}
      {change.operation === "configure" && (
        <p className="text-sm">
          Applying this edit ends all pairings for this team bot. Other pending edits cannot go ahead.
        </p>
      )}
      <p className="text-muted-foreground text-sm">
        This decision applies once, to these values only. Review by{" "}
        <time className="tabular-nums" dateTime={review.expiresAt}>
          {reviewDate(review.expiresAt)}
        </time>
        .
      </p>
    </section>
  );
}

export function DelegatedChangeActions({
  detail,
  announce,
  refetch,
}: {
  detail: ApprovalDetail;
  announce: (message: string) => void;
  refetch: () => unknown;
}) {
  const lookup = detail.view.type === "adaptive";
  const schedule =
    detail.kind === "automation.change" && detail.view.type === "fields"
      ? detail.view.automationText
      : undefined;
  const session =
    detail.kind === "work_zone.change" && detail.view.type === "fields"
      ? detail.view.sessionChange
      : undefined;
  const settings = detail.kind === SETTINGS_CHANGE_KIND;
  const sharing = detail.kind === APP_SHARE_KIND || detail.kind === APP_COMPANY_KIND;
  const action = sharing
    ? "Share"
    : settings
      ? "Apply changes"
      : session
        ? SESSION_CHANGE[session.action].approve
        : schedule
          ? {
              run: "Approve one run",
              pause: "Pause schedule",
              resume: "Resume schedule",
              update: "Apply changes",
            }[schedule.action]
          : lookup
            ? "Approve this lookup"
            : "Approve this change";
  const outcome = (state: ApprovalRequestStatus, q?: QuorumProgress, code = detail.resultCode) =>
    sharing && state === "applied"
      ? "Shared"
      : sharing && state === "failed"
        ? "It could not be shared. The app or who asked is not there any more."
        : settings && state === "applied"
          ? "Settings changed"
          : settings && state === "failed"
            ? failedReason(code, "your agent")
            : session && state === "applied"
              ? SESSION_CHANGE[session.action].applied
              : session && state === "failed"
                ? sessionChangeFailed(code)
                : schedule && state === "applied"
                  ? schedule.action === "run"
                    ? "Run requested. Check run history for the result."
                    : "Schedule updated"
                  : schedule && state === "failed" && code === "version_conflict"
                    ? "The schedule changed. Ask for a new review."
                    : lookup
                      ? state === "applied"
                        ? "Lookup approved"
                        : state === "approved"
                          ? "Approved. Waiting for the lookup."
                          : state === "failed"
                            ? "Lookup unavailable"
                            : delegationOutcome(state)
                      : delegationOutcome(state, q);
  const decide = useDecideApproval();
  const [asking, setAsking] = useState<"approved" | "denied" | null>(null);
  const [stale, setStale] = useState(false);
  const sent = useRef(false);
  const { status, quorum, id, expiresAt, actionHash } = detail;
  useEffect(() => {
    if (status !== "pending") return;
    const hide = () => {
      setAsking(null);
      setStale(true);
    };
    const visible = () => {
      if (document.hidden) hide();
    };
    const remaining = Date.parse(expiresAt) - Date.now();
    const timer = window.setTimeout(
      () => {
        hide();
        // Re-read across the deadline once. A fast client clock must not
        // cause a loop if the server still reports a pending request.
        if (remaining > 0) void refetch();
      },
      Math.max(0, remaining),
    );
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("offline", hide);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("offline", hide);
      window.clearTimeout(timer);
    };
  }, [expiresAt, refetch, status]);
  const mayDecide =
    status === "pending" &&
    detail.viewerCan.includes("decide") &&
    quorum?.canDecide !== false &&
    (!!schedule || !!session || settings || sharing || lookup || detail.view.type === "delegation") &&
    Date.parse(expiresAt) > Date.now() &&
    !stale;
  async function submit() {
    if (
      !mayDecide ||
      !asking ||
      sent.current ||
      document.hidden ||
      !navigator.onLine ||
      Date.parse(expiresAt) <= Date.now()
    )
      return;
    sent.current = true;
    try {
      const next = await decide.mutateAsync({ id, actionHash, outcome: asking, scope: "once" });
      announce(outcome(next.status, next.quorum, next.resultCode));
    } catch {
      setStale(true);
      announce("This request changed. Review again.");
    } finally {
      setAsking(null);
      sent.current = false;
    }
  }
  const approving = asking === "approved";
  return (
    <div className="grid w-full min-w-0 gap-2 lg:py-3">
      <p role="status" className="text-sm">
        {stale ? "Review again" : outcome(status, quorum)}
      </p>
      {quorum && (
        <p className="text-muted-foreground text-xs tabular-nums">
          {quorum.completed} of {quorum.required} independent approvals recorded
        </p>
      )}
      {detail.decidedBy && (
        <p className="wrap-anywhere text-muted-foreground text-xs">
          Final reviewer · <bdi>{detail.decidedBy.displayName}</bdi>
        </p>
      )}
      {!stale && status === "applied" && detail.view.type === "delegation" && detail.view.canViewTarget && (
        <Link
          href={`/bots/${detail.view.review.targetId}`}
          prefetch={false}
          className={buttonVariants({ variant: "outline", className: "justify-self-end max-lg:min-h-11" })}
        >
          View bot
        </Link>
      )}
      {stale ? (
        <Button type="button" className="max-lg:min-h-11" variant="outline" onClick={() => void refetch()}>
          Check status
        </Button>
      ) : (
        mayDecide && (
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              className="max-lg:min-h-11"
              variant="outline"
              disabled={decide.isPending}
              onClick={() => setAsking("denied")}
            >
              Reject
            </Button>
            <Button
              type="button"
              className="max-lg:min-h-11"
              disabled={decide.isPending}
              onClick={() => setAsking("approved")}
            >
              {action}
            </Button>
          </div>
        )
      )}
      <Dialog
        open={!!asking && mayDecide}
        onOpenChange={(next) => {
          if (!next && !sent.current) setAsking(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {approving
                ? `${action}?`
                : sharing
                  ? "Leave it as it is?"
                  : lookup
                    ? "Reject this lookup?"
                    : "Reject this change?"}
            </DialogTitle>
            <DialogDescription>
              {sharing
                ? approving
                  ? "They have the app at once. You can take it back whenever you want."
                  : "Nobody new gets the app."
                : settings
                  ? approving
                    ? "The settings you reviewed change now, with your permissions."
                    : "The settings stay as they are."
                  : session
                    ? approving
                      ? "This applies once, only to the session and the values you reviewed."
                      : "The session will stay as it is."
                    : schedule
                      ? approving
                        ? "This applies only to the schedule and version you reviewed."
                        : "The schedule will stay unchanged."
                      : lookup
                        ? approving
                          ? "This permits one availability check for the displayed record only."
                          : "This lookup will not run."
                        : approving
                          ? "This approval is for the reviewed values only. The change can apply when everyone required has approved."
                          : "The bot will not make this change."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="max-lg:min-h-11"
              disabled={decide.isPending}
              onClick={() => setAsking(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={approving ? "default" : "destructive"}
              className="max-lg:min-h-11"
              disabled={decide.isPending}
              onClick={() => void submit()}
            >
              {decide.isPending ? "Checking…" : approving ? action : "Reject"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
