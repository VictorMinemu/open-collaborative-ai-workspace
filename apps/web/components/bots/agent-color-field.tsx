"use client";

import { AGENT_COLOR_LABELS, AGENT_COLORS, type AgentColor } from "@ocw/contracts";
import { Check } from "lucide-react";
import { onRadioGroupKeyDown } from "@/components/work-zone/new-session-sections";
import { agentColorVar } from "@/lib/agent-colors";
import { cn } from "@/lib/utils";

/**
 * A personal agent's colour (07.23 D-08, UI-SPEC § 3.4): the closed palette as 8 swatches in a radiogroup named
 * "Colour", under the Avatar row of its settings. One tab stop (the checked swatch); arrow keys move and select, as the
 * avatar choice selects on click. The value is saved by the sheet's own Save; the API accepts only the palette's keys
 * (T-07.23-22-01). The swatch is the colour's only use as a fill here, named by its label (N5).
 */
export function AgentColorField({
  value,
  onChange,
}: {
  value: AgentColor;
  onChange: (color: AgentColor) => void;
}) {
  return (
    <div className="grid gap-2">
      <span className="font-medium text-[13px]" aria-hidden>
        Colour
      </span>
      <div
        role="radiogroup"
        aria-label="Colour"
        data-testid="agent-color"
        onKeyDown={onRadioGroupKeyDown}
        className="flex flex-wrap items-center gap-2 py-0.5 pl-0.5 max-lg:gap-1.5"
      >
        {AGENT_COLORS.map((key) => {
          const checked = value === key;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={AGENT_COLOR_LABELS[key]}
              data-color={key}
              tabIndex={checked ? 0 : -1}
              onClick={() => onChange(key)}
              style={{ backgroundColor: agentColorVar(key) }}
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full transition-shadow max-lg:size-11",
                "focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-4 focus-visible:outline-solid",
                checked && "ring-2 ring-ring ring-offset-2 ring-offset-background",
              )}
            >
              {checked ? <Check aria-hidden className="size-3.5 text-white dark:text-background" /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
