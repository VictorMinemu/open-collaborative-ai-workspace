import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlSocketServer } from "../../../local-runtime/src/control-socket.js";
import { reserveInstallation } from "../../../local-runtime/src/singleton.js";
import {
  authenticatedControlRequest,
  controlSocketPath,
  releaseIdleHold,
  requestIdleHold,
} from "./control-client";
import { daemonStdio, prepareDesktopLaunch } from "./daemon-launch";
import { DesktopOwnership, type DesktopScope, hasLaunchReceipt, pidfilePath, readPidfile } from "./pidfile";
import { DaemonSupervisor } from "./supervisor";

let home: string;
let file: string;
let runtime: ControlSocketServer | undefined;
const control = {
  kind: "desktop-control-v1" as const,
  installationId: randomUUID(),
  generation: 4,
  token: randomBytes(32).toString("hex"),
};
const scope: DesktopScope = {
  installationId: control.installationId,
  generation: control.generation,
  deviceId: randomUUID(),
  deviceGeneration: 7,
  appVersion: "0.9.0",
};
const instanceId = randomUUID();
const pid = process.pid;
const receipt = { pid, instanceId, phase: "daemon", startedAt: new Date().toISOString() };
const owner = { ...scope, pid, instanceId };
const sentinels = ["pending-intent", "browser", "session-shim", "checkout-lease", "folder-receipt"];
const snapshot = () =>
  [file, ...sentinels.map((entry) => join(home, entry))].map((path) => readFileSync(path, "utf8"));
function ownership(current: () => DesktopScope | null = () => scope) {
  return new DesktopOwnership({ home, control: () => control, scope: current });
}
async function listen(overrides: Record<string, unknown> = {}, id: string = instanceId) {
  runtime = new ControlSocketServer(
    controlSocketPath(home),
    async () => ({
      paired: overrides.deviceId !== null,
      connected: overrides.deviceId !== null,
      sessions: [{ sessionId: "stable-turn" }],
      desktopOwner: { ...scope, role: "supervised", protocol: 1, pid, ...overrides },
    }),
    undefined,
    { control: () => control, instanceId: id },
  );
  await runtime.listen();
}
/** A real supervised daemon whose fake turn waits at the `release-turn` barrier file. */
function launchDaemon(id: string, appVersion: string, children: ChildProcess[], closed: Promise<unknown>[]) {
  const launch = prepareDesktopLaunch(null, control);
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      [
        'import { Daemon } from "./daemon.ts";',
        'import { FakeRuntime } from "./fake/fake-runtime.ts";',
        'import { appendFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'import { silentLogger } from "./logger.ts";',
        'import { withInstallationOwner } from "./singleton.ts";',
        "const home=process.env.OCW_HOME;",
        "const finish=Promise.withResolvers();",
        'const adapter=new FakeRuntime("codex",1);',
        'process.stdin.on("end",finish.resolve);process.stdin.resume();',
        "let daemon;",
        "try{await withInstallationOwner(home,async()=>{",
        'daemon=await Daemon.create({home,config:{deviceName:"adoption"},runtimes:[adapter],logger:silentLogger,projects:{gitVersion:async()=>null},requestShutdown:finish.resolve});',
        "await daemon.start()});",
        // Plan mode cannot write. The scripted adapter holds this ordinary
        // prompt at its fixture barrier, with no tool call or service.
        'await adapter.start({sessionId:"s",cwd:home,permissionMode:"plan"},event=>{',
        'if(event.type==="prompt.started"||event.type==="prompt.completed"){',
        'appendFileSync(join(home,"turn"),[event.type,event.promptId,Number(!!event.interrupted||!!event.isError)].join("/")+"\\n")}});',
        'await adapter.prompt("s",{promptId:"turn",text:"workspace plan"});',
        "await finish.promise;",
        "}finally{await daemon?.stop();process.stdin.destroy()}",
      ].join("\n"),
    ],
    {
      cwd: new URL("../../../local-runtime/src/", import.meta.url),
      detached: true,
      env: {
        HOME: home,
        OCW_HOME: home,
        OCW_DESKTOP_INSTANCE: id,
        OCW_RUNTIME_FAKE_HOLD_FILE: join(home, "release-turn"),
        OCW_RUNTIME_HOST: "desktop",
        OCW_DESKTOP_SUPERVISED: "2",
        OCW_APP_VERSION: appVersion,
        PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
        SystemRoot: process.env.SystemRoot,
        TMPDIR: tmpdir(),
        TEMP: tmpdir(),
        TMP: tmpdir(),
      },
      // Standard input only keeps this fixture alive.
      stdio: ["pipe", ...daemonStdio("ignore", false).slice(1)],
    },
  );
  children.push(child);
  closed.push(once(child, "close"));
  child.stdin!.on("error", () => {});
  void launch.transfer(child.stdio[4] as Duplex, child.pid!).catch(() => child.stdin?.end());
  return child;
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-pid-")));
  file = pidfilePath(home);
  for (const entry of sentinels) writeFileSync(join(home, entry), randomUUID(), { mode: 0o600 });
  writeFileSync(file, JSON.stringify(receipt), { mode: 0o600 });
});
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("authenticated desktop ownership", () => {
  it("reattaches a matching live PID, keeps the active turn and retains the original native lease", async () => {
    await listen();
    const before = snapshot();
    const current = ownership();
    await expect(current.probe()).resolves.toEqual({
      state: "running",
      owner,
      report: { paired: true, connected: true, sessions: [{ sessionId: "stable-turn" }] },
    });
    await expect(reserveInstallation(home)).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });
  it("preserves the in-flight turn through successive independent shell owners", async () => {
    await listen();
    const before = snapshot();
    const spawn = vi.fn();
    const requestStop = vi.fn();
    for (let attempt = 0; attempt < 2; attempt++) {
      const shell = new DaemonSupervisor({ ownership: ownership(), spawn, requestStop });
      await shell.start();
      expect(shell.pid).toBe(pid);
      expect(shell.report?.sessions).toEqual([{ sessionId: "stable-turn" }]);
      shell.detach();
      expect(snapshot()).toEqual(before);
      await expect(reserveInstallation(home)).rejects.toThrow();
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(requestStop).not.toHaveBeenCalled();
  });
  it("adopts a detached runtime over the actual protected descriptor without releasing its lease", async () => {
    rmSync(file);
    const unpaired = () => ({ ...scope, deviceId: null, deviceGeneration: null });
    const children: ChildProcess[] = [];
    const closed: Promise<unknown>[] = [];
    const start = vi.fn((id: string) => launchDaemon(id, scope.appVersion, children, closed));
    const requestStop = vi.fn(async ({ instanceId }: { instanceId: string }) => {
      await authenticatedControlRequest({ instanceId, control: () => control })(controlSocketPath(home), {
        cmd: "shutdown",
      });
    });
    const shell = () => new DaemonSupervisor({ ownership: ownership(unpaired), spawn: start, requestStop });
    const first = shell();
    const returning = shell();
    try {
      await first.start();
      await vi.waitFor(
        async () => {
          await first.poll();
          expect(first.state).toBe("running");
          expect(first.report?.appUpdate?.running).toBe(1);
        },
        { timeout: 12_000, interval: 100 },
      );
      expect(first.report).not.toHaveProperty("desktopOwner");
      const original = first.pid;
      const before = snapshot();
      first.detach();
      await expect(reserveInstallation(home)).rejects.toThrow();
      await returning.start();
      expect(returning.pid).toBe(original);
      expect(returning.report?.deviceName).toBe("adoption");
      expect(returning.report?.appUpdate?.running).toBe(1);
      const turn = () => readFileSync(join(home, "turn"), "utf8").trim().split("\n");
      expect(turn()).toEqual(["prompt.started/turn/0"]);
      writeFileSync(join(home, "release-turn"), "ok", { mode: 0o600, flag: "wx" });
      await vi.waitFor(
        async () => {
          await returning.poll();
          expect(returning.report?.appUpdate?.running).toBe(0);
          expect(turn()).toEqual(["prompt.started/turn/0", "prompt.completed/turn/0"]);
        },
        { timeout: 5000 },
      );
      expect(returning.pid).toBe(original);
      expect(snapshot()).toEqual(before);
      expect(start).toHaveBeenCalledTimes(1);
      expect(await returning.stop()).toBe(true);
      expect(requestStop).toHaveBeenCalledTimes(1);
      expect(readPidfile(file)).toBeNull();
      const after = await reserveInstallation(home);
      await after.close();
    } finally {
      first.detach();
      returning.detach();
      for (const child of children) child.stdin?.end();
      const timeout = setTimeout(() => {
        for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
      }, 2500);
      try {
        await Promise.allSettled(closed);
      } finally {
        clearTimeout(timeout);
      }
    }
  }, 30_000);
  it("replaces a survivor an earlier app version launched only once its turn ends, then starts its own", async () => {
    rmSync(file);
    const unpaired = (appVersion: string) => () => ({
      ...scope,
      appVersion,
      deviceId: null,
      deviceGeneration: null,
    });
    const children: ChildProcess[] = [];
    const closed: Promise<unknown>[] = [];
    const socket = controlSocketPath(home);
    const source = (instanceId: string) => ({ instanceId, control: () => control });
    const requestStop = vi.fn(async ({ instanceId }: { instanceId: string }, holdId?: string) => {
      await authenticatedControlRequest(source(instanceId))(socket, {
        cmd: "shutdown",
        ...(holdId ? { holdId } : {}),
      });
    });
    const holdIdle = vi.fn(({ instanceId }: { instanceId: string }) =>
      requestIdleHold(source(instanceId), socket),
    );
    const releaseHold = vi.fn(({ instanceId }: { instanceId: string }, holdId: string) =>
      releaseIdleHold(source(instanceId), socket, holdId),
    );
    const shell = (appVersion: string) =>
      new DaemonSupervisor({
        ownership: ownership(unpaired(appVersion)),
        spawn: (id) => launchDaemon(id, appVersion, children, closed),
        requestStop,
        holdIdle,
        releaseHold,
      });
    const earlier = shell("0.8.9");
    const updated = shell(scope.appVersion);
    try {
      await earlier.start();
      await vi.waitFor(
        async () => {
          await earlier.poll();
          expect(earlier.state).toBe("running");
          expect(earlier.report?.appUpdate?.running).toBe(1);
        },
        { timeout: 12_000, interval: 100 },
      );
      const survivor = earlier.pid;
      // An ordinary quit detaches; the app then updates while the survivor serves its turn.
      earlier.detach();
      await updated.start();
      await updated.poll();
      expect(updated.state).toBe("restarting");
      expect(updated.instanceId).toBeUndefined();
      expect(holdIdle).toHaveBeenCalled();
      expect(requestStop).not.toHaveBeenCalled();
      const turn = () => readFileSync(join(home, "turn"), "utf8").trim().split("\n");
      expect(turn()).toEqual(["prompt.started/turn/0"]);
      writeFileSync(join(home, "release-turn"), "ok", { mode: 0o600, flag: "wx" });
      await vi.waitFor(
        async () => {
          await updated.poll();
          expect(updated.state).toBe("running");
        },
        { timeout: 20_000, interval: 100 },
      );
      // The turn finished, never cut, before the authenticated shutdown bound to the idle hold.
      expect(turn().slice(0, 2)).toEqual(["prompt.started/turn/0", "prompt.completed/turn/0"]);
      expect(requestStop).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pid: survivor, appVersion: "0.8.9" }),
        expect.any(String),
      );
      expect(releaseHold).not.toHaveBeenCalled();
      expect(children).toHaveLength(2);
      expect(children[0]!.exitCode).toBe(0);
      expect(updated.pid).toBe(children[1]!.pid);
      expect(readPidfile(file)).toMatchObject({ phase: "daemon", pid: children[1]!.pid });
      expect(await updated.stop()).toBe(true);
    } finally {
      earlier.detach();
      updated.detach();
      for (const child of children) child.stdin?.end();
      const timeout = setTimeout(() => {
        for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
      }, 2500);
      try {
        await Promise.allSettled(closed);
      } finally {
        clearTimeout(timeout);
      }
    }
  }, 45_000);
  it.each([
    ["reused pid", { pid: pid + 1 }],
    ["different installation", { installationId: randomUUID() }],
    ["different installation generation", { generation: 3 }],
    ["different device", { deviceId: randomUUID() }],
    ["retired device generation", { deviceGeneration: 6 }],
    ["another version on another device", { appVersion: "0.8.9", deviceId: randomUUID() }],
    ["another version of another installation generation", { appVersion: "0.8.9", generation: 3 }],
    ["unknown protocol", { protocol: 2 }],
    ["unsupervised role", { role: "service" }],
  ] as const)("preserves a survivor on %s", async (_label, overrides) => {
    await listen(overrides);
    const before = snapshot();
    await expect(ownership().probe()).resolves.toEqual({ state: "unavailable" });
    expect(snapshot()).toEqual(before);
  });
  it("names a daemon another version of this app launched for the same installation and device", async () => {
    await listen({ appVersion: "0.8.9" });
    const before = snapshot();
    // Stuck in "unavailable" forever before: the new app could neither adopt nor replace it.
    await expect(ownership().probe()).resolves.toEqual({
      state: "other_version",
      owner: { ...owner, appVersion: "0.8.9" },
      report: { paired: true, connected: true, sessions: [{ sessionId: "stable-turn" }] },
    });
    // Never adopted as this app's own, nor as a bound owner or a retirement target.
    await expect(ownership().probe(owner)).resolves.toEqual({ state: "unavailable" });
    await expect(ownership().probe(undefined, true)).resolves.toEqual({ state: "unavailable" });
    await expect(reserveInstallation(home)).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });
  it("requires the same authenticated instance even with a matching PID", async () => {
    await listen({}, randomUUID());
    const before = snapshot();
    await expect(ownership().probe()).resolves.toEqual({ state: "unavailable" });
    expect(snapshot()).toEqual(before);
  });
  it("leaves a known-live startup and its sentinels untouched if a reply is lost", async () => {
    const before = snapshot();
    const launch = vi.fn();
    const current = ownership();
    expect((await current.probe()).state).toBe("starting");
    await expect(current.claim(launch, () => true)).resolves.toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });
  it("refuses a locked installation before launch, even if there is no listener", async () => {
    const before = snapshot();
    const launch = vi.fn();
    const current = ownership(() => null);
    expect((await current.probe()).state).toBe("locked");
    await expect(current.claim(launch, () => true)).resolves.toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });
  it("leaves a private external owner with no desktop receipt alone", async () => {
    rmSync(file);
    await listen();
    const launch = vi.fn();
    const current = ownership();
    expect((await current.probe()).state).toBe("external");
    await expect(current.claim(launch, () => true)).resolves.toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(readPidfile(file)).toBeNull();
  });
  it("never sweeps or launches when a competitor holds the native lease before publish", async () => {
    rmSync(file);
    const lease = await reserveInstallation(home);
    try {
      const before = sentinels.map((entry) => readFileSync(join(home, entry), "utf8"));
      const launch = vi.fn();
      await expect(ownership().claim(launch, () => true)).resolves.toBe(false);
      expect(launch).not.toHaveBeenCalled();
      expect(readPidfile(file)).toBeNull();
      expect(sentinels.map((entry) => readFileSync(join(home, entry), "utf8"))).toEqual(before);
      lease.check();
    } finally {
      await lease.close();
    }
  });
  it.skipIf(process.platform === "win32")(
    "starts after a crash even when the restart gave the disk another number (ADR-0199)",
    async () => {
      const dead = spawnSync(process.execPath, ["--version"]).pid;
      writeFileSync(file, JSON.stringify({ ...receipt, pid: dead }));
      const socket = controlSocketPath(home);
      const crashed = createServer();
      await new Promise<void>((resolve) => crashed.listen(join(home, "old.sock"), resolve));
      chmodSync(join(home, "old.sock"), 0o600);
      renameSync(join(home, "old.sock"), socket);
      const { dev, ino } = lstatSync(socket, { bigint: true });
      linkSync(socket, join(home, `.ocw-control-v1-${(dev + 1n).toString(16)}-${ino.toString(16)}`));
      await new Promise<void>((resolve) => crashed.close(() => resolve()));
      const current = ownership();
      await expect(current.probe()).resolves.toEqual({ state: "absent" });
      const launch = vi.fn(() => ({ pid }));
      await expect(current.claim(launch, () => true)).resolves.toBe(true);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(current.refusal).toBeNull();
      expect(readdirSync(home).filter((name) => /ocw-control|runtime/.test(name))).toEqual([]);
    },
  );
  describe("the recorded process number after a restart (ADR-0199)", () => {
    const hour = 3_600_000;
    const at = (ms: number) => new Date(ms).toISOString();
    /** `pid` is this test's own process: alive, and not the runtime. */
    const start = async (saved: Record<string, unknown>, boot: { session: string | null; at: number }) => {
      writeFileSync(file, JSON.stringify({ ...receipt, ...saved }));
      const current = new DesktopOwnership({
        home,
        control: () => control,
        scope: () => scope,
        boot: () => boot,
      });
      const { state } = await current.probe();
      const launch = vi.fn(() => ({ pid }));
      const won = await current.claim(launch, () => true);
      expect(launch).toHaveBeenCalledTimes(won ? 1 : 0);
      return { state, won };
    };
    const now = Date.now();
    it("starts when another program has the number since", async () => {
      const boot = { session: "second", at: now - hour };
      expect(await start({ boot: "first" }, boot)).toEqual({ state: "absent", won: true });
      expect(readPidfile(file)).toMatchObject({ boot: "second", phase: "daemon" });
      // A record from before the field: only when it is clearly older than this start.
      expect(await start({ startedAt: at(now - 2 * hour) }, boot)).toEqual({ state: "absent", won: true });
    });
    it("does not start while the process of this same start of the system is alive", async () => {
      for (const [saved, boot] of [
        [{ boot: "first" }, { session: "first", at: now }],
        [
          { boot: "first", startedAt: at(now - 9 * hour) },
          { session: "first", at: now },
        ],
        [
          { boot: "first", startedAt: at(now - 9 * hour) },
          { session: null, at: now },
        ],
        [{ startedAt: at(now - 60_000) }, { session: "first", at: now }],
        [{ startedAt: at(now) }, { session: "first", at: now - hour }],
      ] as const)
        expect(await start(saved, boot)).toEqual({ state: "starting", won: false });
    });
    it("opens no gap when the clock is set back", async () => {
      // The clock went back after the launch: the record is now in the future, or this start looks older than it is.
      const boot = { session: "first", at: now - 5 * hour };
      expect(await start({ startedAt: at(now + 4 * hour) }, boot)).toEqual({ state: "starting", won: false });
      expect(await start({ startedAt: at(now - hour) }, boot)).toEqual({ state: "starting", won: false });
    });
    it("still needs the installation's lock, whatever the record says", async () => {
      const lease = await reserveInstallation(home);
      try {
        const boot = { session: "second", at: now - hour };
        expect((await start({ boot: "first" }, boot)).won).toBe(false);
        expect(readPidfile(file)).toMatchObject({ boot: "first" });
      } finally {
        await lease.close();
      }
    });
  });
  it("gives a fixed code for each refused start", async () => {
    const current = ownership();
    await current.claim(vi.fn(), () => true);
    expect(current.refusal).toBe("process_not_answering");
    writeFileSync(file, "{}");
    await current.probe();
    expect(current.refusal).toBe("launch_record_unreadable");
    rmSync(file);
    const lease = await reserveInstallation(home);
    try {
      await current.claim(vi.fn(), () => true);
      expect(current.refusal).toBe("installation_lock_refused");
    } finally {
      await lease.close();
    }
    if (process.platform !== "win32") {
      writeFileSync(controlSocketPath(home), "foreign", { mode: 0o600 });
      await current.probe();
      expect(current.refusal).toBe("endpoint_unverified");
    }
  });
  it("serializes startup across independent shells until the first listener can answer", async () => {
    rmSync(file);
    const launch = vi.fn(() => ({ pid }));
    const wins = await Promise.all([
      ownership().claim(launch, () => true),
      ownership().claim(launch, () => true),
    ]);
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(readPidfile(file)).toMatchObject({ pid, phase: "daemon" });
    const before = snapshot();
    expect(await ownership().claim(launch, () => true)).toBe(false);
    expect(snapshot()).toEqual(before);
  });
  it("can retire the original unpaired launch when promotion wins the first status race", async () => {
    rmSync(file);
    const original = { ...scope, deviceId: null, deviceGeneration: null };
    let current: DesktopScope = original;
    const first = ownership(() => current);
    expect(
      await first.claim(
        () => ({ pid }),
        () => true,
      ),
    ).toBe(true);
    const launch = readPidfile(file);
    if (!launch || !("instanceId" in launch)) throw Error("Missing launch");
    await listen(original, launch.instanceId);
    current = scope;
    expect((await first.probe()).state).toBe("unavailable");
    expect((await ownership().probe(undefined, true)).state).toBe("unavailable");
    expect(await first.probe(undefined, true)).toMatchObject({
      state: "running",
      owner: { ...original, instanceId: launch.instanceId, pid },
    });
    const before = snapshot();
    current = { ...current, generation: current.generation + 1 };
    expect((await first.probe(undefined, true)).state).toBe("locked");
    expect(snapshot()).toEqual(before);
  });
  it("requires a committed matching child receipt before starting a private handoff", async () => {
    rmSync(file);
    const launch = vi.fn((id: string) => {
      expect(hasLaunchReceipt(home, id, pid)).toBe(false);
      return { pid };
    });
    expect(await ownership().claim(launch, () => true)).toBe(true);
    const id = launch.mock.calls[0]![0];
    expect(hasLaunchReceipt(home, id, pid)).toBe(true);
    expect(hasLaunchReceipt(home, randomUUID(), pid)).toBe(false);
    expect(hasLaunchReceipt(home, id, pid + 1)).toBe(false);
    writeFileSync(file, "{}");
    expect(hasLaunchReceipt(home, id, pid)).toBe(false);
  });

  it("retains malformed, ambiguous and live legacy records", async () => {
    for (const text of [
      "{}",
      JSON.stringify({ pid, startedAt: receipt.startedAt }),
      JSON.stringify({ ...receipt, pid: 0 }),
    ]) {
      writeFileSync(file, text);
      const before = snapshot();
      const launch = vi.fn();
      expect(await ownership().claim(launch, () => true)).toBe(false);
      expect(launch).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
    }
  });
  it("does not follow an alias or replace somebody else's receipt", async () => {
    const other = join(home, "other");
    linkSync(file, other);
    const before = snapshot();
    expect(await ownership().claim(vi.fn(), () => true)).toBe(false);
    if (process.platform !== "win32") {
      rmSync(file);
      symlinkSync(other, file);
      expect(await ownership().claim(vi.fn(), () => true)).toBe(false);
      rmSync(file);
      writeFileSync(file, JSON.stringify(receipt));
      chmodSync(file, 0o644);
      expect(await ownership().claim(vi.fn(), () => true)).toBe(false);
    }
    expect(snapshot()).toEqual(before);
  });
});
