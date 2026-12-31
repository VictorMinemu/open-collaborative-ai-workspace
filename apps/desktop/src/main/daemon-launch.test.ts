import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  isLaunchDescriptor,
  legacyPairingId,
  receiveDesktopLaunch,
} from "../../../local-runtime/src/desktop-identity.js";
import * as runtime from "../../scripts/runtime-inputs.mjs";
import {
  augmentPath,
  buildDaemonEnv,
  daemonStdio,
  folderRestoreState,
  installRoot,
  killTreeCommand,
  prepareDesktopLaunch,
  resolveDaemonCommand,
} from "./daemon-launch";
import { signedLaunchFixture } from "./testing-signed-launch.js";

// Windows: the daemon reads descriptor 4 while it writes its challenge there. A plain "pipe" is synchronous in the child,
// so the pending read blocks that write until the handoff times out and the runtime never starts.
describe("daemonStdio", () => {
  it("opens the two-way private descriptors for overlapped I/O", () => {
    expect(daemonStdio(7, true)).toEqual(["ignore", 7, 7, "overlapped", "overlapped"]);
  });

  it("gives an unpaired daemon the handoff only", () => {
    expect(daemonStdio("ignore", false)).toEqual(["ignore", "ignore", "ignore", "ignore", "overlapped"]);
  });
});

// Node answers false from `Stats.isFIFO()` on Windows whatever the mode says, so the daemon reads the mode itself.
describe("isLaunchDescriptor", () => {
  const [fifo, socket, file, tty] = [0o010000, 0o140000, 0o100666, 0o020666];

  it("accepts the named pipe Windows hands over, and nothing else there", () => {
    expect(isLaunchDescriptor(fifo, "win32")).toBe(true);
    for (const mode of [socket, file, tty, 0]) expect(isLaunchDescriptor(mode, "win32")).toBe(false);
  });

  it("accepts only a socket on macOS and Linux", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(isLaunchDescriptor(socket, platform)).toBe(true);
      for (const mode of [fifo, file, tty, 0]) expect(isLaunchDescriptor(mode, platform)).toBe(false);
    }
  });
});

// Review WR-03: the folder an update replaces, to tell whether a daemon started by hand runs from it.
describe("installRoot", () => {
  it("is the app bundle on macOS, the install folder on Windows, the AppImage mount or folder on Linux", () => {
    expect(
      installRoot({
        isPackaged: true,
        platform: "darwin",
        execPath: "/Applications/OCW.app/Contents/MacOS/OCW",
        env: {},
      }),
    ).toBe("/Applications/OCW.app");
    expect(
      installRoot({
        isPackaged: true,
        platform: "win32",
        execPath: "C:\\Users\\someone\\AppData\\Local\\Programs\\OCW\\OCW.exe",
        env: {},
      }),
    ).toBe("C:\\Users\\someone\\AppData\\Local\\Programs\\OCW");
    expect(
      installRoot({
        isPackaged: true,
        platform: "linux",
        execPath: "/tmp/.mount_OCWabc/ocw",
        env: { APPIMAGE: "/home/someone/OCW.AppImage", APPDIR: "/tmp/.mount_OCWabc" },
      }),
    ).toBe("/tmp/.mount_OCWabc");
    expect(installRoot({ isPackaged: true, platform: "linux", execPath: "/opt/OCW/ocw", env: {} })).toBe(
      "/opt/OCW",
    );
  });

  it("is null unpackaged or outside an app bundle", () => {
    expect(
      installRoot({ isPackaged: false, platform: "darwin", execPath: "/x/Electron", env: {} }),
    ).toBeNull();
    expect(
      installRoot({ isPackaged: true, platform: "darwin", execPath: "/usr/local/bin/ocw", env: {} }),
    ).toBeNull();
  });
});

describe("killTreeCommand (review WR-03)", () => {
  it("is taskkill from System32 over the whole tree, with a fixed argv", () => {
    expect(killTreeCommand(4242, { SystemRoot: "D:\\Windows" })).toEqual({
      command: "D:\\Windows\\System32\\taskkill.exe",
      args: ["/PID", "4242", "/T", "/F"],
    });
    expect(killTreeCommand(7, {})?.command).toBe("C:\\Windows\\System32\\taskkill.exe");
  });

  it("refuses a pid that is not a positive integer", () => {
    for (const pid of [0, -1, 1.5, Number.NaN]) expect(killTreeCommand(pid, {})).toBeNull();
  });
});

describe("resolveDaemonCommand", () => {
  const base = {
    appPath: "/repo/apps/desktop",
    resourcesPath: "/Applications/OCW.app/Contents/Resources",
    execPath: "/x/Electron",
  };
  it("uses the workspace daemon in dev and Electron as Node", () => {
    expect(resolveDaemonCommand({ ...base, isPackaged: false, env: {} })).toEqual({
      command: "/x/Electron",
      args: ["/repo/apps/local-runtime/bin/ocw-runtime", "run"],
      cwd: "/repo/apps/local-runtime",
      electronAsNode: true,
    });
  });
  it("refuses a missing or substituted runtime before opening either protected pipe", () => {
    const resourcesPath = mkdtempSync(join(tmpdir(), "ocw-runtime-"));
    try {
      const start = () =>
        resolveDaemonCommand({
          ...base,
          resourcesPath,
          isPackaged: true,
          protectedLaunch: true,
          env: { OCW_DAEMON_ENTRY: "rogue", OCW_DAEMON_NODE: "rogue" },
        });
      expect(start).toThrow("Standalone runtime refused");
      mkdirSync(join(resourcesPath, "runtime"));
      writeFileSync(
        join(resourcesPath, "runtime", process.platform === "win32" ? "node.exe" : "node"),
        "substituted",
      );
      expect(start).toThrow("Standalone runtime refused");
    } finally {
      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });
  it("honours OCW_DAEMON_NODE / OCW_DAEMON_ENTRY overrides", () => {
    const c = resolveDaemonCommand({
      ...base,
      isPackaged: false,
      env: { OCW_DAEMON_NODE: "/opt/homebrew/bin/node", OCW_DAEMON_ENTRY: "/d/bin/ocw-runtime" },
    });
    expect(c).toMatchObject({ command: "/opt/homebrew/bin/node", args: ["/d/bin/ocw-runtime", "run"] });
    expect(c.electronAsNode).toBe(false);
  });
});

describe("buildDaemonEnv", () => {
  it("prevents automatic Node coverage inheritance in a real subprocess", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocw-child-"));
    try {
      vi.stubEnv("NODE_V8_COVERAGE", join(dir, "private"));
      const env = buildDaemonEnv(
        { NODE_OPTIONS: "--throw-deprecation", NODE_DEBUG: "*", HOME: dir },
        { apiUrl: null, electronAsNode: false, home: dir },
      );
      const result = execFileSync(
        process.execPath,
        ["-p", "Object.keys(process.env).some(k=>k.startsWith('NODE_'))"],
        { env, cwd: dir, encoding: "utf8", timeout: 10000 },
      );
      expect(result.trim()).toBe("false");
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { force: true, recursive: true });
    }
  });
  it("passes what the official Windows installers check before a missing CLI is installed", () => {
    // Codex's install.ps1 refuses to run unless OS is Windows_NT; Claude's picks its build by the architecture.
    const windows = {
      OS: "Windows_NT",
      PROCESSOR_ARCHITECTURE: "ARM64",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      SystemDrive: "C:",
    };
    expect(buildDaemonEnv(windows, { apiUrl: null, electronAsNode: false })).toMatchObject(windows);
  });
  it("passes only runtime settings, never inspection hooks, loader settings or unrelated secrets", () => {
    const inherited = Object.fromEntries(
      [
        "Node_Options",
        "NODE_PATH",
        "NODE_CHANNEL_FD",
        "NODE_INSPECT_RESUME_ON_START",
        "NODE_DEBUG",
        "NODE_V8_COVERAGE",
        "NODE_EXTRA_CA_CERTS",
        "VSCODE_INSPECTOR_OPTIONS",
        "ELECTRON_RUN_AS_NODE",
        "npm_config_node_options",
        "NODE_REPL_EXTERNAL_MODULE",
        "NODE_REDIRECT_WARNINGS",
        "OCW_NODE_ARCHIVES",
        "LD_PRELOAD",
        "DYLD_INSERT_LIBRARIES",
        "BASH_ENV",
        "ENV",
        "SSLKEYLOGFILE",
        "OCW_DATABASE_URL",
        "GITHUB_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
        "OTHER_PASSWORD",
        "OCW_DEVICE_TOKEN",
        "OCW_FOLDER_SECRET",
        "OCW_DESKTOP_CONTROL",
        "OCW_SERVER_URL",
      ].map((name) => [name, "foreign"]),
    );
    const env = buildDaemonEnv(
      {
        ...inherited,
        Path: "/tools",
        HOME: "/fixture",
        OCW_HOME: "/profile",
        OCW_ALLOW_BROWSER: "0",
        OCW_ALLOW_TERMINAL: "0",
        OCW_ALLOW_FULL_ACCESS: "0",
      },
      { apiUrl: null, electronAsNode: false, home: "/fixture" },
    );
    expect(Object.values(env)).not.toContain("foreign");
    expect(env).toMatchObject({
      HOME: "/fixture",
      OCW_HOME: "/profile",
      OCW_ALLOW_BROWSER: "0",
      OCW_ALLOW_TERMINAL: "0",
      OCW_ALLOW_FULL_ACCESS: "0",
      OCW_DESKTOP_SUPERVISED: "2",
      OCW_RUNTIME_HOST: "desktop",
    });
    expect(env.PATH?.startsWith("/tools")).toBe(true);
    expect(env.Path).toBeUndefined();
  });
  it("passes the API URL and strips Electron and all device credentials", () => {
    const env = buildDaemonEnv(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/v",
        ELECTRON_RUN_AS_NODE: "1",
        ELECTRON_ENABLE_LOGGING: "1",
        OCW_DEVICE_TOKEN: "stale",
        OCW_DEVICE_TOKEN_FILE: "/tmp/t",
        OCW_HOME: "/tmp/ocw",
      },
      { apiUrl: "http://localhost:4000", electronAsNode: true, home: "/Users/v" },
    );
    expect(env.OCW_DEVICE_TOKEN).toBeUndefined();
    expect(env.OCW_DEVICE_TOKEN_FILE).toBeUndefined();
    expect(env.OCW_SERVER_URL).toBe("http://localhost:4000");
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(env.ELECTRON_ENABLE_LOGGING).toBeUndefined();
    expect(env.OCW_HOME).toBe("/tmp/ocw");
    expect(env.PATH).toBe("/usr/bin:/bin:/Users/v/.local/bin:/opt/homebrew/bin:/usr/local/bin");
  });

  // Review WR-02: the AppImage updater's markers are about this app's own start, never the daemon's.
  it("drops the AppImage updater's install markers", () => {
    const env = buildDaemonEnv(
      { APPIMAGE_SILENT_INSTALL: "true", APPIMAGE_EXIT_AFTER_INSTALL: "true", APPIMAGE: "/x.AppImage" },
      { token: null, apiUrl: null, electronAsNode: true },
    );
    expect(env.APPIMAGE_SILENT_INSTALL).toBeUndefined();
    expect(env.APPIMAGE_EXIT_AFTER_INSTALL).toBeUndefined();
    expect(env.APPIMAGE).toBe("/x.AppImage");
  });

  it("sets no token when unpaired and no Electron flag for a system node", () => {
    const env = buildDaemonEnv(
      { OCW_DEVICE_TOKEN: "x" },
      { token: null, apiUrl: null, electronAsNode: false },
    );
    expect(env.OCW_DEVICE_TOKEN).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.OCW_SERVER_URL).toBeUndefined();
  });
});

describe("buildDaemonEnv host kind (07.16, PD-18, A-02)", () => {
  it("tells the daemon it runs under the desktop app, replacing an inherited value", () => {
    expect(buildDaemonEnv({}, { token: null, apiUrl: null, electronAsNode: false }).OCW_RUNTIME_HOST).toBe(
      "desktop",
    );
    const env = buildDaemonEnv(
      { OCW_RUNTIME_HOST: "service", PATH: "/usr/bin" },
      { apiUrl: "http://localhost:4000", electronAsNode: true },
    );
    expect(env.OCW_RUNTIME_HOST).toBe("desktop");
    expect(env.OCW_SERVER_URL).toBe("http://localhost:4000");
    expect(env.OCW_DEVICE_TOKEN).toBeUndefined();
  });

  // 07.13.1.1 (D-04, D-12, T-07.13.1.1-04-07): Assign to me is offered only on server devices, so the app's daemon must
  // never be able to announce `service`, whatever the app inherited.
  const inherited = ["service", "SERVICE", " service ", "laptop"];
  const combos = [undefined, "stale"].flatMap((inheritedToken) =>
    [null, "http://localhost:4000"].flatMap((apiUrl) =>
      [false, true].map((electronAsNode) => ({ inheritedToken, apiUrl, electronAsNode })),
    ),
  );
  it.each(inherited.flatMap((value) => combos.map((opts) => [value, opts] as const)))(
    "an inherited OCW_RUNTIME_HOST=%j with %j always yields desktop",
    (value, opts) => {
      const env = buildDaemonEnv(
        { OCW_RUNTIME_HOST: value, PATH: "/usr/bin", OCW_DEVICE_TOKEN: opts.inheritedToken },
        opts,
      );
      expect(env.OCW_DEVICE_TOKEN).toBeUndefined();
      expect(env.OCW_RUNTIME_HOST).toBe("desktop");
    },
  );
});

describe("buildDaemonEnv app version (07.13, D-18, PD-21)", () => {
  const base = { token: null, apiUrl: null, electronAsNode: false };

  it("passes the desktop app's version as OCW_APP_VERSION", () => {
    expect(buildDaemonEnv({}, { ...base, appVersion: "0.5.0" }).OCW_APP_VERSION).toBe("0.5.0");
    expect(buildDaemonEnv({}, { ...base, appVersion: "0.5.0-rc.1" }).OCW_APP_VERSION).toBe("0.5.0-rc.1");
  });

  it.each([[""], ["  "], ["latest"], ["0.5"], ["v0.5.0"], ["0.5.0\nX=1"], [`1.2.3-${"a".repeat(80)}`]])(
    "never passes an empty or non-semver version (%j), nor an inherited one",
    (appVersion) => {
      const env = buildDaemonEnv({ OCW_APP_VERSION: "9.9.9" }, { ...base, appVersion });
      expect(env.OCW_APP_VERSION).toBeUndefined();
    },
  );

  it("drops an inherited OCW_APP_VERSION when the app gives none", () => {
    expect(buildDaemonEnv({ OCW_APP_VERSION: "9.9.9" }, base).OCW_APP_VERSION).toBeUndefined();
  });
});

describe("supervised private launch", () => {
  function oldPairing() {
    const token = randomBytes(32).toString("base64url"),
      apiUrl = "https://api.example.test";
    return {
      kind: "legacy" as const,
      deviceId: randomUUID(),
      organizationId: randomUUID(),
      token,
      apiUrl,
      pairingId: legacyPairingId(token, apiUrl),
    };
  }

  it("hands a v0.6.8 pairing to the daemon in legacy transition mode, bound to one pid and challenge", async () => {
    const previous = oldPairing();
    const [main, child] = duplexPair();
    const received = receiveDesktopLaunch(child, {
      pid: 123,
      parentPid: process.pid,
      apiUrl: previous.apiUrl,
    });
    const launch = prepareDesktopLaunch(previous);
    await launch.transfer(main, 123);
    const packet = await received;
    expect(packet?.identity).toEqual(previous);
    expect(packet?.folderSecret === launch.folderSecret && launch.folderSecret !== previous.token).toBe(true);
    expect(main.destroyed && child.destroyed).toBe(true);
    // A different origin is still refused.
    const [again, other] = duplexPair();
    const refused = receiveDesktopLaunch(other, {
      pid: 123,
      parentPid: process.pid,
      apiUrl: "https://other.example.test",
    }).then(
      () => false,
      () => true,
    );
    await prepareDesktopLaunch(previous)
      .transfer(again, 123)
      .catch(() => undefined);
    expect(await refused).toBe(true);
  });

  it("binds a fresh folder secret to a single pid, challenge and pipe, then closes both ends", async () => {
    const identity = signedLaunchFixture();
    let prior: string | undefined;
    for (let i = 0; i < 2; i++) {
      const launch = prepareDesktopLaunch(identity);
      const [main, daemon] = duplexPair();
      const received = receiveDesktopLaunch(daemon, {
        pid: 123,
        parentPid: process.pid,
        apiUrl: identity.apiUrl,
      });
      await launch.transfer(main, 123);
      const packet = await received;
      expect(
        packet?.identity.kind === "signed" &&
          packet.identity.privateKey === identity.privateKey &&
          packet.identity.recovery.deviceId === identity.recovery.deviceId &&
          packet.identity.recovery.generation === identity.recovery.generation,
      ).toBe(true);
      expect(
        packet?.folderSecret === launch.folderSecret &&
          packet?.identity.pairingId === identity.pairingId &&
          packet.folderSecret !== identity.pairingId &&
          packet?.folderSecret !== identity.privateKey &&
          packet?.folderSecret !== identity.recovery.fingerprint &&
          packet?.folderSecret !== prior,
      ).toBe(true);
      prior = packet?.folderSecret;
      expect(main.destroyed && daemon.destroyed).toBe(true);
      const [again, other] = duplexPair();
      await expect(launch.transfer(again, 123)).rejects.toThrow();
      expect(again.destroyed).toBe(true);
      other.destroy();
    }
  });

  it("keeps folder relaunch explicit and unavailable outside a paired idle native owner", () => {
    const report = { paired: true, connected: true, appUpdate: { state: "idle" as const, running: 0 } };
    expect(folderRestoreState("darwin", report)).toEqual({
      enabled: true,
      message: "Local folders need a new private connection.",
    });
    expect(folderRestoreState("linux", { ...report, appUpdate: { state: "idle", running: 1 } })).toEqual({
      enabled: false,
      message: "Local folders are unavailable while work is running.",
    });
    expect(folderRestoreState("win32", report)).toEqual({
      enabled: false,
      message: "Local folders are unavailable on this platform.",
    });
    for (const status of [
      null,
      { ...report, connected: false },
      { ...report, paired: false },
      { ...report, appUpdate: { state: "held" as const, running: 0 } },
    ])
      expect(folderRestoreState("darwin", status).enabled).toBe(false);
  });

  it("closes a stalled handoff on both sides within ten seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const identity = signedLaunchFixture();
    const [sender, idleChild] = duplexPair();
    const [idleParent, receiver] = duplexPair();
    try {
      const send = prepareDesktopLaunch(identity).transfer(sender, 123);
      const receive = receiveDesktopLaunch(receiver, {
        pid: 123,
        parentPid: process.pid,
        apiUrl: identity.apiUrl,
      });
      const failures = Promise.all(
        [send, receive].map((p) => expect(p).rejects.toThrow("Desktop handoff refused")),
      );
      await vi.advanceTimersByTimeAsync(10_001);
      await failures;
      expect(sender.destroyed && receiver.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
      idleChild.destroy();
      idleParent.destroy();
    }
  });

  it("refuses a replay or a reused folder identity even when process ids match", async () => {
    const identity = signedLaunchFixture();
    for (const replay of [true, false]) {
      const [main, daemon] = duplexPair();
      const received = receiveDesktopLaunch(daemon, {
        pid: 123,
        parentPid: process.pid,
        apiUrl: identity.apiUrl,
      });
      main.once("data", (nonce: Buffer) =>
        main.end(
          JSON.stringify({
            version: 1,
            pid: 123,
            parentPid: process.pid,
            identity,
            nonce: replay ? randomBytes(32).toString("hex") : nonce.toString("hex"),
            folderSecret: replay ? randomBytes(32).toString("hex") : identity.pairingId,
          }),
        ),
      );
      await expect(received).rejects.toThrow("Desktop handoff refused");
      expect(daemon.destroyed).toBe(true);
      main.destroy();
    }
  });

  it("discards an interrupted, oversized, wrong pid or cross-origin identity", async () => {
    const identity = signedLaunchFixture();
    for (const mode of ["short", "large", "pid", "origin"]) {
      const [main, daemon] = duplexPair();
      const received = receiveDesktopLaunch(daemon, {
        pid: 123,
        parentPid: process.pid,
        apiUrl: mode === "origin" ? "https://other.example.test" : identity.apiUrl,
      });
      const refused = expect(received).rejects.toThrow("Desktop handoff refused");
      if (mode === "pid" || mode === "origin")
        await prepareDesktopLaunch(identity).transfer(main, mode === "pid" ? 222 : 123);
      else main.once("data", () => main.end(mode === "short" ? Buffer.from("{") : Buffer.alloc(8193)));
      await refused;
      expect(daemon.destroyed).toBe(true);
      main.destroy();
    }
  });

  it("does not route a protected identity through developer overrides or inherited launch variables", () => {
    const command = resolveDaemonCommand({
      isPackaged: false,
      protectedLaunch: true,
      appPath: "/synthetic",
      resourcesPath: "/synthetic",
      execPath: "/synthetic/node",
      env: { OCW_DAEMON_NODE: "foreign", OCW_DAEMON_ENTRY: "foreign" },
    });
    expect(command.command).toBe("/synthetic/node");
    expect(command.args.includes("foreign")).toBe(false);
    const env = buildDaemonEnv(
      {
        OCW_DEVICE_KEY: "foreign",
        OCW_DEVICE_TOKEN: "foreign",
        OCW_FOLDER_SECRET: "foreign",
        OCW_DESKTOP_SUPERVISED: "foreign",
        OCW_DEVICE_TOKEN_FILE: "foreign",
        NODE_OPTIONS: "foreign",
        NODE_CHANNEL_FD: "foreign",
        OCW_SERVER_URL: "foreign",
      },
      { apiUrl: null, electronAsNode: false },
    );
    expect(Object.values(env).includes("foreign")).toBe(false);
  });
});

describe("augmentPath", () => {
  it("does not duplicate entries", () => {
    expect(augmentPath("/opt/homebrew/bin:/usr/bin", "/h")).toBe(
      "/opt/homebrew/bin:/usr/bin:/h/.local/bin:/usr/local/bin",
    );
  });
});

it("uses only the verified command, bundled module and cwd even with packaged overrides", () => {
  const resourcesPath = join(tmpdir(), "synthetic", "resources");
  const cwd = join(resourcesPath, "daemon");
  const entry = join(cwd, "ocw-runtime.mjs");
  const command = join(resourcesPath, "runtime", "node");
  // This verifies launch wiring only. The fixture is never run as a native binary.
  const verify = vi.spyOn(runtime, "standaloneDaemon").mockReturnValue({ command, entry, cwd, manifest: {} });
  try {
    const cmd = resolveDaemonCommand({
      isPackaged: true,
      appPath: "/synthetic/app",
      resourcesPath,
      execPath: "/synthetic/OCW",
      env: { OCW_DAEMON_ENTRY: "rogue", OCW_DAEMON_NODE: "rogue", PATH: "rogue", ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(verify).toHaveBeenCalledWith(resourcesPath);
    expect(cmd).toEqual({ command, args: [entry, "run"], cwd, electronAsNode: false });
  } finally {
    verify.mockRestore();
  }
});

describe("reviewed standalone inputs", () => {
  it("loads the isolated hook's build-local verifier without the source scripts directory", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "ocw-build-"));
    try {
      const scripts = join(projectDir, "scripts");
      mkdirSync(scripts);
      mkdirSync(join(projectDir, "dist", "daemon", "node_modules"), { recursive: true });
      mkdirSync(join(projectDir, "resources"));
      const hook = join(scripts, "after-pack.cjs");
      copyFileSync(new URL("../../scripts/after-pack.cjs", import.meta.url), hook);
      copyFileSync(
        new URL("../../scripts/runtime-inputs.mjs", import.meta.url),
        join(projectDir, "dist", "runtime-inputs.mjs"),
      );
      const afterPack = createRequire(import.meta.url)(hook).default;
      vi.stubEnv("OCW_NODE_ARCHIVES", join(projectDir, "missing"));
      await expect(
        afterPack({
          arch: 1,
          electronPlatformName: "linux",
          appOutDir: projectDir,
          packager: { projectDir, appInfo: { productFilename: "OCW" } },
        }),
      ).rejects.toThrow("Standalone runtime refused");
    } finally {
      vi.unstubAllEnvs();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
  it.each([
    [
      "darwin",
      "arm64",
      "node-v24.22.1-darwin-arm64.tar.gz",
      "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7",
    ],
    [
      "win32",
      "x64",
      "node-v24.22.1-win-x64.zip",
      "d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5",
    ],
    [
      "linux",
      "x64",
      "node-v24.22.1-linux-x64.tar.gz",
      "eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c",
    ],
  ])(
    "requires an authenticated archive for %s %s before creating resources",
    (platform, arch, archive, archiveSha256) => {
      const pin = runtime.runtimeInput(platform, arch);
      expect(pin).toMatchObject({ version: "24.22.1", platform, arch, archive, archiveSha256 });
      expect(pin.executableSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pin.licenseSha256).toMatch(/^[0-9a-f]{64}$/);
      const dir = mkdtempSync(join(tmpdir(), "ocw-invalid-"));
      try {
        const stage = () => runtime.stageStandalone({ platform, arch, resources: dir, archives: dir });
        expect(stage).toThrow("Standalone runtime refused");
        writeFileSync(join(dir, archive), "unreviewed");
        expect(stage).toThrow("Standalone runtime refused");
        expect(() => mkdirSync(join(dir, "runtime"))).not.toThrow();
        // A self-consistent receipt with a substituted digest cannot supply trust.
        writeFileSync(
          join(dir, "runtime", "manifest.json"),
          `${JSON.stringify({ ...pin, executableSha256: "0".repeat(64) })}\n`,
        );
        writeFileSync(join(dir, "runtime", "LICENSE"), "substituted");
        writeFileSync(join(dir, "runtime", platform === "win32" ? "node.exe" : "node"), "substituted");
        expect(() => runtime.verifyStandalone(dir, platform, arch)).toThrow("Standalone runtime refused");
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );
  it.each([
    ["darwin", "x64"],
    ["linux", "arm64"],
    ["win32", "ia32"],
    ["win", "x64"],
    ["freebsd", "x64"],
  ])("rejects unreviewed %s %s", (platform, arch) => {
    expect(() => runtime.runtimeInput(platform, arch)).toThrow("Standalone runtime refused");
  });
});
