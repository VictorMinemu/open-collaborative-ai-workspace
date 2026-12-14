import { EVIDENCE_LEVELS } from "@ocw/contracts";
import { EvidenceBadge } from "@/components/markdown/evidence";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";

export function LabelsPopover({ agentName }: { agentName: string }) {
  const descriptions = {
    verified: "A quote checked against the page supports it.",
    supported: "A cited source says it, without a checked quote.",
    inferred: `${agentName} reasoned it from the sources.`,
    unresolved: "The sources didn't settle it.",
  };
  return (
    <Popover>
      <PopoverTrigger className="relative rounded-sm text-primary text-xs underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11">
        About the labels
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-(--available-height) w-[min(22rem,calc(100vw-2rem))] overflow-y-auto p-4 motion-reduce:transition-none"
      >
        <PopoverTitle className="font-semibold text-sm">What the labels mean</PopoverTitle>
        <dl className="mt-3 grid gap-3">
          {EVIDENCE_LEVELS.map((level) => (
            <div key={level} className="grid grid-cols-[6rem_minmax(0,1fr)] items-start gap-2">
              <dt>
                <EvidenceBadge level={level} />
              </dt>
              <dd className="wrap-anywhere text-[13px]">{descriptions[level]}</dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );
}
