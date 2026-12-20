import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createRelay, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { z } from "zod";
import { twelvePagePdf } from "../../../../e2e/support/pdf-fixtures";
import { installedSignIn, packageMode, workspaceApplication } from "./workspace-application";

const appDir = join(import.meta.dirname, "../..");
const repo = join(appDir, "../..");
const Seed = z.strictObject({ appId: z.uuid(), botId: z.uuid(), dmId: z.uuid() });
const localHosts = ["127.0.0.1", "localhost", "[::1]"];

export function isolatedEndpoints(env: NodeJS.ProcessEnv) {
  const web = env.OCW_E2E_BASE_URL,
    api = env.OCW_E2E_API_URL,
    viewer = env.OCW_APP_VIEWER_ORIGIN;
  if (
    env.OCW_HOME ||
    env.OCW_DESKTOP_USER_DATA ||
    env.ELECTRON_OVERRIDE_DIST_PATH ||
    env.ELECTRON_RUN_AS_NODE ||
    !web ||
    web !== `http://127.0.0.1:${env.OCW_E2E_WEB_PORT}` ||
    !api ||
    api !== `http://127.0.0.1:${env.OCW_E2E_API_PORT}` ||
    !viewer ||
    viewer !== `http://viewer.localhost:${env.OCW_E2E_API_PORT}` ||
    !env.OCW_E2E_ENV_FILE ||
    !env.COMPOSE_PROJECT_NAME ||
    !env.OCW_E2E_STORAGE_PROJECT ||
    env.OCW_E2E_STORAGE_PROJECT === env.COMPOSE_PROJECT_NAME ||
    env.OCW_MODEL_PROVIDER !== "mock" ||
    !/^\d{2}89$/.test(new URL(web).port) ||
    Number(new URL(web).port) + 1 !== Number(new URL(api).port)
  ) {
    throw new Error("Expected an isolated local desktop environment.");
  }
  const db = new URL(env.DATABASE_URL ?? "about:blank");
  if (
    !localHosts.includes(db.hostname) ||
    db.pathname !== "/ocw_e2e" ||
    db.port !== `${new URL(web).port.slice(0, 2)}02`
  )
    throw new Error("Expected the disposable database.");
  return { web, api, viewer };
}

// Resolve the already installed pin without requiring electron's auto-downloading entry point.
function localExecutable() {
  const dir = join(appDir, "node_modules/electron");
  const binary = realpathSync(join(dir, "dist", readFileSync(join(dir, "path.txt"), "utf8").trim()));
  const dist = realpathSync(join(dir, "dist"));
  if (!binary.startsWith(join(dist, "/")) || !statSync(binary).isFile())
    throw new Error("Missing pinned local Electron.");
  const built = join(appDir, "dist/main/index.cjs");
  if (
    !existsSync(built) ||
    statSync(built).mtimeMs <
      Math.max(
        ...["main/index.ts", "main/security.ts", "main/preview-origin.ts"].map(
          (p) => statSync(join(appDir, "src", p)).mtimeMs,
        ),
      )
  )
    throw new Error("Build the current desktop sources first.");
  return binary;
}

function prepareInspection(person: { email: string; password: string }) {
  return new Promise<z.infer<typeof Seed>>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "e2e/support/mini-app-desktop.ts"], {
      cwd: repo,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 95_000,
    });
    let out = "";
    child.stdout.on("data", (part) => {
      out += part.toString();
      if (out.length > 1024) child.kill();
    });
    child.once("error", () => reject(new Error("Could not launch inspection setup.")));
    child.stdin.on("error", () => reject(new Error("Inspection setup stopped early.")));
    child.once("close", (code) => {
      try {
        if (code !== 0) throw new Error();
        resolve(Seed.parse(JSON.parse(out)));
      } catch {
        reject(new Error("Could not provision the private inspection and ordinary question."));
      }
    });
    child.stdin.end(JSON.stringify(person));
  });
}

async function localProbe() {
  let unexpected = 0;
  const server = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        "<!doctype html><title>Replacement workspace</title>" +
          "<style>body{color:#171717;background:white;font:18px system-ui;padding:24px}</style>" +
          "<p>Second workspace</p>",
      );
      return;
    }
    if (req.url !== "/favicon.ico" && req.url !== "/control") unexpected++;
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Local listener failed.");
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    unexpected: () => unexpected,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function finishOnboarding(app: ElectronApplication, page: Page, web: string, api: string) {
  await page.fill("#web-url", web);
  if (!(await page.locator("#api-url").isVisible())) await page.locator("summary").first().click();
  await page.fill("#api-url", api);
  await page.click("#server-submit");
  await page.click("#pair-skip");
  const opened = app.waitForEvent("window");
  await page.click("#open-workspace");
  const main = await opened;
  await main.waitForURL((url) => url.origin === web);
  return main;
}

type ProbeState = typeof globalThis & { externalCalls?: number; testTray?: Electron.Menu | null };

export async function miniAppDesktopFixture() {
  if (process.env.OCW_PACKAGE_TEST_ROOT) throw new Error("A packaged test requires its installed fixture");
  const endpoints = isolatedEndpoints(process.env);
  const { web, api, viewer } = endpoints;
  const executablePath = localExecutable();
  const health = await fetch(`${api}/health`, { redirect: "error", signal: AbortSignal.timeout(5000) });
  const status = z.object({ status: z.literal("ok"), appViewerOrigin: z.literal(viewer) });
  if (!health.ok || !status.safeParse(await health.json()).success)
    throw new Error("Isolated viewer unavailable.");
  const person = { email: `inspection-${randomUUID()}@ocw.test`, password: `E2e-only-${randomUUID()}` };
  const seed = await prepareInspection(person);
  const probe = await localProbe();
  const home = realpathSync(mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "ocw0737-")));
  let app: ElectronApplication | undefined;
  async function close() {
    try {
      await app?.close();
    } finally {
      await probe.close();
      rmSync(home, { recursive: true, force: true });
    }
  }
  try {
    writeFileSync(join(home, "desktop.json"), JSON.stringify({ version: 1, quickChatShortcut: "off" }), {
      mode: 0o600,
    });
    const env: Record<string, string> = {
      HOME: home,
      OCW_HOME: home,
      OCW_DESKTOP_USER_DATA: home,
      OCW_WEB_URL: web,
    };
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
    app = await electron.launch({ executablePath, args: [appDir], cwd: appDir, env });
    const current = app;
    const onboarding = await current.firstWindow();
    const local = await current.evaluate(({ app, shell, Tray }, expected) => {
      const global = globalThis as ProbeState;
      global.externalCalls = 0;
      shell.openExternal = async () => {
        global.externalCalls = (global.externalCalls ?? 0) + 1;
      };
      const original = Tray.prototype.setContextMenu;
      Tray.prototype.setContextMenu = function (menu) {
        global.testTray = menu;
        original.call(this, menu);
      };
      return !app.isPackaged && app.getPath("userData") === expected;
    }, home);
    if (!local) throw new Error("Unexpected desktop profile.");
    await expect(onboarding.locator("#web-url")).toHaveValue(web);
    const main = await finishOnboarding(current, onboarding, web, api);
    await main.waitForURL((url) => url.origin === web && url.pathname === "/login");
    await main.getByLabel("Email").fill(person.email);
    await main.getByLabel("Password", { exact: true }).fill(person.password);
    await main
      .getByTestId("login-form")
      .getByRole("button", { name: /sign in|log in/i })
      .click();
    await main.waitForURL((url) => url.origin === web && url.pathname !== "/login");
    let previous = 0;
    const switchServer = async () => {
      const opened = current.waitForEvent("window");
      await current.evaluate(({ Menu }) => {
        const candidates = [
          ...(Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? []) ?? []),
          ...((globalThis as ProbeState).testTray?.items ?? []),
        ];
        const entry = candidates.find(
          (item) => item.label === "Server and pairing…" || item.label === "Pair this computer…",
        );
        if (!entry?.enabled) throw new Error("Missing onboarding action");
        entry.click({}, undefined, undefined);
      });
      const next = await finishOnboarding(current, await opened, probe.url, probe.url);
      await expect(next.getByText("Second workspace")).toBeVisible();
      next.on("request", (req) => {
        if (new URL(req.url()).origin === viewer) previous++;
      });
      return next;
    };
    const boundedProof = async () => {
      const result = await fetch(`${probe.url}/control`, {
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      expect(result.status).toBe(204);
      await current.evaluate(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      });
    };
    return {
      app: current,
      main,
      seed,
      probe,
      close,
      switchServer,
      oldFrameRequests: () => previous,
      boundedProof,
      externalCalls: () => current.evaluate(() => (globalThis as ProbeState).externalCalls),
      ...endpoints,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

// The packaged test and the development smoke test have different entry points.
// A packaged run never falls back to a development executable or a Web document.
const login = "ocw-app://workspace/login";
type SeededWorkspace = {
  email: string;
  password: string;
  agentId: string;
  dmId: string;
  htmlId: string;
  reportId: string;
  scope: { appId: string; generation: number };
  changeVersion(): Promise<{ appId: string; generation: number }>;
  access(grant: boolean): Promise<void>;
  reviseHtml(): Promise<void>;
  withdrawHtml(): Promise<void>;
};
interface DesktopFixture {
  startDesktopViewers(port: number): Promise<{
    stack: { baseUrl: string };
    seed(pdf: Buffer): Promise<SeededWorkspace>;
    stop(): Promise<void>;
  }>;
}
type Recordings = {
  files: number;
  viewer: number;
  ambient: number;
  other: number;
  top: number;
  prevented: number;
  allowed: number;
  loaded: number;
  loadFailure: number;
  status: number;
};
type PrivateWindow = typeof globalThis & { desktopViewCounts?: Recordings };
export interface ViewerRun {
  main: Page;
  application: ElectronApplication;
  api: string;
  server: string;
  offline(paused: boolean): void;
  signIn(): Promise<void>;
  viewer: string;
  files: string;
  seed: Omit<SeededWorkspace, "email" | "password">;
  open(href: string): Promise<void>;
  observed(): Promise<Recordings>;
  checks: number[];
}

async function observePartition(application: ElectronApplication, viewer: string, files: string) {
  await application.evaluate(
    ({ BrowserWindow, session }, expected) => {
      const wins = BrowserWindow.getAllWindows();
      const contents = wins[0]?.webContents;
      if (
        wins.length !== 1 ||
        !contents ||
        contents.getURL() !== expected.login ||
        contents.session === session.defaultSession ||
        contents.session.isPersistent()
      )
        throw new Error();
      const facts: Recordings = {
        files: 0,
        viewer: 0,
        ambient: 0,
        other: 0,
        top: 0,
        prevented: 0,
        allowed: 0,
        loaded: 0,
        loadFailure: 0,
        status: 0,
      };
      (globalThis as PrivateWindow).desktopViewCounts = facts;
      contents.on("will-frame-navigate", (event) => {
        if (event.isMainFrame) facts.top++;
        else if (event.defaultPrevented) facts.prevented++;
        else facts.allowed++;
      });
      contents.on("did-fail-load", (_event, code, _reason, _url, top) => {
        if (!top) facts.loadFailure = Math.abs(code);
      });
      contents.on("did-frame-navigate", (_event, _url, code, _status, top) => {
        if (!top && code > 0) facts.status = code;
      });
      contents.on("did-frame-finish-load", (_event, top) => {
        if (!top) facts.loaded++;
      });
      contents.on("did-navigate", (_event, url) => {
        if (url !== expected.login) facts.top++;
      });
      // Observe after the production guards. Never replace their request hooks.
      contents.session.webRequest.onSendHeaders((req) => {
        if (req.resourceType === "mainFrame" && req.url !== expected.login) facts.top++;
        if (req.resourceType !== "subFrame") {
          if (/^https?:/.test(req.url)) facts.other++;
          return;
        }
        if (
          Object.keys(req.requestHeaders).some((key) =>
            /^(?:cookie|cookie2|authorization|proxy-authorization|referer)$/i.test(key),
          )
        )
          facts.ambient++;
        if (req.url.startsWith(`${expected.files}?t=fpv1.`)) facts.files++;
        else if (req.url.split("#")[0] === expected.viewer) facts.viewer++;
        else facts.other++;
      });
    },
    { viewer, files, login },
  );
  return () =>
    application.evaluate(() => {
      const snapshot = (globalThis as PrivateWindow).desktopViewCounts;
      if (!snapshot) throw new Error();
      return { ...snapshot };
    });
}

/** Keep address selection and the upstream fixed before the API issues its first
 * token. This loopback relay does not parse requests or keep any payload. */
async function launchViewer(checks: number[], exercise: (run: ViewerRun) => Promise<void>) {
  const source = new URL("../../../api/src/testing-desktop-viewers.ts", import.meta.url).href;
  const { startDesktopViewers }: DesktopFixture = await import(source);
  const host = "127.0.0.1";
  const sockets = new Set<Socket>();
  let port = 0,
    paused = false,
    failed = false;
  const relay = createRelay((client) => {
    if (!port || paused || failed || sockets.size >= 48) {
      client.destroy();
      return;
    }
    const upstream = connect({ host, port });
    const release = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once("error", release);
      socket.once("close", release);
    }
    client.pipe(upstream).pipe(client);
  });
  let workspace: Awaited<ReturnType<typeof startDesktopViewers>> | undefined;
  try {
    relay.listen({ host, port: 0, exclusive: true });
    await once(relay, "listening");
    relay.on("error", () => {
      failed = true;
    });
    const address = relay.address();
    if (!address || typeof address === "string" || address.address !== host || !address.port)
      throw new Error();
    const api = `http://${host}:${address.port}`;
    const viewer = `http://viewer.localhost:${address.port}/api/v1/mini-apps/viewer/abi-1`;
    const files = `http://files.localhost:${address.port}/api/v1/files/preview`;
    checks[0] = 2;
    workspace = await startDesktopViewers(address.port);
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(workspace.stack.baseUrl)) throw new Error();
    port = Number(new URL(workspace.stack.baseUrl).port);
    if (!port || port === address.port) throw new Error();
    checks[0] = 3;
    const { email, password, ...seed } = await workspace.seed(twelvePagePdf());
    checks[0] = 4;
    const {
      application,
      page: main,
      server,
      close,
    } = await workspaceApplication(packageMode(), api, (step, counts) => {
      checks[0] = step;
      if (counts) {
        const mask = step - 450;
        checks.splice(12, 14, ...[1, 2, 4, 8].map((bit) => Number(!!(mask & bit))), ...counts);
      }
    });
    try {
      const observed = await observePartition(application, viewer, files);
      main.on("pageerror", () => {
        checks[9] = 1;
      });
      checks[0] = 5;
      const form = main.getByTestId("login-form");
      await expect(form).toBeVisible({ timeout: 15000 });
      await form.getByLabel("Email", { exact: true }).fill(email);
      await form.getByLabel("Password", { exact: true }).fill(password);
      await form.getByRole("button", { name: "Sign in", exact: true }).click();
      checks[0] = 6;
      await expect(main.getByTestId("installed-session")).toBeVisible({ timeout: 15000 });
      expect(main.url() === login).toBe(true);
      const open = async (href: string) => {
        await main.evaluate((value) => {
          history.pushState({ ...history.state, href: value }, "");
          dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
        }, href);
        await expect.poll(() => main.evaluate(() => history.state?.href)).toBe(href);
        expect(main.url() === login).toBe(true);
      };
      try {
        await exercise({
          checks,
          application,
          main,
          api,
          server,
          viewer,
          files,
          seed,
          open,
          observed,
          signIn: () => installedSignIn(main, { email, password }),
          offline(value) {
            paused = value;
            if (paused) for (const socket of sockets) socket.destroy();
          },
        });
        const clean = await application.evaluate(async ({ BrowserWindow, session }) => {
          const windows = BrowserWindow.getAllWindows();
          const contents = windows[0]?.webContents;
          return (
            windows.length === 1 &&
            !!contents &&
            contents.session !== session.defaultSession &&
            !contents.session.isPersistent() &&
            !(await contents.session.cookies.get({})).length &&
            !(await session.defaultSession.cookies.get({})).length
          );
        });
        expect(clean).toBe(true);
        expect(main.url() === login).toBe(true);
      } finally {
        const stats = await observed();
        checks.splice(
          1,
          8,
          stats.files,
          stats.viewer,
          stats.ambient,
          stats.other,
          stats.top,
          stats.prevented,
          stats.allowed,
          stats.loaded,
        );
        checks[10] = stats.loadFailure;
        checks[11] = stats.status;
      }
      expect(checks.slice(3, 6)).toEqual([0, 0, 0]);
      expect(checks[9]).toBe(0);
    } finally {
      await close();
    }
    expect(main.isClosed()).toBe(true);
    if (failed) throw new Error();
  } finally {
    port = 0;
    try {
      for (const socket of sockets) socket.destroy();
      if (relay.listening)
        await new Promise<void>((resolve, reject) => relay.close((err) => (err ? reject(err) : resolve())));
    } finally {
      await workspace?.stop();
    }
  }
}

export async function packagedViewer(
  exercise: (run: ViewerRun) => Promise<void>,
  replacement?: (run: ViewerRun) => Promise<void>,
) {
  const checks = Array<number>(27).fill(0);
  const base = process.env.OCW_PACKAGE_TEST_ROOT;
  if (
    !base ||
    process.env.OCW_CHMU_EVIDENCE !== "1" ||
    process.env.PLAYWRIGHT_NO_COPY_PROMPT !== "1" ||
    process.env.OCW_HOME ||
    process.env.OCW_DESKTOP_USER_DATA ||
    process.env.ELECTRON_OVERRIDE_DIST_PATH ||
    process.env.ELECTRON_RUN_AS_NODE ||
    realpathSync(base) !== base ||
    !statSync(base).isDirectory()
  )
    throw new Error();
  try {
    checks[0] = 1;
    await launchViewer(checks, exercise);
    if (replacement) {
      checks[26] = 1;
      await launchViewer(checks, replacement);
    }
  } catch {
    try {
      writeFileSync(
        join(base, "workspace-status.json"),
        JSON.stringify(checks.map((n) => (Number.isSafeInteger(n) && n >= 0 ? Math.min(n, 999) : 0))),
        { flag: "wx", mode: 0o600 },
      );
    } catch {
      /* The private reporter never forwards an error body. */
    }
    throw new Error();
  }
}

export async function checkOpaque(holder: Locator) {
  await expect(holder).toHaveAttribute("sandbox", "allow-scripts");
  await expect(holder).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect
    .poll(() =>
      holder
        .contentFrame()
        .locator("body")
        .evaluate(async () => {
          const keys = [
            "ocwWorkspace",
            "ocwDesktop",
            "ocwQuick",
            "ocwOnboarding",
            "ipcRenderer",
            "require",
            "process",
          ];
          const state = await navigator.permissions.query({ name: "geolocation" }).then(
            (q) => q.state,
            () => "denied",
          );
          return window.origin === "null" && state === "denied" && !keys.some((key) => key in globalThis);
        }),
    )
    .toBe(true);
}
