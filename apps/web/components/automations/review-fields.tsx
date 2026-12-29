"use client";

import { APP_REVIEW_LIMITS, type AppReviewChange, type AutomationAppReview, RuntimeId } from "@ocw/contracts";
import { useId } from "react";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { RUNTIMES } from "@/components/work-zone/meta";

/** What a person may change of a mini app's review (ADR-0173); its app, list and project stay. */
export interface ReviewValue {
  tellAt: string;
  perNight: string;
  runtime: RuntimeId;
}

export const NEW_REVIEW: ReviewValue = {
  tellAt: APP_REVIEW_LIMITS.tellAtDefault,
  perNight: String(APP_REVIEW_LIMITS.perNightDefault),
  runtime: "claude-code",
};

export const reviewValueOf = (
  r: Pick<AutomationAppReview, "tellAt" | "perNight" | "runtime">,
): ReviewValue => ({
  tellAt: r.tellAt,
  perNight: String(r.perNight),
  runtime: r.runtime,
});

/** The settings to save, or the one sentence that says what to fix. */
export function reviewOf(v: ReviewValue): Required<AppReviewChange> | string {
  const perNight = Number(v.perNight.trim());
  if (!Number.isInteger(perNight) || perNight < 1 || perNight > APP_REVIEW_LIMITS.perNightMax)
    return `Choose from 1 to ${APP_REVIEW_LIMITS.perNightMax} proposals a night`;
  if (!/^\d{2}:\d{2}$/.test(v.tellAt)) return "Enter a time";
  return { tellAt: v.tellAt, perNight, runtime: v.runtime };
}

const runtimes = Object.fromEntries(RuntimeId.options.map((id) => [id, RUNTIMES[id].label]));

export function ReviewFields({
  value,
  onChange,
  error,
  disabled,
}: {
  value: ReviewValue;
  onChange: (next: ReviewValue) => void;
  error?: string | undefined;
  disabled?: boolean | undefined;
}) {
  const id = useId();
  const set = (patch: Partial<ReviewValue>) => onChange({ ...value, ...patch });
  return (
    <div className="grid gap-2" data-testid="review-fields">
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id={`${id}-tell`} label="Tell me at">
          <Input
            id={`${id}-tell`}
            type="time"
            data-testid="review-tell-at"
            className="max-md:h-11"
            value={value.tellAt}
            disabled={disabled}
            onChange={(e) => set({ tellAt: e.target.value })}
          />
        </FormField>
        <FormField id={`${id}-count`} label="Proposals a night, at most">
          <Input
            id={`${id}-count`}
            type="number"
            min={1}
            max={APP_REVIEW_LIMITS.perNightMax}
            data-testid="review-per-night"
            className="max-md:h-11"
            value={value.perNight}
            disabled={disabled}
            aria-invalid={!!error}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(e) => set({ perNight: e.target.value })}
          />
        </FormField>
      </div>
      <FormField id={`${id}-runtime`} label="Do the approved work with">
        <Select
          value={value.runtime}
          items={runtimes}
          disabled={disabled ?? false}
          onValueChange={(v) => v && set({ runtime: v as RuntimeId })}
        >
          <SelectTrigger id={`${id}-runtime`} data-testid="review-runtime" className="max-md:h-11" />
          <SelectContent>
            {RuntimeId.options.map((r) => (
              <SelectItem key={r} value={r} className="max-md:min-h-11">
                {RUNTIMES[r].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormField>
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
