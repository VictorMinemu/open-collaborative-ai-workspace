import type { WorkPrompt } from "@ocw/contracts";

/**
 * 07.13.1.1.6 review WR-08: what a prompt's state says, pure and dependency-free. The timeline model and the steer
 * helpers both import it, so neither imports the other and the model never loads the API client.
 */

/** Handed to the device as a steer and not confirmed yet: the queue shows "Steering…" (07.13.1.1.4). */
export const isSteering = (p: Pick<WorkPrompt, "status" | "steeredInto">): boolean =>
  p.status === "dispatched" && !!p.steeredInto;

/**
 * D-01: the prompts waiting in the queue, shown at the end of the chat in the order (and numbering) of the Queue panel:
 * by position, then creation. A steer on its way is never one: it waits at the end of its turn instead.
 */
export function queuedPrompts(prompts: readonly WorkPrompt[]): WorkPrompt[] {
  return prompts
    .filter((p) => p.status === "queued")
    .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
}

/** D-01: a queued prompt's place, numbered from 1 as in the Queue panel: "#1 in queue". */
export const queuePositionLabel = (position: number): string => `#${position} in queue`;
