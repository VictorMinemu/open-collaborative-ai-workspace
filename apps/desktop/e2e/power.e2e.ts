// Development-only attachment to the ordinary package before debugger hardening.
// Inject Electron notifications here. Physical sleep and signed release checks run separately.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, sep } from "node:path";
import { DeviceList } from "@ocw/contracts";
import {
  type APIRequestContext,
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  request,
  test,
} from "@playwright/test";
import { verifyWorkspacePackage } from "../scripts/workspace-artifact";
import { pidfilePath, processState, readPidfile } from "../src/main/pidfile";
import { approveDesktop } from "./support/local-folders";
import {
  installedSignIn,
  packageMode,
  runtimeCommand,
  trackDesktopProcess,
} from "./support/workspace-application";

// Keep the Node-only API fixture out of the desktop's DOM type graph.
interface Fixture {
  TEST_SETUP_TOKEN: string;
  startTestStack(options: { useListenerOrigin: true; env: { OCW_PUBLIC_WEB_URL: string } }): Promise<{
    baseUrl: string;
    built: {
      deviceHub: {
        park(...args: unknown[]): Promise<boolean>;
        resume(...args: unknown[]): Promise<void>;
      };
    };
    stop(): Promise<void>;
  }>;
}
const deadline = { timeout: 30000 };

function receipt(home: string) {
  const current = readPidfile(pidfilePath(home));
  if (
    !current ||
    !("instanceId" in current) ||
    current.phase !== "daemon" ||
    current.pid <= 1 ||
    processState(current.pid) !== "live"
  )
    throw Error("No live supervised process");
  return current;
}
async function login(page: Page, user: { email: string; password: string }) {
  await expect(page).toHaveURL("ocw-app://workspace/login", deadline);
  await expect(page.getByTestId("login-form")).toBeVisible(deadline);
  expect(
    await page.evaluate(() =>
      window.ocwDesktop.status().then(
        () => false,
        () => true,
      ),
    ),
  ).toBe(true);
  await installedSignIn(page, user);
  await expect(page.getByTestId("app-shell")).toBeVisible(deadline);
}
async function notification(application: ElectronApplication, event: "suspend" | "resume") {
  await application.evaluate(({ powerMonitor }, name) => {
    powerMonitor.emit(name);
    powerMonitor.emit(name);
  }, event);
}

test("ordinary development shell wakes one signed daemon and reopens its project", async () => {
  test.setTimeout(180000);
  const build = process.env.OCW_PACKAGE_TEST_ROOT;
  if (
    !build ||
    realpathSync(build) !== build ||
    process.env.OCW_CHMU_EVIDENCE !== "1" ||
    process.env.OCW_RELEASE_BUILD ||
    process.env.ELECTRON_OVERRIDE_DIST_PATH ||
    process.env.ELECTRON_RUN_AS_NODE ||
    packageMode() !== "ordinary"
  )
    throw Error("An isolated ordinary development package is required");
  if (
    process.platform !== "darwin" &&
    (process.platform !== "linux" || process.env.OCW_DESKTOP_ADOPTION_DISPOSABLE !== "1")
  )
    throw Error("A disposable native target with an isolated keyring is required");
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
  // Short private root so the control socket also fits on macOS.
  const base = mkdtempSync(join(realpathSync("/tmp"), "ocw-p-"));
  const home = join(base, "home"),
    profile = join(base, "profile"),
    runtime = join(base, "runtime"),
    project = join(base, "work-notes");
  for (const dir of [home, profile, runtime, project]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(
    join(profile, "update-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
    { mode: 0o600, flag: "wx" },
  );
  writeFileSync(join(profile, "desktop.json"), JSON.stringify({ version: 1, quickChatShortcut: "off" }), {
    mode: 0o600,
    flag: "wx",
  });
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
  let current:
    | { app: ElectronApplication; child: ReturnType<typeof trackDesktopProcess>; verified: boolean }
    | undefined;
  const launch = async () => {
    if (current || verifyWorkspacePackage(input, proof) !== executablePath)
      throw Error("Unexpected launch state");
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
    current = { app, child: trackDesktopProcess(app), verified: false };
    const state = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      exe: process.execPath,
      profile: app.getPath("userData"),
      entry: app.getAppPath(),
      runtime: process.env.OCW_HOME,
      proof: app.getName() === "OCW_PACKAGED_LOGIN_TEST_ENTRY",
    }));
    if (
      !state.packaged ||
      state.proof ||
      realpathSync(state.exe) !== executablePath ||
      realpathSync(state.profile) !== profile ||
      state.runtime !== runtime ||
      !realpathSync(state.entry).startsWith(root + sep) ||
      !state.entry.endsWith("app.asar")
    )
      throw Error("Unexpected packaged process or profile");
    current.verified = true;
    return { app, page: await app.firstWindow() };
  };
  const quit = async () => {
    await current?.child.close();
    current = undefined;
  };
  let probes = 0;
  const web = createServer((socket) => {
    probes++;
    socket.destroy();
  });
  let stack: Awaited<ReturnType<Fixture["startTestStack"]>> | undefined;
  let owner: APIRequestContext | undefined;
  let step = 1;
  try {
    web.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    await once(web, "listening");
    const address = web.address();
    if (!address || typeof address === "string" || address.address !== "127.0.0.1")
      throw Error("Expected loopback");
    const origin = `http://127.0.0.1:${address.port}`;
    const moduleUrl = new URL("../../api/src/testing.ts", import.meta.url).href;
    const local: Fixture = await import(moduleUrl);
    stack = await local.startTestStack({ useListenerOrigin: true, env: { OCW_PUBLIC_WEB_URL: origin } });
    const api = stack.baseUrl;
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(api) || new URL(api).origin !== api || api === origin)
      throw Error("Expected a disposable loopback API");
    const hub = stack.built.deviceHub;
    let parks = 0,
      resumes = 0;
    const park = hub.park.bind(hub),
      resume = hub.resume.bind(hub);
    hub.park = (...args) => {
      parks++;
      return park(...args);
    };
    hub.resume = (...args) => {
      resumes++;
      return resume(...args);
    };
    step = 2;
    const user = { email: "owner@example.test", password: randomUUID() };
    const client = await request.newContext({ baseURL: api, extraHTTPHeaders: { origin } });
    owner = client;
    const setup = await client.post("/api/v1/setup", {
      data: { ...user, token: local.TEST_SETUP_TOKEN, name: "Owner", orgName: "Power fixture" },
      maxRedirects: 0,
    });
    expect(setup.status()).toBe(200);
    expect((await client.post("/api/auth/sign-in/email", { data: user, maxRedirects: 0 })).ok()).toBe(true);
    step = 3;
    const first = await launch();
    await first.page.fill("#web-url", origin);
    await first.page.click("summary");
    await first.page.fill("#api-url", api);
    await first.page.click("#server-submit");
    step = 4;
    await approveDesktop(first.page, client);
    await expect(first.page.locator("#done-title")).toHaveText("This computer is paired");
    const next = first.app.waitForEvent("window");
    await first.page.click("#open-workspace");
    const workspace = await next;
    step = 5;
    await login(workspace, user);
    const device = async () => {
      const response = await client.get("/api/v1/devices", { maxRedirects: 0 });
      if (!response.ok()) throw Error("Device check refused");
      const { devices } = DeviceList.parse(await response.json());
      if (devices.length !== 1 || !devices[0]) throw Error("Expected one paired device");
      return devices[0];
    };
    const paired = await device();
    const status = async (page: Page, expected: "online" | "offline") => {
      await expect
        .poll(async () => {
          const remote = await device();
          return (
            remote.id === paired.id &&
            remote.status === expected &&
            page.evaluate(async (state) => {
              const status = await window.ocwDesktop.status();
              return status.paired && status.daemon === "running" && status.state === state;
            }, expected)
          );
        }, deadline)
        .toBe(true);
    };
    await status(workspace, "online");
    const original = receipt(runtime);
    const sameOwner = () => {
      const now = receipt(runtime);
      expect(
        now.pid === original.pid &&
          now.instanceId === original.instanceId &&
          now.startedAt === original.startedAt,
      ).toBe(true);
    };
    step = 6;
    await first.app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [path],
      })) as typeof dialog.showOpenDialog;
    }, project);
    const projectId = await workspace.evaluate(async () => {
      const added = await window.ocwDesktop.addProject();
      if (!added.ok || added.project.name !== "work-notes" || "path" in added.project)
        throw Error("Project not registered");
      return added.project.localId;
    });
    const sameProject = async (page: Page) => {
      await expect
        .poll(
          () =>
            page.evaluate(async (id) => {
              const list = await window.ocwDesktop.listProjects();
              return list.length === 1 && list[0]?.localId === id && !("path" in list[0]);
            }, projectId),
          deadline,
        )
        .toBe(true);
    };
    await sameProject(workspace);
    const before = resumes;
    expect(before).toBeGreaterThan(0);
    step = 7;
    await notification(first.app, "suspend");
    await status(workspace, "offline");
    sameOwner();
    expect([parks, resumes]).toEqual([1, before]);
    step = 8;
    await notification(first.app, "resume");
    await status(workspace, "online");
    await sameProject(workspace);
    sameOwner();
    expect([parks, resumes]).toEqual([1, before + 1]);
    step = 9;
    await quit();
    sameOwner();
    const reopened = await launch();
    step = 10;
    await login(reopened.page, user);
    await status(reopened.page, "online");
    await sameProject(reopened.page);
    sameOwner();
    expect([parks, resumes]).toEqual([1, before + 1]);
    expect(probes).toBe(0);
    step = 11;
  } catch {
    // Only bounded steps may leave this suite. Do not report paths or fixture material.
    writeFileSync(join(build, "workspace-status.json"), JSON.stringify([step, ...Array(26).fill(0)]), {
      flag: "wx",
      mode: 0o600,
    });
    throw Error("Installed power check failed");
  } finally {
    try {
      if (current?.verified && current.child.active() && readPidfile(pidfilePath(runtime))) {
        await expect.poll(() => runtimeCommand(current!.app, "Stop runtime", true), deadline).toBe(true);
        await expect.poll(() => !readPidfile(pidfilePath(runtime)), deadline).toBe(true);
      }
    } finally {
      try {
        await quit();
      } finally {
        if (web.listening) await new Promise<void>((resolve) => web.close(() => resolve()));
        await owner?.dispose().finally(() => stack?.stop());
        if (!owner) await stack?.stop();
        if (!readPidfile(pidfilePath(runtime)) && realpathSync(base) === base)
          rmSync(base, { recursive: true, force: false, maxRetries: 3 });
      }
    }
  }
});
