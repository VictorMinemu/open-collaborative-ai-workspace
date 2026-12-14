import type { AgentCardResearch } from "@ocw/contracts";
import { CircleCheck, CircleDashed, CircleDot, CircleHelp, Minus } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const states = {
  pending: { icon: CircleDashed, label: "Not started", color: "text-muted-foreground" },
  active: { icon: CircleDot, label: "Researching", color: "text-primary" },
  done: { icon: CircleCheck, label: null, color: "text-emerald-600 dark:text-emerald-400" },
  unresolved: { icon: CircleHelp, label: "Unresolved", color: "text-amber-600 dark:text-amber-400" },
  skipped: { icon: Minus, label: "Not reached", color: "text-muted-foreground" },
};
const VISIBLE = 6;
export function PlanList({ plan }: { plan: AgentCardResearch["plan"] }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <div className="grid min-w-0 gap-1.5">
      <span className="font-medium text-[11.5px] uppercase tracking-wider">Plan</span>
      <ol id={id} aria-label="Plan" data-testid="research-plan" className="grid gap-1">
        {(expanded ? plan : plan.slice(0, VISIBLE)).map((item) => {
          const { icon: Icon, label, color } = states[item.state];
          return (
            <li
              key={item.id}
              data-testid="research-subq"
              data-state={item.state}
              className="grid min-h-8 grid-cols-[16px_minmax(0,1fr)] items-start gap-x-2 text-[13.5px] leading-5 @[26rem]:grid-cols-[16px_minmax(0,1fr)_auto]"
            >
              <Icon className={cn("mt-0.5 size-3.5", color)} aria-hidden />
              <span className="min-w-0 wrap-anywhere">{item.text}</span>
              <span className="col-start-2 text-muted-foreground text-xs leading-5 @[26rem]:col-start-3 @[26rem]:text-right">
                {label ?? `${item.sources} ${item.sources === 1 ? "source" : "sources"}`}
              </span>
            </li>
          );
        })}
      </ol>
      {plan.length > VISIBLE && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-self-start max-lg:h-11"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : `Show ${plan.length - VISIBLE} more`}
        </Button>
      )}
    </div>
  );
}
