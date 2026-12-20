// Synthetic Playwright feedback only. This spec never attaches a debugger
// to a packaged image. The protected driver runs outside both applications.
import { expect, test } from "@playwright/test";
import {
  manualFixture,
  migrationFixture,
  type Platform,
  recoveryFixture,
  upgradeFixture,
} from "./support/installed-profile";

const source = new URL("../scripts/installed-upgrade.mjs", import.meta.url);

for (const platform of ["darwin", "win32", "linux"] satisfies Platform[]) {
  test(`synthetic ${platform} replacement preserves one queued intent`, async () => {
    const { checkUpgrade, requireUpgrade } = await import(source.href);
    expect(() => checkUpgrade(upgradeFixture(platform, false))).toThrow("Installed upgrade unavailable");
    const trace = upgradeFixture(platform);
    expect(checkUpgrade(trace)).toBeUndefined();
    expect(trace.after.archive).not.toEqual(trace.before.archive);
    expect(trace.after.completed).toBe(1);
    expect(() => requireUpgrade(trace, trace.inputs)).toThrow("Installed upgrade unavailable");
  });
}

const recovery = new URL("../scripts/installed-recovery.mjs", import.meta.url);
test("synthetic rollback retains the file and registration before retry", async () => {
  const { checkRecovery, requireRecovery } = await import(recovery.href);
  for (const fault of ["swap", "restart"] as const) {
    const trace = recoveryFixture("darwin", fault);
    expect(checkRecovery(trace)).toBeUndefined();
    expect(trace.failure.outcome).toBe("rolled-back");
    expect(trace.retry.before.registration).toBe(trace.before.registration);
    expect(() => requireRecovery(trace, trace.retry.inputs)).toThrow("Installed recovery unavailable");
  }
});
test("synthetic manual distribution and first publisher adoption stay separate", async () => {
  const { checkManual, checkMigration } = await import(recovery.href);
  const { checkUpgrade } = await import(source.href);
  expect(checkManual(manualFixture("linux", "deb"))).toBeUndefined();
  for (const recover of [false, true]) {
    const migration = migrationFixture(recover);
    expect(checkMigration(migration)).toBeUndefined();
    expect(() => checkUpgrade(migration)).toThrow("Installed upgrade unavailable");
  }
});
