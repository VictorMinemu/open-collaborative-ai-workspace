import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FolderChoose, FolderManage } from "@ocw/contracts/folder-native";
import { type ElectronApplication, _electron as electron, expect, type Page } from "@playwright/test";
import { BASE_URL } from "../../../../e2e/support/actors";
import { folderTestUsers } from "../../../../e2e/support/local-folders";
import { API_URL } from "../../../../e2e/tests/env";
import { PairingRequestView } from "../../../../packages/contracts/src/device-pairing";
import { standaloneDaemon } from "../../scripts/runtime-inputs.mjs";
import { pidfilePath, processState, readPidfile } from "../../src/main/pidfile";
import type { OcwDesktopApi } from "../../src/shared/desktop-api";
import { isFolderIdentityRequest } from "./folder-timing";
import { installedSignIn } from "./workspace-application";

declare global {
  interface Window {
    ocwDesktop: OcwDesktopApi;
  }
}
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function verifiedFolderPackage() {
  for (const variable of [
    "OCW_DAEMON_ENTRY",
    "OCW_DAEMON_NODE",
    "OCW_DESKTOP_USER_DATA",
    "OCW_HOME",
    "ELECTRON_RUN_AS_NODE",
    "OCW_RELEASE_BUILD",
  ]) {
    if (process.env[variable]) throw new Error("Packaged folder tests require a clean launch environment");
  }
  const layouts = {
    darwin: ["mac-arm64/OCW.app/Contents/MacOS/OCW", "mac-arm64/OCW.app/Contents/Resources"],
    win32: ["win-unpacked/OCW.exe", "win-unpacked/resources"],
    linux: ["linux-unpacked/ocw", "linux-unpacked/resources"],
  } as const;
  const layout = layouts[process.platform as keyof typeof layouts];
  if (!layout) throw new Error("No packaged fixture available on this platform");
  const executablePath = join(desktop, "release", layout[0]),
    resources = join(desktop, "release", layout[1]);
  if (!lstatSync(executablePath).isFile() || !lstatSync(join(resources, "app.asar")).isFile())
    throw new Error("The actual packaged application is required");
  const bundled = join(resources, "daemon"),
    fresh = join(desktop, "dist", "daemon");
  const manifest = JSON.parse(readFileSync(join(bundled, "manifest.json"), "utf8")) as {
    version: string;
    sha256: string;
    folderHelpers: { arch: string; platform: string; protocol: number; sha256: string }[];
  };
  const native = manifest.folderHelpers.find(
    (h) => h.arch === process.arch && h.platform === process.platform,
  );
  if (native?.protocol !== 1) throw new Error("Host lacks a qualified folder helper");
  for (const [file, digest] of [
    ["manifest.json", sha(join(fresh, "manifest.json"))],
    ["ocw-runtime.mjs", manifest.sha256],
    ["ocw-folders", native.sha256],
    ["bin/ocw-runtime", sha(join(fresh, "bin/ocw-runtime"))],
  ] as const) {
    const packaged = join(bundled, file);
    if (!lstatSync(packaged).isFile() || sha(packaged) !== digest || sha(join(fresh, file)) !== digest)
      throw new Error("Stale packaged runtime or folder helper");
  }
  const helper = lstatSync(join(bundled, "ocw-folders"));
  if (helper.nlink !== 1 || helper.mode & 0o7222 || !(helper.mode & 0o100))
    throw new Error("Unsafe companion mode");
  return { executablePath, resources, manifest };
}

export type FolderNativeAction = "consent" | "transfer" | "apply" | "copy";
const expectedMessage = {
  consent: "Confirm local folder access",
  transfer: "Send this snapshot to the server?",
  apply: "Apply the reviewed changes on this computer?",
  copy: "Save this recovery copy to a new file?",
};
type DialogMode = "cancel" | "decline" | "choose" | "wait";
type DialogState = { pending?: () => void; opened: number; confirmed: number; valid: boolean };
export async function routePicker(
  app: ElectronApplication,
  source: string,
  mode: DialogMode,
  action: FolderNativeAction = "consent",
) {
  if (!synthetic.has(source) || realpathSync(source) !== source || !lstatSync(source).isDirectory())
    throw new Error("Only this test's private fixture may be selected");
  await app.evaluate(
    ({ dialog }, { source, mode, message, action }) => {
      const state: DialogState = { opened: 0, confirmed: 0, valid: true };
      Object.assign(globalThis, { ocwChoice: state });
      Object.assign(dialog, {
        showOpenDialog: async (_window: unknown, options: { title?: string; properties?: string[] }) => {
          state.opened++;
          if (options.title !== "Add folder" || options.properties?.join() !== "openDirectory") {
            state.valid = false;
            throw Error("Unexpected chooser");
          }
          return mode === "cancel"
            ? { canceled: true, filePaths: [] }
            : { canceled: false, filePaths: [source] };
        },
        showMessageBox: async (
          _window: unknown,
          options: { detail?: string; defaultId?: number; cancelId?: number; message?: string },
        ) => {
          state.confirmed++;
          if (
            options.defaultId !== 0 ||
            options.cancelId !== 0 ||
            options.message !== message ||
            !options.detail ||
            (action !== "consent" && options.detail.includes(source))
          )
            state.valid = false;
          if (state.opened && !options.detail?.includes(source)) state.valid = false;
          if (!state.valid) throw Error("Unexpected native folder confirmation");
          if (mode === "wait")
            await new Promise<void>((done) => {
              state.pending = done;
            });
          return { response: mode === "decline" ? 0 : 1, checkboxChecked: false };
        },
      });
    },
    { source, mode, action, message: expectedMessage[action] },
  );
}
export const dialogState = (app: ElectronApplication) =>
  app.evaluate(() => {
    const s = (globalThis as typeof globalThis & { ocwChoice: DialogState }).ocwChoice;
    return { opened: s.opened, confirmed: s.confirmed, waiting: !!s.pending, valid: s.valid };
  });
export const finishDialog = (app: ElectronApplication) =>
  app.evaluate(() => {
    (globalThis as typeof globalThis & { ocwChoice: DialogState }).ocwChoice.pending?.();
  });
export const localStatus = (p: Page) =>
  p.evaluate(() => window.ocwDesktop.localFolderDevice?.().catch(() => null));
export const choose = (p: Page, input: FolderChoose) =>
  p.evaluate((i) => window.ocwDesktop.chooseLocalFolder!(i), input);
export const manage = (p: Page, input: FolderManage) =>
  p.evaluate((i) => window.ocwDesktop.manageLocalFolder!(i), input);
const synthetic = new Set<string>();
/** A switch for the test device's loopback connection. It has no access to
 * the desktop profile. It only checks fixed request lines on the test peer. */
async function linkSwitch() {
  const api = new URL(API_URL);
  const port = Number(process.env.OCW_E2E_FOLDER_LINK_PORT);
  if (api.hostname !== "127.0.0.1" || port !== 6397) throw new Error("Dedicated local link port required");
  const sockets = new Set<Socket>();
  let online = true;
  let identityOnly: string | undefined;
  let waitForReport = false,
    reportInFlight = false;
  const forward = (client: Socket, first?: Buffer) => {
    const peer = connect({ host: "127.0.0.1", port: Number(api.port) });
    for (const socket of [client, peer]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        peer.destroy();
      });
    }
    client.on("data", (chunk: Buffer) => {
      if (!waitForReport) return;
      // Delay the response to the first Apply receipt. Inspect only the
      // endpoint on this disposable origin connection. Never log headers.
      const request = chunk.subarray(0, 124).toString("ascii").split("\r", 1)[0]!;
      if (/^POST \/api\/v1\/runtime\/local-folders\/results\/[0-9a-f-]{36}\/applied HTTP\//.test(request)) {
        waitForReport = false;
        peer.pause();
        reportInFlight = true;
      }
    });
    if (first) peer.write(first);
    client.pipe(peer).pipe(client);
  };
  const listener = createServer((client) => {
    if (online) return forward(client);
    const id = identityOnly;
    if (!id) {
      client.destroy();
      return;
    }
    sockets.add(client);
    client.on("error", () => client.destroy());
    client.once("close", () => sockets.delete(client));
    client.once("data", (bytes: Buffer) => {
      if (identityOnly !== id || !isFolderIdentityRequest(bytes, id)) {
        client.destroy();
        return;
      }
      forward(client, bytes);
    });
  });
  await new Promise<void>((resolve, reject) =>
    listener.once("error", reject).listen(port, "127.0.0.1", resolve),
  );
  const disconnect = () => {
    identityOnly = undefined;
    online = false;
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: "http://127.0.0.1:" + port,
    disconnect,
    disconnectRuntime: (deviceId: string) => {
      disconnect();
      identityOnly = deviceId;
    },
    holdApplyReceipt: () => {
      waitForReport = true;
      reportInFlight = false;
    },
    receiptPending: () => reportInFlight,
    reconnect: () => {
      identityOnly = undefined;
      online = true;
    },
    close: async () => {
      disconnect();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
}
async function runtimeMenu(app: ElectronApplication, label: string, click = false) {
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

export async function approveDesktop(
  page: Page,
  owner: Awaited<ReturnType<typeof folderTestUsers>>["owner"]["api"],
  name = "Synthetic workstation",
  decision: "approve" | "deny" = "approve",
) {
  await page.fill("#device-name", name);
  await page.click("#pair-submit");
  // The panel may have layout before the first status poll. Wait for the
  // renderer's waiting state and take one snapshot of the displayed review.
  const { code, checksum, machine } = await page
    .locator('[data-step="pair"]:not([hidden]) #pair-review:not([hidden])')
    .evaluate(
      (panel) => ({
        code: panel.querySelector("#pair-code")?.textContent,
        machine: panel.querySelector("#pair-machine")?.textContent,
        checksum: panel.querySelector("#pair-checksum")?.textContent,
      }),
      undefined,
      { timeout: 45000 },
    );
  if (!code || !checksum || machine !== name) throw Error("Incomplete desktop pairing review");
  const lookup = await owner.post("/api/v1/devices/pairings/lookup", {
    data: { userCode: code },
    maxRedirects: 0,
  });
  if (!lookup.ok()) throw Error("Desktop pairing review unavailable");
  const parsed = PairingRequestView.safeParse(await lookup.json());
  if (!parsed.success) throw Error("Invalid desktop pairing review");
  const { userCode, name: proposed, review, platform, runtimeVersion, expiresAt } = parsed.data;
  if (
    userCode !== code ||
    proposed !== name ||
    platform !== process.platform ||
    !(Date.parse(expiresAt) > Date.now()) ||
    review?.intent !== "new" ||
    review.clientId !== "ocw-desktop" ||
    review.fingerprint !== checksum ||
    review.machine.name !== name ||
    review.machine.platform !== platform ||
    review.machine.runtimeVersion !== runtimeVersion
  )
    throw Error("Wrong desktop pairing review");
  const approved = await owner.post(`/api/v1/devices/pairings/${decision}`, {
    data: decision === "deny" ? { userCode, review } : { userCode, name, review },
    maxRedirects: 0,
  });
  if (!approved.ok()) throw Error("Desktop pairing refused");
  if (decision === "deny")
    await expect(page.locator("#pair-error")).toContainText("owner declined", { timeout: 45000 });
  else await expect(page.locator('[data-step="done"]')).toBeVisible({ timeout: 45000 });
  return userCode;
}

/** Preserve the original location for the protected numeric reporter.
 * Pending enrollment locks management until cancellation has settled. */
export async function failFolderSetup(
  error: unknown,
  page: Page | undefined,
  close: () => Promise<void>,
): Promise<never> {
  try {
    if (page && !page.isClosed()) {
      const cancel = page.locator('[data-step="pair"]:not([hidden]) #pair-cancel:not([hidden])');
      if (await cancel.count()) {
        await cancel.click({ timeout: 5000 });
        await page
          .locator("#pair-submit:not([hidden]):enabled")
          .waitFor({ state: "attached", timeout: 10000 });
      }
    }
  } catch {
    // The page may already be gone. Stop still requires this instance's menu.
  }
  await close().catch(() => undefined);
  throw error;
}

export async function packagedFolders() {
  if (
    process.platform !== "darwin" &&
    (process.platform !== "linux" ||
      process.env.OCW_DESKTOP_ADOPTION_DISPOSABLE !== "1" ||
      !process.env.DBUS_SESSION_BUS_ADDRESS)
  )
    throw Error("A supported disposable desktop and protected test keyring are required");
  const bundle = verifiedFolderPackage();
  const users = await folderTestUsers();
  const link = await linkSwitch().catch(async (error) => {
    await users.close();
    throw error;
  });
  const parent = realpathSync(tmpdir());
  const base = mkdtempSync(join(parent, "ocw-lf-"));
  const home = join(base, "home"),
    profile = join(base, "profile"),
    runtime = join(base, "daemon"),
    source = join(base, "fixture-" + randomUUID());
  const own = (dir: string) => mkdirSync(dir, { mode: 0o700 });
  for (const dir of [home, profile, runtime, source]) own(dir);
  synthetic.add(source);
  const original = "Saved synthetic text for the folder comparison.\n";
  writeFileSync(join(source, "note.txt"), original, { flag: "wx", mode: 0o600 });
  // Suppress external release checks using a fresh private cache, like a second local launch.
  writeFileSync(
    join(profile, "update-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), version: null, url: null }),
    { mode: 0o600, flag: "wx" },
  );
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    OCW_DESKTOP_USER_DATA: profile,
    OCW_HOME: runtime,
    OCW_WEB_URL: BASE_URL,
    OCW_RUNTIME_UPDATES: "off",
    TMPDIR: base,
    TMP: base,
    TEMP: base,
    LANG: "en_US.UTF-8",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  if (process.platform === "linux")
    for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  const launch = async () => {
    if (verifiedFolderPackage().executablePath !== bundle.executablePath)
      throw Error("Unexpected package change");
    const app = await electron.launch({
      executablePath: bundle.executablePath,
      args: [
        "--disable-background-networking",
        "--disable-component-update",
        ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      ],
      env,
      cwd: base,
      timeout: 45000,
    });
    try {
      const observed = await app.evaluate(({ app }) => ({
        packaged: app.isPackaged,
        resources: process.resourcesPath,
        exe: process.execPath,
        profile: app.getPath("userData"),
        runtime: process.env.OCW_HOME,
      }));
      if (
        !observed.packaged ||
        realpathSync(observed.resources) !== realpathSync(bundle.resources) ||
        realpathSync(observed.exe) !== realpathSync(bundle.executablePath) ||
        observed.runtime !== runtime ||
        realpathSync(observed.profile) !== profile
      )
        throw new Error("Packaged application or private profile mismatch");
      return app;
    } catch (error) {
      await app.close();
      throw error;
    }
  };
  let instance: ElectronApplication | undefined;
  let pairingPage: Page | undefined;
  function receipt() {
    const record = readPidfile(pidfilePath(runtime));
    return record && "instanceId" in record && record.phase === "daemon" ? record : null;
  }
  const deadline = { timeout: 45000 };
  const close = async () => {
    try {
      try {
        const record = receipt();
        if (record && processState(record.pid) === "live") {
          instance ??= await launch();
          const shell = instance;
          await expect.poll(() => runtimeMenu(shell, "Stop runtime"), deadline).toBe(true);
          if (record.instanceId !== receipt()?.instanceId)
            throw Error("Fixture runtime changed during cleanup");
          expect(await runtimeMenu(shell, "Stop runtime", true)).toBe(true);
          await expect
            .poll(
              async () =>
                processState(record.pid) === "dead" &&
                !readPidfile(pidfilePath(runtime)) &&
                (await runtimeMenu(shell, "Start runtime")),
              deadline,
            )
            .toBe(true);
        }
      } finally {
        await instance?.close();
      }
    } finally {
      try {
        await link.close();
        await users.close();
      } finally {
        synthetic.delete(source);
        if (
          dirname(base) === parent &&
          basename(base).startsWith("ocw-lf-") &&
          realpathSync(base) === base &&
          !existsSync(pidfilePath(runtime)) &&
          !existsSync(join(runtime, "runtime.sock"))
        )
          rmSync(base, { force: false, recursive: true, maxRetries: 3 });
      }
    }
  };
  try {
    const app = await launch();
    instance = app;
    const page = await app.firstWindow();
    await expect(page.locator("#web-url")).toBeVisible();
    await page.fill("#web-url", BASE_URL);
    await page.click("summary");
    await page.fill("#api-url", link.url);
    await page.click("#server-submit");
    pairingPage = page;
    await approveDesktop(page, users.owner.api);
    pairingPage = undefined;
    const mainPromise = app.waitForEvent("window");
    await page.click("#open-workspace");
    const main = await mainPromise;
    await main.waitForLoadState("domcontentloaded");
    await users.owner.signIn((account) => installedSignIn(main, account));
    await expect
      .poll(() => localStatus(main).then((s) => s?.connected), {
        timeout: 45000,
        message: "paired bundled daemon with a live native folder channel",
      })
      .toBe(true);
    const paired = await localStatus(main);
    if (!paired?.connected || paired.ownerId !== users.owner.id || existsSync(join(runtime, "device-token")))
      throw Error("Missing signed desktop folder owner");
    const leaks = new Set<string>();
    let current = main;
    const privateInput = (value: string) => value.includes(base) || value.includes(encodeURIComponent(base));
    const observe = (window: Page) => {
      current = window;
      window.on("request", (request) => {
        if (privateInput(request.url()) || privateInput(request.postData() ?? "")) leaks.add("request");
      });
      window.on("console", (message) => {
        if (privateInput(message.text())) leaks.add("console");
      });
    };
    observe(main);
    const recheck = async () => {
      const status = await localStatus(current);
      expect(
        status?.ownerId === users.owner.id &&
          status.deviceId === paired.deviceId &&
          status.organizationId === paired.organizationId,
      ).toBe(true);
      expect(existsSync(join(runtime, "device-token"))).toBe(false);
      expect(privateInput(JSON.stringify(status))).toBe(false);
      expect(privateInput(await current.locator("body").innerText())).toBe(false);
      expect([...leaks]).toEqual([]);
    };
    // Exercise actual supervisor recovery, only against the packaged child
    // launched by this test and verified again at the interruption boundary.
    const crashOrigin = async () => {
      if (!instance || !synthetic.has(source) || !link.receiptPending() || realpathSync(runtime) !== runtime)
        throw Error("No interrupted fixture owned by this launch");
      const file = pidfilePath(runtime);
      const before = await readPidfile(file);
      if (!before || before.pid <= 1 || lstatSync(file).uid !== process.getuid?.())
        throw Error("Missing fixture child");
      const proc = spawnSync("/bin/ps", ["-ww", "-p", String(before.pid), "-o", "ppid=", "-o", "command="], {
        encoding: "utf8",
        timeout: 2000,
      });
      const candidate = proc.stdout?.trim().match(/^(\d+)\s+(.+)$/);
      const { command, entry } = standaloneDaemon(bundle.resources);
      const after = readPidfile(file);
      if (
        proc.status !== 0 ||
        !candidate ||
        Number(candidate[1]) !== instance.process().pid ||
        entry !== join(bundle.resources, "daemon", "ocw-runtime.mjs") ||
        candidate[2] !== `${command} ${entry} run` ||
        !("instanceId" in before) ||
        before.phase !== "daemon" ||
        !after ||
        !("instanceId" in after) ||
        after.phase !== "daemon" ||
        after.instanceId !== before.instanceId ||
        after.pid !== before.pid ||
        after.startedAt !== before.startedAt
      )
        throw Error("Not this test's packaged child");
      process.kill(before.pid, "SIGKILL");
      await expect
        .poll(
          async () => {
            const after = await readPidfile(file);
            return !!after && after.pid !== before.pid;
          },
          { timeout: 45000 },
        )
        .toBe(true);
      return before.startedAt;
    };
    const restart = async (whileAdopted?: (page: Page, app: ElectronApplication) => Promise<void>) => {
      const original = receipt();
      if (!instance || !original || processState(original.pid) !== "live")
        throw Error("Missing fixture owner");
      await instance.close();
      instance = undefined;
      expect(processState(original.pid)).toBe("live");
      expect(receipt()?.instanceId === original.instanceId).toBe(true);
      instance = await launch();
      const reopened = await instance.firstWindow();
      observe(reopened);
      await users.owner.signIn((account) => installedSignIn(reopened, account));
      const adopted = instance;
      const restore = "Restore local folders";
      await expect.poll(() => runtimeMenu(adopted, restore), deadline).toBe(true);
      expect(await localStatus(reopened)).toBeNull();
      await whileAdopted?.(reopened, adopted);
      const same = receipt();
      expect(
        same?.pid === original.pid &&
          same.startedAt === original.startedAt &&
          same.instanceId === original.instanceId &&
          processState(original.pid) === "live",
      ).toBe(true);
      expect(await runtimeMenu(adopted, restore, true)).toBe(true);
      await expect
        .poll(() => {
          const fresh = receipt();
          return (
            !!fresh &&
            fresh.instanceId !== original.instanceId &&
            fresh.pid !== original.pid &&
            processState(original.pid) === "dead" &&
            processState(fresh.pid) === "live"
          );
        }, deadline)
        .toBe(true);
      await expect.poll(() => localStatus(reopened).then((x) => x?.connected), { timeout: 45000 }).toBe(true);
      await recheck();
      return reopened;
    };
    return {
      users,
      source,
      original,
      app,
      currentApp: () => instance!,
      crashOrigin,
      main,
      close,
      recheck,
      restart,
      link,
    };
  } catch (error) {
    return failFolderSetup(error, pairingPage, close);
  }
}
