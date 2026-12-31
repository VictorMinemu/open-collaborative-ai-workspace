// "Open at login" in the real application, with an isolated profile. The system's login items are replaced before the
// app loads, so this machine's own are never read or changed.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ElectronApplication, _electron as electron, expect, test } from "@playwright/test";
import { AT_LOGIN_ARG } from "../src/main/login-item";

const WEB = "http://127.0.0.1:3999";
const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const LABEL = "Open at login";
test.skip(process.platform === "linux", "Linux has no such item");

/** Loaded as the app's entry: a login item service of its own, a recorded dialog, then the real main process. */
const entry = (options: {
  atLogin: boolean;
  paired: boolean;
  record?: object;
  answer: number;
  updated?: object;
}) => `
const { app, dialog, safeStorage } = require("electron");
const { join } = require("node:path");
const { writeFileSync } = require("node:fs");
const options = ${JSON.stringify(options)};
const seen = { on: false, writes: [], dialogs: [] };
globalThis.ocwLogin = seen;
let packaged = false;
Object.defineProperty(app, "isPackaged", { get: () => packaged });
app.getLoginItemSettings = () => ({
  openAtLogin: seen.on, executableWillLaunchAtLogin: seen.on, wasOpenedAtLogin: options.atLogin,
  status: seen.on ? "enabled" : "not-registered", launchItems: [],
});
app.setLoginItemSettings = (next) => { seen.writes.push(next); seen.on = next.openAtLogin; };
dialog.showMessageBox = async (...args) => {
  const box = args.at(-1);
  seen.dialogs.push({ message: box.message, detail: box.detail, buttons: box.buttons });
  return { response: options.answer, checkboxChecked: false };
};
app.whenReady().then(() => {
  writeFileSync(join(process.env.OCW_DESKTOP_USER_DATA, "desktop.json"), JSON.stringify({
    version: 1, quickChatShortcut: "off",
    ...(options.record ? { loginItem: options.record } : {}),
    ...(options.paired ? {
      onboarded: true, webUrl: ${JSON.stringify(WEB)}, apiUrl: "http://127.0.0.1:9",
      deviceId: "d", organizationId: "o", deviceName: "Studio Mac",
      encryptedToken: safeStorage.encryptString("test-device").toString("base64"),
    } : {}),
  }), { mode: 0o600 });
  packaged = true;
});
require("./dist/main/index.cjs");
`;

async function withApp(
  options: Parameters<typeof entry>[0],
  run: (app: ElectronApplication, record: () => { loginItem?: Record<string, unknown> }) => Promise<void>,
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocwl-")));
  const userData = join(root, "profile");
  mkdirSync(userData, { mode: 0o700 });
  writeFileSync(
    join(userData, "update-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
    { mode: 0o600 },
  );
  if (options.updated)
    writeFileSync(join(userData, "update-attempt.json"), JSON.stringify(options.updated), { mode: 0o600 });
  // A copy without the local runtime beside it, so no daemon is left behind.
  const application = join(root, "desktop");
  mkdirSync(application);
  for (const part of ["dist/main", "dist/preload", "dist/renderer", "dist/assets"])
    cpSync(join(appDir, part), join(application, part), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
  writeFileSync(
    join(application, "package.json"),
    JSON.stringify({ ...manifest, type: "commonjs", main: "entry.cjs" }),
  );
  writeFileSync(join(application, "entry.cjs"), entry(options));
  const env: Record<string, string> = {
    HOME: root,
    USERPROFILE: root,
    OCW_DESKTOP_USER_DATA: userData,
    OCW_HOME: join(root, "ocw"),
    OCW_WEB_URL: WEB,
    OCW_RUNTIME_UPDATES: "off",
  };
  for (const name of ["PATH", "TMPDIR", "SystemRoot"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  const app = await electron.launch({
    args: [
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      application,
      ...(options.atLogin ? [AT_LOGIN_ARG] : []),
    ],
    cwd: application,
    env,
  });
  try {
    await run(app, () => JSON.parse(readFileSync(join(userData, "desktop.json"), "utf8")));
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

type Seen = {
  on: boolean;
  writes: { openAtLogin: boolean }[];
  dialogs: { message: string; detail: string; buttons: string[] }[];
};
const seen = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { ocwLogin: Seen }).ocwLogin);
/** The item in the Runtime menu: whether it is ticked, after a press when asked. */
const item = (app: ElectronApplication, press = false) =>
  app.evaluate(
    ({ Menu }, { label, press }) => {
      const runtime = Menu.getApplicationMenu()?.items.find((entry) => entry.label === "Runtime");
      const found = runtime?.submenu?.items.find((entry) => entry.label === label);
      if (press) found?.click();
      return found ? found.checked : null;
    },
    { label: LABEL, press },
  );

test("the Runtime menu turns it on and off, and follows the system's settings", async () => {
  await withApp({ atLogin: false, paired: false, answer: 0 }, async (app) => {
    await app.firstWindow();
    await expect.poll(() => item(app)).toBe(false);
    expect((await seen(app)).writes).toEqual([]);
    await item(app, true);
    await expect.poll(() => item(app)).toBe(true);
    expect((await seen(app)).writes).toMatchObject([{ openAtLogin: true }]);
    // Turned off outside the app: the next look shows it, and nothing writes it back.
    await app.evaluate(({ app: electronApp }) => {
      (globalThis as unknown as { ocwLogin: Seen }).ocwLogin.on = false;
      electronApp.emit("browser-window-focus");
    });
    await expect.poll(() => item(app)).toBe(false);
    expect((await seen(app)).writes).toHaveLength(1);
  });
});

test("opened at login it shows no window", async () => {
  await withApp({ atLogin: true, paired: false, answer: 0 }, async (app, record) => {
    await expect.poll(() => item(app)).toBe(false);
    await expect.poll(() => record().loginItem).toMatchObject({ offered: false });
    await new Promise((done) => setTimeout(done, 2000));
    expect(app.windows()).toHaveLength(0);
    // The person opens it: the window comes.
    await app.evaluate(({ app: electronApp }) => void electronApp.emit("activate"));
    await expect.poll(() => app.windows().length).toBe(1);
  });
});

test("an update that found no window open shows none, and the person opens it", async () => {
  const updated = { version: "0.0.1", windowlessAt: Date.now() };
  await withApp({ atLogin: false, paired: false, answer: 0, updated }, async (app) => {
    await expect.poll(() => item(app)).toBe(false);
    await new Promise((done) => setTimeout(done, 2000));
    expect(app.windows()).toHaveLength(0);
    await app.evaluate(({ app: electronApp }) => void electronApp.emit("activate"));
    await expect.poll(() => app.windows().length).toBe(1);
    await expect
      .poll(() => app.evaluate(({ app: electronApp }) => electronApp.isHidden?.() ?? false))
      .toBe(false);
  });
});

test("an update that found a window open opens it again", async () => {
  await withApp({ atLogin: false, paired: false, answer: 0, updated: { version: "0.0.1" } }, async (app) => {
    await app.firstWindow();
  });
});

test("a paired computer that restarted is asked once", async () => {
  const record = { offered: false, bootedAt: 1_700_000_000_000, version: "0.0.1", on: false };
  await withApp({ atLogin: false, paired: true, record, answer: 1 }, async (app, stored) => {
    await app.firstWindow();
    await expect
      .poll(
        async () => {
          await app.evaluate(({ app: electronApp, BrowserWindow }) => {
            BrowserWindow.getAllWindows()[0]?.focus();
            electronApp.emit("browser-window-focus");
          });
          return (await seen(app)).dialogs;
        },
        { timeout: 20_000 },
      )
      .toMatchObject([{ message: "Open Tandem when you log in?", buttons: ["Not now", LABEL] }]);
    await expect.poll(() => item(app)).toBe(true);
    expect(stored().loginItem).toMatchObject({ offered: true, on: true });
    expect((await seen(app)).writes).toHaveLength(1);
  });
});
