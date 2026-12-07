import type { HrMonthStatus } from "@ocw/contracts";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

/** 07.19-18 (D-27, UI patterns): the pay run's four steps; confirmed and paying are both "Confirmed". */
const STEPS = ["Draft", "In review", "Confirmed", "Paid"] as const;

const STEP_OF: Record<HrMonthStatus, number> = { draft: 0, proposed: 1, confirmed: 2, paying: 2, closed: 3 };

/**
 * Draft → In review → Confirmed → Paid. Past steps carry a check, the current one is filled and `aria-current="step"`;
 * a closed month shows every step done. Four short labels fit a 390 px row without scrolling.
 */
export function MonthStepper({ status }: { status: HrMonthStatus }) {
  const current = STEP_OF[status];
  const allDone = status === "closed";
  return (
    <ol
      aria-label="Pay run status"
      className="flex min-w-0 items-center gap-1.5 sm:gap-2"
      data-testid="hr-month-stepper"
    >
      {STEPS.map((label, i) => {
        const done = i < current || allDone;
        const isCurrent = i === current;
        return (
          <li
            key={label}
            aria-current={isCurrent ? "step" : undefined}
            className={cn(
              "flex min-w-0 items-center gap-1.5 text-xs sm:gap-2 sm:text-[13px]",
              isCurrent
                ? "font-semibold text-foreground"
                : done
                  ? "text-foreground/80"
                  : "text-muted-foreground",
            )}
          >
            {i > 0 ? (
              <span
                aria-hidden
                className={cn(
                  "h-px w-3 shrink-0 sm:w-6",
                  done || isCurrent ? "bg-foreground/40" : "bg-border",
                )}
              />
            ) : null}
            <span
              aria-hidden
              className={cn(
                "flex size-5 shrink-0 items-center justify-center rounded-full border font-medium text-[10px] tabular-nums",
                done
                  ? "border-transparent bg-emerald-600 text-white dark:bg-emerald-500"
                  : isCurrent
                    ? "border-transparent bg-primary text-primary-foreground"
                    : "border-border bg-background",
              )}
            >
              {done ? <Check className="size-3" /> : i + 1}
            </span>
            <span className="truncate">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}
