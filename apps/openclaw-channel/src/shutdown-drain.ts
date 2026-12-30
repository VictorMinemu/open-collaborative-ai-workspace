/**
 * ADR-0192: a cell that is asked to stop ends clean, within a known time.
 *
 * On SIGTERM OpenClaw refuses new work and waits up to 315 s for the turns it runs, while the container is killed much
 * earlier. A killed gateway keeps its 5 minute owner lease, and the next container cannot start until it expires. So from
 * the signal on this cell starts no turn (what arrives stays unacknowledged, for its successor), gives the running ones
 * `OCW_CELL_DRAIN_SECONDS`, and then ends them the way a stopping account does: their events are left for the successor
 * too. OpenClaw then has nothing to wait for, closes and releases its lease.
 */

/** compose's `stop_grace_period` of the openclaw service must stay above this by what OpenClaw needs to close. */
export const CELL_DRAIN_SECONDS = 120;

export function cellDrainMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OCW_CELL_DRAIN_SECONDS?.trim() || CELL_DRAIN_SECONDS);
  return (Number.isFinite(raw) && raw >= 0 && raw <= 300 ? raw : CELL_DRAIN_SECONDS) * 1000;
}

export function onCellShutdown(opts: {
  /** From the signal on: hold every turn that has not started. */
  hold: () => void;
  /** The time is up: end the turns still running. */
  cut: () => void;
  running: () => number;
  drainMs?: number;
  log?: { info?(m: string): void; warn?(m: string): void };
  process?: Pick<NodeJS.Process, "on" | "off">;
}): () => void {
  const target = opts.process ?? process;
  const drainMs = opts.drainMs ?? cellDrainMs();
  let timer: NodeJS.Timeout | undefined;
  const onSignal = () => {
    if (timer) return;
    opts.hold();
    opts.log?.info?.(`stopping: ${opts.running()} turn(s) running, at most ${drainMs / 1000} s to finish`);
    timer = setTimeout(() => {
      const left = opts.running();
      if (left > 0) opts.log?.warn?.(`stopping: ${left} turn(s) cut short, left for the next cell`);
      opts.cut();
    }, drainMs);
    timer.unref?.();
  };
  // OpenClaw has its own listeners for both, so these never change what the signal does.
  target.on("SIGTERM", onSignal);
  target.on("SIGINT", onSignal);
  return () => {
    clearTimeout(timer);
    target.off("SIGTERM", onSignal);
    target.off("SIGINT", onSignal);
  };
}
