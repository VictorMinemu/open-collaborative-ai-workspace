import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type PermissionMode, type SessionEvent, stripImageData } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionBrowserTools } from "../browser/manager.js";
import { SHIM_TOKEN_FILE } from "../browser/shim-token.js";
import {
  ACCOUNT_SWITCH_FAILED_MESSAGE,
  type AccountSignal,
  PROXY_RENEWAL_FAILED_MESSAGE,
  type RuntimeAccount,
  RuntimeError,
  type SessionSkillsDelivery,
} from "../runtime.js";
import { SessionToolRelay } from "../session-tools/relay.js";
import { CLI_MARK } from "../turn-processes.js";
import {
  type AppServerProcess,
  CODEX_APP_SERVER_ARGS,
  CODEX_SLOT_APP_SERVER_ARGS,
  CodexRuntime,
  codexBrowserArgs,
  codexChildEnv,
} from "./codex-runtime.js";
import { parseCodexLogin } from "./detect.js";
import type { ItemStartedNotification } from "./generated/v2/ItemStartedNotification.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";
import type { TurnSteerParams } from "./generated/v2/TurnSteerParams.js";
import type { UserInput } from "./generated/v2/UserInput.js";
import { JsonRpcPeer } from "./jsonrpc.js";
import { CODEX_PROXY_PROVIDER_ID, codexProxyArgs, codexProxyEnv } from "./proxy-args.js";

type Msg = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

/** 07.13.1.1.4 (D-04): the recorded `turn/steer` cases of the synthetic 0.172.0 fixture. */
type SteerCase = "ok" | "no_active_turn" | "turn_mismatch" | "compact";
type SteerLine = { case: SteerCase; dir: "in" | "out"; msg: Msg };
const STEER_FIXTURE: SteerLine[] = readFileSync(
  join(import.meta.dirname, "__fixtures__", "codex-0.172.0.steer.synthetic.rpc.jsonl"),
  "utf8",
)
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Partial<SteerLine>)
  .filter((l): l is SteerLine => !!l.case && !!l.dir && !!l.msg);

/** In-memory stand-in for `codex app-server`, scripted per test. */
class FakeAppServer extends EventEmitter implements AppServerProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly received: Msg[] = [];
  killed: string[] = [];
  /** Forces the sandbox the fake reports on thread/start (null = what the client asked for). */
  sandboxType: string | null = null;
  defaultReviewer = "user";
  /** When the fake sends `thread/settings/updated` for turn/start overrides (A5 is what the fixture shows). */
  settingsUpdates: "none" | "before" | "after" = "none";
  /** Thread settings as the fake currently holds them (thread/start + sticky turn/start overrides). */
  threadSettings: Record<string, unknown> = {};
  compactError = false;
  /** An error `thread/resume` answers with (the recorded no-rollout case), null = it resumes. */
  resumeError: { code: number; message: string } | null = null;
  /** The thread id `thread/start` reports. */
  startedThreadId = "thread-1";
  /** 07.13.1.1.4: which recorded `turn/steer` answer the fake gives (a fixture case). */
  steerCase: SteerCase = "ok";
  /** The `turn/steer` answer and `turn/completed` leave in one stdout chunk (the race of D-04). */
  steerRace = false;
  /** `turn/steer` requests wait for `answerSteers()` (the turn may complete first). */
  holdSteers = false;
  private readonly heldSteers: Msg[] = [];
  private nextServerId = 1000;
  private readonly waiters = new Map<number, (m: Msg) => void>();
  onTurnStart: (params: Record<string, unknown>) => void = () => undefined;

  /** The arguments the runtime spawned it with (07.18-19 R1.7). */
  args: readonly string[] = [];
  constructor(readonly env: Record<string, string | undefined>) {
    super();
    let buf = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (c: string) => {
      buf += c;
      let i = buf.indexOf("\n");
      while (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line) this.handle(JSON.parse(line) as Msg);
        i = buf.indexOf("\n");
      }
    });
  }

  send(m: Msg): void {
    this.stdout.write(`${JSON.stringify(m)}\n`);
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params: params as Record<string, unknown> });
  }

  request(method: string, params: unknown): Promise<Msg> {
    const id = this.nextServerId++;
    return new Promise((resolve) => {
      this.waiters.set(id, resolve);
      this.send({ id, method, params: params as Record<string, unknown> });
    });
  }

  sendSettings(over: Record<string, unknown> = {}): void {
    this.notify("thread/settings/updated", {
      threadId: "thread-1",
      threadSettings: {
        cwd: "/abs/cwd",
        modelProvider: "openai",
        summary: null,
        ...this.threadSettings,
        ...over,
      },
    });
  }

  completeTurn(): void {
    this.notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", error: null, items: [] },
    });
  }

  /** Answers the held `turn/steer` requests with the current `steerCase`. */
  answerSteers(): void {
    for (const m of this.heldSteers.splice(0)) this.answerSteer(m);
  }

  /** The fixture's server lines of `steerCase` (the response re-keyed to the request id), in one chunk. */
  private answerSteer(m: Msg): void {
    const lines = STEER_FIXTURE.filter((l) => l.case === this.steerCase && l.dir === "in").map((l) =>
      l.msg.id !== undefined ? { ...l.msg, id: m.id } : l.msg,
    );
    if (this.steerRace)
      lines.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed", error: null, items: [] } },
      });
    this.stdout.write(lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.killed.push(signal);
    this.stdout.end();
    setImmediate(() => this.emit("exit", 0));
  }

  /** Subclasses answer extra methods here (return true when handled). */
  protected handleExtra(_m: Msg): boolean {
    return false;
  }

  private handle(m: Msg): unknown {
    this.received.push(m);
    if (m.id !== undefined && !m.method) {
      this.waiters.get(Number(m.id))?.(m);
      return;
    }
    if (this.handleExtra(m)) return;
    switch (m.method) {
      case "initialize":
        return this.send({
          id: m.id,
          result: { userAgent: "fake", codexHome: "/x", platformFamily: "unix", platformOs: "macos" },
        });
      case "thread/start":
      case "thread/resume": {
        if (m.method === "thread/resume" && this.resumeError)
          return this.send({ id: m.id, error: this.resumeError });
        const sandbox = this.sandboxType ?? SANDBOX_TYPES[String(m.params?.sandbox)] ?? "workspaceWrite";
        this.threadSettings = {
          model: (m.params?.model as string | undefined) ?? "gpt-test",
          effort: "medium",
          serviceTier: "default",
          approvalPolicy: m.params?.approvalPolicy,
          approvalsReviewer: m.params?.approvalsReviewer ?? this.defaultReviewer,
          sandboxPolicy:
            sandbox === "workspaceWrite"
              ? {
                  type: sandbox,
                  networkAccess: false,
                  writableRoots: [m.params?.cwd],
                  excludeTmpdirEnvVar: false,
                  excludeSlashTmp: false,
                }
              : sandbox === "readOnly"
                ? { type: sandbox, networkAccess: false }
                : { type: sandbox },
        };
        return this.send({
          id: m.id,
          result: {
            thread: { id: m.method === "thread/start" ? this.startedThreadId : "thread-1" },
            model: this.threadSettings.model,
            serviceTier: "default",
            reasoningEffort: "medium",
            approvalPolicy: this.threadSettings.approvalPolicy,
            approvalsReviewer: this.threadSettings.approvalsReviewer,
            sandbox: this.threadSettings.sandboxPolicy,
          },
        });
      }
      case "turn/start": {
        const p = m.params ?? {};
        for (const k of [
          "model",
          "effort",
          "serviceTier",
          "approvalPolicy",
          "approvalsReviewer",
          "sandboxPolicy",
        ])
          if (p[k] !== undefined && p[k] !== null) this.threadSettings[k] = p[k];
        if (this.settingsUpdates === "before") this.sendSettings();
        this.send({
          id: m.id,
          result: { turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
        });
        if (this.settingsUpdates === "after") this.sendSettings();
        this.notify("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
        return this.onTurnStart(p);
      }
      case "thread/compact/start":
        if (this.compactError)
          return this.send({ id: m.id, error: { code: -32000, message: "cannot compact" } });
        return this.send({ id: m.id, result: {} });
      case "turn/interrupt":
        this.send({ id: m.id, result: {} });
        return this.notify("turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "interrupted", error: null, items: [] },
        });
      case "turn/steer":
        if (this.holdSteers) return this.heldSteers.push(m);
        return this.answerSteer(m);
      default:
        if (m.id !== undefined) this.send({ id: m.id, result: {} });
    }
  }
}

const SANDBOX_TYPES: Record<string, string> = {
  "read-only": "readOnly",
  "workspace-write": "workspaceWrite",
  "danger-full-access": "dangerFullAccess",
};

/** The mark that everything below a CLI inherits (ADR-0207). */
const MARK = { [CLI_MARK]: expect.any(String) as string };
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));
/** One completed turn: Codex has written the thread's rollout, so a later wake-up resumes the thread (not a new one). */
async function ranTurn(runtime: CodexRuntime, sessionId: string, server: FakeAppServer | undefined) {
  await runtime.prompt(sessionId, { promptId: `first-${sessionId}`, text: "first" });
  await wait();
  server!.completeTurn();
  await wait();
}
const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

function setup(
  opts: {
    approvalTimeoutMs?: number;
    allowFullAccess?: () => boolean;
    prepare?: (server: FakeAppServer) => void;
  } = {},
) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-rt-")));
  const servers: FakeAppServer[] = [];
  const events: SessionEvent[] = [];
  const runtime = new CodexRuntime({
    codexPath: "/usr/local/bin/codex",
    ...(opts.allowFullAccess ? { allowFullAccess: opts.allowFullAccess } : {}),
    ...(opts.approvalTimeoutMs ? { approvalTimeoutMs: opts.approvalTimeoutMs } : {}),
    spawnAppServer: ({ env }) => {
      const s = new FakeAppServer(env);
      opts.prepare?.(s);
      servers.push(s);
      return s;
    },
  });
  const start = async (permissionMode: PermissionMode = "default") => {
    await runtime.start({ sessionId: "s1", cwd, permissionMode }, (e) => events.push(e));
    return servers[0] as FakeAppServer;
  };
  return { cwd, runtime, events, start, servers };
}

describe("CodexRuntime — handshake, sandbox and billing", () => {
  it("initializes and starts a Supervised thread: read-only sandbox, untrusted approvals, user reviewer", async () => {
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    process.env.OCW_DEVICE_TOKEN = "device-secret";
    const { start, events, cwd } = setup();
    const server = await start();
    expect(server.received.map((m) => m.method)).toEqual(["initialize", "initialized", "thread/start"]);
    expect(server.received[2]?.params).toMatchObject({
      cwd,
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "read-only",
    });
    expect(server.env.OPENAI_API_KEY).toBeUndefined();
    expect(server.env.OCW_DEVICE_TOKEN).toBeUndefined();
    expect(events).toEqual([
      {
        type: "session.started",
        runtime: "codex",
        runtimeSessionId: "thread-1",
        model: "gpt-test",
        permissionMode: "default",
      },
      {
        type: "session.settings",
        model: "gpt-test",
        effort: "medium",
        serviceTier: "default",
        fastMode: false,
        permissionMode: "default",
      },
      { type: "session.state", status: "idle" },
    ]);
  });

  it("starts acceptEdits on a workspace-write, on-request thread", async () => {
    const { start } = setup();
    const server = await start("acceptEdits");
    expect(server.received[2]?.params).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    });
  });

  it("resumes a plan thread by id in the converted project's new working directory", async () => {
    const { runtime, cwd, servers } = setup();
    const converted = join(cwd, "converted-project");
    mkdirSync(converted);
    await runtime.start(
      { sessionId: "s2", cwd: converted, permissionMode: "plan", resumeRuntimeSessionId: "thread-old" },
      () => undefined,
    );
    const req = servers[0]?.received.find((m) => m.method === "thread/resume");
    expect(req?.params).toMatchObject({
      threadId: "thread-old",
      cwd: converted,
      sandbox: "read-only",
      approvalPolicy: "on-request",
    });
  });

  describe("a resumed thread that never wrote a rollout", () => {
    const fixture = readFileSync(
      join(import.meta.dirname, "__fixtures__", "codex-0.172.0.resume-no-rollout.synthetic.rpc.jsonl"),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { dir?: "in" | "out"; msg?: Msg; freshThreadId?: string });
    const recorded = fixture.find((l) => l.dir === "in" && l.msg?.error)?.msg?.error as {
      code: number;
      message: string;
    };
    const freshThreadId = fixture[0]?.freshThreadId as string;

    it("starts a fresh thread on the same app-server and reports its id like a start", async () => {
      const { runtime, cwd, servers } = setup({
        prepare: (s) => {
          s.resumeError = recorded;
          s.startedThreadId = freshThreadId;
        },
      });
      const events: SessionEvent[] = [];
      await runtime.start(
        { sessionId: "s-nr", cwd, permissionMode: "plan", resumeRuntimeSessionId: "thread-old" },
        (e) => events.push(e),
      );
      expect(servers).toHaveLength(1);
      expect(servers[0]?.received.map((m) => m.method)).toEqual([
        "initialize",
        "initialized",
        "thread/resume",
        "thread/start",
      ]);
      const start = servers[0]?.received.find((m) => m.method === "thread/start");
      expect(start?.params).toMatchObject({ cwd, sandbox: "read-only", approvalPolicy: "on-request" });
      expect(start?.params?.threadId).toBeUndefined();
      expect(events[0]).toMatchObject({ type: "session.started", runtimeSessionId: freshThreadId });
      expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
      expect(servers[0]?.killed).toEqual([]);
    });

    it("still fails on any other resume error, without a fresh thread", async () => {
      const { runtime, cwd, servers } = setup({
        prepare: (s) => {
          s.resumeError = { code: -32600, message: "thread is already loaded by another client" };
        },
      });
      await expect(
        runtime.start(
          { sessionId: "s-nr2", cwd, permissionMode: "plan", resumeRuntimeSessionId: "thread-old" },
          () => undefined,
        ),
      ).rejects.toThrow(/codex app-server failed to start/);
      expect(servers[0]?.received.map((m) => m.method)).not.toContain("thread/start");
    });
  });

  it("fails closed when Codex reports a danger-full-access sandbox", async () => {
    const { runtime, cwd } = setup();
    const r = new CodexRuntime({
      spawnAppServer: ({ env }) => {
        const s = new FakeAppServer(env);
        s.sandboxType = "dangerFullAccess";
        return s;
      },
    });
    await expect(
      r.start({ sessionId: "s3", cwd, permissionMode: "default" }, () => undefined),
    ).rejects.toBeInstanceOf(RuntimeError);
    expect(runtime).toBeDefined();
  });

  it("rejects bypass-style permission modes", async () => {
    const { runtime, cwd } = setup();
    await expect(
      runtime.start(
        { sessionId: "s4", cwd, permissionMode: "bypassPermissions" as PermissionMode },
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(RuntimeError);
  });

  it("refuses platform modes outside its capabilities (fullAccess) before spawning anything", async () => {
    const { runtime, cwd, servers } = setup();
    for (const mode of ["fullAccess"] as const) {
      await expect(
        runtime.start({ sessionId: `s5-${mode}`, cwd, permissionMode: mode }, () => undefined),
      ).rejects.toMatchObject({ code: "permission_mode_rejected" });
    }
    expect(servers).toHaveLength(0);
  });

  it("keeps OPENAI_API_KEY only with useApiKey", () => {
    process.env.OPENAI_API_KEY = "k";
    expect(codexChildEnv(process.env).OPENAI_API_KEY).toBeUndefined();
    expect(codexChildEnv(process.env, true).OPENAI_API_KEY).toBe("k");
  });

  it("parses `codex login status`", () => {
    expect(parseCodexLogin("Logged in using ChatGPT")).toBe("chatgpt");
    expect(parseCodexLogin("Logged in using an API key - sk-***")).toBe("apikey");
    expect(parseCodexLogin("Not logged in")).toBeNull();
  });
});

describe("CodexRuntime — a codex binary that cannot be spawned (07.11 review ME-07)", () => {
  it("a spawn error (not executable) fails the start with runtime_unavailable instead of crashing the daemon", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-spawn-")));
    const codexPath = join(dir, "codex");
    writeFileSync(codexPath, "not a program", { mode: 0o644 });
    const runtime = new CodexRuntime({ codexPath });
    const err = await runtime
      .start({ sessionId: "s1", cwd: dir, permissionMode: "default" }, () => undefined)
      .then(
        () => null,
        (e: unknown) => e as RuntimeError,
      );
    expect(err).toMatchObject({ code: "runtime_unavailable" });
    expect(err?.message).not.toContain(dir);
  });

  it("a binary gone since it was found (an update relinked it) is refused before spawning", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-spawn-")));
    const runtime = new CodexRuntime({ codexPath: join(dir, "missing", "codex") });
    await expect(
      runtime.start({ sessionId: "s1", cwd: dir, permissionMode: "default" }, () => undefined),
    ).rejects.toMatchObject({ code: "runtime_unavailable" });
  });
});

describe("CodexRuntime — turns and approvals", () => {
  it("maps a turn with a command approval answered from approval.resolve", async () => {
    const { start, runtime, events, cwd } = setup();
    const server = await start();
    let approvalResponse: Promise<Msg> | null = null;
    server.onTurnStart = () => {
      const item = {
        type: "commandExecution",
        id: "c1",
        source: "agent",
        command: "pnpm test",
        cwd,
        status: "inProgress",
        commandActions: [],
        aggregatedOutput: null,
        exitCode: null,
      };
      server.notify("item/started", { item, threadId: "thread-1", turnId: "turn-1", startedAtMs: 0 });
      approvalResponse = server.request("item/commandExecution/requestApproval", {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "c1",
        command: "pnpm test",
        cwd,
        reason: "run tests",
      });
    };
    await runtime.prompt("s1", { promptId: "p1", text: "run the tests" });
    await wait(20);
    const req = events.find((e) => e.type === "approval.requested") as Extract<
      SessionEvent,
      { type: "approval.requested" }
    >;
    expect(req).toMatchObject({ tool: "Bash", summary: "run tests\n$ pnpm test" });
    expect(runtime.resolveApproval("s1", req.approvalId, "session")).toBe(true);
    const resp = await (approvalResponse as unknown as Promise<Msg>);
    expect(resp.result).toEqual({ decision: "accept" });
    expect(events).toContainEqual({
      type: "approval.resolved",
      approvalId: req.approvalId,
      decision: "once",
    });

    server.notify("item/completed", {
      item: {
        type: "commandExecution",
        id: "c1",
        source: "agent",
        command: "pnpm test",
        status: "completed",
        aggregatedOutput: "ok\n",
        exitCode: 0,
      },
      threadId: "thread-1",
      turnId: "turn-1",
      completedAtMs: 1,
    });
    server.notify("item/completed", {
      item: { type: "agentMessage", id: "m1", text: "Tests pass." },
      threadId: "thread-1",
      turnId: "turn-1",
      completedAtMs: 2,
    });
    server.notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", error: null, items: [] },
    });
    await wait(20);

    const turnStart = server.received.find((m) => m.method === "turn/start");
    expect(turnStart?.params).toMatchObject({
      threadId: "thread-1",
      input: [{ type: "text", text: "run the tests" }],
    });
    const flow = events.map((e) => e.type);
    expect(flow).toEqual([
      "session.started",
      "session.settings",
      "session.state",
      "prompt.started",
      "session.state",
      "command.started",
      "approval.requested",
      "session.state",
      "approval.resolved",
      "session.state",
      "command.output",
      "command.completed",
      "assistant.message",
      "prompt.completed",
      "session.state",
    ]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("Codex rejects reuse after revoke and stale reconnect", async () => {
    const { events, runtime, start, servers, cwd } = setup({ approvalTimeoutMs: 300 });
    const ask = async (server: FakeAppServer, method = "item/commandExecution/requestApproval") => {
      const before = events.length;
      const response = server.request(method, {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "synthetic",
        command: "pnpm test",
        cwd,
      });
      await wait();
      const request = events.slice(before).find((e) => e.type === "approval.requested");
      expect(request).toBeDefined();
      return { id: request!.approvalId, response };
    };
    const firstServer = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "Synthetic turn" });
    const first = await ask(firstServer);
    expect(runtime.resolveApproval("s1", first.id, "session")).toBe(true);
    expect((await first.response).result).toEqual({ decision: "accept" });
    expect(events).toContainEqual({ type: "approval.resolved", approvalId: first.id, decision: "once" });
    const repeat = await ask(firstServer);
    expect(runtime.resolveApproval("s1", first.id, "once")).toBe(false);
    expect(runtime.resolveApproval("s2", repeat.id, "once")).toBe(false);
    expect(runtime.resolveApproval("s1", repeat.id, "once")).toBe(true);
    expect((await repeat.response).result).toEqual({ decision: "accept" });
    const other = await ask(firstServer, "item/fileChange/requestApproval");
    expect(runtime.resolveApproval("s1", other.id, "session")).toBe(true);
    expect((await other.response).result).toEqual({ decision: "accept" });
    const withdrawn = await ask(firstServer);
    expect(runtime.resolveApproval("s1", withdrawn.id, "deny", "Withdrawn")).toBe(true);
    expect((await withdrawn.response).result).toEqual({ decision: "decline" });
    const timedOut = await ask(firstServer);
    expect((await timedOut.response).result).toEqual({ decision: "decline" });
    expect(events).toContainEqual({
      type: "approval.resolved",
      approvalId: timedOut.id,
      decision: "expired",
    });
    await runtime.stop("s1");
    expect(firstServer.killed).toContain("SIGTERM");
    await start();
    await runtime.prompt("s1", { promptId: "p2", text: "Fresh turn" });
    const fresh = await ask(servers.at(-1)!);
    expect(runtime.resolveApproval("s1", timedOut.id, "once")).toBe(false);
    expect(runtime.resolveApproval("s1", fresh.id, "once")).toBe(true);
    expect((await fresh.response).result).toEqual({ decision: "accept" });
    await runtime.stop("s1");
  });

  // ADR-0200. The real CLI: scripts/probe-resume-approvals.ts.
  it("asks again in a resumed thread for what was allowed for the session", async () => {
    const { events, runtime, start, servers, cwd } = setup();
    const ask = async (server: FakeAppServer) => {
      const before = events.length;
      const response = server.request("item/commandExecution/requestApproval", {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "synthetic",
        command: "pnpm test",
        cwd,
        proposedExecpolicyAmendment: ["pnpm", "test"],
      });
      await wait();
      const request = events.slice(before).find((e) => e.type === "approval.requested");
      if (request?.type !== "approval.requested") throw new Error("nobody was asked");
      expect(runtime.resolveApproval("s1", request.approvalId, "session")).toBe(true);
      return (await response).result;
    };
    const first = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "Synthetic turn" });
    // Never `acceptForSession` nor an amendment that Codex would write to its own rules.
    expect(await ask(first)).toEqual({ decision: "accept" });
    await runtime.stop("s1");
    await runtime.start(
      { sessionId: "s1", cwd, permissionMode: "default", resumeRuntimeSessionId: "thread-1" },
      (e) => events.push(e),
    );
    const resumed = servers.at(-1)!;
    expect(resumed.received.find((m) => m.method === "thread/resume")?.params).toMatchObject({
      threadId: "thread-1",
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "read-only",
    });
    await runtime.prompt("s1", { promptId: "p2", text: "Go on" });
    expect(await ask(resumed)).toEqual({ decision: "accept" });
    await runtime.stop("s1");
  });

  it("asks for normal approval to process a Word upload only in the session directory", async ({
    onTestFinished,
  }) => {
    const { start, runtime, cwd, events } = setup();
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    const server = await start();
    mkdirSync(join(cwd, ".ocw/uploads"), { recursive: true });
    writeFileSync(join(cwd, ".ocw/uploads/draft.docx"), "");
    const params = {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "doc",
      command: "unzip -p .ocw/uploads/draft.docx word/document.xml",
      cwd,
    };
    const method = "item/commandExecution/requestApproval";
    const response = server.request(method, params);
    await vi.waitFor(() => expect(events.some((e) => e.type === "approval.requested")).toBe(true));
    const request = events.find((e) => e.type === "approval.requested");
    if (request?.type !== "approval.requested") throw new Error("Missing approval");
    runtime.resolveApproval("s1", request.approvalId, "once");
    expect((await response).result).toEqual({ decision: "accept" });
    expect((await server.request(method, { ...params, cwd: tmpdir() })).result).toEqual({
      decision: "decline",
    });
  });

  it("declines commands that touch secrets without asking", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    let response: Promise<Msg> | null = null;
    server.onTurnStart = () => {
      response = server.request("item/commandExecution/requestApproval", {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "c2",
        command: "cat .env",
      });
    };
    await runtime.prompt("s1", { promptId: "p1", text: "x" });
    await wait(20);
    expect((await (response as unknown as Promise<Msg>)).result).toEqual({ decision: "decline" });
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
  });

  it("answers unsupported server requests with a JSON-RPC error", async () => {
    const { start } = setup();
    const server = await start();
    // 07.13 (PD-08): `item/tool/requestUserInput` is answered now (empty for any server but ours); others still fail.
    const resp = await server.request("item/tool/call", {});
    expect(resp.error).toMatchObject({ code: -32601 });
    const question = await server.request("item/tool/requestUserInput", {});
    expect(question.result).toEqual({ answers: {} });
  });

  it("interrupts the running turn via turn/interrupt", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "long" });
    await wait(10);
    await runtime.interrupt("s1");
    await wait(10);
    expect(server.received.find((m) => m.method === "turn/interrupt")?.params).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({
      promptId: "p1",
      interrupted: true,
    });
  });

  it("steers the running turn and queues otherwise", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    await runtime.steer("s1", { promptId: "p1", text: "first" }); // nothing running -> normal prompt
    await wait(10);
    await runtime.steer("s1", { promptId: "p2", text: "also do this" });
    await wait(10);
    // The request is exactly the fixture's (07.13.1.1.4 D-04): clientUserMessageId names the platform prompt.
    expect(server.received.find((m) => m.method === "turn/steer")?.params).toStrictEqual(
      STEER_FIXTURE.find((l) => l.case === "ok" && l.dir === "out")?.msg.params,
    );
    server.notify("thread/tokenUsage/updated", {
      threadId: "thread-1",
      turnId: "turn-1",
      tokenUsage: {
        last: { inputTokens: 12, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 5 },
        modelContextWindow: null,
      },
    });
    server.completeTurn();
    await wait(10);
    const turn = events.filter((e) => e.type.startsWith("prompt."));
    expect(turn).toEqual([
      { type: "prompt.started", promptId: "p1" },
      { type: "prompt.steered", promptId: "p2", intoPromptId: "p1" },
      {
        type: "prompt.completed",
        promptId: "p1",
        usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 2, cacheCreationInputTokens: 0 },
      },
      { type: "prompt.completed", promptId: "p2", usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
    expect(runtime.activeTurns()).toBe(0);
  });

  const promptIds = (events: SessionEvent[], type: SessionEvent["type"]) =>
    events.filter((e) => e.type === type).map((e) => (e as { promptId: string }).promptId);

  for (const steerCase of ["no_active_turn", "turn_mismatch", "compact"] as const) {
    it(`a refused steer (${steerCase}) runs as the next turn, never lost and never an error (D-04)`, async () => {
      const { start, runtime, events } = setup();
      const server = await start();
      server.steerCase = steerCase;
      await runtime.prompt("s1", { promptId: "p1", text: "first" });
      await wait(10);
      await runtime.steer("s1", { promptId: "p2", text: "also do this" });
      await wait(10);
      expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
      expect(turnStarts(server)).toHaveLength(1);
      server.completeTurn();
      await wait(10);
      expect(turnStarts(server)[1]?.params).toMatchObject({
        input: [{ type: "text", text: "also do this" }],
      });
      expect(events.filter((e) => e.type.startsWith("prompt.")).map((e) => e.type)).toEqual([
        "prompt.started",
        "prompt.completed",
        "prompt.started",
      ]);
      expect(promptIds(events, "prompt.started")).toEqual(["p1", "p2"]);
      expect(server.received.filter((m) => m.method === "turn/steer")).toHaveLength(1);
      expect(turnStarts(server)).toHaveLength(2);
      expect(events.some((e) => e.type === "session.error")).toBe(false);
    });
  }

  it("a steer answered in the same chunk as turn/completed is confirmed and completed exactly once", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    server.steerRace = true;
    await runtime.prompt("s1", { promptId: "p1", text: "first" });
    await wait(10);
    await runtime.steer("s1", { promptId: "p2", text: "also do this" });
    await wait(10);
    expect(events.filter((e) => e.type === "prompt.steered")).toEqual([
      { type: "prompt.steered", promptId: "p2", intoPromptId: "p1" },
    ]);
    expect(promptIds(events, "prompt.completed")).toEqual(["p1", "p2"]);
    expect(promptIds(events, "prompt.started")).toEqual(["p1"]);
    expect(turnStarts(server)).toHaveLength(1);
    expect(runtime.activeTurns()).toBe(0);
  });

  it("a steer request still pending at the turn's end settles when it answers: joined, or the next turn", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    server.holdSteers = true;
    await runtime.prompt("s1", { promptId: "p1", text: "first" });
    await wait(10);
    const joined = runtime.steer("s1", { promptId: "p2", text: "also do this" });
    await wait(10);
    server.completeTurn();
    await wait(10);
    // The turn ended; the steer is still in flight, so the session is not free yet.
    expect(promptIds(events, "prompt.completed")).toEqual(["p1"]);
    expect(runtime.activeTurns()).toBe(1);
    server.answerSteers();
    await joined;
    await wait(10);
    expect(events.filter((e) => e.type === "prompt.steered")).toHaveLength(1);
    expect(promptIds(events, "prompt.completed")).toEqual(["p1", "p2"]);
    expect(runtime.activeTurns()).toBe(0);

    await runtime.prompt("s1", { promptId: "p3", text: "next" });
    await wait(10);
    const late = runtime.steer("s1", { promptId: "p4", text: "too late" });
    await wait(10);
    server.completeTurn();
    await wait(10);
    server.steerCase = "no_active_turn";
    server.answerSteers();
    await late;
    await wait(10);
    expect(events.filter((e) => e.type === "prompt.steered")).toHaveLength(1);
    expect(turnStarts(server).at(-1)?.params).toMatchObject({ input: [{ type: "text", text: "too late" }] });
    expect(promptIds(events, "prompt.started")).toEqual(["p1", "p3", "p4"]);
  });

  it("an interrupted turn ends its joined steers interrupted", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "long" });
    await wait(10);
    await runtime.steer("s1", { promptId: "p2", text: "and this" });
    await wait(10);
    await runtime.interrupt("s1");
    await wait(10);
    expect(events.filter((e) => e.type === "prompt.completed")).toEqual([
      expect.objectContaining({ promptId: "p1", interrupted: true }),
      {
        type: "prompt.completed",
        promptId: "p2",
        usage: { inputTokens: 0, outputTokens: 0 },
        interrupted: true,
      },
    ]);
    expect(server.received.filter((m) => m.method === "turn/start")).toHaveLength(1);
  });

  it("review WR-05: turn/steer has no local timeout, so a slow answer can never make the steer run twice", async () => {
    const request = vi.spyOn(JsonRpcPeer.prototype, "request");
    try {
      const { start, runtime } = setup();
      await start();
      await runtime.prompt("s1", { promptId: "p1", text: "long" });
      await wait(10);
      await runtime.steer("s1", { promptId: "p2", text: "and this" });
      const call = request.mock.calls.find((c) => c[0] === "turn/steer");
      expect(call?.[2]).toBe(0);
    } finally {
      request.mockRestore();
    }
  });

  it("review WR-05: the steered userMessage (clientId) confirms the join before the answer; the answer adds nothing", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    server.holdSteers = true;
    await runtime.prompt("s1", { promptId: "p1", text: "first" });
    await wait(10);
    const steering = runtime.steer("s1", { promptId: "p2", text: "also do this" });
    await wait(10);
    for (const l of STEER_FIXTURE.filter((f) => f.case === "ok" && f.dir === "in" && f.msg.method)) {
      server.send(l.msg);
    }
    await wait(10);
    expect(events.filter((e) => e.type === "prompt.steered")).toEqual([
      { type: "prompt.steered", promptId: "p2", intoPromptId: "p1" },
    ]);
    server.completeTurn();
    await wait(10);
    expect(promptIds(events, "prompt.completed")).toEqual(["p1", "p2"]);
    server.answerSteers();
    await steering;
    await wait(10);
    expect(events.filter((e) => e.type === "prompt.steered")).toHaveLength(1);
    expect(promptIds(events, "prompt.completed")).toEqual(["p1", "p2"]);
    expect(turnStarts(server)).toHaveLength(1);
    expect(runtime.activeTurns()).toBe(0);
  });

  it("review WR-01: an app-server that dies fails its joined steers; one still in flight ends with no event", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "long" });
    await wait(10);
    await runtime.steer("s1", { promptId: "p2", text: "joined" });
    server.holdSteers = true;
    const pending = runtime.steer("s1", { promptId: "p3", text: "in flight" });
    await wait(10);
    server.kill();
    await pending;
    await wait(10);
    expect(events.filter((e) => e.type === "prompt.completed")).toEqual([
      expect.objectContaining({ promptId: "p1", isError: true }),
      { type: "prompt.completed", promptId: "p2", usage: { inputTokens: 0, outputTokens: 0 }, isError: true },
    ]);
    // Never taken: the session's end puts it back in the API's queue (no `prompt.completed`, no re-send here).
    expect(turnStarts(server)).toHaveLength(1);
    expect(events.filter((e) => e.type === "prompt.started").map((e) => e.type)).toHaveLength(1);
    expect(runtime.activeTurns()).toBe(0);
  });

  it("a steer never resolves a pending approval (D-07)", async () => {
    const { start, runtime, events, cwd } = setup();
    const server = await start();
    let answered = false;
    server.onTurnStart = () => {
      void server
        .request("item/commandExecution/requestApproval", {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "c1",
          command: "pnpm test",
          cwd,
          reason: "run tests",
        })
        .then(() => {
          answered = true;
        });
    };
    await runtime.prompt("s1", { promptId: "p1", text: "run the tests" });
    await wait(20);
    await runtime.steer("s1", { promptId: "p2", text: "then lint" });
    await wait(20);
    expect(events.some((e) => e.type === "prompt.steered")).toBe(true);
    expect(events.some((e) => e.type === "approval.resolved")).toBe(false);
    expect(answered).toBe(false);
    const req = events.find((e) => e.type === "approval.requested") as Extract<
      SessionEvent,
      { type: "approval.requested" }
    >;
    expect(runtime.resolveApproval("s1", req.approvalId, "once")).toBe(true);
    await wait(10);
    expect(answered).toBe(true);
  });

  it("stop() kills the app-server and reports completed", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    await runtime.stop("s1");
    expect(server.killed).toContain("SIGTERM");
    expect(events.at(-1)).toEqual({ type: "session.state", status: "completed" });
  });

  it("reports failure when the app-server dies", async () => {
    const { start, events } = setup();
    const server = await start();
    server.stdout.end();
    await wait(10);
    expect(events.slice(-2)).toMatchObject([
      { type: "session.error" },
      { type: "session.state", status: "failed" },
    ]);
  });
});

const settingsEvents = (events: SessionEvent[]) =>
  events.filter(
    (e): e is Extract<SessionEvent, { type: "session.settings" }> => e.type === "session.settings",
  );
const turnStarts = (server: FakeAppServer) => server.received.filter((m) => m.method === "turn/start");

describe("CodexRuntime — settings ride on the next turn/start (D-07, D-14)", () => {
  it("configure() while idle sends nothing; the next turn/start carries the model and the Supervised policy", async () => {
    const { start, runtime, events } = setup();
    const server = await start("default");
    const before = server.received.length;
    await runtime.configure("s1", { model: "gpt-5.5" });
    await wait(10);
    expect(server.received).toHaveLength(before);

    await runtime.prompt("s1", { promptId: "p1", text: "hi" });
    await wait(10);
    expect(turnStarts(server)[0]?.params).toMatchObject({
      model: "gpt-5.5",
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    // No experimental field is ever sent.
    for (const m of server.received) {
      expect(m.params ?? {}).not.toHaveProperty("collaborationMode");
      expect(m.params ?? {}).not.toHaveProperty("permissions");
      expect(m.params ?? {}).not.toHaveProperty("serviceTierForTurn");
      expect(["thread/settings/update", "turn/settings/update"]).not.toContain(m.method);
    }
    // Synthesized from the overrides (the fake sends no thread/settings/updated).
    expect(settingsEvents(events).at(-1)).toEqual({
      type: "session.settings",
      model: "gpt-5.5",
      effort: "medium",
      serviceTier: "default",
      fastMode: false,
      permissionMode: "default",
    });
  });

  it("a change made during a running turn is held and rides on the following turn/start; changes merge, last wins", async () => {
    const { start, runtime } = setup();
    const server = await start("acceptEdits");
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await wait(10);
    const during = server.received.length;
    await runtime.configure("s1", { model: "gpt-5.5", effort: "low" });
    await runtime.configure("s1", { model: "gpt-6", fastMode: true });
    await runtime.prompt("s1", { promptId: "p2", text: "two" }); // queued behind p1
    await wait(10);
    expect(server.received).toHaveLength(during);
    expect(turnStarts(server)[0]?.params).not.toHaveProperty("model");

    server.completeTurn();
    await wait(20);
    expect(turnStarts(server)).toHaveLength(2);
    expect(turnStarts(server)[1]?.params).toMatchObject({
      model: "gpt-6",
      effort: "low",
      serviceTier: "priority",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite" },
    });
  });

  it("emits session.settings once per applied change, from thread/settings/updated when Codex sends it", async () => {
    for (const when of ["before", "after"] as const) {
      const { start, runtime, events } = setup();
      const server = await start("default");
      server.settingsUpdates = when;
      const startCount = settingsEvents(events).length;
      await runtime.configure("s1", { model: "gpt-5.5" });
      await runtime.prompt("s1", { promptId: "p1", text: "hi" });
      await wait(20);
      const after = settingsEvents(events).slice(startCount);
      expect(after, when).toHaveLength(1);
      expect(after[0]).toMatchObject({ model: "gpt-5.5", permissionMode: "default" });

      // A turn without changes reports nothing new.
      server.completeTurn();
      await wait(10);
      await runtime.prompt("s1", { promptId: "p2", text: "again" });
      await wait(20);
      expect(settingsEvents(events).slice(startCount), when).toHaveLength(1);
    }
  });

  it("refuses a mode outside the adapter's capabilities and a selectable context window", async () => {
    const { start, runtime } = setup();
    await start();
    await expect(runtime.configure("s1", { permissionMode: "fullAccess" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
    await expect(runtime.configure("s1", { contextWindow: 1_000_000 })).rejects.toMatchObject({
      code: "settings_rejected",
    });
    await expect(runtime.configure("nope", { model: "x" })).rejects.toMatchObject({
      code: "unknown_session",
    });
  });

  it("a permission mode change sends the new policy on the next turn and reports it", async () => {
    const { start, runtime, events } = setup();
    const server = await start("default");
    await runtime.configure("s1", { permissionMode: "acceptEdits" });
    await runtime.prompt("s1", { promptId: "p1", text: "edit" });
    await wait(10);
    expect(turnStarts(server)[0]?.params).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [expect.any(String)] },
    });
    expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: "acceptEdits" });
  });
});

// ------------------------------------------------------------------------------------------------
// Replay of a turn recorded against the real codex app-server 0.160.0 (scripts/record-codex-fixture.ts).

interface RpcLine {
  dir: "in" | "out";
  msg: Msg;
}

const FIXTURE_DIR = join(import.meta.dirname, "__fixtures__");
const FIXTURE_ROOT = "/tmp/ocw-fixture-repo";

/** Only lines with `dir` are exchanged messages; a synthetic fixture's leading `{"note": …}` record is skipped. */
function loadFixture(name: string): RpcLine[] {
  return readFileSync(join(FIXTURE_DIR, name), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Partial<RpcLine>)
    .filter((l): l is RpcLine => l.dir === "in" || l.dir === "out");
}

/**
 * Plays the recorded app-server side back in order: every time the client writes a message, the recorded
 * server lines up to the next recorded client line are sent. Client request ids are deterministic (1, 2, …).
 */
class ReplayAppServer extends EventEmitter implements AppServerProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly sent: Msg[] = [];
  private i = 0;

  constructor(private readonly lines: RpcLine[]) {
    super();
    let buf = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (c: string) => {
      buf += c;
      let n = buf.indexOf("\n");
      while (n >= 0) {
        const line = buf.slice(0, n);
        buf = buf.slice(n + 1);
        if (line) this.onClient(JSON.parse(line) as Msg);
        n = buf.indexOf("\n");
      }
    });
    setImmediate(() => this.flush());
  }

  private onClient(m: Msg): void {
    this.sent.push(m);
    if (this.lines[this.i]?.dir === "out") this.i++;
    this.flush();
  }

  private flush(): void {
    while (this.i < this.lines.length && this.lines[this.i]?.dir === "in") {
      this.stdout.write(`${JSON.stringify(this.lines[this.i]?.msg)}\n`);
      this.i++;
    }
  }

  kill(): void {
    this.stdout.end();
    setImmediate(() => this.emit("exit", 0));
  }
}

/** The recorded prompt text of a fixture's first `turn/start` (an offline recording carries the fake's directive). */
function recordedPrompt(lines: RpcLine[]): string {
  const params = lines.find((l) => l.dir === "out" && l.msg.method === "turn/start")?.msg.params as
    | { input?: Array<{ text?: string }> }
    | undefined;
  return params?.input?.[0]?.text ?? "";
}

/** Runs one prompt through CodexRuntime over a replay of `lines`; every approval is declined. */
async function replayTurn(
  lines: RpcLine[],
  permissionMode: "plan" | "default",
  configure?: { effort: string },
): Promise<{ events: SessionEvent[]; replay: ReplayAppServer }> {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-replay-")));
  let server: ReplayAppServer | null = null;
  const events: SessionEvent[] = [];
  const runtime = new CodexRuntime({
    spawnAppServer: () => {
      server = new ReplayAppServer(lines);
      return server;
    },
  });
  const completed = new Promise<void>((resolve, reject) => {
    void runtime
      .start({ sessionId: "fixture-session", cwd, permissionMode }, (ev) => {
        events.push(ev);
        if (ev.type === "approval.requested")
          runtime.resolveApproval("fixture-session", ev.approvalId, "deny");
        if (ev.type === "prompt.completed") resolve();
      })
      .then(() => (configure ? runtime.configure("fixture-session", configure) : undefined))
      .then(() => runtime.prompt("fixture-session", { promptId: "prompt-1", text: recordedPrompt(lines) }))
      .catch(reject);
  });
  await completed;
  return { events, replay: server as unknown as ReplayAppServer };
}

/** The client methods of a recording, in order (an interrupt the recorder sent is not part of the turn). */
const recordedMethods = (lines: RpcLine[]) =>
  lines
    .filter((l) => l.dir === "out" && l.msg.method)
    .map((l) => l.msg.method)
    .filter((m) => m !== "turn/interrupt");

it.each(["codex-0.160.0.plan-read.rpc.jsonl", "codex-0.172.0.session-settle.synthetic.rpc.jsonl"])(
  "rejects the original non-user or missing reviewer in %s before a plan turn",
  async (file) => {
    const lines = loadFixture(file);
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-readback-")));
    const peer = new ReplayAppServer(lines);
    const runtime = new CodexRuntime({ spawnAppServer: () => peer });
    try {
      await expect(
        runtime.start({ sessionId: "s1", cwd, permissionMode: "plan" }, () => undefined),
      ).rejects.toMatchObject({ code: "permission_mode_rejected" });
      expect(peer.sent.some((m) => m.method === "turn/start")).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

// 0.160.0 is the compatibility floor (a ChatGPT-login recording); 0.172.0 is the pin, recorded offline against the
// fake model (`record-codex-fixture.ts --offline`, 07.13-25): the fake calls `exec_command` through `[[call]]`.
describe.each([
  { version: "0.160.0", file: "codex-0.160.0.plan-read.rpc.jsonl" },
  { version: "0.172.0", file: "codex-0.172.0.plan-read.rpc.jsonl" },
])("CodexRuntime — recorded plan-read replay (codex-cli $version, read-only)", ({ file }) => {
  const lines = loadFixture(file);

  it("replays a plan with a synthetic user reviewer acknowledgement at the floor, retaining every tool event", async () => {
    // The historical floor start omitted the explicit user reviewer. Simulate only the acknowledgement
    // to the current adapter's explicit request here. The unmodified report is refused above.
    const peerLines = file.includes("0.160.0")
      ? lines.map((line) => {
          const result = line.msg.result as { approvalsReviewer?: string } | undefined;
          return result?.approvalsReviewer === "auto_review"
            ? { ...line, msg: { ...line.msg, result: { ...result, approvalsReviewer: "user" } } }
            : line;
        })
      : lines;
    const { events, replay } = await replayTurn(peerLines, "plan");
    expect(replay.sent.find((m) => m.method === "thread/start")?.params).toMatchObject({
      approvalsReviewer: "user",
    });
    expect(replay.sent.filter((m) => m.method).map((m) => m.method)).toEqual(recordedMethods(lines));
    const kinds = events
      .map((e) => e.type)
      .filter((t) =>
        [
          "session.started",
          "prompt.started",
          "command.started",
          "command.output",
          "command.completed",
          "assistant.message",
        ].includes(t),
      );
    expect(kinds).toEqual([
      "session.started",
      "prompt.started",
      "command.started",
      "command.output",
      "command.completed",
      "assistant.message",
    ]);
    const start = events.find((e) => e.type === "command.started");
    expect(start).toMatchObject({ origin: "codex", summary: "Command started" });
    expect(events.find((e) => e.type === "command.output")).toMatchObject({
      commandId: start?.commandId,
      stream: "combined",
      text: "Hello from the fixture repo.\n",
    });
    expect(events.find((e) => e.type === "command.completed")).toMatchObject({
      commandId: start?.commandId,
      ok: true,
      exitCode: 0,
    });
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({ promptId: "prompt-1" });
  });
});

describe.each([
  {
    version: "0.160.0",
    file: "codex-0.160.0.supervised-write.rpc.jsonl",
    approval: "item/fileChange/requestApproval",
  },
  {
    version: "0.172.0",
    file: "codex-0.172.0.supervised-write.rpc.jsonl",
    approval: "item/commandExecution/requestApproval",
  },
])(
  "CodexRuntime — recorded Supervised write (codex-cli $version, read-only + untrusted)",
  ({ file, approval }) => {
    const lines = loadFixture(file);
    const out = (method: string) => lines.filter((l) => l.dir === "out" && l.msg.method === method);

    it("the recording asked for a read-only sandbox with untrusted approvals reviewed by the user", () => {
      expect(out("thread/start")[0]?.msg.params).toMatchObject({
        cwd: FIXTURE_ROOT,
        sandbox: "read-only",
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
      });
      expect(out("turn/start")[0]?.msg.params).toMatchObject({
        effort: "low",
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "readOnly" },
      });
      expect(lines.filter((l) => l.msg.method === "turn/completed")).toHaveLength(1);
    });

    it("the write was asked for through an approval request, which the recorder declined", () => {
      const requests = lines.filter((l) => l.dir === "in" && l.msg.method && l.msg.id !== undefined);
      expect(requests.map((l) => l.msg.method)).toEqual([approval]);
      const id = requests[0]?.msg.id;
      expect(
        lines.find((l) => l.dir === "out" && l.msg.id === id && !l.msg.method)?.msg.result,
      ).toMatchObject({
        decision: "decline",
      });
    });

    it("no file change and no command completed with a write", () => {
      const writes = lines.filter((l) => {
        const item = (
          l.msg.params as { item?: { type?: string; status?: string; command?: string } } | undefined
        )?.item;
        if (l.msg.method !== "item/completed" || item?.status !== "completed") return false;
        return (
          item.type === "fileChange" ||
          (item.type === "commandExecution" && /note\.txt/.test(item.command ?? ""))
        );
      });
      expect(writes).toEqual([]);
    });

    it("replays through the adapter: the same requests, an approval before any write, declined", async () => {
      const { events, replay } = await replayTurn(lines, "default", { effort: "low" });
      // The adapter sends the same client requests, in the same order, as the recording.
      expect(replay.sent.filter((m) => m.method).map((m) => m.method)).toEqual(recordedMethods(lines));
      expect(replay.sent.find((m) => m.method === "turn/start")?.params).toEqual({
        ...out("turn/start")[0]?.msg.params,
        sandboxPolicy: expect.any(Object),
      });

      const types = events.map((e) => e.type);
      const firstApproval = types.indexOf("approval.requested");
      expect(firstApproval).toBeGreaterThan(-1);
      expect(events.find((e) => e.type === "approval.resolved")).toMatchObject({ decision: "deny" });
      const approvedWrites = events.filter(
        (e) =>
          (e.type === "tool.completed" &&
            e.ok &&
            (e.summary.startsWith("Edited") || /note\.txt/.test(e.summary))) ||
          (e.type === "command.completed" && e.ok),
      );
      expect(approvedWrites).toEqual([]);
      expect(types).toContain("prompt.completed");
    });
  },
);

// ------------------------------------------------------------------------------------------------
// Prompt images at codex app-server 0.160.0 (06.1-03, D-05, D-07, P-07). No real Codex runs: the FakeAppServer
// records what the adapter sends, and the replay below is a SYNTHETIC fixture built from generated/ (not recorded).

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const WEBP = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";
const imageInput = (mediaType: string, data: string) =>
  ({ type: "image", url: `data:${mediaType};base64,${data}` }) satisfies UserInput;
const textInput = (text: string) => ({ type: "text", text, text_elements: [] }) satisfies UserInput;
const IMAGES = [
  { mediaType: "image/png" as const, dataBase64: PNG },
  { mediaType: "image/webp" as const, dataBase64: WEBP },
];

/** Answers `turn/start` with a JSON-RPC error that echoes the request input, as a picky server might. */
class RejectingAppServer extends FakeAppServer {
  protected override handleExtra(m: Msg): boolean {
    if (m.method !== "turn/start") return false;
    this.send({
      id: m.id,
      error: {
        code: -32602,
        message: `invalid input: ${JSON.stringify((m.params as { input?: unknown }).input)}`,
      },
    });
    return true;
  }
}

describe("CodexRuntime — prompt images (06.1-03)", () => {
  it("says it can take images", () => {
    expect(setup().runtime.capabilities.supportsImages).toBe(true);
  });

  it("turn/start carries one data-URL image item per image, in order, before the text item", async () => {
    const { start, runtime } = setup();
    const server = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "what changed?", images: IMAGES });
    await wait(10);
    const params = turnStarts(server)[0]?.params as TurnStartParams | undefined;
    const input: UserInput[] = [
      imageInput("image/png", PNG),
      imageInput("image/webp", WEBP),
      textInput("what changed?"),
    ];
    expect(params?.input).toStrictEqual(input);
    expect(params?.threadId).toBe("thread-1");
    // Never the path-based variant: the daemon writes no image to disk (P-11, Pitfall 6).
    expect(JSON.stringify(server.received)).not.toContain("localImage");
    expect(JSON.stringify(params?.input)).not.toMatch(/"path"|"fileId"/);
  });

  it("a steered prompt with an image goes into turn/steer with the same item shapes and expectedTurnId (D-07, P-07)", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "start" });
    await wait(10);
    await runtime.steer("s1", { promptId: "p2", text: "and look at this", images: [IMAGES[0]!] });
    await wait(10);
    const steer = server.received.find((m) => m.method === "turn/steer")?.params;
    const expected: TurnSteerParams = {
      threadId: "thread-1",
      input: [imageInput("image/png", PNG), textInput("and look at this")],
      expectedTurnId: "turn-1",
      clientUserMessageId: "p2",
    };
    expect(steer).toStrictEqual(expected);
    expect(server.received.filter((m) => m.method === "turn/start")).toHaveLength(1);
    expect(JSON.stringify(server.received)).not.toContain("localImage");
    server.completeTurn();
    await wait(10);
    expect(
      events.filter((e) => e.type === "prompt.completed").map((e) => (e as { promptId: string }).promptId),
    ).toEqual(["p1", "p2"]);
  });

  it("a turn/start error for an image prompt fails the prompt visibly; stripImageData leaves no base64 in it", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-img-")));
    const events: SessionEvent[] = [];
    const runtime = new CodexRuntime({
      codexPath: "/usr/local/bin/codex",
      spawnAppServer: ({ env }) => new RejectingAppServer(env),
    });
    await runtime.start({ sessionId: "s1", cwd, permissionMode: "default" }, (e) => events.push(e));
    await runtime.prompt("s1", { promptId: "p1", text: "look", images: IMAGES });
    await wait(10);
    const error = events.find((e) => e.type === "session.error");
    const message = error?.type === "session.error" ? error.message : "";
    expect(message).toMatch(/^turn\/start failed: invalid input/);
    // The adapter's raw error echoes the input; the daemon strips it before anything leaves the device (P-11).
    const stripped = stripImageData(message);
    expect(stripped).not.toContain(";base64,");
    expect(stripped).not.toContain(PNG.slice(0, 40));
    expect(stripped).not.toContain(WEBP.slice(0, 40));
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({
      promptId: "p1",
      isError: true,
    });
  });
});

describe("CodexRuntime — synthetic image turn (built from generated/ at codex-cli 0.160.0, not recorded)", () => {
  const FILE = "codex-0.160.0.image-turn.synthetic.rpc.jsonl";
  const lines = loadFixture(FILE);
  const out = (method: string) => lines.filter((l) => l.dir === "out" && l.msg.method === method);

  it("is marked synthetic on its first line, which loadFixture skips", () => {
    const first = readFileSync(join(FIXTURE_DIR, FILE), "utf8").split("\n", 1)[0] ?? "";
    expect(JSON.parse(first)).toMatchObject({ note: expect.stringContaining("synthetic") });
    expect(lines.every((l) => l.dir === "in" || l.dir === "out")).toBe(true);
  });

  it("its userMessage items echo the image input, shaped like the generated types", () => {
    const params = out("turn/start")[0]?.msg.params as TurnStartParams;
    const started = lines.find(
      (l) =>
        l.msg.method === "item/started" &&
        (l.msg.params as ItemStartedNotification).item.type === "userMessage",
    )?.msg.params as ItemStartedNotification;
    const item = started.item;
    expect(item.type).toBe("userMessage");
    if (item.type !== "userMessage") throw new Error("unreachable");
    expect(item.content).toStrictEqual(params.input);
    expect(params.input).toStrictEqual([
      imageInput("image/png", PNG),
      textInput("What does this screenshot show?"),
    ]);
  });

  it("replays through the adapter: the same requests, the reply and prompt.completed, and no image data in any event", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-img-replay-")));
    let server: ReplayAppServer | null = null;
    const events: SessionEvent[] = [];
    const runtime = new CodexRuntime({
      spawnAppServer: () => {
        server = new ReplayAppServer(lines);
        return server;
      },
    });
    const completed = new Promise<void>((resolve) => {
      void runtime
        .start({ sessionId: "img-session", cwd, permissionMode: "default" }, (ev) => {
          events.push(ev);
          if (ev.type === "prompt.completed") resolve();
        })
        .then(() =>
          runtime.prompt("img-session", {
            promptId: "prompt-img",
            text: "What does this screenshot show?",
            images: [{ mediaType: "image/png", dataBase64: PNG }],
          }),
        );
    });
    await completed;
    const replay = server as unknown as ReplayAppServer;
    expect(replay.sent.filter((m) => m.method).map((m) => m.method)).toEqual(
      lines.filter((l) => l.dir === "out" && l.msg.method).map((l) => l.msg.method),
    );
    expect(replay.sent.find((m) => m.method === "turn/start")?.params).toEqual({
      ...out("turn/start")[0]?.msg.params,
      sandboxPolicy: expect.any(Object),
    });
    expect(events.find((e) => e.type === "assistant.message")).toMatchObject({ text: "A single pixel." });
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({ promptId: "prompt-img" });
    expect(events.find((e) => e.type === "prompt.completed")).not.toHaveProperty("isError");
    const json = JSON.stringify(events);
    expect(json).not.toContain(";base64,");
    expect(json).not.toContain(PNG.slice(0, 40));
    expect(events.some((e) => e.type === "runtime.raw")).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------

const MODEL_LIST = JSON.parse(readFileSync(join(FIXTURE_DIR, "codex-0.160.0.model-list.json"), "utf8")) as {
  data: unknown[];
};

/** Fake app-server for catalog collection: model/list served in pages of 3 from the recorded list. */
class CatalogAppServer extends FakeAppServer {
  failList = false;
  protected override handleExtra(m: Msg): boolean {
    if (m.method !== "model/list") return false;
    if (this.failList) {
      this.send({ id: m.id, error: { code: -32000, message: "not signed in" } });
      return true;
    }
    const start = Number((m.params?.cursor as string | undefined) ?? 0);
    const data = MODEL_LIST.data.slice(start, start + 3);
    const next = start + 3 < MODEL_LIST.data.length ? String(start + 3) : null;
    this.send({ id: m.id, result: { data, nextCursor: next } });
    return true;
  }
}

describe("CodexRuntime.catalog() — model/list without a thread (D-08)", () => {
  const make = (opts: { loggedIn?: boolean; fail?: boolean } = {}) => {
    const servers: CatalogAppServer[] = [];
    const runtime = new CodexRuntime({
      detect: async () => ({
        id: "codex",
        installed: true,
        version: "0.160.0",
        loggedIn: opts.loggedIn ?? true,
      }),
      spawnAppServer: ({ env }) => {
        const s = new CatalogAppServer(env);
        s.failList = opts.fail ?? false;
        servers.push(s);
        return s;
      },
    });
    return { runtime, servers };
  };

  it("spawns one app-server, sends initialize, initialized and every model/list page, never a thread or a turn", async () => {
    const { runtime, servers } = make();
    const catalog = await runtime.catalog();
    expect(servers).toHaveLength(1);
    const methods = servers[0]?.received.map((m) => m.method);
    expect(methods).toEqual(["initialize", "initialized", "model/list", "model/list", "model/list"]);
    expect(servers[0]?.received[0]?.params).toMatchObject({ capabilities: { experimentalApi: false } });
    expect(servers[0]?.killed).toContain("SIGTERM");
    expect(catalog?.models).toHaveLength(MODEL_LIST.data.length);
    expect(catalog).toMatchObject({ runtime: "codex", runtimeVersion: "0.160.0" });
    expect(catalog?.permissionModes).toEqual([...runtime.capabilities.supportsPermissionModes]);
  });

  it("caches the catalog for 10 minutes", async () => {
    const { runtime, servers } = make();
    await runtime.catalog();
    await runtime.catalog();
    expect(servers).toHaveLength(1);
  });

  it("a model/list error yields null and the process is still killed", async () => {
    const { runtime, servers } = make({ fail: true });
    expect(await runtime.catalog()).toBeNull();
    expect(servers[0]?.killed).toContain("SIGTERM");
  });

  it("null without spawning when Codex is not signed in with ChatGPT", async () => {
    const { runtime, servers } = make({ loggedIn: false });
    expect(await runtime.catalog()).toBeNull();
    expect(servers).toHaveLength(0);
  });
});

// ------------------------------------------------------------------------------------------------

/** A runtime whose app-servers also answer model/list, with the catalog already collected. */
async function setupWithCatalog() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-rt-")));
  const servers: CatalogAppServer[] = [];
  const events: SessionEvent[] = [];
  const runtime = new CodexRuntime({
    detect: async () => ({ id: "codex", installed: true, version: "0.160.0", loggedIn: true }),
    spawnAppServer: ({ env }) => {
      const s = new CatalogAppServer(env);
      servers.push(s);
      return s;
    },
  });
  await runtime.catalog();
  await runtime.start({ sessionId: "s1", cwd, permissionMode: "acceptEdits" }, (e) => events.push(e));
  return { runtime, events, server: servers[1] as CatalogAppServer };
}

describe("CodexRuntime — auto review, fast tier, effort validation (D-09, D-11, D-12)", () => {
  it("offers plan, default, acceptEdits and auto; never fullAccess", () => {
    expect(new CodexRuntime().capabilities.supportsPermissionModes).toEqual([
      "plan",
      "default",
      "acceptEdits",
      "auto",
    ]);
  });

  it("auto sends approvalsReviewer auto_review with a workspace-write sandbox", async () => {
    const { start, runtime } = setup();
    const server = await start("default");
    await runtime.configure("s1", { permissionMode: "auto" });
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await wait(10);
    expect(turnStarts(server)[0]?.params).toMatchObject({
      approvalsReviewer: "auto_review",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite" },
    });
  });

  it("starts an auto session directly", async () => {
    const { start } = setup();
    const server = await start("auto");
    expect(server.received[2]?.params).toMatchObject({
      approvalsReviewer: "auto_review",
      sandbox: "workspace-write",
    });
  });

  it("fast mode maps to the sticky serviceTier: priority on, default off", async () => {
    const { start, runtime } = setup();
    const server = await start();
    await runtime.configure("s1", { fastMode: true });
    await runtime.prompt("s1", { promptId: "p1", text: "a" });
    await wait(10);
    server.completeTurn();
    await wait(10);
    await runtime.configure("s1", { fastMode: false });
    await runtime.prompt("s1", { promptId: "p2", text: "b" });
    await wait(10);
    expect(turnStarts(server).map((m) => m.params?.serviceTier)).toEqual(["priority", "default"]);
    expect(turnStarts(server).every((m) => !("serviceTierForTurn" in (m.params ?? {})))).toBe(true);
  });

  it("refuses the ultra effort always (D-09)", async () => {
    const { start, runtime } = setup();
    await start();
    await expect(runtime.configure("s1", { effort: "ultra" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
  });

  it("validates model, effort and fast mode against the collected catalog (Pitfall 7)", async () => {
    const { runtime } = await setupWithCatalog();
    await expect(runtime.configure("s1", { effort: "turbo" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
    await expect(runtime.configure("s1", { model: "gpt-unknown" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
    await expect(
      runtime.configure("s1", { model: "gpt-daybreak-blue-latest", fastMode: true }),
    ).rejects.toMatchObject({ code: "settings_rejected" });
    await expect(runtime.configure("s1", { model: "gpt-6-luna", effort: "max" })).resolves.toBeUndefined();
  });

  it("'default' model and effort resolve to the runtime's defaults from the catalog", async () => {
    const { runtime, server } = await setupWithCatalog();
    await runtime.configure("s1", { model: "gpt-6-luna", effort: "max" });
    await runtime.prompt("s1", { promptId: "p1", text: "a" });
    await wait(10);
    server.completeTurn();
    await wait(10);
    await runtime.configure("s1", { model: null, effort: null });
    await runtime.prompt("s1", { promptId: "p2", text: "b" });
    await wait(10);
    expect(turnStarts(server).map((m) => [m.params?.model, m.params?.effort])).toEqual([
      ["gpt-6-luna", "max"],
      ["gpt-6.1-sol", "low"],
    ]);
  });
});

describe("CodexRuntime — per-turn cap (P-07)", () => {
  it("a prompt capped at plan runs read-only; the next uncapped turn returns to acceptEdits", async () => {
    const { start, runtime, events } = setup();
    const server = await start("acceptEdits");
    await runtime.prompt("s1", { promptId: "p1", text: "look", permissionMode: "plan" });
    await wait(10);
    server.completeTurn();
    await wait(10);
    await runtime.prompt("s1", { promptId: "p2", text: "edit" });
    await wait(10);
    const [capped, uncapped] = turnStarts(server);
    expect(capped?.params).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "readOnly" },
    });
    expect(uncapped?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite" },
    });
    expect(settingsEvents(events).map((e) => e.permissionMode)).toEqual([
      "acceptEdits",
      "plan",
      "acceptEdits",
    ]);
  });

  it("a cap above the session mode never raises it", async () => {
    const { start, runtime } = setup();
    const server = await start("default");
    await runtime.prompt("s1", { promptId: "p1", text: "x", permissionMode: "auto" });
    await wait(10);
    expect(turnStarts(server)[0]?.params).toMatchObject({
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "readOnly" },
    });
  });

  it("input capped below the running turn's mode is not steered into it; it waits for its own turn", async () => {
    const { start, runtime } = setup();
    const server = await start("acceptEdits");
    await runtime.prompt("s1", { promptId: "p1", text: "edit" });
    await wait(10);
    await runtime.steer("s1", { promptId: "p2", text: "and this", permissionMode: "plan" });
    await wait(10);
    expect(server.received.some((m) => m.method === "turn/steer")).toBe(false);
    server.completeTurn();
    await wait(10);
    expect(turnStarts(server)[1]?.params).toMatchObject({ sandboxPolicy: { type: "readOnly" } });
  });
});

describe("CodexRuntime — slash commands (D-13, P-10)", () => {
  it("/compact sends thread/compact/start instead of a turn and completes through turn/completed", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "/compact" });
    await wait(10);
    expect(server.received.find((m) => m.method === "thread/compact/start")?.params).toEqual({
      threadId: "thread-1",
    });
    expect(turnStarts(server)).toHaveLength(0);
    expect(events.find((e) => e.type === "prompt.started")).toMatchObject({ promptId: "p1" });
    server.notify("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
    server.completeTurn();
    await wait(10);
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({ promptId: "p1" });
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("a failed compaction completes the prompt with isError", async () => {
    const { start, runtime, events } = setup();
    const server = await start();
    server.compactError = true;
    await runtime.prompt("s1", { promptId: "p1", text: "/compact" });
    await wait(10);
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({
      promptId: "p1",
      isError: true,
    });
  });

  it("settings and unknown commands are refused before anything is sent", async () => {
    const { start, runtime } = setup();
    const server = await start();
    const before = server.received.length;
    for (const text of ["/model gpt-5.5", "/permissions full access", "/review", "/config"]) {
      await expect(runtime.prompt("s1", { promptId: "p", text })).rejects.toMatchObject({
        code: "slash_command_refused",
      });
      await expect(runtime.steer("s1", { promptId: "p", text })).rejects.toMatchObject({
        code: "slash_command_refused",
      });
    }
    await wait(10);
    expect(server.received).toHaveLength(before);
  });
});

describe("CodexRuntime — unrestricted readback guard (D-03 groundwork)", () => {
  for (const over of [{ sandboxPolicy: { type: "dangerFullAccess" } }, { approvalPolicy: "never" }]) {
    it(`aborts the running turn when Codex reports ${JSON.stringify(over)}`, async () => {
      const { start, runtime, events } = setup();
      const server = await start("acceptEdits");
      await runtime.prompt("s1", { promptId: "p1", text: "go" });
      await wait(10);
      server.sendSettings(over);
      await wait(20);
      expect(server.received.some((m) => m.method === "turn/interrupt")).toBe(true);
      expect(events).toContainEqual({
        type: "session.error",
        message: "Codex reported an unrestricted sandbox/approval policy; turn aborted",
      });
      // The report itself still reaches the server, as fullAccess, so it can fail closed too.
      expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: "fullAccess" });
    });
  }
});

describe("CodexRuntime — Full access through ADR-0012 only (D-01, D-03, P-11)", () => {
  const FULL = { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } };

  it("an authorized fullAccess start asks for danger-full-access + never and accepts that report", async () => {
    const { start, events } = setup({ allowFullAccess: () => true });
    const server = await start("fullAccess");
    expect(server.received[2]?.params).toMatchObject({
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: "fullAccess" });
  });

  it("refuses fullAccess when the device gate is closed, before spawning anything", async () => {
    const { runtime, cwd, servers } = setup({ allowFullAccess: () => false });
    expect(runtime.capabilities.supportsPermissionModes).not.toContain("fullAccess");
    await expect(
      runtime.start({ sessionId: "s1", cwd, permissionMode: "fullAccess" }, () => undefined),
    ).rejects.toMatchObject({ code: "permission_mode_rejected" });
    expect(servers).toHaveLength(0);
  });

  it("a non-fullAccess start still fails closed on an unrestricted report, even with the gate open", async () => {
    const { cwd } = setup();
    const r = new CodexRuntime({
      allowFullAccess: () => true,
      spawnAppServer: ({ env }) => {
        const s = new FakeAppServer(env);
        s.sandboxType = "dangerFullAccess";
        return s;
      },
    });
    await expect(
      r.start({ sessionId: "s3", cwd, permissionMode: "acceptEdits" }, () => undefined),
    ).rejects.toMatchObject({ code: "permission_mode_rejected" });
  });

  it("each fullAccess turn sends never + dangerFullAccess; a capped turn sends its own policy", async () => {
    const { start, runtime } = setup({ allowFullAccess: () => true });
    const server = await start("acceptEdits");
    await runtime.configure("s1", { permissionMode: "fullAccess" });
    await runtime.prompt("s1", { promptId: "p1", text: "full", permissionMode: "fullAccess" });
    await wait(10);
    expect(turnStarts(server)[0]?.params).toMatchObject(FULL);
    server.completeTurn();
    await wait(10);
    await runtime.prompt("s1", { promptId: "p2", text: "capped", permissionMode: "acceptEdits" });
    await wait(10);
    expect(turnStarts(server)[1]?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite" },
    });
  });

  it("an unrestricted readback during an authorized fullAccess turn is not aborted", async () => {
    const { start, runtime, events } = setup({ allowFullAccess: () => true });
    const server = await start("fullAccess");
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await wait(10);
    server.sendSettings(FULL);
    await wait(20);
    expect(server.received.some((m) => m.method === "turn/interrupt")).toBe(false);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
  });

  it("the same readback during a capped (non-fullAccess) turn of a fullAccess session aborts the turn", async () => {
    const { start, runtime, events } = setup({ allowFullAccess: () => true });
    const server = await start("fullAccess");
    await runtime.prompt("s1", { promptId: "p1", text: "go", permissionMode: "acceptEdits" });
    await wait(10);
    server.sendSettings(FULL);
    await wait(20);
    expect(server.received.some((m) => m.method === "turn/interrupt")).toBe(true);
    expect(events.some((e) => e.type === "session.error")).toBe(true);
  });

  it("a fullAccess turn after the gate closed fails without a turn/start", async () => {
    let allowed = true;
    const { start, runtime, events } = setup({ allowFullAccess: () => allowed });
    const server = await start("fullAccess");
    allowed = false;
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await wait(10);
    expect(turnStarts(server)).toHaveLength(0);
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({
      promptId: "p1",
      isError: true,
    });
  });
});

const permissionRows = {
  plan: ["read-only", "on-request", "user"],
  default: ["read-only", "untrusted", "user"],
  acceptEdits: ["workspace-write", "on-request", "user"],
  auto: ["workspace-write", "on-request", "auto_review"],
  fullAccess: ["danger-full-access", "never", "user"],
} as const;
const permissionOrder = Object.keys(permissionRows) as PermissionMode[];

function expectedPolicy(mode: PermissionMode, cwd: string) {
  const [sandbox, approvalPolicy, approvalsReviewer] = permissionRows[mode];
  const sandboxPolicy =
    sandbox === "workspace-write"
      ? {
          type: "workspaceWrite",
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        }
      : sandbox === "read-only"
        ? { type: "readOnly", networkAccess: false }
        : { type: "dangerFullAccess" };
  return {
    thread: { sandbox, approvalPolicy, approvalsReviewer },
    turn: { sandboxPolicy, approvalPolicy, approvalsReviewer },
  };
}

// The floor fixture includes a local auto reviewer. The platform must overwrite it even on a resume.
// The target can also report a settings change before the turn/start response.
describe.each(["0.160.0", "0.172.0"])("offline Codex %s permission ceilings", (version) => {
  const fixture = readFileSync(
    join(import.meta.dirname, "__fixtures__", `codex-${version}.plan-read.rpc.jsonl`),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { msg?: { result?: { approvalsReviewer?: string } } });
  const reviewer = fixture.find((row) => row.msg?.result?.approvalsReviewer)?.msg?.result?.approvalsReviewer;
  const create = (allowFullAccess = () => true) =>
    setup({
      allowFullAccess,
      prepare: (server) => {
        server.defaultReviewer = reviewer ?? "";
        server.settingsUpdates = version === "0.160.0" ? "none" : "before";
      },
    });

  it.each(
    permissionOrder.flatMap((configured, index) =>
      permissionOrder.slice(0, index + 1).map((cap) => ({ configured, cap })),
    ),
  )("restores every policy field for $configured capped to $cap", async ({ configured, cap }) => {
    expect(reviewer).toBe(version === "0.160.0" ? "auto_review" : "user");
    const { cwd, start, servers, events, runtime } = create();
    const first = await start(configured);
    expect(first.received[2]?.params).toMatchObject(expectedPolicy(configured, cwd).thread);
    await runtime.prompt("s1", { promptId: "initial", text: "initial" });
    expect(turnStarts(first)[0]?.params).toMatchObject(expectedPolicy(configured, cwd).turn);
    await runtime.steer("s1", { promptId: "steered", text: "steer", permissionMode: cap });
    const joined = configured === cap;
    expect(first.received.some((m) => m.method === "turn/steer")).toBe(joined);
    expect(events.some((e) => e.type === "prompt.steered")).toBe(joined);
    first.completeTurn();
    if (!joined) {
      await vi.waitFor(() => expect(turnStarts(first)).toHaveLength(2), { interval: 1 });
      expect(turnStarts(first)[1]?.params).toMatchObject(expectedPolicy(cap, cwd).turn);
      first.completeTurn();
    }
    await expect(runtime.retireIdle()).resolves.toBe(1);
    await runtime.prompt("s1", { promptId: "wake", text: "wake", permissionMode: cap });
    const next = servers[1] as FakeAppServer;
    expect(next.received[2]).toMatchObject({
      method: "thread/resume",
      params: expectedPolicy(cap, cwd).thread,
    });
    expect(turnStarts(next)[0]?.params).toMatchObject(expectedPolicy(cap, cwd).turn);
    expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: cap });
    next.completeTurn();
    await runtime.configure("s1", { permissionMode: cap });
    await runtime.prompt("s1", { promptId: "configured", text: "configured", permissionMode: configured });
    expect(turnStarts(next)[1]?.params).toMatchObject(expectedPolicy(cap, cwd).turn);
    expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: cap });
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    next.completeTurn();
    await runtime.retireIdle();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("preserves a lower cap even when unrelated settings are rejected", async () => {
    const { start, runtime, cwd } = create();
    const peer = await start("fullAccess");
    await expect(
      runtime.configure("s1", { permissionMode: "default", contextWindow: 1_000_000 }),
    ).rejects.toMatchObject({ code: "settings_rejected" });
    await runtime.prompt("s1", { promptId: "p", text: "task" });
    expect(turnStarts(peer)[0]?.params).toMatchObject(expectedPolicy("default", cwd).turn);
  });

  it("rejects a widened thread response on both start and explicit resume", async () => {
    for (const resumeRuntimeSessionId of [undefined, "thread-1"]) {
      const { runtime, cwd } = setup({
        prepare: (peer) => {
          peer.sandboxType = "workspaceWrite";
        },
      });
      await expect(
        runtime.start(
          {
            sessionId: "s1",
            cwd,
            permissionMode: "plan",
            ...(resumeRuntimeSessionId ? { resumeRuntimeSessionId } : {}),
          },
          () => undefined,
        ),
      ).rejects.toMatchObject({ code: "permission_mode_rejected" });
    }
  });

  it("never sends elevated settings if opt-in changes during initialize", async () => {
    let allowed = true;
    const { runtime, cwd, servers } = create(() => allowed);
    const start = runtime.start({ sessionId: "s1", cwd, permissionMode: "fullAccess" }, () => undefined);
    allowed = false;
    await expect(start).rejects.toMatchObject({ code: "permission_mode_rejected" });
    expect(
      servers.flatMap((peer) => peer.received).some((m) => m.params?.sandbox === "danger-full-access"),
    ).toBe(false);
  });

  it("does not carry unrestricted settings into a capped native compact", async () => {
    const { start, servers, runtime, cwd } = create();
    await ranTurn(runtime, "s1", await start("fullAccess"));
    await runtime.prompt("s1", { promptId: "p", text: "/compact", permissionMode: "default" });
    const peer = servers.at(-1) as FakeAppServer;
    expect(peer.received[2]).toMatchObject({
      method: "thread/resume",
      params: expectedPolicy("default", cwd).thread,
    });
    expect(peer.received.at(-1)?.method).toBe("thread/compact/start");
  });

  it("rejects a stale elevation while the turn/start response is still pending", async () => {
    const { start, runtime, events } = create();
    const peer = await start("fullAccess");
    peer.settingsUpdates = "before";
    const send = peer.sendSettings.bind(peer);
    peer.sendSettings = () => send({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    await runtime.prompt("s1", { promptId: "p", text: "task", permissionMode: "default" });
    expect(peer.received.some((m) => m.method === "turn/interrupt")).toBe(true);
    expect(events.some((e) => e.type === "session.error")).toBe(true);
    expect(settingsEvents(events).at(-1)?.permissionMode).toBe("fullAccess");
  });

  it("blocks stale privileged readback even after a capped turn completes", async () => {
    const { start, events, runtime } = create();
    const server = await start("fullAccess");
    await runtime.prompt("s1", { promptId: "p", text: "check", permissionMode: "default" });
    server.completeTurn();
    server.sendSettings({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    expect(events.some((e) => e.type === "session.error")).toBe(true);
  });

  it("refuses raw native policy names at both prompt and steer boundaries", async () => {
    const { start, runtime } = create();
    const peer = await start("fullAccess");
    const invalid = { promptId: "raw", text: "raw", permissionMode: "danger-full-access" as PermissionMode };
    await expect(runtime.prompt("s1", invalid)).rejects.toMatchObject({ code: "permission_mode_rejected" });
    await runtime.prompt("s1", { promptId: "p", text: "check" });
    await expect(runtime.steer("s1", invalid)).rejects.toMatchObject({ code: "permission_mode_rejected" });
    expect(turnStarts(peer)).toHaveLength(1);
    expect(peer.received.some((m) => m.method === "turn/steer")).toBe(false);
  });

  it("rechecks the device gate immediately before issuing each privileged RPC", async () => {
    let allowed = true;
    const { start, runtime, servers } = create(() => allowed);
    const peer = await start("fullAccess");
    const pending = runtime.prompt("s1", { promptId: "go", text: "go" });
    allowed = false;
    await pending;
    expect(turnStarts(peer)).toHaveLength(0);
    allowed = true;
    await runtime.retireIdle();
    const wake = runtime.prompt("s1", { promptId: "wake", text: "go" });
    allowed = false;
    await wake;
    expect(
      servers[1]?.received.some(
        (m) => m.params?.sandbox === "danger-full-access" || m.method === "turn/start",
      ),
    ).toBe(false);
  });

  it("does not steer a full access turn after local opt-out", async () => {
    let allowed = true;
    const { start, runtime } = create(() => allowed);
    const peer = await start("fullAccess");
    await runtime.prompt("s1", { promptId: "initial", text: "work" });
    allowed = false;
    await expect(runtime.steer("s1", { promptId: "p", text: "extra" })).rejects.toMatchObject({
      code: "permission_mode_rejected",
    });
    expect(peer.received.some((m) => m.method === "turn/steer")).toBe(false);
  });

  it.each([
    { mode: "acceptEdits", report: { approvalsReviewer: "auto_review" } },
    { mode: "plan", report: { sandboxPolicy: { type: "workspaceWrite" } } },
    { mode: "default", report: { sandboxPolicy: { type: "readOnly", networkAccess: true } } },
    { mode: "fullAccess", report: { approvalPolicy: "on-request" } },
    { mode: "fullAccess", report: { sandboxPolicy: { type: "readOnly", networkAccess: false } } },
  ] as const)("interrupts a contradictory $mode report", async ({ mode, report }) => {
    const { start, runtime } = create();
    const peer = await start(mode);
    await runtime.prompt("s1", { promptId: "go", text: "go" });
    peer.sendSettings(report);
    expect(peer.received.some((m) => m.method === "turn/interrupt")).toBe(true);
  });
});

describe("CodexRuntime — retire idle and resume (07.11 D-03a)", () => {
  const sessionEnds = (events: SessionEvent[]) =>
    events.filter(
      (e) =>
        e.type === "session.error" ||
        (e.type === "session.state" && (e.status === "completed" || e.status === "failed")),
    );

  it("stops an idle session's app-server without finishing it and never touches one with a turn running", async () => {
    const { start, runtime, events, servers, cwd } = setup();
    const a = await start();
    const bEvents: SessionEvent[] = [];
    await runtime.start({ sessionId: "s2", cwd, permissionMode: "default" }, (e) => bEvents.push(e));
    const b = servers[1] as FakeAppServer;
    await runtime.prompt("s2", { promptId: "b1", text: "work" });
    await wait();

    expect(runtime.activeTurns()).toBe(1);
    const before = { a: events.length, b: bEvents.length };
    await expect(runtime.retireIdle()).resolves.toBe(1);
    expect(a.stdin.writableEnded).toBe(true);
    expect(a.killed).toEqual(["SIGTERM"]);
    expect(b.killed).toEqual([]);
    expect(b.stdin.writableEnded).toBe(false);
    await wait();
    expect(events.slice(before.a)).toEqual([]);
    expect(bEvents.slice(before.b)).toEqual([]);
    await expect(runtime.retireIdle()).resolves.toBe(0);

    b.completeTurn();
    await wait();
    expect(runtime.activeTurns()).toBe(0);
    expect(sessionEnds(bEvents)).toEqual([]);
    await runtime.stopAll();
  });

  it("counts a session with prompts queued once and never retires it", async () => {
    const { start, runtime } = setup();
    const server = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await wait();
    expect(runtime.activeTurns()).toBe(1);
    await expect(runtime.retireIdle()).resolves.toBe(0);
    expect(server.killed).toEqual([]);
    server.completeTurn();
    await wait();
    expect(runtime.activeTurns()).toBe(1);
    server.completeTurn();
    await wait();
    expect(runtime.activeTurns()).toBe(0);
  });

  it("the next prompt spawns a new app-server, resumes the thread with the start params, then starts the turn", async () => {
    const { start, runtime, events, servers } = setup();
    const first = await start("acceptEdits");
    const startParams = first.received.find((m) => m.method === "thread/start")?.params;
    await ranTurn(runtime, "s1", first);
    await expect(runtime.retireIdle()).resolves.toBe(1);
    // A change made while dormant is held and rides on the wake-up turn/start (D-14), with no extra process.
    await runtime.configure("s1", { effort: "high" });
    expect(servers).toHaveLength(1);

    await runtime.prompt("s1", { promptId: "p1", text: "after the update" });
    await wait();
    expect(servers).toHaveLength(2);
    const woken = servers[1] as FakeAppServer;
    expect(woken.received.map((m) => m.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "turn/start",
    ]);
    expect(woken.received[2]?.params).toEqual({ ...startParams, threadId: "thread-1" });
    expect(woken.received[3]?.params).toMatchObject({
      threadId: "thread-1",
      effort: "high",
      approvalPolicy: "on-request",
    });
    expect(first.received.filter((m) => m.method === "turn/start")).toHaveLength(1);
    expect(runtime.activeTurns()).toBe(1);

    woken.completeTurn();
    await wait();
    expect(runtime.activeTurns()).toBe(0);
    const completed = events.filter((e) => e.type === "prompt.completed" && e.promptId === "p1");
    expect(completed).toEqual([expect.objectContaining({ promptId: "p1" })]);
    expect(completed[0]).not.toHaveProperty("isError");
    expect(sessionEnds(events)).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });

    // The woken process is the session's process now: stop() ends it.
    await runtime.stop("s1");
    expect(woken.killed).toContain("SIGTERM");
    expect(sessionEnds(events)).toEqual([{ type: "session.state", status: "completed" }]);
  });

  it("a woken app-server that fails to resume leaves the session dormant and fails only that turn", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-rt-")));
    const servers: FakeAppServer[] = [];
    const next: Array<(env: Record<string, string | undefined>) => FakeAppServer> = [];
    const runtime = new CodexRuntime({
      codexPath: "/usr/local/bin/codex",
      spawnAppServer: ({ env }) => {
        const s = (next.shift() ?? ((e) => new FakeAppServer(e)))(env);
        servers.push(s);
        return s;
      },
    });
    const events: SessionEvent[] = [];
    await runtime.start({ sessionId: "s1", cwd, permissionMode: "default" }, (e) => events.push(e));
    await ranTurn(runtime, "s1", servers[0]);
    await runtime.retireIdle();
    class NoThread extends FakeAppServer {
      protected override handleExtra(m: Msg): boolean {
        if (m.method !== "thread/resume") return false;
        this.send({ id: m.id, error: { code: -32000, message: "thread not found" } });
        return true;
      }
    }
    next.push((env) => new NoThread(env));
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await wait(20);
    const failing = servers[1] as FakeAppServer;
    expect(failing).toBeInstanceOf(NoThread);
    expect(failing.killed).toContain("SIGTERM");
    expect(failing.received.map((m) => m.method)).not.toContain("turn/start");
    expect(events.filter((e) => e.type === "prompt.completed" && e.promptId === "p1")).toEqual([
      expect.objectContaining({ promptId: "p1", isError: true }),
    ]);
    expect(events.some((e) => e.type === "session.state" && e.status === "failed")).toBe(false);
    expect(runtime.activeTurns()).toBe(0);
    // The next prompt tries again on a fresh process.
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await wait();
    expect(servers).toHaveLength(3);
    expect(servers[2]?.received.map((m) => m.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "turn/start",
    ]);
    await runtime.stopAll();
  });

  it("stop() on a dormant session finishes cleanly with no process to kill", async () => {
    const { start, runtime, events, servers } = setup();
    const server = await start();
    await runtime.retireIdle();
    const before = events.length;
    await runtime.stop("s1");
    expect(events.slice(before)).toEqual([{ type: "session.state", status: "completed" }]);
    expect(server.killed).toEqual(["SIGTERM"]);
    expect(servers).toHaveLength(1);
    expect(runtime.activeTurns()).toBe(0);
  });

  it("every app-server it launches runs with the startup update check off (D-12, PD-14)", () => {
    expect(CODEX_APP_SERVER_ARGS).toEqual(["app-server", "-c", "check_for_update_on_startup=false"]);
  });

  it("the real spawn passes the update-check flag and refreshInstall() finds a newly installed CLI", async () => {
    const savedPath = process.env.PATH;
    const log = join(realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-log-"))), "args.log");
    const dirA = mkdtempSync(join(tmpdir(), "ocw-codex-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "ocw-codex-b-"));
    // A stand-in `codex` that records which copy ran and its arguments, then exits (start then fails).
    for (const [dir, tag] of [
      [dirA, "A"],
      [dirB, "B"],
    ] as const) {
      writeFileSync(
        join(dir, "codex"),
        `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(tag)} + " " + process.argv.slice(2).join(" ") + "\\n");\n`,
        { mode: 0o755 },
      );
    }
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-rt-")));
    try {
      process.env.PATH = dirA;
      const runtime = new CodexRuntime();
      await expect(
        runtime.start({ sessionId: "s1", cwd, permissionMode: "default" }, () => undefined),
      ).rejects.toBeInstanceOf(RuntimeError);
      process.env.PATH = dirB;
      runtime.refreshInstall();
      await expect(
        runtime.start({ sessionId: "s2", cwd, permissionMode: "default" }, () => undefined),
      ).rejects.toBeInstanceOf(RuntimeError);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "A app-server -c check_for_update_on_startup=false",
        "B app-server -c check_for_update_on_startup=false",
      ]);
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it("refreshInstall() drops the catalog cache", async () => {
    const servers: CatalogAppServer[] = [];
    const runtime = new CodexRuntime({
      codexPath: "/usr/local/bin/codex",
      detect: async () => ({ id: "codex", installed: true, version: "0.160.0", loggedIn: true }),
      spawnAppServer: ({ env }) => {
        const s = new CatalogAppServer(env);
        servers.push(s);
        return s;
      },
    });
    await runtime.catalog();
    await runtime.catalog();
    expect(servers).toHaveLength(1);
    runtime.refreshInstall();
    await runtime.catalog();
    expect(servers).toHaveLength(2);
  });
});

// ------------------------------------------------------------------------------------------------
// 07.18 (D-02, D-08, PD-03, PD-10): a session runs under the CODEX_HOME of the slot the server chose.

const SLOT_A = "11111111-1111-4111-8111-111111111111";
const SLOT_B = "22222222-2222-4222-8222-222222222222";

function slotAccount(slotId: string, ref = `acct-${slotId.slice(0, 4)}`) {
  return {
    kind: "device_slot" as const,
    ref,
    label: `ChatGPT ${slotId.slice(0, 1)}`,
    slotId,
    codexHome: join(tmpdir(), "ocw-slots", slotId),
  };
}

function poolSetup(opts: { useApiKey?: boolean } = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-rt-")));
  const servers: FakeAppServer[] = [];
  const next: Array<(env: Record<string, string | undefined>) => FakeAppServer> = [];
  const events: SessionEvent[] = [];
  const signals: AccountSignal[] = [];
  /** Signals and events in the order the adapter produced them. */
  const order: string[] = [];
  const runtime = new CodexRuntime({
    codexPath: "/usr/local/bin/codex",
    ...(opts.useApiKey ? { useApiKey: true } : {}),
    // The fake app-server never exits on its own when its stdin closes: the refresh's grace, then the signal.
    slotRefreshExitGraceMs: 10,
    spawnAppServer: ({ env, args }) => {
      const s = (next.shift() ?? ((e) => new FakeAppServer(e)))(env);
      s.args = args ?? [];
      servers.push(s);
      return s;
    },
  });
  const start = async (account: RuntimeAccount | null | undefined) => {
    await runtime.start(
      {
        sessionId: "s1",
        cwd,
        permissionMode: "default",
        ...(account !== undefined ? { account } : {}),
        onAccountSignal: (sig) => {
          signals.push(sig);
          order.push(`signal:${sig.kind}`);
        },
      },
      (e) => {
        events.push(e);
        order.push(`event:${e.type}`);
      },
    );
    return servers[0] as FakeAppServer;
  };
  return { cwd, runtime, servers, next, events, signals, order, start };
}

describe("CodexRuntime — a session on a ChatGPT account slot (07.18 D-02, PD-03)", () => {
  it("spawns the app-server with CODEX_HOME = the slot's home, no API key and no OCW_*, then thread/start", async () => {
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    process.env.CODEX_API_KEY = "ck-should-not-leak";
    process.env.OCW_DEVICE_TOKEN = "device-secret";
    process.env.CODEX_HOME = "/parent/codex-home";
    // Even with the metered opt-in on, a slot session runs on the slot's subscription (D-15: subscriptions first).
    const { start } = poolSetup({ useApiKey: true });
    const account = slotAccount(SLOT_A);
    const server = await start(account);
    expect(server.env.CODEX_HOME).toBe(account.codexHome);
    expect(server.env.OPENAI_API_KEY).toBeUndefined();
    expect(server.env.CODEX_API_KEY).toBeUndefined();
    expect(Object.keys(server.env).filter((k) => k.startsWith("OCW_"))).toEqual(Object.keys(MARK));
    expect(server.received.map((m) => m.method).slice(0, 3)).toEqual([
      "initialize",
      "initialized",
      "thread/start",
    ]);
  });

  it("without an account the env is today's codexChildEnv (a parent CODEX_HOME passes through)", async () => {
    process.env.CODEX_HOME = "/parent/codex-home";
    process.env.OCW_DEVICE_TOKEN = "device-secret";
    const { start } = poolSetup();
    const server = await start(undefined);
    expect(server.env).toEqual({ ...codexChildEnv(process.env, false), ...MARK });
    expect(server.env.CODEX_HOME).toBe("/parent/codex-home");
    const nullAccount = poolSetup();
    const other = await nullAccount.start(null);
    expect(other.env).toEqual({ ...codexChildEnv(process.env, false), ...MARK });
  });

  it("a retired slot session wakes under the same slot home", async () => {
    const { start, runtime, servers } = poolSetup();
    const account = slotAccount(SLOT_A);
    await ranTurn(runtime, "s1", await start(account));
    await expect(runtime.retireIdle()).resolves.toBe(1);
    await runtime.prompt("s1", { promptId: "p1", text: "after the update" });
    await wait();
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env.CODEX_HOME).toBe(account.codexHome);
    expect(servers[1]?.received.map((m) => m.method)).toContain("thread/resume");
    await runtime.stopAll();
  });

  // 07.18-19 R1.7: a slot's credentials always live in its own auth.json (a linked config.toml could pick the keyring).
  it("runs a slot app-server with the file credential store; the device's own login keeps today's arguments", async () => {
    expect(CODEX_SLOT_APP_SERVER_ARGS).toEqual([
      ...CODEX_APP_SERVER_ARGS,
      "-c",
      'cli_auth_credentials_store="file"',
    ]);
    const { start, runtime, servers } = poolSetup();
    await start(slotAccount(SLOT_A));
    expect(servers[0]?.args).toEqual(CODEX_SLOT_APP_SERVER_ARGS);
    await expect(runtime.retireIdle()).resolves.toBe(1);
    await runtime.prompt("s1", { promptId: "p1", text: "again" });
    await wait();
    expect(servers[1]?.args).toEqual(CODEX_SLOT_APP_SERVER_ARGS);
    await runtime.stopAll();
    const own = poolSetup();
    await own.start(null);
    expect(own.servers[0]?.args).toEqual([]);
  });

  it("refuses a token account before spawning anything", async () => {
    const { runtime, cwd, servers } = poolSetup();
    await expect(
      runtime.start(
        {
          sessionId: "s1",
          cwd,
          permissionMode: "default",
          account: { kind: "token", ref: "r", label: "T", oauthToken: "x" },
        },
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(RuntimeError);
    expect(servers).toHaveLength(0);
  });
});

// 07.18-19 R1.7: Codex 0.172 serialises a refresh only inside one process (`refresh_lock`) and holds the cross-process
// `auth.json.lock` only for the commit ("network requests never hold it"). App-servers of one slot that start together
// would each see the same expiring token and exchange the same single-use refresh token; so they start one at a time,
// each holding the slot until its first authenticated read (`account/rateLimits/read`) has settled.
describe("CodexRuntime — app-servers of one slot start one at a time (07.18-19 R1.7)", () => {
  /** Holds its `account/rateLimits/read` answer until the test releases it. */
  class HeldReadServer extends FakeAppServer {
    release: () => void = () => undefined;
    fail = false;
    protected override handleExtra(m: Msg): boolean {
      if (m.method !== "account/rateLimits/read") return false;
      this.release = () =>
        this.fail
          ? this.send({ id: m.id, error: { code: -32000, message: "refresh failed" } })
          : this.send({ id: m.id, result: { rateLimits: { primary: null, secondary: null } } });
      return true;
    }
  }
  const startAs = (runtime: CodexRuntime, cwd: string, sessionId: string, account: RuntimeAccount) =>
    runtime.start({ sessionId, cwd, permissionMode: "default", account }, () => undefined);

  it("a second app-server of the same slot waits until the first one's read settled", async () => {
    const { runtime, cwd, servers, next } = poolSetup();
    next.push(
      (e) => new HeldReadServer(e),
      (e) => new HeldReadServer(e),
    );
    const first = startAs(runtime, cwd, "s1", slotAccount(SLOT_A, "acct-a1"));
    const second = startAs(runtime, cwd, "s2", slotAccount(SLOT_A, "acct-a2"));
    await first; // start() itself does not wait for the read
    await wait(20);
    expect(servers).toHaveLength(1);
    (servers[0] as HeldReadServer).release();
    await second;
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env.CODEX_HOME).toBe(slotAccount(SLOT_A).codexHome);
    (servers[1] as HeldReadServer).release();
    await runtime.stopAll();
  });

  it("other slots and the device's own login do not wait", async () => {
    const { runtime, cwd, servers, next } = poolSetup();
    next.push((e) => new HeldReadServer(e));
    await startAs(runtime, cwd, "s1", slotAccount(SLOT_A));
    await startAs(runtime, cwd, "s2", slotAccount(SLOT_B));
    await runtime.start({ sessionId: "s3", cwd, permissionMode: "default", account: null }, () => undefined);
    expect(servers).toHaveLength(3);
    await runtime.stopAll();
  });

  it("a failed read or a failed start frees the slot", async () => {
    const { runtime, cwd, servers, next } = poolSetup();
    const failing = new HeldReadServer({});
    failing.fail = true;
    next.push(() => failing);
    await startAs(runtime, cwd, "s1", slotAccount(SLOT_A));
    failing.release();
    await startAs(runtime, cwd, "s2", slotAccount(SLOT_A));
    expect(servers).toHaveLength(2);
    // A start whose thread/start is refused frees the slot as well.
    class RefusingServer extends FakeAppServer {
      protected override handleExtra(m: Msg): boolean {
        if (m.method !== "thread/start") return false;
        this.send({ id: m.id, error: { code: -32000, message: "no" } });
        return true;
      }
    }
    next.push((e) => new RefusingServer(e));
    await expect(startAs(runtime, cwd, "s3", slotAccount(SLOT_A))).rejects.toBeInstanceOf(RuntimeError);
    await startAs(runtime, cwd, "s4", slotAccount(SLOT_A));
    expect(servers).toHaveLength(4);
    await runtime.stopAll();
  });

  it("a slot session waking up takes its turn on the slot too", async () => {
    const { runtime, cwd, servers, next } = poolSetup();
    await startAs(runtime, cwd, "s1", slotAccount(SLOT_A));
    await ranTurn(runtime, "s1", servers[0]);
    await expect(runtime.retireIdle()).resolves.toBe(1);
    next.push((e) => new HeldReadServer(e));
    await startAs(runtime, cwd, "s2", slotAccount(SLOT_A));
    const prompt = runtime.prompt("s1", { promptId: "p1", text: "wake" });
    await wait(20);
    expect(servers).toHaveLength(2);
    (servers[1] as HeldReadServer).release();
    await prompt;
    await wait();
    expect(servers).toHaveLength(3);
    expect(servers[2]?.received.map((m) => m.method)).toContain("thread/resume");
    await runtime.stopAll();
  });
});

// 07.13.1.1.1 (D-07): the keep-alive renews an idle slot through a short-lived app-server of its own, never while a
// session's app-server of that slot runs (that process refreshes itself), and under the same slot lock as session starts.
describe("CodexRuntime.refreshSlot — idle slots only, under the slot lock (07.13.1.1.1 D-07)", () => {
  /** Answers `account/read` like Codex 0.172 for a signed-in ChatGPT account; can hold a session start's `initialize`. */
  class AccountServer extends FakeAppServer {
    holdInitialize = false;
    /** Answers the held `initialize` (true) or refuses it (false). */
    release: (ok: boolean) => void = () => undefined;
    protected override handleExtra(m: Msg): boolean {
      if (m.method === "initialize" && this.holdInitialize) {
        this.release = (ok) =>
          ok
            ? this.send({ id: m.id, result: { userAgent: "fake", codexHome: "/x" } })
            : this.send({ id: m.id, error: { code: -32000, message: "no" } });
        return true;
      }
      if (m.method === "account/read") {
        this.send({
          id: m.id,
          result: {
            account: { type: "chatgpt", email: "ana@example.com", planType: "plus" },
            requiresOpenaiAuth: true,
          },
        });
        return true;
      }
      return false;
    }
  }
  const startAs = (runtime: CodexRuntime, cwd: string, sessionId: string, account: RuntimeAccount) =>
    runtime.start({ sessionId, cwd, permissionMode: "default", account }, () => undefined);
  const refreshes = (servers: FakeAppServer[]) =>
    servers.filter((s) => s.received.some((m) => m.method === "account/read"));

  it("refreshSlot answers busy without spawning while a session of that slot has a live app-server", async () => {
    const { runtime, cwd, servers, next } = poolSetup();
    next.push((e) => new AccountServer(e));
    const account = slotAccount(SLOT_A);
    await startAs(runtime, cwd, "s1", account);
    await wait();
    await expect(runtime.refreshSlot(account.codexHome)).resolves.toBe("busy");
    expect(servers).toHaveLength(1);
    expect(refreshes(servers)).toEqual([]);
    await runtime.stopAll();
  });

  it("refreshSlot refreshes a slot whose only session is dormant (its app-server stopped while idle)", async () => {
    const { runtime, cwd, servers, next } = poolSetup();
    const account = slotAccount(SLOT_A);
    await startAs(runtime, cwd, "s1", account);
    await ranTurn(runtime, "s1", servers[0]);
    await expect(runtime.retireIdle()).resolves.toBe(1);
    next.push((e) => new AccountServer(e));
    await expect(runtime.refreshSlot(account.codexHome)).resolves.toEqual({ auth: "ok", planType: "plus" });
    expect(servers).toHaveLength(2);
    const refresh = servers[1] as FakeAppServer;
    expect(refresh.env.CODEX_HOME).toBe(account.codexHome);
    expect(refresh.env.OPENAI_API_KEY).toBeUndefined();
    expect(refresh.args).toEqual(CODEX_SLOT_APP_SERVER_ARGS);
    expect(refresh.received.find((m) => m.method === "account/read")?.params).toEqual({ refreshToken: true });
    expect(refresh.killed.length).toBeGreaterThan(0);
    // The session is still there and wakes on its next turn.
    await runtime.prompt("s1", { promptId: "p1", text: "wake" });
    await wait();
    expect(servers[2]?.received.map((m) => m.method)).toContain("thread/resume");
    await runtime.stopAll();
  });

  it("refreshSlot waits for the slot lock a session start holds: refreshes after a failed start, busy after a live one", async () => {
    for (const outcome of ["fails", "runs"] as const) {
      const { runtime, cwd, servers, next } = poolSetup();
      const starting = new AccountServer({});
      starting.holdInitialize = true;
      next.push(
        () => starting,
        (e) => new AccountServer(e),
      );
      const account = slotAccount(SLOT_A);
      // The start holds the slot from before its spawn; the session is not registered until its thread exists.
      const start = startAs(runtime, cwd, "s1", account).catch(() => "refused");
      await wait(5);
      let settled = false;
      const refresh = runtime.refreshSlot(account.codexHome).then((r) => {
        settled = true;
        return r;
      });
      await wait(20);
      expect(settled, outcome).toBe(false);
      expect(servers).toHaveLength(1);
      starting.release(outcome === "runs");
      if (outcome === "fails") {
        await expect(start).resolves.toBe("refused");
        await expect(refresh).resolves.toEqual({ auth: "ok", planType: "plus" });
        expect(refreshes(servers)).toEqual([servers[1]]);
      } else {
        await start;
        await expect(refresh).resolves.toBe("busy");
        expect(servers).toHaveLength(1);
      }
      await runtime.stopAll();
    }
  });

  // Review MD-05: a Reconnect sign-in on an existing slot and the keep-alive's refresh never run Codex on the same
  // CODEX_HOME at once (the old grant's refresh could overwrite the new sign-in's auth.json).
  it("withSlotLock (a sign-in) and refreshSlot of the same slot run one after the other", async () => {
    const { runtime, servers, next } = poolSetup();
    const home = slotAccount(SLOT_A).codexHome;
    let release: () => void = () => undefined;
    const signIn = runtime.withSlotLock(
      home,
      () =>
        new Promise<string>((r) => {
          release = () => r("signed in");
        }),
    );
    next.push((e) => new AccountServer(e));
    let settled = false;
    const refresh = runtime.refreshSlot(home).then((r) => {
      settled = true;
      return r;
    });
    await wait(20);
    expect(settled).toBe(false);
    expect(servers).toHaveLength(0);
    release();
    await expect(signIn).resolves.toBe("signed in");
    await expect(refresh).resolves.toEqual({ auth: "ok", planType: "plus" });
    // Another slot is never held by it.
    let other = false;
    const held = runtime.withSlotLock(home, () => new Promise<void>(() => undefined));
    void held;
    await runtime.withSlotLock(slotAccount(SLOT_B).codexHome, async () => {
      other = true;
    });
    expect(other).toBe(true);
    await runtime.stopAll();
  });

  it("other slots and a slot with no session refresh at once", async () => {
    const { runtime, cwd, servers, next } = poolSetup();
    await startAs(runtime, cwd, "s1", slotAccount(SLOT_A));
    next.push((e) => new AccountServer(e));
    await expect(runtime.refreshSlot(slotAccount(SLOT_B).codexHome)).resolves.toEqual({
      auth: "ok",
      planType: "plus",
    });
    expect(servers[1]?.env.CODEX_HOME).toBe(slotAccount(SLOT_B).codexHome);
    await runtime.stopAll();
  });
});

describe("CodexRuntime — useAccount moves the thread to another slot between turns (07.18 D-08, PD-03, A-02)", () => {
  const sessionEnds = (events: SessionEvent[]) =>
    events.filter(
      (e) =>
        (e.type === "session.error" && e.message !== ACCOUNT_SWITCH_FAILED_MESSAGE) ||
        (e.type === "session.state" && (e.status === "completed" || e.status === "failed")),
    );
  const methods = (s: FakeAppServer | undefined) =>
    (s?.received ?? []).map((m) => m.method).filter((m) => m !== "account/rateLimits/read");

  it("another slot: stops the idle app-server, then the next prompt resumes the same thread under the new home", async () => {
    const { start, runtime, servers, events } = poolSetup();
    const a = await start(slotAccount(SLOT_A));
    const startParams = a.received.find((m) => m.method === "thread/start")?.params;
    const b = slotAccount(SLOT_B);
    await runtime.useAccount("s1", b);
    expect(a.killed).toEqual(["SIGTERM"]);
    expect(servers).toHaveLength(1);
    await wait();
    expect(sessionEnds(events)).toEqual([]);

    await runtime.prompt("s1", { promptId: "p1", text: "go on" });
    await wait();
    expect(servers).toHaveLength(2);
    const next = servers[1] as FakeAppServer;
    expect(next.env.CODEX_HOME).toBe(b.codexHome);
    expect(methods(next)).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    expect(next.received.find((m) => m.method === "thread/resume")?.params).toEqual({
      ...startParams,
      threadId: "thread-1",
    });
    next.completeTurn();
    await wait();
    expect(events.filter((e) => e.type === "prompt.completed")).toEqual([
      expect.not.objectContaining({ isError: true }),
    ]);
    expect(sessionEnds(events)).toEqual([]);
    await runtime.stop("s1");
    expect(next.killed).toContain("SIGTERM");
  });

  it("the same slot changes nothing", async () => {
    const { start, runtime, servers } = poolSetup();
    const a = await start(slotAccount(SLOT_A));
    await runtime.useAccount("s1", slotAccount(SLOT_A));
    await runtime.prompt("s1", { promptId: "p1", text: "same" });
    await wait();
    expect(a.killed).toEqual([]);
    expect(servers).toHaveLength(1);
    expect(methods(a)).toContain("turn/start");
    await runtime.stopAll();
  });

  it("null resumes under the device's default Codex home (no CODEX_HOME override)", async () => {
    process.env.CODEX_HOME = "/parent/codex-home";
    const { start, runtime, servers } = poolSetup();
    await start(slotAccount(SLOT_A));
    await runtime.useAccount("s1", null);
    await runtime.prompt("s1", { promptId: "p1", text: "on my login" });
    await wait();
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env).toEqual({ ...codexChildEnv(process.env, false), ...MARK });
    expect(methods(servers[1])).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    await runtime.stopAll();
  });

  it("asked during a turn, the switch waits for it and the queued prompt runs on the new slot", async () => {
    const { start, runtime, servers, events } = poolSetup();
    const a = await start(slotAccount(SLOT_A));
    await runtime.prompt("s1", { promptId: "p1", text: "long" });
    await wait();
    const b = slotAccount(SLOT_B);
    await runtime.useAccount("s1", b);
    await runtime.prompt("s1", { promptId: "p2", text: "next" });
    await wait();
    expect(a.killed).toEqual([]);
    expect(servers).toHaveLength(1);

    a.completeTurn();
    await wait(20);
    expect(a.killed).toEqual(["SIGTERM"]);
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env.CODEX_HOME).toBe(b.codexHome);
    expect(methods(servers[1])).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    expect(methods(a).filter((m) => m === "turn/start")).toHaveLength(1);
    expect(sessionEnds(events)).toEqual([]);
    await runtime.stopAll();
  });

  it("a resume that fails under the new slot fails the turn with the A-02 message and starts no new thread", async () => {
    const { start, runtime, servers, next, events } = poolSetup();
    await start(slotAccount(SLOT_A));
    class NoThread extends FakeAppServer {
      protected override handleExtra(m: Msg): boolean {
        if (m.method !== "thread/resume") return false;
        this.send({ id: m.id, error: { code: -32000, message: "no rollout found" } });
        return true;
      }
    }
    next.push((env) => new NoThread(env));
    await runtime.useAccount("s1", slotAccount(SLOT_B));
    await runtime.prompt("s1", { promptId: "p1", text: "go on" });
    await wait(20);
    const failing = servers[1] as FakeAppServer;
    expect(failing).toBeInstanceOf(NoThread);
    expect(methods(failing)).not.toContain("thread/start");
    expect(methods(failing)).not.toContain("turn/start");
    expect(failing.killed).toContain("SIGTERM");
    expect(events.filter((e) => e.type === "session.error")).toEqual([
      { type: "session.error", message: ACCOUNT_SWITCH_FAILED_MESSAGE },
    ]);
    expect(events.filter((e) => e.type === "prompt.completed")).toEqual([
      expect.objectContaining({ promptId: "p1", isError: true }),
    ]);
    expect(events.some((e) => e.type === "session.state" && e.status === "failed")).toBe(false);
    expect(runtime.activeTurns()).toBe(0);
    await runtime.stopAll();
  });

  it("refuses a token account and a stopping session", async () => {
    const { start, runtime } = poolSetup();
    await start(slotAccount(SLOT_A));
    await expect(
      runtime.useAccount("s1", { kind: "token", ref: "r", label: "T", oauthToken: "x" }),
    ).rejects.toBeInstanceOf(RuntimeError);
    await runtime.stop("s1");
    await expect(runtime.useAccount("s1", null)).rejects.toBeInstanceOf(RuntimeError);
  });
});

describe("CodexRuntime — account limits and usage (07.18 D-07, D-09, PD-09, PD-23)", () => {
  const RESET = 1_795_000_000;
  const RATE_LIMITS = {
    rateLimits: {
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: RESET },
      secondary: { usedPercent: 60, windowDurationMins: 10_080, resetsAt: RESET + 86_400 },
      planType: "plus",
    },
  };
  /** Answers `account/rateLimits/read` as Codex does for a ChatGPT account. */
  class RateLimitServer extends FakeAppServer {
    protected override handleExtra(m: Msg): boolean {
      if (m.method !== "account/rateLimits/read") return false;
      this.send({ id: m.id, result: RATE_LIMITS });
      return true;
    }
  }
  const usageSignals = (signals: AccountSignal[]) =>
    signals.filter((x): x is Extract<AccountSignal, { kind: "usage" }> => x.kind === "usage");
  const limited = (signals: AccountSignal[]) => signals.filter((x) => x.kind === "limited");
  const failTurn = (server: FakeAppServer, codexErrorInfo: string) => {
    const error = { message: "You've hit your usage limit.", codexErrorInfo, additionalDetails: null };
    server.notify("error", { threadId: "thread-1", turnId: "turn-1", willRetry: false, error });
    server.notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "failed", items: [], error },
    });
  };

  it("after a slot app-server starts it reads the rate limits once and reports them as usage", async () => {
    const { start, next, signals } = poolSetup();
    next.push((env) => new RateLimitServer(env));
    const server = await start(slotAccount(SLOT_A));
    await wait();
    expect(server.received.filter((m) => m.method === "account/rateLimits/read")).toHaveLength(1);
    expect(usageSignals(signals)).toEqual([
      {
        kind: "usage",
        usage: {
          windows: [
            { kind: "primary", usedPercent: 25, resetsAt: new Date(RESET * 1000).toISOString() },
            { kind: "secondary", usedPercent: 60, resetsAt: new Date((RESET + 86_400) * 1000).toISOString() },
          ],
          at: expect.any(String),
        },
      },
    ]);
  });

  it("a session on the device's own login reads no rate limits", async () => {
    const { start, next } = poolSetup();
    next.push((env) => new RateLimitServer(env));
    const server = await start(null);
    await wait();
    expect(server.received.map((m) => m.method)).not.toContain("account/rateLimits/read");
  });

  it("an app-server woken under the next slot reads its rate limits once", async () => {
    const { start, runtime, servers, next } = poolSetup();
    await start(slotAccount(SLOT_A));
    next.push((env) => new RateLimitServer(env));
    await runtime.useAccount("s1", slotAccount(SLOT_B));
    await runtime.prompt("s1", { promptId: "p1", text: "go on" });
    await wait();
    expect(servers[1]?.received.filter((m) => m.method === "account/rateLimits/read")).toHaveLength(1);
    await runtime.stopAll();
  });

  it("account/rateLimits/updated reports usage, merged with the windows it leaves out", async () => {
    const { start, signals } = poolSetup();
    const server = await start(slotAccount(SLOT_A));
    server.notify("account/rateLimits/updated", RATE_LIMITS);
    server.notify("account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent: 80, resetsAt: RESET } },
    });
    await wait();
    const last = usageSignals(signals).at(-1);
    expect(last?.usage.windows).toEqual([
      { kind: "primary", usedPercent: 80, resetsAt: new Date(RESET * 1000).toISOString() },
      { kind: "secondary", usedPercent: 60, resetsAt: new Date((RESET + 86_400) * 1000).toISOString() },
    ]);
  });

  it("a usage-limit turn signals limited once, before its prompt.completed, with the exhausted window's reset", async () => {
    const { start, runtime, signals, order } = poolSetup();
    const server = await start(slotAccount(SLOT_A));
    server.notify("account/rateLimits/updated", {
      rateLimits: {
        primary: { usedPercent: 100, resetsAt: RESET },
        secondary: { usedPercent: 30, resetsAt: null },
      },
    });
    await runtime.prompt("s1", { promptId: "p1", text: "work" });
    await wait();
    failTurn(server, "usageLimitExceeded");
    await wait();
    expect(limited(signals)).toEqual([
      {
        kind: "limited",
        promptId: "p1",
        reason: "usage_limit",
        resetsAt: new Date(RESET * 1000).toISOString(),
      },
    ]);
    expect(order.indexOf("signal:limited")).toBeLessThan(order.indexOf("event:prompt.completed"));
    expect(order.indexOf("signal:limited")).toBeGreaterThan(order.indexOf("event:prompt.started"));

    // The next turn may be limited again (once per turn).
    await runtime.prompt("s1", { promptId: "p2", text: "again" });
    await wait();
    failTurn(server, "usageLimitExceeded");
    await wait();
    expect(limited(signals).map((x) => (x.kind === "limited" ? x.promptId : null))).toEqual(["p1", "p2"]);
    await runtime.stopAll();
  });

  it("unauthorized signals auth_failed; a rate limit Codex retries signals nothing", async () => {
    const { start, runtime, signals } = poolSetup();
    const server = await start(slotAccount(SLOT_A));
    await runtime.prompt("s1", { promptId: "p1", text: "work" });
    await wait();
    server.notify("error", {
      threadId: "thread-1",
      turnId: "turn-1",
      willRetry: true,
      error: { message: "retrying", codexErrorInfo: "usageLimitExceeded", additionalDetails: null },
    });
    await wait();
    expect(limited(signals)).toEqual([]);
    failTurn(server, "unauthorized");
    await wait();
    expect(limited(signals)).toEqual([
      { kind: "limited", promptId: "p1", reason: "auth_failed", resetsAt: null },
    ]);
    await runtime.stopAll();
  });
});

describe("CodexRuntime.catalog() — under a slot when the default home is signed out (07.18 D-02)", () => {
  const make = (o: { loggedIn: boolean; home: string | null }) => {
    const servers: CatalogAppServer[] = [];
    const asked: number[] = [];
    const runtime = new CodexRuntime({
      detect: async () => ({ id: "codex", installed: true, version: "0.160.0", loggedIn: o.loggedIn }),
      catalogHome: async () => {
        asked.push(1);
        return o.home;
      },
      spawnAppServer: ({ env, args }) => {
        const s = new CatalogAppServer(env);
        s.args = args ?? [];
        servers.push(s);
        return s;
      },
    });
    return { runtime, servers, asked };
  };

  it("pins the file credential store for a slot's catalog (07.18-19 R1.7)", async () => {
    const { runtime, servers } = make({ loggedIn: false, home: "/tmp/ocw-slots/a" });
    await runtime.catalog();
    expect(servers[0]?.args).toEqual(CODEX_SLOT_APP_SERVER_ARGS);
  });

  it("collects model/list with CODEX_HOME = the slot's home, never a thread or a turn", async () => {
    const { runtime, servers } = make({ loggedIn: false, home: "/tmp/ocw-slots/a" });
    const catalog = await runtime.catalog();
    expect(catalog?.models).toHaveLength(MODEL_LIST.data.length);
    expect(servers).toHaveLength(1);
    expect(servers[0]?.env.CODEX_HOME).toBe("/tmp/ocw-slots/a");
    expect(servers[0]?.env.OPENAI_API_KEY).toBeUndefined();
    const methods = servers[0]?.received.map((m) => m.method) ?? [];
    expect(methods.filter((m) => m?.startsWith("thread/") || m?.startsWith("turn/"))).toEqual([]);
  });

  it("no signed-in slot: null without spawning", async () => {
    const { runtime, servers } = make({ loggedIn: false, home: null });
    expect(await runtime.catalog()).toBeNull();
    expect(servers).toHaveLength(0);
  });

  it("a signed-in default home never asks for a slot", async () => {
    process.env.CODEX_HOME = "/parent/codex-home";
    const { runtime, servers, asked } = make({ loggedIn: true, home: "/tmp/ocw-slots/a" });
    await runtime.catalog();
    expect(asked).toEqual([]);
    expect(servers[0]?.env.CODEX_HOME).toBe("/parent/codex-home");
  });
});

// ------------------------------------------------------------------------------------------------
// 07.13-14 (D-08, PD-08, PD-23, A-1 … A-3): a browser-enabled session's app-server starts the `ocw-runtime browser-mcp`
// shim through `-c mcp_servers.ocw_browser.*`; Codex's requests about our own server are answered, any other server's
// declined. The shim and the manager are tested in browser/; here the browser tools are a scripted stand-in.

const BROWSER_SID = "33333333-3333-4333-8333-333333333333";
const SHIM = { command: "/opt/node/bin/node", entry: ["/opt/ocw/ocw-runtime.mjs"], home: "/home/u/.ocw" };

interface ScriptedBrowser extends SessionBrowserTools {
  setAvailable(on: boolean): void;
  readonly imageInput: boolean[];
  readonly tokenFile: string;
  readonly token: string;
}

/** A `SessionBrowserTools` with a real 0600 token file and a switch for `available`. */
function scriptedBrowser(available: boolean): ScriptedBrowser {
  const dir = mkdtempSync(join(tmpdir(), "ocw-codex-browser-"));
  const token = "ab".repeat(32);
  const tokenFile = join(dir, "shim-token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  let on = available;
  const callbacks = new Set<(a: boolean) => void>();
  const imageInput: boolean[] = [];
  return {
    get available() {
      return on;
    },
    call: async () => {
      throw new Error("the adapter never calls the tools itself");
    },
    markUnavailable: () => {
      on = false;
    },
    onAvailableChange: (cb) => {
      callbacks.add(cb);
      return () => callbacks.delete(cb);
    },
    setImageInput: (v) => imageInput.push(v),
    shimTokenFile: async () => tokenFile,
    setAvailable(v) {
      on = v;
      for (const cb of callbacks) cb(v);
    },
    imageInput,
    tokenFile,
    token,
  };
}

function browserSetup(over: { catalog?: boolean } = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-rt-")));
  const servers: CatalogAppServer[] = [];
  const events: SessionEvent[] = [];
  const runtime = new CodexRuntime({
    codexPath: "/usr/local/bin/codex",
    browserShim: SHIM,
    detect: async () => ({ id: "codex", installed: true, version: "0.172.0", loggedIn: true }),
    spawnAppServer: ({ env, args }) => {
      const s = new CatalogAppServer(env);
      s.args = args ?? [];
      servers.push(s);
      return s;
    },
  });
  const start = async (
    browser: SessionBrowserTools | undefined,
    extra: { account?: RuntimeAccount; model?: string } = {},
  ) => {
    if (over.catalog) await runtime.catalog();
    await runtime.start(
      {
        sessionId: BROWSER_SID,
        cwd,
        permissionMode: "default",
        ...(browser ? { browser } : {}),
        ...extra,
      },
      (e) => events.push(e),
    );
    return servers[servers.length - 1] as CatalogAppServer;
  };
  return { cwd, runtime, servers, events, start };
}

const toml = (s: string) => JSON.stringify(s);
const browserOverrides = (tokenFile: string, shim = SHIM) => [
  "-c",
  `mcp_servers.ocw_browser.command=${toml(shim.command)}`,
  "-c",
  `mcp_servers.ocw_browser.args=[${[...shim.entry, "browser-mcp"].map(toml).join(",")}]`,
  "-c",
  `mcp_servers.ocw_browser.env={OCW_BROWSER_SESSION=${toml(BROWSER_SID)},OCW_BROWSER_TOKEN_FILE=${toml(tokenFile)},OCW_HOME=${toml(shim.home)}}`,
  "-c",
  'mcp_servers.ocw_browser.default_tools_approval_mode="approve"',
  "-c",
  "mcp_servers.ocw_browser.tool_timeout_sec=960",
];

describe("CodexRuntime — the Work Zone browser through the stdio shim (07.13-14, PD-08)", () => {
  it("a session with the browser available starts the shim with -c overrides; the token is never in argv", async () => {
    const { start, runtime } = browserSetup();
    const browser = scriptedBrowser(true);
    const server = await start(browser);
    expect(server.args).toEqual([...CODEX_APP_SERVER_ARGS, ...browserOverrides(browser.tokenFile)]);
    expect(server.args.join(" ")).not.toContain(browser.token);
    expect(Object.values(server.env).join(" ")).not.toContain(browser.token);
    await runtime.stopAll();
  });

  it("a slot session gets the slot's arguments plus the same overrides", async () => {
    const { start, runtime } = browserSetup();
    const browser = scriptedBrowser(true);
    const server = await start(browser, { account: slotAccount(SLOT_A) });
    expect(server.args).toEqual([...CODEX_SLOT_APP_SERVER_ARGS, ...browserOverrides(browser.tokenFile)]);
    await runtime.stopAll();
  });

  it("without the browser, or with it unavailable, the arguments are today's", async () => {
    const none = browserSetup();
    expect((await none.start(undefined)).args).toEqual([]);
    const off = browserSetup();
    expect((await off.start(scriptedBrowser(false))).args).toEqual([]);
    const slot = browserSetup();
    expect((await slot.start(scriptedBrowser(false), { account: slotAccount(SLOT_A) })).args).toEqual(
      CODEX_SLOT_APP_SERVER_ARGS,
    );
    await Promise.all([none.runtime.stopAll(), off.runtime.stopAll(), slot.runtime.stopAll()]);
  });

  it("codexBrowserArgs quotes every value as TOML (a Windows path keeps its backslashes)", () => {
    const shim = {
      command: "C:\\Program Files\\nodejs\\node.exe",
      entry: ['C:\\Users\\Ana "A"\\ocw\\ocw-runtime.mjs'],
      home: "C:\\Users\\Ana\\.ocw",
    };
    const args = codexBrowserArgs(shim, { sessionId: BROWSER_SID, tokenFile: "C:\\o\\run\\x\\shim-token" });
    expect(args).toEqual(browserOverrides("C:\\o\\run\\x\\shim-token", shim));
    expect(args[1]).toBe('mcp_servers.ocw_browser.command="C:\\\\Program Files\\\\nodejs\\\\node.exe"');
    const withDir = codexBrowserArgs(
      { ...SHIM, browsersDir: "/srv/browsers" },
      { sessionId: BROWSER_SID, tokenFile: "/t" },
    );
    expect(withDir[5]).toContain('OCW_BROWSERS_DIR="/srv/browsers"');
  });

  it("accepts an elicitation from ocw_browser and declines any other server's, or ours without the overrides", async () => {
    const { start, runtime } = browserSetup();
    const server = await start(scriptedBrowser(true));
    const ask = (serverName: string) =>
      server.request("mcpServer/elicitation/request", {
        threadId: "thread-1",
        turnId: "turn-1",
        serverName,
        mode: "form",
        message: `Allow the ${serverName} MCP server to run tool "open"?`,
        requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "open", tool_params: { url: "x" } },
      });
    expect((await ask("ocw_browser")).result).toEqual({ action: "accept", content: {}, _meta: null });
    expect((await ask("other")).result).toEqual({ action: "decline", content: null, _meta: null });
    await runtime.stopAll();

    const off = browserSetup();
    const plain = await off.start(undefined);
    const r = await plain.request("mcpServer/elicitation/request", {
      serverName: "ocw_browser",
      mode: "form",
    });
    expect(r.result).toEqual({ action: "decline", content: null, _meta: null });
    await off.runtime.stopAll();
  });

  it("answers item/tool/requestUserInput only for an ocw_browser tool call; unknown methods stay -32601", async () => {
    const { start, runtime } = browserSetup();
    const server = await start(scriptedBrowser(true));
    const item = (id: string, srv: string) =>
      server.notify("item/started", {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { type: "mcpToolCall", id, server: srv, tool: "open", status: "inProgress", arguments: {} },
      });
    item("call_ours", "ocw_browser");
    item("call_theirs", "other");
    await wait();
    const questions = [
      { id: "q1", header: "Approve", question: "Run it?", options: [{ label: "Deny" }, { label: "Allow" }] },
      { id: "q2", header: "Free", question: "Why?", options: null },
    ];
    const ours = await server.request("item/tool/requestUserInput", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "call_ours",
      questions,
    });
    expect(ours.result).toEqual({ answers: { q1: { answers: ["Allow"] } } });
    const theirs = await server.request("item/tool/requestUserInput", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "call_theirs",
      questions,
    });
    expect(theirs.result).toEqual({ answers: {} });
    const unknown = await server.request("item/tool/somethingElse", {});
    expect(unknown.error).toMatchObject({ code: -32601 });
    await runtime.stopAll();
  });

  it("a browser that becomes available later is offered from the next turn: restart + thread/resume of the same thread", async () => {
    const { start, runtime, servers, events } = browserSetup();
    const browser = scriptedBrowser(false);
    const first = await start(browser);
    expect(first.args).toEqual([]);
    await ranTurn(runtime, BROWSER_SID, first);
    browser.setAvailable(true);
    await runtime.prompt(BROWSER_SID, { promptId: "p1", text: "open the app" });
    await wait(20);
    expect(servers).toHaveLength(2);
    const second = servers[1] as CatalogAppServer;
    expect(first.killed).toContain("SIGTERM");
    expect(second.args).toEqual([...CODEX_APP_SERVER_ARGS, ...browserOverrides(browser.tokenFile)]);
    expect(second.received.map((m) => m.method)).toEqual([
      "initialize",
      "initialized",
      "thread/resume",
      "turn/start",
    ]);
    expect(second.received[2]?.params).toMatchObject({ threadId: "thread-1" });
    // The restart is not the session's end.
    expect(events.some((e) => e.type === "session.state" && e.status === "completed")).toBe(false);
    second.completeTurn();
    await wait();

    // Withdrawn: the next turn runs on an app-server without the overrides.
    browser.setAvailable(false);
    await runtime.prompt(BROWSER_SID, { promptId: "p2", text: "again" });
    await wait(20);
    expect(servers).toHaveLength(3);
    expect(servers[2]?.args).toEqual([]);
    await runtime.stopAll();
  });

  it("never restarts inside a turn: a change while a turn runs waits for the next one", async () => {
    const { start, runtime, servers } = browserSetup();
    const browser = scriptedBrowser(false);
    const server = await start(browser);
    await runtime.prompt(BROWSER_SID, { promptId: "p1", text: "work" });
    await wait();
    browser.setAvailable(true);
    await runtime.steer(BROWSER_SID, { promptId: "p1b", text: "steer" });
    await wait();
    expect(servers).toHaveLength(1);
    server.completeTurn();
    await wait();
    await runtime.prompt(BROWSER_SID, { promptId: "p2", text: "next" });
    await wait(20);
    expect(servers).toHaveLength(2);
    await runtime.stopAll();
  });

  it("passes the model's imageInput from the catalog to setImageInput (unknown model = false)", async () => {
    const withCatalog = browserSetup({ catalog: true });
    const browser = scriptedBrowser(true);
    await withCatalog.start(browser, { model: "gpt-6-sol" });
    expect(browser.imageInput.at(-1)).toBe(true);
    await withCatalog.runtime.stopAll();

    const unknown = browserSetup({ catalog: true });
    const other = scriptedBrowser(true);
    await unknown.start(other); // the fake reports gpt-test, which the catalog does not list
    expect(other.imageInput.at(-1)).toBe(false);
    await unknown.runtime.stopAll();
  });
});

describe("CodexRuntime — the recorded browser-mcp turns replay through the adapter (codex-cli 0.172.0, 07.13-04)", () => {
  /** One prompt over a replay of `file` with the browser available; returns the events and what the adapter sent. */
  async function replayBrowser(file: string) {
    const lines = loadFixture(file);
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-codex-replay-")));
    let server: ReplayAppServer | null = null;
    const events: SessionEvent[] = [];
    const runtime = new CodexRuntime({
      browserShim: SHIM,
      spawnAppServer: () => {
        server = new ReplayAppServer(lines);
        return server;
      },
    });
    // Both original browser recordings use the plan policy (read-only, on-request, user).
    await new Promise<void>((resolve, reject) => {
      void runtime
        .start(
          { sessionId: BROWSER_SID, cwd, permissionMode: "plan", browser: scriptedBrowser(true) },
          (ev) => {
            events.push(ev);
            if (ev.type === "prompt.completed") resolve();
          },
        )
        .then(() => runtime.prompt(BROWSER_SID, { promptId: "prompt-1", text: recordedPrompt(lines) }))
        .catch(reject);
    });
    await runtime.stopAll();
    return { lines, events, sent: (server as unknown as ReplayAppServer).sent };
  }

  it.each(["codex-0.172.0.browser-mcp.rpc.jsonl", "codex-0.172.0.browser-mcp.prompt-mode.rpc.jsonl"])(
    "%s: both browser calls complete, every server request answered as recorded",
    async (file) => {
      const { lines, events, sent } = await replayBrowser(file);
      const requests = lines.filter((l) => l.dir === "in" && l.msg.method && l.msg.id !== undefined);
      for (const req of requests) {
        const recorded = lines.find((l) => l.dir === "out" && l.msg.id === req.msg.id && !l.msg.method);
        const answered = sent.find((m) => m.id === req.msg.id && !m.method);
        expect(answered?.result).toEqual(recorded?.msg.result);
      }
      const completed = events.filter((e) => e.type === "tool.completed");
      expect(completed).toHaveLength(2);
      expect(completed.every((e) => e.type === "tool.completed" && e.ok)).toBe(true);
      expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({ promptId: "prompt-1" });
    },
  );
});

// ------------------------------------------------------------------------------------------------
// 07.18.1 (D-04, D-07, ADR-0057): a session on a `proxy` account runs `codex app-server` against the API's model proxy
// with OpenAI's documented SIWC provider overrides (only `base_url` changed); no ChatGPT login and no slot.

// A proxy-credential-shaped value joined at runtime, so no credential literal lives in the repo.
const PROXY_TOKEN = ["eyJhbGciOiJFZERTQSJ9", "eyJ0eXAiOiJtb2RlbF9wcm94eSJ9", "c2lnbmF0dXJl"].join(".");
const PROXY_TOKEN_2 = ["eyJhbGciOiJFZERTQSJ9", "eyJ0eXAiOiJyZW5ld2VkIn0", "c2lnbmF0dXJlMg"].join(".");
const OPENAI_PROXY_BASE = "https://ocw.example.com/api/v1/model-proxy/openai/v1";
const HOUR_MS = 3_600_000;

function proxyAccount(
  o: { token?: string; ref?: string; hoursLeft?: number; provider?: "chatgpt" | "claude" } = {},
): RuntimeAccount {
  return {
    kind: "proxy",
    ref: o.ref ?? "acct-pool-1",
    label: "ChatGPT pool",
    provider: o.provider ?? "chatgpt",
    token: o.token ?? PROXY_TOKEN,
    expiresAt: new Date(Date.now() + (o.hoursLeft ?? 12) * HOUR_MS).toISOString(),
    baseUrl: OPENAI_PROXY_BASE,
  };
}

describe("CodexRuntime — a proxied session (07.18.1 D-04, D-07)", () => {
  it("says it runs device_slot and proxy accounts", () => {
    expect(new CodexRuntime().capabilities.supportsAccounts).toEqual(["device_slot", "proxy"]);
  });

  it("spawns the app-server with the proxy provider, the credential only in its env and no CODEX_HOME slot", async () => {
    delete process.env.CODEX_HOME;
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    process.env.OCW_DEVICE_TOKEN = "device-secret";
    const { start, runtime } = poolSetup({ useApiKey: true });
    const server = await start(proxyAccount());
    await wait();
    expect(server.args).toEqual(codexProxyArgs(OPENAI_PROXY_BASE));
    expect(server.env).toEqual({ ...codexProxyEnv(process.env, PROXY_TOKEN), ...MARK });
    expect(server.env.CODEX_OCW_PROXY_TOKEN).toBe(PROXY_TOKEN);
    expect(server.env.CODEX_HOME).toBeUndefined();
    expect(server.env.OPENAI_API_KEY).toBeUndefined();
    for (const arg of server.args) expect(arg).not.toContain(PROXY_TOKEN);
    expect(server.received.map((m) => m.method)).toEqual(["initialize", "initialized", "thread/start"]);
    await runtime.stopAll();
  });

  it("sends no account/rateLimits/read and never a service tier, even when the session asked for fast mode", async () => {
    const { runtime, servers, cwd } = poolSetup();
    await runtime.start(
      { sessionId: "s1", cwd, permissionMode: "default", fastMode: true, account: proxyAccount() },
      () => undefined,
    );
    const server = servers[0] as FakeAppServer;
    expect(server.received.find((m) => m.method === "thread/start")?.params).not.toHaveProperty(
      "serviceTier",
    );
    await runtime.prompt("s1", { promptId: "p1", text: "work" });
    await wait();
    expect(turnStarts(server)[0]?.params).not.toHaveProperty("serviceTier");
    expect(server.received.map((m) => m.method)).not.toContain("account/rateLimits/read");
    await runtime.stopAll();
  });

  it("review clients WR-04: configure drops fast mode on a proxied session and applies the rest of the patch", async () => {
    const { start, runtime, servers } = poolSetup();
    await start(proxyAccount());
    await expect(
      runtime.configure("s1", { fastMode: true, permissionMode: "acceptEdits" }),
    ).resolves.toBeUndefined();
    await runtime.configure("s1", { fastMode: false });
    await runtime.prompt("s1", { promptId: "p1", text: "work" });
    await wait();
    const params = turnStarts(servers[0] as FakeAppServer)[0]?.params as Record<string, unknown> | undefined;
    expect(params).not.toHaveProperty("serviceTier");
    expect(params).toMatchObject({ sandboxPolicy: { type: "workspaceWrite" } });
    await runtime.stopAll();
  });

  it("with the browser available the shim's overrides follow the proxy's", async () => {
    const { start, runtime } = browserSetup();
    const browser = scriptedBrowser(true);
    const server = await start(browser, { account: proxyAccount() });
    expect(server.args).toEqual([
      ...codexProxyArgs(OPENAI_PROXY_BASE),
      ...browserOverrides(browser.tokenFile),
    ]);
    await runtime.stopAll();
  });

  it("refuses a proxy account of another provider before spawning anything", async () => {
    const { runtime, cwd, servers } = poolSetup();
    await expect(
      runtime.start(
        { sessionId: "s1", cwd, permissionMode: "default", account: proxyAccount({ provider: "claude" }) },
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(RuntimeError);
    expect(servers).toHaveLength(0);
  });

  it("the device_slot and own-login spawns keep their 07.18 arguments and env (regression)", async () => {
    delete process.env.CODEX_HOME;
    const slot = poolSetup();
    const account = slotAccount(SLOT_A);
    const slotServer = await slot.start(account);
    expect(slotServer.args).toEqual(CODEX_SLOT_APP_SERVER_ARGS);
    expect(slotServer.env).toEqual({
      ...codexChildEnv(process.env, false),
      CODEX_HOME: account.codexHome,
      ...MARK,
    });
    await slot.runtime.stopAll();
    const own = poolSetup();
    const ownServer = await own.start(null);
    expect(ownServer.args).toEqual([]);
    expect(ownServer.env).toEqual({ ...codexChildEnv(process.env, false), ...MARK });
    expect(ownServer.env.CODEX_OCW_PROXY_TOKEN).toBeUndefined();
    await own.runtime.stopAll();
  });
});

describe("CodexRuntime — proxy credential renewal and account transitions between turns (07.18.1 D-04, D-09, D-11)", () => {
  const sessionEnds = (events: SessionEvent[]) =>
    events.filter(
      (e) =>
        (e.type === "session.error" && e.message !== ACCOUNT_SWITCH_FAILED_MESSAGE) ||
        (e.type === "session.state" && (e.status === "completed" || e.status === "failed")),
    );
  const methods = (s: FakeAppServer | undefined) =>
    (s?.received ?? []).map((m) => m.method).filter((m) => m !== "account/rateLimits/read");

  it("no restart while the launched credential has 4 h or more left: a fresh one is only kept", async () => {
    const { start, runtime, servers } = poolSetup();
    const a = await start(proxyAccount({ hoursLeft: 12 }));
    await runtime.useAccount("s1", proxyAccount({ token: PROXY_TOKEN_2, hoursLeft: 12 }));
    await runtime.prompt("s1", { promptId: "p1", text: "go on" });
    await wait();
    expect(a.killed).toEqual([]);
    expect(servers).toHaveLength(1);
    expect(methods(a)).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
    await runtime.stopAll();
  });

  it("restarts only when the launched credential has less than 4 h left: stop, then thread/resume on the fresh one", async () => {
    const { start, runtime, servers, events } = poolSetup();
    const a = await start(proxyAccount({ hoursLeft: 3 }));
    const startParams = a.received.find((m) => m.method === "thread/start")?.params;
    await runtime.useAccount("s1", proxyAccount({ token: PROXY_TOKEN_2, hoursLeft: 12 }));
    expect(a.killed).toEqual([]); // nothing happens until the next turn
    await runtime.prompt("s1", { promptId: "p1", text: "go on" });
    await wait();
    expect(a.killed).toEqual(["SIGTERM"]);
    expect(servers).toHaveLength(2);
    const b = servers[1] as FakeAppServer;
    expect(b.env).toEqual({ ...codexProxyEnv(process.env, PROXY_TOKEN_2), ...MARK });
    expect(b.args).toEqual(codexProxyArgs(OPENAI_PROXY_BASE));
    expect(methods(b)).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    expect(b.received.find((m) => m.method === "thread/resume")?.params).toEqual({
      ...startParams,
      threadId: "thread-1",
    });
    b.completeTurn();
    await wait();
    expect(sessionEnds(events)).toEqual([]);

    // The new process was launched with 12 h: the next fresh credential is only kept.
    await runtime.useAccount("s1", proxyAccount({ hoursLeft: 12 }));
    await runtime.prompt("s1", { promptId: "p2", text: "more" });
    await wait();
    expect(servers).toHaveLength(2);
    await runtime.stopAll();
  });

  it("a credential that arrives during a turn is applied right before the next turn, never inside it", async () => {
    const { start, runtime, servers, events } = poolSetup();
    const a = await start(proxyAccount({ hoursLeft: 3 }));
    await runtime.prompt("s1", { promptId: "p1", text: "long" });
    await wait();
    await runtime.useAccount("s1", proxyAccount({ token: PROXY_TOKEN_2, hoursLeft: 12 }));
    await runtime.prompt("s1", { promptId: "p2", text: "next" });
    await wait();
    expect(a.killed).toEqual([]);
    expect(servers).toHaveLength(1);

    a.completeTurn();
    await wait(20);
    expect(a.killed).toEqual(["SIGTERM"]);
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env.CODEX_OCW_PROXY_TOKEN).toBe(PROXY_TOKEN_2);
    expect(methods(servers[1])).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    expect(methods(a).filter((m) => m === "turn/start")).toHaveLength(1);
    expect(sessionEnds(events)).toEqual([]);
    await runtime.stopAll();
  });

  it("a renewal whose resume fails fails that turn with the renewal sentence and starts no new thread (review clients IN-02)", async () => {
    const { start, runtime, servers, next, events } = poolSetup();
    await start(proxyAccount({ hoursLeft: 3 }));
    class NoThread extends FakeAppServer {
      protected override handleExtra(m: Msg): boolean {
        if (m.method !== "thread/resume") return false;
        this.send({ id: m.id, error: { code: -32000, message: "no rollout found" } });
        return true;
      }
    }
    next.push((env) => new NoThread(env));
    await runtime.useAccount("s1", proxyAccount({ token: PROXY_TOKEN_2, hoursLeft: 12 }));
    await runtime.prompt("s1", { promptId: "p1", text: "go on" });
    await wait(20);
    const failing = servers[1] as FakeAppServer;
    expect(methods(failing)).not.toContain("thread/start");
    expect(methods(failing)).not.toContain("turn/start");
    expect(events.filter((e) => e.type === "session.error")).toEqual([
      { type: "session.error", message: PROXY_RENEWAL_FAILED_MESSAGE },
    ]);
    expect(events.filter((e) => e.type === "prompt.completed")).toEqual([
      expect.objectContaining({ promptId: "p1", isError: true }),
    ]);
    expect(runtime.activeTurns()).toBe(0);
    await runtime.stopAll();
  });

  it("no restart on a server-side account switch: another proxy account with a long-lived credential", async () => {
    const { start, runtime, servers } = poolSetup();
    const a = await start(proxyAccount({ hoursLeft: 12 }));
    await runtime.useAccount("s1", proxyAccount({ ref: "acct-pool-2", token: PROXY_TOKEN_2, hoursLeft: 12 }));
    await runtime.prompt("s1", { promptId: "p1", text: "go on" });
    await wait();
    expect(a.killed).toEqual([]);
    expect(servers).toHaveLength(1);
    await runtime.stopAll();
  });

  it("a retired proxied session wakes on the newest credential", async () => {
    const { start, runtime, servers } = poolSetup();
    await ranTurn(runtime, "s1", await start(proxyAccount({ hoursLeft: 12 })));
    await runtime.useAccount("s1", proxyAccount({ token: PROXY_TOKEN_2, hoursLeft: 12 }));
    await expect(runtime.retireIdle()).resolves.toBe(1);
    await runtime.prompt("s1", { promptId: "p1", text: "after the update" });
    await wait();
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env.CODEX_OCW_PROXY_TOKEN).toBe(PROXY_TOKEN_2);
    expect(methods(servers[1])).toContain("thread/resume");
    await runtime.stopAll();
  });

  it("proxy → own login restarts on today's env and arguments; own login → proxy on the proxy's", async () => {
    delete process.env.CODEX_HOME;
    const { start, runtime, servers } = poolSetup();
    await start(proxyAccount());
    await runtime.useAccount("s1", null);
    await runtime.prompt("s1", { promptId: "p1", text: "on my login" });
    await wait();
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env).toEqual({ ...codexChildEnv(process.env, false), ...MARK });
    expect(servers[1]?.args).toEqual([]);
    expect(methods(servers[1])).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    servers[1]?.completeTurn();
    await wait();

    await runtime.useAccount("s1", proxyAccount({ token: PROXY_TOKEN_2 }));
    await runtime.prompt("s1", { promptId: "p2", text: "on the pool" });
    await wait();
    expect(servers).toHaveLength(3);
    expect(servers[2]?.env).toEqual({ ...codexProxyEnv(process.env, PROXY_TOKEN_2), ...MARK });
    expect(servers[2]?.args).toEqual(codexProxyArgs(OPENAI_PROXY_BASE));
    expect(methods(servers[2])).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    await runtime.stopAll();
  });

  it("review clients WR-01: a proxied thread/start and thread/resume name the proxy provider; own login names none", async () => {
    // Codex 0.172 resolves the provider as a managed requirement > the request's `modelProvider` > the merged config
    // (core/src/config/mod.rs): the request override is the strongest pin a client has, beside the `-c` layer.
    delete process.env.CODEX_HOME;
    const { start, runtime, servers } = poolSetup();
    await start(proxyAccount());
    const param = (s: FakeAppServer | undefined, method: string) =>
      s?.received.find((m) => m.method === method)?.params as Record<string, unknown> | undefined;
    expect(param(servers[0], "thread/start")?.modelProvider).toBe(CODEX_PROXY_PROVIDER_ID);
    await runtime.useAccount("s1", null);
    await runtime.prompt("s1", { promptId: "p1", text: "on my login" });
    await wait();
    expect(param(servers[1], "thread/resume")).not.toHaveProperty("modelProvider");
    servers[1]?.completeTurn();
    await wait();
    await runtime.useAccount("s1", proxyAccount({ token: PROXY_TOKEN_2 }));
    await runtime.prompt("s1", { promptId: "p2", text: "on the pool" });
    await wait();
    expect(param(servers[2], "thread/resume")?.modelProvider).toBe(CODEX_PROXY_PROVIDER_ID);
    await runtime.stopAll();
  });

  it("proxy → device_slot restarts under the slot's home and arguments; slot → proxy without it", async () => {
    const { start, runtime, servers } = poolSetup();
    await start(proxyAccount());
    const slot = slotAccount(SLOT_A);
    await runtime.useAccount("s1", slot);
    await runtime.prompt("s1", { promptId: "p1", text: "on the slot" });
    await wait();
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env.CODEX_HOME).toBe(slot.codexHome);
    expect(servers[1]?.env.CODEX_OCW_PROXY_TOKEN).toBeUndefined();
    expect(servers[1]?.args).toEqual(CODEX_SLOT_APP_SERVER_ARGS);
    servers[1]?.completeTurn();
    await wait();

    await runtime.useAccount("s1", proxyAccount());
    await runtime.prompt("s1", { promptId: "p2", text: "on the pool" });
    await wait();
    expect(servers).toHaveLength(3);
    expect(servers[2]?.env.CODEX_HOME).toBeUndefined();
    expect(servers[2]?.args).toEqual(codexProxyArgs(OPENAI_PROXY_BASE));
    await runtime.stopAll();
  });

  it("a limit or usage report from a proxied session never reaches the daemon (Pitfall 4)", async () => {
    const { start, runtime, signals } = poolSetup();
    const server = await start(proxyAccount());
    server.notify("account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent: 100, resetsAt: 1_795_000_000 } },
    });
    await runtime.prompt("s1", { promptId: "p1", text: "work" });
    await wait();
    const error = {
      message: "You've hit your usage limit.",
      codexErrorInfo: "usageLimitExceeded",
      additionalDetails: null,
    };
    server.notify("error", { threadId: "thread-1", turnId: "turn-1", willRetry: false, error });
    server.notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "failed", items: [], error },
    });
    await wait();
    expect(signals).toEqual([]);
    await runtime.stopAll();
  });
});

describe("CodexRuntime.catalog() — through the proxy on a pool-only device (07.18.1 D-12, discretion item)", () => {
  const make = (o: { loggedIn: boolean; home: string | null }) => {
    const servers: CatalogAppServer[] = [];
    const asked: number[] = [];
    const runtime = new CodexRuntime({
      detect: async () => ({ id: "codex", installed: true, version: "0.172.0", loggedIn: o.loggedIn }),
      catalogHome: async () => {
        asked.push(1);
        return o.home;
      },
      spawnAppServer: ({ env, args }) => {
        const s = new CatalogAppServer(env);
        s.args = args ?? [];
        servers.push(s);
        return s;
      },
    });
    return { runtime, servers, asked };
  };
  const credential = (hoursLeft = 12) => ({
    token: PROXY_TOKEN,
    expiresAt: new Date(Date.now() + hoursLeft * HOUR_MS).toISOString(),
    baseUrl: OPENAI_PROXY_BASE,
  });

  it("signed out with no slot: model/list on an app-server through the proxy, fast mode reported unsupported", async () => {
    delete process.env.CODEX_HOME;
    const { runtime, servers, asked } = make({ loggedIn: false, home: null });
    runtime.setCatalogCredential(credential());
    const catalog = await runtime.catalog();
    expect(servers).toHaveLength(1);
    expect(servers[0]?.args).toEqual(codexProxyArgs(OPENAI_PROXY_BASE));
    expect(servers[0]?.env).toEqual(codexProxyEnv(process.env, PROXY_TOKEN));
    for (const arg of servers[0]?.args ?? []) expect(arg).not.toContain(PROXY_TOKEN);
    const methods = servers[0]?.received.map((m) => m.method) ?? [];
    expect(methods.filter((m) => m?.startsWith("thread/") || m?.startsWith("turn/"))).toEqual([]);
    expect(catalog?.models).toHaveLength(MODEL_LIST.data.length);
    expect(catalog?.models.every((m) => m.fastMode.supported === false)).toBe(true);
    expect(catalog?.fastModeCost).toBeNull();
    expect(asked).toEqual([]);
  });

  it("withdrawn (null): back to 07.18, the slot's home, else no catalog", async () => {
    const withSlot = make({ loggedIn: false, home: "/tmp/ocw-slots/a" });
    withSlot.runtime.setCatalogCredential(credential());
    await withSlot.runtime.catalog();
    withSlot.runtime.setCatalogCredential(null);
    await withSlot.runtime.catalog();
    expect(withSlot.servers).toHaveLength(2);
    expect(withSlot.servers[1]?.env.CODEX_HOME).toBe("/tmp/ocw-slots/a");
    expect(withSlot.servers[1]?.env.CODEX_OCW_PROXY_TOKEN).toBeUndefined();
    expect(withSlot.servers[1]?.args).toEqual(CODEX_SLOT_APP_SERVER_ARGS);

    const none = make({ loggedIn: false, home: null });
    none.runtime.setCatalogCredential(null);
    expect(await none.runtime.catalog()).toBeNull();
    expect(none.servers).toHaveLength(0);
  });

  it("the credential appearing drops a slot's cached catalog; the next one comes through the proxy", async () => {
    const { runtime, servers } = make({ loggedIn: false, home: "/tmp/ocw-slots/a" });
    await runtime.catalog();
    expect(servers[0]?.env.CODEX_HOME).toBe("/tmp/ocw-slots/a");
    runtime.setCatalogCredential(credential());
    await runtime.catalog();
    expect(servers).toHaveLength(2);
    expect(servers[1]?.env.CODEX_OCW_PROXY_TOKEN).toBe(PROXY_TOKEN);
  });

  it("the device's own login comes first; an expired credential is never used", async () => {
    process.env.CODEX_HOME = "/parent/codex-home";
    const own = make({ loggedIn: true, home: null });
    own.runtime.setCatalogCredential(credential());
    const catalog = await own.runtime.catalog();
    expect(own.servers[0]?.env).toEqual(codexChildEnv(process.env, false));
    expect(own.servers[0]?.args).toEqual([]);
    expect(catalog?.fastModeCost).not.toBeNull();

    const expired = make({ loggedIn: false, home: null });
    expired.runtime.setCatalogCredential(credential(-1));
    expect(await expired.runtime.catalog()).toBeNull();
    expect(expired.servers).toHaveLength(0);
  });

  it("review clients WR-04: signed in, the pool serving Codex here only through the proxy: no fast mode offered", async () => {
    process.env.CODEX_HOME = "/parent/codex-home";
    const proxied = make({ loggedIn: true, home: null });
    proxied.runtime.setCatalogCredential(credential(), true);
    const catalog = await proxied.runtime.catalog();
    expect(proxied.servers[0]?.env).toEqual(codexChildEnv(process.env, false));
    expect(catalog?.models.every((m) => m.fastMode.supported === false)).toBe(true);
    expect(catalog?.fastModeCost).toBeNull();
    // The pool stops serving it here: the next catalog offers fast mode again.
    proxied.runtime.setCatalogCredential(null, false);
    expect((await proxied.runtime.catalog())?.fastModeCost).not.toBeNull();

    // A signed-in slot on this device may serve the pool's sessions with a fast tier: nothing is taken away.
    const slots = make({ loggedIn: true, home: "/tmp/ocw-slots/a" });
    slots.runtime.setCatalogCredential(credential(), true);
    expect((await slots.runtime.catalog())?.fastModeCost).not.toBeNull();
  });
});

describe("CodexRuntime.generateTitle — a proxied session's title runs through the proxy (07.18.1 D-12)", () => {
  /** A title app-server: the turn answers one agent message and completes. */
  const titleServer = (env: Record<string, string | undefined>) => {
    const s = new FakeAppServer(env);
    s.onTurnStart = () => {
      s.notify("item/completed", { item: { type: "agentMessage", id: "m1", text: "Fix the login" } });
      s.completeTurn();
    };
    return s;
  };

  it("on the session's newest proxy credential, never the device owner's login", async () => {
    const { start, runtime, servers, next } = poolSetup();
    await start(proxyAccount());
    await runtime.useAccount("s1", proxyAccount({ token: PROXY_TOKEN_2 }));
    next.push(titleServer);
    const title = await runtime.generateTitle({
      prompt: "Fix the login",
      model: "gpt-test",
      signal: new AbortController().signal,
      sessionId: "s1",
    });
    expect(title).toBe("Fix the login");
    const t = servers[1] as FakeAppServer;
    expect(t.env).toEqual(codexProxyEnv(process.env, PROXY_TOKEN_2));
    expect(t.args).toEqual(codexProxyArgs(OPENAI_PROXY_BASE));
    await runtime.stopAll();
  });

  it("never falls back to the device login for a title whose Codex session is gone", async () => {
    const { runtime, servers, next } = poolSetup();
    next.push(titleServer);
    await expect(
      runtime.generateTitle({
        prompt: "Fix the login",
        model: "gpt-test",
        signal: new AbortController().signal,
        sessionId: "missing",
      }),
    ).rejects.toMatchObject({ code: "unknown_session" });
    expect(servers).toHaveLength(0);
  });

  it("a session on the device's own login keeps its title env", async () => {
    const { start, runtime, servers, next } = poolSetup();
    await start(null);
    next.push(titleServer);
    await runtime.generateTitle({
      prompt: "Fix the login",
      model: "gpt-test",
      signal: new AbortController().signal,
      sessionId: "s1",
    });
    expect(servers[1]?.env).toEqual(codexChildEnv(process.env, false));
    expect(servers[1]?.args).toEqual([]);
    await runtime.stopAll();
  });
});

// 07.27-14 (D-24, D-57): 07.27-SPIKES.md recorded `D-57 answer: (b)`. A Codex session's skills are listed in its
// thread's developer instructions and read through `skill_read` on the session's own `ocw_session` shim, answered by
// the relay from the bundle the daemon extracted; no `skills/` method is ever sent.
describe("CodexRuntime — workspace skills via skill_read and developer instructions (07.27-14, D-57 answer (b))", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const scratch = (prefix: string) => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(d);
    return d;
  };

  /** An extracted bundle: `skills/<name>/SKILL.md` with a description per name. */
  function bundle(skills: Record<string, string>): SessionSkillsDelivery {
    const dir = scratch("ocw-codex-skills-");
    for (const [name, description] of Object.entries(skills)) {
      mkdirSync(join(dir, "skills", name), { recursive: true });
      writeFileSync(
        join(dir, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${description}\n---\n\nThe ${name} body.\n`,
      );
    }
    return { dir, names: Object.keys(skills) };
  }

  function skillsSetup() {
    const cwd = scratch("ocw-codex-rt-");
    const home = scratch("ocw-codex-home-");
    const servers: FakeAppServer[] = [];
    const runtime = new CodexRuntime({
      codexPath: "/usr/local/bin/codex",
      browserShim: { command: "/opt/node/bin/node", entry: ["/opt/ocw/ocw-runtime.mjs"], home },
      spawnAppServer: ({ env, args }) => {
        const s = new FakeAppServer(env);
        s.args = args ?? [];
        servers.push(s);
        return s;
      },
    });
    const relay = new SessionToolRelay({ send: () => false, rootsFor: () => [], ocwHome: home });
    const token = (sid: string) =>
      readFileSync(join(home, "run", "sessions", sid, SHIM_TOKEN_FILE), "utf8").trim();
    return { cwd, home, servers, runtime, relay, token };
  }

  const developerInstructions = (
    server: FakeAppServer | undefined,
    method: "thread/start" | "thread/resume",
  ) => server?.received.find((m) => m.method === method)?.params?.developerInstructions;
  const skillsMethods = (servers: FakeAppServer[]) =>
    servers.flatMap((s) => s.received.map((m) => m.method ?? "")).filter((m) => m.startsWith("skills/"));

  it("the ocw_session server offers skill_read answered from the local bundle and the listing is in developerInstructions", async () => {
    const { cwd, servers, runtime, relay, token } = skillsSetup();
    const sid = randomUUID();
    const skills = bundle({ canary: "A canary skill.", second: "The second one." });
    await runtime.start(
      { sessionId: sid, cwd, permissionMode: "default", skills, sessionTools: relay.forSession(sid) },
      () => undefined,
    );
    const server = servers[0];
    const listing = String(developerInstructions(server, "thread/start"));
    expect(listing).toContain("- canary — A canary skill.");
    expect(listing).toContain("- second — The second one.");
    expect(listing).toContain("Use skill_read to open a skill.");
    expect(listing).not.toContain(skills.dir);
    expect(skillsMethods(servers)).toEqual([]);
    // No grant offers rename here, yet the session's own shim runs: it serves `skill_read`.
    expect(relay.forSession(sid).offered).toBe(false);
    expect(server?.args.join(" ")).toContain("mcp_servers.ocw_session.command");
    expect(await relay.shimList({ session: sid, token: token(sid) })).toEqual([
      { name: "skill_read", description: expect.stringContaining("SKILL.md") },
    ]);
    const read = await relay.shimCall({
      session: sid,
      token: token(sid),
      tool: "skill_read",
      args: { name: "canary" },
    });
    expect(read.isError).toBe(false);
    expect(read.content[0]?.text).toContain("The canary body.");
    expect(read.content[0]?.text).not.toContain(skills.dir);
    await runtime.stopAll();
  });

  it("a start without skills sends no developer instructions, no skills/ method and no shim of its own", async () => {
    const { cwd, servers, runtime, relay, token } = skillsSetup();
    const sid = randomUUID();
    await runtime.start(
      { sessionId: sid, cwd, permissionMode: "default", sessionTools: relay.forSession(sid) },
      () => undefined,
    );
    const params = servers[0]?.received.find((m) => m.method === "thread/start")?.params ?? {};
    expect("developerInstructions" in params).toBe(false);
    expect(skillsMethods(servers)).toEqual([]);
    expect(servers[0]?.args).toEqual([]);
    expect(() => token(sid)).toThrow();
    await runtime.stopAll();
  });

  it("a woken session resumes its thread with the same listing (07.11 D-03a)", async () => {
    const { cwd, servers, runtime, relay } = skillsSetup();
    const sid = randomUUID();
    const skills = bundle({ canary: "A canary skill." });
    await runtime.start(
      { sessionId: sid, cwd, permissionMode: "default", skills, sessionTools: relay.forSession(sid) },
      () => undefined,
    );
    await ranTurn(runtime, sid, servers[0]);
    await expect(runtime.retireIdle()).resolves.toBe(1);
    await runtime.prompt(sid, { promptId: "p1", text: "go" });
    await wait();
    expect(servers).toHaveLength(2);
    expect(developerInstructions(servers[1], "thread/resume")).toBe(
      developerInstructions(servers[0], "thread/start"),
    );
    expect(servers[1]?.args.join(" ")).toContain("mcp_servers.ocw_session.command");
    expect(skillsMethods(servers)).toEqual([]);
    servers[1]?.completeTurn();
    await wait();
    await runtime.stopAll();
  });

  it("setSkills while idle stops the app-server; the next turn resumes the thread listing the new skills", async () => {
    const { cwd, servers, runtime, relay, token } = skillsSetup();
    const sid = randomUUID();
    const a = bundle({ canary: "A canary skill." });
    const b = bundle({ second: "The second one." });
    await runtime.start(
      { sessionId: sid, cwd, permissionMode: "default", skills: a, sessionTools: relay.forSession(sid) },
      () => undefined,
    );
    await ranTurn(runtime, sid, servers[0]);
    await runtime.setSkills(sid, b);
    expect(servers[0]?.killed).toContain("SIGTERM");
    await runtime.prompt(sid, { promptId: "p1", text: "go" });
    await wait();
    expect(servers).toHaveLength(2);
    const resumed = String(developerInstructions(servers[1], "thread/resume"));
    expect(resumed).toContain("- second — The second one.");
    expect(resumed).not.toContain("canary");
    expect(servers[1]?.received.find((m) => m.method === "thread/resume")?.params?.threadId).toEqual(
      expect.any(String),
    );
    const read = await relay.shimCall({
      session: sid,
      token: token(sid),
      tool: "skill_read",
      args: { name: "second" },
    });
    expect(read.content[0]?.text).toContain("The second body.");
    const old = await relay.shimCall({
      session: sid,
      token: token(sid),
      tool: "skill_read",
      args: { name: "canary" },
    });
    expect(old.isError).toBe(true);
    expect(skillsMethods(servers)).toEqual([]);
    servers[1]?.completeTurn();
    await wait();
    await runtime.stopAll();
  });

  it("setSkills during a turn never interrupts it: it resolves once the turn completed", async () => {
    const { cwd, servers, runtime, relay } = skillsSetup();
    const sid = randomUUID();
    const a = bundle({ canary: "A canary skill." });
    const b = bundle({ second: "The second one." });
    await runtime.start(
      { sessionId: sid, cwd, permissionMode: "default", skills: a, sessionTools: relay.forSession(sid) },
      () => undefined,
    );
    await runtime.prompt(sid, { promptId: "p1", text: "long" });
    await wait();
    let done = false;
    const applied = runtime.setSkills(sid, b).then(() => {
      done = true;
    });
    await wait();
    expect(done).toBe(false);
    expect(servers[0]?.killed).toEqual([]);
    expect(servers[0]?.received.some((m) => m.method === "turn/interrupt")).toBe(false);
    servers[0]?.completeTurn();
    await applied;
    expect(servers[0]?.killed).toContain("SIGTERM");
    await runtime.prompt(sid, { promptId: "p2", text: "next" });
    await wait();
    expect(String(developerInstructions(servers[1], "thread/resume"))).toContain(
      "- second — The second one.",
    );
    servers[1]?.completeTurn();
    await wait();
    await runtime.stopAll();
  });

  it("setSkills(null) drops the listing and skill_read; the same skills change nothing", async () => {
    const { cwd, servers, runtime, relay } = skillsSetup();
    const sid = randomUUID();
    const a = bundle({ canary: "A canary skill." });
    await runtime.start(
      { sessionId: sid, cwd, permissionMode: "default", skills: a, sessionTools: relay.forSession(sid) },
      () => undefined,
    );
    await runtime.setSkills(sid, { dir: a.dir, names: [...a.names] });
    expect(servers[0]?.killed).toEqual([]);
    await runtime.setSkills(sid, null);
    expect(servers[0]?.killed).toContain("SIGTERM");
    await runtime.prompt(sid, { promptId: "p1", text: "go" });
    await wait();
    const params = servers[1]?.received.find((m) => m.method === "thread/resume")?.params ?? {};
    expect("developerInstructions" in params).toBe(false);
    // No grant and no skills: the woken app-server runs without the session's own shim.
    expect(servers[1]?.args).toEqual([]);
    servers[1]?.completeTurn();
    await wait();
    await runtime.stopAll();
  });
});
