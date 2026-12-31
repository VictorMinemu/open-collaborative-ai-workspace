// Why the local runtime is not ready, for the onboarding window. Pure. Fixed sentences and an exit code only: never an
// error's own text, an installation identifier or a path.

import type { DesktopStatus } from "./ipc";

/** A first start may take a while on a slow disk; after this it is worth saying so. */
export const START_PATIENCE_MS = 20_000;
/** A refused start has its reason at once; this only keeps a start that succeeds at the second try quiet. */
export const REFUSAL_PATIENCE_MS = 5_000;
/** The tool check runs each CLI once; this is well past its own limits. */
export const TOOLS_PATIENCE_MS = 60_000;

export interface RuntimeProblemInputs {
  daemon: DesktopStatus["daemon"];
  /** Starts that failed in a row. */
  failures: number;
  /** How the last start ended: the exit code, or `blocked` when the system did not run it at all. */
  lastExit: number | "blocked" | null;
  /** The fixed code of a start that was refused before any process existed (ADR-0199). */
  refusal?: string | null;
  /** How long starts have been refused. Each new attempt changes the state for a moment, not this. */
  refusedMs?: number;
  /** How long the runtime has been in this state. */
  waitedMs: number;
  /** The runtime has listed the coding tools of this computer. */
  toolsKnown: boolean;
}

export function runtimeProblem(p: RuntimeProblemInputs): string | null {
  if (
    p.refusal &&
    (p.daemon === "unavailable" || p.daemon === "starting") &&
    (p.refusedMs ?? 0) >= REFUSAL_PATIENCE_MS
  )
    return `The runtime could not start (${p.refusal}). Tandem keeps trying by itself. You can also retry now.`;
  switch (p.daemon) {
    case "external":
      return "Another Tandem runtime is already running on this computer. Stop it, then retry.";
    case "restarting":
    case "starting":
      if (p.failures >= 2)
        return p.lastExit === "blocked"
          ? "The runtime could not be started. Check that security software is not blocking Tandem, then retry."
          : `The runtime closes right after it starts${typeof p.lastExit === "number" ? ` (code ${p.lastExit})` : ""}. Retry, or install the latest Tandem.`;
      return p.waitedMs >= START_PATIENCE_MS ? "The runtime is taking too long to start." : null;
    case "unavailable":
      return p.waitedMs >= START_PATIENCE_MS ? "The runtime does not answer." : null;
    case "running":
      return !p.toolsKnown && p.waitedMs >= TOOLS_PATIENCE_MS
        ? "Tandem could not check the coding tools on this computer."
        : null;
    default:
      return null;
  }
}
