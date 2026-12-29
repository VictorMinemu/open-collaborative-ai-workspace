"use client";

import { Progress } from "@base-ui/react/progress";
import type { RefObject } from "react";
import { monotonic } from "./stage-model";

/**
 * Phase 35 (D-04 option b, UI-SPEC § 1.3, S2): the stage's unlabelled progress line, a 4 px line on the top bar's
 * bottom edge. The value is `stageView().progress` (structured card facts and answer counts only, never message text:
 * T-35-07-02), clamped by `monotonic` over the highest value this visit has shown (`highest`, held by the stage so a
 * remount never moves it back). No text sits in or beside it: the name and the valuetext are for assistive tech only,
 * and the bar is not a live region. The fill moves by `transform: scaleX` only (500 ms, none under reduced motion).
 */
export function StageProgress({
  value,
  done,
  highest,
  label,
  valueText,
}: {
  value: number;
  done: boolean;
  /** The highest value shown in this visit (the stage's ref). */
  highest: RefObject<number>;
  label: string;
  valueText: string;
}) {
  const p = done ? 1 : monotonic(highest.current, value);
  highest.current = p;
  return (
    <Progress.Root
      value={Math.round(p * 100)}
      aria-label={label}
      aria-valuetext={valueText}
      data-testid="stage-progress"
      className="pointer-events-none absolute inset-x-0 bottom-0 h-1"
    >
      <Progress.Track className="h-full w-full overflow-hidden bg-foreground/10">
        <Progress.Indicator
          className="block h-full origin-left bg-(--primary-text) will-change-transform motion-safe:transition-transform motion-safe:duration-500 motion-safe:ease-out"
          style={{ width: "100%", transform: `scaleX(${p})` }}
        />
      </Progress.Track>
    </Progress.Root>
  );
}
