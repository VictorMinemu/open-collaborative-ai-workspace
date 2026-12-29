import type { WorkPrompt, WorkSessionDetail } from "@ocw/contracts";

/**
 * 07.13.1.1.6 review WR-08: what a prompt's state says, pure and dependency-free. The timeline model and the steer
 * helpers both import it, so neither imports the other and the model never loads the API client.
 */

/** Handed to the device as a steer and not confirmed yet: the queue shows "Steering…" (07.13.1.1.4). */
export const isSteering = (p: Pick<WorkPrompt, "status" | "steeredInto">): boolean =>
  p.status === "dispatched" && !!p.steeredInto;

/** Exactly the server's waiting subset and priority bands. Replay and older snapshots
 * may still need the position, creation time and ID tie-breakers. */
export function queueBand(p: WorkPrompt) {
  return p.runNext ? 0 : p.continues ? 1 : p.priority === "high" ? 2 : p.priority === "low" ? 4 : 3;
}

/** The server appends a Normal prompt after pins, High and Normal rows. */
export function normalQueuePosition(waiting: readonly WorkPrompt[], confirmed: boolean) {
  return confirmed ? 1 + waiting.filter((row) => queueBand(row) <= 3).length : undefined;
}

export function queuedPrompts(prompts: readonly WorkPrompt[]): WorkPrompt[] {
  return prompts
    .filter((p) => p.status === "queued" && !p.steeredInto)
    .sort(
      (a, b) =>
        queueBand(a) - queueBand(b) ||
        a.position - b.position ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id),
    );
}

export interface QueueTarget {
  id: string;
  expectedQueueRevision: number;
  expectedVersion: number;
}

export function queueTarget(p: WorkPrompt, revision: number | undefined): QueueTarget | undefined {
  return revision && p.version && p.status === "queued" && !p.steeredInto
    ? { id: p.id, expectedVersion: p.version, expectedQueueRevision: revision }
    : undefined;
}

/** Versionless and replay-only rows stay readable while awaiting a current decision. */
export function queueRow(
  prompt: WorkPrompt,
  revision: number | undefined,
  actions: WorkSessionDetail["promptActions"],
) {
  const target = queueTarget(prompt, revision);
  const rights = actions?.[prompt.id];
  return target && rights ? { target, rights } : undefined;
}

export function queueOperation(target: QueueTarget) {
  return { ...target, operationId: crypto.randomUUID() };
}

/** D-01: a queued prompt's place, numbered from 1 as in the Queue panel: "#1 in queue". */
export const queuePositionLabel = (position: number): string => `#${position} in queue`;
