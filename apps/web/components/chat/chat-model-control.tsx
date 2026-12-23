"use client";

import {
  AUTO_PREFERENCE_LABEL,
  AutoPreference,
  type BotChatSettings,
  type BotChatSettingsView,
  type CostFactor,
} from "@ocw/contracts";
import { ChevronDown, Info, TriangleAlert } from "lucide-react";
import { useState } from "react";
import {
  ControlChip,
  ControlSurface,
  DefaultTag,
  SurfaceOption,
  SurfaceSection,
} from "@/components/work-zone/control-surface";
import { choiceFor, defaultChatSetting, factorText, factorWords, modelChipLabel } from "@/lib/chat-model";

export interface SettingControlProps {
  view: BotChatSettingsView;
  agentName: string;
  save: (next: BotChatSettings) => void;
  saving?: boolean;
  dock?: boolean;
}
function Factor({ value, compact = false }: { value: CostFactor | null; compact?: boolean }) {
  return (
    <span
      data-testid="chat-model-factor"
      data-basis={value?.basis ?? "unknown"}
      className={`shrink-0 text-[11.5px] text-muted-foreground tabular-nums ${compact ? "hidden @min-[26rem]:inline" : ""}`}
    >
      <span aria-hidden="true">{factorText(value)}</span>
      <span className="sr-only">{factorWords(value)}</span>
    </span>
  );
}
export function ModelOptions({ view, agentName, save }: SettingControlProps) {
  const current = view.setting ?? defaultChatSetting;
  const removed =
    current.modelMode === "fixed" && current.modelRef && !view.catalog.some((m) => m.ref === current.modelRef)
      ? current.modelRef
      : null;
  const description = {
    cost: "The lowest-cost model that fits.",
    balanced: `${view.defaultLabel} most of the time, a stronger model for hard messages.`,
    smartest: `The most capable model ${agentName} may use.`,
  };
  const reason = `No longer allowed. ${agentName} uses ${view.defaultLabel} instead.`;
  return (
    <>
      <SurfaceSection title="Automatic">
        {AutoPreference.options.map((pref) => (
          <SurfaceOption
            key={pref}
            data-testid="chat-model-option"
            data-model="auto"
            data-pref={pref}
            className="max-lg:min-h-11"
            selected={current.modelMode === "auto" && current.autoPreference === pref}
            secondary={description[pref]}
            onSelect={() => save(choiceFor(view, "auto", pref))}
          >
            {AUTO_PREFERENCE_LABEL[pref]}
            {pref === "balanced" ? <DefaultTag /> : null}
            <Factor value={view.auto[pref]} />
          </SurfaceOption>
        ))}
      </SurfaceSection>
      <SurfaceSection title="Always use">
        {view.catalog.map((model) => (
          <SurfaceOption
            key={model.ref}
            data-testid="chat-model-option"
            data-model={model.ref}
            className="max-lg:min-h-11"
            selected={current.modelMode === "fixed" && current.modelRef === model.ref}
            disabled={!model.allowed}
            reason={model.allowed ? null : reason}
            secondary={model.providerLabel}
            onSelect={() => save(choiceFor(view, "fixed", model.ref))}
          >
            <span className="min-w-0 truncate">{model.label}</span>
            {model.isDefault ? <DefaultTag /> : <Factor value={model.costFactor} />}
          </SurfaceOption>
        ))}
        {removed ? (
          <SurfaceOption
            data-testid="chat-model-option"
            data-model={removed}
            selected
            disabled
            reason={reason}
            onSelect={() => {}}
          >
            <span className="min-w-0 truncate">{removed}</span>
          </SurfaceOption>
        ) : null}
      </SurfaceSection>
      <p className="flex gap-1.5 px-2.5 pt-2 pb-1 text-[11.5px] text-muted-foreground leading-snug">
        <Info aria-hidden className="size-3.5 shrink-0" />
        <span>
          ×N compares the cost of one answer with {view.defaultLabel}, from your organization's last 30 days.
          ≈ is an estimate from list prices.
        </span>
      </p>
    </>
  );
}

export function ChatModelControl({ pending, ...props }: SettingControlProps & { pending?: boolean }) {
  const { view, save, saving, dock = false } = props;
  const current = view.setting ?? defaultChatSetting;
  const [open, setOpen] = useState(false);
  const label = modelChipLabel(view);
  const warning = view.current.notAllowed;
  const priced = !warning && (current.modelMode === "auto" || current.modelRef !== view.defaultRef);
  return (
    <>
      <ControlSurface
        open={open}
        onOpenChange={(next) => {
          if (!next || !saving) setOpen(next);
        }}
        testId="chat-model-surface"
        title="Model"
        className="w-[min(22rem,calc(100vw-1.5rem))]"
        trigger={
          <ControlChip
            data-testid="chat-model-chip"
            data-mode={current.modelMode}
            data-pref={current.autoPreference}
            aria-label={`Model: ${label}${warning ? ", previous choice no longer allowed" : priced ? `, ${factorWords(view.current.factor)}` : ""}`}
            {...(warning ? { tone: "warning" as const } : {})}
            className="max-w-full max-lg:h-11 @max-[19rem]/controls:gap-1 @max-[19rem]/controls:px-1"
            title={priced ? `${label} · ${factorWords(view.current.factor)}` : label}
            // A disabled trigger cannot receive the surface's return focus while saving.
            aria-disabled={saving || undefined}
            aria-busy={saving || undefined}
          >
            {warning ? <TriangleAlert className="size-3.5 shrink-0" aria-hidden /> : null}
            <span className="min-w-0 truncate">
              {current.modelMode === "auto" ? (
                <>
                  <span className="@max-[19rem]/controls:hidden">Automatic · </span>
                  {AUTO_PREFERENCE_LABEL[current.autoPreference]}
                </>
              ) : (
                label
              )}
            </span>
            {priced && view.current.factor ? <Factor value={view.current.factor} compact={dock} /> : null}
            <ChevronDown className="size-3 shrink-0" aria-hidden />
          </ControlChip>
        }
      >
        <ModelOptions
          {...props}
          save={(next) => {
            save(next);
            setOpen(false);
          }}
        />
      </ControlSurface>
      {pending ? (
        <span
          role="status"
          data-testid="chat-settings-pending"
          className="rounded-full bg-muted px-2 py-1 text-[11px] text-muted-foreground"
        >
          Applies to the next answer
        </span>
      ) : null}
    </>
  );
}
