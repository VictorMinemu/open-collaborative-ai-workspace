"use client";

import { create } from "zustand";
import type { TourStep, TourStepId } from "./tour-steps";

/**
 * Phase 35 (D-08, D-11; UI-SPEC § 4.1, § 4.3, § 4.4): the guided tour's state machine and the small store any surface
 * starts it from (the chat after the stage, the "finish in the chat" toast, the user menu). The store lives in memory
 * only: whether the tour was done or skipped is the server's (`PUT /me/tour`), never browser storage.
 */
export type TourOrigin = "auto" | "menu" | "toast";

/** Not `TourState`: that is the contracts enum for the stored `done | skipped` row. */
export interface TourRun {
  status: "idle" | "starting" | "running" | "done" | "skipped";
  origin: TourOrigin | null;
  steps: readonly TourStep[];
  index: number;
}

export type TourAction =
  | { type: "start"; origin: TourOrigin }
  | { type: "begin"; steps: readonly TourStep[] }
  | { type: "next" }
  | { type: "back" }
  | { type: "skip" }
  | { type: "drop"; id: TourStepId };

export const IDLE_TOUR: TourRun = { status: "idle", origin: null, steps: [], index: 0 };

/**
 * `start` → starting (the layer resolves the steps), `begin` → running at step 1, `next` / `back` move (never before
 * step 1; Next on the last step is done), `skip` ends as skipped, `drop` removes a step whose anchor is missing so the
 * count stays true. Once done or skipped, only a new `start` changes anything.
 */
export function tourReducer(run: TourRun, action: TourAction): TourRun {
  if (action.type === "start") return { status: "starting", origin: action.origin, steps: [], index: 0 };
  if (action.type === "begin") {
    if (run.status !== "starting") return run;
    return action.steps.length === 0
      ? { ...run, status: "done", steps: [] }
      : { ...run, status: "running", steps: action.steps, index: 0 };
  }
  if (run.status !== "running") return run;
  switch (action.type) {
    case "next":
      return run.index >= run.steps.length - 1
        ? { ...run, status: "done" }
        : { ...run, index: run.index + 1 };
    case "back":
      return run.index === 0 ? run : { ...run, index: run.index - 1 };
    case "skip":
      return { ...run, status: "skipped" };
    case "drop": {
      const at = run.steps.findIndex((s) => s.id === action.id);
      if (at < 0) return run;
      const steps = run.steps.filter((_, i) => i !== at);
      // An earlier step leaves the current one one place up; the current step hands its place to the next one.
      const index = at < run.index ? run.index - 1 : run.index;
      return index >= steps.length
        ? { ...run, status: "done", steps, index: Math.max(0, steps.length - 1) }
        : { ...run, steps, index };
    }
  }
}

/** UI-SPEC § 4.4: → Next, ← Back, Esc Skip; Enter, Space and Tab stay with the focused button and the focus trap. */
export function keyAction(key: string): TourAction | null {
  if (key === "ArrowRight") return { type: "next" };
  if (key === "ArrowLeft") return { type: "back" };
  if (key === "Escape") return { type: "skip" };
  return null;
}

export const useTour = create<{ run: TourRun }>(() => ({ run: IDLE_TOUR }));

/** Starts the tour from `origin`; ignored while one is starting or running (a second launcher never restarts it). */
export function startTour(origin: TourOrigin) {
  const { status } = useTour.getState().run;
  if (status === "starting" || status === "running") return;
  dispatchTour({ type: "start", origin });
}

export function dispatchTour(action: TourAction) {
  useTour.setState(({ run }) => ({ run: tourReducer(run, action) }));
}

/** Back to idle once the layer has saved the outcome and returned focus. */
export function endTour() {
  useTour.setState({ run: IDLE_TOUR });
}
