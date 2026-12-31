// Desktop lifecycle only. Local execution belongs to the independently
// leased daemon and survives the Electron process that launched it.
import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { DaemonStatusPayload } from "../shared/ipc";
import type { DesktopOwnership, StartRefusal, VerifiedDaemon } from "./pidfile";

export interface ChildLike {
  readonly pid?: number | undefined;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: "error", listener: (err: Error) => void): this;
  unref(): void;
}
export interface SupervisorDeps {
  ownership: Pick<DesktopOwnership, "probe" | "claim" | "retire"> & {
    readonly refusal?: StartRefusal | null;
  };
  spawn: (instanceId: string) => ChildLike;
  requestStop: (owner: VerifiedDaemon, holdId?: string) => Promise<void>;
  /** `appUpdateHold` without drain on a survivor another app version launched: its hold id only when every
   * gate closed with nothing running, else null. Absent: such a survivor stays unavailable. */
  holdIdle?: (owner: VerifiedDaemon) => Promise<string | null>;
  /** `appUpdateRelease` for a hold `holdIdle` returned; never throws. */
  releaseHold?: (owner: VerifiedDaemon, holdId: string) => Promise<void>;
  /** ADR-0162: an unpaired computer's own updates level, null once paired. Counts only for a required update, and
   * only while the runtime reports no level. */
  unpairedLevel?: () => string | null;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface BackoffOptions {
  initialMs: number;
  maxMs: number;
  factor: number;
  stableMs: number;
  gracefulStopMs: number;
}
export const DEFAULT_BACKOFF: BackoffOptions = {
  initialMs: 1000,
  maxMs: 30_000,
  factor: 2,
  stableMs: 30_000,
  gracefulStopMs: 8000,
};
export type SupervisorState =
  | "stopped"
  | "starting"
  | "running"
  | "restarting"
  | "locked"
  | "external"
  | "unavailable";

/** A runtime this shell did not launch may take this long to answer after its process appears. */
export const FOREIGN_START_MS = 30_000;

export function backoffDelay(attempt: number, o: Pick<BackoffOptions, "initialMs" | "maxMs" | "factor">) {
  return Math.min(o.maxMs, Math.round(o.initialMs * o.factor ** Math.max(0, attempt)));
}

export class DaemonSupervisor extends EventEmitter {
  private child: { pid: number | undefined; instanceId: string; release: () => void } | undefined;
  private bound: VerifiedDaemon | undefined;
  private wanted = false;
  private attempt = 0;
  private startedAt = 0;
  private revision = 0;
  private restartTimer: unknown = null;
  /** ADR-0199: starts refused in a row before any process existed, why, and when the next one is due. */
  private refusals = 0;
  private refusedWhy: StartRefusal | null = null;
  private refusedUntil = 0;
  private refusedAt = 0;
  /** Since when a process this shell did not launch has been about to answer. */
  private foreignSince: number | null = null;
  private stopping: Promise<boolean> | undefined;
  private checking: Promise<void> | undefined;
  private _state: SupervisorState = "stopped";
  private latest: DaemonStatusPayload | null = null;
  restarts = 0;
  readonly opts: BackoffOptions;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  constructor(
    private readonly deps: SupervisorDeps,
    opts: Partial<BackoffOptions> = {},
  ) {
    super();
    this.opts = { ...DEFAULT_BACKOFF, ...opts };
    this.now = deps.now ?? (() => performance.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  }

  get state() {
    return this._state;
  }
  get pid() {
    return this.bound?.pid ?? this.child?.pid;
  }
  get instanceId() {
    return this._state === "running" ? this.bound?.instanceId : undefined;
  }
  get report() {
    return this.latest;
  }
  /** Starts that failed in a row, for the reason shown to the person. */
  get failures() {
    return this.attempt;
  }
  /** Why the last start was refused, while it stays refused. The next one comes by itself. */
  get refusal() {
    return this.refusedWhy;
  }
  /** How long starts have been refused, whatever each attempt looks like in between. */
  get refusedMs() {
    return this.refusedWhy ? this.now() - this.refusedAt : 0;
  }
  /** Every start so far failed and the next one is only scheduled: this shell runs no process now. */
  get waitingToRestart() {
    return this.restartTimer !== null && !this.child && !this.bound;
  }
  /** Supervision without a process of this shell: it is waiting, or nothing answered. Only a proof tells which. */
  private get withoutProcess() {
    return !this.child && !this.bound && this._state !== "running" && this._state !== "stopped";
  }
  get nextDelayMs() {
    return backoffDelay(this.attempt, this.opts);
  }

  private setState(state: SupervisorState, report: DaemonStatusPayload | null = null) {
    this.latest = report;
    if (this._state === state) return;
    this._state = state;
    this.emit("state", state);
  }

  async start() {
    if (this.stopping) return;
    this.wanted = true;
    this.refusedUntil = 0;
    if (this._state === "stopped") this.setState("starting");
    await this.poll();
  }

  /** The person asked: skip the wait between failed starts and count from zero. A live process is only asked again. */
  async retry() {
    if (this.stopping) return;
    if (this.restartTimer !== null) this.clearTimer(this.restartTimer);
    this.restartTimer = null;
    this.attempt = 0;
    this.refusals = 0;
    await this.start();
  }

  /** Called by the shell's existing bounded status timer, including after
   * wake. A late reply can never reverse Stop, detach or a child exit. */
  poll(): Promise<void> {
    if (!this.wanted || this.restartTimer !== null || this.now() < this.refusedUntil)
      return Promise.resolve();
    if (!this.checking) {
      const revision = this.revision;
      this.checking = this.check(revision)
        .catch(() => {
          if (revision === this.revision) this.setState("unavailable");
        })
        .finally(() => {
          this.checking = undefined;
          if (revision === this.revision) this.paceRefusals();
        });
    }
    return this.checking;
  }

  /** ADR-0199: a start that is refused is asked again by itself, with growing pauses. Only while this shell has no
   * process: one it started or adopted is asked at every poll, as before. */
  private paceRefusals() {
    const why = this.refusedNow();
    if (!why) {
      this.refusals = 0;
      this.refusedUntil = 0;
    } else {
      this.refusedUntil = this.now() + backoffDelay(this.refusals, this.opts);
      this.refusals++;
    }
    if (why === this.refusedWhy) return;
    if (!this.refusedWhy) this.refusedAt = this.now();
    this.refusedWhy = why;
    this.emit("refused", why);
  }

  private refusedNow(): StartRefusal | null {
    const foreign = this._state === "starting" && this.withoutProcess;
    if (!foreign) this.foreignSince = null;
    if (!this.withoutProcess) return null;
    if (this._state === "unavailable") return this.deps.ownership.refusal ?? null;
    if (!foreign) return null;
    // The recorded process is alive and nothing listens. It may be another shell's runtime about to answer, or a
    // program that has its number: after a while it is a refusal like any other. Its veto stays.
    this.foreignSince ??= this.now();
    return this.now() - this.foreignSince >= FOREIGN_START_MS ? "process_not_answering" : null;
  }

  private async check(revision: number) {
    const allowed = () => this.wanted && revision === this.revision && this.restartTimer === null;
    const result = await this.deps.ownership.probe(this.bound);
    if (!allowed()) return;
    if (result.state === "running") {
      const { owner, report } = result;
      const current = this.bound ?? this.child;
      if (current && (current.pid !== owner.pid || current.instanceId !== owner.instanceId))
        return this.setState("unavailable");
      if (!current) this.startedAt = this.now();
      this.bound = owner;
      return this.setState("running", report);
    }
    if (result.state === "other_version") {
      if (this.child || this.bound) return this.setState("unavailable");
      if (!(await this.replace(result.owner, allowed)) || !allowed()) return;
    } else if (result.state !== "absent") return this.setState(result.state);
    // A directly supervised process remains authoritative until its exit
    // event. A dropped endpoint, even during startup, never proves death.
    else if (this.child) return this.setState(this.bound ? "unavailable" : "starting");
    else if (this.bound) {
      this.bound = undefined;
      return this.scheduleRestart();
    }
    this.setState("starting");
    try {
      const won = await this.deps.ownership.claim((instanceId) => this.launch(instanceId), allowed);
      if (!won && allowed()) this.setState("unavailable");
    } catch {
      this.emit("spawn-error");
      if (allowed()) {
        if (this.child) this.setState("unavailable");
        else this.scheduleRestart();
      }
    }
  }

  /** A survivor another version of this app launched (the app updated while it was detached) is retired the
   * way an update restart retires the app's own: an idle hold that never cuts a turn, a fresh proof of the same
   * held instance, the authenticated shutdown bound to that hold, and a verified exit. Busy: ask again next poll. */
  private async replace(owner: VerifiedDaemon, allowed: () => boolean) {
    const { holdIdle, releaseHold } = this.deps;
    if (!holdIdle || !releaseHold) {
      this.setState("unavailable");
      return false;
    }
    this.setState("restarting");
    const holdId = await holdIdle(owner).catch(() => null);
    if (!holdId) return false;
    const fresh = allowed() ? await this.deps.ownership.probe() : null;
    const held = fresh?.state === "other_version" ? fresh.report.appUpdate : undefined;
    if (
      !allowed() ||
      fresh?.state !== "other_version" ||
      !isDeepStrictEqual(fresh.owner, owner) ||
      held?.state !== "held" ||
      held.running !== 0 ||
      held.holdId !== holdId
    ) {
      await releaseHold(owner, holdId).catch(() => undefined);
      return false;
    }
    await this.deps.requestStop(owner, holdId).catch(() => undefined);
    const end = this.now() + this.opts.gracefulStopMs;
    do {
      if (await this.deps.ownership.retire(owner)) return true;
      if (this.now() >= end) return false;
      await new Promise<void>((resolve) => this.setTimer(resolve, 100));
    } while (this.now() <= end);
    return false;
  }

  private launch(instanceId: string) {
    const child = this.deps.spawn(instanceId);
    this.startedAt = this.now();
    const release = () => {
      child.off("exit", gone);
      child.off("error", error);
      child.unref();
    };
    const gone = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child?.release !== release) return;
      release();
      this.child = undefined;
      this.bound = undefined;
      this.revision++;
      this.emit("exit", { code, signal });
      if (this.wanted) this.scheduleRestart();
    };
    const error = () => {
      this.emit("spawn-error");
      if (child.pid === undefined) gone(null, null);
    };
    this.child = { pid: child.pid, instanceId, release };
    child.on("exit", gone);
    child.on("error", error);
    return child;
  }

  private scheduleRestart() {
    if (!this.wanted || this.restartTimer !== null) return;
    if (this.now() - this.startedAt >= this.opts.stableMs) this.attempt = 0;
    this.startedAt = this.now();
    const delay = this.nextDelayMs;
    this.attempt++;
    this.restarts++;
    this.setState("restarting");
    this.emit("restart-scheduled", delay);
    this.restartTimer = this.setTimer(() => {
      this.restartTimer = null;
      void this.poll();
    }, delay);
  }

  private cancel() {
    this.wanted = false;
    this.revision++;
    if (this.restartTimer !== null) this.clearTimer(this.restartTimer);
    this.restartTimer = null;
    this.latest = null;
    this.refusals = 0;
    this.refusedUntil = 0;
    this.refusedWhy = null;
    this.foreignSince = null;
  }

  /** Ordinary quit drops shell resources only. No shutdown, lease release,
   * pidfile removal or process signal belongs in this path. */
  detach() {
    this.cancel();
    this.child?.release();
    this.child = undefined;
    this.bound = undefined;
    this.setState("stopped");
  }

  /** A retained menu callback cannot stop the next owner. */
  async stopInstance(instanceId: string | undefined) {
    if (!instanceId || this.instanceId !== instanceId || this.stopping) return false;
    return this.stop((_report, owner, previous) => !previous && owner.instanceId === instanceId);
  }

  /** The shutdown command is bound to a fresh proof of the same instance.
   * Lost replies are settled by confirmed exit, never by sending signals. */
  stop(
    allow?: (report: DaemonStatusPayload, owner: VerifiedDaemon, previousEnrollment: boolean) => boolean,
    holdId?: string,
  ): Promise<boolean> {
    if (this.stopping) return this.stopping;
    this.cancel();
    this.setState("unavailable");
    this.stopping = this.drain(this.bound, this.child, allow, holdId)
      .catch(() => false)
      .then((stopped) => {
        if (stopped) this.detach();
        return stopped;
      })
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }
  private async drain(
    previous: VerifiedDaemon | undefined,
    child: typeof this.child,
    allow?: (report: DaemonStatusPayload, owner: VerifiedDaemon, previousEnrollment: boolean) => boolean,
    holdId?: string,
  ) {
    await this.checking;
    const result = await this.deps.ownership.probe(previous, true);
    if (result.state === "absent") return !allow && !this.child && this.deps.ownership.retire(previous);
    if (result.state !== "running") return false;
    const { owner, report } = result;
    const current = previous ?? child;
    if (
      (current && (current.instanceId !== owner.instanceId || current.pid !== owner.pid)) ||
      (allow && !allow(report, owner, result.previousEnrollment === true))
    )
      return false;
    const end = this.now() + this.opts.gracefulStopMs;
    const request = holdId ? this.deps.requestStop(owner, holdId) : this.deps.requestStop(owner);
    await request.catch(() => undefined);
    do {
      if (await this.deps.ownership.retire(owner)) return true;
      if (this.now() >= end) return false;
      await new Promise<void>((resolve) => this.setTimer(resolve, 100));
    } while (this.now() <= end);
    return false;
  }

  /** Explicit unpair after terminal rejection. The signer has already
   * retired, so no new launch or command may be authorized by this path. */
  async retireExited() {
    if (this.stopping) return false;
    this.cancel();
    const previous = this.bound;
    await this.checking;
    if (this.child || !(await this.deps.ownership.retire(previous))) return false;
    this.detach();
    return true;
  }

  /** The updater owns one hold on one instance. Recheck its live state
   * immediately before ordering shutdown. A paused runtime must still be absent. */
  async stopForInstall(
    hold: { instanceId: string; holdId: string } | null,
    current: () => boolean = () => true,
    automatic: boolean | "required" = false,
  ) {
    if (!current() || this.stopping) return false;
    if (!hold) {
      // A runtime that never starts or never answers must not keep the app from the update that repairs it.
      // Supervision stops here only without a process, and the proof below still has to find no owner.
      const failing = this.withoutProcess;
      if (this.checking && !failing) return false;
      const { wanted, _state: before } = this;
      if (failing) {
        // A check in flight can no longer launch or adopt anything.
        this.cancel();
        this.setState("stopped");
        await this.checking;
      }
      const allowed = await this.provenAbsent(current);
      if (!allowed && failing && this._state === "stopped" && !this.wanted) {
        if (wanted) await this.start();
        else this.setState(before);
      }
      return allowed;
    }
    if (this.checking && this._state !== "running") return false;
    const owner = this.bound;
    if (!owner || hold.instanceId !== owner.instanceId || !hold.holdId || this._state !== "running")
      return false;
    const revision = this.revision;
    const stopped = await this.stop((report, fresh, previousEnrollment) => {
      const held = report.appUpdate;
      const level =
        report.runtimeUpdates?.effectiveLevel ??
        (automatic === "required" ? this.deps.unpairedLevel?.() : undefined);
      return (
        !previousEnrollment &&
        revision + 1 === this.revision &&
        isDeepStrictEqual(owner, fresh) &&
        (!automatic ||
          level === "automatic" ||
          // ADR-0162: a required update installs at `notify` too, never at `off` or an unknown level.
          (automatic === "required" && level === "notify")) &&
        held?.state === "held" &&
        held.running === 0 &&
        held.holdId === hold.holdId &&
        current()
      );
    }, hold.holdId);
    // Failed validation must leave the original adopted daemon supervised.
    // Never apply this recovery after another lifecycle operation took over.
    if (!stopped && revision + 1 === this.revision && this.bound === owner) {
      this.wanted = true;
      await this.poll();
    }
    return stopped && current();
  }

  private async provenAbsent(current: () => boolean) {
    if (this._state !== "stopped" || this.child || this.bound) return false;
    const revision = this.revision;
    const absent = () =>
      current() && revision === this.revision && this._state === "stopped" && !this.child && !this.bound;
    const result = await this.deps.ownership.probe();
    return result.state === "absent" && absent() && (await this.deps.ownership.retire()) && absent();
  }

  /** Check the exact receipt again after the asynchronous owner probe.
   * Cancellation before commit leaves an adopted owner under supervision. */
  async stopForHold(hold: { instanceId: string; holdId: string }, restore?: () => boolean) {
    if (this.stopping || !hold.holdId || this.instanceId !== hold.instanceId) return false;
    const revision = this.revision;
    const stopped = await this.stop((report, owner, previousEnrollment) => {
      if (previousEnrollment || this.revision !== revision + 1) return false;
      if (restore && (!restore() || !report.connected || !report.paired)) return false;
      const current = report.appUpdate;
      return (
        owner.instanceId === hold.instanceId &&
        current?.state === "held" &&
        current.holdId === hold.holdId &&
        current.running === 0
      );
    }, hold.holdId);
    if (!stopped && restore && this.revision === revision + 1 && this.bound?.instanceId === hold.instanceId) {
      this.wanted = true;
      await this.poll();
    }
    return stopped;
  }

  /** Reconnection to the same enrollment must not cut an active turn.
   * A completed promotion retires only the positively identified prior
   * enrollment, even if the first status arrived after that promotion. */
  async reconnect() {
    if (this.stopping) return false;
    await this.checking;
    await this.start();
    const deadline = this.now() + this.opts.gracefulStopMs;
    while (this.state === "starting" && this.wanted && this.child && this.now() < deadline) {
      await new Promise<void>((resolve) => this.setTimer(resolve, 100));
      await this.poll();
    }
    if (this.state === "running") return this.report?.paired === true;
    if (!this.wanted || this.state !== "unavailable") return false;
    return this.restart((_report, _owner, previousEnrollment) => previousEnrollment);
  }

  async restart(
    allow?: (report: DaemonStatusPayload, owner: VerifiedDaemon, previousEnrollment: boolean) => boolean,
  ) {
    if (!(await this.stop(allow))) return false;
    this.attempt = 0;
    await this.start();
    return this.state === "running" || this.state === "starting";
  }
}
