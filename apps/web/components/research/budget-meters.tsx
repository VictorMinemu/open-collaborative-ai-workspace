import type { AgentCardResearch } from "@ocw/contracts";
import { cn } from "@/lib/utils";

const meters = [
  ["turns", "Turns"],
  ["searches", "Searches"],
  ["reads", "Page reads"],
  ["minutes", "Minutes"],
] as const;

export function BudgetMeters({ budgets }: { budgets: AgentCardResearch["budgets"] }) {
  return (
    <div className="grid min-w-0 gap-1.5">
      <span className="font-medium text-[11.5px] uppercase tracking-wider">Budget</span>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3 @[26rem]:grid-cols-4">
        {meters.map(([key, label]) => {
          const { used, limit } = budgets[key];
          const full = used >= limit;
          const value = `${Math.min(used, limit)} of ${limit}`;
          const text = full ? `${value} · used up` : value;
          return (
            <div
              role="progressbar"
              data-testid={`research-meter-${key}`}
              aria-label={`${label} used`}
              aria-valuemin={0}
              aria-valuemax={limit}
              aria-valuenow={Math.min(used, limit)}
              aria-valuetext={value}
              aria-description={full ? "Used up" : undefined}
              key={key}
              className="grid min-w-0 grid-rows-[auto_1fr_auto] gap-1"
            >
              <span className="text-muted-foreground text-xs">{label}</span>
              <span className="font-medium text-[13px] tabular-nums">{text}</span>
              <span
                className="block h-1.5 overflow-hidden rounded-full bg-muted dark:bg-white/10"
                aria-hidden
              >
                <span
                  className={cn(
                    "block h-full rounded-full transition-[width] duration-500 motion-reduce:transition-none",
                    full ? "bg-amber-500" : "bg-primary dark:bg-blue-300",
                  )}
                  style={{ width: `${full ? 100 : (used / limit) * 100}%` }}
                />
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
