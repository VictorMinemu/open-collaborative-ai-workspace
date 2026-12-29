"use client";

import { useEffect, useState } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";

/** UI-SPEC § 2.3: the subtle fog fades out over 600 ms when the interview leaves `running`. */
export const TRAY_FOG_FADE_MS = 600;

/** `on` while the interview runs, `leaving` during the fade out, `off` when the fog is not mounted. */
export type TrayFogPhase = "off" | "on" | "leaving";

export type TrayFogStep = { phase: TrayFogPhase; settleAfter?: number };

/**
 * The tray fog's next phase. `active` is "this chat's interview is running"; `reduced` is prefers-reduced-motion.
 * Running always shows the fog (a fade in progress is cancelled). Stopping starts one 600 ms fade (`settleAfter`),
 * or removes the fog at once under reduced motion. A fade already under way starts no new timer.
 */
export function trayFogStep(phase: TrayFogPhase, active: boolean, reduced: boolean): TrayFogStep {
  if (active) return { phase: "on" };
  if (phase === "off" || reduced) return { phase: "off" };
  if (phase === "on") return { phase: "leaving", settleAfter: TRAY_FOG_FADE_MS };
  return { phase: "leaving" };
}

/**
 * Phase 33 D-01 (UI-SPEC § 3): the tray fog's phase for `active`. The fade itself is CSS (`data-leaving` on
 * `FogBackground`); this hook only keeps the node mounted for those 600 ms, then reports `off` so the caller unmounts
 * it. The first render is already `on` while the interview runs, so the fog mounts with the tray.
 */
export function useTrayFog(active: boolean): TrayFogPhase {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [state, setState] = useState<TrayFogStep>(() => ({ phase: active ? "on" : "off" }));
  const next = trayFogStep(state.phase, active, reduced);
  // Adjusting state while rendering (React's pattern for state derived from props): the step runs whenever `active`,
  // `reduced` or the phase changes, and the stored step keeps its `settleAfter` until the next transition.
  if (next.phase !== state.phase) setState(next);

  useEffect(() => {
    if (state.settleAfter === undefined) return;
    const timer = setTimeout(() => setState({ phase: "off" }), state.settleAfter);
    return () => clearTimeout(timer);
  }, [state]);

  return state.phase;
}
