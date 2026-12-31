// ADR-0162 in the controller: the "available" state at `off`, why an update failed, and the required restart.
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppUpdateController,
  type AppUpdateDeps,
  appUpdateMenuModel,
  type DaemonKind,
  offeredAction,
  UPDATE_SENTENCES,
  type UpdaterLike,
} from "./app-update";
import {
  REQUIRED_GRACE_MS,
  REQUIRED_NOTICE_MS,
  REQUIRED_POSTPONE_MS,
  REQUIRED_POSTPONES,
} from "./required-update";

const HOLD = "0a0a0a0a-0000-4000-8000-00000000000a";
const FILE = "/tmp/OCW.zip";
const DAY = 24 * 60 * 60_000;
type Level = "automatic" | "notify" | "off" | null;

class FakeUpdater extends EventEmitter {
  offered: { version: string; ocwRequiredBelow?: unknown } | null = { version: "0.8.0" };
  checkError: Error | null = null;
  downloadError: Error | null = null;
  checkForUpdates = vi.fn(async () => {
    if (this.checkError) throw this.checkError;
    return { isUpdateAvailable: !!this.offered, updateInfo: this.offered ?? { version: "0.7.7" } };
  });
  downloadUpdate = vi.fn(async () => {
    if (this.downloadError) throw this.downloadError;
    this.emit("update-downloaded", { version: this.offered?.version, downloadedFile: FILE });
    return [FILE];
  });
  install = vi.fn(() => true);
}

let updater: FakeUpdater;
let controller: AppUpdateController;
let daemon: DaemonKind;
let unsent: boolean;
let idle: number;
const hold = vi.fn();
const release = vi.fn();
const shutdown = vi.fn();
const quit = vi.fn();
const notify = vi.fn();
const recordAttempt = vi.fn();

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
const poll = async (level: Level, running = 0, reported = true) => {
  controller.onDaemonStatus({ reported, level, appUpdate: { state: "idle", running } });
  await flush();
};
const wait = async (ms: number) => {
  vi.setSystemTime(Date.now() + ms);
};
const menu = () => appUpdateMenuModel(controller.view(), (at) => `@${at}`).map((i) => i.label);

beforeEach(() => {
  vi.useFakeTimers();
  for (const f of [hold, release, shutdown, quit, notify, recordAttempt]) f.mockReset();
  hold.mockResolvedValue({ held: true, state: "held", running: 0, holdId: HOLD });
  release.mockResolvedValue({ released: true });
  shutdown.mockImplementation(async (_id: string | null, valid: () => boolean) => valid());
  daemon = "ours";
  unsent = false;
  idle = 0;
  updater = new FakeUpdater();
  controller = new AppUpdateController({
    updater: updater as unknown as UpdaterLike,
    fallback: null,
    installAllowed: true,
    currentVersion: "0.7.7",
    hold,
    release,
    holdState: async () => ({ state: "idle", running: 0 }),
    daemon: () => daemon,
    owner: () => "installation:instance",
    shutdown,
    quit,
    relaunch: vi.fn(),
    recordFailure: vi.fn(),
    recordAttempt,
    unsentWork: async () => unsent,
    idleSeconds: () => idle,
    notify,
    onChange: vi.fn(),
  } as AppUpdateDeps);
  controller.start();
});
afterEach(() => {
  controller.stop();
  vi.useRealTimers();
});

describe("available, without downloading, at off", () => {
  it("looks once a day, downloads nothing, and a click downloads", async () => {
    await poll("off");
    expect(controller.view()).toMatchObject({ phase: "available", version: "0.8.0" });
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    expect(menu()).toEqual(["Check for updates…"]);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    await controller.check("click");
    await flush();
    expect(controller.view().phase).toBe("ready");
  });

  it("a click during the daily look is not lost", async () => {
    controller.onDaemonStatus({ reported: true, level: "off", appUpdate: null });
    expect(controller.view().phase).toBe("checking");
    expect(controller.view().clicked).toBeUndefined();
    void controller.check("click");
    expect(controller.view().clicked).toBe(true);
    await flush();
    expect(controller.view().phase).toBe("ready");
  });

  it("keeps saying so when a later look fails, and downloads when the level allows it again", async () => {
    await poll("off");
    updater.checkError = new Error("offline");
    await vi.advanceTimersByTimeAsync(DAY);
    expect(controller.view()).toMatchObject({ phase: "available", version: "0.8.0" });
    updater.checkError = null;
    await poll("notify");
    expect(controller.view().phase).toBe("ready");
  });
});

describe("a newer release while one waits", () => {
  it("is downloaded in its place, so a required one is never hidden by an ignored one", async () => {
    await poll("notify");
    expect(controller.view()).toMatchObject({ phase: "ready", version: "0.8.0" });
    await vi.advanceTimersByTimeAsync(DAY);
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(controller.view().phase).toBe("ready");
    updater.offered = { version: "0.8.1", ocwRequiredBelow: "0.8.0" };
    await vi.advanceTimersByTimeAsync(DAY);
    await flush();
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(controller.view()).toMatchObject({ phase: "ready", version: "0.8.1", required: true });
  });

  it("a restart clicked during the daily look is not lost", async () => {
    await poll("notify");
    updater.offered = { version: "0.8.1" };
    let answer = (_: Awaited<ReturnType<FakeUpdater["checkForUpdates"]>>) => {};
    updater.checkForUpdates.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await vi.advanceTimersByTimeAsync(DAY);
    hold.mockResolvedValue({ held: false, state: "draining", running: 1, holdId: HOLD });
    void controller.restart();
    answer({ isUpdateAvailable: true, updateInfo: { version: "0.8.1" } });
    await flush();
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(controller.view()).toMatchObject({ phase: "waiting", version: "0.8.0" });
  });

  it.each(["fails", "is cut by a sleep"])("a replacement that %s is tried again soon", async (how) => {
    await poll("notify");
    updater.offered = { version: "0.8.1" };
    if (how === "fails") updater.downloadError = new Error("offline");
    else updater.downloadUpdate.mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(DAY);
    await flush();
    if (how !== "fails") controller.interrupt();
    expect(controller.view().phase).toBe("idle");
    updater.downloadError = null;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await flush();
    expect(controller.view()).toMatchObject({ phase: "ready", version: "0.8.1" });
    expect(controller.view().problem).toBeUndefined();
  });

  it("a download that never works is not fetched again every hour", async () => {
    updater.downloadError = new Error("offline");
    await poll("notify");
    await vi.advanceTimersByTimeAsync(DAY - 60_000);
    await flush();
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(4);
  });

  it("a failed look keeps the one that is ready", async () => {
    await poll("notify");
    updater.checkError = new Error("offline");
    await vi.advanceTimersByTimeAsync(DAY);
    expect(controller.view()).toMatchObject({ phase: "ready", version: "0.8.0" });
    expect(controller.view().problem).toBeUndefined();
  });
});

describe("why it failed", () => {
  it("an automatic check that fails says nothing; a download that fails does, without touching the menu", async () => {
    updater.checkError = new Error("getaddrinfo ENOTFOUND github.com");
    await poll("notify");
    expect(controller.view().problem).toBeUndefined();
    updater.checkError = null;
    updater.downloadError = new Error("socket hang up /Users/someone");
    await vi.advanceTimersByTimeAsync(DAY);
    await flush();
    expect(controller.view()).toMatchObject({
      phase: "idle",
      notice: null,
      problem: { sentence: UPDATE_SENTENCES.downloadFailed, version: "0.8.0" },
    });
    expect(menu()).toEqual(["Check for updates…"]);
    updater.downloadError = null;
    await controller.check("click");
    await flush();
    expect(controller.view().phase).toBe("ready");
    expect(controller.view().problem).toBeUndefined();
  });

  it("a restart the runtime did not allow keeps the reason until the next try", async () => {
    await poll("notify");
    hold.mockResolvedValueOnce(null);
    await controller.restart();
    await flush();
    expect(controller.view()).toMatchObject({
      phase: "ready",
      problem: { sentence: UPDATE_SENTENCES.runtimeUnreachable, version: "0.8.0" },
    });
    await controller.restart();
    await flush();
    expect(quit).toHaveBeenCalledTimes(1);
  });
});

describe("a required release", () => {
  beforeEach(() => {
    updater.offered = { version: "0.8.0", ocwRequiredBelow: "0.8.0" };
  });
  const toZero = async (level: Level = "automatic", running = 0) => {
    await poll(level);
    await poll(level);
    await wait(REQUIRED_NOTICE_MS);
    await poll(level, running);
  };

  it.each(["automatic", "notify"] as const)(
    "at %s: notice, countdown, then restarts and installs",
    async (l) => {
      await poll(l);
      await poll(l);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0]?.join(" ")).toMatch(/5 minutes to install v0\.8\.0.*postpone/);
      expect(controller.view()).toMatchObject({ required: true, schedule: { kind: "countdown" } });
      expect(menu()).toEqual([
        `Required update: Tandem restarts at @${Date.now() + REQUIRED_NOTICE_MS}`,
        "Restart to update to v0.8.0",
        "Later",
      ]);
      await wait(REQUIRED_NOTICE_MS - 1000);
      await poll(l);
      expect(hold).not.toHaveBeenCalled();
      await wait(1000);
      await poll(l);
      expect(hold.mock.calls).toEqual([[false]]);
      expect(quit).toHaveBeenCalledTimes(1);
      expect(await controller.prepareQuit(true)).toBe(true);
      expect(shutdown).toHaveBeenCalledWith(HOLD, expect.any(Function), "required");
      controller.onQuit();
      expect(recordAttempt).toHaveBeenCalledWith("0.8.0");
      expect(updater.install).toHaveBeenCalledWith(true, true);
    },
  );

  it("at off it is announced, never downloaded or installed by itself", async () => {
    await toZero("off");
    expect(controller.view()).toMatchObject({ phase: "available", required: true });
    await controller.check("click");
    await flush();
    await toZero("off");
    expect(controller.view()).toMatchObject({ phase: "ready", required: true });
    expect(controller.view().schedule).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(await controller.prepareQuit(false)).toBe(false);
  });

  it("turning updates off stops the countdown, and off when the app quits too", async () => {
    await poll("notify");
    await poll("notify");
    await wait(REQUIRED_NOTICE_MS);
    await poll("off");
    expect(hold).not.toHaveBeenCalled();
    expect(controller.view().schedule).toBeUndefined();
  });

  it("never by itself while nobody has said the level (older, unreachable or unpaired runtime)", async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(controller.view()).toMatchObject({ phase: "ready", required: true });
    daemon = "stopped";
    for (const reported of [true, false]) {
      await poll(null, 0, reported);
      await wait(REQUIRED_NOTICE_MS);
      await poll(null, 0, reported);
    }
    expect(controller.view().schedule).toBeUndefined();
    expect(quit).not.toHaveBeenCalled();
  });

  it("an unpaired computer reports no level: its owner's own level decides", async () => {
    const own = async (ownerLevel: Level) => {
      controller.onDaemonStatus({
        reported: true,
        level: null,
        ownerLevel,
        appUpdate: { state: "idle", running: 0 },
      });
      await flush();
    };
    await own("off");
    expect(controller.view()).toMatchObject({ phase: "available", required: true });
    await own("automatic");
    await own("automatic");
    expect(controller.view()).toMatchObject({ schedule: { kind: "countdown" } });
    // An ordinary release still waits for the person there, away or not.
    idle = 3600;
    expect(quit).not.toHaveBeenCalled();
    await wait(REQUIRED_NOTICE_MS);
    await own("automatic");
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("restarts without a hold when the person paused the runtime after it had said the level", async () => {
    await poll("notify");
    daemon = "paused";
    await poll(null, 0, false);
    await wait(REQUIRED_NOTICE_MS);
    await poll(null, 0, false);
    expect(hold).not.toHaveBeenCalled();
    expect(quit).toHaveBeenCalledTimes(1);
    expect(await controller.prepareQuit(true)).toBe(true);
    expect(shutdown).toHaveBeenCalledWith(null, expect.any(Function), "required");
  });

  it("never cuts or drains a running session: it waits, gives a minute, and restarts", async () => {
    await toZero("automatic", 2);
    expect(hold).not.toHaveBeenCalled();
    expect(controller.view().schedule).toMatchObject({ kind: "waiting", waitingFor: "sessions", running: 2 });
    await poll("automatic", 0);
    expect(controller.view().schedule).toMatchObject({ kind: "countdown" });
    await wait(REQUIRED_GRACE_MS);
    await poll("automatic", 0);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("a session that starts between the status and the hold wins", async () => {
    hold.mockResolvedValue({ held: false, state: "idle", running: 1 });
    await toZero();
    expect(hold).toHaveBeenCalledWith(false);
    expect(quit).not.toHaveBeenCalled();
    expect(controller.view()).toMatchObject({
      phase: "ready",
      schedule: { waitingFor: "sessions", running: 1 },
    });
  });

  it("waits for unsent text, and gives a minute once it is gone", async () => {
    unsent = true;
    await toZero();
    await poll("automatic");
    expect(hold).not.toHaveBeenCalled();
    expect(controller.view().schedule).toMatchObject({ kind: "waiting", waitingFor: "unsent" });
    unsent = false;
    await poll("automatic");
    expect(controller.view().schedule).toMatchObject({ kind: "countdown" });
    expect(hold).not.toHaveBeenCalled();
    await wait(REQUIRED_GRACE_MS);
    await poll("automatic");
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("Later postpones an hour, a few times", async () => {
    await poll("notify");
    expect(controller.postpone()).toBe(false);
    for (let i = 0; i < REQUIRED_POSTPONES; i++) {
      await poll("notify");
      expect(controller.postpone()).toBe(true);
      await wait(REQUIRED_POSTPONE_MS - REQUIRED_NOTICE_MS);
    }
    await poll("notify");
    expect(controller.postpone()).toBe(false);
    expect(notify).toHaveBeenCalledTimes(REQUIRED_POSTPONES + 1);
    expect(notify.mock.calls.at(-1)?.join(" ")).not.toContain("postpone");
    await wait(REQUIRED_NOTICE_MS);
    await poll("notify");
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("the menus say when it restarts or what it waits for, and offer Later while it is left", async () => {
    await poll("automatic");
    await poll("automatic");
    expect(offeredAction(controller.view(), "postpone")).toBe(true);
    controller.postpone();
    expect(menu()).toEqual([
      `Required update: Tandem restarts at @${Date.now() + REQUIRED_POSTPONE_MS}`,
      "Restart to update to v0.8.0",
    ]);
    expect(offeredAction(controller.view(), "postpone")).toBe(false);
    await wait(REQUIRED_POSTPONE_MS);
    await poll("automatic", 2);
    await wait(REQUIRED_NOTICE_MS);
    await poll("automatic", 2);
    expect(menu()).toEqual([
      "Required update: waiting for 2 sessions to finish",
      "Restart to update to v0.8.0",
      "Later",
    ]);
    unsent = true;
    await poll("automatic");
    await wait(REQUIRED_NOTICE_MS);
    await poll("automatic");
    expect(menu()[0]).toBe("Required update: waiting for text you have not sent");
  });

  it("a wake from sleep gives the whole notice again", async () => {
    await poll("automatic");
    await poll("automatic");
    controller.interrupt();
    await wait(DAY / 2);
    await poll("automatic");
    expect(quit).not.toHaveBeenCalled();
    expect(controller.view().schedule).toMatchObject({
      kind: "countdown",
      at: Date.now() + REQUIRED_NOTICE_MS,
    });
  });

  it("installs on an ordinary quit at notify, when idle", async () => {
    await poll("notify");
    expect(await controller.prepareQuit(false)).toBe(true);
    expect(shutdown).toHaveBeenCalledWith(HOLD, expect.any(Function), "required");
    controller.onQuit();
    expect(updater.install).toHaveBeenCalledWith(true, false);
    expect(recordAttempt).not.toHaveBeenCalled();
  });

  it("a version that did not install is never forced again: no restart loop, a reason and another try", async () => {
    controller.installFailed("0.8.0");
    expect(controller.view().problem).toEqual({
      sentence: UPDATE_SENTENCES.installFailed,
      version: "0.8.0",
    });
    await toZero();
    idle = 24 * 3600;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flush();
    expect(hold).not.toHaveBeenCalled();
    expect(controller.view()).toMatchObject({ phase: "ready", problem: { version: "0.8.0" } });
    await controller.restart();
    await flush();
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("a restart that does not go through counts down again instead of trying at once", async () => {
    await toZero();
    shutdown.mockResolvedValue(false);
    expect(await controller.prepareQuit(true)).toBe(false);
    await poll("automatic");
    expect(quit).toHaveBeenCalledTimes(1);
    expect(controller.view().schedule).toMatchObject({
      kind: "countdown",
      at: Date.now() + REQUIRED_NOTICE_MS,
    });
  });

  it("away for half an hour: not with unsent text, nor inside the hour of Later", async () => {
    unsent = true;
    await poll("automatic");
    await poll("automatic");
    idle = 24 * 3600;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await flush();
    expect(hold).not.toHaveBeenCalled();
    unsent = false;
    expect(controller.postpone()).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await flush();
    expect(hold).not.toHaveBeenCalled();
  });

  it("a sleep while it asks for unsent text gives the notice again", async () => {
    let answer = () => {};
    const deps = (controller as unknown as { deps: AppUpdateDeps }).deps;
    deps.unsentWork = () => new Promise((resolve) => (answer = () => resolve(false)));
    await toZero();
    controller.interrupt();
    answer();
    await flush();
    expect(hold).not.toHaveBeenCalled();
  });

  it("Later still counts while the restart is being decided", async () => {
    let held = (_: unknown) => {};
    hold.mockImplementationOnce(() => new Promise((resolve) => (held = resolve)));
    await toZero();
    expect(controller.postpone()).toBe(true);
    held({ held: true, state: "held", running: 0, holdId: HOLD });
    await flush();
    expect(quit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
    expect(controller.view().schedule).toMatchObject({ kind: "postponed" });
  });

  it("updates turned off end the countdown, and turning them on gives the whole notice", async () => {
    await poll("notify");
    await poll("notify");
    await wait(REQUIRED_NOTICE_MS);
    const changed = (controller as unknown as { deps: { onChange: ReturnType<typeof vi.fn> } }).deps.onChange;
    changed.mockClear();
    await poll("off");
    expect(changed).toHaveBeenCalled();
    expect(controller.view().schedule).toBeUndefined();
    await poll("notify");
    expect(hold).not.toHaveBeenCalled();
    expect(controller.view().schedule).toMatchObject({
      kind: "countdown",
      at: Date.now() + REQUIRED_NOTICE_MS,
    });
  });
});
