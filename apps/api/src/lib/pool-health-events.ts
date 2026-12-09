import { type Tx, tenantOf } from "@ocw/db";

/**
 * Seam between the account pool's health writers and the observers of a pool's health (07.18.1 review pool WR-01): the
 * Device Link hub, which pushes `account.sources` to the organization's proxy devices. The server changes an account's
 * health on its own (a dead refresh, a proxy's cooldown or auth failure, the expiry pass, a keep-alive), not only on an
 * admin edit; the account pool never imports the hub, so its writers call `changed(tx)` inside their transaction and the
 * observers hear the organization once that transaction commits (once per transaction; a rolled-back change is never
 * announced). Calls for one organization coalesce: while its observers run, further calls queue one more run.
 * `coolsUntil` also wakes the observers when that cooldown ends (one timer per organization and end second, in this
 * process; the hub's 30-minute refresh covers a restart). Nothing here carries an account id, a label or a token.
 */

export type PoolHealthListener = (organizationId: string) => Promise<void>;

export interface PoolHealthEvents {
  /** Inside the change's transaction: the observers hear its organization after commit (and again at `coolsUntil`). */
  changed(tx: Tx, opts?: { coolsUntil?: Date | null | undefined }): void;
  onChanged(listener: PoolHealthListener): void;
  /** Clears the cooldown timers; later calls do nothing. */
  close(): void;
}

/** A cooldown's end is announced this long after it, so the preview read then no longer sees it cooling. */
const COOLDOWN_SLACK_MS = 250;
/** `setTimeout`'s largest delay (a cooldown lasts at most 7 days, well below it). */
const MAX_TIMER_MS = 2_147_483_647;

export function createPoolHealthEvents(opts: {
  log: { warn(obj: object, msg: string): void };
}): PoolHealthEvents {
  const listeners: PoolHealthListener[] = [];
  /** Transaction contexts that already scheduled their announcement (a savepoint has its own). */
  const scheduled = new WeakSet<object>();
  /** Organizations whose observers run now; `again` = another change arrived meanwhile. */
  const running = new Map<string, { again: boolean }>();
  /** Cooldown-end timers by organization and end second. */
  const timers = new Map<string, NodeJS.Timeout>();
  let closed = false;

  async function emit(organizationId: string): Promise<void> {
    if (closed || listeners.length === 0) return;
    const busy = running.get(organizationId);
    if (busy) {
      busy.again = true;
      return;
    }
    const state = { again: true };
    running.set(organizationId, state);
    try {
      while (state.again && !closed) {
        state.again = false;
        for (const listener of listeners) {
          await listener(organizationId).catch((err: unknown) =>
            opts.log.warn({ error: (err as Error | undefined)?.name }, "pool health listener failed"),
          );
        }
      }
    } finally {
      running.delete(organizationId);
    }
  }

  function wakeAt(organizationId: string, at: number): void {
    if (closed) return;
    const key = `${organizationId}:${Math.ceil(at / 1000)}`;
    if (timers.has(key)) return;
    const delay = Math.min(Math.max(at - Date.now(), 0) + COOLDOWN_SLACK_MS, MAX_TIMER_MS);
    const timer = setTimeout(() => {
      timers.delete(key);
      void emit(organizationId);
    }, delay);
    timer.unref();
    timers.set(key, timer);
  }

  return {
    changed(tx, changeOpts) {
      if (closed) return;
      const ctx = tenantOf(tx);
      const { organizationId } = ctx;
      if (!scheduled.has(ctx)) {
        scheduled.add(ctx);
        ctx.afterCommit(() => {
          void emit(organizationId);
        });
      }
      const until = changeOpts?.coolsUntil;
      if (until) ctx.afterCommit(() => wakeAt(organizationId, until.getTime()));
    },
    onChanged(listener) {
      listeners.push(listener);
    },
    close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
