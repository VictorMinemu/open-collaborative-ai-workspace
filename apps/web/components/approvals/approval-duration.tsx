"use client";
import {
  APPROVAL_SCOPE_LABELS,
  type ApprovalScope,
  type ReusableScope,
  type ShadowPrediction,
} from "@ocw/contracts";
import { useId } from "react";

const descriptions: Record<ApprovalScope, string> = {
  once: "Run once within 15 minutes.",
  task: "Allow repeats with the same values and account until this task ends.",
  hour: "Allow repeats with the same values and account for one hour from now.",
  always: "Allow repeats with the same values and account until you revoke permission in Approvals.",
};
export function scopeRequest(outcome: "approved" | "denied", scope: ApprovalScope) {
  return outcome === "approved" && scope !== "once" ? { scope } : {};
}
export function approvalReceipt(scope: ApprovalScope) {
  return scope === "task"
    ? "Approved for this task."
    : scope === "hour"
      ? "Approved for one hour."
      : "Approved until you revoke permission.";
}

/** No saved client preference. Every new decision starts on Once. */
export function ApprovalDuration({
  scopes,
  value,
  onChange,
  busy,
}: {
  scopes?: readonly ReusableScope[] | undefined;
  value: ApprovalScope;
  onChange: (scope: ApprovalScope) => void;
  busy?: boolean;
}) {
  const name = useId();
  if (!scopes?.length) return null;
  const options: ApprovalScope[] = ["once", ...scopes];
  return (
    <fieldset
      disabled={busy}
      aria-describedby={`${name}-hint`}
      className="min-w-0 space-y-2"
      data-testid="approval-duration"
    >
      <legend className="text-sm font-medium">Allow this exact action</legend>
      <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1">
        {options.map((scope) => (
          <label
            key={scope}
            className="relative flex min-h-11 flex-auto cursor-pointer items-center justify-center rounded-md px-2 text-[13px] font-medium text-muted-foreground has-checked:bg-background has-checked:text-foreground has-checked:shadow-xs has-focus-visible:ring-2 has-focus-visible:ring-ring lg:min-h-9"
          >
            <input
              className="sr-only"
              type="radio"
              name={name}
              value={scope}
              checked={value === scope}
              onChange={() => onChange(scope)}
            />
            {APPROVAL_SCOPE_LABELS[scope]}
          </label>
        ))}
      </div>
      <p id={`${name}-hint`} aria-live="polite" className="text-[13px] leading-5 text-muted-foreground">
        {descriptions[value]}
        {value !== "once" ? " New outside content requires review." : ""}
      </p>
    </fieldset>
  );
}

export function ApprovalPrediction({ shadow }: { shadow?: ShadowPrediction | undefined }) {
  if (!shadow) return null;
  const text =
    shadow.reason === "eligible"
      ? "Automatic approval would have allowed this action. You still decide."
      : shadow.reason === "incidents"
        ? "Two recent failures put this action back in review."
        : shadow.reason === "external_feedback"
          ? "A thumbs down or an undone send put this action back in review."
          : "This action needs individual review.";
  return (
    <p data-testid="approval-prediction" className="text-[13px] leading-5 text-muted-foreground">
      <span className="font-medium text-foreground">Simulation only. </span>
      {text}
    </p>
  );
}
