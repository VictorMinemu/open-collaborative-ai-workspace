import {
  RESEARCH_DEPTHS,
  type ResearchBudget,
  type ResearchDepth,
  type ResearchLimits,
  type WebResearchSettingsView,
} from "@ocw/contracts";
import { useState } from "react";
import { CONFLICT_NOTICE } from "@/components/sandbox/settings/limits-form";
import { Button } from "@/components/ui/button";
import { NumberField, Section } from "../settings-primitives";

const fields = [
  ["turns", "Turns"],
  ["searches", "Searches"],
  ["reads", "Page reads"],
  ["minutes", "Minutes"],
] as const satisfies readonly (readonly [keyof ResearchBudget, string])[];
const depths: Record<ResearchDepth, string> = { quick: "Quick", standard: "Standard", deep: "Deep" };

interface Props {
  research: WebResearchSettingsView["research"];
  initial?: ResearchLimits;
  pending?: boolean;
  conflict?: boolean;
  off?: boolean;
  onSave: (limits: ResearchLimits) => void;
}

function limitError(value: number, max: number) {
  if (!Number.isFinite(value) || value < 1) return "At least 1.";
  if (value > max) return `Can't be more than ${max}.`;
  if (!Number.isInteger(value)) return "Use a whole number.";
  return undefined;
}

export function ResearchLimitsForm({ research, initial, pending, off, onSave, conflict }: Props) {
  const [draft, setDraft] = useState(initial ?? research.limits);
  const changed = RESEARCH_DEPTHS.some((depth) =>
    fields.some(([key]) => draft[depth][key] !== research.limits[depth][key]),
  );
  const invalid = RESEARCH_DEPTHS.some((depth) =>
    fields.some(([key]) => limitError(draft[depth][key], research.maxima[depth][key])),
  );
  const disabled = off || pending || !changed || invalid;
  return (
    <Section
      title="Deep research limits"
      description="A research task stops when any limit runs out and posts what it found. You can lower these, not raise them."
    >
      <form
        noValidate
        className="grid min-w-0 gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!disabled) onSave(draft);
        }}
      >
        <div className="grid gap-4 md:rounded-2xl md:border md:bg-card md:p-4">
          <div aria-hidden className="hidden grid-cols-5 gap-3 font-medium text-sm md:grid">
            <span />
            {fields.map(([key, label]) => (
              <span key={key}>{label}</span>
            ))}
          </div>
          {RESEARCH_DEPTHS.map((depth) => (
            <fieldset
              key={depth}
              disabled={off || pending}
              aria-label={depths[depth]}
              className="grid min-w-0 grid-cols-2 gap-3 max-md:rounded-2xl max-md:border max-md:bg-card max-md:p-4 md:grid-cols-5"
            >
              <div className="col-span-2 md:col-span-1">
                <p className="font-medium text-sm">{depths[depth]}</p>
                <p className="text-muted-foreground text-xs">Most a bot can use</p>
              </div>
              {fields.map(([key, label]) => {
                const max = research.maxima[depth][key];
                return (
                  <NumberField
                    key={key}
                    label={label}
                    groupLabel={depths[depth]}
                    error={limitError(draft[depth][key], max)}
                    hint={`Max ${max}`}
                    value={draft[depth][key]}
                    min={1}
                    max={max}
                    onChange={(value) =>
                      setDraft((prev) => ({ ...prev, [depth]: { ...prev[depth], [key]: value } }))
                    }
                    testId={`research-limit-${depth}-${key}`}
                    touch
                  />
                );
              })}
            </fieldset>
          ))}
        </div>
        <div className="flex flex-col justify-end gap-2 sm:flex-row">
          <Button
            variant="ghost"
            size="sm"
            type="button"
            className="max-lg:h-11"
            disabled={off || pending}
            onClick={() => setDraft(research.maxima)}
          >
            Reset to the maximum
          </Button>
          <Button
            size="sm"
            type="submit"
            className="max-lg:h-11"
            data-testid="research-limits-save"
            aria-describedby={off ? "web-off-banner" : undefined}
            aria-busy={pending || undefined}
            disabled={disabled}
          >
            {pending ? "Saving…" : "Save limits"}
          </Button>
        </div>
        {conflict && (
          <p role="status" className="text-amber-800 text-xs sm:text-right dark:text-amber-200">
            {CONFLICT_NOTICE}
          </p>
        )}
      </form>
    </Section>
  );
}
