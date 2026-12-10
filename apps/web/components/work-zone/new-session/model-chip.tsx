"use client";

import { EFFORT_LABELS, type ModelControl, type RuntimeId } from "@ocw/contracts";
import { Check, ChevronDown, ChevronRight, Search } from "lucide-react";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { ControlChip, ControlSurface, SurfaceList, SurfaceOption, SurfaceSection } from "../control-surface";
import { RUNTIMES, RuntimeLogo, RuntimeMark } from "../meta";
import { CHIP_CLASS, CHIP_LABEL_CLASS, ChipTail, openOnArrowDown } from "./folder-chip";
import { afterModelPick, effortOptions, type ModelGroup, modelChipLabel } from "./model";

/** More models than this in total and the Model surface shows its search. */
const MODEL_SEARCH_MIN = 10;

const TONE_CLASS: Record<ModelGroup["tone"], string> = {
  muted: "text-muted-foreground",
  warning: "text-amber-700 dark:text-amber-300",
  destructive: "text-red-700 dark:text-red-300",
};

/** The chosen catalog row; null for the agent's default model. */
export function chosenModelOf(
  groups: readonly ModelGroup[],
  runtime: RuntimeId,
  model: string,
): ModelControl | null {
  if (model === "default") return null;
  const g = groups.find((x) => x.runtime === runtime);
  return [...(g?.models ?? []), ...(g?.legacy ?? [])].find((m) => m.id === model) ?? null;
}

/**
 * The model the agent runs when left on Default: the catalog row the device marks as its default (07.22 polish, so the
 * chip reads "Sonnet 5" rather than only the agent's name). Null while the catalog is loading or names none.
 */
export function defaultModelOf(groups: readonly ModelGroup[], runtime: RuntimeId): ModelControl | null {
  const g = groups.find((x) => x.runtime === runtime);
  return [...(g?.models ?? []), ...(g?.legacy ?? [])].find((m) => m.isDefault) ?? null;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * The Model surface (UI-SPEC § 1.4, D-11 "agent chosen inside Model"): Claude Code, then Codex, each with the models that
 * agent reported on the chosen device (older ones folded), a not-ready agent with its note and no rows, a device that
 * has not listed its models with one Default row; then How hard to think when the chosen model lists efforts.
 */
export function ModelSurfaceBody({
  groups,
  runtime,
  model,
  effort,
  onPickModel,
  onPickEffort,
}: {
  groups: readonly ModelGroup[];
  runtime: RuntimeId;
  /** "default" or the chosen model id. */
  model: string;
  /** "default" or the chosen effort. */
  effort: string;
  /** Sets the agent and the model (null = the agent's default) and resets the effort. */
  onPickModel: (runtime: RuntimeId, model: ModelControl | null) => void;
  onPickEffort: (effort: string) => void;
}) {
  const chosen = chosenModelOf(groups, runtime, model);
  const [olderOpen, setOlderOpen] = useState<boolean>(!!chosen?.legacy);
  const [query, setQuery] = useState("");
  const total = groups.reduce((n, g) => n + g.models.length + g.legacy.length, 0);
  const searchable = total > MODEL_SEARCH_MIN;
  const q = fold(query.trim());
  const matches = (m: ModelControl) => !q || fold(m.displayName).includes(q) || fold(m.id).includes(q);
  const efforts = effortOptions(chosen);

  const modelRow = (g: ModelGroup, m: ModelControl) => (
    <SurfaceOption
      key={m.id}
      data-testid="model-option"
      data-runtime={g.runtime}
      data-value={m.id}
      selected={runtime === g.runtime && model === m.id}
      onSelect={() => onPickModel(g.runtime, m)}
      className="max-md:min-h-11"
    >
      <span className="min-w-0 truncate">{m.displayName}</span>
      {runtime === g.runtime && model === m.id ? (
        <Check aria-hidden className="ml-auto size-4 shrink-0 text-primary" />
      ) : null}
    </SurfaceOption>
  );

  const defaultRow = (g: ModelGroup, secondary: string) => (
    <SurfaceOption
      data-testid="model-option"
      data-runtime={g.runtime}
      data-value="default"
      selected={runtime === g.runtime && model === "default"}
      onSelect={() => onPickModel(g.runtime, null)}
      className="max-md:min-h-11"
      secondary={secondary}
    >
      <span className="min-w-0 truncate">Default</span>
      {runtime === g.runtime && model === "default" ? (
        <Check aria-hidden className="ml-auto size-4 shrink-0 text-primary" />
      ) : null}
    </SurfaceOption>
  );

  return (
    <div className="grid gap-0.5">
      {searchable ? (
        <div className="relative px-1 pt-1 pb-1">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search models"
            aria-label="Search models"
            className="h-9 pl-8 max-md:h-11 max-md:text-base"
          />
        </div>
      ) : null}

      {groups.map((g) => {
        const models = g.models.filter(matches);
        const legacy = g.legacy.filter(matches);
        const showOlder = olderOpen || !!q;
        return (
          <div
            key={g.runtime}
            role="group"
            aria-label={g.label}
            className="py-0.5 [&+&]:border-t [&+&]:pt-1.5"
          >
            <p className="flex min-w-0 items-center gap-1.5 px-2.5 pt-1 pb-1 text-[12px] text-muted-foreground">
              <RuntimeMark runtime={g.runtime} className="size-3.5" />
              <span className="font-semibold text-foreground">{g.label}</span>
              <span>· {g.vendor}</span>
            </p>
            {g.state === "not-ready" || g.state === "loading" ? (
              <p
                data-testid="model-agent-note"
                className={cn("px-2.5 pb-1.5 text-[12.5px] leading-snug", TONE_CLASS[g.tone])}
              >
                {g.state === "loading" ? `Loading ${g.label}'s models…` : g.note}
              </p>
            ) : g.state === "no-catalog" ? (
              <SurfaceList label={g.label}>{defaultRow(g, g.note ?? "")}</SurfaceList>
            ) : (
              <>
                {g.note ? (
                  <p className={cn("px-2.5 pb-1 text-[12px] leading-snug", TONE_CLASS[g.tone])}>{g.note}</p>
                ) : null}
                {!q || models.length > 0 ? (
                  <SurfaceList label={g.label}>
                    {q ? null : defaultRow(g, `${g.label} picks`)}
                    {models.map((m) => modelRow(g, m))}
                  </SurfaceList>
                ) : null}
                {g.legacy.length > 0 && !q ? (
                  <button
                    type="button"
                    data-surface-item
                    aria-expanded={showOlder}
                    onClick={() => setOlderOpen((o) => !o)}
                    className="flex w-full items-center gap-1 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-muted-foreground outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/30 max-md:min-h-11"
                  >
                    Older models
                    {showOlder ? (
                      <ChevronDown aria-hidden className="size-3.5" />
                    ) : (
                      <ChevronRight aria-hidden className="size-3.5" />
                    )}
                  </button>
                ) : null}
                {showOlder && legacy.length > 0 ? (
                  <SurfaceList label={`Older ${g.label} models`}>
                    {legacy.map((m) => modelRow(g, m))}
                  </SurfaceList>
                ) : null}
              </>
            )}
          </div>
        );
      })}

      {chosen && efforts.length > 0 ? (
        <SurfaceSection title="How hard to think" note="Higher takes longer and uses more of your plan.">
          <SurfaceOption
            data-testid="effort-option"
            data-value="default"
            selected={effort === "default"}
            onSelect={() => onPickEffort("default")}
            className="max-md:min-h-11"
            secondary={`${chosen.displayName} decides`}
          >
            <span>Default</span>
            {effort === "default" ? (
              <Check aria-hidden className="ml-auto size-4 shrink-0 text-primary" />
            ) : null}
          </SurfaceOption>
          {efforts.map((e) => (
            <SurfaceOption
              key={e.value}
              data-testid="effort-option"
              data-value={e.value}
              selected={effort === e.value}
              onSelect={() => onPickEffort(e.value)}
              className="max-md:min-h-11"
            >
              <span>{EFFORT_LABELS[e.value] ?? e.value}</span>
              {effort === e.value ? (
                <Check aria-hidden className="ml-auto size-4 shrink-0 text-primary" />
              ) : null}
            </SurfaceOption>
          ))}
        </SurfaceSection>
      ) : null}
    </div>
  );
}

/**
 * The Model chip (UI-SPEC § 1.4): "{model} · {effort}", the agent's name for the default model, the agent's logo in front
 * and its name in the accessible name. A model with efforts keeps the surface open so How hard to think is in view; an
 * effort or any other pick closes it.
 */
export function ModelChip({
  groups,
  runtime,
  model,
  effort,
  onPickModel,
  onPickEffort,
  error,
}: {
  groups: readonly ModelGroup[];
  runtime: RuntimeId;
  model: string;
  effort: string;
  onPickModel: (runtime: RuntimeId, model: ModelControl | null) => void;
  onPickEffort: (effort: string) => void;
  error?: string | null | undefined;
}) {
  const [open, setOpen] = useState(false);
  const chosen = chosenModelOf(groups, runtime, model);
  return (
    <ControlSurface
      title="Model"
      testId="surface-model"
      side="bottom"
      open={open}
      onOpenChange={setOpen}
      className="w-[24rem] max-w-[calc(100vw-1.5rem)]"
      trigger={
        <ControlChip
          data-testid="chip-model"
          aria-haspopup="dialog"
          className={CHIP_CLASS}
          onKeyDown={openOnArrowDown(open, setOpen, "surface-model")}
        >
          <RuntimeLogo runtime={runtime} className="size-4 rounded-[4px]" />
          <span className={CHIP_LABEL_CLASS}>
            <span className="sr-only">Model: </span>
            {modelChipLabel(runtime, chosen ?? defaultModelOf(groups, runtime), chosen ? effort : "default")}
          </span>
          <span className="sr-only">, {RUNTIMES[runtime].label}</span>
          <ChipTail error={error} />
        </ControlChip>
      }
    >
      <ModelSurfaceBody
        groups={groups}
        runtime={runtime}
        model={model}
        effort={effort}
        onPickModel={(r, m) => {
          onPickModel(r, m);
          if (!afterModelPick(m).keepOpen) setOpen(false);
        }}
        onPickEffort={(e) => {
          onPickEffort(e);
          setOpen(false);
        }}
      />
    </ControlSurface>
  );
}
