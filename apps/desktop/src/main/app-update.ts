// The desktop app's own update (07.13.1, ADR-0046): when to check and download, the restart hold, and the one place an
// install starts. The platform updater (electron-updater's NSIS or AppImage updater, or the ad-hoc macOS updater) is
// injected; this module imports no Electron, so every decision is unit-tested with fakes.
//
// - The 07.11 level decides (D-08): `automatic` checks daily, downloads, installs on a normal quit and restarts by
//   itself only when the daemon holds without draining and the person has been away 30 min; `notify` checks and
//   downloads, and installs only after "Restart to update"; `off` never checks by itself. A click works at every level.
// - The app quits for an update only after the daemon answered `held` to `appUpdateHold` (or when no daemon of the
//   app's own runs: paused, stopped or external), so a Work Zone turn is never cut (D-07, Pitfall 3). Review CR-01:
//   a hold has an owner, its `holdId`; the app quits only on `held` for its own wait's id, releases only by id, and
//   sends its control requests one at a time, so a late answer or release never acts on a newer hold.
// - The install itself starts only in `onQuit()`, which the app calls from Electron's `quit` event, after `before-quit`
//   stopped the daemon.
// - The views (tray, Runtime menu, onboarding window) carry fixed sentences, versions, percentages and counts only:
//   never an updater error text, never a path (D-09).
// - ADR-0109: where the platform updater can switch, the person picks the Stable or Staging channel (tray and Runtime
//   menu only). The controller accepts only the chosen channel's versions, switches only while nothing is downloaded,
//   waiting or restarting, and checks again at once. No downgrade: leaving Staging waits for a newer stable release.
// - ADR-0162: the title bar shows this state (title-bar-update.ts). `off` looks once a day and downloads nothing. A
//   required release (required-update.ts) restarts by itself at `automatic` and `notify`: after a notice, only when the
//   daemon holds without draining and no window has unsent text, and never again for a version that did not install.

import { AppUpdateHoldAnswer, DaemonAppUpdate, type OnboardingUpdate } from "../shared/ipc";
import { isRequiredUpdate, RequiredSchedule, type RequiredScheduleView } from "./required-update";
import { channelOfVersion, isChannelVersion, UpdateChannel } from "./update-channel";
import { compareVersions, isReleasePageUrl } from "./update-check";

export const RELEASE_TAG_URL =
  "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases/tag/v";
const STABLE_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;

/** The person has been away this long (system idle time) before an unattended restart (D-08). */
const AWAY_SECONDS = 1800;
/** A blocked or ended hold is asked again at most this often. */
const REASK_MS = 10_000;
/** The desktop's own bound on a wait, just past the daemon's 30-min drain (which answers `timed_out` first). */
const WAIT_BOUND_MS = 31 * 60_000;
const FIRST_CHECK_FALLBACK_MS = 60_000;
const CHECK_EVERY_MS = 24 * 60 * 60_000;
/** A download that was cut or failed on its own is tried again after this long, this many times until one arrives. */
const RETRY_MS = 60 * 60_000;
const RETRIES = 3;
const IDLE_CHECK_MS = 60_000;

/** Fixed sentences: the only update text besides versions, percentages and counts that reaches a view. */
export const UPDATE_SENTENCES = {
  checkFailed: "Could not check for updates. Try again later.",
  checksumMismatch: "The downloaded update did not match its checksum and was discarded.",
  noUpdateFile: "This release has no update for this computer yet.",
  macPrepareFailed: "The update could not be prepared. Download it from the release page.",
  holdTimedOut: "Sessions were still running after 30 minutes, so Tandem did not restart.",
  runtimeUnreachable: "The runtime did not answer, so Tandem did not restart.",
  externalRuntime: "A runtime started from Tandem's own folder is running. Stop it, then restart to update.",
  runtimeChanging: "The runtime is starting or stopping. Try again in a moment.",
  runtimeUnproven:
    "The runtime does not answer, so Tandem did not restart. Restart this computer and try again, or download the new version.",
  upToDate: "Tandem is up to date.",
  /** ADR-0109: on Stable while a Staging build runs, and no newer stable release exists yet (no downgrade). */
  stableWaits: "Tandem stays on this staging build until a newer stable release is out.",
  /** ADR-0162, title bar only. */
  downloadFailed: "The download did not finish.",
  installFailed: "The update could not be installed.",
} as const;

/**
 * The subset of electron-updater's `AppUpdater` the controller calls, plus the macOS updater's `prepareDownloaded`
 * (stage and verify a downloaded bundle; plan 04), which runs before "Restart to update" is offered.
 */
export interface UpdaterLike {
  on(event: "download-progress", listener: (info: { percent: number }) => void): unknown;
  on(
    event: "update-downloaded",
    listener: (event: { version: string; downloadedFile: string }) => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "download-progress", listener: (info: { percent: number }) => void): unknown;
  removeListener(
    event: "update-downloaded",
    listener: (event: { version: string; downloadedFile: string }) => void,
  ): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string } } | null>;
  downloadUpdate(): Promise<unknown>;
  /**
   * BaseUpdater's public, synchronous install (review WR-01): true when the installer started. Called instead of
   * `quitAndInstall`, which returns nothing and would call `app.quit()` a second time from inside the quit event.
   */
  install(isSilent?: boolean, isForceRunAfter?: boolean): boolean;
  /** Cheap identity check before committing to shutdown. Installation repeats the full measurement. */
  readyForInstall?(): boolean;
  prepareDownloaded?(info: { version: string; downloadedFile: string }): Promise<void>;
}

/** Why there is no platform updater (the release-page notice is shown instead). */
export type UpdateFallbackReason =
  | "dmg"
  | "translocated"
  | "unwritable"
  /** macOS, review IN-02: an unwritable folder outside Applications ("Move OCW to Applications" can leave it). */
  | "unwritable_outside_applications"
  | "not_bundle"
  | "deb"
  | "unsupported"
  | "not_release"
  | "dev";

/**
 * The app's own daemon runs (`ours`), or none needs holding (paused, stopped, or one started by hand). Review WR-03:
 * `external_install` is a daemon started by hand from the folder an update replaces (the installer or the swap would
 * kill it mid-turn), so no update installs while it runs. `changing` is a start, a stop or a pairing under way.
 * `unanswered` is a runtime that cannot be accounted for: only a click tries, and `shutdown` must prove that none runs.
 */
export type DaemonKind =
  | "ours"
  | "paused"
  | "stopped"
  | "external"
  | "external_install"
  | "changing"
  | "unanswered";

/** What keeps every restart nobody asked for, and the installer itself, away. */
function blocksInstall(daemon: DaemonKind): boolean {
  return daemon === "external_install" || daemon === "changing" || daemon === "unanswered";
}

export type UpdateLevel = "automatic" | "notify" | "off";

type TimerHandle = unknown;

export interface AppUpdateDeps {
  updater: UpdaterLike | null;
  fallback: UpdateFallbackReason | null;
  /** False under the unpackaged test feed: everything runs except the installer. */
  installAllowed: boolean;
  currentVersion: string;
  /** `appUpdateHold { drain }` over the control socket; the answer is parsed here with `AppUpdateHoldAnswer`. */
  hold: (drain: boolean) => Promise<unknown>;
  /** `appUpdateRelease { holdId }`: ends only the hold it names (review CR-01). */
  release: (holdId: string) => Promise<unknown>;
  /**
   * `status.appUpdate`, read when a hold answer was lost (timeout, unreadable): the request may still have started a
   * hold, which is then released by the id the status names. Absent: nothing is released.
   */
  holdState?: () => Promise<unknown>;
  daemon: () => DaemonKind;
  /** Opaque main-process installation, generation and instance snapshot. */
  owner: () => string | null;
  /** Re-prove this hold on its own instance or prove absence. */
  shutdown: (
    holdId: string | null,
    current: () => boolean,
    automatic: boolean | "required",
  ) => Promise<boolean>;
  quit: () => void;
  /** `app.relaunch()`: the quit goes on and this version opens again (an install that did not start, WR-01). */
  relaunch: () => void;
  /** Records an install that did not start, for a one-time "OCW was not updated" notice at the next start (WR-01). */
  recordFailure: (version: string) => void;
  /** ADR-0162: a restart is about to install this version; the next start tells whether it did. */
  recordAttempt?: (version: string) => void;
  /** ADR-0162: a window has text the person has not sent, or a dictation in progress. */
  unsentWork?: () => Promise<boolean>;
  /** The system idle time in seconds (`powerMonitor.getSystemIdleTime()`). */
  idleSeconds: () => number;
  notify: (title: string, body: string) => void;
  onChange: () => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  /** ADR-0109: the channel to start on (default stable). */
  channel?: UpdateChannel;
  /** ADR-0109: the platform updater's channel switch; absent where the channel cannot change (no menu then). */
  switchChannel?: ((channel: UpdateChannel) => boolean) | null;
  /** The first automatic check when no daemon status arrives (default 60 s). */
  firstCheckFallbackMs?: number;
  /** Between automatic checks (default 24 h). */
  checkEveryMs?: number;
  /** How often the unattended restart reads the idle time (default 60 s). */
  idleCheckMs?: number;
}

/** What the app passes from each daemon status poll. */
export interface DaemonUpdateStatus {
  /** A status answer arrived (false: the daemon is unreachable; the last known level stays). */
  reported: boolean;
  /** `status.runtimeUpdates.effectiveLevel`; absent (older or unpaired daemon) counts as `notify`. */
  level: UpdateLevel | null | undefined;
  /**
   * ADR-0162: an unpaired computer's own level (its runtime reports none, and no organization decides there). It
   * decides a required update and stops downloads at `off`; an ordinary update keeps waiting for a click.
   */
  ownerLevel?: UpdateLevel | null;
  /** `status.appUpdate`, the restart hold. */
  appUpdate?: DaemonAppUpdate | null;
}

type WaitingFor = "sessions" | "runtime_update";

type Phase =
  | { kind: "idle" }
  | { kind: "checking" }
  /** ADR-0162: seen at `off`, not downloaded. */
  | { kind: "available"; version: string }
  | { kind: "downloading"; version: string; percent: number }
  | { kind: "ready"; version: string }
  | { kind: "waiting"; version?: string; running: number; waitingFor: WaitingFor }
  | { kind: "restarting"; version?: string }
  | { kind: "fallback"; version: string; url: string };

/** ADR-0162: why the last step failed, for the title bar. The menus keep `notice`, which only a click sets. */
interface UpdateProblem {
  sentence: string;
  version?: string;
}

/** What the title bar, the tray, the Runtime menu and the onboarding window render. */
export interface AppUpdateView {
  phase: Phase["kind"];
  version?: string;
  percent?: number;
  running?: number;
  waitingFor?: WaitingFor;
  url?: string;
  /** Why the platform has no updater (null when it has one). */
  fallback: UpdateFallbackReason | null;
  /** A fixed sentence from `UPDATE_SENTENCES`, shown as a disabled line. */
  notice: string | null;
  /** ADR-0109: the update channel; present only where the person can switch it. */
  channel?: UpdateChannel;
  /** ADR-0162: a click started the running check. */
  clicked?: true;
  /** ADR-0162: the release requires this version of the app to update. */
  required?: true;
  /** ADR-0162: when a required update restarts the app by itself; absent when it will not. */
  schedule?: RequiredScheduleView;
  problem?: UpdateProblem;
}

type Action = () => void | Promise<void>;
interface PendingHold {
  owner: string;
  action: Action;
  previous: Phase;
  /** The hold this wait started (review CR-01); null until an answer names it. */
  holdId: string | null;
  /** A hold request of this wait is queued or in flight. */
  asking: boolean;
}
/** Who asked for the restart: a click, an absence at `automatic`, or a required release (ADR-0162). */
type RestartMode = "click" | "away" | "required";
interface Acting {
  owner: string;
  mode: RestartMode;
  previous: Phase;
  /** The hold the action runs under (null: none was needed). */
  holdId: string | null;
}

function stableVersion(value: unknown): string | null {
  return typeof value === "string" && STABLE_VERSION.test(value) ? value : null;
}

function versionOf(phase: Phase): string | undefined {
  return "version" in phase ? phase.version : undefined;
}

/** The error's code (and the checksum wording) picks a fixed sentence; the error's own text is never shown. */
export function updateErrorSentence(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : "";
  if (code === "ERR_CHECKSUM_MISMATCH" || /\bsha512 checksum mismatch\b/.test(message))
    return UPDATE_SENTENCES.checksumMismatch;
  if (code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" || code === "ERR_UPDATER_LATEST_VERSION_NOT_FOUND")
    return UPDATE_SENTENCES.noUpdateFile;
  return UPDATE_SENTENCES.checkFailed;
}

const PLAIN_FILE_NAME = /^[^/\\]{1,255}$/;

/**
 * Pitfall 6: the AppImage updater keeps the new file's versioned name, so a shortcut to the old file breaks. One
 * notice naming both files (plain file names only; null when nothing changed or a name carries a path).
 */
export function appImageNameNotice(previous: string | null, next: string | null): string | null {
  if (!previous || !next || previous === next) return null;
  if (!PLAIN_FILE_NAME.test(previous) || !PLAIN_FILE_NAME.test(next)) return null;
  return `Tandem now runs from ${next}. Shortcuts to ${previous} no longer work: point them at the new file, or rename it to Tandem.AppImage so later updates keep that name.`;
}

const RELEASE_NAME_VERSION = /-v(\d{1,9}\.\d{1,9}\.\d{1,9})-/;

/**
 * Review IN-07: the rename notice says OCW was updated, so it follows a real update only: the file name and the
 * version both changed since the last start. Without a stored version (the first start after this was added), the
 * old file's release name says which version it was; a name without one says nothing.
 */
export function appImageUpdateNotice(p: {
  previousName: string | null;
  name: string | null;
  previousVersion: string | null;
  version: string;
}): string | null {
  const before = p.previousVersion ?? RELEASE_NAME_VERSION.exec(p.previousName ?? "")?.[1] ?? null;
  if (!before || before === p.version) return null;
  return appImageNameNotice(p.previousName, p.name);
}

/**
 * The one-time notice after an install that failed (the macOS swap's result, or an install that did not start; read
 * once at the next start). Versions and fixed sentences only. Review WR-04: after a failed rollback the app is no
 * longer in its folder, so the notice says where to get it again.
 */
export function installFailureNotice(
  result: { outcome: "installed" | "failed"; version: string; reason?: string } | null,
  currentVersion: string,
): { title: string; body: string } | null {
  if (result?.outcome !== "failed") return null;
  const title = "Tandem was not updated";
  if (result.reason === "rollback_failed") {
    return {
      title,
      body: `The update to v${result.version} could not be installed and Tandem could not be put back in its folder. Download Tandem again from the release page and install it.`,
    };
  }
  return {
    title,
    body: `The update to v${result.version} could not be installed. Tandem is still on v${currentVersion}.`,
  };
}

export class AppUpdateController {
  private readonly updater: UpdaterLike | null;
  private readonly now: () => number;
  private phase: Phase = { kind: "idle" };
  private notice: string | null = null;
  /** No status yet, or one without a level: `notify` (never install unattended without a known level). */
  private level: UpdateLevel = "notify";
  private channel: UpdateChannel;
  private readyVersion: string | null = null;
  private requiredVersion: string | null = null;
  /** A runtime of this run reported the level (ADR-0162): nothing is forced on a guess. */
  private levelKnown = false;
  private readonly schedule = new RequiredSchedule();
  private problem: UpdateProblem | null = null;
  /** The version whose install did not go through: only a click tries it again. */
  private failedVersion: string | null = null;
  private attempt = 0;
  private delivery?: { version: string; downloadedFile: string };
  /** The quit is the update's restart (a click or the unattended restart): install silently and relaunch. */
  private restartRequested = false;
  private installStarted = false;
  private finishing = false;
  private reported = false;
  private epoch = 0;
  private permission: { version: string; restart: boolean; epoch: number } | null = null;
  private started = false;
  private stopped = false;
  /** Who started the running check or download: a click shows its failure, an automatic run fails silently. */
  private source: "auto" | "click" = "auto";
  private firstDone = false;
  private lastAutoAt: number | null = null;
  private retries = 0;
  private firstTimer: TimerHandle | null = null;
  private autoTimer: TimerHandle | null = null;
  private idleTimer: TimerHandle | null = null;
  private boundTimer: TimerHandle | null = null;
  /** A hold asked with `drain` whose action has not run yet. */
  private pending: PendingHold | null = null;
  /** An action running after the hold (the restart, or Move to Applications). */
  private acting: Acting | null = null;
  private lastAskAt = 0;
  private unattendedAsking = false;
  /** Review CR-01: every hold and release goes through this chain, one request at a time, in the order asked. */
  private controlChain: Promise<unknown> = Promise.resolve();

  private readonly onProgress = (info: { percent: number }) => {
    if (this.phase.kind !== "downloading") return;
    const raw = info?.percent;
    const percent =
      typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.floor(raw))) : 0;
    this.set({ ...this.phase, percent });
  };
  private readonly onDownloaded = (event: { version: string; downloadedFile: string }) => {
    if (this.stopped || this.phase.kind !== "downloading") return;
    if (this.delivery || event?.version !== this.phase.version || !event.downloadedFile)
      return this.fail(null);
    this.delivery = { version: event.version, downloadedFile: event.downloadedFile };
  };
  private readonly onError = (error: Error) => {
    if (this.phase.kind === "checking" || this.phase.kind === "downloading") this.fail(error);
  };

  constructor(private readonly deps: AppUpdateDeps) {
    this.updater = deps.updater;
    this.now = deps.now ?? Date.now;
    this.channel = deps.channel ?? "stable";
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    if (!this.updater) return;
    this.updater.on("download-progress", this.onProgress);
    this.updater.on("update-downloaded", this.onDownloaded);
    this.updater.on("error", this.onError);
    this.firstTimer = this.timer(this.deps.firstCheckFallbackMs ?? FIRST_CHECK_FALLBACK_MS, () => {
      this.firstTimer = null;
      this.firstCheck();
    });
  }

  stop(): void {
    if (!this.permission) this.cancelWait();
    this.stopped = true;
    for (const t of [this.firstTimer, this.autoTimer, this.idleTimer, this.boundTimer]) this.clear(t);
    this.firstTimer = this.autoTimer = this.idleTimer = this.boundTimer = null;
    if (!this.updater || !this.started) return;
    this.updater.removeListener("download-progress", this.onProgress);
    this.updater.removeListener("update-downloaded", this.onDownloaded);
    this.updater.removeListener("error", this.onError);
  }

  /** Every daemon status poll: the level (first automatic check, schedule) and the restart hold's progress. */
  onDaemonStatus(status: DaemonUpdateStatus): void {
    if (this.stopped) return;
    this.reported = status.reported;
    if (!status.reported) {
      if (this.pending) this.endWait(this.pending, UPDATE_SENTENCES.runtimeUnreachable, true);
      this.syncIdleTimer();
      // Paused or stopped by the person: nothing runs, so a required update need not wait for it.
      if (this.deps.daemon() !== "ours") this.tickRequired(0);
      return;
    }
    const next = status.level ?? (status.ownerLevel === "off" ? "off" : "notify");
    const changed = next !== this.level;
    // Seen at `off` and not downloaded: any other level downloads it now.
    if (changed && this.level === "off" && this.phase.kind === "available") this.lastAutoAt = null;
    this.level = next;
    this.levelKnown = !!(status.level ?? status.ownerLevel);
    if (!this.firstDone) this.firstCheck();
    else if (changed) this.scheduleAuto();
    this.syncIdleTimer();
    // Turned off while it counted down: the notice is given again if the level ever allows it.
    if (this.level === "off" && this.schedule.interrupt()) this.deps.onChange();
    const parsed = DaemonAppUpdate.safeParse(status.appUpdate);
    if (parsed.success) this.onHoldStatus(parsed.data);
    this.tickRequired(parsed.success ? parsed.data.running : 0);
  }

  /** Check, and download what it finds. Never throws: a failure becomes a sentence (a click) or nothing (automatic). */
  async check(source: "auto" | "click"): Promise<void> {
    const updater = this.updater;
    if (!updater || this.stopped || this.pending || this.acting) return;
    if (source === "auto" && this.phase.kind === "ready") return this.checkBeyondReady(updater);
    if (source === "click" && this.phase.kind === "checking") {
      // The daily check is already asking: its answer now goes to the person.
      this.source = "click";
      this.problem = null;
      return this.deps.onChange();
    }
    if (!this.resting()) return;
    const seen = this.phase.kind === "available" ? this.phase : null;
    const attempt = ++this.attempt;
    this.delivery = undefined;
    this.source = source;
    this.notice = null;
    if (source === "click") this.problem = null;
    this.set({ kind: "checking" });
    let result: Awaited<ReturnType<UpdaterLike["checkForUpdates"]>>;
    try {
      result = await updater.checkForUpdates();
    } catch (error) {
      if (this.attempt !== attempt) return;
      this.fail(error);
      if (seen && this.source === "auto") this.set(seen);
      return;
    }
    if (this.stopped || this.attempt !== attempt || this.current().kind !== "checking") return;
    const version = this.newerVersion(result, this.deps.currentVersion);
    if (!version) {
      this.requiredVersion = null;
      this.problem = null;
      this.set({ kind: "idle" });
      if (this.source === "click") {
        const waits = this.channel === "stable" && channelOfVersion(this.deps.currentVersion) === "staging";
        this.deps.notify(
          waits ? UPDATE_SENTENCES.stableWaits : UPDATE_SENTENCES.upToDate,
          `Version ${this.deps.currentVersion}.`,
        );
      }
      return;
    }
    this.requiredVersion = isRequiredUpdate(result?.updateInfo, this.deps.currentVersion) ? version : null;
    // `off` never downloads by itself (D-08); the title bar offers it.
    if (this.source === "auto" && this.level === "off") return this.set({ kind: "available", version });
    await this.download(updater, version, attempt);
  }

  /** The offered version when this channel accepts it and it is newer than `than`. */
  private newerVersion(
    result: Awaited<ReturnType<UpdaterLike["checkForUpdates"]>>,
    than: string,
  ): string | null {
    const version = result?.isUpdateAvailable ? this.channelVersion(result.updateInfo?.version) : null;
    return version && compareVersions(version, than) > 0 ? version : null;
  }

  /**
   * ADR-0162: the daily check with an update already waiting. A newer release takes its place, so a required one is not
   * hidden behind one the person ignored; anything else leaves the ready update as it is.
   */
  private async checkBeyondReady(updater: UpdaterLike): Promise<void> {
    const ready = this.phase;
    if (ready.kind !== "ready" || this.level === "off" || this.finishing || this.permission) return;
    const result = await updater.checkForUpdates().catch(() => null);
    // A restart, a sleep or a quit meanwhile keeps the update it started with.
    if (
      this.stopped ||
      this.phase !== ready ||
      this.finishing ||
      this.permission ||
      this.unattendedAsking ||
      this.pending ||
      this.acting
    )
      return;
    const version = this.newerVersion(result, ready.version);
    if (!version) return;
    const attempt = ++this.attempt;
    this.delivery = undefined;
    this.source = "auto";
    this.readyVersion = null;
    this.schedule.interrupt();
    this.requiredVersion = isRequiredUpdate(result?.updateInfo, this.deps.currentVersion) ? version : null;
    await this.download(updater, version, attempt);
  }

  private async download(updater: UpdaterLike, version: string, attempt: number): Promise<void> {
    this.set({ kind: "downloading", version, percent: 0 });
    try {
      const paths = await updater.downloadUpdate();
      if (this.stopped || this.attempt !== attempt || this.current().kind !== "downloading") return;
      // Native completion events precede the downloader promise, including
      // cache hits. Require the same complete file from both before staging.
      const event = this.completedDelivery();
      if (!event || !Array.isArray(paths) || paths.length !== 1 || paths[0] !== event.downloadedFile)
        return this.fail(null);
      void this.downloaded(event, attempt).catch(() => {
        if (this.attempt === attempt) this.fail(null);
      });
    } catch (error) {
      if (this.attempt === attempt && this.current().kind === "downloading") this.fail(error);
    }
  }

  /**
   * ADR-0109: the tray's or the Runtime menu's channel choice. Only where the platform updater can switch, only to the
   * other known channel, and only while nothing is checked, downloaded, waiting or restarting (a ready update stays
   * the one it was). Then a fresh check, shown like a click. True when the channel changed (the caller stores it).
   */
  setChannel(next: UpdateChannel): boolean {
    const switchChannel = this.deps.switchChannel;
    if (!switchChannel || this.stopped || !this.started || !this.channelSwitchable()) return false;
    if (!UpdateChannel.safeParse(next).success || next === this.channel) return false;
    if (!switchChannel(next)) return false;
    this.channel = next;
    this.notice = null;
    this.problem = null;
    this.deps.onChange();
    void this.check("click");
    return true;
  }

  private channelSwitchable(): boolean {
    return this.resting() && !this.pending && !this.acting && !this.finishing && !this.permission;
  }

  /** Nothing is running and nothing is downloaded: a check may start. */
  private resting(): boolean {
    return this.phase.kind === "idle" || this.phase.kind === "fallback" || this.phase.kind === "available";
  }

  private channelVersion(value: unknown): string | null {
    return isChannelVersion(value, this.channel) ? value : null;
  }

  /** "Restart to update": hold the daemon (drain), then quit; the install starts from the quit event. */
  async restart(): Promise<void> {
    if (this.phase.kind !== "ready") return;
    this.schedule.interrupt();
    await this.holdThen(this.restartAction);
  }

  /** "Later" on a required update's countdown (ADR-0162). False when there is nothing to postpone, or no more. */
  postpone(): boolean {
    if (!this.forced() || !this.schedule.postpone(this.now())) return false;
    this.deps.onChange();
    return true;
  }

  /** The last restart did not leave `version` running (read once at the start). */
  installFailed(version: string): void {
    if (this.stopped) return;
    this.failedVersion = version;
    this.problem = { sentence: UPDATE_SENTENCES.installFailed, version };
    this.deps.onChange();
  }

  /**
   * Run `action` once the daemon holds with `drain` (or right away when no daemon of the app's own runs). While the
   * daemon drains, the view waits (`cancelWait` gives up). An action that throws returns the view to its previous
   * phase and reopens the gates; it never escapes.
   */
  async holdThen(action: Action): Promise<void> {
    if (this.stopped || this.pending || this.acting || this.finishing || this.permission) return;
    const previous = this.phase;
    this.notice = null;
    this.problem = null;
    const daemon = this.deps.daemon();
    const owner = this.deps.owner();
    const refusal =
      daemon === "external_install"
        ? UPDATE_SENTENCES.externalRuntime
        : daemon === "changing"
          ? UPDATE_SENTENCES.runtimeChanging
          : daemon === "unanswered" && (!owner || action !== this.restartAction)
            ? UPDATE_SENTENCES.runtimeUnproven
            : null;
    if (refusal) {
      this.refuse(refusal, previous);
      return this.set(previous);
    }
    if (!owner) {
      this.refuse(UPDATE_SENTENCES.runtimeUnreachable, previous);
      return this.set(previous);
    }
    if (daemon !== "ours") return this.run(action, previous, null, owner, "click");
    const pending: PendingHold = { action, previous, holdId: null, asking: false, owner };
    this.pending = pending;
    this.boundTimer = this.timer(WAIT_BOUND_MS, () => {
      this.boundTimer = null;
      this.endWait(pending, UPDATE_SENTENCES.holdTimedOut, true);
    });
    await this.ask(pending);
  }

  /** "Cancel the restart" (or a cancelled Move to Applications): reopen the gates and go back. */
  cancelWait(): void {
    if (this.pending) {
      this.endWait(this.pending, null, true);
      return;
    }
    const acting = this.acting;
    if (!acting) return;
    this.acting = null;
    this.restartRequested = false;
    if (acting.holdId) this.releaseHold(acting.holdId);
    this.set(acting.previous);
  }

  /** A suspend or resume invalidates every asynchronous step that began
   * before the power event. A completed candidate can be checked again. */
  interrupt(): void {
    if (this.stopped) return;
    this.epoch++;
    this.reported = false;
    this.schedule.interrupt();
    this.cancelWait();
    if (this.phase.kind === "checking" || this.phase.kind === "downloading") {
      this.attempt++;
      this.delivery = undefined;
      this.set({ kind: "idle" });
      this.retrySoon();
    }
    this.syncIdleTimer();
  }

  /** before-quit obtains one receipt for a later quit event. A normal
   * automatic quit may acquire an idle hold but must never request a drain. */
  async prepareQuit(requested = this.restartRequested): Promise<boolean> {
    if (this.finishing || this.permission || this.stopped || this.installStarted) return false;
    this.finishing = true;
    const epoch = this.epoch;
    const version = this.readyVersion;
    const restart = this.restartRequested;
    const acting = this.acting;
    // An ordinary quit installs at `automatic`, and a required update wherever it may be enforced (ADR-0162).
    const mode = restart ? acting?.mode : this.enforced() ? "required" : undefined;
    let acquired: string | null = null;
    let unproven = false;
    try {
      if (
        requested !== restart ||
        !this.updater ||
        !this.deps.installAllowed ||
        !version ||
        this.pending ||
        (restart ? !acting : this.phase.kind !== "ready")
      )
        return false;
      const owner = this.deps.owner();
      const daemon = this.deps.daemon();
      const valid = () =>
        !this.stopped &&
        this.epoch === epoch &&
        this.readyVersion === version &&
        this.acting === acting &&
        (mode !== "away" || this.away()) &&
        (mode === "click" ||
          (mode === "required" ? this.enforced() : this.level === "automatic" && this.reported));
      const blocked = blocksInstall(daemon) && !(daemon === "unanswered" && mode === "click");
      if (!owner || blocked || (acting && acting.owner !== owner) || !valid()) return false;
      if (!restart && daemon === "ours") {
        acquired = await this.serial(async () => {
          if (!valid() || this.deps.owner() !== owner) return null;
          const reply = await this.askHold(false);
          if (!reply) await this.releaseLostHold();
          if (!this.idleHold(reply)) {
            if (reply?.holdId) await this.sendRelease(reply.holdId);
            return null;
          }
          return reply.holdId;
        });
      }
      const id = acting?.holdId ?? acquired;
      if (
        (daemon === "ours") !== !!id ||
        !valid() ||
        this.deps.daemon() !== daemon ||
        this.deps.owner() !== owner
      )
        return false;
      if (this.updater.readyForInstall && !this.updater.readyForInstall()) {
        this.readyVersion = null;
        return false;
      }
      const stopped = await this.deps.shutdown(id, valid, mode === "required" ? mode : mode !== "click");
      if (!valid()) return false;
      if (!stopped) {
        unproven = mode === "click";
        return false;
      }
      this.permission = { version, restart, epoch };
      return true;
    } catch {
      return false;
    } finally {
      if (!this.permission) {
        if (acquired) this.releaseHold(acquired);
        // A click that changes nothing on the screen looks broken: say why.
        if (unproven && acting) this.refuse(UPDATE_SENTENCES.runtimeUnproven, acting.previous);
        this.cancelWait();
        if (version && !this.readyVersion) {
          this.notice = UPDATE_SENTENCES.checkFailed;
          this.set({ kind: "idle" });
        }
        await this.controlChain;
      }
      this.finishing = false;
    }
  }

  /** The 07.13 notice for a platform without an updater (`.deb`, dmg, unwritable folder…): a checked release page. */
  setFallbackNotice(notice: { version: string; url: string } | null): void {
    if (this.updater || this.stopped) return;
    if (this.phase.kind !== "idle" && this.phase.kind !== "fallback") return;
    if (!notice) {
      if (this.phase.kind === "fallback") this.set({ kind: "idle" });
      return;
    }
    const version = stableVersion(notice.version);
    if (!version || !isReleasePageUrl(notice.url)) return;
    this.set({ kind: "fallback", version, url: notice.url });
  }

  /**
   * Electron's `quit` event (the daemon is already stopped): the only place an install starts. Review WR-01: an
   * install that does not start (no installer, an unwritable AppImage, a missing helper) is recorded for the next
   * start's notice, and on a restart the app relaunches itself instead of staying closed.
   */
  onQuit(): void {
    const updater = this.updater;
    const permission = this.permission;
    this.permission = null;
    if (
      !updater ||
      !this.deps.installAllowed ||
      !permission ||
      permission.epoch !== this.epoch ||
      this.installStarted
    )
      return;
    const { version, restart } = permission;
    // Review WR-03: the installer or the swap would kill a daemon started by hand from the install folder.
    this.installStarted = true;
    let started = false;
    if (restart) {
      try {
        this.deps.recordAttempt?.(version);
      } catch {
        // Best effort: the installers' own results still count.
      }
    }
    try {
      // Silent; relaunch only when the quit is the update's restart (a normal quit at `automatic` stays quit).
      started = !blocksInstall(this.deps.daemon()) && updater.install(true, restart) === true;
    } catch {
      started = false;
    }
    if (started) return;
    if (restart) {
      try {
        this.deps.relaunch();
      } catch {
        // The app is quitting either way; the next start checks again.
      }
    }
    try {
      this.deps.recordFailure(version);
    } catch {
      // Best effort: the next start checks again.
    }
  }

  view(): AppUpdateView {
    const p = this.phase;
    const view: AppUpdateView = { phase: p.kind, fallback: this.deps.fallback, notice: this.notice };
    const version = versionOf(p);
    if (version) view.version = version;
    if (p.kind === "downloading") view.percent = p.percent;
    if (p.kind === "waiting") {
      view.running = p.running;
      view.waitingFor = p.waitingFor;
    }
    if (p.kind === "fallback") view.url = p.url;
    if (this.deps.switchChannel) view.channel = this.channel;
    if (p.kind === "checking" && this.source === "click") view.clicked = true;
    if (version && version === this.requiredVersion) view.required = true;
    const schedule = this.forced() ? this.schedule.view() : null;
    if (schedule) view.schedule = schedule;
    if (this.problem) view.problem = this.problem;
    return view;
  }

  private readonly restartAction: Action = () => {
    this.restartRequested = true;
    this.deps.quit();
  };

  private async ask(pending: PendingHold): Promise<void> {
    if (pending.asking) return;
    pending.asking = true;
    this.lastAskAt = this.now();
    const answer = await this.serial(async () => {
      // A queued request must never be retargeted after the previous release.
      if (this.pending !== pending || pending.owner !== this.deps.owner() || this.deps.daemon() !== "ours")
        return null;
      const got = await this.askHold(true);
      if (this.pending !== pending) {
        // The wait ended while the request was in flight: a hold it started is released before any next request.
        if (got?.holdId) await this.sendRelease(got.holdId);
        else if (!got) await this.releaseLostHold();
        return null;
      }
      // No readable answer: the request may still have closed the gates, so the hold that is on is released by id.
      if (!got) await this.releaseLostHold();
      return got;
    });
    pending.asking = false;
    if (this.stopped || this.pending !== pending) return;
    if (!answer) return this.endWait(pending, UPDATE_SENTENCES.runtimeUnreachable, true);
    if (answer.holdId) pending.holdId = answer.holdId;
    // Only this wait's own hold lets the app quit; a `held` without an id is somebody else's.
    if (
      this.deps.owner() !== pending.owner ||
      this.deps.daemon() !== "ours" ||
      (answer.holdId && answer.held && !this.idleHold(answer))
    )
      return this.endWait(pending, UPDATE_SENTENCES.runtimeUnreachable, true);
    if (this.idleHold(answer)) return this.proceed(pending);
    this.set({
      kind: "waiting",
      version: versionOf(pending.previous),
      running: answer.running,
      waitingFor: answer.blocked ? "runtime_update" : "sessions",
    });
  }

  private idleHold(answer: AppUpdateHoldAnswer | null): answer is AppUpdateHoldAnswer & { holdId: string } {
    return (
      !!answer?.held && !!answer.holdId && answer.state === "held" && !answer.blocked && answer.running === 0
    );
  }

  private async askHold(drain: boolean): Promise<AppUpdateHoldAnswer | null> {
    try {
      const parsed = AppUpdateHoldAnswer.safeParse(await this.deps.hold(drain));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /**
   * `status.appUpdate` while a drain hold is pending: follow it, quit on `held` for this wait's own hold only (review
   * CR-01: a status read before a cancel, or another hold, never quits), ask again when it ended.
   */
  private onHoldStatus(hold: DaemonAppUpdate): void {
    const pending = this.pending;
    if (!pending) return;
    if (this.deps.owner() !== pending.owner || this.deps.daemon() !== "ours") {
      this.endWait(pending, UPDATE_SENTENCES.runtimeUnreachable, true);
      return;
    }
    if (hold.state === "held") {
      if (!hold.running && pending.holdId !== null && hold.holdId === pending.holdId)
        void this.proceed(pending);
      return;
    }
    const phase = this.phase;
    if (phase.kind !== "waiting" || pending.asking) return; // a hold request is still queued or in flight
    if (hold.state === "draining") {
      this.set({ ...phase, running: hold.running, waitingFor: "sessions" });
      return;
    }
    // Idle: the hold ended or was refused. A status read just before the last ask is ignored.
    if (this.now() - this.lastAskAt < REASK_MS) return;
    if (phase.waitingFor === "sessions" && hold.lastEnd === "timed_out") {
      this.endWait(pending, UPDATE_SENTENCES.holdTimedOut, true);
      return;
    }
    void this.ask(pending);
  }

  private async proceed(pending: PendingHold): Promise<void> {
    if (this.pending !== pending) return;
    this.pending = null;
    this.clear(this.boundTimer);
    this.boundTimer = null;
    await this.run(pending.action, pending.previous, pending.holdId, pending.owner, "click");
  }

  /** Ends a wait. Its known hold is released by id; a request still in flight releases the hold it started itself. */
  private endWait(pending: PendingHold, notice: string | null, release: boolean): void {
    if (this.pending !== pending) return;
    this.pending = null;
    this.clear(this.boundTimer);
    this.boundTimer = null;
    if (release && pending.holdId) this.releaseHold(pending.holdId);
    this.notice = null;
    if (notice) this.refuse(notice, pending.previous);
    this.set(pending.previous);
  }

  /** Why a restart did not happen, on the menus and, for an update, in the title bar. */
  private refuse(sentence: string, previous: Phase): void {
    this.notice = sentence;
    if (previous.kind === "ready") this.problem = { sentence, version: previous.version };
  }

  private async run(
    action: Action,
    previous: Phase,
    holdId: string | null,
    owner: string,
    mode: RestartMode,
  ): Promise<void> {
    const acting: Acting = { previous, holdId, owner, mode };
    this.acting = acting;
    const version = versionOf(previous);
    this.set(version ? { kind: "restarting", version } : { kind: "restarting" });
    try {
      await action();
    } catch {
      if (this.acting !== acting) return;
      this.acting = null;
      this.restartRequested = false;
      if (holdId) this.releaseHold(holdId);
      this.set(previous);
    }
  }

  /** Queues `fn` behind every earlier control request (review CR-01); `fn` never rejects. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.controlChain.then(fn, fn);
    this.controlChain = next.catch(() => undefined);
    return next;
  }

  /** Releases a hold by id, in order after every earlier request; never throws. */
  private releaseHold(holdId: string): void {
    void this.serial(() => this.sendRelease(holdId));
  }

  private async sendRelease(holdId: string): Promise<void> {
    try {
      await this.deps.release(holdId);
    } catch {
      // The runtime is gone; its gates reopen with it (or by its own bound).
    }
  }

  /** A hold answer was lost: release the hold the daemon reports, if one is on (only this app asks for holds). */
  private async releaseLostHold(): Promise<void> {
    const read = this.deps.holdState;
    if (!read || this.stopped) return;
    let state: DaemonAppUpdate;
    try {
      const parsed = DaemonAppUpdate.safeParse(await read());
      if (!parsed.success) return;
      state = parsed.data;
    } catch {
      return;
    }
    if (state.state !== "idle" && state.holdId) await this.sendRelease(state.holdId);
  }

  private firstCheck(): void {
    if (this.firstDone || this.stopped) return;
    this.firstDone = true;
    this.clear(this.firstTimer);
    this.firstTimer = null;
    this.scheduleAuto();
  }

  /** The next automatic check: now when none ran within `checkEveryMs`, else when it is due. */
  private scheduleAuto(): void {
    this.clear(this.autoTimer);
    this.autoTimer = null;
    if (!this.firstDone || this.stopped || !this.updater) return;
    const every = this.deps.checkEveryMs ?? CHECK_EVERY_MS;
    const due = this.lastAutoAt === null ? 0 : this.lastAutoAt + every - this.now();
    if (due <= 0) {
      this.autoCheck();
      return;
    }
    this.autoTimer = this.timer(due, () => {
      this.autoTimer = null;
      this.autoCheck();
    });
  }

  private autoCheck(): void {
    this.lastAutoAt = this.now();
    void this.check("auto");
    this.scheduleAuto();
  }

  /** The daily look would leave a broken download, and the ready update it replaced, for a whole day. */
  private retrySoon(): void {
    if (this.lastAutoAt === null || this.retries >= RETRIES) return;
    this.retries++;
    const every = this.deps.checkEveryMs ?? CHECK_EVERY_MS;
    this.lastAutoAt = Math.min(this.lastAutoAt, this.now() - every + RETRY_MS);
    this.scheduleAuto();
  }

  private unattendedAllowed(): boolean {
    return (
      !this.stopped &&
      this.updater !== null &&
      this.level === "automatic" &&
      this.reported &&
      this.readyVersion !== this.failedVersion &&
      !this.finishing &&
      !this.permission &&
      this.phase.kind === "ready" &&
      !this.pending &&
      !this.acting
    );
  }

  /** The unattended restart's minute timer runs only at `automatic` with a ready update. */
  private syncIdleTimer(): void {
    if (!this.unattendedAllowed()) {
      this.clear(this.idleTimer);
      this.idleTimer = null;
      return;
    }
    if (this.idleTimer !== null) return;
    this.idleTimer = this.timer(this.deps.idleCheckMs ?? IDLE_CHECK_MS, () => {
      this.idleTimer = null;
      void this.idleTick();
      this.syncIdleTimer();
    });
  }

  private away() {
    try {
      const seconds = this.deps.idleSeconds();
      return Number.isFinite(seconds) && seconds >= AWAY_SECONDS;
    } catch {
      return false;
    }
  }

  /** ADR-0162: a required version is ready and a level reported in this run allows installing it unasked. */
  private enforced(): boolean {
    return (
      this.updater !== null &&
      this.readyVersion !== null &&
      this.readyVersion === this.requiredVersion &&
      this.readyVersion !== this.failedVersion &&
      this.levelKnown &&
      this.level !== "off"
    );
  }

  /** `enforced`, with nothing else going on. */
  private forced(): boolean {
    return (
      this.enforced() &&
      !this.stopped &&
      !this.finishing &&
      !this.permission &&
      this.phase.kind === "ready" &&
      !this.pending &&
      !this.acting &&
      !blocksInstall(this.deps.daemon())
    );
  }

  /** Every status poll drives a required update's notice, waits and restart. */
  private tickRequired(running: number): void {
    if (!this.forced()) return;
    const before = JSON.stringify(this.schedule.view());
    const next = this.schedule.tick(this.now(), running);
    if (next === "notify") {
      const view = this.schedule.view();
      const later = view?.kind === "countdown" && view.canPostpone;
      this.deps.notify(
        "A required update is ready",
        `Tandem restarts in 5 minutes to install v${this.readyVersion}, once no session is running.${later ? " You can postpone it from the title bar or the Tandem menu." : ""}`,
      );
    }
    if (next === "due") void this.requiredDue();
    if (JSON.stringify(this.schedule.view()) !== before) this.deps.onChange();
  }

  /** "Later" on a required update holds off every restart nobody asked for. */
  private postponed(): boolean {
    return this.enforced() && this.schedule.view()?.kind === "postponed";
  }

  /** Whether a restart now would lose text; null when a sleep came meanwhile and the question is void. */
  private async askUnsent(): Promise<boolean | null> {
    const epoch = this.epoch;
    this.unattendedAsking = true;
    let unsent = false;
    try {
      unsent = (await this.deps.unsentWork?.()) ?? false;
    } catch {
      // A page that does not answer has nothing left to save.
    }
    this.unattendedAsking = false;
    return epoch === this.epoch ? unsent : null;
  }

  private async requiredDue(): Promise<void> {
    if (this.unattendedAsking) return;
    const unsent = await this.askUnsent();
    if (unsent === null || !this.forced() || this.postponed()) return;
    if (unsent) this.schedule.wait("unsent");
    else if (!this.schedule.clear(this.now())) return this.unattendedRestart("required");
    this.deps.onChange();
  }

  /** Away ≥ 30 min and the daemon holds without draining (nothing runs): restart into the update. */
  private async idleTick(): Promise<void> {
    const allowed = () => this.unattendedAllowed() && !this.postponed() && this.away();
    if (this.unattendedAsking || !allowed()) return;
    if ((await this.askUnsent()) !== false || !allowed()) return;
    await this.unattendedRestart("away");
  }

  /** Restarts only on an idle hold (never a drain) while `mode` still allows it. */
  private async unattendedRestart(mode: "away" | "required"): Promise<void> {
    const allowed = () => (mode === "away" ? this.unattendedAllowed() : this.forced()) && !this.postponed();
    const present = () => mode === "away" && !this.away();
    const daemon = this.deps.daemon();
    const owner = this.deps.owner();
    const epoch = this.epoch;
    if (blocksInstall(daemon) || !owner) return;
    if (daemon !== "ours") return this.run(this.restartAction, this.phase, null, owner, mode);
    this.unattendedAsking = true;
    // Review CR-01: the answer is handled inside its own turn of the chain, so a click that came meanwhile sends its
    // hold only after this one was released.
    const holdId = await this.serial(async () => {
      if (!allowed() || epoch !== this.epoch || owner !== this.deps.owner() || present()) return null;
      const answer = await this.askHold(false);
      if (!answer) await this.releaseLostHold();
      if (!this.idleHold(answer) || !allowed() || epoch !== this.epoch || owner !== this.deps.owner()) {
        if (answer?.holdId) await this.sendRelease(answer.holdId);
        if (mode === "required" && allowed())
          this.schedule.wait(answer?.blocked ? "runtime_update" : "sessions", answer?.running ?? 0);
        return null;
      }
      return answer.holdId;
    });
    this.unattendedAsking = false;
    if (!holdId) {
      if (mode === "required") this.deps.onChange();
      return;
    }
    if (
      !allowed() ||
      present() ||
      epoch !== this.epoch ||
      owner !== this.deps.owner() ||
      this.deps.daemon() !== "ours"
    )
      return this.releaseHold(holdId);
    if (mode === "required") this.schedule.interrupt();
    await this.run(this.restartAction, this.phase, holdId, owner, mode);
  }

  private completedDelivery() {
    return this.delivery;
  }

  private async downloaded(
    event: { version: string; downloadedFile: string },
    attempt: number,
  ): Promise<void> {
    if (this.stopped || this.phase.kind !== "downloading") return;
    const version = this.channelVersion(event?.version);
    if (!version || version !== this.phase.version) return this.fail(null);
    const prepare = this.updater?.prepareDownloaded;
    if (prepare) {
      this.set({ kind: "downloading", version, percent: 100 });
      try {
        await prepare.call(this.updater, { version, downloadedFile: event.downloadedFile });
      } catch {
        if (this.stopped || this.attempt !== attempt) return;
        this.notice = UPDATE_SENTENCES.macPrepareFailed;
        this.problem = { sentence: UPDATE_SENTENCES.macPrepareFailed, version };
        return this.set({ kind: "fallback", version, url: `${RELEASE_TAG_URL}${version}` });
      }
      if (this.stopped || this.attempt !== attempt || this.current().kind !== "downloading") return;
    }
    this.readyVersion = version;
    this.retries = 0;
    if (this.problem && version !== this.failedVersion) this.problem = null;
    this.set({ kind: "ready", version });
  }

  private fail(error: unknown): void {
    if (this.stopped) return;
    this.attempt++;
    this.delivery = undefined;
    const sentence = updateErrorSentence(error);
    if (this.source === "click") this.notice = sentence;
    // Unasked, only a download that fails is worth a word: there is an update and it did not arrive (ADR-0162).
    const version = versionOf(this.phase);
    if (version)
      this.problem = {
        sentence: sentence === UPDATE_SENTENCES.checkFailed ? UPDATE_SENTENCES.downloadFailed : sentence,
        version,
      };
    else if (this.source === "click") this.problem = { sentence };
    this.set({ kind: "idle" });
    if (version) this.retrySoon();
  }

  /** The phase now (read after an await: TypeScript's narrowing from before the await no longer holds). */
  private current(): Phase {
    return this.phase;
  }

  private set(phase: Phase): void {
    this.phase = phase;
    this.syncIdleTimer();
    this.deps.onChange();
  }

  private timer(ms: number, fn: () => void): TimerHandle {
    return (this.deps.setTimer ?? ((f: () => void, t: number) => setTimeout(f, t)))(fn, ms);
  }

  private clear(handle: TimerHandle | null): void {
    if (handle === null) return;
    (this.deps.clearTimer ?? ((h: TimerHandle) => clearTimeout(h as ReturnType<typeof setTimeout>)))(handle);
  }
}

export type AppUpdateMenuAction =
  | "check"
  | "restart"
  | "cancelWait"
  | "postpone"
  | "openRelease"
  | "moveToApplications";

export interface AppUpdateMenuItem {
  label: string;
  enabled: boolean;
  action?: AppUpdateMenuAction;
  url?: string;
}

const CHECK_LABEL = "Check for updates…";
const MOVE_LABEL = "Move Tandem to Applications to get automatic updates";

/** D-05, ADR-0046 § 5: from a disk image, a translocated copy or an unwritable folder outside Applications (IN-02). */
export function canMove(view: AppUpdateView): boolean {
  return (
    view.fallback === "dmg" ||
    view.fallback === "translocated" ||
    view.fallback === "unwritable_outside_applications"
  );
}

function updateAvailableLabel(view: AppUpdateView, version: string): string {
  return view.fallback === "deb"
    ? `Update available (v${version}): download the .deb, or use the AppImage, which updates itself`
    : `Update available (v${version})`;
}

export function waitingLabel(view: AppUpdateView): string {
  if (view.waitingFor === "runtime_update") return "Waiting for a runtime update to finish…";
  const n = view.running ?? 0;
  if (n === 1) return "Waiting for 1 session to finish…";
  return n > 1 ? `Waiting for ${n} sessions to finish…` : "Waiting for sessions to finish…";
}

function restartingLabel(view: AppUpdateView): string {
  return view.version ? `Restarting to update to v${view.version}…` : "Restarting…";
}

/** An open menu does not count down, so it names the time. */
function requiredLabel(schedule: RequiredScheduleView, clock: (at: number) => string): string {
  if (schedule.kind !== "waiting") return `Required update: Tandem restarts at ${clock(schedule.at)}`;
  if (schedule.waitingFor === "unsent") return "Required update: waiting for text you have not sent";
  if (schedule.waitingFor === "runtime_update")
    return "Required update: waiting for a runtime update to finish";
  const n = schedule.running;
  if (n === 1) return "Required update: waiting for 1 session to finish";
  return `Required update: waiting for ${n > 1 ? `${n} ` : ""}sessions to finish`;
}

const localClock = (at: number) => new Date(at).toLocaleTimeString([], { timeStyle: "short" });

/** The tray's and the Runtime menu's update lines, top to bottom (fixed sentences, versions, counts; no path). */
export function appUpdateMenuModel(view: AppUpdateView, clock = localClock): AppUpdateMenuItem[] {
  const items: AppUpdateMenuItem[] = [];
  if (view.notice) items.push({ label: view.notice, enabled: false });
  switch (view.phase) {
    case "checking":
      items.push({ label: "Checking for updates…", enabled: false });
      break;
    case "downloading":
      items.push({ label: `Downloading v${view.version}… ${view.percent ?? 0}%`, enabled: false });
      break;
    case "ready":
      // With no window open, this is the only place that shows it.
      if (view.schedule) items.push({ label: requiredLabel(view.schedule, clock), enabled: false });
      items.push({ label: `Restart to update to v${view.version}`, enabled: true, action: "restart" });
      if (view.schedule && view.schedule.kind !== "postponed" && view.schedule.canPostpone)
        items.push({ label: "Later", enabled: true, action: "postpone" });
      break;
    case "waiting":
      items.push({ label: waitingLabel(view), enabled: false });
      items.push({ label: "Cancel the restart", enabled: true, action: "cancelWait" });
      break;
    case "restarting":
      items.push({ label: restartingLabel(view), enabled: false });
      break;
    default:
      if (view.phase === "fallback" && view.version && view.url)
        items.push({
          label: updateAvailableLabel(view, view.version),
          enabled: true,
          action: "openRelease",
          url: view.url,
        });
      if (canMove(view)) items.push({ label: MOVE_LABEL, enabled: true, action: "moveToApplications" });
      items.push({ label: CHECK_LABEL, enabled: true, action: "check" });
  }
  return items;
}

export interface UpdateChannelMenu {
  label: "Update channel";
  items: { label: "Stable" | "Staging"; channel: UpdateChannel; checked: boolean; enabled: boolean }[];
}

/**
 * ADR-0109: the tray's and the Runtime menu's "Update channel" radio items, or null where the channel cannot change.
 * Disabled while an update is checked, downloaded, waiting or restarting (the controller refuses a switch then too).
 */
export function updateChannelMenu(view: AppUpdateView): UpdateChannelMenu | null {
  const current = view.channel;
  if (!current) return null;
  const enabled = view.phase === "idle" || view.phase === "fallback" || view.phase === "available";
  return {
    label: "Update channel",
    items: [
      { label: "Stable", channel: "stable", checked: current === "stable", enabled },
      { label: "Staging", channel: "staging", checked: current === "staging", enabled },
    ],
  };
}

/**
 * Review IN-01: whether the current view offers `action` (an enabled menu line; `openRelease` only for its own URL).
 * The main process runs an update action only then, whatever the tray or the onboarding page sent.
 */
export function offeredAction(view: AppUpdateView, action: AppUpdateMenuAction, url?: string): boolean {
  return appUpdateMenuModel(view).some(
    (item) => item.enabled && item.action === action && (action !== "openRelease" || item.url === url),
  );
}

/** The onboarding window's update line (undefined: nothing to show). */
export function onboardingUpdateView(view: AppUpdateView): OnboardingUpdate | undefined {
  switch (view.phase) {
    case "checking":
      return { kind: "progress", label: "Checking for updates…" };
    case "downloading":
      return { kind: "progress", label: `Downloading v${view.version}… ${view.percent ?? 0}%` };
    case "ready":
      return { kind: "ready", label: `Restart to update to v${view.version}` };
    case "waiting":
      return { kind: "waiting", label: waitingLabel(view) };
    case "restarting":
      // A sentence only, as in the tray: cancelling now would quit without installing.
      return { kind: "progress", label: restartingLabel(view) };
    case "fallback":
      if (view.version && view.url) {
        const link = { label: updateAvailableLabel(view, view.version), url: view.url };
        return canMove(view) ? { kind: "move", label: MOVE_LABEL, link } : { kind: "link", ...link };
      }
      break;
  }
  if (view.notice) return { kind: "error", label: view.notice };
  return canMove(view) ? { kind: "move", label: MOVE_LABEL } : undefined;
}
