import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import {
  AppUpdateController,
  appUpdateMenuModel,
  type UpdateFallbackReason,
  type UpdaterLike,
} from "./app-update";

const source = new URL("../../scripts/installed-recovery.mjs", import.meta.url);
const profile = new URL("../../e2e/support/installed-profile.ts", import.meta.url);
const upgrade = new URL("../../scripts/installed-upgrade.mjs", import.meta.url);
const denied = "Installed recovery unavailable";
const faults = ["interrupted", "publisher", "busy", "unwritable", "swap", "restart"] as const;
const platforms = ["darwin", "win32", "linux"] as const;

it.each(platforms)(
  "reopens the original %s image and one registration before a successful retry",
  async (platform) => {
    const { recoveryFixture } = await import(profile.href);
    const { checkRecovery } = await import(source.href);
    for (const fault of faults) {
      const evidence = recoveryFixture(platform, fault);
      const { before, failure, retry } = evidence;
      expect(failure.outcome).toBe(fault === "swap" || fault === "restart" ? "rolled-back" : "retained");
      expect(retry.before.archive).toBe(before.archive);
      expect(retry.before.registration).toBe(before.registration);
      expect(retry.before.process).not.toBe(before.process);
      expect(retry.after.registration).toBe(before.registration);
      expect(retry.after.archive).not.toBe(before.archive);
      expect(retry.after.completed).toBe(1);
      expect(checkRecovery(evidence)).toBeUndefined();
    }
  },
);

it("refuses a failed swap that loses the working image, pairing or queued intent", async () => {
  const { recoveryFixture } = await import(profile.href);
  const evidence = recoveryFixture("darwin", "swap");
  const { checkRecovery } = await import(source.href);
  const { before, retry, failure } = evidence;
  for (const change of [
    { archive: retry.after.archive },
    { process: before.process },
    { cursor: before.cursor },
    { challenge: before.challenge },
    { registration: "9".repeat(64) },
    { queued: 0 },
    { keyring: false },
    { inspection: true },
    { enrolled: false },
    { daemons: 0 },
  ])
    expect(() =>
      checkRecovery({ ...evidence, retry: { ...retry, before: { ...retry.before, ...change } } }),
    ).toThrow(denied);
  for (const change of [
    { outcome: "retained" },
    { active: 1 },
    { stage: "transfer" },
    { cursor: retry.before.cursor },
    { reopened: false },
  ])
    expect(() => checkRecovery({ ...evidence, failure: { ...failure, ...change } })).toThrow(denied);
  for (const change of [
    { retry: null },
    { retry: { ...retry, after: retry.before } },
    { before: retry.before },
    { fault: "restart" },
  ])
    expect(() => checkRecovery({ ...evidence, ...change })).toThrow(denied);
});

it("distinguishes an interrupted rename from a failed first launch of the actual new image", async () => {
  const { recoveryFixture } = await import(profile.href);
  const { checkRecovery } = await import(source.href);
  const start = recoveryFixture("linux", "restart");
  const swap = recoveryFixture("linux", "swap");
  expect(start.failure.attemptedArchive).toEqual(start.retry.after.archive);
  expect(swap.failure.attemptedArchive).toBeNull();
  for (const row of [start, swap]) {
    const failure = { ...row.failure, attemptedArchive: row.before.archive };
    expect(() => checkRecovery({ ...row, failure })).toThrow(denied);
    const retry = { ...row.retry, before: { ...row.retry.before, owner: row.before.owner } };
    expect(() => checkRecovery({ ...row, retry })).toThrow(denied);
  }
});

it("requires an explicit recovery after protected storage becomes unavailable", async () => {
  const { migrationFixture } = await import(profile.href);
  const { checkMigration } = await import(source.href);
  const row = migrationFixture(true);
  expect(row.recovery).toEqual({
    locked: true,
    approved: true,
    retired: row.before.registration,
    active: row.after.registration,
  });
  for (const change of [
    { locked: false },
    { approved: false },
    { active: row.before.registration },
    { retired: row.after.registration },
  ])
    expect(() => checkMigration({ ...row, recovery: { ...row.recovery, ...change } })).toThrow(denied);
  expect(() => checkMigration({ ...row, recovery: null })).toThrow(denied);
});

it("keeps the initial manual publisher transition and explicit keyring recovery distinct", async () => {
  const { migrationFixture } = await import(profile.href);
  const { checkMigration } = await import(source.href);
  const { checkUpgrade, requireUpgrade } = await import(upgrade.href);
  for (const recovery of [false, true]) {
    const migration = migrationFixture(recovery);
    expect(checkMigration(migration)).toBeUndefined();
    expect(migration.before.signed).toBe(false);
    expect(migration.after.signed).toBe(true);
    expect(migration.authorization).toBe(recovery ? "owner-recovered" : "retained");
    expect(migration.after.registration === migration.before.registration).toBe(!recovery);
    expect(() => checkUpgrade(migration)).toThrow("Installed upgrade unavailable");
    expect(() => requireUpgrade(migration, migration.inputs)).toThrow("Installed upgrade unavailable");
    for (const change of [
      { method: "automatic" },
      { publisherVerified: false },
      { authorization: "implicit" },
      { after: { ...migration.after, project: "7".repeat(64) } },
      { after: { ...migration.after, keyring: false } },
      { before: { ...migration.before, signed: true } },
    ])
      expect(() => checkMigration({ ...migration, ...change })).toThrow(denied);
  }
});

it("does not report a manual package or a read-only location as an installed upgrade", async () => {
  const { manualFixture } = await import(profile.href);
  const { checkManual } = await import(source.href);
  const { checkUpgrade } = await import(upgrade.href);
  for (const [platform, reason] of [
    ["linux", "deb"],
    ["linux", "unwritable"],
    ["darwin", "dmg"],
    ["darwin", "unwritable"],
  ]) {
    const evidence = manualFixture(platform, reason);
    expect(checkManual(evidence)).toBeUndefined();
    expect(evidence.before.archive).toBe(evidence.after.archive);
    expect(() => checkUpgrade(evidence)).toThrow("Installed upgrade unavailable");
    expect(() => checkManual({ ...evidence, installed: 1 })).toThrow(denied);
    expect(() => checkManual({ ...evidence, reason: "automatic" })).toThrow(denied);
  }
});

const expected = {
  kind: "synthetic",
  scenario: "installed-recovery",
  retained: 12,
  rolledBack: 6,
  retries: 18,
  manual: { deb: 1, dmg: 1, unwritable: 2 },
  migration: 1,
  ownerRecovery: 1,
  installed: 0,
};
it("never promotes dry observations or unavailable providers to native recovery", async () => {
  const { dryRecovery, observeRecovery, requireRecovery } = await import(source.href);
  const launch = vi.fn();
  await expect(observeRecovery()).rejects.toThrow(denied);
  await expect(observeRecovery({ launch, inspect: vi.fn() })).rejects.toThrow(denied);
  expect(launch).not.toHaveBeenCalled();
  const receipt = dryRecovery();
  expect(receipt).toEqual(expected);
  expect(() => requireRecovery(receipt, {})).toThrow(denied);
  expect(() => requireRecovery({ ...receipt, kind: "signed-installed" }, {})).toThrow(denied);
});

it("offers dry recovery by default and has no file or argument for proving installation", () => {
  for (const args of [[], ["--dry-run"], ["--protected-native"], ["--protected-native", "private-input"]]) {
    const result = spawnSync(process.execPath, [fileURLToPath(source), ...args], {
      encoding: "utf8",
      timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot },
    });
    if (args[0] === "--protected-native") {
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(denied);
    } else {
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual(expected);
    }
  }
});

function app(updater: UpdaterLike | null, fallback: UpdateFallbackReason | null = null) {
  const quit = vi.fn(),
    hold = vi.fn(async () => ({
      held: false,
      state: "draining",
      running: 1,
      holdId: "0a0a0a0a-0000-4000-8000-00000000000a",
    }));
  const controller = new AppUpdateController({
    updater,
    fallback,
    installAllowed: true,
    currentVersion: "1.0.0",
    hold,
    release: async () => ({ released: true }),
    daemon: () => "ours",
    owner: () => "test-owner",
    shutdown: async () => false,
    quit,
    relaunch: vi.fn(),
    recordFailure: vi.fn(),
    idleSeconds: () => 0,
    notify: vi.fn(),
    onChange: vi.fn(),
  });
  controller.start();
  return { controller, quit, hold };
}

it.each(["deb", "unwritable", "dmg"] as const)(
  "aligns the %s exercise with the real manual release action",
  async (reason) => {
    const { controller, quit, hold } = app(null, reason);
    try {
      const url = "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases/tag/v2.0.0";
      controller.setFallbackNotice({ version: "2.0.0", url });
      await controller.check("click");
      await controller.restart();
      const actions = appUpdateMenuModel(controller.view());
      expect(actions).toContainEqual(expect.objectContaining({ action: "openRelease", url }));
      expect(actions.some(({ action }) => action === "restart")).toBe(false);
      expect(hold).not.toHaveBeenCalled();
      expect(quit).not.toHaveBeenCalled();
    } finally {
      controller.stop();
    }
  },
);

it.each(["interrupted", "publisher", "busy"])(
  "the desktop controller keeps the running version on %s",
  async (fault) => {
    const event = { version: "2.0.0", downloadedFile: "synthetic" };
    const updater = Object.assign(new EventEmitter(), {
      checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: event.version } }),
      downloadUpdate: async () => {
        if (fault === "interrupted") throw new Error("Interrupted");
        updater.emit("update-downloaded", event);
        return [event.downloadedFile];
      },
      prepareDownloaded: async () => {
        if (fault === "publisher") throw new Error("Publisher unavailable");
      },
      install: vi.fn(() => false),
    });
    const { controller, quit, hold } = app(updater);
    try {
      await controller.check("click");
      await controller.restart();
      const phase = { busy: "waiting", publisher: "fallback", interrupted: "idle" } as const;
      expect(controller.view().phase).toBe(phase[fault as keyof typeof phase]);
      if (fault === "publisher") {
        expect(appUpdateMenuModel(controller.view())).toContainEqual(
          expect.objectContaining({
            action: "openRelease",
            url: "https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases/tag/v2.0.0",
          }),
        );
      }
      expect(hold).toHaveBeenCalledTimes(fault === "busy" ? 1 : 0);
      controller.cancelWait();
      expect(quit).not.toHaveBeenCalled();
      expect(updater.install).not.toHaveBeenCalled();
    } finally {
      controller.stop();
    }
  },
);
