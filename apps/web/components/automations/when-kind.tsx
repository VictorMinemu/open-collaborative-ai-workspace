"use client";

import { CalendarCheck, CalendarDays, Repeat } from "lucide-react";
import { useId } from "react";
import { cn } from "@/lib/utils";

/** How a schedule runs (07.24 D-13, D-14, D-17; UI-SPEC § 8.2): once, repeating, or N days before a board's date. */
export type WhenKindValue = "once" | "repeats" | "board_date";

const KINDS = [
  { value: "once", label: "Once", icon: CalendarCheck },
  { value: "repeats", label: "Repeats", icon: Repeat },
  { value: "board_date", label: "Before a date", icon: CalendarDays },
] as const;

/**
 * Once · Repeats · Before a date (UI-SPEC § 8.2) in the segmented look: a native radio group, so arrows move between
 * the options and the checked one is announced. Under the Schedule card for every schedule automation, team bots
 * included.
 */
export function WhenKind({
  value,
  onChange,
  disabled,
}: {
  value: WhenKindValue;
  onChange: (next: WhenKindValue) => void;
  disabled?: boolean | undefined;
}) {
  const name = useId();
  return (
    <fieldset data-testid="when-kind" className="min-w-0">
      <legend className="sr-only">How often</legend>
      <div className="inline-flex max-w-full rounded-lg bg-muted p-1">
        {KINDS.map((k) => {
          const checked = value === k.value;
          const Icon = k.icon;
          return (
            <label
              key={k.value}
              data-value={k.value}
              className={cn(
                "inline-flex h-7 cursor-pointer select-none items-center gap-1.5 rounded-md px-3 font-medium text-[13px] text-muted-foreground transition-colors max-md:h-11",
                "has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/40",
                checked && "bg-background text-foreground shadow-xs",
                disabled && "cursor-not-allowed opacity-60",
              )}
            >
              <input
                type="radio"
                name={name}
                value={k.value}
                checked={checked}
                disabled={disabled}
                onChange={() => onChange(k.value)}
                className="sr-only"
              />
              <Icon className="size-3.5" aria-hidden />
              {k.label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
