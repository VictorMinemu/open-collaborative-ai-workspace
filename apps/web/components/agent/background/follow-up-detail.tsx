"use client";
import type { BackgroundCause, CriterionView, FollowUpView } from "@ocw/contracts";
import { ArrowLeft, CheckCircle2, Circle, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { type Ref, useState } from "react";
import { Button } from "@/components/ui/button";
import type { FollowIntent } from "@/lib/follow-up-queries";
import { followUpsPath } from "../model";
import { EvidenceLinks, evidenceClass } from "./evidence-links";
import { FollowTimes, FollowUpReview, followStates, localCheck, resultNames } from "./follow-up-review";
import { actions, stack, touch } from "./review-sheet";

const causeLabels: Record<BackgroundCause, string> = {
  calendar: "Scheduled check",
  manual: "Manual check",
  pulse: "Pulse",
  reminder: "Reminder",
  event: "Verified event",
};
export const criterionLabels: Record<CriterionView["outcome"], string> = {
  met: "Met",
  pending: "Pending",
  review: "Needs review",
  changed: "Evidence changed",
};
export function CriterionStatus({
  item,
  agentId,
  zone,
  hideEvidence = false,
}: {
  item: CriterionView;
  agentId: string;
  zone: string;
  hideEvidence?: boolean;
}) {
  const Icon = item.outcome === "met" ? CheckCircle2 : item.outcome === "pending" ? Circle : TriangleAlert;
  return (
    <div className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
      <div className="flex items-start gap-2">
        <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p className="min-w-0 font-medium">{item.label}</p>
      </div>
      <p className="text-muted-foreground">
        {criterionLabels[item.outcome]}
        {item.checkedAt ? ` · ${localCheck(item.checkedAt, zone)}` : ""}
      </p>
      {hideEvidence ? null : item.outcome !== "pending" || item.evidence.length ? (
        <EvidenceLinks agentId={agentId} evidence={item.evidence} />
      ) : null}
    </div>
  );
}

export function FollowUpDetail({
  view,
  headingRef,
  busy,
  decide,
  edit,
}: {
  view: FollowUpView;
  headingRef?: Ref<HTMLHeadingElement>;
  busy: boolean;
  decide: (intent: FollowIntent) => void;
  edit: () => void;
}) {
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const { status, source, terms, agentId } = view;
  const active = status === "active" || status === "ready",
    ended = status === "stopped" || status === "closed";
  const modelUsable = terms.assessment !== "private" || !!view.model;
  const complete =
    view.criteria.length > 0 && view.criteria.every((c) => c.outcome === "met" && c.evidence.length > 0);
  const button = (title: string, intent: FollowIntent, primary = false) => (
    <Button
      className={touch}
      variant={primary ? "default" : "outline"}
      disabled={busy}
      onClick={() => decide(intent)}
    >
      {title}
    </Button>
  );
  return (
    <article className="grid min-w-0 gap-5 py-3 text-sm [overflow-wrap:anywhere]">
      <Link href={followUpsPath(agentId)} className={`${evidenceClass} w-fit gap-1`}>
        <ArrowLeft className="size-4" aria-hidden />
        Back to follow-ups
      </Link>
      <header className={stack}>
        <div className={actions}>
          <span className="rounded-md bg-muted px-2 py-1 font-medium text-xs">{followStates[status]}</span>
          <span className="text-muted-foreground">Revision {view.revision}</span>
        </div>
        <h2 ref={headingRef} tabIndex={-1} className="scroll-mt-4 text-balance font-semibold text-xl">
          {terms.objective}
        </h2>
        {!source ? (
          <p>Source unavailable. Choose an available source and review the terms again.</p>
        ) : (
          <div className={actions}>
            <span>{view.sourceLabel}</span>
            {view.sourceLink && source.kind !== "date" ? (
              <EvidenceLinks agentId={agentId} evidence={[{ link: view.sourceLink, label: "Open source" }]} />
            ) : null}
          </div>
        )}
        {!modelUsable ? <p>Model unavailable. Review the terms again before continuing.</p> : null}
      </header>
      {status === "draft" ? (
        <FollowUpReview view={view} />
      ) : (
        <>
          <div className="grid gap-2 rounded-lg border p-4">
            <FollowTimes view={view} />
            <span className="text-muted-foreground text-xs">{terms.timeZone}</span>
            <p>Latest result · {view.lastResult ? resultNames[view.lastResult] : "No checks yet"}</p>
          </div>
          <section className={stack}>
            <h3 className="font-semibold text-base">Closure checklist</h3>
            <ul className="grid min-w-0 divide-y">
              {view.criteria.map((item) => {
                const ask =
                  active &&
                  source &&
                  view.sourceVersion &&
                  terms.criteria.some((c) => c.id === item.id && c.test === "review");
                return (
                  <li key={item.id} className="grid min-w-0 gap-2 py-3">
                    <CriterionStatus
                      item={item}
                      agentId={agentId}
                      zone={terms.timeZone}
                      hideEvidence={!source}
                    />
                    {ask ? (
                      <div className={actions}>
                        <Button
                          variant="outline"
                          className={touch}
                          aria-expanded={reviewing === item.id}
                          disabled={busy}
                          onClick={() => setReviewing((prev) => (prev === item.id ? null : item.id))}
                        >
                          Review evidence
                        </Button>
                        {reviewing === item.id ? (
                          <div className="grid w-full gap-2 rounded-lg bg-muted/60 p-3">
                            <p>
                              Does the current evidence from {view.sourceLabel} meet “{item.label}”?
                            </p>
                            <div className={actions}>
                              {button(
                                "Mark as met",
                                { action: "criterion", criterionId: item.id, met: true },
                                true,
                              )}
                              {button("Keep open", { action: "criterion", criterionId: item.id, met: false })}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        </>
      )}
      {!ended ? (
        <div className={stack}>
          <div className={actions}>
            {source && modelUsable && status === "draft"
              ? button("Start following", { action: "confirm" }, true)
              : null}
            {source && status === "ready" && complete
              ? button("Confirm closure", { action: "close" }, true)
              : null}
            {source && modelUsable && active
              ? button("Review now", { action: "review" }, status !== "ready")
              : null}
            {active
              ? button("Pause", { action: "pause" })
              : source && modelUsable && status === "paused"
                ? button("Resume", { action: "resume" }, true)
                : null}
            <Button className={touch} variant="outline" disabled={busy} onClick={edit}>
              Edit
            </Button>
            <Button
              className={touch}
              variant="ghost"
              disabled={busy}
              onClick={() => setStopping((v) => !v)}
              aria-expanded={stopping}
            >
              Stop following
            </Button>
          </div>
          {stopping ? (
            <div className={`${stack} rounded-lg border p-3`}>
              <p>Stop future checks and reminders? You can still view the history.</p>
              <div className={actions}>
                {button("Confirm stop", { action: "stop" })}
                <Button variant="ghost" className={touch} onClick={() => setStopping(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {status !== "draft" ? (
        <details className="rounded-lg border p-3">
          <summary className="flex min-h-11 cursor-pointer items-center font-medium underline">
            Agreed terms
          </summary>
          <FollowUpReview view={view} />
        </details>
      ) : null}
      <section className={stack}>
        <h3 className="font-semibold text-base">Recent checks</h3>
        {view.history.length ? (
          <ol className="divide-y">
            {view.history.map((h) => (
              <li key={h.at + h.cause} className="grid gap-1 py-3">
                <span>
                  {causeLabels[h.cause]} · {resultNames[h.outcome]}
                </span>
                <time className="text-muted-foreground" dateTime={h.at}>
                  {localCheck(h.at, terms.timeZone)}
                </time>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-muted-foreground">No checks yet.</p>
        )}
      </section>
    </article>
  );
}
