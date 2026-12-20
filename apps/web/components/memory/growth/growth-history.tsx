"use client";
import type { GrowthPurpose, GrowthRunDetail, GrowthRunSummary } from "@ocw/contracts";
import { ChevronDown } from "lucide-react";
import Link from "next/link";
import { type RefObject, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { type GrowthKey, useGrowthHistory, useGrowthRun } from "@/lib/memory-growth-queries";
import { memoryHref } from "@/lib/memory-tree";
import { growthReasonText, growthStateText, RecentRun } from "./growth-status";
import { GrowthSuggestions } from "./growth-suggestions";

const purposeText: Record<GrowthPurpose, string> = {
  private: "Personal review",
  shared: "Team review",
  style: "Writing style",
  completion: "Work Zone feedback",
  baseline: "Current skill",
  candidate: "Proposed skill",
};
const linkStyle =
  "inline-flex items-center text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11";
export function weekAnchor(week: string | null) {
  return week && /^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/u.test(week) ? `week-${week}` : null;
}

/** Assign fragment ids only to the exact week headings in the already-authorized document. */
export function useJournalHeading(
  container: RefObject<HTMLDivElement | null>,
  text: string,
  week: string | null,
) {
  useEffect(() => {
    const target = weekAnchor(week);
    if (!target || !container.current || !text) return;
    for (const h of container.current.querySelectorAll<HTMLElement>("h2,h3,h4,h5,h6")) {
      if (h.textContent?.trim() !== week) continue;
      h.id = target;
      h.tabIndex = -1;
      h.focus({ preventScroll: true });
      h.scrollIntoView({ block: "start" });
      return () => {
        h.removeAttribute("id");
        h.removeAttribute("tabindex");
      };
    }
  }, [week, container, text]);
}
export function ReviewDetail({ run, onNavigate }: { run: GrowthRunDetail; onNavigate?: () => void }) {
  return (
    <div className="grid min-w-0 gap-3 px-3 pb-3 text-sm">
      {!!run.model && run.calls > 0 && (
        <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
          {run.model.modelId} · {run.model.backend === "org_key" ? "Metered" : "Mock"} · {run.model.provider}
        </p>
      )}
      {!!run.steps.length && (
        <ul className="grid gap-1 text-xs">
          {run.steps.map((step) => (
            <li key={step.purpose} className="text-muted-foreground">
              <span className="font-medium text-foreground">{purposeText[step.purpose]}</span> ·{" "}
              {growthStateText[step.state]}
              {step.reason && step.reason !== run.reason && <span> · {growthReasonText[step.reason]}</span>}
            </li>
          ))}
        </ul>
      )}
      {run.changes.map((change) => {
        const url = memoryHref(change.scopeId, change.path);
        const anchor = weekAnchor(change.week ?? null);
        return (
          <div key={change.fileId} className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
            <Link
              prefetch={false}
              className={linkStyle}
              onNavigate={onNavigate}
              href={anchor ? `${url}?week=${change.week}#${anchor}` : url}
            >
              {anchor ? `Weekly log · ${change.week}` : change.path}
            </Link>
            <div className="flex flex-wrap gap-x-4 text-xs">
              <Link
                className={linkStyle}
                prefetch={false}
                onNavigate={onNavigate}
                href={`${url}?tab=history&v=${change.version}`}
              >
                Compare version {change.version}
              </Link>
              {change.version > 1 && (
                <Link
                  className={linkStyle}
                  prefetch={false}
                  onNavigate={onNavigate}
                  href={`${url}?tab=history&v=${change.version - 1}`}
                >
                  Review previous version
                </Link>
              )}
            </div>
          </div>
        );
      })}
      <GrowthSuggestions items={run.suggestions} />
    </div>
  );
}

function OpenReview({
  identity,
  id,
  onNavigate,
}: {
  identity: GrowthKey;
  id: string;
  onNavigate?: () => void;
}) {
  const detail = useGrowthRun(identity, id);
  if (detail.isError)
    return (
      <p role="alert" className="px-3 pb-3 text-sm">
        This review is unavailable.
      </p>
    );
  if (!detail.data || detail.isFetching)
    return (
      <p role="status" className="px-3 pb-3 text-sm">
        Checking access…
      </p>
    );
  return <ReviewDetail run={detail.data} onNavigate={onNavigate} />;
}

export function GrowthHistoryRows({
  rows,
  zone,
  selected,
  onSelect,
  identity,
  onNavigate,
}: {
  rows: GrowthRunSummary[];
  zone: string;
  selected: string | null;
  onSelect: (id: string | null) => void;
  identity?: GrowthKey;
  onNavigate?: () => void;
}) {
  if (!rows.length)
    return (
      <p role="status" className="text-muted-foreground text-sm">
        No reviews yet
      </p>
    );
  return (
    <ol className="grid gap-2">
      {rows.map((run) => (
        <li key={run.id} className="rounded-md border">
          <button
            type="button"
            className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
            aria-expanded={selected === run.id}
            onClick={() => onSelect(selected === run.id ? null : run.id)}
          >
            <span className="flex-1 text-muted-foreground [&>span]:block">
              <span className="block text-xs">
                {run.trigger === "nightly" ? "Nightly review" : "Work Zone completion"}
              </span>
              <RecentRun run={run} zone={zone} />
            </span>
            <ChevronDown aria-hidden className={selected === run.id ? "size-4 rotate-180" : "size-4"} />
          </button>
          {identity && selected === run.id && (
            <OpenReview identity={identity} id={run.id} onNavigate={onNavigate} />
          )}
        </li>
      ))}
    </ol>
  );
}

export function GrowthHistoryView({
  identity,
  zone,
  onNavigate,
}: {
  identity: GrowthKey;
  zone: string;
  onNavigate: () => void;
}) {
  const history = useGrowthHistory(identity);
  const [selected, setSelected] = useState<string | null>(null);
  if (history.isError)
    return (
      <p role="alert" className="text-sm">
        Review history is unavailable.
      </p>
    );
  if (!history.data || (history.isFetching && !history.isFetchingNextPage))
    return (
      <p role="status" className="text-sm">
        Loading reviews…
      </p>
    );
  return (
    <div className="space-y-2">
      <GrowthHistoryRows
        rows={history.data.pages.flatMap((page) => page.runs)}
        zone={zone}
        identity={identity}
        selected={selected}
        onSelect={setSelected}
        onNavigate={onNavigate}
      />
      {history.hasNextPage && (
        <Button
          className="max-lg:h-11"
          variant="outline"
          disabled={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}
        >
          Load more reviews
        </Button>
      )}
    </div>
  );
}
