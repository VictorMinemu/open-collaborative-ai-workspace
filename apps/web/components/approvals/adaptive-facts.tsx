"use client";

import type { AdaptiveCandidate, AdaptiveStatus } from "@ocw/contracts";
import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { type AdaptiveQueries, reasonText } from "@/lib/adaptive-queries";
import { reviewDate } from "@/lib/delegation-queries";

export const lookupAction = "h-auto min-h-9 whitespace-normal py-2 max-lg:min-h-11 max-md:w-full";
export const lookupInput =
  "w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-base max-lg:min-h-11 md:text-sm";
export function NoSupportedRead() {
  return <p className="text-muted-foreground">No supported read-only operation is available.</p>;
}

export function LookupStatus({ q }: { q: AdaptiveQueries }) {
  const message = useRef<HTMLParagraphElement>(null);
  const text = q.error || q.notice;
  useEffect(() => {
    if (text) message.current?.focus();
  }, [text]);
  return (
    <>
      <p ref={message} tabIndex={-1} role={q.error ? "alert" : "status"} className="empty:hidden">
        {text}
      </p>
      {q.unavailable ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          We couldn’t check the current review status.
          <Button variant="outline" size="sm" className={lookupAction} onClick={q.refresh}>
            Check status
          </Button>
        </div>
      ) : q.loading ? (
        <p role="status">Checking current review status…</p>
      ) : null}
    </>
  );
}

export function ReadFacts({ item }: { item: AdaptiveStatus | AdaptiveCandidate }) {
  return (
    <dl className="grid gap-x-3 gap-y-1 wrap-anywhere grid-cols-[max-content_minmax(0,1fr)] max-[360px]:grid-cols-1">
      <dt className="text-muted-foreground">Member</dt>
      <dd>
        <bdi>{item.requester.name}</bdi>
      </dd>
      <dt className="text-muted-foreground">Bot</dt>
      <dd>
        <bdi>{item.agent.name}</bdi>
      </dd>
      <dt className="text-muted-foreground">Installation</dt>
      <dd>
        <bdi>{item.installation}</bdi>
      </dd>
      <dt className="text-muted-foreground">Operation</dt>
      <dd>
        <code>{item.operation}</code> · record {item.arguments.id}
      </dd>
      <dt className="text-muted-foreground">Destination</dt>
      <dd>{item.destination}</dd>
      <dt className="text-muted-foreground">Result</dt>
      <dd>Available or unavailable</dd>
      {"reviewers" in item && (
        <>
          <dt className="text-muted-foreground">Reviewers</dt>
          <dd>{item.reviewers.map((r) => r.name).join(", ")}</dd>
        </>
      )}
    </dl>
  );
}
export function AdaptiveFacts({
  rule: v,
  showReason = true,
  children,
}: {
  rule: AdaptiveStatus;
  showReason?: boolean;
  children?: ReactNode;
}) {
  const e = v.evidence,
    held = v.state === "held",
    active = v.state === "active";
  return (
    <div className="grid gap-3">
      <div className="grid gap-1">
        <h4 className="font-medium">
          {active
            ? "Active for this lookup"
            : held
              ? "Review required again"
              : v.state === "proposed"
                ? "Waiting for member consent"
                : v.state === "ended"
                  ? "Ended"
                  : "Learning"}
        </h4>
        {held && (
          <p>
            {v.holdReason ? reasonText[v.holdReason] : "Past incidents still require review."}
            {v.heldAt && <> Review resumed on {reviewDate(v.heldAt)}.</>}
          </p>
        )}
        {active && v.approvedBy && v.activatedAt && v.expiresAt ? (
          <p>
            {v.approvedBy.name} lifted the additional review on {reviewDate(v.activatedAt)} until{" "}
            {reviewDate(v.expiresAt)} after
            {v.activationReason === "reviewed_incidents"
              ? " reviewing previous incidents."
              : " verifying the evidence."}
          </p>
        ) : v.enrolledAt && v.state !== "ended" ? (
          <p>A person still reviews each matching request.</p>
        ) : (
          <p>Automatic approval is off.</p>
        )}
        {v.enrolledAt && showReason && !active && e.reason !== v.holdReason && <p>{reasonText[e.reason]}</p>}
        <p>
          Mandatory approvals and personal permissions still apply. Outside content, scheduled work and other
          records never qualify.
        </p>
      </div>
      <ReadFacts item={v} />
      {children}
      {v.enrolledAt && (
        <div className="grid gap-1 text-muted-foreground">
          <p>Enrolled on {reviewDate(v.enrolledAt)}. Only manual results in the last 90 days count.</p>
          {e.firstAt && e.lastAt ? (
            <>
              <p>
                {e.cases} qualifying decisions across {e.dates} UTC dates, from {reviewDate(e.firstAt)} to{" "}
                {reviewDate(e.lastAt)}.
              </p>
              {e.lowerBound !== null && (
                <p>
                  Weighted lower confidence bound of {(e.lowerBound * 100).toFixed(2)}%. At least 95% is
                  required.
                </p>
              )}
            </>
          ) : (
            <p>Counts and dates stay private for groups below five.</p>
          )}
        </div>
      )}
    </div>
  );
}
