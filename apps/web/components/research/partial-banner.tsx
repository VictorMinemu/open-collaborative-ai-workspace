import type { MessageResearch } from "@ocw/contracts";
import { TriangleAlert } from "lucide-react";
import { limitWords } from "./research-body";

export function PartialBanner({ partial }: { partial: MessageResearch["partial"] }) {
  if (!partial) return null;
  const reason =
    partial.reason === "stopped"
      ? partial.by
        ? `${partial.by.name} stopped it`
        : "it was stopped"
      : `the ${limitWords[partial.reason]} limit ran out`;
  return (
    <div
      role="note"
      data-testid="research-partial"
      className="flex min-w-0 items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
    >
      <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 wrap-anywhere">
        Partial report: {reason} before every question was answered. What's missing is under Unresolved.
      </span>
    </div>
  );
}
