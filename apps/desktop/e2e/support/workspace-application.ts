import { createHash } from "node:crypto";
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
import { createServer } from "node:net";
import { join } from "node:path";
import { type ElectronApplication, _electron as electron, expect, type Page } from "@playwright/test";
import { verifyWorkspacePackage } from "../../scripts/workspace-artifact";
import { pidfilePath, readPidfile } from "../../src/main/pidfile";

// Playwright disposes its Electron handle on close. Keep the original child
// for startup diagnostics and skip cleanup commands after a successful quit.
export function trackDesktopProcess(application: {
  process(): Pick<ReturnType<ElectronApplication["process"]>, "exitCode" | "signalCode" | "stderr">;
  close(): Promise<void>;
}) {
  const child = application.process();
  let closing: Promise<void> | undefined;
  const active = () => !closing && child.exitCode === null && child.signalCode === null;
  return {
    child,
    active,
    async close() {
      if (active())
        closing = application.close().catch((error) => {
          closing = undefined;
          throw error;
        });
      await closing;
    },
  };
}

const login = "ocw-app://workspace/login";
export async function installedPath(page: Page, href: string) {
  await expect(page).toHaveURL(login);
  if (!href.startsWith("/") || href.startsWith("//") || href.includes("#")) throw Error("Invalid test route");
  await page.evaluate((href) => {
    if (!history.state?.viewer) throw Error("The installed workspace is signed out");
    history.pushState({ ...history.state, href }, "");
    dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  }, href);
  await expect.poll(() => page.evaluate(() => history.state?.href)).toBe(href);
  await expect(page).toHaveURL(login);
}

export async function installedSignIn(page: Page, user: { email: string; password: string }) {
  await expect(page).toHaveURL(login, { timeout: 30000 });
  const form = page.getByTestId("login-form");
  await expect(form).toBeVisible({ timeout: 20000 });
  await form.getByLabel("Email", { exact: true }).fill(user.email);
  await form.getByLabel("Password", { exact: true }).fill(user.password);
  await form.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByTestId("installed-session")).toBeVisible({ timeout: 20000 });
}
export async function installedSignOut(page: Page) {
  await page.getByTestId("user-menu").filter({ visible: true }).first().click();
  await page.getByTestId("sign-out").click();
  await expect(page.getByTestId("login-form")).toBeVisible({ timeout: 20000 });
}

export function packageMode(): "ordinary" | "proof" {
  const build = process.env.OCW_PACKAGE_TEST_ROOT;
  if (!build || realpathSync(build) !== build) throw new Error("Missing isolated build");
  const { receipt } = JSON.parse(readFileSync(join(build, "target.json"), "utf8"));
  if (receipt?.mode !== "ordinary" && receipt?.mode !== "proof") throw new Error("Wrong package");
  return receipt.mode;
}

// Calling MenuItem.click exercises the installed command. It cannot reproduce
// a physical menu selection bringing the application to the foreground.
export function runtimeCommand(application: ElectronApplication, label: string, click = false) {
  return application.evaluate(
    ({ Menu }, { label, click }) => {
      const item = Menu.getApplicationMenu()
        ?.items.find((i) => i.label === "Runtime")
        ?.submenu?.items.find((i) => i.label === label);
      if (!item?.enabled) return false;
      if (click) item.click();
      return true;
    },
    { label, click },
  );
}

/** Record a coarse diagnostic only on an actual failure. The state of the
 * console can never substitute for the window acquiring focus. Field 26 is
 * otherwise reserved for a second launch in the viewer-only scenarios. */
export async function expectWindowFocus(
  application: Pick<ElectronApplication, "evaluate">,
  checks: number[],
  observe: () => Promise<boolean>,
) {
  try {
    await expect.poll(observe).toBe(true);
  } catch (error) {
    checks[26] = 4;
    try {
      const state = await application.evaluate(({ powerMonitor }) => powerMonitor.getSystemIdleState(60));
      if (state === "locked") checks[26] = 3;
      if (state === "active" || state === "idle") checks[26] = 2;
    } catch {
      // The original failed assertion takes precedence over missing diagnostics.
    }
    throw error;
  }
}

export async function packageResources(page: Page, record?: (step: number, counters?: number[]) => void) {
  await page.waitForLoadState("load");
  await page.locator("#workspace > :not(script)").first().waitFor({ state: "attached", timeout: 20000 });
  const { facts, counts } = await page.evaluate((login) => {
    const resources = performance.getEntriesByType("resource").map((r) => r.name);
    const docs = performance.getEntriesByType("navigation");
    // Chromium may omit custom-scheme modules from Resource Timing. Check the
    // exact entry, the mounted React tree and each active stylesheet as well.
    const scripts = [...document.scripts];
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')];
    const styles = [...document.styleSheets].filter((sheet) => sheet.href);
    const script = (value: string) => /^ocw-app:\/\/workspace\/assets\/[a-zA-Z0-9_-]+\.js$/.test(value);
    const style = (value: string) => /^ocw-app:\/\/workspace\/assets\/[a-zA-Z0-9_-]+\.css$/.test(value);
    const root = document.getElementById("workspace");
    const external = scripts.filter((s) => s.hasAttribute("src"));
    const modules = external.filter((s) => s.type === "module");
    const local = modules.filter((s) => script(s.src));
    const inline = scripts.filter((s) => !s.hasAttribute("src"));
    const theme = inline.filter(
      (s) => s.type === "text/plain" && s.id === "ocw-installed-theme" && root?.contains(s),
    );
    const counts = [
      scripts.length,
      external.length,
      modules.length,
      local.length,
      inline.length,
      theme.length,
      inline.filter((s) => s.type === "module").length,
      inline.filter(
        (s) => s.type === "" || s.type === "text/javascript" || s.type === "application/javascript",
      ).length,
      inline.filter((s) => s.type === "application/json").length,
      Number((root?.childElementCount ?? 0) > 1),
    ];
    return {
      counts,
      facts: [
        Number(docs.length === 1 && docs[0]?.name === login && location.href === login),
        Number(
          external.length === 1 &&
            local.length === 1 &&
            inline.length === 1 &&
            theme.length === 1 &&
            (root?.childElementCount ?? 0) > 1,
        ),
        Number(
          links.length > 0 &&
            links.every(
              (link) =>
                style(link.href) && styles.some((sheet) => sheet.href === link.href && !sheet.disabled),
            ) &&
            styles.every((sheet) => !!sheet.href && style(sheet.href)),
        ),
        Number(
          resources.every(
            (name) =>
              !/(?:\.js|\.css|\.mjs)(?:[?#]|$)/i.test(name) ||
              script(name) ||
              style(name) ||
              name === "ocw-app://workspace/pdfjs/6.5.438/pdf.worker.min.mjs",
          ),
        ),
      ],
    };
  }, login);
  record?.(450 + facts.reduce((mask, n, index) => mask + (n << index), 0), counts);
  // Only counts and fixed category flags may reach the private test output.
  expect([...facts, ...counts]).toEqual([1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 0, 0, 0, 1]);
}

export async function workspaceApplication(
  mode: "ordinary" | "proof" = "proof",
  loopback?: string,
  record?: (step: number, counters?: number[]) => void,
  // ADR-0133 relaunch proof: `keep` leaves the profile on close; `reuse` starts an already onboarded profile again.
  options: { keep?: boolean; reuse?: { base: string; server: string } } = {},
) {
  const { reuse } = options;
  let keep = options.keep ?? false;
  record?.(401);
  if (
    loopback !== undefined &&
    (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(loopback) || new URL(loopback).origin !== loopback)
  )
    throw new Error("Expected a disposable local API");
  const build = process.env.OCW_PACKAGE_TEST_ROOT;
  if (!build || realpathSync(build) !== build) throw new Error("Missing isolated build");
  const ordinary = mode === "ordinary";
  if (mode !== packageMode() || (ordinary && !loopback)) throw new Error("Invalid package target");
  const root = join(build, "stage");
  const { source, tools, fixture, receipt } = JSON.parse(readFileSync(join(build, "target.json"), "utf8"));
  const input = { root, source, tools, fixture, mode, platform: process.platform, arch: process.arch };
  const executablePath = verifyWorkspacePackage(input, receipt);
  record?.(402);
  if (reuse && (!ordinary || realpathSync(reuse.base) !== reuse.base))
    throw new Error("Expected a kept ordinary profile");
  // A Unix-domain socket must also fit when the build lives in a deep private runner root.
  const base =
    reuse?.base ??
    mkdtempSync(join(ordinary && process.platform !== "win32" ? realpathSync("/tmp") : build, "ocw-w-"));
  const home = join(base, "home"),
    profile = join(base, "profile"),
    runtime = join(base, "runtime");
  if (reuse) {
    for (const dir of [home, profile, runtime])
      if (!lstatSync(dir).isDirectory()) throw new Error("Expected a kept ordinary profile");
  } else {
    for (const dir of [home, profile, runtime]) mkdirSync(dir, { mode: 0o700 });
    writeFileSync(
      join(profile, "update-check.json"),
      JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
      { mode: 0o600, flag: "wx" },
    );
    if (ordinary)
      writeFileSync(join(profile, "desktop.json"), JSON.stringify({ version: 1, quickChatShortcut: "off" }), {
        mode: 0o600,
        flag: "wx",
      });
  }
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    OCW_HOME: runtime,
    OCW_DESKTOP_USER_DATA: profile,
    ...(!ordinary && loopback ? { OCW_PACKAGED_LOGIN_LOOPBACK: loopback } : {}),
    OCW_RUNTIME_UPDATES: "off",
    TMPDIR: base,
    TEMP: base,
    TMP: base,
    LANG: "en_US.UTF-8",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "SystemRoot", "COMSPEC"]) {
    const v = process.env[key];
    if (v) env[key] = v;
  }
  record?.(403);
  const application = await electron.launch({
    executablePath,
    cwd: base,
    env,
    timeout: 45000,
    args: process.platform === "darwin" ? ["--use-mock-keychain"] : [],
  });
  let requests = 0;
  const web = createServer((connection) => {
    requests++;
    connection.destroy();
  });
  let verified = false;
  const close = async () => {
    try {
      if (ordinary && verified && readPidfile(pidfilePath(runtime))) {
        await expect
          .poll(() => runtimeCommand(application, "Stop runtime", true), { timeout: 30000 })
          .toBe(true);
        await expect.poll(() => !readPidfile(pidfilePath(runtime)), { timeout: 30000 }).toBe(true);
      }
    } finally {
      try {
        await application.close();
      } finally {
        if (web.listening) await new Promise<void>((resolve) => web.close(() => resolve()));
        if (!keep && ordinary && !readPidfile(pidfilePath(runtime)) && realpathSync(base) === base)
          rmSync(base, { recursive: true, force: false, maxRetries: 3 });
      }
    }
    expect(requests).toBe(0);
  };
  try {
    record?.(404);
    const identity = await application.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      exe: process.execPath,
      profile: app.getPath("userData"),
      appPath: app.getAppPath(),
      proof: app.getName() === "OCW_PACKAGED_LOGIN_TEST_ENTRY",
    }));
    if (
      !identity.packaged ||
      identity.proof !== (mode === "proof") ||
      realpathSync(identity.exe) !== executablePath ||
      realpathSync(identity.profile) !== profile ||
      !realpathSync(identity.appPath).startsWith(root + (process.platform === "win32" ? "\\" : "/")) ||
      !identity.appPath.endsWith("app.asar")
    )
      throw new Error("Unexpected installed application");
    verified = true;
    record?.(405);
    let page = await application.firstWindow();
    let server = reuse?.server ?? loopback ?? "https://workspace.invalid";
    if (reuse) {
      // The kept profile is already onboarded, so startup opens the main workspace window directly.
      await expect(page).toHaveURL(login, { timeout: 30000 });
    } else if (ordinary && loopback) {
      web.listen({ host: "127.0.0.1", port: 0, exclusive: true });
      await once(web, "listening");
      const address = web.address();
      if (!address || typeof address === "string" || address.address !== "127.0.0.1") throw new Error();
      server = `http://127.0.0.1:${address.port}`;
      record?.(406);
      await expect(page.locator("#web-url")).toHaveValue("http://localhost:3000");
      expect(await runtimeCommand(application, "Quick chat")).toBe(false);
      record?.(407);
      await page.fill("#web-url", server);
      await page.click("summary");
      await page.fill("#api-url", loopback);
      await page.click("#server-submit");
      record?.(408);
      await page.click("#pair-skip");
      const next = application.waitForEvent("window");
      const onboarding = page;
      record?.(409);
      await onboarding.click("#open-workspace");
      page = await next;
      record?.(410);
      await expect(page).toHaveURL(login, { timeout: 30000 });
      await expect.poll(() => onboarding.isClosed()).toBe(true);
      record?.(411);
      await packageResources(page, record);
      record?.(412);
      expect(await runtimeCommand(application, "Quick chat")).toBe(false);
      expect(requests).toBe(0);
    }
    {
      record?.(413);
      const partition = `ocw-workspace-${createHash("sha256").update(server).digest("hex")}`;
      const ok = await application.evaluate(({ session, BrowserWindow }, id) => {
        const wins = BrowserWindow.getAllWindows();
        const contents = wins[0]?.webContents;
        const selected = session.fromPartition(id, { cache: false });
        return (
          wins.length === 1 &&
          contents?.session === selected &&
          selected !== session.defaultSession &&
          !selected.isPersistent() &&
          contents.getURL() === "ocw-app://workspace/login" &&
          contents.getType() === "window"
        );
      }, partition);
      if (!ok) throw new Error("Unexpected workspace window");
    }
    record?.(414);
    return { application, page, ordinary, close, server, base, profile };
  } catch (error) {
    // A profile this call created is never kept after a failed start; a reused one belongs to its caller.
    if (!reuse) keep = false;
    await close().catch(() => {});
    throw error;
  }
}
