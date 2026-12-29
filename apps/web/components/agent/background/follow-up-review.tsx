"use client";
import type { FollowUpTerms, FollowUpView, PulseOutcome } from "@ocw/contracts";
import { clockFormat } from "@/lib/clock";
import { EvidenceLinks } from "./evidence-links";
import { stack } from "./review-sheet";

export const followStates: Record<FollowUpView["status"], string> = {
  draft: "Draft",
  active: "Active",
  ready: "Ready to close",
  paused: "Paused",
  stopped: "Stopped",
  closed: "Closed",
};
export const resultNames: Record<PulseOutcome, string> = {
  checked: "Checked",
  no_change: "Nothing changed",
  outside_hours: "Outside working hours",
  limit: "Limit reached",
  unknown_cost: "Cost unavailable",
  held: "Waiting for confirmation",
  busy: "Chat busy. The check will try again.",
  source_unavailable: "Source unavailable",
  interrupted: "Check interrupted. Review missed events.",
  needs_review: "Needs review",
  model_unavailable: "Model unavailable",
};
export const testNames: Record<FollowUpTerms["criteria"][number]["test"], string> = {
  date_reached: "The date has arrived",
  event_received: "A verified event has arrived",
  card_done: "The card is done",
  review: "Requires a judgment",
};
export function localCheck(value: string | null, zone: string) {
  if (!value) return "Not scheduled";
  return clockFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: zone }).format(
    new Date(value),
  );
}
function days(n: number) {
  return n === 1 ? "Every day" : `Every ${n} days`;
}
export function FollowTimes({ view }: { view: FollowUpView }) {
  return (
    <dl className="grid gap-x-6 gap-y-2 text-sm @md:grid-cols-2">
      {(["review", "reminder"] as const).map((k) => (
        <div key={k}>
          <dt className="text-muted-foreground">Next {k}</dt>
          <dd>{localCheck(k === "review" ? view.nextReviewAt : view.nextReminderAt, view.terms.timeZone)}</dd>
        </div>
      ))}
    </dl>
  );
}
export function FollowUpReview({ view }: { view: FollowUpView }) {
  const t = view.terms;
  return (
    <div className={`${stack} [overflow-wrap:anywhere]`}>
      <h3 className="font-semibold">{t.objective}</h3>
      <p>Source · {view.source && view.sourceLabel ? view.sourceLabel : "Source unavailable"}</p>
      {view.source && view.source.kind !== "date" && view.sourceLink && view.sourceLabel ? (
        <EvidenceLinks agentId={view.agentId} evidence={[{ label: "Open source", link: view.sourceLink }]} />
      ) : null}
      <p>
        Review · {days(t.reviewDays)}
        <br />
        Reminder · {t.reminderDays ? days(t.reminderDays) : "Off"}
        <br />
        Time zone · {t.timeZone}
      </p>
      <FollowTimes view={view} />
      <p className="text-muted-foreground">
        A verified event can start a check sooner. An optional Pulse checks during working hours. Neither
        changes your reminder schedule.
      </p>
      <h4 className="mt-2 font-medium">Closure checklist</h4>
      <ul className="grid list-disc gap-2 pl-5">
        {t.criteria.map((c) => (
          <li key={c.id}>
            {c.label} · {testNames[c.test]}
          </li>
        ))}
      </ul>
      <h4 className="mt-2 font-medium">Independent checks</h4>
      <p>
        Read this source, compare it with the checklist and record the result
        {t.actions.includes("remind") ? ", then send reminders on the separate schedule" : ""}.
      </p>
      <p>
        {t.assessment === "private"
          ? `Private review · ${view.model?.modelId ?? "Model unavailable"}`
          : "Rule-based checks. You decide any review items."}
      </p>
      <h4 className="mt-2 font-medium">Your approval</h4>
      <p>
        {t.requiresApproval.includes("close")
          ? "Confirm closure after all criteria are met."
          : "Close automatically when every criterion has evidence."}{" "}
        External actions always need separate approval.
      </p>
    </div>
  );
}
