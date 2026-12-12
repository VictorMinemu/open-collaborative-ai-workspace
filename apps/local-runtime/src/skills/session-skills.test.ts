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
      data: '{"name":"ocw","version":"1","description":"OCW skills"}',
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
  readonly http: Server;
  readonly wss: WebSocketServer;
  readonly frames: DeviceToServerFrame[] = [];
  /** Every `GET /api/v1/runtime/skills/:id`: the id and the bearer it carried. */
  readonly bundleRequests: Array<{ bundleId: string; authorization: string | undefined }> = [];
  /** What the skills route serves, by bundle id; an unknown id answers 404. */
  readonly bundles = new Map<string, Buffer>();
  private ws: WebSocket | null = null;
  private listeners: Array<() => void> = [];

  constructor() {
    this.http = createServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/api/v1/devices/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            token: "eyJhbGciOiJFZERTQSJ9.device.signature",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          }),
        );
        return;
      }
      const m = /^\/api\/v1\/runtime\/skills\/([0-9a-f-]+)$/.exec(url);
      if (req.method === "GET" && m?.[1]) {
        this.bundleRequests.push({ bundleId: m[1], authorization: req.headers.authorization });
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
    this.wss.on("connection", (ws) => {
      this.ws = ws;
      ws.on("message", (d) => {
        this.frames.push(JSON.parse(d.toString()) as DeviceToServerFrame);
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
  async prompt(sessionId: string, p: PromptPayload): Promise<void> {
    this.calls.push(`prompt:${p.promptId}`);
    const sink = this.sinks.get(sessionId);
    this.running.add(sessionId);
    sink?.({ type: "prompt.started", promptId: p.promptId });
    if (this.promptHold) await this.promptHold;
    this.calls.push(`turn-end:${p.promptId}`);
    this.running.delete(sessionId);
    sink?.({ type: "prompt.completed", promptId: p.promptId, usage: { inputTokens: 1, outputTokens: 1 } });
    // Like the adapters: a change asked during the turn applies at its end.
    const waiting = this.pending.get(sessionId);
    if (waiting) {
      this.pending.delete(sessionId);
      this.apply(sessionId, waiting.skills);
      waiting.resolve();
    }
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
  runtime = new SkillsRuntime();
  daemon = await Daemon.create({
    home,
    env: { CODEX_HOME: join(home, "codex-default") },
    token: "device-token-123",
    config: { serverUrl: api.url },
    runtimes: [runtime],
    logger: silentLogger,
    controlSocket: false,
    link: { backoffMinMs: 20, backoffMaxMs: 50, heartbeatMs: 60_000 },
  });
  localId = (await daemon.registry.add(project)).localId;
  await daemon.start();
  await api.frame("hello");
});

afterEach(async () => {
  await daemon.stop();
  await api.close();
  rmSync(home, { recursive: true, force: true });
});

function startSession(skills?: Bundle): string {
  const sessionId = randomUUID();
  api.send({
    id: randomUUID(),
    kind: "session.start",
    sessionId,
    payload: {
      projectLocalId: localId,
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
  it("hello announces skills: 1", async () => {
    const hello = await api.frame("hello");
    expect(hello.skills).toBe(DEVICE_SKILLS_VERSION);
    expect(DEVICE_SKILLS_VERSION).toBe(1);
  });

  it("a start with skills ensures the bundle before the runtime starts", async () => {
    const a = makeBundle("canary");
    api.bundles.set(a.bundleId, a.bytes);
    const sessionId = startSession(a);
    const ack = await applied(sessionId, a.bundleId);
    expect(ack).toEqual({ type: "session.skills.applied", sessionId, bundleId: a.bundleId, ok: true });
    expect(api.bundleRequests).toEqual([
      { bundleId: a.bundleId, authorization: "Bearer eyJhbGciOiJFZERTQSJ9.device.signature" },
    ]);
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
