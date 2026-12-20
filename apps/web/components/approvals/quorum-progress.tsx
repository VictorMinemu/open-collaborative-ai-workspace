import type { QuorumProgress as Progress } from "@ocw/contracts";

const states: Record<Progress["state"], string> = {
  pending: "Waiting for review",
  approved: "Authorized · waiting for use",
  denied: "Rejected",
  expired: "Expired",
  cancelled: "Cancelled",
  review_again: "Review required again",
  applied: "Authorization used",
};
function money(minor: number) {
  const digits = String(minor).padStart(3, "0");
  return `USD ${digits.slice(0, -2)}.${digits.slice(-2)}`;
}
/** The server supplies each independent requirement. Several roles never give one person additional votes. */
export function QuorumProgress({ value }: { value: Progress | undefined }) {
  if (!value) return null;
  const { amount, groups, ownDecision, requesterConfirmation: personal, state } = value;
  const requirements = groups.map((group, index) => ({ ...group, label: `Requirement ${index + 1}` }));
  return (
    <section
      className="grid min-w-0 gap-2 text-sm"
      aria-label="Review progress"
      aria-live="polite"
      aria-atomic="true"
    >
      <p className="font-medium">{states[state]}</p>
      {amount ? (
        <p className="font-medium tabular-nums">Payment amount · {money(amount.amountMinor)}</p>
      ) : null}
      {requirements.length > 0 ? (
        <ul className="grid gap-2">
          {requirements.map((g) => (
            <li key={g.label} className="grid gap-1">
              <span className="flex flex-wrap justify-between gap-x-2 text-xs">
                <span>{g.label}</span>
                <span className="tabular-nums">
                  {g.completed} of {g.required} {g.required === 1 ? "reviewer" : "reviewers"}
                </span>
              </span>
              <progress
                className="h-1.5 w-full accent-primary"
                aria-label={g.label}
                value={g.completed}
                max={g.required}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {state === "pending" && ownDecision === "approved" ? (
        <p>Your approval was recorded. The request is still pending.</p>
      ) : null}
      {personal && state === "pending" ? (
        <p>
          {personal.confirmed
            ? "Your personal confirmation was recorded."
            : "Confirm use of your signed-in session."}{" "}
          This confirmation is separate from reviewer votes.
        </p>
      ) : null}
      {state === "pending" && !personal && !ownDecision ? (
        <p className="text-muted-foreground">
          {value.canDecide
            ? "You can review this action. One rejection ends the request."
            : "You cannot vote on this request."}
        </p>
      ) : null}
    </section>
  );
}

export type ReviewPointer = { id: string; actionHash: string };
export function matchesPrivateReview(
  pointer: ReviewPointer,
  detail: (ReviewPointer & { kind: string }) | undefined,
) {
  return detail?.kind === "tool.call" && detail.id === pointer.id && detail.actionHash === pointer.actionHash;
}
