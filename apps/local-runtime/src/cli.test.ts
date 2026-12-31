import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  verify,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  DEVICE_TOKEN_AUDIENCE,
  decodeFrameHeader,
  FRAME_HEADER_BYTES,
  FRAME_TYPES,
  type RuntimeId,
} from "@ocw/contracts";
import { DeviceEnrollmentChallenge, DeviceExchangeChallenge, deviceProofBytes } from "@ocw/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { fixtureAuthority, spawnFixtureRuntime } from "../../../e2e/support/headless-server.js";
import { CFT_PINS, CFT_VERSION, cftPlatformOf, headlessShellRelativePath } from "./browser/pins.js";
import { captureLegacyToken, retireLegacyToken, savedDeviceReference } from "./config.js";
import { provisionServiceControl } from "./control-secret.js";
import {
  authenticatedControlRequest,
  type ControlRequest,
  ControlRequestSchema,
  ControlSocketServer,
  controlSocketPath,
} from "./control-socket.js";
import { Daemon } from "./daemon.js";
import { encodeDesktopKey, sendDesktopLaunch } from "./desktop-identity.js";
import { DoctorReport } from "./doctor.js";
import { silentLogger } from "./logger.js";
import type { AgentRuntime } from "./runtime.js";
import { reserveInstallation } from "./singleton.js";
import { testControlHost } from "./testing-control.js";
import { signedDeviceFixture } from "./testing-signed-device.js";

const BIN = join(import.meta.dirname, "..", "bin", "ocw-runtime");
const dirs: string[] = [];
const fixtureStore = testControlHost();
fixtureStore.install();
const host = fixtureAuthority("http://127.0.0.1:9");
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function cli(home: string, args: string[], env: Record<string, string> = {}): string {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("OCW_")),
  ) as Record<string, string>;
  return execFileSync(process.execPath, [BIN, ...args], {
    env: { ...base, OCW_HOME: home, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("production installation owner", () => {
  it("reads service status with the CLI host and keeps a locked store distinct from a stopped daemon", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-host-")));
    dirs.push(home);
    const daemon = await Daemon.create({
      home,
      env: { OCW_RUNTIME_HOST: "service" },
      runtimes: [],
      logger: silentLogger,
      projects: { gitVersion: async () => null },
    });
    try {
      await daemon.start();
      const status = await cliAsync(home, ["status"], { HOME: home });
      expect(status.code).toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({ paired: false, sessions: [], host: "service" });
      fixtureStore.lock(true);
      const locked = await cliAsync(home, ["status"], { HOME: home });
      expect(locked.code).toBe(1);
      expect(locked.stderr).toContain("Protected runtime control unavailable");
      expect(locked.stderr.includes(home)).toBe(false);
      expect(locked.stdout).toEqual("");
    } finally {
      fixtureStore.lock(false);
      await daemon.stop();
    }
  }, 30_000);
  it("excludes a second writer before the handoff, through admission, and through shutdown", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-o-")));
    dirs.push(root);
    const home = join(root, "h"),
      projects = join(root, "projects");
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(projects, { mode: 0o700 });
    const service = createServer((req, res) => void identity.exchange(req, res, req.url ?? ""));
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
    const { privateKey } = generateKeyPairSync("ed25519");
    const identity = await signedDeviceFixture(origin, randomUUID(), randomUUID(), privateKey);
    const sockets = new WebSocketServer({ server: service });
    let hellos = 0;
    sockets.on("connection", (socket, req) => {
      const proved = identity.prove(socket, req);
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString());
        if (!proved(frame)) return;
        if (frame.type === "hello") {
          hellos++;
          socket.send(
            JSON.stringify({
              type: "welcome",
              deviceId: identity.binding.deviceId,
              organizationId: identity.binding.organizationId,
              resume: 1,
              eventReceipts: 1,
            }),
          );
        }
        if (frame.type === "resume") socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
      });
    });
    const data = [join(home, "runtime.json"), join(home, "projects.json")] as const;
    const [config, registry] = data;
    writeFileSync(config, JSON.stringify({ serverUrl: origin }), { mode: 0o600 });
    writeFileSync(registry, JSON.stringify({ projects: [], teamFolders: { [randomUUID()]: "team" } }), {
      mode: 0o600,
    });
    const env = {
      HOME: root,
      OCW_HOME: home,
      OCW_PROJECTS_ROOT: projects,
      OCW_RUNTIME_FAKE: "1",
      OCW_RUNTIME_UPDATES: "off",
      PATH: "/usr/bin:/bin",
      ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    const endpoint = controlSocketPath(home);
    const management = {
      kind: "desktop-control-v1" as const,
      generation: 1,
      installationId: randomUUID(),
      token: randomBytes(32).toString("hex"),
    };
    const controlRequest = authenticatedControlRequest({ control: () => management });
    const generation = randomUUID();
    const sentinelPaths = [
      join(home, "browsers", "run", randomUUID(), "profile"),
      join(home, "run", "workspace-mcp", randomUUID(), `${generation}.cap`),
      join(home, "run", "sessions", randomUUID(), "shim-token"),
      join(projects, "team", `.ocw-creating-${randomUUID()}-AbC123`, "pending"),
      join(home, "folders", "vault", `${generation}.state`),
    ];
    const plant = () => {
      for (const file of sentinelPaths) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, randomBytes(32), { mode: 0o600 });
      }
    };
    function snapshot() {
      return [...data, ...sentinelPaths].map((p) => {
        if (!existsSync(p)) return null;
        const st = statSync(p, { bigint: true });
        return [
          st.dev,
          st.ino,
          st.mode,
          st.mtimeNs,
          createHash("sha256").update(readFileSync(p)).digest("hex"),
        ];
      });
    }
    const children = new Set<ChildProcess>();
    function start(desktop: boolean) {
      const processEnv = desktop ? { ...env, OCW_RUNTIME_HOST: "desktop", OCW_DESKTOP_SUPERVISED: "2" } : env;
      const child = spawn(process.execPath, [BIN, "run"], {
        env: processEnv,
        stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
      });
      children.add(child);
      let initialized = false;
      child.stderr?.on("data", (data: Buffer) => {
        if (data.includes("using the fake runtime") || data.includes("control socket listening"))
          initialized = true;
      });
      const exited = new Promise<number | null>((resolve) =>
        child.once("close", (code) => {
          children.delete(child);
          resolve(code);
        }),
      );
      const handoff = child.stdio[4] as Duplex;
      handoff.on("error", () => {});
      return { child, handoff, exited, initialized: () => initialized };
    }
    const lose = async (desktop: boolean) => {
      const contender = start(desktop);
      let handoffBytes = 0;
      contender.handoff.on("data", (buf: Buffer) => {
        handoffBytes += buf.length;
      });
      const deadline = setTimeout(() => contender.child.kill("SIGKILL"), 4500);
      try {
        const code = await contender.exited;
        return { pid: contender.child.pid, code, handoffBytes, initialized: contender.initialized() };
      } finally {
        clearTimeout(deadline);
      }
    };
    try {
      plant();
      const pending = snapshot();
      const winner = start(true);
      const pid = winner.child.pid!;
      // A real supervisor gets this challenge only inside Daemon.create.
      // Leave it unread until the independently launched CLI has finished.
      winner.handoff.read(0);
      await vi.waitFor(() => expect(winner.handoff.readableLength).toBe(32), { timeout: 9000 });
      const first = await lose(false);
      expect(snapshot()).toEqual(pending);
      expect(first.pid).not.toBe(pid);
      expect(first).toMatchObject({ code: 1, handoffBytes: 0, initialized: false });
      expect(winner.child.exitCode).toBeNull();
      expect(hellos).toBe(0);
      expect(identity.counts.challenges).toBe(0);
      if (process.platform !== "win32") expect(existsSync(endpoint)).toBe(false);
      await sendDesktopLaunch(
        winner.handoff,
        pid,
        {
          kind: "signed",
          apiUrl: origin,
          webUrl: origin,
          pairingId: randomBytes(32).toString("hex"),
          privateKey: encodeDesktopKey(privateKey),
          recovery: { ...identity.binding, clientId: "ocw-desktop", approvalId: randomUUID() },
        },
        randomBytes(32).toString("hex"),
        management,
      );
      await vi.waitFor(() => expect(hellos).toBe(1), { timeout: 12000 });
      await vi.waitFor(
        async () => {
          const status = await controlRequest(endpoint, { cmd: "status" });
          expect(status).toMatchObject({
            ok: true,
            result: { paired: true, connected: true, host: "desktop" },
          });
        },
        { timeout: 5000 },
      );
      expect(snapshot().slice(2, 6)).toEqual([null, null, null, null]);
      plant();
      const active = snapshot();
      const address = () =>
        process.platform === "win32" ? endpoint : statSync(endpoint, { bigint: true }).ino;
      const before = address();
      const second = await lose(true);
      expect(second).toMatchObject({ code: 1, handoffBytes: 0, initialized: false });
      expect(second.pid).not.toBe(pid);
      expect(snapshot()).toEqual(active);
      expect(address()).toEqual(before);
      expect(await controlRequest(endpoint, { cmd: "status" })).toMatchObject({
        ok: true,
        result: { paired: true, connected: true, host: "desktop" },
      });
      expect(winner.child.pid).toBe(pid);
      expect(winner.child.exitCode).toBeNull();
      expect(hellos).toBe(1);
      expect(identity.counts).toMatchObject({ proofs: 1, challenges: 1, failures: 0, tokens: 1 });
      await controlRequest(endpoint, { cmd: "shutdown" });
      expect(await winner.exited).toBe(0);
      expect(existsSync(endpoint)).toBe(false);
    } finally {
      await Promise.all(
        [...children].map(async (child) => {
          const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
          child.kill("SIGKILL");
          await closed;
        }),
      );
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      await new Promise<void>((resolve) => service.close(() => resolve()));
    }
  }, 45000);

  it("releases a failed initialization and refuses linked homes without adjusting their permissions", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-init-")));
    dirs.push(root);
    const home = join(root, "h");
    mkdirSync(home, { mode: 0o700 });
    const malformed = join(home, "runtime.json");
    writeFileSync(malformed, "{", { mode: 0o600 });
    async function failStart(dir: string) {
      return new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, [BIN, "run"], {
          env: {
            OCW_HOME: dir,
            HOME: root,
            PATH: "/usr/bin:/bin",
            OCW_RUNTIME_FAKE: "1",
            OCW_RUNTIME_UPDATES: "off",
          },
          stdio: "ignore",
        });
        const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    }
    expect(await failStart(home)).toBe(1);
    expect(readFileSync(malformed, "utf8")).toBe("{");
    expect(readdirSync(home)).toEqual(["runtime.json"]);
    const next = new ControlSocketServer(controlSocketPath(home), async () => true);
    try {
      await next.listen();
    } finally {
      await next.close();
    }
    if (process.platform !== "win32") {
      const link = join(root, "alias");
      symlinkSync(home, link);
      chmodSync(home, 0o755);
      expect(await failStart(link)).toBe(1);
      expect(statSync(home).mode & 0o777).toBe(0o755);
      expect(readdirSync(home)).toEqual(["runtime.json"]);
    }
  }, 30000);
});

describe("ocw-runtime full-access (headless opt-in, ADR-0012)", () => {
  it("on / off write runtime.json (0600) with no daemon running; status prints the value and its source", () => {
    const home = mkdtempSync(join(tmpdir(), "ocw-cli-"));
    dirs.push(home);
    expect(JSON.parse(cli(home, ["full-access", "status"]))).toEqual({
      fullAccessOptIn: false,
      fullAccessSource: "config",
      daemon: "stopped",
    });
    cli(home, ["full-access", "on"]);
    const file = join(home, "runtime.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ fullAccess: { optIn: true } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(cli(home, ["full-access", "status"]))).toMatchObject({ fullAccessOptIn: true });
    expect(JSON.parse(cli(home, ["full-access", "status"], { OCW_ALLOW_FULL_ACCESS: "0" }))).toMatchObject({
      fullAccessOptIn: false,
      fullAccessSource: "env",
    });
    cli(home, ["full-access", "off"]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ fullAccess: { optIn: false } });
  }, 30_000);
});

describe("ocw-runtime isolated-server (07.16, D-19, PD-18)", () => {
  it("on warns on stderr and prints JSON; status with the daemon stopped; the env overrides; a bad sub-command is usage", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(home);
    writeFileSync(join(home, "runtime.json"), JSON.stringify({ fullAccess: { optIn: true } }));
    const on = await cliAsync(home, ["isolated-server", "on"], { OCW_RUNTIME_HOST: "service" });
    expect(on.code).toBe(0);
    expect(on.stderr).toContain(
      "Isolated server: bots that read outside content may run Full access sessions here. Turn this on only on a machine that holds nothing else that matters.",
    );
    expect(JSON.parse(on.stdout)).toEqual({
      isolatedServer: true,
      isolatedServerSource: "config",
      host: "service",
      honoured: true,
      daemon: "stopped",
    });
    const file = join(home, "runtime.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      fullAccess: { optIn: true },
      isolatedServer: { on: true },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // Not a service host: stored, but not honoured.
    const status = await cliAsync(home, ["isolated-server", "status"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toEqual({
      isolatedServer: true,
      isolatedServerSource: "config",
      host: null,
      honoured: false,
      daemon: "stopped",
    });

    const forcedOff = await cliAsync(home, ["isolated-server", "on"], {
      OCW_RUNTIME_HOST: "service",
      OCW_ISOLATED_SERVER: "0",
    });
    expect(JSON.parse(forcedOff.stdout)).toMatchObject({
      isolatedServer: false,
      isolatedServerSource: "env",
      honoured: false,
    });
    expect(forcedOff.stderr).toContain("OCW_ISOLATED_SERVER");

    const off = await cliAsync(home, ["isolated-server", "off"], { OCW_RUNTIME_HOST: "service" });
    expect(off.code).toBe(0);
    expect(off.stderr).not.toContain("Isolated server: bots");
    expect(JSON.parse(readFileSync(file, "utf8")).isolatedServer).toEqual({ on: false });

    const bad = await cliAsync(home, ["isolated-server", "maybe"]);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toContain("usage: ocw-runtime isolated-server on|off|status");
    expect(JSON.parse(readFileSync(file, "utf8")).isolatedServer).toEqual({ on: false });
  }, 60_000);

  it("daemon running: the daemon reloads the mark and the JSON says running", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(home);
    const daemon = await Daemon.create({
      home,
      env: { OCW_RUNTIME_HOST: "service" },
      runtimes: [stubRuntime("claude-code")],
      logger: silentLogger,
    });
    try {
      await daemon.start();
      const on = await cliAsync(home, ["isolated-server", "on"]);
      expect(on.code).toBe(0);
      expect(JSON.parse(on.stdout)).toEqual({
        isolatedServer: true,
        isolatedServerSource: "config",
        host: "service",
        honoured: true,
        daemon: "running",
      });
      expect(await daemon.status()).toMatchObject({
        isolatedServer: true,
        isolatedServerSource: "config",
        host: "service",
      });
    } finally {
      await daemon.stop();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// 07.11 `ocw-runtime updates status|check|now` (D-05, D-09, PD-08). PD-19: a fake CLI in a scratch HOME and PATH;
// the daemon-down report only resolves (it runs nothing); the in-process daemon has its level off.

const FAKE_CLI = fileURLToPath(new URL("./maintenance/fake-cli/fake-cli.mjs", import.meta.url));

function cliAsync(
  home: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("OCW_")),
  ) as Record<string, string>;
  if (existsSync(controlSocketPath(home))) {
    return new Promise((resolve, reject) => {
      const child = spawnFixtureRuntime(host, {
        home,
        args,
        controlProvider: fixtureStore.provider,
        env: { ...base, OCW_HOME: home, ...env },
      });
      let stdout = "",
        stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BIN, ...args],
      { env: { ...base, OCW_HOME: home, ...env }, encoding: "utf8" },
      (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
    );
  });
}

function stubRuntime(id: RuntimeId): AgentRuntime {
  return {
    id,
    capabilities: {
      supportsSteer: false,
      supportsResume: false,
      supportsPermissionModes: ["default"],
      supportsImages: false,
    },
    detect: async () => ({ id, installed: true, version: "9.9.9", loggedIn: true }),
    start: async () => undefined,
    prompt: async () => undefined,
    interrupt: async () => undefined,
    resolveApproval: () => false,
    activeTurns: () => 0,
    retireIdle: async () => 0,
    stop: async () => undefined,
    stopAll: async () => undefined,
  };
}

describe("ocw-runtime projects-root (07.22-05, D-04, D-12)", () => {
  function scratch(): { userHome: string; home: string; env: Record<string, string> } {
    const userHome = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-proot-")));
    dirs.push(userHome);
    const home = join(userHome, ".ocw");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "runtime.json"), JSON.stringify({ fullAccess: { optIn: true } }), {
      mode: 0o600,
    });
    // A scratch HOME: nothing here touches the real ~/.ocw or ~/OCW Projects.
    return { userHome, home, env: { HOME: userHome, OCW_RUNTIME_HOST: "service" } };
  }

  it("sets, reports and clears the folder locally with fixed sentences; the path is never printed", async () => {
    const { userHome, home, env } = scratch();
    const off = await cliAsync(home, ["projects-root"], env);
    expect(off.code, off.stderr).toBe(0);
    expect(off.stdout).toContain("Project creation is off");

    const root = join(userHome, "ocw-projects");
    const on = await cliAsync(home, ["projects-root", root], env);
    expect(on.code, on.stderr).toBe(0);
    expect(on.stdout.trim()).toBe("Project creation is on for this device.");
    const file = join(home, "runtime.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      fullAccess: { optIn: true },
      projects: { root },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(root).mode & 0o777).toBe(0o700);

    const status = await cliAsync(home, ["projects-root"], env);
    expect(status.stdout.trim()).toBe("Project creation: set up");
    for (const out of [off, on, status]) {
      expect(out.stdout).not.toContain(userHome);
      expect(out.stderr).not.toContain(userHome);
    }

    const cleared = await cliAsync(home, ["projects-root", "off"], env);
    expect(cleared.code, cleared.stderr).toBe(0);
    expect(cleared.stdout.trim()).toBe("Project creation is off for this device.");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ fullAccess: { optIn: true }, projects: {} });

    const fromEnv = await cliAsync(home, ["projects-root"], { ...env, OCW_PROJECTS_ROOT: root });
    expect(fromEnv.stdout.trim()).toBe("Project creation: set up (set by OCW_PROJECTS_ROOT)");
  }, 30_000);

  it("a refused folder exits non-zero with its fixed sentence and writes nothing", async () => {
    const { userHome, home, env } = scratch();
    const file = join(home, "runtime.json");
    const before = readFileSync(file, "utf8");
    for (const dir of [userHome, join(home, "projects"), "/"]) {
      const r = await cliAsync(home, ["projects-root", dir], env);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain("That folder cannot hold projects");
      expect(r.stderr).not.toContain(userHome);
    }
    writeFileSync(join(userHome, "a-file"), "x");
    const notDir = await cliAsync(home, ["projects-root", join(userHome, "a-file")], env);
    expect(notDir.code).not.toBe(0);
    expect(notDir.stderr).toContain("not a folder");
    expect(readFileSync(file, "utf8")).toBe(before);
    // A configured folder that disappeared: status says why creation is off.
    writeFileSync(file, JSON.stringify({ projects: { root: join(userHome, "gone") } }));
    const gone = await cliAsync(home, ["projects-root"], env);
    expect(gone.code).toBe(0);
    expect(gone.stdout).toContain("Project creation is off: That folder does not exist");
  }, 30_000);
});

describe("ocw-runtime updates (07.11, D-09, PD-08)", () => {
  /** An OCW home plus a scratch user home with a native fake Claude Code 2.1.290. */
  function scratch(): { home: string; userHome: string; env: Record<string, string> } {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(home);
    const userHome = join(home, "user");
    mkdirSync(userHome);
    execFileSync(process.execPath, [FAKE_CLI, "install-fake", "claude-native", userHome, "2.1.290"]);
    const nodeBin = join(userHome, "node-bin");
    mkdirSync(nodeBin);
    symlinkSync(process.execPath, join(nodeBin, "node"));
    return {
      home,
      userHome,
      env: {
        HOME: userHome,
        PATH: [join(userHome, ".local", "bin"), nodeBin].join(":"),
        // Never the public registry from a test, whatever runs.
        OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9",
      },
    };
  }

  it("daemon down: status is a local resolve-only report; check and now say the runtime is not running", async () => {
    const { home, env } = scratch();
    const status = await cliAsync(home, ["updates", "status"], env);
    expect(status.code).toBe(0);
    const report = JSON.parse(status.stdout) as {
      daemon: string;
      localLevel: string;
      runtimes: Array<Record<string, unknown>>;
    };
    expect(report).toMatchObject({ daemon: "stopped", localLevel: "automatic", localLevelSource: "config" });
    expect(report.runtimes.find((r) => r.runtime === "claude-code")).toMatchObject({
      method: "native",
      location: "~/.local/bin",
      canUpdate: true,
      updateCommand: "claude update",
    });
    expect(status.stdout).not.toContain(home);
    for (const args of [
      ["updates", "check"],
      ["updates", "now", "claude-code"],
    ]) {
      const out = await cliAsync(home, args, env);
      expect(out.code).toBe(1);
      expect(out.stdout.trim()).toBe("the runtime is not running");
    }
    const usage = await cliAsync(home, ["updates", "now", "opencode"], env);
    expect(usage.code).toBe(1);
    expect(usage.stderr).toContain("usage: ocw-runtime updates");
  }, 60_000);

  it("daemon running: status prints the levels and statuses; now prints the refusal and exits 1; check answers", async () => {
    const { home, userHome, env } = scratch();
    const claudeBin = join(userHome, ".local", "bin", "claude");
    const daemon = await Daemon.create({
      home,
      env: { ...env, OCW_RUNTIME_UPDATES: "off" },
      runtimes: [stubRuntime("claude-code")],
      logger: silentLogger,
      maintenance: { userHome, which: (name) => (name === "claude" ? claudeBin : null) },
    });
    try {
      await daemon.start();
      // The first version probe runs after start resolves; under load it can still be pending on the first status.
      let parsed: { runtimes: Array<Record<string, unknown>> } = { runtimes: [] };
      await vi.waitFor(
        async () => {
          const status = await cliAsync(home, ["updates", "status"], env);
          expect(status.code).toBe(0);
          parsed = JSON.parse(status.stdout) as typeof parsed;
          expect(parsed.runtimes.find((r) => r.runtime === "claude-code")?.installedVersion).toBe("2.1.290");
        },
        { timeout: 20_000, interval: 250 },
      );
      expect(parsed).toMatchObject({
        daemon: "running",
        localLevel: "off",
        localLevelSource: "env",
        effectiveLevel: "off",
        orgLevelReceived: false,
      });
      expect(parsed.runtimes.find((r) => r.runtime === "claude-code")).toMatchObject({
        installedVersion: "2.1.290",
        method: "native",
        state: "idle",
        latestVersion: null,
      });
      const now = await cliAsync(home, ["updates", "now", "claude-code"], env);
      expect(now.code).toBe(1);
      expect(now.stdout.trim()).toBe("updates are off on this device");
      const check = await cliAsync(home, ["updates", "check"], env);
      expect(check.code).toBe(0);
      expect(JSON.parse(check.stdout)).toMatchObject({ effectiveLevel: "off" });
    } finally {
      await daemon.stop();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// 07.11-08 `ocw-runtime updates automatic|notify|off` (D-02): the device owner's level, written to runtime.json and
// applied by a running daemon through the value-less reloadConfig.

const ENV_NOTE = "Note: OCW_RUNTIME_UPDATES in the daemon's environment overrides runtime.json.";

describe("ocw-runtime updates automatic|notify|off (07.11-08, D-02)", () => {
  function plainHome(): string {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(home);
    return home;
  }

  it("daemon down: writes runtime.json (0600, other keys kept) and prints the file's level; a bad level is a usage error", async () => {
    const home = plainHome();
    writeFileSync(join(home, "runtime.json"), JSON.stringify({ fullAccess: { optIn: true } }));
    const env = { OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9" };
    const notify = await cliAsync(home, ["updates", "notify"], env);
    expect(notify.code).toBe(0);
    expect(JSON.parse(notify.stdout)).toEqual({
      localLevel: "notify",
      localLevelSource: "config",
      daemon: "stopped",
    });
    expect(notify.stderr).toBe("");
    const file = join(home, "runtime.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      fullAccess: { optIn: true },
      runtimeUpdates: { level: "notify" },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const overridden = await cliAsync(home, ["updates", "off"], { ...env, OCW_RUNTIME_UPDATES: "automatic" });
    expect(overridden.code).toBe(0);
    expect(JSON.parse(overridden.stdout)).toEqual({
      localLevel: "automatic",
      localLevelSource: "env",
      daemon: "stopped",
    });
    expect(overridden.stderr).toContain(ENV_NOTE);
    expect(JSON.parse(readFileSync(file, "utf8")).runtimeUpdates).toEqual({ level: "off" });

    const bad = await cliAsync(home, ["updates", "sometimes"], env);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("usage: ocw-runtime updates automatic|notify|off");
    expect(JSON.parse(readFileSync(file, "utf8")).runtimeUpdates).toEqual({ level: "off" });
  }, 60_000);

  it("daemon running: the daemon reloads the level at once; with OCW_RUNTIME_UPDATES in its env the change is overridden", async () => {
    const home = plainHome();
    const userHome = join(home, "user");
    mkdirSync(userHome);
    const daemonEnv = {
      HOME: userHome,
      PATH: "/usr/bin:/bin",
      OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9",
    };
    const opts = {
      home,
      runtimes: [stubRuntime("claude-code")],
      logger: silentLogger,
      maintenance: { userHome, which: () => null },
    };
    let daemon = await Daemon.create({ ...opts, env: daemonEnv });
    try {
      await daemon.start();
      const notify = await cliAsync(home, ["updates", "notify"]);
      expect(notify.code).toBe(0);
      expect(JSON.parse(notify.stdout)).toEqual({
        localLevel: "notify",
        localLevelSource: "config",
        effectiveLevel: "notify",
        daemon: "running",
      });
      expect(notify.stderr).toBe("");
      const status = (await daemon.status()) as { runtimeUpdates: Record<string, unknown> };
      expect(status.runtimeUpdates).toMatchObject({ localLevel: "notify", localLevelSource: "config" });
      const off = await cliAsync(home, ["updates", "off"]);
      expect(JSON.parse(off.stdout)).toMatchObject({ localLevel: "off", effectiveLevel: "off" });
    } finally {
      await daemon.stop();
    }

    daemon = await Daemon.create({ ...opts, env: { ...daemonEnv, OCW_RUNTIME_UPDATES: "automatic" } });
    try {
      await daemon.start();
      const off = await cliAsync(home, ["updates", "off"]);
      expect(off.code).toBe(0);
      expect(JSON.parse(off.stdout)).toEqual({
        localLevel: "automatic",
        localLevelSource: "env",
        effectiveLevel: "notify", // no org level yet (D-10)
        daemon: "running",
      });
      expect(off.stderr).toContain(ENV_NOTE);
      expect(JSON.parse(readFileSync(join(home, "runtime.json"), "utf8")).runtimeUpdates).toEqual({
        level: "off",
      });
    } finally {
      await daemon.stop();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// The supervisor owns these synthetic keys inside the child. No secret is passed through argv or the environment.
const supervised = `
  import { randomUUID } from "node:crypto";
  import { protectedSignerSlots } from "${new URL("./device-key-store.ts", import.meta.url).href}";
  import { registerPairingAuthority } from "${new URL("./pair.ts", import.meta.url).href}";
  let state=null;
  const keys=new Map();
  const context={manager:"none",account:"fixture",uid:1234,clientId:"ocw-runtime",reference:randomUUID()};
  const provider={
    ...protectedSignerSlots((_scope,id)=>({save:async key=>{keys.set(id,key)},load:async()=>keys.get(id)})),
    attest:async()=>({manager:"none",account:"fixture",uid:1234,kind:"restricted-signer",isolation:"restricted-helper"}),
    authorize:(_scope,id)=>keys.has(id),
    read:async()=>state,
    replace:async(_scope,revision,next)=>{if((state?.revision??null)!==revision)return false;state=next;return true}
  };
  registerPairingAuthority(async({origin})=>({context:{...context,origin},provider}));
  await import("${new URL("./cli.ts", import.meta.url).href}");
`;
function supervisedArgs(args: string[]) {
  return ["--import", "tsx", "--input-type=module", "-e", supervised, "ocw-runtime", ...args];
}
function supervisedCli(home: string, args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      supervisedArgs(args),
      { env: { HOME: home, OCW_HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 20000 },
      (err, stdout, stderr) => resolve({ code: err ? 1 : 0, stdout, stderr }),
    );
  });
}

const STUB_DEVICE_CODE = randomBytes(32).toString("base64url");
const STUB_TOKEN = "dt_STUB_secret_device_token_0123456789";
const STUB_LEGACY_TOKEN = `ocwd_${"S".repeat(43)}`;
const STUB_WEB = "https://web.example";
const STUB_DEVICE_ID = "3f0c1a8e-6c55-4b8e-9d0e-0d3c6d8b9a11";
const STUB_ORGANIZATION_ID = "7b3e2c51-41f4-4a3e-a5d8-9c1b2e4f6a70";

interface PairingStub {
  url: string;
  requests: Array<{ path: string; name?: string }>;
  close: () => Promise<void>;
}

/** A fixture owner approves only after the first pending response. Keep proof material out of diagnostics. */
async function pairingStub(intent: "new" | "upgrade" = "new"): Promise<PairingStub> {
  const requests: PairingStub["requests"] = [];
  let polls = 0;
  const answer = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const approvalId = randomUUID(),
    challengeId = randomUUID();
  const bootstrap = `ocwb_${randomBytes(32).toString("base64url")}`;
  let fingerprint = "",
    publicKey = "";
  let challenge: DeviceEnrollmentChallenge | undefined;
  let bound: { ownerUserId: string } | undefined;
  let exchange: DeviceExchangeChallenge | undefined;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const path = req.url ?? "";
      const typed = path === "/api/v1/devices/enroll";
      // ADR-0078 transition mode: a runtime without a protected signer speaks v0.6.8's JSON pairing.
      const legacyJson =
        !typed &&
        req.method === "POST" &&
        req.headers["content-type"] === "application/json" &&
        raw.startsWith("{");
      if (legacyJson && path === "/api/v1/devices/pairings") {
        const body = JSON.parse(raw);
        requests.push({ path, name: body.name });
        return answer(res, 200, {
          deviceCode: STUB_DEVICE_CODE,
          userCode: "ABCD-EFGH",
          verificationUri: `${STUB_WEB}/settings/devices`,
          verificationUriComplete: `${STUB_WEB}/settings/devices?pair=ABCD-EFGH`,
          expiresIn: 600,
          interval: 1,
        });
      }
      if (legacyJson && path === "/api/v1/devices/pairings/token") {
        requests.push({ path });
        if (JSON.parse(raw).deviceCode !== STUB_DEVICE_CODE)
          return answer(res, 400, { error: { code: "expired_token" } });
        if (polls++ === 0) return answer(res, 400, { error: { code: "authorization_pending" } });
        return answer(res, 200, {
          deviceId: STUB_DEVICE_ID,
          organizationId: STUB_ORGANIZATION_ID,
          deviceToken: STUB_LEGACY_TOKEN,
          name: "rack-1",
          webUrl: STUB_WEB,
          organizationName: "Acme",
          ownerName: "Ada",
        });
      }
      const form = new URLSearchParams(typed ? JSON.parse(raw) : raw);
      requests.push({ path, name: form.get("name") ?? undefined });
      if (req.method === "GET" && path === "/health") return answer(res, 200, { status: "ok" });
      if (req.method === "GET" && path === "/api/v1/runtime/version") return answer(res, 404, {});
      if (req.method !== "POST") return answer(res, 405, {});
      // ADR-0110: a key bound through this stub is verified by the same signed exchange the daemon uses.
      if (bound && !req.headers.authorization && path === "/api/v1/devices/challenge") {
        const body = JSON.parse(raw);
        if (body.deviceId !== STUB_DEVICE_ID || body.fingerprint !== fingerprint) return answer(res, 401, {});
        exchange = DeviceExchangeChallenge.parse({
          ...bound,
          version: 1,
          algorithm: "Ed25519",
          purpose: "exchange",
          audience: "ocw-device",
          clientId: "ocw-runtime",
          origin: url,
          fingerprint,
          deviceId: STUB_DEVICE_ID,
          organizationId: STUB_ORGANIZATION_ID,
          generation: 1,
          challengeId: randomUUID(),
          nonce: randomBytes(32).toString("base64url"),
          expiresAt: Date.now() + 60_000,
        });
        return answer(res, 200, exchange);
      }
      if (bound && exchange && !req.headers.authorization && path === "/api/v1/devices/token") {
        const body = JSON.parse(raw);
        const proven =
          body.challengeId === exchange.challengeId &&
          body.publicKey === publicKey &&
          verify(
            null,
            deviceProofBytes(exchange),
            createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: publicKey } }),
            Buffer.from(body.proof?.signature ?? "", "base64url"),
          );
        exchange = undefined;
        if (!proven) return answer(res, 401, {});
        const iat = Math.floor(Date.now() / 1000);
        const segment = (input: unknown) => Buffer.from(JSON.stringify(input)).toString("base64url");
        const claims = {
          sub: STUB_DEVICE_ID,
          org: STUB_ORGANIZATION_ID,
          iat,
          exp: iat + 600,
          aud: DEVICE_TOKEN_AUDIENCE,
          typ: "device",
          iss: url,
          keyId: fingerprint,
          generation: 1,
        };
        const token = `${segment({ alg: "EdDSA" })}.${segment(claims)}.${randomBytes(64).toString("base64url")}`;
        return answer(res, 200, { token, expiresAt: new Date((iat + 600) * 1000).toISOString() });
      }
      if (path === "/api/v1/devices/token")
        return req.headers.authorization === `Bearer ${STUB_TOKEN}`
          ? answer(res, 200, { token: "eyJ.stub.jwt", expiresIn: 900 })
          : answer(res, 401, { error: { code: "unauthorized", message: "unknown device" } });
      if (path === "/api/v1/devices/pairings" || typed) {
        const key = form.get("public_key");
        if (
          !key ||
          (typed
            ? form.get("code") !== "ZYXW-1234" || req.headers["content-type"] !== "application/json"
            : form.has("code")) ||
          form.get("client_id") !== "ocw-runtime" ||
          form.get("intent") !== intent ||
          (intent === "upgrade" && form.get("device_id") !== STUB_DEVICE_ID)
        )
          return answer(res, 400, { error: "invalid_request" });
        publicKey = key;
        fingerprint = createHash("sha256").update(Buffer.from(key, "base64url")).digest("hex");
        return answer(res, 200, {
          device_code: STUB_DEVICE_CODE,
          user_code: "ABCD-EFGH",
          verification_uri: `${STUB_WEB}/settings/devices?add=server`,
          verification_uri_complete: `${STUB_WEB}/settings/devices?pair=ABCD-EFGH`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (path === "/api/v1/devices/pairings/token") {
        if (form.get("device_code") !== STUB_DEVICE_CODE) return answer(res, 400, { error: "expired_token" });
        if (polls++ === 0) return answer(res, 400, { error: "authorization_pending" });
        challenge = DeviceEnrollmentChallenge.parse({
          version: 1,
          algorithm: "Ed25519",
          purpose: intent,
          generation: 1,
          audience: "ocw-device",
          clientId: "ocw-runtime",
          origin: url,
          fingerprint,
          challengeId,
          approvalId,
          ...(intent === "new" ? { enrollmentId: approvalId } : { deviceId: STUB_DEVICE_ID }),
          ownerUserId: randomUUID(),
          organizationId: STUB_ORGANIZATION_ID,
          nonce: randomBytes(32).toString("base64url"),
          expiresAt: Date.now() + 60000,
        });
        return answer(res, 200, {
          access_token: bootstrap,
          token_type: "Bearer",
          expires_in: 60,
          device_id: STUB_DEVICE_ID,
          challenge,
        });
      }
      if (
        path === "/api/v1/devices/pairings/complete" &&
        req.headers.authorization === `Bearer ${bootstrap}` &&
        challenge &&
        JSON.parse(raw).challengeId === challenge.challengeId &&
        verify(
          null,
          deviceProofBytes(challenge),
          createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: publicKey } }),
          Buffer.from(JSON.parse(raw).proof?.signature ?? "", "base64url"),
        )
      ) {
        bound = { ownerUserId: challenge.ownerUserId };
        return answer(res, 200, {
          deviceId: STUB_DEVICE_ID,
          organizationId: STUB_ORGANIZATION_ID,
          generation: 1,
          recoveryId: approvalId,
        });
      }
      return answer(res, 404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return { url, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe("ocw-runtime enroll (07.12-03, D-03)", () => {
  const stubs: PairingStub[] = [];
  afterEach(async () => {
    for (const s of stubs.splice(0)) await s.close();
  });
  async function setup(): Promise<{ home: string; stub: PairingStub }> {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(home);
    const stub = await pairingStub();
    stubs.push(stub);
    return { home, stub };
  }

  it("refuses mixed key rotation intents and a missing protected identity before any request", async () => {
    const { home, stub } = await setup();
    for (const extra of [["--upgrade"], ["--replace-lost-key"], ["--code", "ZYXW-1234"]]) {
      const result = await cliAsync(home, ["enroll", "--server", stub.url, "--rotate-key", ...extra]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("usage: ocw-runtime enroll");
    }
    const missing = await cliAsync(home, ["enroll", "--server", stub.url, "--rotate-key"]);
    expect(missing.code).not.toBe(0);
    expect(stub.requests.length).toBe(0);
  }, 30000);

  it.each(["managed", "external"] as const)(
    "explicitly upgrades the saved device through the supervisor, retiring %s authority only after reconnect",
    async (kind) => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
      dirs.push(home);
      const stub = await pairingStub("upgrade");
      stubs.push(stub);
      const old = join(home, kind === "managed" ? "device-token" : "separate-managed-file");
      writeFileSync(old, STUB_TOKEN, { mode: 0o600 });
      writeFileSync(
        join(home, "runtime.json"),
        JSON.stringify({
          deviceName: "Fixture",
          deviceId: STUB_DEVICE_ID,
          serverUrl: stub.url,
          ...(kind === "external" ? { deviceTokenPath: old } : {}),
        }),
        { mode: 0o600 },
      );
      const authority = fixtureAuthority(stub.url);
      const proc = spawnFixtureRuntime(authority, {
        home,
        env: { HOME: home, OCW_HOME: home, PATH: "/usr/bin:/bin", VITEST: "true" },
        args: ["enroll", "--upgrade"],
      });
      let output = "";
      proc.stdout?.on("data", (b) => {
        output += b.toString();
      });
      proc.stderr?.on("data", (b) => {
        output += b.toString();
      });
      const code = await new Promise((resolve) => proc.once("close", resolve));
      expect(code).toBe(0);
      expect(
        output.includes(kind === "external" ? "at its source" : "after a successful signed reconnect"),
      ).toBe(true);
      expect([STUB_TOKEN, STUB_DEVICE_CODE, home, "ocwb_"].some((value) => output.includes(value))).toBe(
        false,
      );
      expect(readFileSync(old, "utf8") === STUB_TOKEN).toBe(true);
      expect(stub.requests.some((r) => r.path === "/api/v1/devices/token")).toBe(false);
      const { config } = await savedDeviceReference(home);
      expect(config.deviceId === STUB_DEVICE_ID && config.deviceKeyRef === authority.context.reference).toBe(
        true,
      );
      await retireLegacyToken(home, config, () => false);
      expect(existsSync(old)).toBe(true);
      await retireLegacyToken(home, config, () => true);
      expect(existsSync(old)).toBe(kind === "external");
    },
    30_000,
  );

  it.each([true, false])(
    "uses protected authorization for both CLI entry points, typed=%s",
    async (typed) => {
      const { home, stub } = await setup();
      const args = [
        "enroll",
        "--server",
        stub.url,
        "--name",
        "rack-1",
        ...(typed ? ["--code", "ZYXW-1234"] : []),
      ];
      const r = await supervisedCli(home, args);
      expect(r.code).toBe(0);
      expect(r.stdout.includes(`${STUB_WEB}/settings/devices?pair=ABCD-EFGH`)).toBe(true);
      expect(r.stdout.includes("Key checksum")).toBe(true);
      expect(r.stdout.includes('Paired "rack-1"')).toBe(true);
      for (const secret of [STUB_DEVICE_CODE, STUB_TOKEN, "ocwb_", "ZYXW-1234"])
        expect((r.stdout + r.stderr).includes(secret)).toBe(false);
      expect(stub.requests[0]).toMatchObject({
        path: typed ? "/api/v1/devices/enroll" : "/api/v1/devices/pairings",
        name: "rack-1",
      });
      expect(stub.requests.filter((q) => q.path.endsWith("/token"))).toHaveLength(2);
      expect(stub.requests.at(-1)?.path).toBe("/api/v1/devices/pairings/complete");
      expect(existsSync(join(home, "device-token"))).toBe(false);
      const saved = JSON.parse(readFileSync(join(home, "runtime.json"), "utf8"));
      expect(
        saved.deviceId === STUB_DEVICE_ID &&
          saved.organizationId === STUB_ORGANIZATION_ID &&
          !!saved.deviceKeyRef,
      ).toBe(true);
      expect(saved.webUrl).toBe(STUB_WEB);
    },
    30000,
  );

  // ADR-0110: without a supervisor the service account keeps the key itself, so a plain pairing ends bound, never
  // in legacy transition mode, and the checksum is only an optional extra check.
  it("pairs without a supervisor with an account-file key and ends bound (ADR-0110)", async () => {
    const { home, stub } = await setup();
    const result = await cliAsync(home, ["enroll", "--server", stub.url]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ABCD-EFGH");
    expect(result.stdout).toContain("Protected device key confirmed");
    expect(result.stdout).toContain("(optional extra check)");
    expect(result.stdout).not.toContain("legacy transition mode");
    for (const secret of [STUB_LEGACY_TOKEN, STUB_DEVICE_CODE, STUB_TOKEN, "ocwb_", home])
      expect((result.stdout + result.stderr).includes(secret)).toBe(false);
    expect(stub.requests[0]?.path).toBe("/api/v1/devices/pairings");
    expect(stub.requests.at(-1)?.path).toBe("/api/v1/devices/pairings/complete");
    expect(existsSync(join(home, "device-token"))).toBe(false);
    const saved = JSON.parse(readFileSync(join(home, "runtime.json"), "utf8"));
    expect(saved).toMatchObject({ deviceId: STUB_DEVICE_ID, organizationId: STUB_ORGANIZATION_ID });
    expect(typeof saved.deviceKeyRef).toBe("string");
    const custody = join(home, "device-key");
    expect(statSync(custody).mode & 0o777).toBe(0o700);
    const keys = readdirSync(custody).filter((name) => name.startsWith("key-"));
    expect(keys).toHaveLength(1);
    for (const name of readdirSync(custody).filter(
      (entry) => entry.endsWith(".json") || entry.startsWith("key-"),
    ))
      expect(statSync(join(custody, name)).mode & 0o777).toBe(0o600);
  }, 30_000);
  it("pairs a typed code without a supervisor with an account-file key (ADR-0110)", async () => {
    const { home, stub } = await setup();
    const result = await cliAsync(home, ["enroll", "--server", stub.url, "--code", "ZYXW-1234"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Protected device key confirmed");
    expect(stub.requests[0]?.path).toBe("/api/v1/devices/enroll");
    expect(existsSync(join(home, "device-token"))).toBe(false);
    expect(typeof JSON.parse(readFileSync(join(home, "runtime.json"), "utf8")).deviceKeyRef).toBe("string");
  }, 30_000);
  it("never upgrades a device that was never paired", async () => {
    const { home, stub } = await setup();
    const result = await cliAsync(home, ["enroll", "--server", stub.url, "--upgrade"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/refused|protected|device/i);
    expect(stub.requests).toHaveLength(0);
    expect(existsSync(join(home, "device-token"))).toBe(false);
    const custody = join(home, "device-key");
    expect(existsSync(custody) && readdirSync(custody).some((name) => name.startsWith("key-"))).toBe(false);
  });
  it("without --server: uses the server recorded by install.sh", async () => {
    const { home, stub } = await setup();
    mkdirSync(join(home, "runtime"), { recursive: true });
    writeFileSync(
      join(home, "runtime", "install.json"),
      JSON.stringify({
        serverUrl: stub.url,
        version: "0.1.0",
        sha256: "a".repeat(64),
        installedAt: new Date().toISOString(),
        nodePath: process.execPath,
      }),
    );
    const r = await supervisedCli(home, ["enroll", "--name", "rack-2"]);
    expect(r.code).toBe(0);
    expect(r.stdout.includes('Paired "rack-2"')).toBe(true);
    expect(stub.requests[0]?.path).toBe("/api/v1/devices/pairings");
  }, 30_000);

  it("with no server anywhere: a usage error", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(home);
    const r = await cliAsync(home, ["enroll"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("usage: ocw-runtime enroll");
  });

  it("Ctrl-C while waiting: 'Pairing cancelled.', exit 130, nothing written", async () => {
    const { home, stub } = await setup();
    const child = spawn(process.execPath, supervisedArgs(["enroll", "--server", stub.url]), {
      env: { HOME: home, OCW_HOME: home, PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    const deadline = Date.now() + 20_000;
    while (!stdout.includes("Waiting for approval")) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error("Missing approval prompt");
      await new Promise((r) => setTimeout(r, 50));
    }
    child.kill("SIGINT");
    expect(await exited).toBe(130);
    expect(stderr).toContain("Pairing cancelled.");
    expect(existsSync(join(home, "device-token"))).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// 07.12-03 `ocw-runtime remove-project <dir|name|id>` (D-07) with the daemon up or down, and the headless "not paired"
// line of an unpaired daemon.

describe("ocw-runtime remove-project (07.12-03, D-07)", () => {
  /** An OCW home plus three project directories; `api` exists twice. */
  function projectsHome(): { home: string; root: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(root);
    const home = join(root, "ocw");
    for (const d of ["one/api", "two/api", "web", "docs"]) mkdirSync(join(root, d), { recursive: true });
    return { home, root };
  }
  const env = { OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9" };
  async function add(home: string, dir: string): Promise<{ localId: string; name: string }> {
    const r = await cliAsync(home, ["add-project", dir], env);
    expect(r.code, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as { localId: string; name: string };
  }
  const registered = (home: string) =>
    (
      JSON.parse(readFileSync(join(home, "projects.json"), "utf8")) as {
        projects: Array<{ localId: string }>;
      }
    ).projects;

  it("daemon down: removes by directory, by name and by id straight from projects.json (0600 kept)", async () => {
    const { home, root } = projectsHome();
    const api1 = await add(home, join(root, "one", "api"));
    const api2 = await add(home, join(root, "two", "api"));
    const web = await add(home, join(root, "web"));
    const docs = await add(home, join(root, "docs"));

    const byDir = await cliAsync(home, ["remove-project", join(root, "one", "api")], env);
    expect(byDir.code, byDir.stderr).toBe(0);
    expect(byDir.stdout).toContain(`Removed "api" (${api1.localId})`);
    const byName = await cliAsync(home, ["remove-project", "web"], env);
    expect(byName.code, byName.stderr).toBe(0);
    expect(byName.stdout).toContain(`Removed "web" (${web.localId})`);
    const byId = await cliAsync(home, ["remove-project", docs.localId], env);
    expect(byId.code, byId.stderr).toBe(0);
    expect(byId.stdout).toContain(`Removed "docs" (${docs.localId})`);

    expect(registered(home).map((p) => p.localId)).toEqual([api2.localId]);
    expect(statSync(join(home, "projects.json")).mode & 0o777).toBe(0o600);

    const unknown = await cliAsync(home, ["remove-project", "nope"], env);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('no registered project matches "nope"');
    expect(unknown.stderr).toContain(`api (${api2.localId})`);
    const usage = await cliAsync(home, ["remove-project"], env);
    expect(usage.code).toBe(1);
    expect(usage.stderr).toContain("usage: ocw-runtime remove-project <dir|name|id>");
  }, 60_000);

  it("an ambiguous name fails listing the candidates and removes nothing", async () => {
    const { home, root } = projectsHome();
    const api1 = await add(home, join(root, "one", "api"));
    const api2 = await add(home, join(root, "two", "api"));
    const r = await cliAsync(home, ["remove-project", "api"], env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      `ambiguous: api (${api1.localId}), api (${api2.localId}); use the id or the directory`,
    );
    expect(registered(home)).toHaveLength(2);
  }, 30_000);

  it("daemon up: the removal goes through the daemon, whose registry no longer lists it", async () => {
    const { home, root } = projectsHome();
    const userHome = join(root, "user");
    mkdirSync(userHome);
    const daemon = await Daemon.create({
      home,
      env: { HOME: userHome, PATH: "/usr/bin:/bin", ...env },
      runtimes: [stubRuntime("claude-code")],
      logger: silentLogger,
      maintenance: { userHome, which: () => null },
    });
    try {
      await daemon.start();
      const web = await add(home, join(root, "web"));
      const docs = await add(home, join(root, "docs"));
      const r = await cliAsync(home, ["remove-project", "web"], env);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain(`Removed "web" (${web.localId})`);
      const listed = await cliAsync(home, ["projects"], env);
      expect((JSON.parse(listed.stdout) as Array<{ localId: string }>).map((p) => p.localId)).toEqual([
        docs.localId,
      ]);
    } finally {
      await daemon.stop();
    }
  }, 60_000);
});

describe("ocw-runtime add-project: projects without git", () => {
  /** An OCW home and a scratch user home (HOME) inside one temp root. */
  function scratch(): { home: string; userHome: string; env: Record<string, string> } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(root);
    const userHome = join(root, "user");
    mkdirSync(userHome);
    return {
      home: join(root, "ocw"),
      userHome,
      env: { HOME: userHome, OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9" },
    };
  }
  const registered = (home: string): unknown[] =>
    existsSync(join(home, "projects.json"))
      ? (JSON.parse(readFileSync(join(home, "projects.json"), "utf8")) as { projects: unknown[] }).projects
      : [];

  it("a folder without git is registered as it is, nothing created in it, with one line saying so", async () => {
    const { home, userHome, env } = scratch();
    const dir = join(userHome, "notes");
    mkdirSync(dir);
    writeFileSync(join(dir, "todo.md"), "- one\n");
    const r = await cliAsync(home, ["add-project", dir], env);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      name: "notes",
      path: dir,
      gitRemote: null,
      defaultBranch: null,
      git: false,
    });
    expect(r.stderr.trim()).toBe(
      "notes has no git repository: sessions work; changes and worktrees are off.",
    );
    expect(readdirSync(dir)).toEqual(["todo.md"]);
  }, 30_000);

  it("the home folder and the Tandem home are refused, with or without git, and nothing is registered", async () => {
    const { home, userHome, env } = scratch();
    const atHome = await cliAsync(home, ["add-project", userHome], env);
    expect(atHome.code).toBe(1);
    expect(atHome.stderr).toContain("home folder");
    mkdirSync(home, { recursive: true });
    const atState = await cliAsync(home, ["add-project", home], env);
    expect(atState.code).toBe(1);
    expect(atState.stderr).toContain("Tandem");
    expect(registered(home)).toEqual([]);
    expect(existsSync(join(userHome, ".git"))).toBe(false);
  }, 30_000);

  it("a repository is registered as before, with no line on stderr", async () => {
    const { home, userHome, env } = scratch();
    const repo = join(userHome, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const r = await cliAsync(home, ["add-project", repo], env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toMatchObject({ name: "repo", defaultBranch: "main", git: true });
  }, 30_000);
});

describe("an unpaired daemon (07.12-03)", () => {
  it("tells a headless owner to pair with ocw-runtime setup (or the desktop app)", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(home);
    const warnings: string[] = [];
    const daemon = await Daemon.create({
      home,
      env: { HOME: home, PATH: "/usr/bin:/bin", OCW_RUNTIME_UPDATES: "off" },
      runtimes: [stubRuntime("claude-code")],
      logger: { ...silentLogger, warn: (msg) => warnings.push(msg) },
      controlSocket: false,
      maintenance: { userHome: home, which: () => null },
    });
    try {
      await daemon.start();
      expect(warnings).toContain(
        "Pair this device with `ocw-runtime setup` or the desktop app, then restart the runtime.",
      );
    } finally {
      await daemon.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// 07.12-03 `~/.ocw/service.env` (D-12, PD-10): `ocw-runtime run` reads it before the daemon is created. PD-19: a scratch
// HOME and PATH, updates off and a dead registry, so nothing real is ever run or updated.

describe("ocw-runtime run reads ~/.ocw/service.env (07.12-03, D-12)", () => {
  /** Starts `run`, waits for the control socket, stops it with SIGTERM and returns its stderr. */
  async function runDaemon(env: Record<string, string>, socket: string): Promise<string> {
    const base = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("OCW_")),
    ) as Record<string, string>;
    const child = spawnFixtureRuntime(host, {
      home: env.OCW_HOME!,
      args: ["run"],
      controlProvider: fixtureStore.provider,
      env: { ...base, ...env },
    });
    let logs = "";
    child.stdout?.on("data", (d: Buffer) => {
      logs += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      logs += d.toString();
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      const deadline = Date.now() + 20_000;
      while (!existsSync(socket)) {
        if (child.exitCode !== null) throw new Error(`daemon exited early: ${logs}`);
        if (Date.now() > deadline) throw new Error(`no control socket after 20 s: ${logs}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      child.kill("SIGTERM");
    }
    expect(await exited).toBe(0);
    return logs;
  }

  function scratch(): { userHome: string; home: string; env: Record<string, string> } {
    const userHome = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(userHome);
    const home = join(userHome, ".ocw");
    mkdirSync(home, { mode: 0o700 });
    return {
      userHome,
      home,
      env: {
        HOME: userHome,
        OCW_HOME: home,
        PATH: "/usr/bin:/bin",
        OCW_RUNTIME_UPDATES: "off",
        OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9",
      },
    };
  }

  it("a 0600 file is applied before the daemon is created (it switches the fake runtime on)", async () => {
    const { home, env } = scratch();
    const file = join(home, "service.env");
    writeFileSync(file, "# service secrets\nOCW_RUNTIME_FAKE=1\nSECRET_PROBE=probe-value-71\n", {
      mode: 0o600,
    });
    const logs = await runDaemon(env, join(home, "runtime.sock"));
    expect(logs).toContain("OCW_RUNTIME_FAKE=1: using the fake runtime");
    expect(logs).toContain("SECRET_PROBE");
    expect(logs).not.toContain("probe-value-71");
  }, 60_000);

  it("a group- or world-readable file is refused with the chmod line and no value", async () => {
    const { home, env } = scratch();
    const file = join(home, "service.env");
    writeFileSync(file, "SECRET_PROBE=probe-value-72\n", { mode: 0o644 });
    chmodSync(file, 0o644);
    const logs = await runDaemon({ ...env, OCW_RUNTIME_FAKE: "1" }, join(home, "runtime.sock"));
    expect(logs).toContain("chmod 600 ~/.ocw/service.env");
    expect(logs).not.toContain("probe-value-72");
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// 07.12-08 `ocw-runtime setup` (D-02, D-06, PD-13) against the pairing stub. PD-19: a scratch HOME, OCW_HOME and PATH,
// runtime.json pointing Claude Code and Codex at missing files (the doctor never runs the real CLIs), the fake runtime,
// updates off, a dead registry and `--service none` (no service manager is touched).

describe("ocw-runtime setup (07.12-08, D-02)", () => {
  const stubs: PairingStub[] = [];
  afterEach(async () => {
    for (const s of stubs.splice(0)) await s.close();
  });

  async function scratch(paired = false): Promise<{
    userHome: string;
    home: string;
    repo: string;
    env: Record<string, string>;
    stub: PairingStub;
  }> {
    const userHome = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(userHome);
    const home = join(userHome, ".ocw");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(
      join(home, "runtime.json"),
      JSON.stringify({
        claude: { path: join(userHome, "no-claude") },
        codex: { path: join(userHome, "no-codex") },
      }),
      { mode: 0o600 },
    );
    const repo = join(userHome, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    const stub = await pairingStub();
    stubs.push(stub);
    if (paired) {
      writeFileSync(join(home, "device-token"), STUB_TOKEN, { mode: 0o600 });
      const path = join(home, "runtime.json");
      writeFileSync(
        path,
        JSON.stringify({
          ...JSON.parse(readFileSync(path, "utf8")),
          serverUrl: stub.url,
          webUrl: STUB_WEB,
          deviceName: "rack-1",
          deviceId: STUB_DEVICE_ID,
          pairedWith: { organization: "Acme", owner: "Ada", at: new Date().toISOString() },
        }),
      );
    }
    return {
      userHome,
      home,
      repo,
      stub,
      env: {
        HOME: userHome,
        OCW_HOME: home,
        PATH: "/usr/bin:/bin",
        OCW_RUNTIME_FAKE: "1",
        OCW_RUNTIME_UPDATES: "off",
        OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9",
      },
    };
  }

  it("keeps the managed file until a signed welcome and negotiated resume have both succeeded", async () => {
    const { home } = await scratch();
    const token = join(home, "device-token");
    writeFileSync(token, STUB_TOKEN, { mode: 0o600 });
    const file = join(home, "runtime.json");
    const service = createServer((req, res) => void identity.exchange(req, res, req.url ?? ""));
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
    const identity = await signedDeviceFixture(origin);
    const profile = { ...identity.config, organizationId: identity.binding.organizationId };
    writeFileSync(file, JSON.stringify({ deviceId: profile.deviceId, serverUrl: origin }));
    const old = await captureLegacyToken(home, await savedDeviceReference(home), {});
    writeFileSync(file, JSON.stringify(profile));
    expect(await old(profile)).toBe("pending");
    const sockets = new WebSocketServer({ server: service });
    let acknowledge: (() => void) | undefined;
    sockets.on("connection", (socket, req) => {
      const proved = identity.prove(socket, req);
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString());
        if (!proved(frame)) return;
        if (frame.type === "hello")
          socket.send(
            JSON.stringify({
              type: "welcome",
              deviceId: profile.deviceId,
              organizationId: profile.organizationId,
              resume: 1,
              eventReceipts: 1,
            }),
          );
        if (frame.type === "resume")
          acknowledge = () => socket.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
      });
    });
    const serviceDaemon = await Daemon.create({
      home,
      env: { HOME: home, OCW_RUNTIME_FAKE: "1", OCW_RUNTIME_UPDATES: "off" },
      controlSocket: false,
      runtimes: [],
      logger: silentLogger,
      authority: identity.authority,
    });
    try {
      await serviceDaemon.start();
      await vi.waitFor(() => expect(acknowledge !== undefined).toBe(true), { timeout: 7000 });
      expect(identity.counts.proofs).toBe(1);
      expect(readFileSync(token, "utf8") === STUB_TOKEN).toBe(true);
      acknowledge?.();
      await vi.waitFor(() => expect(serviceDaemon.isConnected && !existsSync(token)).toBe(true), {
        timeout: 5000,
      });
    } finally {
      await serviceDaemon.stop();
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      await new Promise<void>((resolve) => service.close(() => resolve()));
    }
  }, 20000);

  it.each(["external", "environment", "symlink", "changed", "hardlink", "device", "origin", "key"] as const)(
    "keeps a legacy file when retirement cannot prove ownership (%s)",
    async (kind) => {
      const { home, stub } = await scratch(true);
      const token = join(home, "device-token");
      const config = join(home, "runtime.json");
      const external = join(home, "owner-file");
      const initial = { deviceId: STUB_DEVICE_ID, serverUrl: stub.url };
      writeFileSync(
        config,
        JSON.stringify({ ...initial, ...(kind === "external" ? { deviceTokenPath: external } : {}) }),
      );
      writeFileSync(external, "external", { mode: 0o600 });
      if (kind === "symlink") {
        rmSync(token);
        symlinkSync(external, token);
      }
      const stage = await captureLegacyToken(
        home,
        await savedDeviceReference(home),
        kind === "environment" ? { OCW_DEVICE_TOKEN_FILE: external } : {},
      );
      const next = { ...initial, deviceKeyRef: randomUUID(), organizationId: STUB_ORGANIZATION_ID };
      writeFileSync(config, JSON.stringify(next));
      expect(await stage(next)).toBe(
        ["environment", "external", "symlink"].includes(kind) ? "external" : "pending",
      );
      if (kind === "changed") {
        rmSync(token);
        writeFileSync(token, "new", { mode: 0o600 });
      }
      if (kind === "hardlink") linkSync(token, join(home, "shared"));
      if (kind === "key") writeFileSync(config, JSON.stringify({ ...next, deviceKeyRef: randomUUID() }));
      if (kind === "device") writeFileSync(config, JSON.stringify({ ...next, deviceId: randomUUID() }));
      if (kind === "origin")
        writeFileSync(config, JSON.stringify({ ...next, serverUrl: `${stub.url}/other` }));
      await retireLegacyToken(home, next, () => true);
      expect(existsSync(token) && readFileSync(external, "utf8") === "external").toBe(true);
    },
  );

  // ADR-0110: setup leaves a v0.6.8 registration to the runtime, which binds its own key on its next start.
  it("keeps a legacy registration for the runtime to upgrade on start, without a supervisor", async () => {
    const { home, env, stub } = await scratch(true);
    const config = join(home, "runtime.json");
    const token = join(home, "device-token");
    const before = readFileSync(config, "utf8");
    const setup = await cliAsync(home, ["setup", "--yes", "--server", stub.url, "--service", "none"], env);
    expect(setup.stdout).toContain("legacy transition mode");
    expect(setup.stdout).toContain("binds its own signed key on its next start");
    expect([STUB_TOKEN, stub.url, home].some((value) => (setup.stdout + setup.stderr).includes(value))).toBe(
      false,
    );
    expect(stub.requests.some((r) => r.path.includes("pairings") || r.path.includes("token"))).toBe(false);
    expect(readFileSync(config, "utf8") === before).toBe(true);
    expect(readFileSync(token, "utf8") === STUB_TOKEN).toBe(true);
    expect(existsSync(join(home, "device-key"))).toBe(false);
  }, 30_000);

  it("pairs a setup without a supervisor with an account-file key and ends bound (ADR-0110)", async () => {
    const { home, env, stub } = await scratch();
    const result = await cliAsync(home, ["setup", "--yes", "--server", stub.url, "--service", "none"], env);
    expect(result.stdout).toContain("ABCD-EFGH");
    expect(result.stdout).toContain("Paired with a protected device key.");
    expect(result.stdout).not.toContain("legacy transition mode");
    expect(result.stdout + result.stderr).not.toContain(STUB_LEGACY_TOKEN);
    expect(stub.requests.some((r) => r.path === "/api/v1/devices/pairings")).toBe(true);
    expect(existsSync(join(home, "device-token"))).toBe(false);
    expect(typeof JSON.parse(readFileSync(join(home, "runtime.json"), "utf8")).deviceKeyRef).toBe("string");
  }, 30_000);

  async function signedSetup() {
    const { home, repo, userHome, env } = await scratch();
    const service = createServer((req, res) => {
      if (req.url === "/health")
        return res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
      if (req.url === "/api/v1/runtime/version") return res.writeHead(404).end();
      void fixture.exchange(req, res, req.url ?? "");
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
    stubs.push({ url, requests: [], close: () => new Promise((resolve) => service.close(() => resolve())) });
    const fixture = await signedDeviceFixture(url);
    const { provider, context: original } = fixture.authority;
    const context = { ...original, account: userInfo().username, uid: process.getuid?.() ?? -1 };
    const authority = {
      context,
      provider: {
        ...provider,
        async attest() {
          return { ...((await provider.attest()) as object), account: context.account, uid: context.uid };
        },
        async read() {
          return { ...((await provider.read(original)) as object), context };
        },
      },
    };
    const config = join(home, "runtime.json");
    const old = JSON.parse(readFileSync(config, "utf8"));
    writeFileSync(
      config,
      JSON.stringify({
        ...old,
        ...fixture.config,
        organizationId: fixture.binding.organizationId,
        deviceName: "rack-1",
        webUrl: STUB_WEB,
      }),
    );
    const run = (args: string[], host?: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawnFixtureRuntime(authority, {
          home,
          env: { ...env, VITEST: "true", ...(host ? { OCW_RUNTIME_HOST: host } : {}) },
          args,
        });
        let stdout = "",
          stderr = "";
        child.stdout?.on("data", (b: Buffer) => {
          stdout += b.toString();
        });
        child.stderr?.on("data", (b: Buffer) => {
          stderr += b.toString();
        });
        child.on("error", () => reject(new Error("Fixture CLI could not start.")));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
    return { home, repo, userHome, url, run, fixture };
  }

  it("--yes --service none retains an existing identity, registers the repo, skips the service, runs the doctor and prints the link twice", async () => {
    const { home, repo, url, run, fixture } = await signedSetup();
    const args = [
      "setup",
      "--yes",
      "--server",
      url,
      "--name",
      "rack-1",
      "--project",
      repo,
      "--service",
      "none",
    ];
    const first = await run(args);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain("Already paired with a protected device key.");
    expect(fixture.counts.tokens).toBeGreaterThan(0);
    expect(fixture.counts.failures).toBe(0);
    expect(first.stdout).toContain('Registered "repo" (~/repo).');
    expect(first.stdout).toContain("run `ocw-runtime run` under your own supervisor");
    expect(first.stdout).toContain("ocw-runtime doctor · account");
    expect(first.stdout).toContain(`Settings › Devices: ${STUB_WEB}/settings/devices`);
    expect(first.stdout.trimEnd().endsWith("Share it with members and teams there.")).toBe(true);
    for (const secret of [STUB_DEVICE_CODE, STUB_TOKEN]) {
      expect(first.stdout).not.toContain(secret);
      expect(first.stderr).not.toContain(secret);
    }
    const projects = JSON.parse(readFileSync(join(home, "projects.json"), "utf8")) as {
      projects: Array<{ path: string; name: string }>;
    };
    expect(projects.projects).toMatchObject([{ path: repo, name: "repo" }]);

    const firstCount = fixture.counts.tokens;
    const second = await run(args);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toContain("Already paired with a protected device key.");
    expect(second.stdout).toContain("~/repo is already registered");
    expect(fixture.counts.tokens).toBeGreaterThan(firstCount);
    expect(fixture.counts.failures).toBe(0);
    expect((await savedDeviceReference(home)).config.deviceId).toBe(fixture.binding.deviceId);
    expect(existsSync(join(home, "device-token"))).toBe(false);
    expect(second.stdout).not.toContain(STUB_TOKEN);
  }, 60_000);

  it("--yes on a service install stores ~/ocw-projects (created 0700); --projects-root stores the folder given (07.22-05)", async () => {
    const { userHome, home, url, run, fixture } = await signedSetup();
    const args = ["setup", "--yes", "--server", url, "--name", "rack-1", "--service", "none"];
    const first = await run(args, "service");
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain("Project creation is on for this device.");
    expect(first.stdout).toContain("Project creation: set up");
    const root = join(userHome, "ocw-projects");
    expect(statSync(root).mode & 0o777).toBe(0o700);
    const read = () =>
      JSON.parse(readFileSync(join(home, "runtime.json"), "utf8")) as { projects?: { root?: string } };
    expect(read().projects?.root).toBe(root);
    const custom = join(userHome, "team-projects");
    const second = await run([...args, "--projects-root", custom], "service");
    expect(second.code, second.stderr).toBe(0);
    expect(read().projects?.root).toBe(custom);
    expect(fixture.counts.failures).toBe(0);
    expect(second.stdout).not.toContain(custom);
  }, 60_000);

  it("a usage error exits 2 with the usage; without a terminal a missing value names its flag", async () => {
    const { home, env } = await scratch();
    const bad = await cliAsync(home, ["setup", "--frobnicate"], env);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("unknown option --frobnicate");
    expect(bad.stderr).toContain("usage: ocw-runtime setup");
    const noServer = await cliAsync(home, ["setup", "--yes"], env);
    expect(noServer.code).toBe(2);
    expect(noServer.stderr).toContain("pass --server <url>");
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// 07.12-08 `ocw-runtime doctor [--json]` and `ocw-runtime service …` (D-04, D-05, D-12, PD-12, PD-19). Scratch HOME and
// OCW_HOME; the server is a dead loopback port; Claude Code and Codex point at missing files. The spawned CLI inherits
// VITEST, so the PD-19 guard refuses systemctl/launchctl/loginctl/journalctl in the child: fakes of all four sit first on
// PATH and would leave a marker if anything ever ran them.

describe("ocw-runtime doctor and service (07.12-08, D-04, D-05)", () => {
  function scratch(): { userHome: string; home: string; env: Record<string, string> } {
    const userHome = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(userHome);
    const home = join(userHome, ".ocw");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(
      join(home, "runtime.json"),
      JSON.stringify({
        serverUrl: "http://127.0.0.1:9",
        claude: { path: join(userHome, "no-claude") },
        codex: { path: join(userHome, "no-codex") },
      }),
      { mode: 0o600 },
    );
    return {
      userHome,
      home,
      env: {
        HOME: userHome,
        OCW_HOME: home,
        PATH: "/usr/bin:/bin",
        OCW_RUNTIME_UPDATES: "off",
        OCW_RUNTIME_REGISTRY_URL: "http://127.0.0.1:9",
      },
    };
  }

  it("doctor --json (not paired, no daemon): a DoctorReport with pairing fail, exit 1; the text has the header and counts", async () => {
    expect(process.env.VITEST).toBeTruthy(); // reaches the child: the PD-19 guard is active there
    const { home, env } = scratch();
    const json = await cliAsync(home, ["doctor", "--json"], env);
    expect(json.code, json.stderr).toBe(1);
    const report = DoctorReport.parse(JSON.parse(json.stdout));
    expect(report.checks.find((c) => c.id === "pairing")?.status).toBe("fail");
    const text = await cliAsync(home, ["doctor"], env);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("ocw-runtime doctor · account");
    expect(text.stdout).toMatch(/\d+ warnings?, \d+ failures?/);
    const bad = await cliAsync(home, ["doctor", "--yaml"], env);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("usage: ocw-runtime doctor [--json]");
  }, 60_000);

  it("doctor reads service.env as the service would: 0644 is a fail, a 0600 key is named and its value never shown", async () => {
    const { home, env } = scratch();
    const file = join(home, "service.env");
    writeFileSync(file, "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-doctor-secret-value-1234\n", { mode: 0o644 });
    chmodSync(file, 0o644);
    const loose = await cliAsync(home, ["doctor", "--json"], env);
    const looseReport = DoctorReport.parse(JSON.parse(loose.stdout));
    expect(looseReport.checks.find((c) => c.id === "service-env")?.status).toBe("fail");
    expect(loose.stdout).not.toContain("doctor-secret-value");

    chmodSync(file, 0o600);
    const tight = await cliAsync(home, ["doctor", "--json"], env);
    const tightReport = DoctorReport.parse(JSON.parse(tight.stdout));
    const check = tightReport.checks.find((c) => c.id === "service-env");
    expect(check?.status).toBe("ok");
    expect(check?.summary).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(tight.stdout).not.toContain("doctor-secret-value");
    expect(tight.stderr).not.toContain("doctor-secret-value");
  }, 60_000);

  it("service status --json names the manager and no real service manager ever runs (PD-19)", async () => {
    const { userHome, home, env } = scratch();
    const fakes = join(userHome, "fake-bin");
    const markers = join(userHome, "markers");
    mkdirSync(fakes);
    mkdirSync(markers);
    for (const tool of ["systemctl", "launchctl", "loginctl", "journalctl"]) {
      writeFileSync(join(fakes, tool), `#!/bin/sh\necho "$@" > "${markers}/${tool}"\nexit 0\n`, {
        mode: 0o755,
      });
    }
    // An installed unit and LaunchAgent, so status would ask the manager about them.
    const unitDir = join(userHome, ".config", "systemd", "user");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(
      join(unitDir, "ocw-runtime.service"),
      '[Service]\nExecStart="/usr/bin/node" "/x.mjs" run\n',
    );
    const agents = join(userHome, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "org.ocw.runtime.plist"), "<plist><dict></dict></plist>\n");

    const r = await cliAsync(home, ["service", "status", "--json"], {
      ...env,
      PATH: `${fakes}:/usr/bin:/bin`,
    });
    if (process.getuid?.() === 0) {
      // CI containers run as root, where every `service` command stops before touching a manager (HI-01).
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("ocw-runtime does not run as root");
    } else {
      expect([0, 1]).toContain(r.code);
      const status = JSON.parse(r.stdout) as { manager: string; active: boolean | null };
      expect(["systemd-user", "systemd-system", "launchd", "none"]).toContain(status.manager);
      expect(status.active).not.toBe(true);
    }
    expect(readdirSync(markers)).toEqual([]);

    const usage = await cliAsync(home, ["service"], env);
    expect(usage.code).toBe(1);
    expect(usage.stdout).toContain("usage: ocw-runtime service");
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// 07.18-08 `ocw-runtime account add|list|remove` (D-02, PD-11). A fake `codex` (account methods only) configured in
// runtime.json, a scratch CODEX_HOME: no real Codex, no real ChatGPT account, never the real ~/.codex.

const FAKE_CODEX = fileURLToPath(new URL("./accounts/fake-codex/fake-codex-accounts.mjs", import.meta.url));

describe("ocw-runtime account (07.18-08, D-02, PD-11)", () => {
  function accountsHome(): { home: string; env: Record<string, string>; codexHome: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(root);
    const home = join(root, "ocw");
    mkdirSync(home, { mode: 0o700 });
    const codexHome = join(root, "codex-default");
    const codex = join(root, "bin", "codex");
    mkdirSync(join(root, "bin"));
    writeFileSync(codex, readFileSync(FAKE_CODEX));
    chmodSync(codex, 0o755);
    writeFileSync(join(home, "runtime.json"), JSON.stringify({ codex: { path: codex } }), { mode: 0o600 });
    return { home, codexHome, env: { CODEX_HOME: codexHome } };
  }
  const slotsOf = (home: string) =>
    (
      JSON.parse(readFileSync(join(home, "accounts", "codex", "slots.json"), "utf8")) as {
        slots: Array<{ slotId: string; label: string; origin: string; planType: string | null }>;
      }
    ).slots;

  it("add prints the URL and code, waits, signs in and records origin cli; without --label it is numbered", async () => {
    const { home, env, codexHome } = accountsHome();
    const r = await cliAsync(home, ["account", "add", "codex", "--label", "ana@acme"], env);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("https://auth.example.test/codex/device");
    expect(r.stdout).toContain("FAKE-0001");
    expect(r.stdout).toContain(
      "Signed in (plan: plus). The server lists it under Settings › Account pool; an admin turns it on.",
    );
    const [slot] = slotsOf(home);
    expect(slot).toMatchObject({ label: "ana@acme", origin: "cli", planType: "plus" });
    // Codex wrote the slot's auth.json; the slot shares the default Codex home's history.
    const slotDir = join(home, "accounts", "codex", slot?.slotId ?? "");
    expect(existsSync(join(slotDir, "auth.json"))).toBe(true);
    expect(realpathSync(join(slotDir, "sessions"))).toBe(join(codexHome, "sessions"));

    const second = await cliAsync(home, ["account", "add", "codex"], env);
    expect(second.code, second.stderr).toBe(0);
    expect(slotsOf(home).map((s) => s.label)).toEqual(["ana@acme", "Codex account 2"]);
  }, 60_000);

  it("list prints one line per slot; remove signs out and removes by label or id; an unknown slot exits 2", async () => {
    const { home, env, codexHome } = accountsHome();
    expect((await cliAsync(home, ["account", "add", "codex", "--label", "A"], env)).code).toBe(0);
    expect((await cliAsync(home, ["account", "add", "codex", "--label", "B"], env)).code).toBe(0);
    const [a, b] = slotsOf(home);
    const list = await cliAsync(home, ["account", "list"], env);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout.trim().split("\n")).toEqual([
      `${a?.slotId}  A  signed in  plan: plus`,
      `${b?.slotId}  B  signed in  plan: plus`,
    ]);

    const byLabel = await cliAsync(home, ["account", "remove", "codex", "A"], env);
    expect(byLabel.code, byLabel.stderr).toBe(0);
    expect(byLabel.stdout).toContain(`Removed "A" (${a?.slotId}).`);
    const byId = await cliAsync(home, ["account", "remove", "codex", b?.slotId ?? ""], env);
    expect(byId.code, byId.stderr).toBe(0);
    expect(slotsOf(home)).toEqual([]);
    expect(existsSync(join(codexHome, "sessions"))).toBe(true);

    const unknown = await cliAsync(home, ["account", "remove", "codex", "nope"], env);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('no Codex account on this device matches "nope"');
    expect(unknown.stderr).toContain("usage: ocw-runtime account");
    const bad = await cliAsync(home, ["account", "add", "claude"], env);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("usage: ocw-runtime account");
    expect((await cliAsync(home, ["account", "list"], env)).stdout).toContain(
      "No Codex accounts on this device.",
    );
  }, 60_000);

  it("a declined sign-in removes its slot and fails", async () => {
    const { home, env } = accountsHome();
    const r = await cliAsync(home, ["account", "add", "codex", "--label", "A"], {
      ...env,
      FAKE_CODEX_LOGIN: "denied",
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("The sign-in was declined");
    expect(slotsOf(home)).toEqual([]);
  }, 60_000);

  it("a running daemon gets the strict reloadAccounts after add and remove", async () => {
    const { home, env, codexHome } = accountsHome();
    const daemon = await Daemon.create({
      home,
      env: { CODEX_HOME: codexHome },
      runtimes: [stubRuntime("codex")],
      logger: silentLogger,
    });
    const reload = vi.spyOn(daemon, "reloadAccounts");
    try {
      await daemon.start();
      const add = await cliAsync(home, ["account", "add", "codex", "--label", "A"], env);
      expect(add.code, add.stderr).toBe(0);
      expect(reload).toHaveBeenCalledTimes(1);
      const [slot] = slotsOf(home);
      expect((await daemon.codexSlots.list()).map((s) => s.slotId)).toEqual([slot?.slotId]);
      const rm = await cliAsync(home, ["account", "remove", "codex", "A"], env);
      expect(rm.code, rm.stderr).toBe(0);
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      await daemon.stop();
    }
  }, 60_000);

  it("ControlRequestSchema takes reloadAccounts with no value and refuses any extra key", () => {
    expect(ControlRequestSchema.safeParse({ cmd: "reloadAccounts" }).success).toBe(true);
    expect(ControlRequestSchema.safeParse({ id: 1, cmd: "reloadAccounts" }).success).toBe(true);
    expect(ControlRequestSchema.safeParse({ cmd: "reloadAccounts", slotId: "x" }).success).toBe(false);
    expect(ControlRequestSchema.safeParse({ cmd: "reloadAccounts", label: "A" }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// 07.13-06 `ocw-runtime browser on|off|status|install` (D-05, D-10, PD-19, PD-27): the device owner's local opt-in,
// written to runtime.json and announced to a running daemon with the value-less reloadConfig (a fake control socket
// here); `install --from-zip` goes through the real installer, which verifies the pinned sha256 (no network).

describe("ocw-runtime browser (07.13-06, D-10, PD-27)", () => {
  function browserHome(): { home: string; env: Record<string, string>; browsers: string } {
    const userHome = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(userHome);
    const home = join(userHome, ".ocw");
    mkdirSync(home, { mode: 0o700 });
    const browsers = join(userHome, "browsers");
    return { home, browsers, env: { HOME: userHome, OCW_BROWSERS_DIR: browsers } };
  }

  /** A daemon stand-in on the control socket that answers every request with `{}` and records it. */
  async function fakeDaemon(
    home: string,
  ): Promise<{ requests: ControlRequest[]; close: () => Promise<void> }> {
    const requests: ControlRequest[] = [];
    const lease = await reserveInstallation(home);
    try {
      const authority = await provisionServiceControl(lease);
      const server = ControlSocketServer.daemon(
        lease.path,
        authority,
        {
          management: async (req) => {
            requests.push(req);
            return {};
          },
          tools: async () => {
            throw Error("unsupported");
          },
        },
        undefined,
        lease,
      );
      await server.listen();
      return {
        requests,
        close: async () => {
          await server.close();
          await lease.close();
        },
      };
    } catch (error) {
      await lease.close();
      throw error;
    }
  }

  it("daemon stopped: off by default, on and off write runtime.json (other keys kept), OCW_ALLOW_BROWSER wins", async () => {
    const { home, env } = browserHome();
    writeFileSync(join(home, "runtime.json"), JSON.stringify({ fullAccess: { optIn: true } }));
    const status = await cliAsync(home, ["browser", "status"], env);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toBe("Browser: off (default) · not installed\n");

    const on = await cliAsync(home, ["browser", "on"], env);
    expect(on.code, on.stderr).toBe(0);
    expect(on.stdout).toBe("Browser: on (config) · not installed\n");
    const file = join(home, "runtime.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      fullAccess: { optIn: true },
      browser: { optIn: true },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const forced = await cliAsync(home, ["browser", "status"], { ...env, OCW_ALLOW_BROWSER: "0" });
    expect(forced.stdout).toBe("Browser: off (env) · not installed\n");
    const overridden = await cliAsync(home, ["browser", "on"], { ...env, OCW_ALLOW_BROWSER: "0" });
    expect(overridden.stderr).toContain("OCW_ALLOW_BROWSER");

    const off = await cliAsync(home, ["browser", "off"], env);
    expect(off.code).toBe(0);
    expect(off.stdout).toBe("Browser: off (default) · not installed\n");
    expect(JSON.parse(readFileSync(file, "utf8")).browser).toEqual({ optIn: false });
  }, 60_000);

  it("daemon running: on and off send the strict, value-less reloadConfig; status only reads", async () => {
    const { home, env } = browserHome();
    const daemon = await fakeDaemon(home);
    try {
      expect((await cliAsync(home, ["browser", "on"], env)).code).toBe(0);
      expect((await cliAsync(home, ["browser", "off"], env)).code).toBe(0);
      expect((await cliAsync(home, ["browser", "status"], env)).code).toBe(0);
      expect(daemon.requests).toEqual([{ cmd: "reloadConfig" }, { cmd: "reloadConfig" }]);
      expect(ControlRequestSchema.safeParse({ cmd: "reloadConfig", browser: { optIn: true } }).success).toBe(
        false,
      );
    } finally {
      await daemon.close();
    }
  }, 60_000);

  it("status names an installed pinned build; install --from-zip verifies the pin and prints a home-relative path", async () => {
    const { home, env, browsers } = browserHome();
    const platform = cftPlatformOf(process.platform, process.arch);
    if (!platform) return; // no pinned build for this host
    const tampered = join(home, "shell.zip");
    writeFileSync(tampered, "not the pinned archive");
    const refused = await cliAsync(home, ["browser", "install", "--from-zip", tampered], env);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("does not match the pinned Chrome for Testing");
    expect(existsSync(join(browsers, CFT_VERSION))).toBe(false);
    expect(refused.stderr).not.toContain(home);

    // A pre-seeded verified install (what CI's cache holds): the marker of the pinned zip and the executable.
    const dir = join(browsers, CFT_VERSION);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, ".ocw-browser.json"),
      JSON.stringify({ version: CFT_VERSION, platform, zipSha256: CFT_PINS[platform].sha256 }),
    );
    writeFileSync(join(dir, headlessShellRelativePath(platform)), "#!/bin/sh\n", { mode: 0o755 });
    const status = await cliAsync(home, ["browser", "status"], env);
    expect(status.stdout).toBe(`Browser: off (default) · installed ${CFT_VERSION}\n`);
    const again = await cliAsync(home, ["browser", "install", "--from-zip", tampered], env);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toBe(
      `Chrome for Testing ${CFT_VERSION} is installed at ~/browsers/${CFT_VERSION}/${headlessShellRelativePath(platform)}\n`,
    );
  }, 60_000);

  it("an unknown sub-command or a bare --from-zip prints the usage line and exits 2", async () => {
    const { home, env } = browserHome();
    for (const args of [["browser"], ["browser", "maybe"], ["browser", "install", "--from-zip"]]) {
      const res = await cliAsync(home, args, env);
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.stderr).toContain("usage: ocw-runtime browser on|off|status|install [--from-zip <zip>]");
    }
    expect(existsSync(join(home, "runtime.json"))).toBe(false);
  }, 60_000);
});

describe("ocw-runtime browser-agent (07.13-09, D-02)", () => {
  it("is hidden from the usage text and answers framed JSON lines over its pipes, without launching anything", async () => {
    const usage = readFileSync(join(import.meta.dirname, "cli.ts"), "utf8").split("\nimport ")[0] ?? "";
    expect(usage).not.toContain("browser-agent");

    const child = spawn(process.execPath, [BIN, "browser-agent"], {
      // The browser child's own allowlist: no executable is needed to refuse these.
      env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), OCW_BROWSER_SANDBOX: "on" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: Array<Record<string, unknown>> = [];
    let buf = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const header = decodeFrameHeader(buf);
        if (!header || buf.length < FRAME_HEADER_BYTES + header.length) break;
        expect(header.type).toBe(FRAME_TYPES.control);
        messages.push(
          JSON.parse(buf.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + header.length).toString()),
        );
        buf = buf.subarray(FRAME_HEADER_BYTES + header.length);
      }
    });
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    child.stdin.write(`${JSON.stringify({ id: 1, op: "evaluate", expression: "document.cookie" })}\n`);
    child.stdin.write("not json\n");
    child.stdin.write(`${JSON.stringify({ id: 2, op: "snapshot" })}\n`);
    for (let i = 0; i < 150 && messages.length < 4; i++) await new Promise((r) => setTimeout(r, 100));
    child.stdin.end();
    expect(await exited).toBe(0);
    expect(messages[0]).toEqual({ event: "ready" });
    expect(messages).toContainEqual({
      id: 1,
      ok: false,
      error: { code: "invalid_request", message: "The browser has no such operation." },
    });
    expect(messages).toContainEqual(expect.objectContaining({ id: null, ok: false }));
    expect(messages).toContainEqual(
      expect.objectContaining({ id: 2, ok: false, error: expect.objectContaining({ code: "no_context" }) }),
    );
  }, 60_000);

  it("--check loads the engine and playwright-core and prints its version without launching a browser (07.13-20, PD-22)", () => {
    const home = mkdtempSync(join(tmpdir(), "ocw-bac-"));
    dirs.push(home);
    // No executable anywhere: a launch would fail, the check never launches.
    const out = cli(home, ["browser-agent", "--check"], { OCW_BROWSERS_DIR: join(home, "none") });
    expect(out).toBe("browser-agent ok 1.64.1\n");
    expect(existsSync(join(home, "none"))).toBe(false);
  }, 60_000);

  it("refuses any other argument with a usage error (exit 2)", () => {
    const home = mkdtempSync(join(tmpdir(), "ocw-bau-"));
    dirs.push(home);
    let code = 0;
    let stderr = "";
    try {
      cli(home, ["browser-agent", "--nope"]);
    } catch (err) {
      code = (err as { status: number }).status;
      stderr = String((err as { stderr: string }).stderr);
    }
    expect(code).toBe(2);
    expect(stderr).toContain("usage: ocw-runtime browser-agent [--check]");
  }, 60_000);
});

describe("ocw-runtime terminal (ADR-0203)", () => {
  it("is off by default; on and off write runtime.json only here, and OCW_ALLOW_TERMINAL wins", async () => {
    const userHome = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(userHome);
    const home = join(userHome, ".ocw");
    mkdirSync(home, { mode: 0o700 });
    const env = { HOME: userHome };
    expect((await cliAsync(home, ["terminal", "status"], env)).stdout).toBe("Terminals: off (default)\n");
    expect((await cliAsync(home, ["terminal", "on"], env)).stdout).toBe("Terminals: on (config)\n");
    expect(JSON.parse(readFileSync(join(home, "runtime.json"), "utf8"))).toEqual({
      terminal: { optIn: true },
    });
    const forced = await cliAsync(home, ["terminal", "on"], { ...env, OCW_ALLOW_TERMINAL: "0" });
    expect(forced.stdout).toBe("Terminals: off (env)\n");
    expect(forced.stderr).toContain("OCW_ALLOW_TERMINAL");
    expect((await cliAsync(home, ["terminal", "off"], env)).stdout).toBe("Terminals: off (default)\n");
    const wrong = await cliAsync(home, ["terminal", "maybe"], env);
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain("usage: ocw-runtime terminal on|off|status");
    // No request can turn it on: the control socket's reload takes no value.
    expect(ControlRequestSchema.safeParse({ cmd: "reloadConfig", terminal: { optIn: true } }).success).toBe(
      false,
    );
  }, 60_000);

  it("terminal-agent --check loads the terminal component on this computer", async () => {
    const userHome = realpathSync(mkdtempSync(join(tmpdir(), "ocw-cli-")));
    dirs.push(userHome);
    const res = await cliAsync(join(userHome, ".ocw"), ["terminal-agent", "--check"], { HOME: userHome });
    expect(res.stdout, res.stderr).toMatch(/^terminal-agent ok \d+\.\d+\.\d+/);
    expect(res.code).toBe(0);
  }, 60_000);
});
