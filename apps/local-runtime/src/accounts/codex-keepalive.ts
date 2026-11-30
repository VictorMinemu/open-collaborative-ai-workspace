// 07.13.1.1.1 (D-07): idle Codex pool slots on this device stay signed in.
//
// A ChatGPT sign-in Codex keeps in a slot lasts only while its refresh token is used now and then. A slot no session
// runs on would quietly expire, so the daemon asks the slot's own Codex for a proactive refresh: a short-lived app-server
// under the slot's `CODEX_HOME` answering `account/read { refreshToken: true }` (`refreshCodexAccount`; no model call,
// no quota). The answer (ok / needs sign-in / unknown) is kept as the slot's health and reported in `accounts.sync`.
//
// Bounded (ADR-0044 § 7 "never polled" is about usage; this is token keep-alive, explicit and rare):
// - due only when signed in (its credentials file exists) and, for a slot whose Codex answered `needs_sign_in`, at most
//   once a day (review MD-04: Codex has no fence, so a retry is harmless and a misclassification never strands it),
//   and never refreshed or idle for `POOL_KEEPALIVE.idleRefreshMs` (3 days);
// - a timer: the first run 2-10 minutes after start, then every 6 h ± 45 min (`POOL_KEEPALIVE`);
// - one slot at a time; the caller's `refresh` skips a slot whose Codex app-server runs for a session (that live process
//   refreshes it itself) and takes the same per-slot lock as session app-servers, so two exchanges of one single-use
//   refresh token never race (`accounts/slot-lock.ts`);
// - `stop()` lets a refresh in flight finish (killing it mid-exchange could lose the rotated token), then nothing starts.
//
// Logs carry slot ids and counts only; no path, e-mail or Codex error text.

import { POOL_KEEPALIVE } from "@ocw/contracts";
import { type Logger, silentLogger } from "../logger.js";
import type { SlotRefresh } from "./codex-login.js";
import type { CodexSlotAuth } from "./codex-slots.js";

/** What `refresh` answers: Codex's answer, or `busy` (a session's app-server runs the slot, a sign-in, an update). */
export type KeepAliveRefresh = SlotRefresh | "busy";

/** A slot as `CodexSlotStore.report()` gives it (the fields the due rule reads). */
export interface KeepAliveSlot {
  slotId: string;
  signedIn: boolean;
  auth?: CodexSlotAuth | undefined;
  lastRefreshAt?: string | null | undefined;
}

export interface CodexSlotKeepAliveOptions {
  slots: {
    report(): Promise<KeepAliveSlot[]>;
    setHealth(
      slotId: string,
      health: { auth: CodexSlotAuth; at: Date; planType?: string | null },
    ): Promise<void>;
  };
  /** Refreshes one slot (never throws by contract; a throw is logged and the run goes on). */
  refresh: (slotId: string) => Promise<KeepAliveRefresh>;
  /** Called once after a run in which a slot's health changed (the daemon sends `accounts.sync`). */
  onChange: () => void | Promise<void>;
  log?: Logger;
  now?: () => number;
  /** [0, 1); tests pin it. */
  random?: () => number;
  timers?: {
    /** The first run lands uniformly in [min, max] ms after `start()`. */
    initialDelayMs?: readonly [number, number];
    intervalMs?: number;
    jitterMs?: number;
  };
}

const INITIAL_DELAY_MS: readonly [number, number] = [120_000, 600_000];

/** Review MD-04: a slot whose own Codex answered `needs_sign_in` is asked again at most this often. */
export const NEEDS_SIGN_IN_RETRY_MS = 86_400_000;

/**
 * The due rule (D-07): signed in, and never refreshed or idle for 3 days. A slot whose Codex answered `needs_sign_in`
 * is asked again once `NEEDS_SIGN_IN_RETRY_MS` has passed since that answer (`needsSignInCheckedAt`; unknown = not
 * due): Codex has no refresh fence, so a retry is harmless, and a misclassified answer never strands the slot.
 */
export function slotRefreshDue(slot: KeepAliveSlot, now: number, needsSignInCheckedAt?: number): boolean {
  if (!slot.signedIn) return false;
  if (slot.auth === "needs_sign_in") {
    return needsSignInCheckedAt !== undefined && now - needsSignInCheckedAt >= NEEDS_SIGN_IN_RETRY_MS;
  }
  if (!slot.lastRefreshAt) return true;
  const last = Date.parse(slot.lastRefreshAt);
  if (Number.isNaN(last)) return true;
  return now - last >= POOL_KEEPALIVE.idleRefreshMs;
}

export interface KeepAliveRun {
  refreshed: number;
  busy: number;
  changed: boolean;
}

export class CodexSlotKeepAlive {
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly initialDelayMs: readonly [number, number];
  private readonly intervalMs: number;
  private readonly jitterMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<KeepAliveRun> | null = null;
  private stopped = false;
  /** Review MD-04: when each slot last answered `needs_sign_in` (a slot already so at start counts from then). */
  private readonly needsSignInAt = new Map<string, number>();
  private readonly startedAt: number;

  constructor(private readonly opts: CodexSlotKeepAliveOptions) {
    this.log = opts.log ?? silentLogger;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.initialDelayMs = opts.timers?.initialDelayMs ?? INITIAL_DELAY_MS;
    this.intervalMs = opts.timers?.intervalMs ?? POOL_KEEPALIVE.intervalMs;
    this.jitterMs = opts.timers?.jitterMs ?? POOL_KEEPALIVE.jitterMs;
    this.startedAt = this.now();
  }

  /** Schedules the first run (2-10 minutes from now by default); every run schedules the next. */
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const [min, max] = this.initialDelayMs;
    this.schedule(min + this.random() * (max - min));
  }

  /** Cancels the timer; a refresh in flight finishes (resolves once it has), and no other slot starts. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  /** One pass over the due slots, one at a time; a second call while one runs joins it. */
  runOnce(): Promise<KeepAliveRun> {
    this.running ??= this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.runOnce().finally(() =>
          this.schedule(this.intervalMs + (this.random() * 2 - 1) * this.jitterMs),
        );
      },
      Math.max(0, delayMs),
    );
    this.timer.unref?.();
  }

  private async pass(): Promise<KeepAliveRun> {
    const run: KeepAliveRun = { refreshed: 0, busy: 0, changed: false };
    let slots: KeepAliveSlot[];
    try {
      slots = await this.opts.slots.report();
    } catch {
      this.log.warn("Codex account slots unreadable; keep-alive skipped");
      return run;
    }
    for (const slot of slots) {
      if (this.stopped) break;
      const checkedAt = this.needsSignInAt.get(slot.slotId) ?? this.startedAt;
      if (!slotRefreshDue(slot, this.now(), checkedAt)) continue;
      let result: KeepAliveRefresh;
      try {
        result = await this.opts.refresh(slot.slotId);
      } catch {
        this.log.warn("Codex account slot keep-alive failed", { slotId: slot.slotId });
        continue;
      }
      if (result === "busy") {
        run.busy++;
        continue;
      }
      try {
        await this.opts.slots.setHealth(slot.slotId, {
          auth: result.auth,
          at: new Date(this.now()),
          planType: result.planType,
        });
      } catch {
        this.log.warn("Codex account slot health not saved", { slotId: slot.slotId });
        continue;
      }
      if (result.auth === "needs_sign_in") this.needsSignInAt.set(slot.slotId, this.now());
      else this.needsSignInAt.delete(slot.slotId);
      run.refreshed++;
      // A confirmed refresh moves `lastRefreshAt`, so the server hears it even when the state stays `ok`.
      if (result.auth === "ok" || result.auth !== (slot.auth ?? "unknown")) run.changed = true;
      this.log.info("Codex account slot refreshed", { slotId: slot.slotId, auth: result.auth });
    }
    if (run.refreshed + run.busy > 0) {
      this.log.info("Codex account slot keep-alive done", { refreshed: run.refreshed, busy: run.busy });
    }
    if (run.changed) {
      try {
        await this.opts.onChange();
      } catch {
        this.log.warn("Codex account slot health not reported");
      }
    }
    return run;
  }
}
