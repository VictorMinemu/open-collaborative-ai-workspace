import {
  type GrowthModel,
  type GrowthReason,
  type GrowthRunSummary,
  type GrowthState,
  isGrowthPool,
  type MemoryGrowthSettings,
} from "@ocw/contracts";
import { clockFormat } from "@/lib/clock";

/** ADR-0115: the organization's ChatGPT subscription pool, an explicit choice that names no model. */
export const GROWTH_POOL_LABEL = "Organization ChatGPT subscription (pool)";
/** The model picker's option text. */
export function growthModelName(m: GrowthModel) {
  if (isGrowthPool(m)) return GROWTH_POOL_LABEL;
  return `${m.provider} · ${m.modelId} · ${m.backend === "mock" ? "Local mock" : "Organization key"}`;
}
/** A finished run's model line: who paid and how. */
export function growthModelLine(m: GrowthModel) {
  if (isGrowthPool(m)) return "ChatGPT subscription (pool) · Not metered";
  return `${m.modelId} · ${m.backend === "org_key" ? "Metered" : "Mock"} · ${m.provider}`;
}

export const growthReasonText: Record<GrowthReason, string> = {
  no_sources: "No eligible messages in this period",
  model_unavailable: "The selected model is unavailable. Choose an eligible model.",
  policy_changed: "The payer, model or limits changed. Review the current terms.",
  quota: "The daily limit has been reached.",
  consent_changed: "Review settings changed. This request is no longer authorized.",
  interrupted: "This review was interrupted. It won’t be sent again.",
  invalid_output: "The response could not be verified. No changes were made from it.",
  source_changed: "The source changed or is no longer available.",
  access_lost: "You no longer have access to this review.",
  limit: "This request exceeds the review limits.",
  expired: "This review expired.",
  no_examples: "Save examples to compare skill versions.",
  conflict: "The destination changed before the review could be applied.",
  no_delivery: "A private chat with this agent is required.",
  unsafe: "The proposed change did not pass the content checks.",
  deferred: "There weren’t enough calls left for this review.",
};
export const growthStateText: Record<GrowthState, string> = {
  disabled: "Off",
  queued: "Scheduled",
  running: "In progress",
  completed: "Completed",
  skipped: "Skipped",
  stale: "Out of date",
  incomplete: "Incomplete",
  paused: "Paused",
  unavailable: "Unavailable",
  deferred: "Deferred",
  refused: "Blocked",
};
export function localReviewTime(iso: string, zone: string) {
  return clockFormat("en", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
  }).format(new Date(iso));
}
export function GrowthStatus({
  latest,
  nextRun,
  timeZone,
}: Pick<MemoryGrowthSettings, "latest" | "nextRun" | "timeZone">) {
  return (
    <div role="status" className="space-y-1 text-muted-foreground text-sm">
      {latest ? <RecentRun run={latest} zone={timeZone} /> : <p>No reviews yet</p>}
      {nextRun ? (
        <p>
          Next review <time dateTime={nextRun}>{localReviewTime(nextRun, timeZone)}</time> · {timeZone}
        </p>
      ) : null}
    </div>
  );
}
export function RecentRun({ run, zone }: { run: GrowthRunSummary; zone: string }) {
  return (
    <>
      <span className="block">
        <span className="font-medium text-foreground">{growthStateText[run.state]}</span> ·{" "}
        <time dateTime={run.createdAt}>{localReviewTime(run.createdAt, zone)}</time> · {run.calls}{" "}
        {run.calls === 1 ? "call" : "calls"}
      </span>
      {run.reason ? <span className="block">{growthReasonText[run.reason]}</span> : null}
      {run.skippedWindows > 0 ? (
        <span className="block">
          {run.skippedWindows} earlier {run.skippedWindows === 1 ? "window was" : "windows were"} skipped.
        </span>
      ) : null}
    </>
  );
}
