"use client";
import { type BotTaskOutcome, type MissionView, taskStatusLabel } from "@ocw/contracts";
import Link from "next/link";
import { useEffect, useState } from "react";
import { planLines } from "@/lib/mission-queries";
import { taskElapsedText } from "@/lib/task-time";
import { missionsPath } from "../model";
import { evidenceClass } from "./evidence-links";
import { CriterionStatus } from "./follow-up-detail";
import { stack } from "./review-sheet";

const end: Partial<Record<BotTaskOutcome, string>> = {
  budget_time: "Time limit reached",
  budget_turns: "Turn limit reached",
  daily_limit: "Daily limit reached",
  stopped_by_person: "Stopped",
  access_lost: "Access changed",
  bot_unavailable: "Agent unavailable",
  policy_off: "Tasks disabled",
  no_progress: "Progress stalled",
  blocked: "Blocked",
  error: "Task failed",
};
export function missionState(v: MissionView) {
  if (v.status === "draft") return "Draft";
  if (v.status === "declined") return "Declined";
  if (v.taskStatus === "done")
    return v.outcome === "done" && v.criteria.every((c) => c.outcome === "met" && c.evidence.length)
      ? "Mission complete"
      : "Evidence needs review";
  if (v.outcome && end[v.outcome]) return end[v.outcome];
  return v.taskStatus ? taskStatusLabel(v.taskStatus, v.outcome) : "Accepted";
}
export function MissionProgress({
  view,
  compact = false,
  now,
}: {
  view: MissionView;
  compact?: boolean;
  now?: number;
}) {
  const [clock, setClock] = useState(() => Date.now());
  const running = view.taskStatus === "running" || view.taskStatus === "waiting";
  useEffect(() => {
    if (!running || now !== undefined) return;
    const interval = setInterval(() => setClock(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, [running, now]);
  const verified = view.criteria.filter((c) => c.outcome === "met" && c.evidence.length);
  const gaps = view.criteria.filter((c) => !verified.includes(c));
  const progress = (
    <div className="grid min-w-0 gap-1">
      <p className="font-medium">
        {verified.length} of {view.criteria.length} criteria met
      </p>
      <progress
        aria-label="Mission progress"
        className="h-2 w-full max-w-full overflow-hidden rounded-full accent-primary"
        value={verified.length}
        max={view.criteria.length}
      />
    </div>
  );
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const content = (
    <div className="grid min-w-0 gap-4 py-2 text-sm [overflow-wrap:anywhere]">
      <header className={stack}>
        <h3 className="font-semibold">{missionState(view)}</h3>
        <p>
          Current step · {view.step} of {view.plan.steps.length} · {view.plan.steps[view.step - 1]}
        </p>
        <p className="text-muted-foreground">
          {view.startedAt
            ? taskElapsedText(
                Date.parse(view.startedAt),
                view.finishedAt ? Date.parse(view.finishedAt) : (now ?? clock),
              )
            : null}{" "}
          · {view.remainingTurns} turns remaining
        </p>
      </header>
      {gaps.some((c) => c.outcome === "review" || c.outcome === "changed") ? (
        <p>Open decisions · Review changed or unresolved evidence.</p>
      ) : null}
      {[verified, gaps].map((items, i) =>
        items.length ? (
          <section className={stack} key={i === 0 ? "met" : "pending"}>
            <h4 className="font-semibold">{i === 0 ? "Verified checks" : "Unresolved"}</h4>
            <ul className="grid min-w-0 divide-y">
              {items.map((item) => (
                <li key={item.id} className="py-2">
                  <CriterionStatus item={item} agentId={view.agentId} zone={zone} />
                </li>
              ))}
            </ul>
          </section>
        ) : null,
      )}
      {view.plan.assumptions.length ? (
        <section className={stack}>
          <h4 className="font-semibold">Assumptions</h4>
          <ul className="list-disc pl-5">
            {planLines(view.plan.assumptions).map(({ text, key }) => (
              <li key={key}>{text}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
  if (!compact)
    return (
      <section className={stack}>
        {progress}
        {content}
      </section>
    );
  return (
    <section className="grid min-w-0 gap-1 border-t px-3.5 py-3 text-sm">
      {progress}
      <details>
        <summary className="min-h-11 cursor-pointer py-2 font-medium">
          {view.requester ? "Show checklist" : "View mission"}
        </summary>
        {content}
      </details>
      {view.requester ? (
        <Link className={evidenceClass} prefetch={false} href={missionsPath(view.agentId, view.id)}>
          View mission
        </Link>
      ) : null}
    </section>
  );
}
