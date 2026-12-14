import type { MessageResearch } from "@ocw/contracts";
import { Telescope } from "lucide-react";
import { LabelsPopover } from "./labels-popover";
import { researchDepth } from "./research-body";

export function ResearchReportHeader({
  research,
  agentName,
}: {
  research: MessageResearch;
  agentName: string;
}) {
  const {
    sources,
    depth,
    counts: { verified, unresolved },
  } = research;
  const summary = [
    researchDepth[depth],
    `${sources.length} ${sources.length === 1 ? "source" : "sources"}`,
    verified && `${verified} verified`,
    unresolved && `${unresolved} unresolved`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      data-testid="research-report-header"
      className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex items-center gap-1.5 font-medium text-[11.5px] uppercase tracking-wide">
          <Telescope className="size-3.5" aria-hidden />
          Research report
        </span>
        <span className="text-xs tabular-nums">{summary}</span>
      </div>
      <LabelsPopover agentName={agentName} />
    </div>
  );
}
