// Run only after preparing the verified, ordinary desktop package. The
// profile, unpaired installation and interrupted process belong to this test.
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, expect, type Page, test } from "@playwright/test";
import { standaloneDaemon } from "../scripts/runtime-inputs.mjs";
import { verifyWorkspacePackage } from "../scripts/workspace-artifact";
import { pidfilePath, processState, readPidfile } from "../src/main/pidfile";

const deadline = { timeout: 30_000 };
function receipt(home: string) {
  const record = readPidfile(pidfilePath(home));
  return record && "instanceId" in record && record.phase === "daemon" ? record : null;
}

async function menu(app: ElectronApplication, label: string, click = false) {
  return app.evaluate(
    ({ Menu }, { label, click }) => {
      const item = Menu.getApplicationMenu()
        ?.items.find((i) => i.label === "Runtime")
        ?.submenu?.items.find((i) => i.label === label && i.enabled);
      if (!item) return false;
      if (click) item.click();
      return true;
    },
    { label, click },
  );
}

async function owned(app: ElectronApplication, page: Page, home: string) {
  await expect
    .poll(async () => {
      const matches = await page.evaluate(async () => {
        const api = (
          window as unknown as { ocwOnboarding: { status: () => Promise<Record<string, unknown>> } }
        ).ocwOnboarding;
        const view = await api?.status();
        return (
          view?.daemon === "running" &&
          view.state === "needs_pairing" &&
          !view.paired &&
          !["desktopOwner", "pid", "installationId", "instanceId"].some((name) => name in view)
        );
      });
      return matches && (await menu(app, "Stop runtime"));
    }, deadline)
    .toBe(true);
  const record = receipt(home);
  if (!record || record.pid <= 1 || processState(record.pid) !== "live") throw Error("Missing live fixture");
  return record;
}

async function stop(app: ElectronApplication, home: string, pid: number) {
  expect(await menu(app, "Stop runtime", true)).toBe(true);
  await expect
    .poll(
      async () =>
        processState(pid) === "dead" && !readPidfile(pidfilePath(home)) && (await menu(app, "Start runtime")),
      deadline,
    )
    .toBe(true);
}

/** Fail closed unless this is the current shell's freshly launched package
 * child. Adopted processes are never eligible for the crash fixture. */
function interruptChild(app: ElectronApplication, resources: string, home: string) {
  const before = receipt(home);
  const { command, entry } = standaloneDaemon(resources);
  if (
    !before ||
    before.pid <= 1 ||
    process.platform === "win32" ||
    realpathSync(home) !== home ||
    lstatSync(home).uid !== process.getuid?.() ||
    processState(before.pid) !== "live"
  )
    throw Error("No disposable child to interrupt");
  const shell = app.process();
  const proc = spawnSync("/bin/ps", ["-ww", "-p", String(before.pid), "-o", "ppid=", "-o", "command="], {
    encoding: "utf8",
    timeout: 2000,
    env: { PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const candidate = proc.stdout?.trim().match(/^(\d+)\s+(.+)$/);
  const current = receipt(home);
  if (
    shell.exitCode !== null ||
    shell.signalCode !== null ||
    proc.status !== 0 ||
    !candidate ||
    Number(candidate[1]) !== shell.pid ||
    candidate[2] !== `${command} ${entry} run` ||
    current?.pid !== before.pid ||
    current.instanceId !== before.instanceId ||
    current.startedAt !== before.startedAt
  )
    throw Error("Fixture child identity changed");
  process.kill(before.pid, "SIGKILL");
  return before;
}

test("installed shell adopts a survivor and retries a verified runtime crash once", async () => {
  test.setTimeout(180_000);
  const build = process.env.OCW_PACKAGE_TEST_ROOT;
  if (!build || realpathSync(build) !== build) throw Error("Missing isolated package receipt");
  if (process.platform === "win32")
    throw Error("Native disposable process verification still required on Windows");
  if (process.platform !== "darwin" && process.env.OCW_DESKTOP_ADOPTION_DISPOSABLE !== "1")
    throw Error("A disposable desktop account and protected test keyring are required");
  const root = join(build, "stage");
  const {
    source,
    tools,
    fixture,
    receipt: proof,
  } = JSON.parse(readFileSync(join(build, "target.json"), "utf8"));
  const input = {
    root,
    source,
    tools,
    fixture,
    mode: "ordinary" as const,
    platform: process.platform,
    arch: process.arch,
  };
  const executablePath = verifyWorkspacePackage(input, proof);
  const base = mkdtempSync(join(realpathSync(tmpdir()), "ocw-a-"));
  const home = join(base, "h"),
    profile = join(base, "p"),
    runtime = join(base, "r");
  for (const directory of [home, profile, runtime]) mkdirSync(directory, { mode: 0o700 });
  writeFileSync(
    join(profile, "update-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
    { mode: 0o600, flag: "wx" },
  );
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    OCW_HOME: runtime,
    OCW_DESKTOP_USER_DATA: profile,
    OCW_RUNTIME_UPDATES: "off",
    TMPDIR: base,
    TEMP: base,
    TMP: base,
    LANG: "en_US.UTF-8",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  if (process.platform === "linux") {
    for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  }
  let current: ElectronApplication | undefined;
  const launch = async () => {
    if (current || verifyWorkspacePackage(input, proof) !== executablePath)
      throw Error("Invalid package launch");
    const app = await electron.launch({
      executablePath,
      cwd: base,
      env,
      timeout: 45000,
      args: [
        "--disable-background-networking",
        "--disable-component-update",
        ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      ],
    });
    current = app;
    const observed = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      exe: process.execPath,
      resources: process.resourcesPath,
      profile: app.getPath("userData"),
      runtime: process.env.OCW_HOME,
    }));
    if (
      !observed.packaged ||
      realpathSync(observed.exe) !== executablePath ||
      realpathSync(observed.profile) !== profile ||
      observed.runtime !== runtime ||
      !realpathSync(observed.resources).startsWith(`${root}/`)
    )
      throw Error("Unexpected desktop package or profile");
    const page = await app.firstWindow();
    const owner = await owned(app, page, runtime);
    return { app, page, owner, resources: observed.resources };
  };
  const quit = async () => {
    const app = current;
    if (!app) return;
    await app.close();
    current = undefined;
  };
  let success = false;
  try {
    const first = await launch();
    await first.page.close();
    expect(await menu(first.app, "Stop runtime")).toBe(true);
    expect(processState(first.owner.pid)).toBe("live");
    await quit();
    expect(processState(first.owner.pid)).toBe("live");
    const second = await launch();
    expect(second.owner).toEqual(first.owner);
    const shell = second.app.process();
    const exit = once(shell, "exit");
    expect(shell.kill("SIGKILL")).toBe(true);
    await exit;
    current = undefined;
    expect(processState(first.owner.pid)).toBe("live");
    const third = await launch();
    expect(third.owner).toEqual(first.owner);
    await stop(third.app, runtime, third.owner.pid);
    expect(await menu(third.app, "Start runtime", true)).toBe(true);
    const fresh = await owned(third.app, third.page, runtime);
    expect(fresh.instanceId).not.toBe(first.owner.instanceId);
    const failed = interruptChild(third.app, third.resources, runtime);
    expect(failed).toEqual(fresh);
    await expect
      .poll(() => {
        const next = receipt(runtime);
        return !!next && next.instanceId !== failed.instanceId && processState(failed.pid) === "dead";
      }, deadline)
      .toBe(true);
    const recovered = await owned(third.app, third.page, runtime);
    expect(recovered.instanceId).not.toBe(failed.instanceId);
    await stop(third.app, runtime, recovered.pid);
    // Re-read after two normal status intervals and a wake event. No
    // monitor, pending retry or power notification may undo deliberate Stop.
    await third.app.evaluate(({ powerMonitor }) => {
      powerMonitor.emit("resume");
    });
    await expect.poll(async () => await menu(third.app, "Start runtime"), deadline).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5500));
    expect(readPidfile(pidfilePath(runtime))).toBeNull();
    expect(await menu(third.app, "Stop runtime")).toBe(false);
    await quit();
    success = true;
  } finally {
    if (!success) {
      // Release only through the fixture's own verified control surface.
      const survivor = receipt(runtime);
      if (survivor && processState(survivor.pid) === "live") {
        if (!current) await launch().catch(() => undefined);
        const app = current as ElectronApplication | undefined;
        if (app) await stop(app, runtime, survivor.pid).catch(() => undefined);
      }
      await quit().catch(() => undefined);
    }
    if (!readPidfile(pidfilePath(runtime)) && realpathSync(base) === base)
      rmSync(base, { recursive: true, force: true });
  }
});
