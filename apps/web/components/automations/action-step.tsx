"use client";

import { AlarmClock, BotMessageSquare } from "lucide-react";
import { useId } from "react";
import { cn } from "@/lib/utils";

/** What a personal agent's automation does (07.24 D-16): a notice for the person, or an agent run. */
export type ActionValue = "reminder" | "agent_turn";

/**
 * Action (07.24 D-16, UI-SPEC § 8.1), the first section for personal agents only: Remind me (a notice at the time,
 * nothing runs) or Have the agent do it, as radio cards in the trigger-card markup. The action is fixed once created
 * (the API refuses a change), so an existing automation shows its own card only, read-only, with how to change it.
 */
export function ActionStep({
  value,
  onChange,
  agentName,
  locked = false,
  disabled = false,
}: {
  value: ActionValue;
  onChange: (next: ActionValue) => void;
  agentName: string;
  /** An existing automation: its card only, `aria-disabled`, and "Create a new one to change this." */
  locked?: boolean | undefined;
  disabled?: boolean | undefined;
}) {
  const name = useId();
  const options = [
    {
      value: "reminder" as const,
      label: "Remind me",
      hint: `A notice at the time you choose. ${agentName} doesn't run.`,
      icon: AlarmClock,
    },
    {
      value: "agent_turn" as const,
      label: "Have the agent do it",
      hint: `${agentName} follows your instructions at the time you choose.`,
      icon: BotMessageSquare,
    },
  ].filter((o) => !locked || o.value === value);
  const off = locked || disabled;
  return (
    <fieldset className="grid gap-2" data-testid="automation-action">
      <legend className="sr-only">Action</legend>
      <div className={cn("grid gap-2", !locked && "sm:grid-cols-2")}>
        {options.map((o) => {
          const selected = value === o.value;
          const Icon = o.icon;
          return (
            <label
              key={o.value}
              data-value={o.value}
              aria-disabled={off || undefined}
              className={cn(
                "flex cursor-pointer items-start gap-2.5 rounded-lg border bg-card p-2.5 transition-colors max-md:min-h-11 sm:flex-col sm:gap-1",
                selected && "border-primary/50 bg-brand-soft/40 ring-1 ring-primary/30",
                off && "cursor-not-allowed",
                disabled && "opacity-60",
                "has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/40",
              )}
            >
              <input
                type="radio"
                name={name}
                value={o.value}
                checked={selected}
                disabled={off}
                onChange={() => onChange(o.value)}
                className="mt-0.5 size-4 shrink-0 accent-primary sm:sr-only"
              />
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 font-medium text-[13px]">
                  <Icon className="size-3.5 text-muted-foreground" aria-hidden />
                  {o.label}
                </span>
                <span className="block text-[11.5px] text-muted-foreground leading-snug">
                  {locked ? "Create a new one to change this." : o.hint}
                </span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
