// 07.27-14 (D-23, D-34, D-47, D-58): the daemon side of a session's skills. A loopback API answers the device token
// exchange, `GET /api/v1/runtime/skills/:bundleId` and the Device Link; a small fake runtime records what the daemon
// hands it (`start` options, `setSkills` calls). The adapters' own launch behaviour is proven in their test files.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import type {
  ApprovalDecision,
  CommandFrame,
  DeviceToServerFrame,
  PromptPayload,
  RuntimeInfo,
  SessionEvent,
  SessionSettingsPatch,
} from "@ocw/contracts";
import { DEVICE_SKILLS_VERSION } from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { Daemon } from "../daemon.js";
import { silentLogger } from "../logger.js";
import type {
  AgentRuntime,
  EventSink,
  RuntimeCapabilities,
  SessionSkillsDelivery,
  StartSessionOptions,
} from "../runtime.js";
import { signedDeviceFixture } from "../testing-signed-device.js";
import { skillBundlesRoot } from "./bundle-cache.js";

// ---- a stored ZIP of the bundle shape plan 13 builds (`ocw/.claude-plugin/plugin.json`, `ocw/skills/<name>/…`) ----

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n & 0xffff);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};

function zip(entries: ReadonlyArray<{ name: string; data: string }>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data, "utf8");
    const name = Buffer.from(e.name, "utf8");
    const common = [
      u16(20),
      u16(0x0800),
      u16(0),
      u16(0),
      u16((1 << 5) | 1),
      u32(crc32(data)),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
    ];
    const local = Buffer.concat([u32(0x04034b50), ...common, name]);
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16((3 << 8) | 20),
        ...common,
        u16(0),
        u16(0),
        u16(0),
        u32((0o100644 << 16) >>> 0),
        u32(offset),
        name,
      ]),
    );
    parts.push(local, data);
    offset += local.length + data.length;
  }
  const dir = Buffer.concat(central);
  return Buffer.concat([
    ...parts,
    dir,
    Buffer.concat([
      u32(0x06054b50),
      u16(0),
      u16(0),
      u16(entries.length),
      u16(entries.length),
      u32(dir.length),
      u32(offset),
      u16(0),
    ]),
  ]);
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

interface Bundle {
  bundleId: string;
  sha256: string;
  names: string[];
  bytes: Buffer;
}

function makeBundle(skill: string): Bundle {
  const bytes = zip([
    {
      name: "ocw/.claude-plugin/plugin.json",
      data: '{"name":"ocw","version":"1","description":"Tandem skills"}',
    },
    {
      name: `ocw/skills/${skill}/SKILL.md`,
      data: `---\nname: ${skill}\ndescription: The ${skill} skill.\n---\n\nSay ${skill}.\n`,
    },
  ]);
  return { bundleId: randomUUID(), sha256: sha256(bytes), names: [skill], bytes };
}

// ---- the API: token exchange, the skills route and the Device Link ----

class FakeApi {
  signed!: Awaited<ReturnType<typeof signedDeviceFixture>>;
  private bearer?: string;
  readonly http: Server;
  readonly wss: WebSocketServer;
  readonly frames: DeviceToServerFrame[] = [];
  /** Retain the authorization decision, never a credential. */
  readonly bundleRequests: Array<{ bundleId: string; authorized: boolean }> = [];
  /** What the skills route serves, by bundle id; an unknown id answers 404. */
  readonly bundles = new Map<string, Buffer>();
  private ws: WebSocket | null = null;
  private listeners: Array<() => void> = [];

  constructor() {
    this.http = createServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "POST" && url.startsWith("/api/v1/devices/")) {
        void this.signed.exchange(req, res, url);
        return;
      }
      const m = /^\/api\/v1\/runtime\/skills\/([0-9a-f-]+)$/.exec(url);
      if (req.method === "GET" && m?.[1]) {
        const authorized =
          this.signed.knownBearer(req.headers.authorization) && this.bearer === req.headers.authorization;
        this.bundleRequests.push({ bundleId: m[1], authorized });
        if (!authorized) {
          res.writeHead(401).end();
          return;
        }
        const body = this.bundles.get(m[1]);
        if (!body) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/zip", "content-length": String(body.length) });
        res.end(body);
        return;
      }
      res.writeHead(404).end();
    });
    this.wss = new WebSocketServer({ server: this.http });
    this.wss.on("connection", (ws, req) => {
      this.ws = ws;
      const authenticated = this.signed.prove(ws, req);
      this.bearer = undefined;
      ws.on("message", (d) => {
        const frame = JSON.parse(d.toString()) as DeviceToServerFrame;
        if (!authenticated(frame)) return;
        if (frame.type === "hello") {
          const { deviceId, organizationId } = this.signed.binding;
          ws.send(JSON.stringify({ type: "welcome", deviceId, organizationId, resume: 1, eventReceipts: 1 }));
        }
        if (frame.type === "resume") {
          this.bearer = req.headers.authorization;
          ws.send(JSON.stringify({ type: "resume.ack", cursors: [] }));
        }
        this.frames.push(frame);
        for (const l of this.listeners) l();
      });
    });
  }
  listen(): Promise<void> {
    return new Promise((resolve) => this.http.listen(0, "127.0.0.1", () => resolve()));
  }
  get url(): string {
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }
  send(cmd: Omit<CommandFrame, "type">): void {
    this.ws?.send(JSON.stringify({ type: "command", ...cmd }));
  }
  frame<T extends DeviceToServerFrame["type"]>(
    type: T,
    pred: (f: Extract<DeviceToServerFrame, { type: T }>) => boolean = () => true,
    timeoutMs = 3000,
  ): Promise<Extract<DeviceToServerFrame, { type: T }>> {
    const find = () =>
      this.frames.find(
        (f): f is Extract<DeviceToServerFrame, { type: T }> =>
          f.type === type && pred(f as Extract<DeviceToServerFrame, { type: T }>),
      );
    return new Promise((resolve, reject) => {
      const check = () => {
        const v = find();
        if (v === undefined) return;
        this.listeners = this.listeners.filter((l) => l !== check);
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        this.listeners = this.listeners.filter((l) => l !== check);
        reject(new Error(`timed out waiting for ${type}`));
      }, timeoutMs);
      this.listeners.push(check);
      check();
    });
  }
  /** Polls `fn` (files on disk, runtime calls) until it holds. */
  async waitUntil(fn: () => boolean, timeoutMs = 3000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (!fn()) {
      if (Date.now() > until) throw new Error("timed out waiting for a condition");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  async close(): Promise<void> {
    this.ws?.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
    this.http.closeAllConnections();
    await new Promise<void>((r) => this.http.close(() => r()));
  }
}

// ---- the runtime: records what the daemon hands it ----

class SkillsRuntime implements AgentRuntime {
  readonly id = "claude-code" as const;
  readonly capabilities: RuntimeCapabilities = {
    supportsSteer: false,
    supportsResume: true,
    supportsPermissionModes: ["default", "acceptEdits", "plan"],
    supportsImages: false,
    supportsAccounts: [],
  };
  readonly started: StartSessionOptions[] = [];
  readonly configured: SessionSettingsPatch[] = [];
  /** Every `setSkills` call, in order (null = remove every skill). */
  readonly skillCalls: Array<SessionSkillsDelivery | null> = [];
  /** The skills each session runs on now (what a relaunch would load). */
  readonly inEffect = new Map<string, SessionSkillsDelivery | null>();
  /** Order of what reached the runtime (`prompt:<id>`, `turn-end:<id>`, `skills:<names|none>`). */
  readonly calls: string[] = [];
  readonly prompts: PromptPayload[] = [];
  /** While set, `prompt()` holds the turn open until it resolves. */
  promptHold: Promise<void> | null = null;
  private running = new Set<string>();
  private pending = new Map<string, { skills: SessionSkillsDelivery | null; resolve: () => void }>();
  private sinks = new Map<string, EventSink>();

  detect(): Promise<RuntimeInfo> {
    return Promise.resolve({ id: "claude-code", installed: true, version: "9.9.9", loggedIn: true });
  }
  async start(o: StartSessionOptions, sink: EventSink): Promise<void> {
    this.started.push(o);
    this.sinks.set(o.sessionId, sink);
    this.inEffect.set(o.sessionId, o.skills ?? null);
    sink({ type: "session.state", status: "idle" });
  }
  /** Like the adapters: the turn is dispatched and runs on; `prompt()` returns once it started. */
  async prompt(sessionId: string, p: PromptPayload): Promise<void> {
    this.calls.push(`prompt:${p.promptId}`);
    this.prompts.push(p);
    const sink = this.sinks.get(sessionId);
    this.running.add(sessionId);
    sink?.({ type: "prompt.started", promptId: p.promptId });
    const end = () => {
      this.calls.push(`turn-end:${p.promptId}`);
      this.running.delete(sessionId);
      sink?.({ type: "prompt.completed", promptId: p.promptId, usage: { inputTokens: 1, outputTokens: 1 } });
      // A change asked during the turn applies at its end.
      const waiting = this.pending.get(sessionId);
      if (waiting) {
        this.pending.delete(sessionId);
        this.apply(sessionId, waiting.skills);
        waiting.resolve();
      }
    };
    if (this.promptHold) void this.promptHold.then(end);
    else end();
  }
  setSkills(sessionId: string, skills: SessionSkillsDelivery | null): Promise<void> {
    this.skillCalls.push(skills);
    if (!this.running.has(sessionId)) {
      this.apply(sessionId, skills);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.pending.get(sessionId)?.resolve();
      this.pending.set(sessionId, { skills, resolve });
    });
  }
  private apply(sessionId: string, skills: SessionSkillsDelivery | null): void {
    this.inEffect.set(sessionId, skills);
    this.calls.push(`skills:${skills ? skills.names.join(",") : "none"}`);
  }
  async configure(_sessionId: string, patch: SessionSettingsPatch): Promise<void> {
    this.configured.push(patch);
  }
  async interrupt(): Promise<void> {}
  resolveApproval(_s: string, _a: string, _d: ApprovalDecision): boolean {
    return false;
  }
  activeTurns(): number {
    return this.running.size;
  }
  async retireIdle(): Promise<number> {
    return 0;
  }
  async stop(sessionId: string): Promise<void> {
    this.sinks.get(sessionId)?.({ type: "session.state", status: "completed" } satisfies SessionEvent);
  }
  async stopAll(): Promise<void> {}
}

let home: string;
let project: string;
let api: FakeApi;
let runtime: SkillsRuntime;
let daemon: Daemon;
let localId: string;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-sk-")));
  project = join(home, "acme");
  mkdirSync(project);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project });
  writeFileSync(join(project, "README.md"), "hello\n");
  api = new FakeApi();
  await api.listen();
  api.signed = await signedDeviceFixture(api.url);
  runtime = new SkillsRuntime();
  daemon = await Daemon.create({
    home,
    env: { CODEX_HOME: join(home, "codex-default") },
    authority: api.signed.authority,
    config: api.signed.config,
    runtimes: [runtime],
    logger: silentLogger,
    controlSocket: false,
    link: { backoffMinMs: 20, backoffMaxMs: 50, heartbeatMs: 60_000 },
  });
  localId = (await daemon.registry.add(project)).localId;
  await daemon.start();
  await api.frame("hello");
  await api.frame("projects.sync");
});

afterEach(async () => {
  await daemon.stop();
  await api.close();
  rmSync(home, { recursive: true, force: true });
});

function startSession(skills?: Bundle, projectLocalId = localId): string {
  const sessionId = randomUUID();
  api.send({
    id: randomUUID(),
    kind: "session.start",
    sessionId,
    payload: {
      projectLocalId,
      permissionMode: "default",
      ...(skills
        ? { skills: { bundleId: skills.bundleId, sha256: skills.sha256, names: skills.names } }
        : {}),
    },
  });
  return sessionId;
}

function applied(sessionId: string, bundleId: string | null) {
  return api.frame("session.skills.applied", (f) => f.sessionId === sessionId && f.bundleId === bundleId);
}

/** Every frame the daemon sent, as the API would store it: never a host path. */
function expectNoHostPath(): void {
  const all = JSON.stringify(api.frames);
  expect(all).not.toContain(home);
  expect(all).not.toMatch(/\/Users\/|\/home\/|[A-Za-z]:\\\\/);
}

describe("07.27 skills at session start (D-23, D-34)", () => {
  it("negotiates resume only after a verified exchange and socket proof", async () => {
    expect(api.frames.some((f) => f.type === "resume")).toBe(true);
    expect(api.signed.counts).toEqual({ challenges: 1, tokens: 1, proofs: 1, failures: 0 });
  });

  it("a substituted challenge cannot reach session start or request any bundle on restart", async () => {
    await daemon.stop();
    api.signed.control.substitute = "socket";
    daemon = await Daemon.create({
      home,
      env: { CODEX_HOME: join(home, "codex-default") },
      authority: api.signed.authority,
      config: api.signed.config,
      runtimes: [runtime],
      logger: silentLogger,
      controlSocket: false,
      link: { backoffMinMs: 20, backoffMaxMs: 50 },
    });
    const bundle = makeBundle("canary");
    api.bundles.set(bundle.bundleId, bundle.bytes);
    await daemon.start();
    await api.waitUntil(() => api.signed.counts.tokens >= 3);
    startSession(bundle);
    await api.waitUntil(() => api.signed.counts.tokens >= 4);
    expect(api.signed.counts.proofs).toBe(1);
    expect(api.frames.filter((f) => f.type === "hello").length).toBe(1);
    expect(api.bundleRequests).toHaveLength(0);
    expect(runtime.started).toHaveLength(0);
    expect(daemon.isConnected).toBe(false);
  });

  it("ignores an expired socket challenge and fetches only after a new signed connection", async () => {
    await daemon.stop();
    api.signed.control.substitute = "expired";
    const bundle = makeBundle("after-reconnect");
    api.bundles.set(bundle.bundleId, bundle.bytes);
    daemon = await Daemon.create({
      home,
      env: { CODEX_HOME: join(home, "codex-default") },
      authority: api.signed.authority,
      config: api.signed.config,
      runtimes: [runtime],
      logger: silentLogger,
      controlSocket: false,
      link: { backoffMinMs: 20, backoffMaxMs: 50 },
    });
    await daemon.start();
    await api.waitUntil(() => api.signed.counts.tokens >= 2);
    startSession(bundle);
    await api.waitUntil(() => api.signed.counts.tokens >= 3 || daemon.isConnected);
    expect(api.signed.counts.proofs).toBe(1);
    expect(daemon.isConnected).toBe(false);
    expect(api.bundleRequests).toHaveLength(0);
    expect(runtime.started).toHaveLength(0);
    api.signed.control.substitute = "";
    await api.waitUntil(
      () => daemon.isConnected && api.frames.filter((f) => f.type === "projects.sync").length >= 2,
    );
    expect(api.signed.counts.proofs).toBe(2);
    expect(api.bundleRequests).toHaveLength(0);
    const current = startSession(bundle);
    expect(await applied(current, bundle.bundleId)).toEqual({
      type: "session.skills.applied",
      sessionId: current,
      bundleId: bundle.bundleId,
      ok: true,
    });
    expect(api.bundleRequests).toEqual([{ bundleId: bundle.bundleId, authorized: true }]);
    expect(runtime.started.map((o) => o.sessionId)).toEqual([current]);
    expect(existsSync(join(home, "device-token"))).toBe(false);
    expectNoHostPath();
  });

  it("hello announces skills: 1", async () => {
    const hello = await api.frame("hello");
    expect(hello.skills).toBe(DEVICE_SKILLS_VERSION);
    expect(DEVICE_SKILLS_VERSION).toBe(1);
  });

  it("ADR-0135: hello announces the owner's setup, and each start and prompt says whether it applies", async () => {
    expect((await api.frame("hello")).personalSetup).toBe(1);
    const mine = randomUUID();
    api.send({
      id: randomUUID(),
      kind: "session.start",
      sessionId: mine,
      payload: { projectLocalId: localId, permissionMode: "default", personalSetup: true },
    });
    await api.waitUntil(() => runtime.started.length === 1);
    expect(runtime.started[0]?.personalSetup).toBe(true);
    const send = (promptId: string, more: object) =>
      api.send({
        id: randomUUID(),
        kind: "prompt",
        sessionId: mine,
        payload: { promptId, text: "go", ...more },
      });
    send("p1", { personalSetup: true });
    await api.waitUntil(() => runtime.calls.includes("turn-end:p1"));
    send("p2", {});
    await api.waitUntil(() => runtime.calls.includes("turn-end:p2"));
    expect(runtime.prompts.map((p) => [p.promptId, p.personalSetup])).toEqual([
      ["p1", true],
      ["p2", undefined],
    ]);
  });

  it("a start with skills ensures the bundle before the runtime starts", async () => {
    const a = makeBundle("canary");
    api.bundles.set(a.bundleId, a.bytes);
    const sessionId = startSession(a);
    const ack = await applied(sessionId, a.bundleId);
    expect(ack).toEqual({ type: "session.skills.applied", sessionId, bundleId: a.bundleId, ok: true });
    expect(api.bundleRequests).toEqual([{ bundleId: a.bundleId, authorized: true }]);
    const opts = runtime.started.find((o) => o.sessionId === sessionId);
    expect(opts?.skills).toEqual({
      dir: join(skillBundlesRoot(home), a.sha256.slice(0, 12)),
      names: ["canary"],
    });
    expect(existsSync(join(opts?.skills?.dir ?? "", "skills", "canary", "SKILL.md"))).toBe(true);
    // Never in the repository, never in CODEX_HOME.
    expect(opts?.cwd).toBe(realpathSync(project));
    expect(readdirSync(project).sort()).toEqual([".git", "README.md"]);
    expect(existsSync(join(home, "codex-default"))).toBe(false);
    // The ack follows the start.
    const idx = api.frames.findIndex((f) => f.type === "session.skills.applied");
    const startEvent = api.frames.findIndex(
      (f) => f.type === "event" && f.sessionId === sessionId && f.event.type === "session.state",
    );
    expect(startEvent).toBeGreaterThanOrEqual(0);
    expect(idx).toBeGreaterThan(startEvent);
    expectNoHostPath();
  });

  it("a start whose bundle cannot be fetched still starts without skills and acks ok:false", async () => {
    const a = makeBundle("canary"); // never served: 404
    const sessionId = startSession(a);
    const ack = await applied(sessionId, a.bundleId);
    expect(ack).toEqual({ type: "session.skills.applied", sessionId, bundleId: a.bundleId, ok: false });
    const opts = runtime.started.find((o) => o.sessionId === sessionId);
    expect(opts).toBeDefined();
    expect(opts && "skills" in opts).toBe(false);
    expectNoHostPath();
  });

  it("a start without skills fetches nothing and sends no skills frame", async () => {
    const sessionId = startSession();
    await api.frame("event", (f) => f.sessionId === sessionId);
    await api.frame("ack");
    expect(api.bundleRequests).toEqual([]);
    expect(api.frames.some((f) => f.type === "session.skills.applied")).toBe(false);
    expect(runtime.started[0] && "skills" in runtime.started[0]).toBe(false);
  });
});

describe("07.27 skills changed by session.configure (D-47, D-58)", () => {
  async function startedWith(bundle: Bundle, projectLocalId = localId): Promise<string> {
    api.bundles.set(bundle.bundleId, bundle.bytes);
    const sessionId = startSession(bundle, projectLocalId);
    await applied(sessionId, bundle.bundleId);
    return sessionId;
  }

  function configure(sessionId: string, payload: Record<string, unknown>): string {
    const id = randomUUID();
    api.send({
      id,
      kind: "session.configure",
      sessionId,
      payload: { settings: {}, reason: "access_changed", ...payload },
    });
    return id;
  }

  const skillsOf = (b: Bundle) => ({ bundleId: b.bundleId, sha256: b.sha256, names: b.names });
  const dirOf = (b: Bundle) => join(skillBundlesRoot(home), b.sha256.slice(0, 12));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("new skills are applied between turns, never cut a running turn, and are acked only once in effect", async () => {
    const a = makeBundle("canary");
    const b = makeBundle("second");
    const sessionId = await startedWith(a);
    api.bundles.set(b.bundleId, b.bytes);
    let release = () => {};
    runtime.promptHold = new Promise<void>((r) => {
      release = r;
    });
    api.send({ id: randomUUID(), kind: "prompt", sessionId, payload: { promptId: "p1", text: "go" } });
    await api.frame("event", (f) => f.sessionId === sessionId && f.event.type === "prompt.started");
    const cfg = configure(sessionId, { skills: skillsOf(b) });
    await api.frame("ack", (f) => f.commandId === cfg);
    // Handed over while the turn runs, but not in effect: no interrupt, no ack yet.
    await api.waitUntil(() => runtime.skillCalls.length === 1);
    expect(runtime.skillCalls).toEqual([{ dir: dirOf(b), names: ["second"] }]);
    await sleep(50);
    expect(runtime.calls).toEqual(["prompt:p1"]);
    expect(api.frames.some((f) => f.type === "session.skills.applied" && f.bundleId === b.bundleId)).toBe(
      false,
    );
    // A skills-only change reaches no settings path.
    expect(runtime.configured).toEqual([]);
    release();
    const ack = await applied(sessionId, b.bundleId);
    expect(ack).toEqual({ type: "session.skills.applied", sessionId, bundleId: b.bundleId, ok: true });
    expect(runtime.calls).toEqual(["prompt:p1", "turn-end:p1", "skills:second"]);
    expect(runtime.inEffect.get(sessionId)).toEqual({ dir: dirOf(b), names: ["second"] });
    // The bundle it left is pruned once no session uses it; the new one stays.
    await api.waitUntil(() => !existsSync(dirOf(a)));
    expect(existsSync(dirOf(b))).toBe(true);
    expectNoHostPath();
  });

  it("a bundle that cannot be loaded acks ok:false with no path and keeps the previous skills", async () => {
    const a = makeBundle("canary");
    const b = makeBundle("second");
    const sessionId = await startedWith(a);
    api.bundles.set(b.bundleId, a.bytes); // served, but not the announced hash
    configure(sessionId, { skills: skillsOf(b) });
    const ack = await applied(sessionId, b.bundleId);
    expect(ack).toEqual({ type: "session.skills.applied", sessionId, bundleId: b.bundleId, ok: false });
    expect(runtime.skillCalls).toEqual([]);
    expect(runtime.inEffect.get(sessionId)).toEqual({ dir: dirOf(a), names: ["canary"] });
    expect(existsSync(dirOf(a))).toBe(true);
    expect(existsSync(dirOf(b))).toBe(false);
    expect(readdirSync(skillBundlesRoot(home)).sort()).toEqual([
      a.sha256.slice(0, 12),
      `${a.sha256.slice(0, 12)}.sha256`,
    ]);
    expectNoHostPath();
  });

  it("skills: null removes every skill and acks bundleId null", async () => {
    const a = makeBundle("canary");
    const sessionId = await startedWith(a);
    configure(sessionId, { skills: null });
    const ack = await applied(sessionId, null);
    expect(ack).toEqual({ type: "session.skills.applied", sessionId, bundleId: null, ok: true });
    expect(runtime.skillCalls).toEqual([null]);
    expect(runtime.inEffect.get(sessionId)).toBeNull();
    await api.waitUntil(() => !existsSync(dirOf(a)));
  });

  it("a configure without a skills key changes nothing about skills", async () => {
    const a = makeBundle("canary");
    const sessionId = await startedWith(a);
    const cfg = configure(sessionId, { settings: { model: "opus" } });
    await api.frame("ack", (f) => f.commandId === cfg);
    expect(runtime.configured).toEqual([{ model: "opus" }]);
    expect(runtime.skillCalls).toEqual([]);
    expect(api.frames.filter((f) => f.type === "session.skills.applied")).toHaveLength(1);
    expect(api.bundleRequests).toHaveLength(1);
  });

  it("a runtime that cannot change skills and runs none acks skills: null as done (the API's gate opens)", async () => {
    // A start whose bundle could not be loaded runs without skills; the API then asks for none. Refusing that would
    // keep the session's prompt gate closed for good (pipeline 468, the headless server's fake runtime).
    (runtime as { setSkills?: unknown }).setSkills = undefined;
    const a = makeBundle("canary"); // never served: the start loads no skills
    const sessionId = startSession(a);
    await applied(sessionId, a.bundleId);
    configure(sessionId, { skills: null });
    const ack = await applied(sessionId, null);
    expect(ack).toEqual({ type: "session.skills.applied", sessionId, bundleId: null, ok: true });
  });

  it("a runtime that cannot change skills still refuses to drop the skills it runs", async () => {
    const a = makeBundle("canary");
    const sessionId = await startedWith(a);
    (runtime as { setSkills?: unknown }).setSkills = undefined;
    configure(sessionId, { skills: null });
    const ack = await applied(sessionId, null);
    expect(ack.ok).toBe(false);
  });

  it("a runtime that cannot change skills acks ok:false and fetches nothing", async () => {
    const a = makeBundle("canary");
    const b = makeBundle("second");
    const sessionId = await startedWith(a);
    api.bundles.set(b.bundleId, b.bytes);
    (runtime as { setSkills?: unknown }).setSkills = undefined;
    configure(sessionId, { skills: skillsOf(b) });
    const ack = await applied(sessionId, b.bundleId);
    expect(ack.ok).toBe(false);
    expect(api.bundleRequests.map((r) => r.bundleId)).toEqual([a.bundleId]);
  });

  it("a session that ends prunes its bundle when no other session uses it; a cached hash is never fetched twice", async () => {
    // The three writers share the daemon's bundle cache and each owns its own checkout.
    const checkout = async () => {
      const cwd = mkdtempSync(join(home, "skills-project-"));
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
      return (await daemon.registry.add(cwd)).localId;
    };
    const a = makeBundle("canary");
    const b = makeBundle("second");
    const s1 = await startedWith(a);
    const s2 = await startedWith(b, await checkout());
    const s3 = startSession(b, await checkout());
    await applied(s3, b.bundleId);
    expect(api.bundleRequests.map((r) => r.bundleId)).toEqual([a.bundleId, b.bundleId]);
    api.send({ id: randomUUID(), kind: "session.stop", sessionId: s1 });
    await api.waitUntil(() => !existsSync(dirOf(a)));
    api.send({ id: randomUUID(), kind: "session.stop", sessionId: s2 });
    await api.frame(
      "event",
      (f) => f.sessionId === s2 && f.event.type === "session.state" && f.event.status === "completed",
    );
    await sleep(50);
    expect(existsSync(dirOf(b))).toBe(true); // s3 still runs on it
    api.send({ id: randomUUID(), kind: "session.stop", sessionId: s3 });
    await api.waitUntil(() => !existsSync(dirOf(b)));
  });
});
