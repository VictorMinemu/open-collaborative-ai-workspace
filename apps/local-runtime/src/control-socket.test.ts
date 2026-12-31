import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { LOCAL_CONTROL_ACTION_MS, LocalControlCommand, WORK_BROWSER_TIMEOUTS_MS } from "@ocw/contracts";
import { controlExchange } from "@ocw/contracts/local-control-proof";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import {
  confirmDesktopPrompt,
  authenticatedControlRequest as desktopRequest,
} from "../../desktop/src/main/control-client.js";
import {
  authenticatedControlRequest,
  type ControlRequest,
  ControlSocketServer,
  confirmWorkspaceOrigin,
  controlSocketPath,
  ToolRequestSchema,
  toolControlClient,
} from "./control-socket.js";
import { sendDesktopLaunch } from "./desktop-identity.js";
import { DeviceLink } from "./device-link.js";
import {
  controlClientExitError,
  exchangeControl,
  exchangeControlFrames,
  verifyControlPayload,
} from "./singleton.js";
import { signedDeviceFixture } from "./testing-signed-device.js";

let home: string;
let path: string;
let active: ReturnType<typeof credential>;
const ownerAuthority = { control: () => active };
const controlRequest = authenticatedControlRequest(ownerAuthority);
const bare = (path: string, req: ControlRequest) => exchangeControl(path, req, 3000);
const list = () => ({
  cmd: "sessionToolList" as const,
  session: randomUUID(),
  token: randomBytes(32).toString("hex"),
});
const servers: ControlSocketServer[] = [];
beforeEach(() => {
  active = credential();
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-ctl-")));
  path = controlSocketPath(home);
});
afterEach(async () => {
  for (const server of servers.splice(0).reverse()) await server.close();
  rmSync(home, { recursive: true, force: true });
});
function owner(name: string, endpoint = path) {
  const handler = vi.fn(async () => ({ owner: name }));
  const server = new ControlSocketServer(endpoint, handler, undefined, ownerAuthority);
  servers.push(server);
  return { server, handler };
}

function credential() {
  return {
    kind: "desktop-control-v1" as const,
    installationId: randomUUID(),
    generation: 1,
    token: randomBytes(32).toString("hex"),
  };
}

it.each([false, true])(
  "keeps the development helper compiler in Node mode only under Electron (%s)",
  async (electron) => {
    const compile = vi.fn((_executable: string, _argv: string[], _options: { env: NodeJS.ProcessEnv }) => {
      throw new Error("No native launch in this fixture");
    });
    const launch = vi.fn(() => {
      throw new Error("No helper in this fixture");
    });
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ execFileSync: compile, spawn: launch }));
    const env = {
      TMPDIR: home,
      TEMP: home,
      TMP: home,
      NODE_OPTIONS: "untrusted",
      ELECTRON_RUN_AS_NODE: "untrusted",
    };
    vi.stubGlobal(
      "process",
      Object.create(process, {
        versions: { value: { ...process.versions, electron: electron ? "44.4.5" : undefined } },
        env: { value: env },
      }),
    );
    try {
      const { reserveInstallation } = await import("./singleton.js");
      await expect(reserveInstallation(home)).rejects.toThrow(
        "runtime control unavailable (helper not ready)",
      );
      expect(compile).toHaveBeenCalledTimes(1);
      expect(launch).not.toHaveBeenCalled();
      const [executable, args, options] = compile.mock.calls[0]!;
      expect(executable === process.execPath).toBe(true);
      expect(args[0]?.endsWith("build-control.mjs")).toBe(true);
      expect(options.env.NODE_OPTIONS).toBeUndefined();
      expect(options.env.ELECTRON_RUN_AS_NODE).toBe(electron ? "1" : undefined);
    } finally {
      vi.unstubAllGlobals();
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  },
);

describe("why a control owner could not start", () => {
  let launches = 0;
  /** The real module with a helper process that behaves as `start` says, `times` times, and is the real one after. */
  async function refusal(start: (child: ChildProcess) => void, times = Number.POSITIVE_INFINITY) {
    launches = 0;
    vi.resetModules();
    const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.doMock("node:child_process", () => ({
      ...real,
      spawn: (...args: Parameters<typeof real.spawn>) => {
        launches++;
        if (times-- <= 0) return real.spawn(...args);
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          kill: () => child.emit("close", null, "SIGTERM"),
        }) as unknown as ChildProcess;
        setImmediate(() => start(child));
        return child;
      },
    }));
    try {
      const { reserveInstallation } = await import("./singleton.js");
      return await reserveInstallation(home).then(
        (lease) => lease.close().then(() => "started"),
        (error: Error) => error.message,
      );
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  }

  it.skipIf(process.platform === "win32")("asks again when the previous owner is just leaving", async () => {
    expect(await refusal((c) => c.emit("close", 1, null), 1)).toBe("started");
    expect(await refusal((c) => c.emit("close", 1, null), 3)).toBe("started");
  });

  it.skipIf(process.platform === "win32")("fails at once when it is not another owner's lock", async () => {
    const { controlSocketPath } = await import("./singleton.js");
    expect(await refusal((c) => c.emit("close", 2, null))).toContain("(helper exited: 2)");
    expect(launches).toBe(1);
    expect(await refusal((c) => c.emit("close", null, "SIGKILL"))).toContain("(helper exited: SIGKILL)");
    expect(launches).toBe(1);
    // The helper refuses with the same code when something it does not know is at the endpoint.
    writeFileSync(controlSocketPath(home), "not a socket");
    expect(await refusal(() => {}, 0)).toContain("(helper exited: 1)");
    expect(launches).toBe(1);
  });

  it("never takes an installation from an owner that stays", async () => {
    const { reserveInstallation } = await import("./singleton.js");
    const first = await reserveInstallation(home);
    await expect(reserveInstallation(home)).rejects.toThrow("runtime control unavailable (helper exited: 1)");
    first.check();
    await first.close();
  });

  it.skipIf(process.platform === "win32")("names the step in fixed words, never a path", async () => {
    const error = Object.assign(new Error(`spawn ${home} EAGAIN`), { code: "EAGAIN" });
    expect(await refusal((c) => c.emit("error", error))).toBe(
      "runtime control unavailable (helper did not start: EAGAIN)",
    );
    expect(await refusal((c) => c.emit("close", 1, null))).toBe(
      "runtime control unavailable (helper exited: 1)",
    );
    expect(await refusal((c) => c.emit("close", null, "SIGKILL"))).toBe(
      "runtime control unavailable (helper exited: SIGKILL)",
    );
    expect(await refusal((c) => (c.stdout as PassThrough).write("something else\n"))).toBe(
      "runtime control unavailable (unexpected helper answer)",
    );
  });
});

describe("authenticated management", () => {
  it("only a workspace management client confirms this nonce", async () => {
    const instanceId = randomUUID();
    let service = false;
    const authority = {
      control: () => (service ? { ...active, kind: "service-control-v1" as const } : active),
      instanceId,
    };
    const client = desktopRequest(authority);
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let link: DeviceLink | undefined;
    try {
      await once(wss, "listening");
      const address = wss.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback fixture");
      const url = `http://127.0.0.1:${address.port}`;
      const fixture = await signedDeviceFixture(url);
      const { deviceId, organizationId, ownerUserId, generation } = fixture.binding;
      const request = () => ({
        cmd: "confirmPromptOrigin" as const,
        instanceId,
        deviceId,
        organizationId,
        ownerUserId,
        generation,
        workspaceHash: createHash("sha256").update(url).digest("hex"),
        challengeId: randomUUID(),
        operationId: randomUUID(),
        expiresAt: Date.now() + 50_000,
      });
      const first = request();
      expect(LocalControlCommand.safeParse(first).success).toBe(true);
      expect(LocalControlCommand.safeParse({ ...first, body: "sample" }).success).toBe(false);
      expect(ToolRequestSchema.safeParse(first).success).toBe(false);

      const frames: unknown[] = [];
      let socket: WebSocket | undefined;
      let negotiate = true;
      wss.on("connection", (ws, req) => {
        const admit = fixture.prove(ws, req);
        ws.once("message", (bytes) => {
          admit(JSON.parse(String(bytes)));
          socket = ws;
          ws.on("message", (raw) => {
            const frame = JSON.parse(String(raw));
            if (frame.type === "hello")
              ws.send(
                JSON.stringify({
                  type: "welcome",
                  deviceId,
                  organizationId,
                  resume: 1,
                  eventReceipts: 1,
                  ...(negotiate && frame.promptOrigin === 1 ? { promptOrigin: 1 } : {}),
                }),
              );
            else if (frame.type === "resume") ws.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
            else frames.push(frame);
          });
        });
      });
      const device = new DeviceLink({
        url: `${url.replace(/^http:/, "ws:")}/runtime/ws`,
        getSignedCredential: fixture.credential,
        onCommand: vi.fn(),
        onOpenFrames: () => [
          {
            type: "hello",
            protocolVersion: 1,
            promptOrigin: 1,
            device: { name: "Local", platform: "darwin", host: "desktop" },
            runtimes: [],
            sessions: [],
          },
        ],
        heartbeatMs: 60_000,
        backoffMinMs: 20,
        backoffMaxMs: 50,
      });
      link = device;
      const tools = vi.fn();
      const server = ControlSocketServer.daemon(path, authority, {
        tools,
        management: async (cmd, signal) => {
          if (cmd.cmd !== "confirmPromptOrigin") throw new Error("Other action");
          return confirmWorkspaceOrigin(cmd, signal, {
            serverUrl: url,
            recovery: fixture.binding,
            link: device,
          });
        },
      });
      servers.push(server);
      await server.listen();
      await expect(client(path, first)).rejects.toThrow();
      device.start();
      await vi.waitFor(() => expect(device.connected).toBe(true));
      await expect(bare(path, first)).resolves.toMatchObject({ ok: false });
      const previous = { ...active, generation: active.generation + 1 };
      await expect(desktopRequest({ control: () => previous, instanceId })(path, first)).rejects.toThrow();
      const previousInstallation = { ...active, installationId: randomUUID() };
      await expect(
        desktopRequest({ control: () => previousInstallation, instanceId })(path, first),
      ).rejects.toThrow();
      service = true;
      await expect(client(path, first)).rejects.toThrow();
      service = false;
      for (const change of [
        { instanceId: randomUUID() },
        { workspaceHash: "0".repeat(64) },
        { generation: 2 },
        { ownerUserId: randomUUID() },
        { deviceId: randomUUID() },
        { organizationId: randomUUID() },
        { expiresAt: Date.now() - 1 },
      ])
        await expect(client(path, { ...first, ...change })).rejects.toThrow();
      expect(tools).not.toHaveBeenCalled();
      expect(frames).toHaveLength(0);

      const sent = ({ challengeId, operationId }: typeof first) => ({
        type: "prompt.origin.confirm",
        challengeId,
        operationId,
      });
      const receipt = (command: typeof first, accepted = true) => ({
        ...sent(command),
        type: "prompt.origin.receipt",
        accepted,
      });
      const deliver = (message: unknown) => socket!.send(JSON.stringify(message));
      const positive = confirmDesktopPrompt(
        authority,
        path,
        url,
        { deviceId, organizationId, ownerUserId, generation },
        { challengeId: first.challengeId, operationId: first.operationId, expiresAt: first.expiresAt },
        new AbortController().signal,
      );
      await vi.waitFor(() => expect(frames).toEqual([sent(first)]));
      await expect(client(path, first)).rejects.toThrow();
      const next = request();
      const swapped = expect(client(path, next)).rejects.toThrow();
      await vi.waitFor(() => expect(frames).toEqual([sent(first), sent(next)]));
      deliver(receipt({ ...next, operationId: first.operationId }));
      await swapped;
      deliver(receipt(first));
      await expect(positive).resolves.toEqual(receipt(first));
      deliver(receipt(first));
      await expect(client(path, first)).rejects.toThrow();
      const denied = request();
      const refusal = expect(client(path, denied)).rejects.toThrow();
      await vi.waitFor(() => expect(frames.at(-1)).toEqual(sent(denied)));
      deliver(receipt(denied, false));
      await refusal;

      const dropped = request();
      const timed = expect(client(path, dropped, 800)).rejects.toThrow();
      await vi.waitFor(() => expect(frames.at(-1)).toEqual(sent(dropped)));
      deliver({ type: "projects.ack", projects: [] });
      await timed;
      deliver(receipt(dropped));
      const changed = request();
      const interrupted = expect(client(path, changed)).rejects.toThrow();
      await vi.waitFor(() => expect(frames.at(-1)).toEqual(sent(changed)));
      negotiate = false;
      const retired = socket;
      retired!.terminate();
      await interrupted;
      await vi.waitFor(() => expect(socket !== retired && device.connected).toBe(true));
      await expect(client(path, request())).rejects.toThrow();
      expect(device.queuedFrames).toBe(0);
      expect(frames).toHaveLength(5);
    } finally {
      await link?.stop();
      for (const peer of wss.clients) peer.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  }, 25_000);

  it("limits an unbound listener to the scoped tool route", async () => {
    const handler = vi.fn(async () => ({}));
    const server = new ControlSocketServer(path, handler);
    servers.push(server);
    await server.listen();
    await expect(bare(path, { cmd: "status" })).resolves.toMatchObject({ ok: false });
    await expect(bare(path, { cmd: "shutdown" })).resolves.toMatchObject({ ok: false });
    expect(handler).not.toHaveBeenCalled();
    await expect(bare(path, list())).resolves.toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("preserves the legacy completed-command signal and aborts only in-flight calls", async () => {
    const abort = vi.fn();
    const server = new ControlSocketServer(path, async (_, signal) => {
      signal?.addEventListener("abort", abort, { once: true });
      return { paired: false };
    });
    servers.push(server);
    await server.listen();
    await expect(bare(path, list())).resolves.toMatchObject({ ok: true });
    await server.close();
    expect(abort).not.toHaveBeenCalled();
  });
  it("keeps a short challenge deadline even for a long operation", async () => {
    const control = credential();
    const owner = { control: () => control };
    const entered = Promise.withResolvers<void>(),
      released = Promise.withResolvers<void>();
    const silent = new ControlSocketServer(path, async (_, signal) => {
      entered.resolve();
      signal?.addEventListener("abort", () => released.resolve(), { once: true });
      await released.promise;
    });
    servers.push(silent);
    await silent.listen();
    const exchange = controlExchange(owner, { cmd: "runtimeCheck" }, 10_000);
    // Supply a test-only legacy silent peer to separate the two budgets.
    const deadline = Date.now() + 200;
    const short = { ...exchange, first: JSON.stringify(list()), proofDeadline: deadline };
    const call = exchangeControlFrames(path, short, 3000);
    await entered.promise;
    await expect(call).rejects.toThrow("runtime did not answer");
    await released.promise;
    expect(Date.now()).toBeLessThan(deadline + 1800);
  });
  it("cancels the authenticated call on disconnect and permits a fresh service client", async () => {
    const control = { ...credential(), kind: "service-control-v1" as const };
    const service = { control: () => control };
    const began = Promise.withResolvers<void>(),
      stopped = Promise.withResolvers<void>();
    const calls: string[] = [];
    const server = new ControlSocketServer(
      path,
      async (req, signal) => {
        calls.push(req.cmd);
        if (calls.length === 1) {
          began.resolve();
          signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
          await stopped.promise;
        }
        return { paired: false };
      },
      undefined,
      service,
    );
    servers.push(server);
    await server.listen();
    const request = authenticatedControlRequest(service);
    const client = new AbortController();
    const active = request(path, { cmd: "runtimeCheck" }, 5000, client.signal);
    await began.promise;
    client.abort();
    await expect(active).rejects.toThrow("cancelled");
    await stopped.promise;
    await expect(request(path, { cmd: "status" })).resolves.toMatchObject({
      ok: true,
      result: { paired: false },
    });
    await expect(request(path, { cmd: "shutdown" }, 5000, client.signal)).rejects.toThrow("cancelled");
    expect(calls).toEqual(["runtimeCheck", "status"]);
  });
  it("keeps the protected listener closed to unframed tools and private folder instructions", async () => {
    const control = credential();
    const handler = vi.fn(async () => true);
    const server = new ControlSocketServer(path, handler, undefined, { control: () => control });
    servers.push(server);
    await server.listen();
    const session = randomUUID(),
      token = randomBytes(32).toString("hex");
    for (const message of [
      { cmd: "shutdown" },
      { cmd: "status", token },
      { cmd: "sessionToolList", session, token },
      { cmd: "folder.authorize", session },
      { cmd: "workspaceToolCall", call: {} },
    ]) {
      const response = await exchangeControlFrames(
        path,
        {
          first: JSON.stringify(message),
          read: (bytes) => ({ answer: JSON.parse(bytes.toString()) as Record<string, unknown> }),
        },
        2000,
      );
      expect(response).toEqual({ ok: false, error: "invalid request" });
    }
    expect(handler).not.toHaveBeenCalled();
  });
  it("preserves the authenticated error id when the handler returns an oversized result", async () => {
    const control = credential();
    const owner = { control: () => control };
    const server = new ControlSocketServer(path, async () => "x".repeat(4 * 1024 * 1024), undefined, owner);
    servers.push(server);
    await server.listen();
    const result = await authenticatedControlRequest(owner)(path, { cmd: "status" });
    expect(result).toMatchObject({ id: expect.any(String), ok: false, error: "runtime request failed" });
  });
  it("consumes one challenge on its own connection and rejects forged or replayed proofs", async () => {
    const control = credential();
    const owner = { control: () => control };
    const handler = vi.fn(async () => ({ paired: true }));
    const server = new ControlSocketServer(path, handler, undefined, owner);
    servers.push(server);
    await server.listen();
    const capture = (first: string) =>
      exchangeControlFrames(
        path,
        {
          first,
          read: (bytes) => ({ answer: JSON.parse(bytes.toString("utf8")) as { ok?: boolean } }),
        },
        2000,
      );
    const request = controlExchange(owner, { cmd: "status" }, 2000);
    let saved = "";
    const result = await exchangeControlFrames(
      path,
      {
        first: request.first,
        read(frame) {
          const step = request.read(frame);
          if ("next" in step) saved = step.next;
          return step;
        },
      },
      2000,
    );
    expect(result.ok).toBe(true);
    expect(saved.length).toBeGreaterThan(0);
    for (const replay of [request.first, saved])
      await expect(capture(replay)).resolves.toEqual({ ok: false, error: "invalid request" });
    const second = controlExchange(owner, { cmd: "status" }, 2000);
    let challenged = false;
    const tampered = await exchangeControlFrames<{ ok: boolean }>(
      path,
      {
        first: second.first,
        read(frame) {
          if (challenged) return { answer: JSON.parse(frame.toString("utf8")) as { ok: boolean } };
          challenged = true;
          const step = second.read(frame);
          if (!("next" in step)) throw Error();
          const body = JSON.parse(step.next) as Record<string, unknown>;
          return { next: JSON.stringify({ ...body, tag: "0".repeat(64) }) };
        },
      },
      2000,
    );
    expect(tampered.ok).toBe(false);
    expect(handler).toHaveBeenCalledExactlyOnceWith({ cmd: "status" }, expect.any(AbortSignal));
  });
  it("rejects a forged response even after the genuine peer proved its identity", async () => {
    const control = credential();
    const owner = { control: () => control };
    const handler = vi.fn(async () => ({ paired: false }));
    const server = new ControlSocketServer(path, handler, undefined, owner);
    servers.push(server);
    await server.listen();
    const request = controlExchange(owner, { cmd: "status" }, 2000);
    await expect(
      exchangeControlFrames(
        path,
        {
          first: request.first,
          read(frame) {
            const parsed = JSON.parse(frame.toString()) as Record<string, unknown>;
            if (parsed.type === "reply") parsed.body = { ok: true, result: { paired: true } };
            return request.read(Buffer.from(JSON.stringify(parsed)));
          },
        },
        2000,
      ),
    ).rejects.toThrow("malformed");
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("reads a live detached daemon's unpaired status through its single authenticated owner", async () => {
    const control = credential();
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        [
          'import { Daemon } from "./daemon.ts";',
          'import { silentLogger } from "./logger.ts";',
          'import { withInstallationOwner } from "./singleton.ts";',
          'import { createInterface } from "node:readline";',
          "const lines=createInterface({input:process.stdin})[Symbol.asyncIterator]();",
          "const home=process.env.OCW_HOME;",
          "let daemon;",
          "try {",
          "await withInstallationOwner(home,async()=>{",
          'daemon=await Daemon.create({home,config:{deviceName:"detached-"+process.pid},runtimes:[],logger:silentLogger,projects:{gitVersion:async()=>null}});',
          "await daemon.start();",
          "});",
          'process.stdout.write("ready\\n");',
          "await lines.next();",
          "} finally {await daemon?.stop()}",
        ].join("\n"),
      ],
      {
        cwd: new URL(".", import.meta.url),
        detached: true,
        env: {
          HOME: home,
          OCW_HOME: home,
          OCW_RUNTIME_HOST: "desktop",
          OCW_DESKTOP_SUPERVISED: "2",
          PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
          SystemRoot: process.env.SystemRoot,
          TMPDIR: tmpdir(),
          TEMP: tmpdir(),
          TMP: tmpdir(),
        },
        stdio: ["pipe", "pipe", "ignore", "ignore", "pipe"],
      },
    );
    const exit = once(child, "close");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
    try {
      const ready = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
      child.stdin!.on("error", () => child.kill());
      await sendDesktopLaunch(child.stdio[4] as Duplex, child.pid!, null, null, control);
      expect((await ready.next()).value).toBe("ready");
      const client = desktopRequest({ control: () => control });
      await expect(client(path, { cmd: "status" })).resolves.toMatchObject({
        paired: false,
        connected: false,
        deviceName: `detached-${child.pid}`,
        projects: 0,
        sessions: [],
      });
      await expect(owner("competing").server.listen()).rejects.toThrow();
      await expect(client(path, { cmd: "status" })).resolves.toMatchObject({
        deviceName: `detached-${child.pid}`,
      });
    } finally {
      child.stdin!.end();
      const [code] = await exit;
      clearTimeout(deadline);
      expect(code).toBe(0);
    }
  }, 25_000);

  it("resolves the proof only in the production Node graphs", async () => {
    const { build } = await import("esbuild");
    const here = fileURLToPath(new URL(".", import.meta.url));
    const options = {
      absWorkingDir: here,
      bundle: true,
      write: false,
      metafile: true as const,
      logLevel: "silent" as const,
      outdir: "out",
    };
    const proof = (files: string[]) => files.some((f) => f.endsWith("/local-control-proof.ts"));
    for (const [entry, format] of [
      ["control-socket.ts", "esm"],
      ["../../desktop/src/main/control-client.ts", "cjs"],
    ] as const) {
      const graph = await build({
        ...options,
        entryPoints: [entry],
        platform: "node",
        target: "node24",
        format,
      });
      expect(proof(Object.keys(graph.metafile.inputs))).toBe(true);
    }
    const preload = await build({
      ...options,
      entryPoints: ["main", "quick", "workspace", "onboarding"].map(
        (name) => `../../desktop/src/preload/${name}.ts`,
      ),
      platform: "node",
      format: "cjs",
      target: "chrome140",
      external: ["electron"],
    });
    expect(proof(Object.keys(preload.metafile.inputs))).toBe(false);
    const browser = await build({
      ...options,
      entryPoints: [
        "@ocw/contracts",
        "../../desktop/src/renderer/onboarding/onboarding.ts",
        "../../desktop/src/renderer/onboarding/offline.ts",
      ],
      platform: "browser",
      target: "chrome140",
    });
    expect(proof(Object.keys(browser.metafile.inputs))).toBe(false);
    await expect(
      build({ ...options, entryPoints: ["@ocw/contracts/local-control-proof"], platform: "browser" }),
    ).rejects.toThrow();
  }, 15000);
  it("refuses a plain or wrongly signed status before dispatch and authenticates both clients", async () => {
    const control = credential();
    const owner = { control: () => control };
    const handler = vi.fn(async () => ({ paired: false, connected: false }));
    const server = new ControlSocketServer(path, handler, undefined, owner);
    servers.push(server);
    await server.listen();
    await expect(bare(path, { cmd: "status" })).resolves.toMatchObject({ ok: false });
    const wrong = authenticatedControlRequest({ control: () => ({ ...control, token: credential().token }) });
    await expect(wrong(path, { cmd: "status" })).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
    await expect(desktopRequest(owner)(path, { cmd: "status" })).resolves.toEqual({
      paired: false,
      connected: false,
    });
    await expect(authenticatedControlRequest(owner)(path, { cmd: "status" })).resolves.toMatchObject({
      ok: true,
      result: { paired: false, connected: false },
    });
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

it("distinguishes an absent Windows pipe from an ACL denial or an inconclusive client exit", () => {
  const native = readFileSync(new URL("../native/control/main.c", import.meta.url), "utf8");
  expect(native).toContain("GetLastError() == ERROR_FILE_NOT_FOUND ? 2 : 1");
  expect(native).toContain("if (!trusted(pipe)) return 1;");
  expect(controlClientExitError(2)).toMatchObject({ code: "ENOENT" });
  for (const code of [0, 1, 3, null]) expect(controlClientExitError(code)).not.toHaveProperty("code");
  for (const check of [
    "FILE_FLAG_FIRST_PIPE_INSTANCE",
    "PIPE_REJECT_REMOTE_CLIENTS",
    "SE_DACL_PROTECTED",
    "SE_GROUP_LOGON_ID",
    "GetSecurityInfo",
    "EqualSid(owner, user_sid)",
    "EqualSid(&ace->SidStart, logon_sid)",
  ])
    expect(native).toContain(check);
});

it("keeps the browser sign-in budget and transport slack within both action deadlines", () => {
  const native = readFileSync(new URL("../native/control/main.c", import.meta.url), "utf8");
  const budget = Number(native.match(/#define ACTION_MS (\d+)u/)?.[1]);
  expect(budget).toBeGreaterThanOrEqual(WORK_BROWSER_TIMEOUTS_MS.signin + 30_000);
  expect(LOCAL_CONTROL_ACTION_MS).toBe(budget);
});

it("requires the four reviewed service helpers and refuses a stale source, format drift or changed bytes", async () => {
  type Row = {
    platform: string;
    arch: string;
    base64: string;
    sha256: string;
    sourceSha256: string;
    format: string;
  };
  type Assembly = { version: number; targets: Row[] };
  const build = (await import(new URL("../scripts/build-control.mjs", import.meta.url).href)) as {
    validateControlInputs: (input: unknown) => unknown;
    controlPayload: (
      purpose: "service" | "local" | "desktop",
    ) => Assembly & { sourceSha256: string; purpose: string };
  };
  const service = build.controlPayload("service");
  expect(service.targets.map((t) => `${t.platform}/${t.arch}`)).toEqual([
    "darwin/arm64",
    "darwin/x64",
    "linux/arm64",
    "linux/x64",
  ]);
  const local = build.controlPayload("desktop");
  expect(local.targets).toHaveLength(1);
  expect(verifyControlPayload(local)).toMatchObject({ platform: process.platform, arch: process.arch });
  if (process.platform !== "win32")
    expect(verifyControlPayload(service)).toMatchObject({ platform: process.platform, arch: process.arch });
  else expect(() => verifyControlPayload(service)).toThrow();
  const matrix = { version: 1, targets: service.targets };
  expect(() => build.validateControlInputs(matrix)).not.toThrow();
  const first = matrix.targets[0]!;
  const corrupted = Buffer.from(first.base64, "base64");
  corrupted[4] = 0;
  const replaced = {
    ...first,
    base64: corrupted.toString("base64"),
    sha256: createHash("sha256").update(corrupted).digest("hex"),
  };
  for (const row of [
    replaced,
    { ...first, sourceSha256: "0".repeat(64) },
    { ...first, format: "elf64" },
    { ...first, basename: "ocw-checkout" },
    { ...first, base64: first.base64.slice(4) },
  ]) {
    const bad = { ...matrix, targets: [row, ...matrix.targets.slice(1)] };
    expect(() => build.validateControlInputs(bad)).toThrow();
    expect(() => verifyControlPayload({ ...service, ...bad })).toThrow();
  }
  for (const bad of [
    matrix.targets.slice(1),
    [...matrix.targets].reverse(),
    [first, ...matrix.targets.slice(0, 3)],
  ]) {
    expect(() => build.validateControlInputs({ ...matrix, targets: bad })).toThrow();
    expect(() => verifyControlPayload({ ...service, targets: bad })).toThrow();
  }
  expect(() => verifyControlPayload({ ...service, purpose: "local" })).toThrow();
  expect(() => verifyControlPayload({ ...local, purpose: "service" })).toThrow();
});

describe("guarded control clients", () => {
  const controlCall = toolControlClient("session");
  it("retires a completed tool's cancellation listener before ending the shared connection", async () => {
    const control = credential();
    const observed: AbortSignal[] = [];
    const server = ControlSocketServer.daemon(
      path,
      { control: () => control },
      {
        management: async () => ({ paired: false }),
        tools: async (_req, signal) => {
          observed.push(signal);
          return [];
        },
      },
    );
    servers.push(server);
    await server.listen();
    const scoped = {
      cmd: "sessionToolList" as const,
      session: randomUUID(),
      token: randomBytes(32).toString("hex"),
    };
    await expect(controlCall(path, scoped, 3000)).resolves.toMatchObject({ ok: true, result: [] });
    await expect(bare(path, scoped)).resolves.toEqual({ ok: true, result: [] });
    await server.close();
    expect(observed.map((signal) => signal.aborted)).toEqual([false, false]);
  });
  it("defines only the seven scoped MCP requests independently of management", () => {
    expect(ToolRequestSchema.options.map((option) => option.shape.cmd.value).sort()).toEqual([
      "browserCall",
      "connectorToolCall",
      "connectorToolList",
      "sessionToolCall",
      "sessionToolList",
      "workspaceToolCall",
      "workspaceToolList",
    ]);
    expect(ToolRequestSchema.safeParse({ cmd: "unsupported" }).success).toBe(false);
  });
  if (process.platform !== "win32") {
    it("denies a client whose claimed peer lacks the kernel witness before forwarding shim tokens", async () => {
      let contacted = false;
      const impostor = createServer((socket) => {
        contacted = true;
        socket.end('{"ok":true}\n');
      });
      await new Promise<void>((resolve) => impostor.listen(path, resolve));
      try {
        chmodSync(path, 0o600);
        const req = {
          cmd: "sessionToolList" as const,
          session: randomUUID(),
          token: randomBytes(32).toString("hex"),
        };
        await expect(controlCall(path, req, 1000, undefined)).rejects.toThrow();
        await expect(controlRequest(path, { cmd: "status" })).rejects.toThrow();
        expect(contacted).toBe(false);
      } finally {
        await new Promise<void>((resolve) => impostor.close(() => resolve()));
      }
    });
    it("cancels a scoped call when the client disconnects", async () => {
      const began = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<void>();
      const server = new ControlSocketServer(path, async (_, signal) => {
        began.resolve();
        signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
        await stopped.promise;
      });
      servers.push(server);
      await server.listen();
      const controller = new AbortController();
      const call = controlCall(
        path,
        { cmd: "sessionToolList", session: randomUUID(), token: randomBytes(32).toString("hex") },
        2000,
        controller.signal,
      );
      await began.promise;
      controller.abort();
      await expect(call).rejects.toThrow("cancelled");
      await stopped.promise;
    });
  }
});
if (process.platform !== "win32")
  describe("explicit isolated worker", () => {
    it("serves only skill calls and cannot obtain or replace the daemon owner", async () => {
      const handler = vi.fn(async () => ["skill_read"]);
      const worker = ControlSocketServer.folderWorker(path, handler);
      servers.push(worker);
      await worker.listen();
      const scoped = { session: randomUUID(), token: randomBytes(32).toString("hex") };
      const calls = [
        { cmd: "status" },
        { cmd: "listProjects" },
        { cmd: "shutdown" },
        { cmd: "reloadAccounts" },
        { cmd: "sessionToolCall", ...scoped, tool: "rename", args: { title: "title" } },
      ] as const;
      for (const req of calls) expect((await bare(path, req)).ok).toBe(false);
      expect(handler).not.toHaveBeenCalled();
      expect((await bare(path, { cmd: "sessionToolList", ...scoped })).result).toEqual(["skill_read"]);
      expect((await bare(path, { cmd: "sessionToolCall", ...scoped, tool: "skill_read", args: {} })).ok).toBe(
        true,
      );
      await expect(owner("daemon").server.listen()).rejects.toThrow();
      await worker.close();
      const daemon = owner("daemon").server;
      await daemon.listen();
      await expect(worker.listen()).rejects.toThrow();
      await worker.close();
      expect(await controlRequest(path, { cmd: "status" })).toMatchObject({
        ok: true,
        result: { owner: "daemon" },
      });
    });
  });

describe("installation control ownership", () => {
  it("returns a correlated refusal for an oversized response and stays usable", async () => {
    let first = true;
    const server = new ControlSocketServer(path, async () => {
      if (!first) return "ready";
      first = false;
      return "a".repeat(4 * 1024 * 1024);
    });
    servers.push(server);
    await server.listen();
    await expect(bare(path, { id: 1, ...list() })).resolves.toMatchObject({
      ok: false,
      id: 1,
      error: "response too large",
    });
    await expect(bare(path, { id: 2, ...list() })).resolves.toMatchObject({
      ok: true,
      id: 2,
      result: "ready",
    });
  });
  it("admits exactly one simultaneous listener and a losing close cannot unlink it", async () => {
    const choices = [owner("one"), owner("two")];
    const results = await Promise.allSettled(choices.map((c) => c.server.listen()));
    const winner = results.findIndex((r) => r.status === "fulfilled");
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await choices[1 - winner]?.server.close();
    expect(await controlRequest(path, { cmd: "status" })).toEqual({
      ok: true,
      id: expect.any(String),
      instanceId: expect.any(String),
      result: { owner: winner === 0 ? "one" : "two" },
    });
    expect(choices[1 - winner]?.handler).not.toHaveBeenCalled();
    await choices[winner]?.server.close();
    const next = owner("next");
    await next.server.listen();
    await choices[winner]?.server.close();
    expect(await controlRequest(path, { cmd: "status" })).toMatchObject({
      ok: true,
      result: { owner: "next" },
    });
  });
  it("rejects a second owner after bind and preserves the original listener", async () => {
    const first = owner("first");
    await first.server.listen();
    const rival = owner("rival");
    await expect(rival.server.listen()).rejects.toThrow();
    await rival.server.close();
    expect(await controlRequest(path, { cmd: "status" })).toMatchObject({
      ok: true,
      result: { owner: "first" },
    });
    expect(rival.handler).not.toHaveBeenCalled();
  });
  it("refuses invalid or oversized frames before reaching the handler", async () => {
    const first = owner("first");
    await first.server.listen();
    for (const payload of [
      Buffer.from([0xff, 10]),
      Buffer.from("{bad}\n"),
      Buffer.alloc(1024 * 1024 + 1, 0x20),
    ]) {
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection(path, () => socket.write(payload));
        socket.once("data", () => socket.destroy());
        socket.once("error", () => socket.destroy());
        socket.once("close", () => resolve());
        socket.setTimeout(2500, () => {
          socket.destroy();
          reject(new Error("unbounded request"));
        });
      });
    }
    expect(first.handler).not.toHaveBeenCalled();
    expect((await controlRequest(path, { cmd: "status" })).ok).toBe(true);
  });
});

describe.runIf(process.platform !== "win32")("Unix endpoint identity", () => {
  it("treats a substitute hard link as untrusted, never as a missing daemon", async () => {
    const foreign = createServer();
    await new Promise<void>((resolve) => foreign.listen(path, resolve));
    try {
      chmodSync(path, 0o600);
      linkSync(path, join(home, "different-name"));
      await expect(controlRequest(path, { cmd: "status" })).rejects.toThrow("runtime unreachable");
    } finally {
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });
  it("refuses a directory under an unprotected, writable parent", async () => {
    const writable = join(home, "w");
    const install = join(writable, "i");
    mkdirSync(install, { recursive: true, mode: 0o700 });
    chmodSync(writable, 0o777);
    expect(Buffer.byteLength(controlSocketPath(install))).toBeLessThanOrEqual(103);
    const child = owner("unsafe", controlSocketPath(install));
    await expect(child.server.listen()).rejects.toThrow();
  });
  it("keeps a killed listener's generation until the original writer drops its inherited kernel lease", async () => {
    const builder = await import(new URL("../scripts/build-control.mjs", import.meta.url).href);
    const target = verifyControlPayload(builder.controlPayload("local"));
    const binary = join(home, target.basename);
    writeFileSync(binary, Buffer.from(target.base64, "base64"), { mode: 0o500, flag: "wx" });
    const fd = openSync(home, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
    const child = spawn(binary, ["owner", "runtime.sock"], {
      env: {},
      stdio: ["pipe", "pipe", "ignore", fd],
    });
    const ended = once(child, "close");
    const read = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    try {
      expect((await read.next()).value).toBe(
        `OCW_CONTROL_V1:${target.platform}:${target.arch}:${target.sourceSha256}`,
      );
      child.stdin!.write("L\n");
      expect((await read.next()).value).toBe("READY");
      const first = lstatSync(path, { bigint: true });
      child.kill("SIGKILL");
      await ended;
      await expect(owner("early").server.listen()).rejects.toThrow();
      expect(lstatSync(path, { bigint: true }).ino).toBe(first.ino);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await ended;
      closeSync(fd);
    }
    const successor = owner("resumed");
    await successor.server.listen();
    expect(await controlRequest(path, { cmd: "status" })).toMatchObject({
      ok: true,
      result: { owner: "resumed" },
    });
    await successor.server.close();
    expect(existsSync(path)).toBe(false);
  });
  describe("a crash followed by a restart that renumbered the disks (ADR-0199)", () => {
    /** The two names a killed owner leaves, the second one with the number the disk had then. */
    async function leftover(alive = false) {
      const bound = join(home, "stale.sock");
      const foreign = createServer((s) => s.end());
      await new Promise<void>((resolve) => foreign.listen(bound, resolve));
      chmodSync(bound, 0o600);
      renameSync(bound, path);
      const { dev, ino } = lstatSync(path, { bigint: true });
      const witness = join(home, `.ocw-control-v1-${(dev + 1n).toString(16)}-${ino.toString(16)}`);
      linkSync(path, witness);
      const close = () => new Promise<void>((resolve) => foreign.close(() => resolve()));
      if (!alive) await close();
      return { witness, ino, close };
    }
    it("starts by itself and removes its own leftover", async () => {
      const { witness } = await leftover();
      const next = owner("next");
      await next.server.listen();
      expect(existsSync(witness)).toBe(false);
      expect(await controlRequest(path, { cmd: "status" })).toMatchObject({
        ok: true,
        result: { owner: "next" },
      });
      expect(readdirSync(home).filter((name) => name.startsWith(".ocw-control-v1-"))).toHaveLength(1);
      await next.server.close();
      expect(readdirSync(home).filter((name) => /ocw-control|runtime/.test(name))).toEqual([]);
    });
    it("tells a client that the runtime is not running, without touching anything", async () => {
      const { witness } = await leftover();
      await expect(controlRequest(path, { cmd: "status" })).rejects.toMatchObject({ code: "ECONNREFUSED" });
      expect(existsSync(witness)).toBe(true);
      expect(existsSync(path)).toBe(true);
    });
    it("neither takes nor talks to a socket somebody listens on", async () => {
      const { witness, ino, close } = await leftover(true);
      try {
        await expect(owner("rival").server.listen()).rejects.toThrow();
        await expect(controlRequest(path, { cmd: "status" })).rejects.toThrow("runtime unreachable");
        expect(existsSync(witness)).toBe(true);
        expect(lstatSync(path, { bigint: true }).ino).toBe(ino);
      } finally {
        await close();
      }
    });
    it.each(["third name", "other socket", "open mode"])("leaves a pair with %s alone", async (kind) => {
      const { witness, ino } = await leftover();
      if (kind === "third name") linkSync(path, join(home, "third"));
      if (kind === "open mode") chmodSync(path, 0o660);
      if (kind === "other socket") {
        rmSync(witness);
        const other = createServer();
        const bound = join(home, "other.sock");
        await new Promise<void>((resolve) => other.listen(bound, resolve));
        chmodSync(bound, 0o600);
        renameSync(bound, witness);
        await new Promise<void>((resolve) => other.close(() => resolve()));
      }
      await expect(owner("rival").server.listen()).rejects.toThrow();
      await expect(controlRequest(path, { cmd: "status" })).rejects.toThrow("runtime unreachable");
      expect(lstatSync(path, { bigint: true }).ino).toBe(ino);
      expect(existsSync(witness)).toBe(true);
    });
  });
  it("ignores a failed probe when there is no matching private link", async () => {
    const orphan = join(home, "stale.sock");
    const foreign = createServer();
    await new Promise<void>((resolve) => foreign.listen(orphan, resolve));
    chmodSync(orphan, 0o600);
    renameSync(orphan, path);
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
    const before = lstatSync(path, { bigint: true });
    expect(before.nlink).toBe(1n);
    await expect(owner("rival").server.listen()).rejects.toThrow();
    expect(lstatSync(path, { bigint: true }).ino).toBe(before.ino);
  });
  it("expires idle clients while preserving the endpoint for subsequent calls", async () => {
    const active = owner("primary");
    await active.server.listen();
    const silent = createConnection({ path });
    try {
      await once(silent, "close", { signal: AbortSignal.timeout(8000) });
      expect(active.handler).not.toHaveBeenCalled();
      expect(await controlRequest(path, { cmd: "status" })).toMatchObject({
        ok: true,
        result: { owner: "primary" },
      });
    } finally {
      silent.destroy();
    }
  });
  it("does not replace an unknown file, symlink, or live socket", async () => {
    const sentinel = join(home, "sentinel");
    writeFileSync(sentinel, "untouched");
    for (const type of ["file", "link", "live"]) {
      const server = owner(type).server;
      const live = createServer((s) => s.end());
      if (type === "file") writeFileSync(path, "foreign", { mode: 0o600 });
      else if (type === "link") symlinkSync(sentinel, path);
      else await new Promise<void>((resolve, reject) => live.once("error", reject).listen(path, resolve));
      const before = lstatSync(path, { bigint: true });
      try {
        await expect(server.listen()).rejects.toThrow();
        await server.close();
        expect(lstatSync(path, { bigint: true }).ino).toBe(before.ino);
        expect(readFileSync(sentinel, "utf8")).toBe("untouched");
      } finally {
        if (live.listening) await new Promise<void>((resolve) => live.close(() => resolve()));
        else rmSync(path, { force: true });
      }
    }
  });
  it("refuses unsafe parent permissions and link traversal before binding", async () => {
    const child = join(home, "private"),
      alias = join(home, "alias");
    mkdirSync(child, { mode: 0o700 });
    symlinkSync(child, alias);
    await expect(owner("link", join(alias, "runtime.sock")).server.listen()).rejects.toThrow();
    expect(existsSync(join(child, "runtime.sock"))).toBe(false);
    chmodSync(home, 0o755);
    await expect(owner("unsafe").server.listen()).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
  });
  it("leaves an entry substituted after bind untouched on shutdown", async () => {
    const { server } = owner("primary");
    await server.listen();
    const original = lstatSync(path);
    expect(original.isSocket()).toBe(true);
    expect(original.uid).toBe(process.getuid?.());
    expect(original.mode & 0o777).toBe(0o600);
    renameSync(path, join(home, "parked"));
    writeFileSync(path, "successor", { mode: 0o600 });
    await server.close();
    expect(readFileSync(path, "utf8")).toBe("successor");
  });
  it("rejects overlong endpoints without creating a truncated socket", async () => {
    const long = join(home, `${"a".repeat(110)}.sock`);
    await expect(owner("long", long).server.listen()).rejects.toThrow();
    expect(existsSync(long)).toBe(false);
  });
});
