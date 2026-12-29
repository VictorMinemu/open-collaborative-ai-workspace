import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DeviceList, RuntimeDistManifest } from "@ocw/contracts";
import {
  type APIRequestContext,
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  request,
  test,
} from "@playwright/test";
import { controlSocketPath } from "../src/main/control-client";
import { pidfilePath, readPidfile } from "../src/main/pidfile";
import { chatWindowKeys, checkAgentDesktop, desktopTargets } from "./chmu-agent";
import { approveDesktop, localStatus } from "./support/local-folders";
import {
  installedSignIn,
  packageResources,
  runtimeCommand,
  trackDesktopProcess,
} from "./support/workspace-application";

import { checkWorkZoneAlerts } from "./work-zone-alerts";
import { checkWorkZoneCoordination } from "./work-zone-coordination";
import { checkWorkZoneEditor } from "./work-zone-editor";

const protectedRun = process.env.OCW_CHMU_EVIDENCE === "1";
const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");
const shots = protectedRun
  ? desktopTargets().shots
  : (process.env.OCW_E2E_SCREENSHOT_DIR ??
    join(appDir, "..", "..", ".planning", "phases", "01-mvp-0-multiplayer-ai-chat-slice", "screenshots"));
const WEB = protectedRun ? desktopTargets().web : "http://127.0.0.1:3999";
const ADMIN = protectedRun
  ? {
      email: process.env.OCW_E2E_ADMIN_EMAIL ?? "admin@ocw.test",
      password: process.env.OCW_E2E_ADMIN_PASSWORD ?? "e2e-admin-password-123",
    }
  : { email: "desktop@example.test", password: randomUUID() };
async function isolatedStack() {
  const source = new URL("../../api/src/testing.ts", import.meta.url).href;
  const fixture: {
    TEST_SETUP_TOKEN: string;
    startTestStack(input: {
      env: {
        OCW_PUBLIC_WEB_URL: string;
        OCW_PUBLIC_API_URL: string;
        OCW_MODEL_PROVIDER: "mock";
        OCW_SEARCH_RATE_LIMIT_PER_MINUTE: string;
      };
    }): Promise<{
      baseUrl: string;
      env: { OCW_PUBLIC_WEB_URL: string; OCW_PUBLIC_API_URL: string };
      stop(): Promise<void>;
    }>;
  } = await import(source);
  const storageSource = new URL("../../api/src/testing-storage.ts", import.meta.url).href;
  const {
    startTestStorage,
  }: {
    startTestStorage(): Promise<{ env: Record<string, string>; stop(): Promise<void> }>;
  } = await import(storageSource);
  const host = "127.0.0.1";
  const connections = new Set<Socket>();
  let port = 0;
  const relay = createServer((client) => {
    if (!port || connections.size >= 48) {
      client.destroy();
      return;
    }
    const upstream = connect({ host, port });
    const release = () => {
      for (const socket of [client, upstream]) {
        connections.delete(socket);
        socket.destroy();
      }
    };
    for (const socket of [client, upstream]) {
      connections.add(socket);
      socket.once("error", release);
      socket.once("close", release);
    }
    client.pipe(upstream).pipe(client);
  });
  relay.listen({ host, port: 0, exclusive: true });
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string" || address.address !== host)
    throw Error("Missing fixture address");
  const url = `http://127.0.0.1:${address.port}`;
  let stack: Awaited<ReturnType<typeof fixture.startTestStack>> | undefined;
  let storage: Awaited<ReturnType<typeof startTestStorage>> | undefined;
  const close = async () => {
    port = 0;
    for (const socket of connections) socket.destroy();
    if (relay.listening) await new Promise<void>((resolve) => relay.close(() => resolve()));
    try {
      await stack?.stop();
    } finally {
      await storage?.stop();
    }
  };
  try {
    // The detached viewer must open a real file for the same signed-in member.
    storage = await startTestStorage();
    stack = await fixture.startTestStack({
      env: {
        ...storage.env,
        OCW_MODEL_PROVIDER: "mock",
        OCW_SEARCH_RATE_LIMIT_PER_MINUTE: "100",
        OCW_PUBLIC_WEB_URL: WEB,
        OCW_PUBLIC_API_URL: url,
      },
    });
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(stack.baseUrl)) throw Error("Expected an isolated API");
    port = Number(new URL(stack.baseUrl).port);
    if (!port || port === address.port) throw Error("Wrong API target");
    const response = await fetch(`${url}/api/v1/setup`, {
      method: "POST",
      headers: { origin: WEB, "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ ...ADMIN, token: fixture.TEST_SETUP_TOKEN, name: "Member", orgName: "Smoke" }),
    });
    await response.body?.cancel();
    expect(response.status).toBe(200);
    return { url, close, stack };
  } catch (error) {
    await close();
    throw error;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let app: ElectronApplication;
let launched: ReturnType<typeof trackDesktopProcess>;
let startupSignals = 0;
/** Numeric flags only. Never retain console messages, stack traces, URLs or user data. */
function startupSignal(line: string) {
  const signals = [
    /Cannot find module|MODULE_NOT_FOUND/u,
    /uncaught exception|UnhandledPromiseRejection/iu,
    /TypeError|ReferenceError/u,
    /EPERM|EACCES/u,
    /ENOENT/u,
    /not permitted|not supported/iu,
    /failed to load/iu,
    /window.*closed/iu,
    /SyntaxError/u,
    /ERR_REQUIRE_ESM/u,
    /err_invalid_arg_type/iu,
  ];
  for (const [index, re] of signals.entries()) if (re.test(line)) startupSignals |= 1 << index;
}
let stack: Awaited<ReturnType<typeof isolatedStack>> | undefined;
let actor: APIRequestContext | undefined;

async function pairDesktop(page: Page, apiUrl: string) {
  const owner = await request.newContext({ baseURL: apiUrl, extraHTTPHeaders: { origin: WEB } });
  actor = owner;
  const login = await owner.post("/api/auth/sign-in/email", { data: ADMIN, maxRedirects: 0 });
  expect(login.ok()).toBe(true);
  const name = "Demo MacBook";
  const denied = await approveDesktop(page, owner, name, "deny");
  const code = await approveDesktop(page, owner, name);
  await expect(page.locator("#done-title")).toHaveText("This computer is paired");
  const raw = readFileSync(join(userData, "desktop.json"), "utf8");
  const stored = JSON.parse(raw);
  expect(stored.apiUrl === apiUrl && stored.webUrl === WEB).toBe(true);
  expect(
    !!stored.encryptedBinding && !stored.encryptedPending && !stored.encryptedToken && stored.legacyRetired,
  ).toBe(true);
  expect([denied, code, ADMIN.password, "ocwd_"].some((secret) => raw.includes(secret))).toBe(false);
  expect(existsSync(join(ocwHome, "device-token"))).toBe(false);
  const list = await owner.get("/api/v1/devices", { maxRedirects: 0 });
  expect(list.status()).toBe(200);
  const paired = DeviceList.parse(await list.json()).devices.find((device) => device.id === stored.deviceId);
  expect(paired?.name).toBe(name);
  expect(paired?.platform).toBe(process.platform);
  if (!paired) throw Error("No reviewed device");
  return paired.id;
}

let userData: string;
let ocwHome: string;
let syntheticHome: string;

// Exercise the actual distribution, including the compiled folder helper, without
// changing how installed software resolves its daemon or touching developer files.
function stageSmokeDesktop(profile: string) {
  const root = mkdtempSync(join(profile, "smoke-app-"));
  const application = join(root, "desktop");
  const daemon = join(root, "local-runtime");
  const source = join(appDir, "..", "local-runtime");
  mkdirSync(application);
  cpSync(join(appDir, "package.json"), join(application, "package.json"));
  for (const dir of ["main", "preload", "renderer", "assets"])
    cpSync(join(appDir, "dist", dir), join(application, "dist", dir), { recursive: true });
  const build = pathToFileURL(join(source, "scripts", "build-bundle.mjs")).href;
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      protectedRun
        ? "const {buildBundle} = await import(process.argv[1]); await buildBundle({out:process.argv[2],desktop:true});"
        : "const {buildDesktopEditorSmoke} = await import(process.argv[1]); await buildDesktopEditorSmoke(process.argv[2]);",
      build,
      daemon,
    ],
    { cwd: source, stdio: "pipe", timeout: 120000 },
  );
  const dist = RuntimeDistManifest.parse(JSON.parse(readFileSync(join(daemon, "manifest.json"), "utf8")));
  const hash = (file: string) =>
    createHash("sha256")
      .update(readFileSync(join(daemon, file)))
      .digest("hex");
  if (dist.file !== "ocw-runtime.mjs" || hash(dist.file) !== dist.sha256)
    throw Error("Unexpected desktop runtime");
  if (process.platform === "darwin" || process.platform === "linux") {
    const item = dist.folderHelpers?.find((h) => h.arch === process.arch && h.platform === process.platform);
    if (!item || item.sha256 !== hash("ocw-folders")) throw Error("Missing native folder helper");
  }
  // Use only already installed dependencies in this disposable smoke layout.
  symlinkSync(realpathSync(join(source, "node_modules")), join(daemon, "node_modules"), "junction");
  mkdirSync(join(daemon, "bin"));
  writeFileSync(join(daemon, "package.json"), '{"type":"module"}\n', { flag: "wx" });
  writeFileSync(
    join(daemon, "bin", "ocw-runtime"),
    '#!/usr/bin/env node\nawait import("../ocw-runtime.mjs");\n',
    { flag: "wx", mode: 0o700 },
  );
  return application;
}
let smokeApplication: string;

test.beforeAll(async () => {
  test.setTimeout(180000);
  mkdirSync(shots, { recursive: true });
  if (!protectedRun) stack = await isolatedStack();
  // The protected run shares the disposable, short-path environment of quick-chat.
  ocwHome = realpathSync(mkdtempSync("/tmp/ocwe-"));
  userData = protectedRun ? ocwHome : mkdtempSync(join(tmpdir(), "ocw-desktop-e2e-"));
  const env: Record<string, string> = { OCW_RUNTIME_UPDATES: "off" };
  writeFileSync(
    join(userData, "update-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
    { mode: 0o600, flag: "wx" },
  );
  writeFileSync(join(userData, "desktop.json"), JSON.stringify({ version: 1, quickChatShortcut: "off" }), {
    mode: 0o600,
    flag: "wx",
  });
  if (protectedRun) {
    syntheticHome = ocwHome;
    env.HOME = ocwHome;

    for (const key of [
      "PATH",
      "LANG",
      "TMPDIR",
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
      "SystemRoot",
    ]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  } else {
    // Test the home-folder refusal against an empty fixture. Keep the
    // developer's profile, keychain and isolated stack configuration out of Electron.
    syntheticHome = realpathSync(mkdtempSync(join(userData, "home-")));
    // Only this isolated stack receives fake adapters and the recording registration.
    env.OCW_RUNTIME_FAKE = "1";
    writeFileSync(join(ocwHome, "editor-smoke"), "OCW_TEST_ONLY_SESSION_EDITOR_V1", {
      mode: 0o600,
      flag: "wx",
    });
    Object.assign(env, {
      HOME: syntheticHome,
      USERPROFILE: syntheticHome,
      GIT_CONFIG_NOSYSTEM: "1",
    });
    for (const k of [
      "PATH",
      "LANG",
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
      "SystemRoot",
      "COMSPEC",
      "TEMP",
      "TMP",
      "TMPDIR",
    ]) {
      const value = process.env[k];
      if (value) env[k] = value;
    }
  }
  const pinned =
    protectedRun && process.env.ELECTRON_OVERRIDE_DIST_PATH
      ? realpathSync(createRequire(import.meta.url)("electron") as string)
      : null;
  smokeApplication = stageSmokeDesktop(userData);
  app = await electron.launch({
    ...(pinned ? { executablePath: pinned } : {}),
    // Capture in sRGB so Chromium never embeds the machine's display profile in protected evidence.
    args: [
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      ...(protectedRun ? ["--force-color-profile=srgb"] : []),
      smokeApplication,
    ],
    cwd: smokeApplication,
    env: { ...env, OCW_DESKTOP_USER_DATA: userData, OCW_HOME: ocwHome, OCW_WEB_URL: WEB },
  });
  launched = trackDesktopProcess(app);
  if (protectedRun) {
    launched.child.stderr?.on("data", (data: Buffer) => startupSignal(data.toString("utf8")));
    app.on("console", (m) => startupSignal(m.text()));
  }
});

test.afterAll(async () => {
  try {
    if (launched?.active()) {
      const pending = app.windows().find((p) => p.url().endsWith("/onboarding/index.html"));
      if (
        await pending
          ?.locator("#pair-cancel")
          .isVisible()
          .catch(() => false)
      )
        await pending?.click("#pair-cancel");
      if (ocwHome && readPidfile(pidfilePath(ocwHome))) await stopRuntime();
    }
  } finally {
    await launched?.close().catch(() => undefined);
    await actor?.dispose();
    await stack?.close();
  }
  if (!ocwHome || !userData || readPidfile(pidfilePath(ocwHome))) return;
  if (userData !== ocwHome) rmSync(userData, { recursive: true, force: true });
  rmSync(ocwHome, { recursive: true, force: true });
});

async function stopRuntime() {
  await expect.poll(() => runtimeCommand(app, "Stop runtime", true), { timeout: 30000 }).toBe(true);
  await expect.poll(() => !!readPidfile(pidfilePath(ocwHome)), { timeout: 30000 }).toBe(false);
}

async function onboardingPage(): Promise<Page> {
  if (!protectedRun) {
    const page = await app.firstWindow();
    await page.waitForSelector("#web-url");
    return page;
  }
  // The background runtime can create a window before the onboarding renderer.
  // Wait for the actual local onboarding document, never a remote page.
  const local = () =>
    app
      .windows()
      .find((win) => win.url().startsWith("file:") && win.url().endsWith("/renderer/onboarding/index.html"));
  try {
    await expect.poll(() => Boolean(local()), { timeout: 18000 }).toBe(true);
    const page = local();
    if (!page) throw new Error("Missing local onboarding");
    await page.waitForSelector("#web-url", { timeout: 9000 });
    return page;
  } catch {
    const counts = await Promise.all(
      app.windows().map(async (win) => [
        Number(win.url().startsWith("file:")),
        Number(win.url().endsWith("/onboarding/index.html")),
        Number(win.url() === "about:blank"),
        Number(win.url().startsWith("chrome-error:")),
        await win
          .locator("#web-url")
          .count()
          .catch(() => -1),
      ]),
    );
    const readiness = await app
      .evaluate(
        ({ app: current, BrowserWindow, webContents }, [dir, profile]) => [
          Number(current.isReady()),
          Number(current.getAppPath() === dir),
          Number(current.getPath("userData") === profile),
          Number(current.getName() === "OCW"),
          BrowserWindow.getAllWindows().length,
          webContents.getAllWebContents().length,
        ],
        [smokeApplication, userData],
      )
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : "";
        startupSignal(reason);
        return [-1, Number(/closed|disconnected/iu.test(reason)), Number(/serializ/iu.test(reason))];
      });
    throw new Error(
      "Desktop windows " +
        [
          startupSignals,
          counts.length,
          launched.child.exitCode ?? -1,
          Number(!!launched.child.signalCode),
          ...readiness,
          ...counts.flat(),
        ].join(","),
    );
  }
}

test("onboarding → pairing → main window, hardened and supervised", async () => {
  test.setTimeout(180000);
  const page = await onboardingPage();
  await page.setViewportSize({ width: 560, height: 700 }).catch(() => undefined);

  // Sandboxed, isolated renderer: only the narrow bridge exists.
  const surface = await page.evaluate(() => ({
    bridge: typeof (window as unknown as { ocwOnboarding?: unknown }).ocwOnboarding,
    require: typeof (window as unknown as { require?: unknown }).require,
    process: typeof (window as unknown as { process?: unknown }).process,
  }));
  expect(surface).toEqual({ bridge: "object", require: "undefined", process: "undefined" });

  await expect(page.locator("#web-url")).toHaveValue(WEB);
  await page.waitForTimeout(400);
  if (!protectedRun) await page.screenshot({ path: join(shots, "desktop-onboarding-server.png") });

  // Bad URL is refused with a clear message.
  await page.fill("#web-url", "ftp://example.com");
  await page.click("#server-submit");
  await expect(page.locator("#server-error")).toContainText("http");

  const apiUrl = stack?.url ?? desktopTargets().api;
  await page.fill("#web-url", WEB);
  await page.click("summary");
  await page.fill("#api-url", apiUrl);
  await page.click("#server-submit");
  await expect(page.locator('[data-step="pair"]')).toBeVisible();
  // The field the keyboard is on, read from the page: toBeFocused also needs the window in front, which would take
  // the screen from whoever is using this computer.
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.id), { timeout: 15000 })
    .toBe("device-name");
  await page.fill("#device-name", "Demo MacBook");
  await expect(page.locator("#device-name")).toHaveValue("Demo MacBook");
  if (!protectedRun) await page.screenshot({ path: join(shots, "desktop-onboarding-pair.png") });

  const deviceId = await pairDesktop(page, apiUrl);

  // Daemon supervised on the Unix socket; runtime detection arrives.
  await expect(page.locator('[data-check="runtime"] .state')).not.toHaveText("Starting…", {
    timeout: 30_000,
  });
  await expect(page.locator('[data-check="claude-code"] .state')).not.toHaveText("Checking…", {
    timeout: 30_000,
  });
  await page.waitForTimeout(500);
  if (!protectedRun) await page.screenshot({ path: join(shots, "desktop-onboarding-done.png") });
  expect(existsSync(controlSocketPath(ocwHome))).toBe(true);
  const owner = readPidfile(pidfilePath(ocwHome));
  if (!owner || !("instanceId" in owner) || owner.phase !== "daemon" || owner.pid <= 1)
    throw Error("Missing supervised runtime");
  const { pid } = owner;
  expect(alive(pid)).toBe(true);
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const bridge = (
            window as unknown as { ocwOnboarding: { status(): Promise<{ paired: boolean; daemon: string }> } }
          ).ocwOnboarding;
          const status = await bridge.status();
          return status.paired && status.daemon === "running";
        }),
      { timeout: 30000 },
    )
    .toBe(true);

  // The private network session must be established before any native action.
  const mainPromise = app.waitForEvent("window");
  await page.click("#open-workspace");
  const main = await mainPromise;
  await main.waitForLoadState("domcontentloaded");
  await expect(main).toHaveURL("ocw-app://workspace/login");
  await packageResources(main);
  expect(
    await main.evaluate(() =>
      window.ocwDesktop.status().then(
        () => false,
        () => true,
      ),
    ),
  ).toBe(true);
  await installedSignIn(main, ADMIN);
  await expect(main.getByTestId("app-shell")).toBeVisible({ timeout: 20000 });
  const bridge = await main.evaluate(async () => {
    const d = (window as unknown as { ocwDesktop: Record<string, unknown> }).ocwDesktop;
    const status = await (d.status as () => Promise<{ state: string; paired: boolean }>)();
    const projects = await (d.listProjects as () => Promise<unknown[]>)();
    return {
      isDesktop: d.isDesktop,
      keys: Object.keys(d).sort(),
      state: status.state,
      paired: status.paired,
      projects,
    };
  });
  expect(bridge.isDesktop).toBe(true);
  // Only the primary top frame receives the complete folder and session editor preload, and the title bar's calls
  // (ADR-0162): the app update everywhere, the OCW menu and the buttons' colours on Windows and Linux.
  expect(bridge.keys).toEqual(
    [
      ...chatWindowKeys,
      "appUpdate",
      "appUpdateAction",
      "applyFolderSelection",
      "chooseLocalFolder",
      "compareFolderFile",
      "compareFolderResult",
      "confirmFolderExport",
      "listFolderRecovery",
      "localFolderDevice",
      "manageLocalFolder",
      "onAppUpdate",
      "previewFolderExport",
      "saveFolderRecovery",
      "sessionEditor",
      "stopFolderSelection",
      ...(process.platform === "darwin" ? [] : ["setTitleBarTheme", "showAppMenu"]),
    ].sort(),
  );

  // CHAT-10: the web app sets the dock/taskbar badge through the one validated channel.
  const setBadge = (n: unknown) =>
    main.evaluate(
      (v) =>
        (window as unknown as { ocwDesktop: { setBadgeCount: (n: unknown) => Promise<void> } }).ocwDesktop
          .setBadgeCount(v)
          .then(() => "ok")
          .catch((e: Error) => e.message),
      n,
    );
  expect(await setBadge(3)).toBe("ok");
  if (process.platform === "darwin") expect(await app.evaluate(({ app: a }) => a.getBadgeCount())).toBe(3);
  // Out of range reaches the main process and is refused there (the payload is never echoed).
  expect(await setBadge(100000)).toMatch(/invalid arguments/);
  expect(await setBadge(0)).toBe("ok");
  if (process.platform === "darwin") expect(await app.evaluate(({ app: a }) => a.getBadgeCount())).toBe(0);
  expect(bridge.paired).toBe(true);
  expect(["connecting", "online"]).toContain(bridge.state);
  expect(bridge.projects).toEqual([]);
  const sameFolderChannelOwner = async () => {
    const status = await localStatus(main).catch(() => null);
    return status?.connected === true && status.deviceId === deviceId;
  };
  if (process.platform === "darwin" || process.platform === "linux")
    await expect.poll(sameFolderChannelOwner, { timeout: 15000 }).toBe(true);

  // Add project: stub only the native folder picker (main process), then go through the real
  // validation + daemon registration. Web content never sees the absolute path.
  // (Not under OCW_HOME or the app profile: both are refused as projects.)
  const repo = join(realpathSync(mkdtempSync(join(tmpdir(), "ocw-repo-"))), "demo-repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo], {
    env: {
      PATH: process.env.PATH,
      HOME: syntheticHome,
      USERPROFILE: syntheticHome,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  const pick = async (path: string) =>
    app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [p],
      })) as typeof dialog.showOpenDialog;
    }, path);
  const addProject = () =>
    main.evaluate(() =>
      (window as unknown as { ocwDesktop: { addProject: () => Promise<unknown> } }).ocwDesktop.addProject(),
    );
  await pick(syntheticHome);
  expect(await addProject()).toMatchObject({
    ok: false,
    canceled: false,
    error: expect.stringMatching(/home folder/),
  });
  await pick(repo);
  const added = (await addProject()) as { ok: boolean; project: Record<string, unknown> };
  expect(added).toMatchObject({ ok: true });
  expect(added.project.name).toBe("demo-repo");
  expect(JSON.stringify(added)).not.toContain(repo);
  expect(added).not.toHaveProperty("notice");
  // A folder without git is a project too: registered as it is, with a short note (folder name only).
  const plain = join(dirname(repo), "plain-notes");
  mkdirSync(plain);
  await pick(plain);
  const addedPlain = (await addProject()) as {
    ok: boolean;
    notice?: string;
    project: Record<string, unknown>;
  };
  expect(addedPlain).toMatchObject({
    ok: true,
    project: { name: "plain-notes", defaultBranch: null },
    notice: "plain-notes has no git repository: sessions work; changes and worktrees are off.",
  });
  expect(JSON.stringify(addedPlain)).not.toContain(plain);
  expect(existsSync(join(plain, ".git"))).toBe(false);
  const listed = await main.evaluate(() =>
    (
      window as unknown as { ocwDesktop: { listProjects: () => Promise<unknown[]> } }
    ).ocwDesktop.listProjects(),
  );
  expect(listed).toHaveLength(2);
  expect(JSON.stringify(listed)).not.toContain(repo);

  // Stop the supervised child, keep the owner in the bundled renderer and
  // require a new signed connection for the same installation and projects.
  await stopRuntime();
  const replaced = async () => !alive(pid) && !readPidfile(pidfilePath(ocwHome));
  await expect.poll(replaced, { timeout: 15000 }).toBe(true);
  await expect.poll(() => runtimeCommand(app, "Start runtime"), { timeout: 15000 }).toBe(true);
  expect(await runtimeCommand(app, "Start runtime", true)).toBe(true);
  await expect
    .poll(
      () =>
        main
          .evaluate(async () => {
            const status = await window.ocwDesktop.status();
            return status.daemon === "running" && status.paired && status.state === "online";
          })
          .catch(() => false),
      { timeout: 30000 },
    )
    .toBe(true);
  const successor = readPidfile(pidfilePath(ocwHome));
  if (
    !successor ||
    !("instanceId" in successor) ||
    successor.phase !== "daemon" ||
    successor.pid <= 1 ||
    successor.instanceId === owner.instanceId ||
    successor.pid === owner.pid
  )
    throw Error("The supervised runtime did not restart");
  expect(alive(successor.pid)).toBe(true);
  if (process.platform === "darwin" || process.platform === "linux")
    await expect.poll(sameFolderChannelOwner, { timeout: 15000 }).toBe(true);
  expect(existsSync(join(ocwHome, "device-token"))).toBe(false);
  expect(await main.evaluate(() => window.ocwDesktop.listProjects().then((rows) => rows.length))).toBe(2);
  const reviewer = actor;
  if (!reviewer) throw Error("Missing synthetic fixture");
  await expect
    .poll(
      async () => {
        const response = await reviewer.get("/api/v1/devices", { maxRedirects: 0 });
        if (response.status() !== 200) return false;
        const parsed = DeviceList.safeParse(await response.json());
        return (
          parsed.success &&
          parsed.data.devices.some(
            (d) =>
              d.id === deviceId &&
              d.status === "online" &&
              d.hostKind === "desktop" &&
              d.projectCount === 2 &&
              d.revokedAt === null,
          )
        );
      },
      { timeout: 15000 },
    )
    .toBe(true);

  await main.evaluate(() => {
    location.href = "file:///ocw-unavailable";
  });
  await main.waitForTimeout(500);
  await expect(main).toHaveURL("ocw-app://workspace/login");
  if (protectedRun) {
    if (!actor) throw new Error("Missing synthetic fixture");
    await checkAgentDesktop(app, main, actor);
  } else {
    if (!stack) throw Error("Missing signed-in smoke fixture");
    await main.screenshot({ path: join(shots, "desktop-main-window.png") });
    const local = stack.stack;
    await checkWorkZoneEditor(app, main, reviewer, { repo, deviceId, home: ocwHome, apiUrl }, () =>
      checkWorkZoneAlerts(app, main, local, ADMIN, checkWorkZoneCoordination),
    );
  }
  // Ordinary quit leaves the daemon running. Stop this test's daemon
  // explicitly, then verify the supervised PID and ownership file are gone.
  await stopRuntime();
  await launched.close();
  await expect.poll(() => alive(successor.pid), { timeout: 10_000 }).toBe(false);
  expect(existsSync(join(ocwHome, "desktop-daemon.pid"))).toBe(false);
  rmSync(dirname(repo), { recursive: true, force: false });
});
