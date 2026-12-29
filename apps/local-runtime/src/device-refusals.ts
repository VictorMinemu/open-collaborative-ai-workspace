/** Refused proofs before the device says so, and the least time they must span: a short server fault is not a removal. */
export const REFUSALS_REQUIRED = 3;
export const REFUSALS_SPAN_MS = 30_000;

/**
 * Whether the workspace keeps refusing this device's own proof. The server answers one uniform 401 and never says why,
 * so this is a hint for the person, never proof of a revocation: it deletes nothing, stops nothing and clears with the
 * next accepted proof. Only a 401 to the proof itself counts, which follows an accepted challenge from the same server.
 * Anything else (offline, a proxy error, a rate limit) starts the count again.
 */
export class DeviceRefusals {
  private count = 0;
  private since = 0;
  private last = 0;

  note(error: unknown, now: number): void {
    const { status, step } = (error ?? {}) as { status?: unknown; step?: unknown };
    if (status !== 401 || step !== "token") {
      this.clear();
      return;
    }
    if (this.count === 0) this.since = now;
    this.count++;
    this.last = now;
  }

  clear(): void {
    this.count = 0;
  }

  get refused(): boolean {
    return this.count >= REFUSALS_REQUIRED && this.last - this.since >= REFUSALS_SPAN_MS;
  }
}
