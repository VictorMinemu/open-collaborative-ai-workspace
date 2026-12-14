"use client";
import type { AgentCardResearch, ResearchDepth } from "@ocw/contracts";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { BudgetMeters } from "./budget-meters";
import { PlanList } from "./plan-list";

export const researchDepth: Record<ResearchDepth, string> = {
  quick: "Quick",
  standard: "Standard",
  deep: "Deep",
};
interface Props {
  research: AgentCardResearch;
  agentName: string;
  reportHref?: string;
}
/** The task's goal can be shorter than the question. Keep the full question in the heading. */
export function ResearchQuestion({ titleId, text }: { titleId: string; text: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded]);
  return (
    <div className="min-w-0">
      <h3
        ref={ref}
        id={titleId}
        data-testid="agent-card-title"
        className={cn("wrap-anywhere font-semibold text-[15px] leading-snug", !expanded && "line-clamp-3")}
      >
        {text}
      </h3>
      {(expanded || clamped) && (
        <Button
          size="sm"
          variant="link"
          type="button"
          aria-expanded={expanded}
          aria-controls={titleId}
          className="max-lg:h-11"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Show full question"}
        </Button>
      )}
    </div>
  );
}

export const limitWords = {
  turns: "turn",
  searches: "search",
  reads: "page-read",
  minutes: "time",
  deadline: "time",
};

function endReason({ phase, stoppedBy, endReason, reportMessageId }: AgentCardResearch, agent: string) {
  if (phase === "failed")
    return `The research stopped because of an error and found nothing to report. Ask ${agent} to try again.`;
  if (phase === "stopped")
    return `${stoppedBy ? `Stopped by ${stoppedBy.name}` : "Stopped"}. ${reportMessageId ? "A partial report was posted." : "Nothing was found to report yet."}`;
  if (phase !== "partial" || !endReason || endReason === "error" || endReason === "stopped") return null;
  return `The ${limitWords[endReason]} limit ran out.${reportMessageId ? " A partial report was posted." : ""}`;
}

export function ResearchBody({ research, agentName, reportHref }: Props) {
  const reason = endReason(research, agentName);
  const { phase, counts, reportMessageId } = research;
  const report = reportMessageId && (phase === "done" || phase === "partial" || phase === "stopped");
  return (
    <>
      <div data-testid="task-body" className="grid min-w-0 gap-3 px-3.5 pb-3.5">
        <p className="wrap-anywhere text-muted-foreground text-xs" data-testid="research-caption">
          {researchDepth[research.depth]} · asked by {research.askedBy.name}
        </p>
        {research.phase === "planning" && !research.plan.length && (
          <p className="text-muted-foreground text-[13px]" data-testid="research-planning">
            Making a plan…
          </p>
        )}
        {research.plan.length > 0 && <PlanList plan={research.plan} />}
        <BudgetMeters budgets={research.budgets} />
        {reason && (
          <p className="wrap-anywhere text-[13px]" data-testid="research-end-reason">
            {reason}
          </p>
        )}
      </div>
      {report && (
        <div
          className="flex flex-wrap items-center gap-2 border-t bg-muted/35 px-3.5 py-2.5 dark:bg-white/[0.02]"
          data-testid="agent-card-actions"
        >
          {reportHref && (
            <Link
              className={cn(buttonVariants({ variant: "outline", size: "sm" }), "max-lg:h-11 max-sm:w-full")}
              data-testid="research-view-report"
              href={reportHref}
              scroll={false}
            >
              View report <ArrowRight aria-hidden />
            </Link>
          )}
          <span className="text-muted-foreground text-xs tabular-nums" data-testid="research-summary">
            Report posted
            {counts
              ? ` · ${counts.sources} ${counts.sources === 1 ? "source" : "sources"} · ${counts.unresolved} unresolved`
              : ""}
          </span>
        </div>
      )}
    </>
  );
}
