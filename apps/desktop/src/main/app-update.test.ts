import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppUpdateController,
  type AppUpdateDeps,
  type AppUpdateView,
  appImageNameNotice,
  appImageUpdateNotice,
  appUpdateMenuModel,
  type DaemonKind,
  installFailureNotice,
  offeredAction,
  onboardingUpdateView,
  UPDATE_SENTENCES,
  type UpdateFallbackReason,
  type UpdaterLike,
  updateChannelMenu,
  updateErrorSentence,
} from "./app-update";
import { titleBarUpdate } from "./title-bar-update";

const RELEASE_URL = "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases/tag/v0.5.1";
const DOWNLOADED = "/Users/someone/Library/Caches/@ocwdesktop-updater/pending/OCW-v0.5.1-macos-arm64.zip";

/** electron-updater's surface, as the controller uses it. */
class FakeUpdater extends EventEmitter {
  available: string | null = "0.5.1";
  checkError: Error | null = null;
  downloadError: Error | null = null;
  /** Emit `update-downloaded` from `downloadUpdate` (as a cached or quick download does). */
  emitOnDownload = true;
  checkForUpdates = vi.fn(async () => {
    if (this.checkError) {
      this.emit("error", this.checkError);
      throw this.checkError;
    }
    if (!this.available) return { isUpdateAvailable: false, updateInfo: { version: "0.5.0" } };
    return { isUpdateAvailable: true, updateInfo: { version: this.available } };
  });
  downloadUpdate = vi.fn(async () => {
    if (this.downloadError) {
      this.emit("error", this.downloadError);
      throw this.downloadError;
    }
    this.emit("download-progress", { percent: 42.7 });
    if (this.emitOnDownload)
      this.emit("update-downloaded", { version: this.available, downloadedFile: DOWNLOADED });
    return [DOWNLOADED];
  });
  /** BaseUpdater's public `install`: true when the installer started (review WR-01). */
  install = vi.fn((_isSilent?: boolean, _isForceRunAfter?: boolean): boolean => true);
}

class FakeMacUpdater extends FakeUpdater {
  prepareDownloaded = vi.fn(async (_info: { version: string; downloadedFile: string }) => undefined);
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** Hold ids as the daemon mints them (review CR-01). */
const HOLD_A = "0a0a0a0a-0000-4000-8000-00000000000a";
const HOLD_B = "0b0b0b0b-0000-4000-8000-00000000000b";

/** A promise resolved from outside, for a control request still in flight. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

interface Harness {
  controller: AppUpdateController;
  updater: FakeUpdater;
  hold: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
  holdState: ReturnType<typeof vi.fn>;
  relaunch: ReturnType<typeof vi.fn>;
  recordFailure: ReturnType<typeof vi.fn>;
  quit: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
  onChange: ReturnType<typeof vi.fn>;
  daemon: { kind: DaemonKind; owner: string | null };
  shutdown: ReturnType<typeof vi.fn>;
  idle: { seconds: number };
}

function harness(over: Partial<AppUpdateDeps> & { updater?: FakeUpdater | null } = {}): Harness {
  const updater = over.updater === undefined ? new FakeUpdater() : over.updater;
  const daemon = { kind: "ours" as DaemonKind, owner: "installation-1:instance-1" as string | null };
  const shutdown = vi.fn(async (_id: string | null, valid: () => boolean) => valid());
  const idle = { seconds: 0 };
  const hold = vi.fn(
    async (_drain: boolean): Promise<unknown> => ({ held: true, state: "held", running: 0, holdId: HOLD_A }),
  );
  const release = vi.fn(async (_holdId: string): Promise<unknown> => ({ released: true }));
  const holdState = vi.fn(async (): Promise<unknown> => ({ state: "idle", running: 0 }));
  const quit = vi.fn();
  const relaunch = vi.fn();
  const recordFailure = vi.fn();
  const notify = vi.fn();
  const onChange = vi.fn();
  const controller = new AppUpdateController({
    updater: updater as unknown as UpdaterLike | null,
    fallback: null,
    installAllowed: true,
    currentVersion: "0.5.0",
    hold,
    release,
    holdState,
    daemon: () => daemon.kind,
    owner: () => daemon.owner,
    shutdown,
    quit,
    relaunch,
    recordFailure,
    idleSeconds: () => idle.seconds,
    notify,
    onChange,
    ...over,
  } as AppUpdateDeps);
  return {
    controller,
    shutdown,
    updater: (updater ?? new FakeUpdater()) as FakeUpdater,
    hold: (over.hold as typeof hold) ?? hold,
    release: (over.release as typeof release) ?? release,
    holdState: (over.holdState as typeof holdState) ?? holdState,
    relaunch,
    recordFailure,
    quit,
    notify,
    onChange,
    daemon,
    idle,
  };
}

const labels = (c: AppUpdateController) => appUpdateMenuModel(c.view()).map((i) => i.label);

let h: Harness;
afterEach(() => {
  h?.controller.stop();
  vi.useRealTimers();
});

describe("click to restart (07.13.1 D-07, Pitfall 3)", () => {
  beforeEach(() => {
    h = harness();
    h.controller.start();
  });

  it("checks, downloads, offers the restart, holds, quits once, and installs only from the quit event", async () => {
    await h.controller.check("click");
    await flush();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(h.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(h.controller.view().phase).toBe("ready");
    expect(labels(h.controller)).toContain("Restart to update to v0.5.1");

    await h.controller.restart();
    await flush();
    expect(h.hold).toHaveBeenCalledTimes(1);
    expect(h.hold).toHaveBeenCalledWith(true);
    expect(h.quit).toHaveBeenCalledTimes(1);
    expect(h.hold.mock.invocationCallOrder[0]).toBeLessThan(h.quit.mock.invocationCallOrder[0] as number);
    expect(h.updater.install).not.toHaveBeenCalled();

    await h.controller.prepareQuit();
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledTimes(1);
    expect(h.updater.install).toHaveBeenCalledWith(true, true);
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledTimes(1);
  });

  it.each(["paused", "external", "stopped"] as const)(
    "with the daemon %s it quits without asking for a hold",
    async (kind) => {
      await h.controller.check("click");
      await flush();
      h.daemon.kind = kind;
      await h.controller.restart();
      await flush();
      expect(h.hold).not.toHaveBeenCalled();
      expect(h.quit).toHaveBeenCalledTimes(1);
      await h.controller.prepareQuit();
      h.controller.onQuit();
      expect(h.updater.install).toHaveBeenCalledWith(true, true);
    },
  );

  // Review WR-03: the installer (NSIS) or the swap (macOS) replaces the install folder; a daemon the person started by
  // hand from it would be killed mid-turn, so the update waits until it is stopped.
  it("refuses the restart while a daemon started by hand runs from the install folder", async () => {
    await h.controller.check("click");
    await flush();
    h.daemon.kind = "external_install";
    await h.controller.restart();
    await flush();
    expect(h.hold).not.toHaveBeenCalled();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.controller.view()).toMatchObject({ phase: "ready", notice: UPDATE_SENTENCES.externalRuntime });
    expect(labels(h.controller)).toEqual([UPDATE_SENTENCES.externalRuntime, "Restart to update to v0.5.1"]);
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
  });

  it("lets a click update when the runtime does not answer, once the proof finds none running", async () => {
    await h.controller.check("click");
    await flush();
    h.daemon.kind = "unanswered";
    await h.controller.restart();
    await flush();
    expect(h.hold).not.toHaveBeenCalled();
    expect(h.quit).toHaveBeenCalledTimes(1);
    expect(await h.controller.prepareQuit()).toBe(true);
    expect(h.shutdown).toHaveBeenCalledExactlyOnceWith(null, expect.any(Function), false);
    h.daemon.kind = "stopped";
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledExactlyOnceWith(true, true);
  });

  it("says that the runtime does not answer, and offers the download, when the proof fails", async () => {
    await h.controller.check("click");
    await flush();
    h.daemon.kind = "unanswered";
    h.shutdown.mockResolvedValue(false);
    await h.controller.restart();
    expect(await h.controller.prepareQuit()).toBe(false);
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
    expect(labels(h.controller)).toEqual([UPDATE_SENTENCES.runtimeUnproven, "Restart to update to v0.5.1"]);
    expect(titleBarUpdate(h.controller.view())).toMatchObject({
      detail: UPDATE_SENTENCES.runtimeUnproven,
      primary: { action: "restart" },
      secondary: { action: "openRelease" },
    });
  });

  it.each([
    ["changing", "installation-1:instance-1", UPDATE_SENTENCES.runtimeChanging],
    ["unanswered", null, UPDATE_SENTENCES.runtimeUnproven],
  ] as const)("never blames a runtime started by hand (%s, owner %s)", async (kind, owner, sentence) => {
    await h.controller.check("click");
    await flush();
    h.daemon.kind = kind;
    h.daemon.owner = owner;
    await h.controller.restart();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.controller.view()).toMatchObject({ phase: "ready", notice: sentence });
  });

  it("moves the app only when no runtime can be running", async () => {
    h.daemon.kind = "unanswered";
    const move = vi.fn();
    await h.controller.holdThen(move);
    expect(move).not.toHaveBeenCalled();
    expect(h.controller.view().notice).toBe(UPDATE_SENTENCES.runtimeUnproven);
  });

  it.each(["changing", "unanswered"] as const)(
    "never installs on a normal quit while the runtime is %s",
    async (kind) => {
      h.controller.onDaemonStatus(status("automatic"));
      await flush();
      h.daemon.kind = kind;
      expect(await h.controller.prepareQuit()).toBe(false);
      h.controller.onQuit();
      expect(h.shutdown).not.toHaveBeenCalled();
      expect(h.updater.install).not.toHaveBeenCalled();
    },
  );

  it("never installs on a normal quit at automatic while such a daemon runs", async () => {
    h.controller.onDaemonStatus(status("automatic"));
    await flush();
    h.daemon.kind = "external_install";
    await h.controller.prepareQuit();
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
    expect(h.recordFailure).not.toHaveBeenCalled();
    h.daemon.kind = "external";
    await h.controller.prepareQuit();
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledWith(true, false);
  });

  it("never quits when the hold is not held", async () => {
    h.hold.mockResolvedValue({ held: false, state: "draining", running: 1 });
    await h.controller.check("click");
    await flush();
    await h.controller.restart();
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
  });

  it("a hold answer it cannot read is treated as an unreachable runtime", async () => {
    h.hold.mockResolvedValue({ held: "yes", path: "/Users/someone" });
    await h.controller.check("click");
    await flush();
    await h.controller.restart();
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.controller.view().phase).toBe("ready");
    expect(h.controller.view().notice).toBe(UPDATE_SENTENCES.runtimeUnreachable);
  });

  // Review WR-01: an install that does not start must not leave the person with a closed app and no word.
  it("an install that does not start on a restart relaunches the app and records the failure once", async () => {
    h.updater.install.mockReturnValue(false);
    await h.controller.check("click");
    await flush();
    await h.controller.restart();
    await flush();
    await h.controller.prepareQuit();
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledWith(true, true);
    expect(h.relaunch).toHaveBeenCalledTimes(1);
    expect(h.recordFailure).toHaveBeenCalledTimes(1);
    expect(h.recordFailure).toHaveBeenCalledWith("0.5.1");
    h.controller.onQuit();
    expect(h.relaunch).toHaveBeenCalledTimes(1);
  });

  it("a normal quit at automatic whose install throws stays quit and records the failure", async () => {
    h.updater.install.mockImplementation(() => {
      throw new Error("EACCES /opt/OCW.AppImage");
    });
    h.controller.onDaemonStatus(status("automatic"));
    await flush();
    expect(h.controller.view().phase).toBe("ready");
    await h.controller.prepareQuit();
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledWith(true, false);
    expect(h.relaunch).not.toHaveBeenCalled();
    expect(h.recordFailure).toHaveBeenCalledWith("0.5.1");
  });

  it("an install that starts neither relaunches nor records anything", async () => {
    await h.controller.check("click");
    await flush();
    await h.controller.restart();
    await flush();
    await h.controller.prepareQuit();
    h.controller.onQuit();
    expect(h.relaunch).not.toHaveBeenCalled();
    expect(h.recordFailure).not.toHaveBeenCalled();
  });

  it("nothing installs on quit before an update is ready", () => {
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
  });
});

describe("quit authorization", () => {
  beforeEach(async () => {
    h = harness();
    h.controller.start();
    await h.controller.check("click");
    await flush();
  });

  it("requires a confirmed stop and consumes one quit authorization", async () => {
    await h.controller.restart();
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
    expect(await h.controller.prepareQuit()).toBe(true);
    expect(h.shutdown).toHaveBeenCalledWith(HOLD_A, expect.any(Function), false);
    expect(await h.controller.prepareQuit()).toBe(false);
    expect(h.updater.install).not.toHaveBeenCalled();
    h.controller.stop();
    h.controller.onQuit();
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledExactlyOnceWith(true, true);
  });
  it.each(["declined", "timeout", "changed", "wake"] as const)(
    "returns to working state and releases only its hold on %s",
    async (reason) => {
      await h.controller.restart();
      if (reason === "declined") h.shutdown.mockResolvedValue(false);
      if (reason === "timeout") h.shutdown.mockRejectedValue(new Error("timeout"));
      if (reason === "changed") h.daemon.owner = "installation-2:instance-1";
      if (reason === "wake")
        h.shutdown.mockImplementationOnce(async (_id: string, valid: () => boolean) => {
          h.controller.interrupt();
          expect(valid()).toBe(false);
          return true;
        });
      expect(await h.controller.prepareQuit()).toBe(false);
      await flush();
      expect(h.controller.view().phase).toBe("ready");
      expect(h.release).toHaveBeenCalledExactlyOnceWith(HOLD_A);
      if (reason === "changed") expect(h.shutdown).not.toHaveBeenCalled();
      h.controller.onQuit();
      expect(h.updater.install).not.toHaveBeenCalled();
      expect(h.relaunch).not.toHaveBeenCalled();
    },
  );
  it.each(["instance", "generation", "wake"] as const)(
    "rejects a hold answer from before a change in %s",
    async (change) => {
      const pending = deferred<unknown>();
      h.hold.mockReturnValueOnce(pending.promise);
      const started = h.controller.restart();
      await flush();
      if (change === "wake") h.controller.interrupt();
      else h.daemon.owner = change === "instance" ? "installation-1:instance-2" : "installation-2:instance-1";
      pending.resolve({ held: true, state: "held", running: 0, holdId: HOLD_A });
      await started;
      await flush();
      expect(h.quit).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledExactlyOnceWith(HOLD_A);
      expect(h.controller.view().phase).toBe("ready");
    },
  );
  it.each([{ running: 1 }, { state: "draining" }, { blocked: "runtime_update" }])(
    "never proceeds on a conflicting held response %o",
    async (change) => {
      h.hold.mockResolvedValue({ held: true, state: "held", running: 0, holdId: HOLD_A, ...change });
      await h.controller.restart();
      expect(h.quit).not.toHaveBeenCalled();
      await flush();
      expect(h.release).toHaveBeenCalledExactlyOnceWith(HOLD_A);
    },
  );
  it("rejects a held status with active sessions and refuses a stale generation", async () => {
    h.hold.mockResolvedValueOnce({ held: false, state: "draining", running: 1, holdId: HOLD_A });
    await h.controller.restart();
    h.controller.onDaemonStatus(status("notify", { state: "held", running: 1, holdId: HOLD_A }));
    expect(h.quit).not.toHaveBeenCalled();
    h.daemon.owner = "installation-2:instance-1";
    h.controller.onDaemonStatus(status("notify", { state: "held", running: 0, holdId: HOLD_A }));
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledExactlyOnceWith(HOLD_A);
  });
  it("does not drain or cut a busy turn on ordinary automatic quit", async () => {
    h.controller.onDaemonStatus(status("automatic"));
    h.hold.mockResolvedValueOnce({ held: false, state: "idle", running: 1 });
    expect(await h.controller.prepareQuit()).toBe(false);
    expect(h.hold).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.shutdown).not.toHaveBeenCalled();
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
  });
  it("requires fresh status after a missed poll for unattended installation", async () => {
    h.controller.onDaemonStatus(status("automatic"));
    h.controller.onDaemonStatus({ reported: false, level: null });
    expect(await h.controller.prepareQuit()).toBe(false);
    expect(h.shutdown).not.toHaveBeenCalled();
  });
  it("refuses a changed staged selection before stopping the runtime", async () => {
    const selected = vi.fn(() => true);
    Object.assign(h.updater, { readyForInstall: selected });
    await h.controller.restart();
    selected.mockReturnValue(false);
    expect(await h.controller.prepareQuit()).toBe(false);
    expect(h.shutdown).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledExactlyOnceWith(HOLD_A);
    expect(h.controller.view().phase).toBe("idle");
    expect(h.updater.install).not.toHaveBeenCalled();
  });

  it("recovers the previous app if the installation becomes unavailable after a stop", async () => {
    await h.controller.restart();
    expect(await h.controller.prepareQuit()).toBe(true);
    h.daemon.kind = "external_install";
    h.controller.onQuit();
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
    expect(h.relaunch).toHaveBeenCalledTimes(1);
    expect(h.recordFailure).toHaveBeenCalledExactlyOnceWith("0.5.1");
  });

  it("records an install failure even if relaunch also fails", async () => {
    h.relaunch.mockImplementation(() => {
      throw new Error("unavailable");
    });
    h.updater.install.mockReturnValue(false);
    await h.controller.restart();
    expect(await h.controller.prepareQuit()).toBe(true);
    h.controller.onQuit();
    h.controller.onQuit();
    expect(h.relaunch).toHaveBeenCalledTimes(1);
    expect(h.recordFailure).toHaveBeenCalledExactlyOnceWith("0.5.1");
  });
});
describe("install allowed only outside the test feed", () => {
  it("with installAllowed false, onQuit never calls the installer", async () => {
    h = harness({ installAllowed: false });
    h.controller.start();
    await h.controller.check("click");
    await flush();
    await h.controller.restart();
    await flush();
    expect(h.quit).toHaveBeenCalledTimes(1);
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
  });
});

describe("download ownership", () => {
  it("drops a preparation that completes after a sleep boundary", async () => {
    const mac = new FakeMacUpdater();
    const pending = deferred<undefined>();
    mac.prepareDownloaded.mockImplementationOnce(() => pending.promise);
    h = harness({ updater: mac });
    h.controller.start();
    await h.controller.check("click");
    h.controller.interrupt();
    pending.resolve(undefined);
    await flush();
    expect(h.controller.view().phase).toBe("idle");
    expect(await h.controller.prepareQuit()).toBe(false);
    h.controller.onQuit();
    expect(mac.install).not.toHaveBeenCalled();
  });

  it("ignores stale preparation across a failed download and retry of the same version", async () => {
    const mac = new FakeMacUpdater();
    const stale = deferred<undefined>();
    mac.prepareDownloaded.mockImplementationOnce(() => stale.promise);
    h = harness({ updater: mac });
    h.controller.start();
    await h.controller.check("click");
    await flush();
    mac.emit("error", new Error("incomplete"));
    mac.emitOnDownload = false;
    await h.controller.check("click");
    stale.resolve(undefined);
    await flush();
    expect(h.controller.view().phase).not.toBe("ready");
    await h.controller.restart();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.updater.install).not.toHaveBeenCalled();
  });

  it("rejects a completed notification when its downloader subsequently fails", async () => {
    h = harness();
    h.controller.start();
    h.updater.downloadUpdate.mockImplementationOnce(async () => {
      h.updater.emit("update-downloaded", { version: "0.5.1", downloadedFile: DOWNLOADED });
      throw new Error("incomplete");
    });
    await h.controller.check("click");
    await flush();
    expect(h.controller.view().phase).toBe("idle");
    await h.controller.restart();
    expect(h.quit).not.toHaveBeenCalled();
  });

  it("rejects a different downloader result before staging", async () => {
    const mac = new FakeMacUpdater();
    h = harness({ updater: mac });
    h.controller.start();
    mac.downloadUpdate.mockImplementationOnce(async () => {
      mac.emit("update-downloaded", { version: "0.5.1", downloadedFile: DOWNLOADED });
      return [`${DOWNLOADED}.partial`];
    });
    await h.controller.check("click");
    await flush();
    expect(h.controller.view().phase).toBe("idle");
    expect(mac.prepareDownloaded).not.toHaveBeenCalled();
  });
});

describe("the macOS prepare step (D-05)", () => {
  it("offers the restart only after prepareDownloaded resolved, with the downloaded file and version", async () => {
    const mac = new FakeMacUpdater();
    let finish: () => void = () => undefined;
    mac.prepareDownloaded.mockImplementation(
      () => new Promise<undefined>((r) => (finish = () => r(undefined))),
    );
    h = harness({ updater: mac });
    h.controller.start();
    await h.controller.check("click");
    await flush();
    expect(mac.prepareDownloaded).toHaveBeenCalledWith({ version: "0.5.1", downloadedFile: DOWNLOADED });
    expect(h.controller.view().phase).not.toBe("ready");
    finish();
    await flush();
    expect(h.controller.view().phase).toBe("ready");
  });

  it("a prepare failure falls back to the release page with a fixed sentence", async () => {
    const mac = new FakeMacUpdater();
    mac.prepareDownloaded.mockRejectedValue(new Error(`codesign failed for ${DOWNLOADED}`));
    h = harness({ updater: mac });
    h.controller.start();
    await h.controller.check("click");
    await flush();
    const view = h.controller.view();
    expect(view.phase).toBe("fallback");
    expect(view.url).toBe(RELEASE_URL);
    expect(view.notice).toBe(UPDATE_SENTENCES.macPrepareFailed);
    expect(UPDATE_SENTENCES.macPrepareFailed).toMatch(/could not be prepared/);
    const menu = appUpdateMenuModel(view);
    expect(menu).toContainEqual({
      label: "Update available (v0.5.1)",
      enabled: true,
      action: "openRelease",
      url: RELEASE_URL,
    });
    expect(JSON.stringify(menu)).not.toContain("codesign");
    expect(JSON.stringify(onboardingUpdateView(view))).not.toContain("Users");
    await h.controller.restart();
    expect(h.quit).not.toHaveBeenCalled();
    h.controller.onQuit();
    expect(mac.install).not.toHaveBeenCalled();
  });
});

describe("errors become fixed sentences", () => {
  it("a failed click check leaves the check-failed sentence and never the error text", async () => {
    h = harness();
    h.updater.checkError = Object.assign(new Error("getaddrinfo ENOTFOUND github.com /Users/someone"), {
      code: "ENOTFOUND",
    });
    h.controller.start();
    await expect(h.controller.check("click")).resolves.toBeUndefined();
    await flush();
    expect(h.controller.view().notice).toBe(UPDATE_SENTENCES.checkFailed);
    expect(JSON.stringify(appUpdateMenuModel(h.controller.view()))).not.toContain("ENOTFOUND");
  });
});

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const status = (level: "automatic" | "notify" | "off" | null, appUpdate: unknown = null) =>
  ({ reported: true, level, appUpdate }) as Parameters<AppUpdateController["onDaemonStatus"]>[0];

describe("levels and the schedule (D-08)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("no automatic check before the first reported status, then one every checkEveryMs", async () => {
    h = harness();
    h.updater.available = null;
    h.controller.start();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.updater.checkForUpdates).not.toHaveBeenCalled();
    h.controller.onDaemonStatus(status("notify"));
    await flush();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    h.controller.onDaemonStatus(status("notify"));
    await vi.advanceTimersByTimeAsync(DAY - 1_000);
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(3);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("without any status the first check runs after firstCheckFallbackMs, at notify", async () => {
    h = harness();
    h.controller.start();
    await vi.advanceTimersByTimeAsync(MIN - 1);
    expect(h.updater.checkForUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(h.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
  });

  // ADR-0162 amends D-08: `off` looks once a day so the title bar can say so; it never downloads by itself.
  it("off never downloads by itself, and a click still checks and downloads", async () => {
    h = harness();
    h.controller.start();
    h.controller.onDaemonStatus(status("off"));
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(4);
    expect(h.updater.downloadUpdate).not.toHaveBeenCalled();
    await h.controller.check("click");
    await flush();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(5);
    expect(h.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(h.controller.view().phase).toBe("ready");
  });

  it.each(["automatic", "notify"] as const)("%s downloads after an automatic check", async (level) => {
    h = harness();
    h.controller.start();
    h.controller.onDaemonStatus(status(level));
    await flush();
    expect(h.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(h.controller.view().phase).toBe("ready");
  });

  it("an unknown level counts as notify", async () => {
    h = harness();
    h.controller.start();
    h.controller.onDaemonStatus(status(null));
    await flush();
    expect(h.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    h.controller.onQuit();
    expect(h.updater.install).not.toHaveBeenCalled();
  });

  it("level changes keep one daily check and never drop a ready update", async () => {
    h = harness();
    h.updater.available = null;
    h.controller.start();
    h.controller.onDaemonStatus(status("notify"));
    await flush();
    h.controller.onDaemonStatus(status("off"));
    await vi.advanceTimersByTimeAsync(2 * DAY);
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(3);
    h.controller.onDaemonStatus(status("automatic"));
    await flush();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(3);
    h.updater.available = "0.5.1";
    await vi.advanceTimersByTimeAsync(DAY);
    expect(h.controller.view().phase).toBe("ready");
    h.controller.onDaemonStatus(status("off"));
    expect(h.controller.view().phase).toBe("ready");
  });

  it("an automatic failure returns to idle silently; a click failure leaves a sentence until the next check", async () => {
    h = harness();
    h.updater.checkError = Object.assign(new Error("sha512 checksum mismatch, expected a, got b"), {
      code: "ERR_CHECKSUM_MISMATCH",
    });
    h.controller.start();
    h.controller.onDaemonStatus(status("notify"));
    await flush();
    expect(h.controller.view()).toMatchObject({ phase: "idle", notice: null });
    await h.controller.check("click");
    expect(h.controller.view()).toMatchObject({ phase: "idle", notice: UPDATE_SENTENCES.checksumMismatch });
    expect(appUpdateMenuModel(h.controller.view())[0]).toEqual({
      label: UPDATE_SENTENCES.checksumMismatch,
      enabled: false,
    });
    h.updater.checkError = null;
    h.updater.available = null;
    await h.controller.check("click");
    expect(h.controller.view().notice).toBeNull();
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]?.[0]).toBe(UPDATE_SENTENCES.upToDate);
  });

  it("a download failure after a click becomes a sentence", async () => {
    h = harness();
    h.updater.downloadError = Object.assign(new Error("Cannot find latest-mac.yml"), {
      code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
    });
    h.controller.start();
    await h.controller.check("click");
    await flush();
    expect(h.controller.view()).toMatchObject({ phase: "idle", notice: UPDATE_SENTENCES.noUpdateFile });
  });
});

describe("install on quit by level (D-08)", () => {
  it.each([
    ["automatic", [true, false]],
    ["notify", null],
    ["off", null],
  ] as const)("at %s a normal quit with a ready update installs %j", async (level, args) => {
    h = harness();
    h.controller.start();
    h.controller.onDaemonStatus(status(level));
    await h.controller.check("click");
    await flush();
    expect(h.controller.view().phase).toBe("ready");
    await h.controller.prepareQuit();
    h.controller.onQuit();
    if (args) {
      expect(h.shutdown).toHaveBeenCalledWith(HOLD_A, expect.any(Function), true);
      expect(h.updater.install).toHaveBeenCalledWith(...args);
    } else expect(h.updater.install).not.toHaveBeenCalled();
  });
});

describe("the unattended restart (automatic only, D-08)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  async function readyAt(level: "automatic" | "notify") {
    h = harness();
    h.controller.start();
    h.controller.onDaemonStatus(status(level));
    await flush();
    expect(h.controller.view().phase).toBe("ready");
  }

  it("asks hold(false) only after 30 min of system idle, then quits and installs silently", async () => {
    await readyAt("automatic");
    h.idle.seconds = 1799;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(h.hold).not.toHaveBeenCalled();
    h.idle.seconds = 1800;
    await vi.advanceTimersByTimeAsync(MIN);
    expect(h.hold).toHaveBeenCalledTimes(1);
    expect(h.hold).toHaveBeenCalledWith(false);
    expect(h.quit).toHaveBeenCalledTimes(1);
    await h.controller.prepareQuit();
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledWith(true, true);
  });

  it("releases the unattended hold if the person returns before the reply", async () => {
    await readyAt("automatic");
    h.idle.seconds = 1800;
    const waiting = deferred<unknown>();
    h.hold.mockReturnValueOnce(waiting.promise);
    await vi.advanceTimersByTimeAsync(MIN);
    h.idle.seconds = 0;
    waiting.resolve({ held: true, state: "held", running: 0, holdId: HOLD_A });
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledExactlyOnceWith(HOLD_A);
    expect(h.controller.view().phase).toBe("ready");
  });

  it("a not-held answer changes nothing and retries a minute later, never with drain", async () => {
    await readyAt("automatic");
    h.hold.mockResolvedValue({ held: false, state: "idle", running: 1 });
    h.idle.seconds = 4000;
    await vi.advanceTimersByTimeAsync(MIN);
    expect(h.hold).toHaveBeenCalledTimes(1);
    expect(h.controller.view().phase).toBe("ready");
    expect(labels(h.controller)).toEqual(["Restart to update to v0.5.1"]);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(h.hold).toHaveBeenCalledTimes(2);
    expect(h.hold.mock.calls.every((c) => c[0] === false)).toBe(true);
    expect(h.quit).not.toHaveBeenCalled();
  });

  it.each(["external_install", "changing", "unanswered"] as const)(
    "never while the runtime is %s (review WR-03)",
    async (kind) => {
      await readyAt("automatic");
      h.daemon.kind = kind;
      h.idle.seconds = 7200;
      await vi.advanceTimersByTimeAsync(5 * MIN);
      expect(h.hold).not.toHaveBeenCalled();
      expect(h.quit).not.toHaveBeenCalled();
    },
  );

  it("never at notify, even when the person is away", async () => {
    await readyAt("notify");
    h.idle.seconds = 7200;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(h.hold).not.toHaveBeenCalled();
    expect(h.quit).not.toHaveBeenCalled();
  });
});

describe("waiting for the daemon (D-07, D-09)", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    h = harness();
    h.controller.start();
    await h.controller.check("click");
    await flush();
    h.hold.mockResolvedValue({ held: false, state: "draining", running: 2, holdId: HOLD_A });
  });

  it("shows the running sessions, follows the status, and quits once the daemon says held", async () => {
    await h.controller.restart();
    expect(labels(h.controller)).toEqual(["Waiting for 2 sessions to finish…", "Cancel the restart"]);
    expect(appUpdateMenuModel(h.controller.view())[1]).toEqual({
      label: "Cancel the restart",
      enabled: true,
      action: "cancelWait",
    });
    h.controller.onDaemonStatus(status("notify", { state: "draining", running: 1, holdId: HOLD_A }));
    expect(labels(h.controller)[0]).toBe("Waiting for 1 session to finish…");
    expect(h.quit).not.toHaveBeenCalled();
    h.controller.onDaemonStatus(status("notify", { state: "held", running: 0, holdId: HOLD_A }));
    await flush();
    expect(h.quit).toHaveBeenCalledTimes(1);
    await h.controller.prepareQuit();
    h.controller.onQuit();
    expect(h.updater.install).toHaveBeenCalledWith(true, true);
  });

  it("a timed-out drain goes back to Restart to update with the fixed sentence", async () => {
    await h.controller.restart();
    await vi.advanceTimersByTimeAsync(11_000);
    h.controller.onDaemonStatus(status("notify", { state: "idle", running: 2, lastEnd: "timed_out" }));
    expect(h.controller.view().phase).toBe("ready");
    expect(labels(h.controller)).toEqual([UPDATE_SENTENCES.holdTimedOut, "Restart to update to v0.5.1"]);
    expect(h.quit).not.toHaveBeenCalled();
  });

  it("gives up after 31 minutes by itself and releases the gates", async () => {
    await h.controller.restart();
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(HOLD_A);
    expect(h.controller.view()).toMatchObject({ phase: "ready", notice: UPDATE_SENTENCES.holdTimedOut });
    expect(h.quit).not.toHaveBeenCalled();
  });

  it("Cancel the restart releases once and goes back to ready", async () => {
    await h.controller.restart();
    h.controller.cancelWait();
    await flush();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(HOLD_A);
    expect(labels(h.controller)).toEqual(["Restart to update to v0.5.1"]);
    h.controller.onDaemonStatus(status("notify", { state: "held", running: 0, holdId: HOLD_A }));
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it("a runtime update blocks: says so and asks again at most every 10 s while the daemon is idle", async () => {
    h.hold.mockResolvedValue({ held: false, state: "idle", running: 0, blocked: "runtime_update" });
    await h.controller.restart();
    expect(labels(h.controller)).toEqual(["Waiting for a runtime update to finish…", "Cancel the restart"]);
    await vi.advanceTimersByTimeAsync(1_000);
    h.controller.onDaemonStatus(status("notify", { state: "idle", running: 0 }));
    await flush();
    expect(h.hold).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_000);
    h.hold.mockResolvedValue({ held: true, state: "held", running: 0, holdId: HOLD_B });
    h.controller.onDaemonStatus(status("notify", { state: "idle", running: 0 }));
    await flush();
    expect(h.hold).toHaveBeenCalledTimes(2);
    expect(h.hold.mock.calls.every((c) => c[0] === true)).toBe(true);
    expect(h.quit).toHaveBeenCalledTimes(1);
  });

  it("a hold that throws goes back to ready with the runtime-unreachable sentence and reopens the gates", async () => {
    h.hold.mockRejectedValue(new Error("connect ENOENT /Users/someone/.ocw/runtime.sock"));
    // The request may still have reached the daemon: the hold that is on there is released by its id.
    h.holdState.mockResolvedValue({ state: "draining", running: 1, holdId: HOLD_B });
    await h.controller.restart();
    expect(h.controller.view()).toMatchObject({
      phase: "ready",
      notice: UPDATE_SENTENCES.runtimeUnreachable,
    });
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(HOLD_B);
    expect(JSON.stringify(appUpdateMenuModel(h.controller.view()))).not.toContain("ENOENT");
  });

  it("an action that throws returns to its previous phase and never escapes", async () => {
    h.hold.mockResolvedValue({ held: true, state: "held", running: 0, holdId: HOLD_A });
    await expect(
      h.controller.holdThen(async () => {
        throw new Error("mover failed");
      }),
    ).resolves.toBeUndefined();
    expect(h.controller.view().phase).toBe("ready");
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(HOLD_A);
  });
});

// Review CR-01: a hold has an owner (its id), the control requests go one at a time, and only a `held` status or
// answer for this wait's own hold lets the app quit.
describe("hold ownership and ordering (review CR-01)", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    h = harness();
    h.controller.start();
    await h.controller.check("click");
    await flush();
  });

  it("a held answer without an id (somebody else's hold) never quits", async () => {
    h.hold.mockResolvedValue({ held: true, state: "held", running: 0 });
    await h.controller.restart();
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.controller.view().phase).toBe("waiting");
    h.controller.onDaemonStatus(status("notify", { state: "held", running: 0, holdId: HOLD_B }));
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
  });

  it("a stale held status from a cancelled wait never quits the next wait", async () => {
    h.hold.mockResolvedValueOnce({ held: false, state: "draining", running: 1, holdId: HOLD_A });
    await h.controller.restart();
    h.controller.cancelWait();
    await flush();
    expect(h.release).toHaveBeenCalledWith(HOLD_A);
    const second = deferred<unknown>();
    h.hold.mockReturnValueOnce(second.promise);
    void h.controller.restart();
    await flush();
    // The poll read before the cancel arrives now: it names the cancelled hold.
    h.controller.onDaemonStatus(status("notify", { state: "held", running: 0, holdId: HOLD_A }));
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
    second.resolve({ held: false, state: "draining", running: 1, holdId: HOLD_B });
    await flush();
    h.controller.onDaemonStatus(status("notify", { state: "held", running: 0, holdId: HOLD_A }));
    await flush();
    expect(h.quit).not.toHaveBeenCalled();
    h.controller.onDaemonStatus(status("notify", { state: "held", running: 0, holdId: HOLD_B }));
    await flush();
    expect(h.quit).toHaveBeenCalledTimes(1);
  });

  it("never sends a queued request to a replacement owner", async () => {
    h.hold.mockResolvedValueOnce({ held: false, state: "draining", running: 1, holdId: HOLD_A });
    await h.controller.restart();
    const released = deferred<unknown>();
    h.release.mockReturnValueOnce(released.promise);
    h.controller.cancelWait();
    const next = h.controller.restart();
    h.daemon.owner = "installation-1:instance-2";
    released.resolve({ released: true });
    await next;
    expect(h.hold).toHaveBeenCalledTimes(1);
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.controller.view().phase).toBe("ready");
  });

  it("the next hold is sent only once the previous release has settled", async () => {
    h.hold.mockResolvedValueOnce({ held: false, state: "draining", running: 1, holdId: HOLD_A });
    await h.controller.restart();
    const released = deferred<unknown>();
    h.release.mockReturnValueOnce(released.promise);
    h.controller.cancelWait();
    void h.controller.restart();
    await flush();
    expect(h.release).toHaveBeenCalledWith(HOLD_A);
    expect(h.hold).toHaveBeenCalledTimes(1);
    released.resolve({ released: true });
    await flush();
    expect(h.hold).toHaveBeenCalledTimes(2);
    expect(h.quit).toHaveBeenCalledTimes(1);
  });

  it("a hold answered after its wait was cancelled is released by its id, and nothing quits", async () => {
    const answer = deferred<unknown>();
    h.hold.mockReturnValueOnce(answer.promise);
    void h.controller.restart();
    await flush();
    h.controller.cancelWait();
    answer.resolve({ held: false, state: "draining", running: 1, holdId: HOLD_B });
    await flush();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(HOLD_B);
    expect(h.quit).not.toHaveBeenCalled();
    expect(h.controller.view().phase).toBe("ready");
  });

  it("a re-ask in flight when the wait is cancelled releases the hold it started", async () => {
    h.hold.mockResolvedValueOnce({ held: false, state: "idle", running: 0, blocked: "runtime_update" });
    await h.controller.restart();
    await vi.advanceTimersByTimeAsync(11_000);
    const reask = deferred<unknown>();
    h.hold.mockReturnValueOnce(reask.promise);
    h.controller.onDaemonStatus(status("notify", { state: "idle", running: 0 }));
    await flush();
    expect(h.hold).toHaveBeenCalledTimes(2);
    h.controller.cancelWait();
    reask.resolve({ held: false, state: "draining", running: 1, holdId: HOLD_B });
    await flush();
    expect(h.release).toHaveBeenCalledWith(HOLD_B);
    expect(h.quit).not.toHaveBeenCalled();
  });

  it("an unattended hold that loses to a click is released before the click's hold is sent", async () => {
    h.controller.onDaemonStatus(status("automatic"));
    h.idle.seconds = 4000;
    const unattended = deferred<unknown>();
    h.hold.mockReturnValueOnce(unattended.promise);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(h.hold).toHaveBeenCalledWith(false);
    h.hold.mockResolvedValueOnce({ held: true, state: "held", running: 0, holdId: HOLD_B });
    void h.controller.restart();
    await flush();
    expect(h.hold).toHaveBeenCalledTimes(1);
    unattended.resolve({ held: true, state: "held", running: 0, holdId: HOLD_A });
    await flush();
    expect(h.release).toHaveBeenCalledWith(HOLD_A);
    expect(h.hold).toHaveBeenCalledTimes(2);
    expect(h.release.mock.invocationCallOrder[0]).toBeLessThan(h.hold.mock.invocationCallOrder[1] as number);
    expect(h.quit).toHaveBeenCalledTimes(1);
  });
});

describe("the fallback notice (no platform updater)", () => {
  for (const fallback of ["deb", "unwritable"] as const) {
    it.each(["automatic", "notify", "off"] as const)(
      `keeps ${fallback} manual at %s even on explicit restart`,
      async (level) => {
        h = harness({ updater: null, fallback });
        h.controller.start();
        h.controller.onDaemonStatus(status(level));
        h.controller.setFallbackNotice({ version: "0.5.1", url: RELEASE_URL });
        await h.controller.check("click");
        await h.controller.restart();
        h.controller.onQuit();
        expect(h.controller.view()).toMatchObject({ phase: "fallback", url: RELEASE_URL, fallback });
        expect(h.hold).not.toHaveBeenCalled();
        expect(h.quit).not.toHaveBeenCalled();
        expect(h.relaunch).not.toHaveBeenCalled();
        expect(h.recordFailure).not.toHaveBeenCalled();
      },
    );
  }
  it("shows a checked release page only", () => {
    h = harness({ updater: null, fallback: "deb" });
    h.controller.start();
    h.controller.setFallbackNotice({ version: "0.5.1", url: "https://example.com/evil" });
    expect(h.controller.view().phase).toBe("idle");
    h.controller.setFallbackNotice({ version: "0.5.1", url: RELEASE_URL });
    expect(h.controller.view()).toMatchObject({ phase: "fallback", version: "0.5.1", url: RELEASE_URL });
    expect(labels(h.controller)[0]).toBe(
      "Update available (v0.5.1): download the .deb, or use the AppImage, which updates itself",
    );
    h.controller.setFallbackNotice(null);
    expect(h.controller.view().phase).toBe("idle");
  });
});

const v = (over: Partial<AppUpdateView>): AppUpdateView => ({
  phase: "idle",
  fallback: null,
  notice: null,
  ...over,
});

describe("the menu and onboarding views (D-06, D-09)", () => {
  it("gives exactly the fixed labels per phase", () => {
    expect(appUpdateMenuModel(v({}))).toEqual([
      { label: "Check for updates…", enabled: true, action: "check" },
    ]);
    expect(appUpdateMenuModel(v({ phase: "checking" }))).toEqual([
      { label: "Checking for updates…", enabled: false },
    ]);
    expect(appUpdateMenuModel(v({ phase: "downloading", version: "0.5.1", percent: 42 }))).toEqual([
      { label: "Downloading v0.5.1… 42%", enabled: false },
    ]);
    expect(appUpdateMenuModel(v({ phase: "ready", version: "0.5.1" }))).toEqual([
      { label: "Restart to update to v0.5.1", enabled: true, action: "restart" },
    ]);
    const waiting = (running: number, waitingFor: "sessions" | "runtime_update") =>
      appUpdateMenuModel(v({ phase: "waiting", version: "0.5.1", running, waitingFor }))[0]?.label;
    expect(waiting(1, "sessions")).toBe("Waiting for 1 session to finish…");
    expect(waiting(3, "sessions")).toBe("Waiting for 3 sessions to finish…");
    expect(waiting(0, "runtime_update")).toBe("Waiting for a runtime update to finish…");
    expect(appUpdateMenuModel(v({ phase: "fallback", version: "0.5.1", url: RELEASE_URL }))[0]).toEqual({
      label: "Update available (v0.5.1)",
      enabled: true,
      action: "openRelease",
      url: RELEASE_URL,
    });
    expect(
      appUpdateMenuModel(v({ phase: "fallback", version: "0.5.1", url: RELEASE_URL, fallback: "deb" }))[0]
        ?.label,
    ).toBe("Update available (v0.5.1): download the .deb, or use the AppImage, which updates itself");
  });

  it("offers Move Tandem to Applications from the disk image, a translocated path or an unwritable folder outside Applications", () => {
    const move = {
      label: "Move Tandem to Applications to get automatic updates",
      enabled: true,
      action: "moveToApplications",
    };
    const reasons: UpdateFallbackReason[] = [
      "dmg",
      "translocated",
      "unwritable",
      "unwritable_outside_applications",
      "not_bundle",
      "deb",
      "unsupported",
    ];
    for (const fallback of reasons) {
      for (const view of [
        v({ fallback }),
        v({ phase: "fallback", version: "0.5.1", url: RELEASE_URL, fallback }),
      ]) {
        const has = appUpdateMenuModel(view).some((i) => i.action === "moveToApplications");
        expect(has).toBe(
          fallback === "dmg" || fallback === "translocated" || fallback === "unwritable_outside_applications",
        );
        if (has) expect(appUpdateMenuModel(view)).toContainEqual(move);
      }
    }
  });

  it("maps the same phases for the onboarding window", () => {
    expect(onboardingUpdateView(v({}))).toBeUndefined();
    expect(onboardingUpdateView(v({ phase: "checking" }))).toEqual({
      kind: "progress",
      label: "Checking for updates…",
    });
    expect(onboardingUpdateView(v({ phase: "downloading", version: "0.5.1", percent: 42 }))).toEqual({
      kind: "progress",
      label: "Downloading v0.5.1… 42%",
    });
    expect(onboardingUpdateView(v({ phase: "ready", version: "0.5.1" }))).toEqual({
      kind: "ready",
      label: "Restart to update to v0.5.1",
    });
    expect(
      onboardingUpdateView(v({ phase: "waiting", version: "0.5.1", running: 2, waitingFor: "sessions" })),
    ).toEqual({ kind: "waiting", label: "Waiting for 2 sessions to finish…" });
    // Restarting is a sentence only, like the tray: a "Cancel the restart" now would quit without installing.
    expect(onboardingUpdateView(v({ phase: "restarting", version: "0.5.1" }))).toEqual({
      kind: "progress",
      label: "Restarting to update to v0.5.1…",
    });
    expect(onboardingUpdateView(v({ phase: "fallback", version: "0.5.1", url: RELEASE_URL }))).toEqual({
      kind: "link",
      label: "Update available (v0.5.1)",
      url: RELEASE_URL,
    });
    expect(onboardingUpdateView(v({ fallback: "dmg" }))).toEqual({
      kind: "move",
      label: "Move Tandem to Applications to get automatic updates",
    });
    expect(
      onboardingUpdateView(
        v({ phase: "fallback", version: "0.5.1", url: RELEASE_URL, fallback: "translocated" }),
      ),
    ).toEqual({
      kind: "move",
      label: "Move Tandem to Applications to get automatic updates",
      link: { label: "Update available (v0.5.1)", url: RELEASE_URL },
    });
    expect(onboardingUpdateView(v({ notice: UPDATE_SENTENCES.checkFailed }))).toEqual({
      kind: "error",
      label: UPDATE_SENTENCES.checkFailed,
    });
  });

  it("never carries a slash outside the release URL", () => {
    const views: AppUpdateView[] = [
      v({}),
      v({ phase: "checking" }),
      v({ phase: "downloading", version: "0.5.1", percent: 42 }),
      v({ phase: "ready", version: "0.5.1", notice: UPDATE_SENTENCES.holdTimedOut }),
      v({ phase: "waiting", version: "0.5.1", running: 2, waitingFor: "sessions" }),
      v({ phase: "waiting", version: "0.5.1", running: 0, waitingFor: "runtime_update" }),
      v({ phase: "restarting", version: "0.5.1" }),
      v({ phase: "fallback", version: "0.5.1", url: RELEASE_URL, fallback: "deb" }),
      v({ phase: "fallback", version: "0.5.1", url: RELEASE_URL, fallback: "dmg" }),
      ...Object.values(UPDATE_SENTENCES).map((notice) => v({ notice })),
    ];
    for (const view of views) {
      for (const out of [appUpdateMenuModel(view), onboardingUpdateView(view)]) {
        expect(JSON.stringify(out ?? null).replaceAll(RELEASE_URL, "")).not.toContain("/");
      }
    }
  });
});

// Review IN-01: the main process runs an update action (tray, Runtime menu or the onboarding page's IPC) only when the
// current view offers it, so a buggy or compromised page cannot cancel a restart mid-quit or start a move from
// /Applications.
describe("offeredAction (review IN-01)", () => {
  it("accepts exactly the enabled actions of the current view", () => {
    const ready = v({ phase: "ready", version: "0.5.1" });
    expect(offeredAction(ready, "restart")).toBe(true);
    for (const a of ["check", "cancelWait", "moveToApplications", "openRelease"] as const)
      expect(offeredAction(ready, a)).toBe(false);
    const waiting = v({ phase: "waiting", version: "0.5.1", running: 1, waitingFor: "sessions" });
    expect(offeredAction(waiting, "cancelWait")).toBe(true);
    expect(offeredAction(waiting, "restart")).toBe(false);
    const restarting = v({ phase: "restarting", version: "0.5.1" });
    for (const a of ["check", "restart", "cancelWait", "moveToApplications", "openRelease"] as const)
      expect(offeredAction(restarting, a)).toBe(false);
    expect(offeredAction(v({}), "check")).toBe(true);
    expect(offeredAction(v({}), "moveToApplications")).toBe(false);
    expect(offeredAction(v({ fallback: "dmg" }), "moveToApplications")).toBe(true);
    expect(offeredAction(v({ fallback: "unwritable" }), "moveToApplications")).toBe(false);
  });

  it("accepts openRelease only for the URL the view offers", () => {
    const fallback = v({ phase: "fallback", version: "0.5.1", url: RELEASE_URL });
    expect(offeredAction(fallback, "openRelease", RELEASE_URL)).toBe(true);
    expect(offeredAction(fallback, "openRelease", "https://example.com/")).toBe(false);
    expect(offeredAction(fallback, "openRelease")).toBe(false);
  });
});

// Review WR-04: the notice after a failed install names versions only; a failed rollback says the app is not in its
// folder any more and where to get it.
describe("installFailureNotice", () => {
  it("says the version stayed, and after a failed rollback that Tandem must be downloaded again", () => {
    const base = { outcome: "failed" as const, version: "0.5.1", at: "2026-11-26T10:00:00.000Z" };
    expect(installFailureNotice({ ...base, reason: "swap_failed" }, "0.5.0")).toEqual({
      title: "Tandem was not updated",
      body: "The update to v0.5.1 could not be installed. Tandem is still on v0.5.0.",
    });
    const lost = installFailureNotice({ ...base, reason: "rollback_failed" }, "0.5.0");
    expect(lost?.title).toBe("Tandem was not updated");
    expect(lost?.body).toMatch(/could not be put back/);
    expect(lost?.body).toMatch(/release page/);
    expect(lost?.body).not.toContain("/");
    expect(installFailureNotice({ ...base, outcome: "installed" }, "0.5.1")).toBeNull();
    expect(installFailureNotice(null, "0.5.1")).toBeNull();
  });
});

// Review IN-07: the rename notice says "OCW was updated", so it is shown only when the version changed too; a file the
// person renamed or moved, or two copies used in turn, says nothing.
describe("appImageUpdateNotice (review IN-07)", () => {
  const old = "OCW-v0.5.2-linux-x86_64.AppImage";
  const next = "OCW-v0.5.3-linux-x86_64.AppImage";

  it("announces a new file name only after the version changed", () => {
    expect(
      appImageUpdateNotice({ previousName: old, name: next, previousVersion: "0.5.2", version: "0.5.3" }),
    ).toBe(appImageNameNotice(old, next));
    expect(
      appImageUpdateNotice({
        previousName: "OCW.AppImage",
        name: "ocw.AppImage",
        previousVersion: "0.5.3",
        version: "0.5.3",
      }),
    ).toBeNull();
    expect(
      appImageUpdateNotice({ previousName: next, name: next, previousVersion: "0.5.2", version: "0.5.3" }),
    ).toBeNull();
  });

  it("without a stored version, reads the old release name's version (the first start after this change)", () => {
    expect(
      appImageUpdateNotice({ previousName: old, name: next, previousVersion: null, version: "0.5.3" }),
    ).toBe(appImageNameNotice(old, next));
    expect(
      appImageUpdateNotice({
        previousName: "OCW-v0.5.3-linux-x86_64.AppImage",
        name: "OCW.AppImage",
        previousVersion: null,
        version: "0.5.3",
      }),
    ).toBeNull();
    expect(
      appImageUpdateNotice({
        previousName: "My OCW.AppImage",
        name: next,
        previousVersion: null,
        version: "0.5.3",
      }),
    ).toBeNull();
    expect(
      appImageUpdateNotice({ previousName: null, name: next, previousVersion: null, version: "0.5.3" }),
    ).toBeNull();
  });
});

describe("updateErrorSentence and appImageNameNotice", () => {
  it("maps codes and the checksum wording only", () => {
    const coded = (code: string, message = "x /Users/someone") => Object.assign(new Error(message), { code });
    expect(updateErrorSentence(coded("ERR_CHECKSUM_MISMATCH"))).toBe(UPDATE_SENTENCES.checksumMismatch);
    expect(updateErrorSentence(new Error("sha512 checksum mismatch after full download of OCW.zip"))).toBe(
      UPDATE_SENTENCES.checksumMismatch,
    );
    expect(updateErrorSentence(coded("ERR_UPDATER_CHANNEL_FILE_NOT_FOUND"))).toBe(
      UPDATE_SENTENCES.noUpdateFile,
    );
    expect(updateErrorSentence(coded("ERR_UPDATER_LATEST_VERSION_NOT_FOUND"))).toBe(
      UPDATE_SENTENCES.noUpdateFile,
    );
    for (const other of [
      coded("ERR_UPDATER_INVALID_VERSION"),
      new Error("boom"),
      "text",
      null,
      undefined,
      42,
    ]) {
      expect(updateErrorSentence(other)).toBe(UPDATE_SENTENCES.checkFailed);
    }
  });

  it("names the old and the new AppImage once each, and only plain file names", () => {
    const old = "OCW-v0.5.0-linux-x86_64.AppImage";
    const next = "OCW-v0.5.1-linux-x86_64.AppImage";
    const notice = appImageNameNotice(old, next);
    expect(notice).not.toBeNull();
    expect(notice?.split(old).length).toBe(2);
    expect(notice?.split(next).length).toBe(2);
    expect(appImageNameNotice(next, next)).toBeNull();
    expect(appImageNameNotice(null, next)).toBeNull();
    expect(appImageNameNotice(`/home/someone/${old}`, next)).toBeNull();
    expect(appImageNameNotice(old, `apps\\${next}`)).toBeNull();
  });
});

// ADR-0109: the person picks Stable or Staging in the tray / Runtime menu; the controller accepts only the chosen
// channel's versions, switches only while nothing is downloaded or waiting, checks again at once, and never downgrades.
describe("update channels (ADR-0109)", () => {
  const staging = (over: Partial<AppUpdateDeps> & { updater?: FakeUpdater | null } = {}) => {
    const switchChannel = vi.fn((_channel: "stable" | "staging") => true);
    const updater = new FakeUpdater();
    updater.available = "0.5.0-staging.2";
    const built = harness({
      updater,
      currentVersion: "0.5.0-staging.1",
      channel: "staging",
      switchChannel,
      ...over,
    });
    built.controller.start();
    return { ...built, switchChannel };
  };

  it("a channel appears in the view only where it can be switched", () => {
    h = harness();
    expect(h.controller.view()).not.toHaveProperty("channel");
    expect(updateChannelMenu(h.controller.view())).toBeNull();
    const s = staging();
    h = s;
    expect(s.controller.view().channel).toBe("staging");
    expect(updateChannelMenu(s.controller.view())).toEqual({
      label: "Update channel",
      items: [
        { label: "Stable", channel: "stable", checked: false, enabled: true },
        { label: "Staging", channel: "staging", checked: true, enabled: true },
      ],
    });
  });

  it("staging downloads the next staging build", async () => {
    const s = staging();
    h = s;
    await s.controller.check("click");
    await flush();
    expect(s.controller.view()).toMatchObject({ phase: "ready", version: "0.5.0-staging.2" });
    expect(labels(s.controller)).toContain("Restart to update to v0.5.0-staging.2");
  });

  it("each channel ignores the other channel's versions and any older or equal build", async () => {
    for (const [channel, current, offered] of [
      ["staging", "0.5.0-staging.1", "0.5.1"],
      ["staging", "0.5.0-staging.1", "0.5.0-staging.1"],
      ["staging", "0.5.0-staging.3", "0.5.0-staging.2"],
      ["staging", "0.5.0-staging.1", "0.5.1-beta.1"],
      ["stable", "0.5.0", "0.5.1-staging.1"],
    ] as const) {
      const updater = new FakeUpdater();
      updater.available = offered;
      h = harness({ updater, currentVersion: current, channel, switchChannel: () => true });
      h.controller.start();
      await h.controller.check("auto");
      await flush();
      expect(h.controller.view().phase).toBe("idle");
      expect(updater.downloadUpdate).not.toHaveBeenCalled();
      h.controller.stop();
    }
  });

  it("switching checks again at once; leaving staging says stable waits for a newer stable release", async () => {
    const s = staging();
    h = s;
    s.updater.available = null;
    expect(s.controller.setChannel("stable")).toBe(true);
    expect(s.switchChannel).toHaveBeenCalledWith("stable");
    expect(s.controller.view().channel).toBe("stable");
    await flush();
    expect(s.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(s.notify).toHaveBeenCalledWith(UPDATE_SENTENCES.stableWaits, "Version 0.5.0-staging.1.");
    expect(s.notify).not.toHaveBeenCalledWith(UPDATE_SENTENCES.upToDate, expect.anything());
    expect(updateChannelMenu(s.controller.view())?.items.map((i) => i.checked)).toEqual([true, false]);
  });

  it("a stable build that is up to date still says so", async () => {
    const switchChannel = vi.fn(() => true);
    const updater = new FakeUpdater();
    updater.available = null;
    h = harness({ updater, channel: "staging", switchChannel });
    h.controller.start();
    expect(h.controller.setChannel("stable")).toBe(true);
    await flush();
    expect(h.notify).toHaveBeenCalledWith(UPDATE_SENTENCES.upToDate, "Version 0.5.0.");
  });

  it("refuses a switch while an update is downloaded, waiting or restarting, and the menu says so", async () => {
    const s = staging();
    h = s;
    await s.controller.check("click");
    await flush();
    expect(s.controller.view().phase).toBe("ready");
    expect(s.controller.setChannel("stable")).toBe(false);
    expect(s.switchChannel).not.toHaveBeenCalled();
    expect(s.controller.view().channel).toBe("staging");
    expect(updateChannelMenu(s.controller.view())?.items.every((i) => !i.enabled)).toBe(true);
  });

  it("refuses the same channel, an unknown one, a refused platform switch, or no switch at all", async () => {
    const s = staging();
    h = s;
    expect(s.controller.setChannel("staging")).toBe(false);
    expect(s.controller.setChannel("beta" as never)).toBe(false);
    expect(s.switchChannel).not.toHaveBeenCalled();
    s.switchChannel.mockReturnValueOnce(false);
    expect(s.controller.setChannel("stable")).toBe(false);
    expect(s.controller.view().channel).toBe("staging");
    await flush();
    expect(s.updater.checkForUpdates).not.toHaveBeenCalled();
    s.controller.stop();

    h = harness();
    h.controller.start();
    expect(h.controller.setChannel("staging")).toBe(false);
  });
});
