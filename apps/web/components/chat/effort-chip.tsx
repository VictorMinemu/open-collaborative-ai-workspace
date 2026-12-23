"use client";

import { BotEffort } from "@ocw/contracts";
import { Brain, ChevronDown } from "lucide-react";
import { useState } from "react";
import {
  ControlChip,
  ControlSurface,
  DefaultTag,
  SurfaceOption,
  SurfaceSection,
} from "@/components/work-zone/control-surface";
import { canChooseEffort, defaultChatSetting, effortValue } from "@/lib/chat-model";
import type { SettingControlProps } from "./chat-model-control";

const levels = {
  low: ["Low", "Quicker answers."],
  medium: ["Medium", "A balance of speed and care."],
  high: ["High", "Slower, more careful answers."],
} as const;
export function EffortChip({ view, save, saving, dock }: SettingControlProps) {
  const [open, setOpen] = useState(false);
  if (!canChooseEffort(view)) return null;
  const current = view.setting ?? defaultChatSetting;
  const automatic = current.modelMode === "auto";
  function select(effort: BotEffort | null) {
    save({ ...current, effort });
    setOpen(false);
  }
  return (
    <ControlSurface
      title="How much to think"
      open={open}
      onOpenChange={setOpen}
      testId="chat-effort-surface"
      className="w-[min(17rem,calc(100vw-1.5rem))]"
      trigger={
        <ControlChip
          disabled={saving}
          data-testid="chat-effort-chip"
          aria-label={`How much to think: ${effortValue(view)}`}
          title={`How much to think: ${effortValue(view)}`}
          className="shrink-0 justify-center max-lg:h-11 @max-[19rem]/controls:gap-1 @max-[19rem]/controls:px-1"
        >
          <Brain aria-hidden className="hidden size-4 @max-[12rem]/controls:block" />
          <span className="@max-[12rem]/controls:hidden">
            <span className={dock ? "hidden @min-[26rem]:inline" : "@max-[19rem]/controls:hidden"}>
              Thinking:{" "}
            </span>
            {effortValue(view)}
          </span>
          <ChevronDown aria-hidden className="size-3 @max-[12rem]/controls:hidden" />
        </ControlChip>
      }
    >
      <SurfaceSection title="How much to think" note="Applies when the chosen model can think longer.">
        <SurfaceOption
          data-testid="chat-effort-option"
          data-effort={automatic ? "auto" : "default"}
          selected={!current.effort}
          onSelect={() => select(null)}
          secondary={automatic ? "Automatic picks it with the model." : "The model's own setting."}
        >
          {automatic ? "Auto" : "Default"} <DefaultTag />
        </SurfaceOption>
        {BotEffort.options.map((level) => (
          <SurfaceOption
            key={level}
            data-testid="chat-effort-option"
            data-effort={level}
            selected={current.effort === level}
            secondary={levels[level][1]}
            onSelect={() => select(level)}
          >
            {levels[level][0]}
          </SurfaceOption>
        ))}
      </SurfaceSection>
    </ControlSurface>
  );
}
