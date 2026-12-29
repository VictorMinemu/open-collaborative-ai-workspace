import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { type Browser, chromium, expect, type Page } from "@playwright/test";
import { verifyWorkspacePackage } from "../../scripts/workspace-artifact";
import { pidfilePath, readPidfile } from "../../src/main/pidfile";
import { packageMode } from "./workspace-application";

/**
 * Drives the package exactly as it ships. Its fuses turn Node's inspector off, which Playwright's Electron launcher
 * needs, so this attaches to the windows only, over Chromium's own debugging port on the loopback interface. The main
 * process stays out of reach: a test that needs it uses `workspaceApplication` on a build without the fuse.
 */
export async function hardenedApplication(api: string) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(api)) throw new Error("Expected a disposable local API");
  const build = process.env.OCW_PACKAGE_TEST_ROOT;
  if (!build || realpathSync(build) !== build || packageMode() !== "ordinary")
    throw new Error("Missing isolated build");
  const { source, tools, fixture, receipt } = JSON.parse(readFileSync(join(build, "target.json"), "utf8"));
  const executable = verifyWorkspacePackage(
    {
      root: join(build, "stage"),
      source,
      tools,
      fixture,
      mode: "ordinary",
      platform: process.platform,
      arch: process.arch,
    },
    receipt,
  );
  // A Unix-domain socket must fit in the profile's path.
  const base = mkdtempSync(join(process.platform === "win32" ? build : realpathSync("/tmp"), "ocw-w-"));
  const [home, profile, runtime] = ["home", "profile", "runtime"].map((name) => join(base, name)) as [
    string,
    string,
    string,
  ];
  for (const dir of [home, profile, runtime]) mkdirSync(dir, { mode: 0o700 });
  const seed = (name: string, value: unknown) =>
    writeFileSync(join(profile, name), JSON.stringify(value), { mode: 0o600, flag: "wx" });
  seed("update-check.json", { checkedAt: new Date().toISOString(), version: null, url: null });
  seed("desktop.json", { version: 1, quickChatShortcut: "off" });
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
  for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "SystemRoot", "COMSPEC"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  // The workspace address only names the workspace: the app must never open it.
  let requests = 0;
  const web = createServer((connection) => {
    requests++;
    connection.destroy();
  });
  const child = spawn(
    executable,
    ["--remote-debugging-port=0", ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])],
    { cwd: base, env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let browser: Browser | undefined;
  const close = async () => {
    await browser?.close().catch(() => {});
    await stop(child);
    const daemon = readPidfile(pidfilePath(runtime));
    if (daemon) {
      process.kill(daemon.pid, "SIGTERM");
      await expect.poll(() => alive(daemon.pid), { timeout: 15_000 }).toBe(false);
    }
    if (web.listening) await new Promise<void>((resolve) => web.close(() => resolve()));
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    expect(requests).toBe(0);
  };
  try {
    browser = await chromium.connectOverCDP(await debuggingAddress(child));
    const context = browser.contexts()[0];
    if (!context) throw new Error("No application windows");
    const pageWith = async (matches: (page: Page) => Promise<boolean>) => {
      let found: Page | undefined;
      await expect
        .poll(
          async () => {
            for (const page of context.pages()) if (await matches(page).catch(() => false)) found = page;
            return !!found;
          },
          { timeout: 45_000 },
        )
        .toBe(true);
      return found as Page;
    };
    web.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    await once(web, "listening");
    const address = web.address();
    if (!address || typeof address === "string") throw new Error("No workspace address");
    const onboarding = await pageWith((page) => page.locator("#web-url").isVisible());
    await onboarding.fill("#web-url", `http://127.0.0.1:${address.port}`);
    await onboarding.click("summary");
    await onboarding.fill("#api-url", api);
    await onboarding.click("#server-submit");
    await onboarding.click("#pair-skip");
    await onboarding.click("#open-workspace");
    const page = await pageWith(async (candidate) => candidate.url() === "ocw-app://workspace/login");
    return { page, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function debuggingAddress(child: ChildProcess): Promise<string> {
  let seen = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The application did not start")), 45_000);
    child.once("exit", () => reject(new Error("The application closed")));
    child.stderr?.on("data", (chunk) => {
      seen = (seen + chunk).slice(-8192);
      const url = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(seen)?.[1];
      if (!url) return;
      clearTimeout(timer);
      resolve(url);
    });
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const forced = setTimeout(() => child.kill("SIGKILL"), 15_000);
  await exited;
  clearTimeout(forced);
}
