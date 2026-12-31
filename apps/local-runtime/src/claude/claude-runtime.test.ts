import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookCallback,
  McpSdkServerConfigWithInstance,
  McpServerConfig,
  McpServerStatus,
  ModelInfo,
  Options,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ImageBlockParam, TextBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  type BridgeTool,
  type ConnectorCallFrame,
  isSecretBasename,
  OCW_MCP_PROTOCOL,
  originOf,
  type PermissionMode,
  type RuntimeCatalog,
  type RuntimeInfo,
  type SessionBrowserGrant,
  type SessionEvent,
  WORK_BROWSER_REFUSAL_TEXT,
  type WorkspaceMcpCallFrame,
} from "@ocw/contracts";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncQueue } from "../async-queue.js";
import { BrowserManager, type ChildFactoryOptions, type ManagedChild } from "../browser/manager.js";
import { ConnectorBridgeRelay } from "../connectors/relay.js";
import { silentLogger } from "../logger.js";
import { WorkspaceMcpRelay } from "../ocw-mcp/relay.js";
import { type AccountSignal, RuntimeError, type StartSessionOptions } from "../runtime.js";
import { CLI_MARK } from "../turn-processes.js";
import { ClaudeCodeRuntime, childEnv, claudeImageInput, type QueryHandle } from "./claude-runtime.js";
import { commandTouchesSecrets, isSecretPath, secretDenyReason, secretDenyRules } from "./tool-policy.js";

/** Every control request a fake query received, in order, across the whole suite (T-03.2-02-01 assertion). */
const ALL_FLAG_SETTINGS: unknown[] = [];

class FakeQuery implements QueryHandle {
  readonly out = new AsyncQueue<SDKMessage>();
  readonly prompts: SDKUserMessage[] = [];
  /** Control requests and pushed prompts, in the order the runtime saw them. */
  readonly log: string[] = [];
  readonly calls: Array<{ method: string; arg: unknown }> = [];
  /** Next call of `method` rejects with this message. */
  readonly failNext = new Map<string, string>();
  /** Reported by `initializationResult()`. */
  models: ModelInfo[] = [];
  /** Model → maxTokens for `getContextUsage()`; a missing model rejects (the runtime refusing it). */
  windows: Record<string, number> = {};
  private model: string | undefined;
  interrupts = 0;
  closed = false;
  constructor(readonly params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) {
    for (const [name, server] of Object.entries(params.options.mcpServers ?? {}))
      this.connected.set(name, server);
    void (async () => {
      const seen = new Set<string>();
      for await (const m of params.prompt) {
        // The real CLI drops a message whose uuid it has already had, answered or withdrawn, and says nothing.
        if (m.uuid && seen.has(m.uuid)) continue;
        if (m.uuid) seen.add(m.uuid);
        this.prompts.push(m);
        this.log.push(`prompt:${String(m.message.content)}`);
      }
      this.out.close();
    })();
  }
  emit(m: Record<string, unknown>): void {
    this.out.push(m as unknown as SDKMessage);
  }
  interrupt(): Promise<unknown> {
    this.interrupts++;
    return Promise.resolve(undefined);
  }
  close(): void {
    this.closed = true;
    this.out.close();
  }
  private record(method: string, arg: unknown): Promise<void> {
    this.calls.push({ method, arg });
    this.log.push(`${method}:${JSON.stringify(arg) ?? "undefined"}`);
    const failure = this.failNext.get(method);
    if (failure) {
      this.failNext.delete(method);
      return Promise.reject(new Error(failure));
    }
    return Promise.resolve();
  }
  setModel(model?: string): Promise<void> {
    this.model = model;
    return this.record("setModel", model);
  }
  setPermissionMode(mode: string): Promise<void> {
    return this.record("setPermissionMode", mode);
  }
  applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    ALL_FLAG_SETTINGS.push(settings);
    return this.record("applyFlagSettings", settings);
  }
  initializationResult(): Promise<{ models: ModelInfo[] }> {
    this.calls.push({ method: "initializationResult", arg: undefined });
    return Promise.resolve({ models: this.models });
  }
  getContextUsage(): Promise<{ maxTokens: number; model: string }> {
    this.calls.push({ method: "getContextUsage", arg: this.model });
    const max = this.model === undefined ? undefined : this.windows[this.model];
    if (max === undefined) return Promise.reject(new Error(`model not available: ${this.model}`));
    return Promise.resolve({ maxTokens: max, model: this.model ?? "" });
  }
  /** Reported by `mcpServerStatus()` (07.13 A-4). */
  mcpStatus: McpServerStatus[] = [];
  /**
   * The servers the CLI reaches. As in the pinned SDK (0.3.282, `Query.setMcpServers`): a name that is already there
   * keeps its first instance, so a new instance arrives only after the name was left out once.
   */
  readonly connected = new Map<string, McpServerConfig>();
  setMcpServers(servers: Record<string, McpServerConfig>): Promise<unknown> {
    for (const name of this.connected.keys()) if (!(name in servers)) this.connected.delete(name);
    for (const [name, server] of Object.entries(servers))
      if (!this.connected.has(name)) this.connected.set(name, server);
    this.calls.push({ method: "setMcpServers", arg: servers });
    this.log.push(`setMcpServers:${Object.keys(servers).join(",")}`);
    return Promise.resolve({ added: Object.keys(servers), removed: [], errors: {} });
  }
  mcpServerStatus(): Promise<McpServerStatus[]> {
    this.calls.push({ method: "mcpServerStatus", arg: undefined });
    return Promise.resolve(this.mcpStatus);
  }
  /**
   * 07.13.1.1.4 review CR-02: `cancel_async_message` by uuid (the SDK's `cancelAsyncMessage`): true = withdrawn from the
   * CLI's queue (never runs), false = already dequeued (the CLI runs it). `cancelDefault` answers any uuid not listed.
   */
  readonly cancelAnswers = new Map<string, boolean | Error>();
  cancelDefault = true;
  cancelAsyncMessage(uuid: string): Promise<boolean> {
    this.calls.push({ method: "cancelAsyncMessage", arg: uuid });
    this.log.push(`cancelAsyncMessage:${uuid}`);
    const answer = this.cancelAnswers.get(uuid) ?? this.cancelDefault;
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  }
  /** What the CLI says about its permission rules (ADR-0135); an Error rejects, as an older CLI does. */
  managedOnly: boolean | Error = true;
  listPermissionRules(): Promise<unknown> {
    this.calls.push({ method: "listPermissionRules", arg: undefined });
    this.log.push("listPermissionRules");
    return this.managedOnly instanceof Error
      ? Promise.reject(this.managedOnly)
      : Promise.resolve({ state: { managedOnly: this.managedOnly, rules: [] } });
  }
  /** ADR-0202: tool uses the CLI cannot move yet (`false`), and an Error for a session without background tasks. */
  readonly immovable = new Set<string>();
  backgroundError: Error | null = null;
  backgroundTasks(toolUseId?: string): Promise<boolean> {
    this.calls.push({ method: "backgroundTasks", arg: toolUseId });
    if (this.backgroundError) return Promise.reject(this.backgroundError);
    return Promise.resolve(!this.immovable.has(toolUseId ?? ""));
  }
  stopTask(taskId: string): Promise<void> {
    return this.record("stopTask", taskId);
  }
  methodCalls(method: string): unknown[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.arg);
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return this.out[Symbol.asyncIterator]();
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 4) => {
  for (let i = 0; i < n; i++) await tick();
};

function setup(
  extra: {
    approvalTimeoutMs?: number;
    useApiKey?: boolean;
    claudePath?: string;
    prepare?: (q: FakeQuery) => void;
    detect?: () => Promise<RuntimeInfo>;
    allowFullAccess?: () => boolean;
    ownTurnStartMs?: number;
    steerMoveMs?: number;
    resumeAnswerMs?: number;
    hasSaved?: (id: string) => Promise<boolean>;
  } = {},
) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-claude-rt-")));
  const queries: FakeQuery[] = [];
  const events: SessionEvent[] = [];
  const runtime = new ClaudeCodeRuntime({
    queryFn: (params) => {
      const q = new FakeQuery(params);
      extra.prepare?.(q);
      queries.push(q);
      return q;
    },
    claudePath: extra.claudePath ?? "/usr/local/bin/claude",
    catalogCwd: cwd,
    detect:
      extra.detect ??
      (() => Promise.resolve({ id: "claude-code", installed: true, version: "2.1.289", loggedIn: true })),
    ...(extra.approvalTimeoutMs ? { approvalTimeoutMs: extra.approvalTimeoutMs } : {}),
    ...(extra.useApiKey !== undefined ? { useApiKey: extra.useApiKey } : {}),
    ...(extra.allowFullAccess ? { allowFullAccess: extra.allowFullAccess } : {}),
    ...(extra.ownTurnStartMs !== undefined ? { ownTurnStartMs: extra.ownTurnStartMs } : {}),
    ...(extra.steerMoveMs !== undefined ? { steerMoveMs: extra.steerMoveMs } : {}),
    ...(extra.resumeAnswerMs !== undefined ? { resumeAnswerMs: extra.resumeAnswerMs } : {}),
    hasSaved: extra.hasSaved ?? (async () => false),
  });
  let session: FakeQuery | null = null;
  const start = async (
    permissionMode: PermissionMode = "default",
    more: Partial<Omit<StartSessionOptions, "sessionId" | "cwd" | "permissionMode">> = {},
  ) => {
    await runtime.start({ sessionId: "s1", cwd, permissionMode, ...more }, (e) => events.push(e));
    session = queries.at(-1) ?? null;
    if (!session) throw new Error("query not created");
    return session as FakeQuery;
  };
  return { cwd, runtime, events, start, queries };
}

const signal = () => new AbortController().signal;
/** The mark that everything below a CLI inherits (ADR-0207). */
const MARK = { [CLI_MARK]: expect.any(String) as string };
const result = (cost = 0.01) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: cost,
  usage: { input_tokens: 1, output_tokens: 2 },
});

describe("ClaudeCodeRuntime — SDK options (security + billing)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.OCW_DEVICE_TOKEN = "device-secret";
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
    process.env.ANTHROPIC_AUTH_TOKEN = "also-not";
    process.env.CLAUDECODE = "1";
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("starts streaming-input mode with locked-down options and the installed CLI", async () => {
    const { start, cwd } = setup();
    const q = await start("acceptEdits");
    const o = q.params.options;
    expect(o.cwd).toBe(cwd);
    expect(o.permissionMode).toBe("acceptEdits");
    expect(o.allowDangerouslySkipPermissions).toBe(false);
    expect(o.includePartialMessages).toBe(true);
    expect(o.settingSources).toEqual(["project"]);
    expect(o.disallowedTools).toContain("AskUserQuestion");
    expect(o.pathToClaudeCodeExecutable).toBe("/usr/local/bin/claude");
    const perms = (o.settings as { permissions: { deny: string[]; disableBypassPermissionsMode: string } })
      .permissions;
    expect(perms.disableBypassPermissionsMode).toBe("disable");
    expect(perms.deny).toEqual(
      expect.arrayContaining(["Read(**/.env)", "Read(~/.ssh/**)", "Read(**/*.pem)"]),
    );
    expect(typeof o.canUseTool).toBe("function");
  });

  it("strips the device token, API keys and parent-session vars from the child env", async () => {
    const { start } = setup();
    const env = (await start()).params.options.env ?? {};
    expect(env.OCW_DEVICE_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("keeps the API key only when useApiKey is explicitly enabled", () => {
    expect(childEnv(process.env, true).ANTHROPIC_API_KEY).toBe("sk-ant-should-not-leak");
    expect(childEnv(process.env, true).OCW_DEVICE_TOKEN).toBeUndefined();
  });

  it("rejects bypassPermissions and other non-allowed modes", async () => {
    const { runtime, cwd } = setup();
    // `fullAccess` is a platform mode, outside this adapter's capabilities while the device gate is closed.
    for (const mode of ["bypassPermissions", "dontAsk", "fullAccess"]) {
      await expect(
        runtime.start(
          { sessionId: `s-${mode}`, cwd, permissionMode: mode as PermissionMode },
          () => undefined,
        ),
      ).rejects.toMatchObject({ code: "permission_mode_rejected" });
    }
  });

  it("aborts the session if the CLI reports bypassPermissions anyway", async () => {
    const { start, events } = setup();
    const q = await start();
    q.emit({ type: "system", subtype: "init", permissionMode: "bypassPermissions", session_id: "x" });
    await tick();
    await tick();
    expect(q.closed).toBe(true);
    expect(events.some((e) => e.type === "session.error")).toBe(true);
  });
});

// 07.18: token-shaped values joined at runtime, so no credential literal lives in the repo.
const POOL_TOKEN_A = ["sk", "ant", "oat01", "poolAAAAAAAAAAAAAAAAAAAAAAAAAAAA"].join("-");
const POOL_TOKEN_B = ["sk", "ant", "oat01", "poolBBBBBBBBBBBBBBBBBBBBBBBBBBBB"].join("-");
const tokenAccount = (ref: string, oauthToken: string, label = `Account ${ref}`) => ({
  kind: "token" as const,
  ref,
  label,
  oauthToken,
});

/** 07.18-19 R1.5: variables CLI 2.1.331 reads that would take the session off the pool token. */
const R15_VARS = [
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "ANTHROPIC_UNIX_SOCKET",
];

describe("ClaudeCodeRuntime — a pool token account (07.18 D-02, PD-03)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.OCW_DEVICE_TOKEN = "device-secret";
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
    process.env.ANTHROPIC_AUTH_TOKEN = "also-not";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "the-parent-one";
    process.env.CLAUDE_CODE_USE_BEDROCK = "1";
    process.env.CLAUDE_CODE_USE_VERTEX = "1";
    process.env.CLAUDE_CODE_USE_FOUNDRY = "1";
    // 07.18-19 R1.5: the other providers, gateways, credential descriptors and the socket of CLI 2.1.331.
    for (const k of R15_VARS) process.env[k] = k.endsWith("_SOCKET") ? "/tmp/not-anthropic.sock" : "1";
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("strips the other providers, credential descriptors and the API socket (07.18-19 R1.5)", async () => {
    const { start } = setup();
    const q = await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    const env = q.params.options.env ?? {};
    for (const k of R15_VARS) expect(env[k], k).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(POOL_TOKEN_A);
  });

  it("runs on the pool token with every competing credential stripped, even with useApiKey", async () => {
    const { start } = setup({ useApiKey: true });
    const q = await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    const env = q.params.options.env ?? {};
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(POOL_TOKEN_A);
    for (const k of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
    ]) {
      expect(env[k], k).toBeUndefined();
    }
    expect(env.DISABLE_AUTOUPDATER).toBe("1");
    expect(Object.keys(env).filter((k) => k.startsWith("OCW_"))).toEqual(Object.keys(MARK));
  });

  it("without an account the env is exactly today's childEnv", async () => {
    const { start } = setup({ useApiKey: true });
    const q = await start();
    expect(q.params.options.env).toEqual({ ...childEnv(process.env, true), ...MARK });
    const plain = await setup().start("default", { account: null });
    expect(plain.params.options.env).toEqual({ ...childEnv(process.env, false), ...MARK });
  });

  it("reports token accounts as supported (07.18.1: and proxy accounts)", () => {
    expect(setup().runtime.capabilities.supportsAccounts).toEqual(["token", "proxy"]);
  });
});

describe("ClaudeCodeRuntime — the pool token cannot be redirected (07.18 D-13, A-06, E16)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  const flagSettings = (q: FakeQuery) =>
    q.params.options.settings as { env?: Record<string, string>; permissions: Perms };

  it("pins the base URL, the API-key variables and the daemon's own proxy and CA in the flag settings", async () => {
    process.env.HTTPS_PROXY = "http://proxy.corp.example:3128";
    process.env.NODE_EXTRA_CA_CERTS = "/etc/corp-ca.pem";
    delete process.env.HTTP_PROXY;
    delete process.env.ALL_PROXY;
    delete process.env.NO_PROXY;
    const { start } = setup();
    const plain = flagSettings(await setup().start());
    const q = await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    const settings = flagSettings(q);
    expect(settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "",
      HTTPS_PROXY: "http://proxy.corp.example:3128",
      HTTP_PROXY: "",
      ALL_PROXY: "",
      NO_PROXY: "",
      NODE_EXTRA_CA_CERTS: "/etc/corp-ca.pem",
    });
    for (const k of R15_VARS) expect(settings.env?.[k], k).toBe("");
    // The secret deny rules and the bypass lock are exactly those of a session without a token.
    expect(settings.permissions).toEqual(plain.permissions);
    expect(plain).toEqual({ permissions: plain.permissions });
    expect(JSON.stringify(settings)).not.toContain(POOL_TOKEN_A);
  });

  it("refuses a pool token for a project whose settings run their own apiKeyHelper", async () => {
    const { runtime, cwd, queries } = setup();
    mkdirSync(join(cwd, ".claude"));
    writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "./get-key.sh" }));
    await expect(
      runtime.start(
        { sessionId: "s1", cwd, permissionMode: "default", account: tokenAccount("a", POOL_TOKEN_A) },
        () => undefined,
      ),
    ).rejects.toThrow(
      "This project's Claude settings choose their own credentials; pool accounts are not used here",
    );
    expect(queries).toHaveLength(0);
    // The device's own login is not affected.
    await runtime.start({ sessionId: "s2", cwd, permissionMode: "default" }, () => undefined);
    expect(queries).toHaveLength(1);
  });

  it("reports an init whose credential came from the project instead of the pool token", async () => {
    const { start, events } = setup();
    const q = await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    q.emit({ ...init("default"), apiKeySource: "apiKeyHelper" });
    await settle();
    expect(events).toContainEqual({
      type: "session.error",
      message:
        "This project's Claude settings choose their own credentials; the pool account is not used here",
    });
    const ok = setup();
    const q2 = await ok.start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    q2.emit({ ...init("default"), apiKeySource: "oauth" });
    await settle();
    expect(ok.events.some((e) => e.type === "session.error")).toBe(false);
  });

  it("leaves no trace of the token in the Tandem home, the config dir or the project", async () => {
    const ocw = mkdtempSync(join(tmpdir(), "ocw-pool-home-"));
    const config = mkdtempSync(join(tmpdir(), "ocw-pool-cfg-"));
    process.env.OCW_HOME = ocw;
    process.env.CLAUDE_CONFIG_DIR = config;
    const { start, runtime, cwd, events } = setup();
    const q = await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    q.emit(init("default"));
    await runtime.prompt("s1", { promptId: "p1", text: "hi" });
    await settle();
    q.emit(result());
    await settle();
    await runtime.stop("s1");
    const contents = [ocw, config, cwd].flatMap((dir) =>
      (readdirSync(dir, { recursive: true }) as string[])
        .map((f) => join(dir, f))
        .filter((f) => statSync(f).isFile())
        .map((f) => readFileSync(f, "utf8")),
    );
    expect(contents.join("\n")).not.toContain(POOL_TOKEN_A);
    expect(JSON.stringify(events)).not.toContain(POOL_TOKEN_A);
  });
});

// 07.18.1: proxy-credential-shaped values joined at runtime, so no credential literal lives in the repo.
const PROXY_TOKEN_1 = ["eyJhbGciOiJFZERTQSJ9", "eyJ0eXAiOiJtb2RlbF9wcm94eSJ9", "c2lnMQ"].join(".");
const PROXY_TOKEN_2 = ["eyJhbGciOiJFZERTQSJ9", "eyJ0eXAiOiJtb2RlbF9wcm94eSJ9", "c2lnMg"].join(".");
const PROXY_BASE = "https://ocw.example.com/api/v1/model-proxy/anthropic";
const HOUR = 3_600_000;
const inHours = (h: number) => new Date(Date.now() + h * HOUR).toISOString();
const proxyAccount = (ref: string, token: string, expiresAt = inHours(12), label = `Account ${ref}`) => ({
  kind: "proxy" as const,
  ref,
  label,
  provider: "claude" as const,
  token,
  expiresAt,
  baseUrl: PROXY_BASE,
});

describe("ClaudeCodeRuntime — a proxied session (07.18.1 D-04, D-06)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.OCW_DEVICE_TOKEN = "device-secret";
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
    process.env.ANTHROPIC_AUTH_TOKEN = "also-not";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "the-parent-one";
    for (const k of R15_VARS) process.env[k] = k.endsWith("_SOCKET") ? "/tmp/not-anthropic.sock" : "1";
  });
  afterEach(() => {
    process.env = { ...saved };
  });
  const flagEnv = (q: FakeQuery) => (q.params.options.settings as { env?: Record<string, string> }).env ?? {};

  it("starts Claude Code on the proxy credential with no CLI login and the subprocess scrub on", async () => {
    const { start } = setup({ useApiKey: true });
    const q = await start("default", { account: proxyAccount("a", PROXY_TOKEN_1) });
    const env = q.params.options.env ?? {};
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_TOKEN_1);
    expect(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_FAST_MODE).toBe("1");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    for (const k of R15_VARS) expect(env[k], k).toBeUndefined();
    expect(Object.keys(env).filter((k) => k.startsWith("OCW_"))).toEqual(Object.keys(MARK));
  });

  it("pins the proxy base URL and the daemon's network in the flag settings, never the credential", async () => {
    process.env.HTTPS_PROXY = "http://proxy.corp.example:3128";
    delete process.env.HTTP_PROXY;
    const { start } = setup();
    const q = await start("default", { account: proxyAccount("a", PROXY_TOKEN_1) });
    const pinned = flagEnv(q);
    expect(pinned.ANTHROPIC_BASE_URL).toBe(PROXY_BASE);
    expect(pinned.ANTHROPIC_API_KEY).toBe("");
    expect(pinned.HTTPS_PROXY).toBe("http://proxy.corp.example:3128");
    expect(pinned.HTTP_PROXY).toBe("");
    expect("ANTHROPIC_AUTH_TOKEN" in pinned).toBe(false);
    expect(Object.values(pinned)).not.toContain(PROXY_TOKEN_1);
    expect(JSON.stringify(q.params.options.settings)).not.toContain(PROXY_TOKEN_1);
    expect(JSON.stringify(q.params.options.extraArgs ?? {})).not.toContain(PROXY_TOKEN_1);
  });

  it("refuses a proxy account for a project whose settings run their own apiKeyHelper", async () => {
    const { runtime, cwd, queries } = setup();
    mkdirSync(join(cwd, ".claude"));
    writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "./get-key.sh" }));
    await expect(
      runtime.start(
        { sessionId: "s1", cwd, permissionMode: "default", account: proxyAccount("a", PROXY_TOKEN_1) },
        () => undefined,
      ),
    ).rejects.toThrow(
      "This project's Claude settings choose their own credentials; pool accounts are not used here",
    );
    expect(queries).toHaveLength(0);
  });

  it("a token account still runs on CLAUDE_CODE_OAUTH_TOKEN against Anthropic (07.18 regression)", async () => {
    const { start } = setup();
    const q = await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    expect(q.params.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(POOL_TOKEN_A);
    expect(q.params.options.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(q.params.options.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBeUndefined();
    expect(flagEnv(q).ANTHROPIC_BASE_URL).toBe("https://api.anthropic.com");
    expect(flagEnv(q).ANTHROPIC_AUTH_TOKEN).toBe("");
  });

  it("never turns fast mode on for a proxied session (usage credits)", async () => {
    const { start, runtime, events } = setup();
    const q = await start("default", { account: proxyAccount("a", PROXY_TOKEN_1), fastMode: true });
    q.emit(init("default"));
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    expect(q.methodCalls("applyFlagSettings")).not.toContainEqual(
      expect.objectContaining({ fastMode: true }),
    );
    const settings = events.filter((e) => e.type === "session.settings");
    expect(settings.some((e) => e.type === "session.settings" && e.fastMode === true)).toBe(false);
  });

  it("the catalog of a signed-out device served by a proxied session offers no fast mode", async () => {
    const signedOut = () =>
      Promise.resolve({ id: "claude-code" as const, installed: true, version: "2.1.289", loggedIn: false });
    const { runtime, queries, start } = setup({
      detect: signedOut,
      prepare: (q) => {
        prepareProbe(q);
        q.models = q.models.map((m) => ({ ...m, supportsFastMode: true }));
      },
    });
    await start("default", { account: proxyAccount("a", PROXY_TOKEN_1) });
    expect(runtime.catalogReadyWithoutLogin()).toBe(true);
    const catalog = await runtime.catalog();
    expect(catalog?.models.length).toBeGreaterThan(0);
    for (const m of catalog?.models ?? []) expect(m.fastMode.supported, m.id).toBe(false);
    const probe = queries.at(-1) as FakeQuery;
    expect(probe.params.options.env?.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_TOKEN_1);
    expect(flagEnv(probe).ANTHROPIC_BASE_URL).toBe(PROXY_BASE);
    expect(JSON.stringify(probe.params.options.settings)).not.toContain(PROXY_TOKEN_1);
  });
});

describe("ClaudeCodeRuntime — limits and usage of the session's account (07.18 D-07, D-09, PD-05, PD-24)", () => {
  it("reports one limit per turn, with the last known reset, before that turn's prompt.completed", async () => {
    const log: string[] = [];
    const signals: AccountSignal[] = [];
    const { runtime, events, start } = setup();
    const q = await start("default", {
      account: tokenAccount("a", POOL_TOKEN_A),
      onAccountSignal: (sig) => {
        signals.push(sig);
        log.push(`signal:${sig.kind}`);
      },
    });
    const watch = () => {
      for (const e of events.splice(0))
        if (e.type === "prompt.completed") log.push(`completed:${e.promptId}`);
    };
    q.emit(init("default"));
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    const reset = 1_795_000_000;
    q.emit({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed_warning",
        rateLimitType: "five_hour",
        utilization: 0.9,
        resetsAt: reset,
      },
    });
    q.emit({
      type: "assistant",
      parent_tool_use_id: null,
      error: "rate_limit",
      message: { content: [{ type: "text", text: "You've hit your session limit · resets 3:45pm" }] },
    });
    q.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } });
    q.emit({ ...result(), subtype: "error_during_execution", is_error: true, errors: ["rate limited"] });
    await settle();
    watch();
    expect(signals).toEqual([
      {
        kind: "usage",
        usage: {
          windows: [{ kind: "five_hour", usedPercent: 90, resetsAt: new Date(reset * 1000).toISOString() }],
          at: expect.any(String),
        },
      },
      {
        kind: "limited",
        promptId: "p1",
        reason: "usage_limit",
        resetsAt: new Date(reset * 1000).toISOString(),
      },
    ]);
    expect(log).toEqual(["signal:usage", "signal:limited", "completed:p1"]);

    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    q.emit({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: reset + 60 },
    });
    q.emit({ ...result(), is_error: true, result: "You've hit your session limit · resets 4:45pm" });
    await settle();
    watch();
    expect(signals.at(-1)).toEqual({
      kind: "limited",
      promptId: "p2",
      reason: "five_hour",
      resetsAt: new Date((reset + 60) * 1000).toISOString(),
    });
    expect(signals.filter((s) => s.kind === "limited")).toHaveLength(2);
    expect(log.slice(-2)).toEqual(["signal:limited", "completed:p2"]);
  });
});

describe("ClaudeCodeRuntime — a proxied process reports no limit or usage (review clients WR-03)", () => {
  it("stays silent after a mid-turn switch to the device login, then reports once relaunched on it", async () => {
    const signals: AccountSignal[] = [];
    const { runtime, queries, start } = setup({ prepare: prepareProbe });
    const q = await start("default", {
      account: proxyAccount("a", PROXY_TOKEN_1),
      onAccountSignal: (sig) => signals.push(sig),
    });
    q.emit(init("default"));
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    // A prompt bringing the device's own login arrives while the proxied turn still runs.
    await runtime.useAccount("s1", null);
    q.emit({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "five_hour",
        utilization: 1,
        resetsAt: 1_795_000_000,
      },
    });
    q.emit({ ...result(), is_error: true, result: "You've hit your session limit · resets 4:45pm" });
    await settle();
    // The proxy owns that process's limits and usage (Pitfall 4).
    expect(signals).toEqual([]);

    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(2);
    const own = queries[1] as FakeQuery;
    own.emit({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "seven_day" },
    });
    await settle();
    expect(signals.map((x) => x.kind)).toContain("limited");
  });
});

describe("ClaudeCodeRuntime — what is not an account limit (07.18-19 R1.1-R1.3)", () => {
  it("a rejected window served from overage, a per-minute 429 and reply text send only usage", async () => {
    const signals: AccountSignal[] = [];
    const { runtime, events, start } = setup();
    const q = await start("default", {
      account: tokenAccount("a", POOL_TOKEN_A),
      onAccountSignal: (sig) => signals.push(sig),
    });
    q.emit(init("default"));
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    q.emit({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "five_hour",
        utilization: 1,
        overageStatus: "allowed",
        isUsingOverage: true,
      },
    });
    q.emit({
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "You've hit your limit of patience, I see." }] },
    });
    q.emit({
      type: "assistant",
      parent_tool_use_id: null,
      error: "rate_limit",
      message: { content: [{ type: "text", text: "API Error: Rate limit reached" }] },
    });
    q.emit(result());
    await settle();
    expect(signals.map((sig) => sig.kind)).toEqual(["usage"]);
    expect(events.some((e) => e.type === "prompt.completed")).toBe(true);
  });
});

describe("ClaudeCodeRuntime — switching account between turns (07.18 D-08, PD-03, A-01)", () => {
  const promptTexts = (q: FakeQuery) => q.prompts.map((p) => p.message.content);
  const sessionEnds = (events: SessionEvent[]) =>
    events.filter((e) => e.type === "session.state" && (e.status === "completed" || e.status === "failed"));
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  async function afterOneTurn(extra: Parameters<typeof setup>[0] = {}) {
    const ctx = setup(extra);
    const first = await ctx.start("acceptEdits", { account: tokenAccount("a", POOL_TOKEN_A) });
    first.emit(init("acceptEdits"));
    await ctx.runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    first.emit(result());
    await settle();
    return { ...ctx, first };
  }

  it("the next turn runs on a new CLI resuming the same session under the new token", async () => {
    const { runtime, queries, events, first } = await afterOneTurn();
    await runtime.useAccount("s1", tokenAccount("b", POOL_TOKEN_B));
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(2);
    expect(first.closed).toBe(true);
    const next = queries[1] as FakeQuery;
    expect(next.params.options).toMatchObject({ resume: "rt-1", permissionMode: "acceptEdits" });
    expect(next.params.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(POOL_TOKEN_B);
    expect(promptTexts(next)).toEqual(["two"]);
    next.emit(result());
    await settle();
    expect(sessionEnds(events)).toEqual([]);
    expect(events.filter((e) => e.type === "session.error")).toEqual([]);
    expect(events.filter((e) => e.type === "prompt.completed").map((e) => e.promptId)).toEqual(["p1", "p2"]);
  });

  it("the same account changes nothing", async () => {
    const { runtime, queries, first } = await afterOneTurn();
    await runtime.useAccount("s1", tokenAccount("a", POOL_TOKEN_A, "renamed"));
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(1);
    expect(promptTexts(first)).toEqual(["one", "two"]);
  });

  it("null moves the session to the device's own login, without the pool pin", async () => {
    const { runtime, queries } = await afterOneTurn();
    await runtime.useAccount("s1", null);
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    const next = queries[1] as FakeQuery;
    expect(next.params.options.resume).toBe("rt-1");
    expect(next.params.options.env).toEqual({ ...childEnv(process.env, false), ...MARK });
    expect((next.params.options.settings as { env?: unknown }).env).toBeUndefined();
  });

  it("a switch asked during a turn applies before the next turn, never inside it", async () => {
    const ctx = setup();
    const first = await ctx.start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    first.emit(init("default"));
    await ctx.runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    await ctx.runtime.useAccount("s1", tokenAccount("b", POOL_TOKEN_B));
    await ctx.runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(ctx.queries).toHaveLength(1);
    expect(first.closed).toBe(false);
    first.emit(result());
    await settle();
    expect(ctx.queries).toHaveLength(2);
    expect((ctx.queries[1] as FakeQuery).params.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(POOL_TOKEN_B);
    expect(promptTexts(ctx.queries[1] as FakeQuery)).toEqual(["two"]);
  });

  it("a retired session wakes directly under the new account (one launch)", async () => {
    const { runtime, queries } = await afterOneTurn();
    await runtime.retireIdle();
    await runtime.useAccount("s1", tokenAccount("b", POOL_TOKEN_B));
    expect(queries).toHaveLength(1);
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(2);
    const woken = queries[1] as FakeQuery;
    expect(woken.params.options).toMatchObject({ resume: "rt-1" });
    expect(woken.params.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(POOL_TOKEN_B);
    expect(promptTexts(woken)).toEqual(["two"]);
  });

  it("a resume that fails under the new account fails the turn and says so (no silent fresh start)", async () => {
    let launches = 0;
    const { runtime, queries, events } = await afterOneTurn({
      prepare: () => {
        launches++;
        if (launches === 2) throw new Error(`resume refused for ${POOL_TOKEN_B}`);
      },
    });
    await runtime.useAccount("s1", tokenAccount("b", POOL_TOKEN_B));
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(1);
    expect(events).toContainEqual({
      type: "session.error",
      message: "This conversation could not continue on the next account. Start a new session.",
    });
    expect(events.filter((e) => e.type === "prompt.completed").at(-1)).toMatchObject({
      promptId: "p2",
      isError: true,
    });
    expect(JSON.stringify(events)).not.toContain(POOL_TOKEN_B);
  });

  it("a CLI that ends before its init after a switch reports the same failure", async () => {
    const { runtime, queries, events } = await afterOneTurn();
    await runtime.useAccount("s1", tokenAccount("b", POOL_TOKEN_B));
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    (queries[1] as FakeQuery).close();
    await settle();
    expect(events).toContainEqual({
      type: "session.error",
      message: "This conversation could not continue on the next account. Start a new session.",
    });
    expect(events.filter((e) => e.type === "prompt.completed").at(-1)).toMatchObject({
      promptId: "p2",
      isError: true,
    });
  });
});

describe("ClaudeCodeRuntime — proxy credential renewal and fallback between turns (07.18.1 D-04, D-09, D-11)", () => {
  const promptTexts = (q: FakeQuery) => q.prompts.map((p) => p.message.content);
  const flagEnv = (q: FakeQuery) => (q.params.options.settings as { env?: Record<string, string> }).env;
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  async function afterOneTurn(account: Parameters<typeof proxyAccount> | null) {
    const ctx = setup({ prepare: prepareProbe });
    const first = await ctx.start("default", account ? { account: proxyAccount(...account) } : {});
    first.emit(init("default"));
    await ctx.runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    first.emit(result());
    await settle();
    return { ...ctx, first };
  }

  it("relaunches only when the launched credential has less than 4 h left", async () => {
    // Launched with 12 h left: a fresh credential changes nothing now.
    const fresh = await afterOneTurn(["a", PROXY_TOKEN_1, inHours(12)]);
    await fresh.runtime.useAccount("s1", proxyAccount("a", PROXY_TOKEN_2, inHours(12.5)));
    await fresh.runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(fresh.queries).toHaveLength(1);
    expect(promptTexts(fresh.first)).toEqual(["one", "two"]);

    // Launched with 3 h left: the next turn runs on a new CLI resuming the session under the fresh credential.
    const old = await afterOneTurn(["a", PROXY_TOKEN_1, inHours(3)]);
    await old.runtime.useAccount("s1", proxyAccount("a", PROXY_TOKEN_2, inHours(12)));
    await old.runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(old.queries).toHaveLength(2);
    expect(old.first.closed).toBe(true);
    const next = old.queries[1] as FakeQuery;
    expect(next.params.options).toMatchObject({ resume: "rt-1" });
    expect(next.params.options.env?.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_TOKEN_2);
    expect(promptTexts(next)).toEqual(["two"]);
    expect(JSON.stringify(old.events)).not.toContain(PROXY_TOKEN_2);
    // Relaunched with 12 h left: the next fresh credential changes nothing again.
    next.emit(result());
    await settle();
    await old.runtime.useAccount("s1", proxyAccount("a", PROXY_TOKEN_1, inHours(12.2)));
    await old.runtime.prompt("s1", { promptId: "p3", text: "three" });
    await settle();
    expect(old.queries).toHaveLength(2);
  });

  it("review clients IN-02: a renewal relaunch that fails says the renewal failed, not an account change", async () => {
    let launches = 0;
    const ctx = setup({
      prepare: (q) => {
        prepareProbe(q);
        launches++;
        if (launches === 2) throw new Error("resume refused");
      },
    });
    const first = await ctx.start("default", { account: proxyAccount("a", PROXY_TOKEN_1, inHours(3)) });
    first.emit(init("default"));
    await ctx.runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    first.emit(result());
    await settle();
    await ctx.runtime.useAccount("s1", proxyAccount("a", PROXY_TOKEN_2, inHours(12)));
    await ctx.runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    const errors = ctx.events.filter((e) => e.type === "session.error");
    expect(errors).toEqual([
      {
        type: "session.error",
        message:
          "This conversation could not continue after its pool access was renewed. Start a new session.",
      },
    ]);
    expect(JSON.stringify(ctx.events)).not.toContain(PROXY_TOKEN_2);
  });

  it("an old launched credential without a newer one held keeps the process", async () => {
    const { runtime, queries } = await afterOneTurn(["a", PROXY_TOKEN_1, inHours(3)]);
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(1);
  });

  it("no relaunch on a server-side account switch", async () => {
    const { runtime, queries, first } = await afterOneTurn(["a", PROXY_TOKEN_1, inHours(12)]);
    await runtime.useAccount("s1", proxyAccount("b", PROXY_TOKEN_2, inHours(12), "Account B"));
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(1);
    expect(promptTexts(first)).toEqual(["one", "two"]);
  });

  it("falls back to the device's own login without any proxy variable, and back to the proxy", async () => {
    const { runtime, queries } = await afterOneTurn(["a", PROXY_TOKEN_1, inHours(12)]);
    await runtime.useAccount("s1", null);
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(2);
    const own = queries[1] as FakeQuery;
    expect(own.params.options.resume).toBe("rt-1");
    expect(own.params.options.env).toEqual({ ...childEnv(process.env, false), ...MARK });
    expect(own.params.options.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(flagEnv(own)).toBeUndefined();
    own.emit(result());
    await settle();

    await runtime.useAccount("s1", proxyAccount("a", PROXY_TOKEN_2, inHours(12)));
    await runtime.prompt("s1", { promptId: "p3", text: "three" });
    await settle();
    expect(queries).toHaveLength(3);
    const back = queries[2] as FakeQuery;
    expect(back.params.options.env?.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_TOKEN_2);
    expect(flagEnv(back)?.ANTHROPIC_BASE_URL).toBe(PROXY_BASE);
  });

  it("review clients IN-06: the session's fast mode is off on the proxy and back on its own login afterwards", async () => {
    const ctx = setup({ prepare: prepareProbe });
    const first = await ctx.start("default", { fastMode: true });
    first.emit(init("default"));
    await ctx.runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    expect(first.methodCalls("applyFlagSettings")).toContainEqual(
      expect.objectContaining({ fastMode: true }),
    );
    first.emit(result());
    await settle();

    await ctx.runtime.useAccount("s1", proxyAccount("a", PROXY_TOKEN_1, inHours(12)));
    await ctx.runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    const proxied = ctx.queries[1] as FakeQuery;
    expect(proxied.methodCalls("applyFlagSettings")).not.toContainEqual(
      expect.objectContaining({ fastMode: true }),
    );
    proxied.emit(result());
    await settle();

    await ctx.runtime.useAccount("s1", null);
    await ctx.runtime.prompt("s1", { promptId: "p3", text: "three" });
    await settle();
    const own = ctx.queries[2] as FakeQuery;
    expect(own.methodCalls("applyFlagSettings")).toContainEqual(expect.objectContaining({ fastMode: true }));
  });

  it("moves from the device's own login to the proxy before the next turn", async () => {
    const { runtime, queries } = await afterOneTurn(null);
    await runtime.useAccount("s1", proxyAccount("a", PROXY_TOKEN_1, inHours(12)));
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries).toHaveLength(2);
    expect((queries[1] as FakeQuery).params.options.env?.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_TOKEN_1);
  });

  it("a proxied session's title runs on its latest proxy credential, never the device's login", async () => {
    const { runtime, queries } = await afterOneTurn(["a", PROXY_TOKEN_1, inHours(12)]);
    await runtime.useAccount("s1", proxyAccount("a", PROXY_TOKEN_2, inHours(12.5)));
    await runtime
      .generateTitle({ sessionId: "s1", prompt: "fix the bug", model: "haiku", signal: signal() })
      .catch(() => undefined);
    const title = queries.find((q) => Array.isArray(q.params.options.tools));
    expect(title?.params.options.env?.ANTHROPIC_AUTH_TOKEN).toBe(PROXY_TOKEN_2);
    expect(title?.params.options.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
    expect(flagEnv(title as FakeQuery)?.ANTHROPIC_BASE_URL).toBe(PROXY_BASE);
    expect(JSON.stringify(title?.params.options.settings)).not.toContain(PROXY_TOKEN_2);
  });
});

describe("ClaudeCodeRuntime — approvals via canUseTool", () => {
  it("emits approval.requested and allows once", async () => {
    const { start, runtime, events, cwd } = setup();
    const q = await start();
    const pending = q.params.options.canUseTool?.("Edit", { file_path: `${cwd}/src/a.ts` }, {
      signal: signal(),
      toolUseID: "t1",
    } as never);
    await tick();
    const req = events.find((e) => e.type === "approval.requested") as Extract<
      SessionEvent,
      { type: "approval.requested" }
    >;
    expect(req).toMatchObject({ tool: "Edit", paths: [`${cwd}/src/a.ts`] });
    expect(events.at(-1)).toEqual({ type: "session.state", status: "waiting_approval" });
    expect(runtime.resolveApproval("s1", req.approvalId, "once")).toBe(true);
    await expect(pending).resolves.toMatchObject({ behavior: "allow" });
    expect(events).toContainEqual({
      type: "approval.resolved",
      approvalId: req.approvalId,
      decision: "once",
    });
    expect(runtime.resolveApproval("s1", req.approvalId, "once")).toBe(false);
  });

  it("Claude requests fresh authorization after revoke and lost retirement", async () => {
    const { start, runtime, events } = setup();
    const ask = async (q: FakeQuery) => {
      const before = events.length;
      const call = q.params.options.canUseTool?.("Bash", { command: "pnpm test" }, {
        signal: signal(),
      } as never);
      await tick();
      const request = events.slice(before).find((e) => e.type === "approval.requested");
      expect(request).toMatchObject({ tool: "Bash" });
      return { id: request!.approvalId, call };
    };
    const q = await start();
    const first = await ask(q);
    expect(runtime.resolveApproval("s1", first.id, "session")).toBe(true);
    await expect(first.call).resolves.toMatchObject({ behavior: "allow" });
    expect(events).toContainEqual({ type: "approval.resolved", approvalId: first.id, decision: "once" });
    const repeat = await ask(q);
    expect(repeat.id).not.toBe(first.id);
    expect(runtime.resolveApproval("s2", repeat.id, "once")).toBe(false);
    expect(runtime.resolveApproval("s1", repeat.id, "once")).toBe(true);
    await expect(repeat.call).resolves.toMatchObject({ behavior: "allow" });

    // A lost stop cannot make this provider decide without a fresh server answer.
    const withdrawn = await ask(q);
    expect(runtime.resolveApproval("s1", withdrawn.id, "deny", "Withdrawn")).toBe(true);
    await expect(withdrawn.call).resolves.toMatchObject({
      behavior: "deny",
      message: expect.stringContaining("Withdrawn"),
    });
    const abandoned = await ask(q);
    await runtime.stop("s1");
    await expect(abandoned.call).resolves.toMatchObject({ behavior: "deny" });
    const next = await ask(await start());
    expect(runtime.resolveApproval("s1", abandoned.id, "once")).toBe(false);
    expect(runtime.resolveApproval("s1", next.id, "once")).toBe(true);
    await expect(next.call).resolves.toMatchObject({ behavior: "allow" });
    await runtime.stop("s1");
  });

  describe("a conversation that Claude Code never saved", () => {
    // What the CLI answers at launch, before it reads any message (2.1.282 and 2.1.332).
    const missing = (id: string) =>
      new Error(`Claude Code returned an error result: No conversation found with session ID: ${id}`);
    const refusing = (error: Error) => ({
      prepare: (q: FakeQuery) => {
        if (q.params.options.resume) q.initializationResult = () => Promise.reject(error);
      },
    });

    it("starts a new one and says so before the session is ready for a message", async () => {
      const { start, runtime, events, queries } = setup(refusing(missing("rt-1")));
      const q = await start("acceptEdits", { resumeRuntimeSessionId: "rt-1" });
      expect(queries).toHaveLength(2);
      expect(queries[0]).toMatchObject({ closed: true, prompts: [] });
      expect(q.params.options.resume).toBeUndefined();
      expect(q.params.options).toMatchObject({ permissionMode: "acceptEdits", settingSources: ["project"] });
      const id = q.params.options.sessionId;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(events.slice(0, 2)).toEqual([
        { type: "session.started", runtime: "claude-code", runtimeSessionId: id },
        { type: "session.state", status: "idle" },
      ]);
      expect(events.some((e) => e.type === "session.error")).toBe(false);
      await runtime.prompt("s1", { promptId: "p1", text: "go on" });
      await tick();
      expect(q.prompts).toHaveLength(1);
      await runtime.stop("s1");
    });

    it.each([
      ["another conversation's", missing("rt-2")],
      ["any other", new Error("Claude Code process exited with code 1")],
    ])("keeps %s error as it was: no new conversation", async (_name, error) => {
      const { start, runtime, events, queries } = setup(refusing(error));
      const q = await start("default", { resumeRuntimeSessionId: "rt-1" });
      expect(queries).toHaveLength(1);
      expect(q.params.options).toMatchObject({ resume: "rt-1" });
      expect(events.some((e) => e.type === "session.started")).toBe(false);
      await runtime.stop("s1");
    });

    it.each([
      ["is saved after all", async () => true],
      ["cannot be read", () => Promise.reject(new Error("EACCES"))],
    ])("never replaces a conversation that %s", async (_name, hasSaved) => {
      const { start, runtime, events, queries } = setup({ ...refusing(missing("rt-1")), hasSaved });
      const q = await start("default", { resumeRuntimeSessionId: "rt-1" });
      expect(queries).toHaveLength(1);
      expect(q.params.options).toMatchObject({ resume: "rt-1" });
      expect(events.some((e) => e.type === "session.started")).toBe(false);
      await runtime.stop("s1");
    });

    it("does not wait for ever for a CLI that says nothing", async () => {
      const { start, runtime, queries } = setup({
        resumeAnswerMs: 10,
        prepare: (q) => {
          q.initializationResult = () => new Promise(() => undefined);
        },
      });
      await start("default", { resumeRuntimeSessionId: "rt-1" });
      expect(queries).toHaveLength(1);
      await runtime.stop("s1");
    });

    it("starts nothing for a session that was stopped meanwhile", async () => {
      let refuse: (error: Error) => void = () => undefined;
      const { start, runtime, queries } = setup({
        prepare: (q) => {
          q.initializationResult = () => new Promise((_resolve, reject) => (refuse = reject));
        },
      });
      const starting = start("default", { resumeRuntimeSessionId: "rt-1" });
      const failed = expect(starting).rejects.toMatchObject({ code: "invalid_state" });
      await tick();
      const stopped = runtime.stop("s1");
      refuse(missing("rt-1"));
      await failed;
      await stopped;
      expect(queries).toHaveLength(1);
      expect(queries[0]?.closed).toBe(true);
    });
  });

  // ADR-0200. The real CLI: scripts/probe-resume-approvals.ts.
  it("asks again in a resumed conversation for what was allowed for the session", async () => {
    const { start, runtime, events } = setup();
    const ask = async (q: FakeQuery) => {
      const before = events.length;
      const call = q.params.options.canUseTool?.("Bash", { command: "pnpm test" }, {
        signal: signal(),
        suggestions: [{ type: "addRules", behavior: "allow", destination: "localSettings", rules: [] }],
      } as never);
      await tick();
      const request = events.slice(before).find((e) => e.type === "approval.requested");
      if (request?.type !== "approval.requested") throw new Error("nobody was asked");
      expect(runtime.resolveApproval("s1", request.approvalId, "session")).toBe(true);
      return call;
    };
    // The CLI is told about this call only: no rule for it to keep, in the conversation or in its own settings.
    expect(await ask(await start())).toEqual({ behavior: "allow", updatedInput: { command: "pnpm test" } });
    await runtime.stop("s1");
    const resumed = await start("default", { resumeRuntimeSessionId: "rt-1" });
    expect(resumed.params.options).toMatchObject({ resume: "rt-1", settingSources: ["project"] });
    await expect(ask(resumed)).resolves.toMatchObject({ behavior: "allow" });
    await runtime.stop("s1");
  });

  it("denies with the reviewer comment", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    const p = q.params.options.canUseTool?.("Write", { file_path: "x.ts" }, { signal: signal() } as never);
    await tick();
    const req = events.find((e) => e.type === "approval.requested") as { approvalId: string };
    runtime.resolveApproval("s1", req.approvalId, "deny", "not now");
    await expect(p).resolves.toEqual({ behavior: "deny", message: "Denied by the workspace user: not now" });
  });

  it("expires to deny after the timeout", async () => {
    const { start, events } = setup({ approvalTimeoutMs: 20 });
    const q = await start();
    const res = await q.params.options.canUseTool?.("Write", { file_path: "x.ts" }, {
      signal: signal(),
    } as never);
    expect(res).toMatchObject({ behavior: "deny" });
    expect(events.find((e) => e.type === "approval.resolved")).toMatchObject({ decision: "expired" });
  });

  it("denies secret paths without asking, in canUseTool and in the PreToolUse hook", async () => {
    const { start, events, cwd } = setup();
    const q = await start();
    const res = await q.params.options.canUseTool?.("Read", { file_path: `${cwd}/.env.local` }, {
      signal: signal(),
    } as never);
    expect(res).toMatchObject({ behavior: "deny" });
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);

    const hook = q.params.options.hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
    const hookInput = (tool_name: string, tool_input: unknown) =>
      ({
        hook_event_name: "PreToolUse",
        tool_name,
        tool_input,
        tool_use_id: "t",
        session_id: "s",
        transcript_path: "",
        cwd,
      }) as never;
    await expect(
      hook(hookInput("Bash", { command: "cat .env" }), "t", { signal: signal() }),
    ).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    await expect(
      hook(hookInput("Read", { file_path: `${cwd}/src/a.ts` }), "t", { signal: signal() }),
    ).resolves.toEqual({});
  });
});

describe("ClaudeCodeRuntime — prompts, interrupt, stop", () => {
  it("runs prompts one at a time in order", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await tick();
    expect(q.prompts.map((p) => p.message.content)).toEqual(["one"]);
    q.emit(result(0.01));
    await tick();
    await tick();
    expect(q.prompts.map((p) => p.message.content)).toEqual(["one", "two"]);
    q.emit(result(0.03));
    await tick();
    await tick();
    const completed = events.filter((e) => e.type === "prompt.completed") as Array<{
      promptId: string;
      costUsd: number;
    }>;
    expect(completed.map((c) => [c.promptId, c.costUsd])).toEqual([
      ["p1", 0.01],
      ["p2", 0.02],
    ]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("interrupt() calls the SDK, denies pending approvals and flags the prompt", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "long task" });
    const pending = q.params.options.canUseTool?.("Bash", { command: "sleep 100" }, {
      signal: signal(),
    } as never);
    await tick();
    await runtime.interrupt("s1");
    expect(q.interrupts).toBe(1);
    await expect(pending).resolves.toMatchObject({ behavior: "deny" });
    q.emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["interrupted"],
      total_cost_usd: 0,
      usage: {},
    });
    await tick();
    await tick();
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({
      promptId: "p1",
      interrupted: true,
    });
    expect(events.some((e) => e.type === "session.error")).toBe(false);
  });

  it("stop() closes the input stream and reports completed", async () => {
    const { start, runtime, events } = setup();
    await start();
    await runtime.stop("s1");
    expect(events.at(-1)).toEqual({ type: "session.state", status: "completed" });
    await expect(runtime.prompt("s1", { promptId: "x", text: "y" })).rejects.toBeInstanceOf(RuntimeError);
  });
});

const settingsEvents = (events: SessionEvent[]) =>
  events.filter(
    (e): e is Extract<SessionEvent, { type: "session.settings" }> => e.type === "session.settings",
  );

describe("ClaudeCodeRuntime — prompt images at Agent SDK 0.3.282 (06.1-03, D-05)", () => {
  const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const WEBP = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";

  it("says it can take images", () => {
    expect(setup().runtime.capabilities.supportsImages).toBe(true);
  });

  it("pushes one SDKUserMessage with base64 image blocks before the text, in order, with no filename", async () => {
    const { start, runtime } = setup();
    const q = await start();
    await runtime.prompt("s1", {
      promptId: "p1",
      text: "what changed in these screenshots?",
      images: [
        { mediaType: "image/png", dataBase64: PNG },
        { mediaType: "image/webp", dataBase64: WEBP },
      ],
    });
    await tick();
    // Typed against the installed SDK: a shape change in SDKUserMessage / ImageBlockParam fails typecheck here.
    const png = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG },
    } satisfies ImageBlockParam;
    const webp = {
      type: "image",
      source: { type: "base64", media_type: "image/webp", data: WEBP },
    } satisfies ImageBlockParam;
    const text = { type: "text", text: "what changed in these screenshots?" } satisfies TextBlockParam;
    const expected: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: [png, webp, text] },
      parent_tool_use_id: null,
    };
    expect(q.prompts).toHaveLength(1);
    expect(q.prompts[0]).toStrictEqual(expected);
    expect(JSON.stringify(q.prompts[0])).not.toMatch(/name|path|"url"|file/i);
  });

  it("a prompt without images still pushes plain string content", async () => {
    const { start, runtime } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "just text" });
    await runtime.prompt("s1", { promptId: "p2", text: "empty list", images: [] });
    await tick();
    expect(q.prompts[0]).toStrictEqual({
      type: "user",
      message: { role: "user", content: "just text" },
      parent_tool_use_id: null,
    });
    q.emit(result());
    await settle();
    expect(q.prompts[1]?.message.content).toBe("empty list");
  });
});

describe("ClaudeCodeRuntime — settings between turns (D-07, D-14)", () => {
  it("applies a model change at once while idle and reports it", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.configure("s1", { model: "sonnet" });
    expect(q.methodCalls("setModel")).toEqual(["sonnet"]);
    expect(settingsEvents(events).at(-1)).toMatchObject({ model: "sonnet", permissionMode: "default" });
  });

  it("holds a change made during a turn and applies it before the next prompt is pushed", async () => {
    const { start, runtime } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await runtime.configure("s1", { model: "sonnet" });
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(q.methodCalls("setModel")).toEqual([]);
    q.emit(result());
    await settle();
    expect(q.log).toEqual(["prompt:one", 'setModel:"sonnet"', "prompt:two"]);
  });

  it("merges several changes made during one turn into one application (last value wins)", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await runtime.configure("s1", { model: "sonnet" });
    await runtime.configure("s1", { model: "opus" });
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    q.emit(result());
    await settle();
    expect(q.methodCalls("setModel")).toEqual(["opus"]);
    expect(settingsEvents(events).at(-1)).toMatchObject({ model: "opus" });
  });

  it("a failing setModel reports the error, rejects with settings_rejected and leaves the next prompt alone", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    q.failNext.set("setModel", "model not available for your account");
    await expect(runtime.configure("s1", { model: "nope" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
    expect(events.some((e) => e.type === "session.error")).toBe(true);
    expect(settingsEvents(events)).toEqual([]);
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    expect(q.log).toEqual(['setModel:"nope"', "prompt:one"]);
  });

  it("a held change that fails at dispatch is dropped and the turn still runs", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await runtime.configure("s1", { model: "nope" });
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    q.failNext.set("setModel", "model not available");
    q.emit(result());
    await settle();
    expect(q.log).toEqual(["prompt:one", 'setModel:"nope"', "prompt:two"]);
    expect(events.filter((e) => e.type === "session.error")).toHaveLength(1);
    q.emit(result());
    await runtime.prompt("s1", { promptId: "p3", text: "three" });
    await settle();
    expect(q.methodCalls("setModel")).toEqual(["nope"]);
  });

  it("refuses a permission mode outside its capabilities", async () => {
    const { start, runtime } = setup();
    const q = await start();
    await expect(runtime.configure("s1", { permissionMode: "fullAccess" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
    expect(q.calls).toEqual([]);
  });
});

const PROBE_MODELS: ModelInfo[] = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "Opus 5.5" },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus",
    description: "Opus 5.5",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsFastMode: true,
    supportsAutoMode: true,
  },
  { value: "claude-opus-4-6", displayName: "Opus 4.6", description: "Older", supportsEffort: true },
  { value: "haiku", displayName: "Haiku", description: "Fast" },
];

const prepareProbe = (q: FakeQuery) => {
  q.models = PROBE_MODELS;
  q.windows = {
    opus: 1_000_000,
    "opus[1m]": 1_000_000,
    "claude-opus-4-6": 200_000,
    "claude-opus-4-6[1m]": 1_000_000,
    haiku: 200_000,
  };
};

describe("ClaudeCodeRuntime — catalog() (no turn, D-08 … D-11)", () => {
  it("opens one throw-away query, reads the models, probes the windows, closes it and sends no prompt", async () => {
    const { runtime, queries } = setup({ prepare: prepareProbe });
    const catalog = await runtime.catalog();
    expect(queries).toHaveLength(1);
    const q = queries[0] as FakeQuery;
    await settle();
    expect(q.prompts).toEqual([]);
    expect(q.closed).toBe(true);
    expect(q.methodCalls("initializationResult")).toHaveLength(1);
    expect(q.methodCalls("setModel")).toEqual([
      "opus",
      "opus[1m]",
      "claude-opus-4-6",
      "claude-opus-4-6[1m]",
      "haiku",
      "haiku[1m]",
    ]);
    expect(q.methodCalls("getContextUsage")).toHaveLength(6);
    // Same locked-down options as a session.
    const o = q.params.options;
    expect(o.allowDangerouslySkipPermissions).toBe(false);
    // Not plan: plan mode runs Haiku as Sonnet and the probe would read the wrong window (2.1.289).
    expect(o.permissionMode).toBe("default");
    await expect(
      o.canUseTool?.("Read", { file_path: "a" }, { signal: signal() } as never),
    ).resolves.toMatchObject({ behavior: "deny" });
    expect(o.settingSources).toEqual(["project"]);
    const perms = (o.settings as { permissions: { deny: string[]; disableBypassPermissionsMode: string } })
      .permissions;
    expect(perms.disableBypassPermissionsMode).toBe("disable");
    expect(perms.deny).toEqual(expect.arrayContaining(["Read(**/.env)"]));
    expect(o.env?.OCW_DEVICE_TOKEN).toBeUndefined();

    expect(catalog?.runtimeVersion).toBe("2.1.289");
    expect(catalog?.permissionModes).toEqual(runtime.capabilities.supportsPermissionModes);
    const byId = new Map(catalog?.models.map((m) => [m.id, m]));
    expect(byId.get("opus")).toMatchObject({
      isDefault: true,
      contextWindows: [],
      defaultContextWindow: 1_000_000,
    });
    expect(byId.get("claude-opus-4-6")).toMatchObject({
      legacy: true,
      contextWindows: [200_000, 1_000_000],
      defaultContextWindow: 200_000,
    });
    expect(byId.get("haiku")).toMatchObject({ contextWindows: [], defaultContextWindow: 200_000 });
    // 06.1 (P-08): the SDK's ModelInfo has no modality field, so image input stays unknown (allowed).
    for (const m of catalog?.models ?? []) expect(m).not.toHaveProperty("imageInput");
  });

  it("a failing probe yields a catalog without context windows instead of failing", async () => {
    const { runtime } = setup({
      prepare: (q) => {
        q.models = PROBE_MODELS;
        q.windows = {};
      },
    });
    const catalog = await runtime.catalog();
    expect(catalog?.models.length).toBe(3);
    for (const m of catalog?.models ?? []) {
      expect(m.contextWindows).toEqual([]);
      expect(m.defaultContextWindow).toBeNull();
    }
  });

  it("is cached, and null when the CLI is missing or signed out", async () => {
    const { runtime, queries } = setup({ prepare: prepareProbe });
    await runtime.catalog();
    await runtime.catalog();
    expect(queries).toHaveLength(1);
    const signedOut = setup({
      detect: () =>
        Promise.resolve({ id: "claude-code", installed: true, version: "2.1.289", loggedIn: false }),
    });
    await expect(signedOut.runtime.catalog()).resolves.toBeNull();
    expect(signedOut.queries).toHaveLength(0);
  });
});

// 07.18-19 R1.8: a device whose own Claude CLI is signed out still has a catalog and titles through a pool token.
describe("ClaudeCodeRuntime — a device without its own Claude login (07.18-19 R1.8)", () => {
  const signedOut = () =>
    Promise.resolve({ id: "claude-code" as const, installed: true, version: "2.1.289", loggedIn: false });
  const titleQuery = (queries: FakeQuery[]) => queries.find((q) => Array.isArray(q.params.options.tools));
  const flagEnv = (q: FakeQuery | undefined) =>
    (q?.params.options.settings as { env?: Record<string, string> } | undefined)?.env;
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("no pool session: no catalog and no query, as before", async () => {
    const { runtime, queries } = setup({ detect: signedOut, prepare: prepareProbe });
    expect(runtime.catalogReadyWithoutLogin()).toBe(false);
    await expect(runtime.catalog()).resolves.toBeNull();
    expect(queries).toHaveLength(0);
  });

  it("collects the catalog with a live pool session's token, stripped and pinned like that session", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
    const { runtime, queries, start } = setup({ detect: signedOut, prepare: prepareProbe });
    await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    expect(runtime.catalogReadyWithoutLogin()).toBe(true);
    const catalog = await runtime.catalog();
    expect(catalog?.models.length).toBeGreaterThan(0);
    const probe = queries.at(-1);
    expect(probe?.params.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(POOL_TOKEN_A);
    expect(probe?.params.options.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(flagEnv(probe)).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_API_KEY: "",
    });
    expect(probe?.prompts).toEqual([]);
    await runtime.stop("s1");
    expect(runtime.catalogReadyWithoutLogin()).toBe(false);
  });

  it("a signed-in device keeps its own login for the catalog, even with a pool session", async () => {
    const { runtime, queries, start } = setup({ prepare: prepareProbe });
    await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    await runtime.catalog();
    const probe = queries.at(-1);
    expect(probe?.params.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(flagEnv(probe)).toBeUndefined();
  });

  it("a pool session's title runs on that session's token, never the device's login", async () => {
    const { runtime, queries, start } = setup({ prepare: prepareProbe });
    await start("default", { account: tokenAccount("a", POOL_TOKEN_A) });
    await runtime
      .generateTitle({ sessionId: "s1", prompt: "fix the bug", model: "haiku", signal: signal() })
      .catch(() => undefined);
    const title = titleQuery(queries);
    expect(title?.params.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(POOL_TOKEN_A);
    expect(flagEnv(title)).toMatchObject({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" });
    expect(JSON.stringify(title?.params.options.settings)).not.toContain(POOL_TOKEN_A);
  });

  it("a session on the device's own login keeps that login for its title", async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "the-parent-one";
    const { runtime, queries, start } = setup({ prepare: prepareProbe });
    await start("default");
    await runtime
      .generateTitle({ sessionId: "s1", prompt: "fix the bug", model: "haiku", signal: signal() })
      .catch(() => undefined);
    const title = titleQuery(queries);
    expect(title?.params.options.env).toEqual(childEnv(process.env, false));
    expect(flagEnv(title)).toBeUndefined();
  });
});

describe("ClaudeCodeRuntime — the pool's catalog credential on a signed-out device (07.18.1 D-12, discretion item)", () => {
  const signedOut = () =>
    Promise.resolve({ id: "claude-code" as const, installed: true, version: "2.1.289", loggedIn: false });
  const flagEnv = (q: FakeQuery | undefined) =>
    (q?.params.options.settings as { env?: Record<string, string> } | undefined)?.env;
  const catalogCredential = (token = PROXY_TOKEN_1, expiresAt = inHours(12)) => ({
    token,
    expiresAt,
    baseUrl: PROXY_BASE,
  });
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("collects the catalog through the proxy with model discovery, no fast mode, before any session", async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "the-parent-one";
    const { runtime, queries } = setup({
      detect: signedOut,
      prepare: (q) => {
        prepareProbe(q);
        q.models = q.models.map((m) => ({ ...m, supportsFastMode: true }));
      },
    });
    expect(runtime.catalogReadyWithoutLogin()).toBe(false);
    runtime.setCatalogCredential(catalogCredential());
    expect(runtime.catalogReadyWithoutLogin()).toBe(true);
    const catalog = await runtime.catalog();
    expect(catalog?.models.length).toBeGreaterThan(0);
    for (const m of catalog?.models ?? []) expect(m.fastMode.supported, m.id).toBe(false);
    const probe = queries.at(-1);
    expect(probe?.params.options.env).toMatchObject({
      ANTHROPIC_AUTH_TOKEN: PROXY_TOKEN_1,
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    });
    expect(probe?.params.options.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(flagEnv(probe)?.ANTHROPIC_BASE_URL).toBe(PROXY_BASE);
    expect(JSON.stringify(probe?.params.options.settings)).not.toContain(PROXY_TOKEN_1);
    expect(probe?.prompts).toEqual([]);
  });

  it("withdrawn or expired, the credential gives no catalog", async () => {
    const { runtime, queries } = setup({ detect: signedOut, prepare: prepareProbe });
    runtime.setCatalogCredential(catalogCredential(PROXY_TOKEN_1, new Date(Date.now() - 1000).toISOString()));
    expect(runtime.catalogReadyWithoutLogin()).toBe(false);
    await expect(runtime.catalog()).resolves.toBeNull();
    runtime.setCatalogCredential(catalogCredential());
    runtime.setCatalogCredential(null);
    expect(runtime.catalogReadyWithoutLogin()).toBe(false);
    await expect(runtime.catalog()).resolves.toBeNull();
    expect(queries).toHaveLength(0);
  });

  it("a signed-in device keeps its own login for the catalog", async () => {
    const { runtime, queries } = setup({ prepare: prepareProbe });
    runtime.setCatalogCredential(catalogCredential());
    await runtime.catalog();
    const probe = queries.at(-1);
    expect(probe?.params.options.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(flagEnv(probe)).toBeUndefined();
  });

  it("review clients WR-04: a signed-in device the pool serves offers no fast mode; it comes back when the pool stops", async () => {
    const { runtime } = setup({
      prepare: (q) => {
        prepareProbe(q);
        q.models = q.models.map((m) => ({ ...m, supportsFastMode: true }));
      },
    });
    const offered = async () => (await runtime.catalog())?.models.some((m) => m.fastMode.supported);
    expect(await offered()).toBe(true);
    // Every Claude pool session on this daemon runs through the proxy, where fast mode is off (D-06).
    runtime.setCatalogCredential(catalogCredential(), true);
    expect(await offered()).toBe(false);
    runtime.setCatalogCredential(null, false);
    expect(await offered()).toBe(true);
  });
});

describe("ClaudeCodeRuntime — effort, fast mode, context window, modes (D-09 … D-12)", () => {
  it("effort and fast mode go through applyFlagSettings with only the changed scalar keys", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.configure("s1", { effort: "high" });
    await runtime.configure("s1", { effort: null });
    await runtime.configure("s1", { fastMode: true });
    expect(q.methodCalls("applyFlagSettings")).toEqual([
      { effortLevel: "high" },
      { effortLevel: null },
      { fastMode: true },
    ]);
    expect(settingsEvents(events).at(-1)).toMatchObject({ effort: null, fastMode: true });
  });

  it("start-time effort / fast mode are applied before the first turn", async () => {
    const { start, runtime } = setup();
    const q = await start("default", { effort: "low", fastMode: true });
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    expect(q.log).toEqual(['applyFlagSettings:{"effortLevel":"low","fastMode":true}', "prompt:one"]);
    // fastMode false at start is the default: no control request.
    const other = setup();
    const q2 = await other.start("default", { fastMode: false });
    await other.runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    expect(q2.log).toEqual(["prompt:one"]);
  });

  it("the context window re-selects the model with or without [1m] where the catalog offers both", async () => {
    const { start, runtime, events } = setup({ prepare: prepareProbe });
    const q = await start("default", { model: "claude-opus-4-6" });
    await runtime.configure("s1", { contextWindow: 1_000_000 });
    expect(settingsEvents(events).at(-1)).toMatchObject({
      model: "claude-opus-4-6",
      contextWindow: 1_000_000,
    });
    await runtime.configure("s1", { contextWindow: 200_000 });
    expect(q.methodCalls("setModel")).toEqual(["claude-opus-4-6[1m]", "claude-opus-4-6"]);
    expect(settingsEvents(events).at(-1)).toMatchObject({ contextWindow: 200_000 });
    // A model change reports the new model's base window from the catalog.
    await runtime.configure("s1", { model: "opus" });
    expect(settingsEvents(events).at(-1)).toMatchObject({ model: "opus", contextWindow: 1_000_000 });
  });

  it("refuses a context window the model does not offer", async () => {
    const { start, runtime } = setup({ prepare: prepareProbe });
    const q = await start("default", { model: "opus" });
    await expect(runtime.configure("s1", { contextWindow: 200_000 })).rejects.toMatchObject({
      code: "settings_rejected",
    });
    expect(q.methodCalls("setModel")).toEqual([]);
  });

  it("permission modes plan / default / acceptEdits / auto go through setPermissionMode", async () => {
    const { start, runtime, events } = setup();
    const q = await start("plan");
    await runtime.configure("s1", { permissionMode: "auto" });
    await runtime.configure("s1", { permissionMode: "plan" });
    await runtime.configure("s1", { permissionMode: "acceptEdits" });
    expect(q.methodCalls("setPermissionMode")).toEqual(["auto", "plan", "acceptEdits"]);
    expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: "acceptEdits" });
    expect(runtime.capabilities.supportsPermissionModes).toEqual(["default", "acceptEdits", "plan", "auto"]);
  });

  it("starts in auto mode (confirmed by the 2.1.289 settings fixture)", async () => {
    const { start } = setup();
    const q = await start("auto");
    expect(q.params.options.permissionMode).toBe("auto");
  });
});

describe("ClaudeCodeRuntime — per-turn mode cap (P-07)", () => {
  it("lowers the mode before a capped turn and restores it before the next uncapped one", async () => {
    const { start, runtime } = setup();
    const q = await start("acceptEdits");
    await runtime.prompt("s1", { promptId: "p1", text: "capped", permissionMode: "default" });
    await runtime.prompt("s1", { promptId: "p2", text: "free" });
    await settle();
    q.emit(result());
    await settle();
    expect(q.log).toEqual([
      'setPermissionMode:"default"',
      "prompt:capped",
      'setPermissionMode:"acceptEdits"',
      "prompt:free",
    ]);
  });

  // Probed on CLI 2.1.358: whatever mode it was launched with, it starts in default and says so in the init that
  // follows the first message; after an answered setPermissionMode, its status and init frames report that mode.
  const startsInDefault = (q: FakeQuery) => {
    let mode = "default";
    const set = q.setPermissionMode.bind(q);
    q.setPermissionMode = async (next) => {
      await set(next);
      mode = next;
      q.emit({ type: "system", subtype: "status", permissionMode: mode, session_id: "rt-1" });
    };
    const push = q.prompts.push.bind(q.prompts);
    q.prompts.push = (...messages) => {
      q.emit({ type: "system", subtype: "init", permissionMode: mode, session_id: "rt-1" });
      return push(...messages);
    };
  };

  it.each([
    ["plan", undefined],
    ["plan", "previous-id"],
    ["acceptEdits", undefined],
    ["auto", undefined],
  ] as const)(
    "confirms %s before the first prompt of a CLI that starts in default (resume %s)",
    async (mode, resumeRuntimeSessionId) => {
      const { start, runtime, events } = setup({ prepare: startsInDefault });
      const q = await start(mode, resumeRuntimeSessionId ? { resumeRuntimeSessionId } : {});
      await runtime.prompt("s1", { promptId: "p1", text: "one", permissionMode: mode });
      await settle();
      expect(events.filter((e) => e.type === "session.error")).toEqual([]);
      expect(q.closed).toBe(false);
      expect(q.log).toEqual([`setPermissionMode:"${mode}"`, "prompt:one"]);
      expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: mode });
      q.emit(result());
      await settle();
      await runtime.prompt("s1", { promptId: "p2", text: "two", permissionMode: mode });
      await settle();
      // Once per process: a confirmed mode is not asked for again.
      expect(q.log.slice(2)).toEqual(["prompt:two"]);
    },
  );

  it("confirms plan again in the process that replaces a retired one", async () => {
    const { start, runtime, events, queries } = setup({ prepare: startsInDefault });
    const first = await start("plan");
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    first.emit(result());
    await settle();
    await expect(runtime.retireIdle()).resolves.toBe(1);
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(queries[1]?.log).toEqual(['setPermissionMode:"plan"', "prompt:two"]);
    expect(events.filter((e) => e.type === "session.error")).toEqual([]);
  });

  it("never sends the first prompt of a plan session when the CLI refuses plan", async () => {
    const { start, runtime, events } = setup();
    const q = await start("plan");
    q.failNext.set("setPermissionMode", "mode refused");
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    expect(q.prompts).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "prompt.completed", promptId: "p1", isError: true }),
    );
  });

  it("a cap above the configured mode changes nothing", async () => {
    const { start, runtime } = setup();
    const q = await start("plan");
    await runtime.prompt("s1", { promptId: "p1", text: "one", permissionMode: "acceptEdits" });
    await settle();
    expect(q.log).toEqual(['setPermissionMode:"plan"', "prompt:one"]);
  });

  it("fails the turn without pushing it when the mode cannot be lowered", async () => {
    const { start, runtime, events } = setup();
    const q = await start("acceptEdits");
    q.failNext.set("setPermissionMode", "control request failed");
    await runtime.prompt("s1", { promptId: "p1", text: "capped", permissionMode: "plan" });
    await runtime.prompt("s1", { promptId: "p2", text: "next" });
    await settle();
    expect(q.prompts.map((p) => p.message.content)).toEqual(["next"]);
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({
      promptId: "p1",
      isError: true,
    });
    expect(events.some((e) => e.type === "session.error")).toBe(true);
  });
});

type Perms = { deny?: string[]; disableBypassPermissionsMode?: string };
const perms = (q: FakeQuery) => (q.params.options.settings as { permissions: Perms }).permissions;
const init = (permissionMode: string, session_id = "rt-1") => ({
  type: "system",
  subtype: "init",
  permissionMode,
  session_id,
  model: "claude-opus-5-5",
});

const modeLadder = ["plan", "default", "acceptEdits", "auto", "fullAccess"] as const;
const modeCaps = modeLadder.flatMap((configured, index) =>
  modeLadder.slice(0, index + 1).map((cap) => ({ configured, cap })),
);
const nativeMode = (mode: PermissionMode) => (mode === "fullAccess" ? "bypassPermissions" : mode);

function checkLaunch(q: FakeQuery, mode: PermissionMode) {
  const { options } = q.params;
  expect(options.permissionMode).toBe(nativeMode(mode));
  expect(options.allowDangerouslySkipPermissions).toBe(mode === "fullAccess");
  expect(perms(q).disableBypassPermissionsMode).toBe(mode === "fullAccess" ? undefined : "disable");
  expect(perms(q).deny).toEqual(secretDenyRules());
  expect(options.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
  expect(typeof options.canUseTool).toBe("function");
}
function tryRead(q: FakeQuery) {
  const hook = q.params.options.hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
  return hook(
    {
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "src/main.ts" },
      tool_use_id: "fixture",
      session_id: "s1",
      transcript_path: "",
      cwd: q.params.options.cwd,
    } as never,
    "fixture",
    { signal: signal() },
  );
}

describe.each(["2.1.287", "2.1.332"])("offline Claude Code %s, SDK 0.3.282", (version) => {
  const fixture = (allowFullAccess = () => true) =>
    setup({
      allowFullAccess,
      detect: async () => ({ id: "claude-code", installed: true, version, loggedIn: true }),
    });

  it.each(modeCaps)(
    "resumes $configured with a $cap ceiling, including idle wake",
    async ({ configured, cap }) => {
      const { runtime, start, queries, events } = fixture();
      try {
        const initial = await start(configured, { resumeRuntimeSessionId: "rt-1" });
        expect((await runtime.detect()).version).toBe(version);
        checkLaunch(initial, configured);
        expect(initial.params.options.resume).toBe("rt-1");
        initial.emit(init(nativeMode(configured)));
        await tick();
        expect(settingsEvents(events).at(-1)?.permissionMode).toBe(configured);
        expect(await runtime.retireIdle()).toBe(1);
        await runtime.prompt("s1", { promptId: "capped", text: "first", permissionMode: cap });
        await tick();
        const active = queries.at(-1)!;
        checkLaunch(active, cap);
        expect(active.params.options.resume).toBe("rt-1");
        expect(active.prompts).toHaveLength(1);
        active.emit(init(nativeMode(cap)));
        active.emit(result());
        await settle(2);
        expect(settingsEvents(events).at(-1)?.permissionMode).toBe(cap);
        await runtime.configure("s1", { permissionMode: cap });
        await runtime.prompt("s1", { promptId: "after", text: "next" });
        await tick();
        expect(queries.at(-1)!.params.options.allowDangerouslySkipPermissions).toBe(cap === "fullAccess");
        expect(queries.at(-1)!.prompts.at(-1)?.message.content).toBe("next");
        expect(JSON.stringify(events).includes("bypassPermissions")).toBe(false);
      } finally {
        await runtime.stopAll();
      }
    },
  );

  it.each(["bypassPermissions", "dontAsk", "auto", "acceptEdits", "default", "fullAccess"])(
    "stops a read-only query on unauthorized %s readback and denies its hooks",
    async (permissionMode) => {
      const { start, runtime, events } = fixture();
      try {
        const q = await start("plan");
        await runtime.prompt("s1", { promptId: "read", text: "inspect", permissionMode: "plan" });
        q.emit({ type: "system", subtype: "status", permissionMode });
        await settle(2);
        expect(q.closed).toBe(true);
        expect(q.params.options.abortController?.signal.aborted).toBe(true);
        expect(events.some((e) => e.type === "session.error")).toBe(true);
        expect(events.some((e) => e.type === "session.settings" && e.permissionMode === permissionMode)).toBe(
          false,
        );
        await expect(tryRead(q)).resolves.toMatchObject({
          hookSpecificOutput: { permissionDecision: "deny" },
        });
      } finally {
        await runtime.stopAll();
      }
    },
  );
  it("rejects native mode inputs on queued prompts and steers before dispatch", async () => {
    const { start, runtime } = fixture();
    try {
      const q = await start();
      await runtime.prompt("s1", { promptId: "first", text: "one" });
      for (const method of ["prompt", "steer"] as const) {
        await expect(
          runtime[method]("s1", {
            promptId: randomUUID(),
            text: "two",
            permissionMode: "bypassPermissions" as PermissionMode,
          }),
        ).rejects.toMatchObject({ code: "permission_mode_rejected" });
      }
      expect(q.prompts).toHaveLength(1);
    } finally {
      await runtime.stopAll();
    }
  });
  it("keeps the lower mode for a queued prompt when an unrelated held setting fails", async () => {
    const { start, runtime, queries } = fixture();
    try {
      const q = await start("fullAccess");
      await runtime.prompt("s1", { promptId: "one", text: "first" });
      q.failNext.set("applyFlagSettings", "synthetic setting refusal");
      await runtime.configure("s1", { permissionMode: "plan", effort: "high" });
      await runtime.prompt("s1", { promptId: "two", text: "second" });
      q.emit(result());
      await settle();
      expect(q.prompts.map((m) => m.message.content)).toEqual(["first"]);
      checkLaunch(queries.at(-1)!, "plan");
      expect(queries.at(-1)!.prompts.at(-1)?.message.content).toBe("second");
    } finally {
      await runtime.stopAll();
    }
  });
  it("rechecks opt-in after awaiting the old query close", async () => {
    let enabled = true;
    const { start, runtime, queries } = fixture(() => enabled);
    try {
      const q = await start("default");
      const close = q.close.bind(q);
      q.close = () => {
        enabled = false;
        close();
      };
      await expect(runtime.configure("s1", { permissionMode: "fullAccess" })).rejects.toMatchObject({
        code: "settings_rejected",
      });
      expect(queries.some((v) => v.params.options.allowDangerouslySkipPermissions)).toBe(false);
    } finally {
      await runtime.stopAll();
    }
  });
  it("blocks a running process's tools and steering on opt-out and rejects retired callbacks after a downgrade", async () => {
    let enabled = true;
    const { start, runtime, queries } = fixture(() => enabled);
    try {
      const initial = await start("fullAccess", { account: proxyAccount("fixture", PROXY_TOKEN_1) });
      await runtime.prompt("s1", { promptId: "one", text: "start" });
      enabled = false;
      await expect(tryRead(initial)).resolves.toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
      await expect(runtime.steer("s1", { promptId: randomUUID(), text: "next" })).rejects.toMatchObject({
        code: "permission_mode_rejected",
      });
      initial.emit(result());
      await settle(2);
      await runtime.configure("s1", { permissionMode: "plan" });
      const current = queries.at(-1)!;
      checkLaunch(current, "plan");
      const flags = current.params.options.settings as { env: Record<string, string> };
      expect(flags.env.ANTHROPIC_BASE_URL).toBe(PROXY_BASE);
      expect(JSON.stringify(current.params.options.settings).includes(PROXY_TOKEN_1)).toBe(false);
      await expect(tryRead(current)).resolves.toEqual({});
      enabled = true;
      await expect(tryRead(initial)).resolves.toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    } finally {
      await runtime.stopAll();
    }
  });
});

describe("ClaudeCodeRuntime — Full access through ADR-0012 only (D-01, D-03, D-04, P-11)", () => {
  // Claude Code 2.1.348 calls canUseTool even in bypass for a server requesting interaction.
  const notes = {
    mcpServer: { name: "notes", source: "dynamic" },
    suppressAlwaysAllowRule: true,
    toolUseID: "t1",
    requestId: "r1",
  };
  const tool = "mcp__notes__list";

  it.each([undefined, "previous-id"])(
    "confirms Full access before the first prompt (resume %s)",
    async (resumeRuntimeSessionId) => {
      const { start, runtime } = setup({ allowFullAccess: () => true });
      const q = await start("fullAccess", resumeRuntimeSessionId ? { resumeRuntimeSessionId } : {});
      await runtime.prompt("s1", { promptId: "p1", text: "list", permissionMode: "fullAccess" });
      await settle();
      expect(q.log.slice(-2)).toEqual(['setPermissionMode:"bypassPermissions"', "prompt:list"]);
    },
  );

  it("never sends the first prompt when the CLI refuses Full access", async () => {
    const { start, runtime, events } = setup({ allowFullAccess: () => true });
    const q = await start("fullAccess");
    q.failNext.set("setPermissionMode", "mode refused");
    await runtime.prompt("s1", { promptId: "p1", text: "list", permissionMode: "fullAccess" });
    await settle();
    expect(q.prompts).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "prompt.completed", promptId: "p1", isError: true }),
    );
  });

  it("allows an MCP call only on the live Full access turn without caching it", async () => {
    let enabled = true;
    const { start, runtime, events, queries } = setup({ allowFullAccess: () => enabled });
    const q = await start("fullAccess");
    q.emit(init("bypassPermissions"));
    await runtime.prompt("s1", { promptId: "p1", text: "list" });
    await settle();
    const invoke = (query: FakeQuery) =>
      query.params.options.canUseTool?.(tool, {}, { ...notes, signal: signal() });
    const first = invoke(q);
    await tick();
    expect(events.filter((e) => e.type === "approval.requested")).toHaveLength(0);
    await expect(first).resolves.toEqual({ behavior: "allow", updatedInput: {} });

    const expectPrompt = async (query: FakeQuery) => {
      const pending = invoke(query);
      await tick();
      const req = events.filter((e) => e.type === "approval.requested").at(-1);
      if (!req) throw new Error("expected approval");
      expect(runtime.resolveApproval("s1", req.approvalId, "deny")).toBe(true);
      await expect(pending).resolves.toMatchObject({ behavior: "deny" });
    };
    enabled = false;
    // A bypass process whose Full access is withdrawn is no longer authorized: every call is refused, none asked.
    const before = events.filter((e) => e.type === "approval.requested").length;
    await expect(invoke(q)).resolves.toMatchObject({ behavior: "deny" });
    expect(events.filter((e) => e.type === "approval.requested")).toHaveLength(before);
    enabled = true;
    q.emit(result());
    await settle();
    await expectPrompt(q);
    await runtime.prompt("s1", { promptId: "p2", text: "list", permissionMode: "default" });
    await settle();
    await expectPrompt(queries[1] as FakeQuery);
    await runtime.stopAll();
  });

  it("keeps mandatory prompts, secret denies and reserved server checks in Full access", async () => {
    const { start, runtime, events } = setup({ allowFullAccess: () => true });
    const q = await start("fullAccess");
    await runtime.prompt("s1", { promptId: "p1", text: "list" });
    await settle();
    const ask = q.params.options.canUseTool;
    for (const [name, options] of [
      [tool, { ...notes, matchedAskRule: { source: "flagSettings", toolName: tool } }],
      [tool, { ...notes, decisionReason: "Your organization requires approval for this tool" }],
      [tool, { ...notes, defaultToNo: true }],
      [tool, { ...notes, blockedPath: "outside" }],
      [tool, { ...notes, mcpServer: undefined }],
      ["Bash", notes],
    ] as const) {
      const pending = ask?.(name, {}, { ...options, signal: signal() });
      await tick();
      const req = events.filter((e) => e.type === "approval.requested").at(-1);
      if (!req) throw new Error("expected approval");
      expect(runtime.resolveApproval("s1", req.approvalId, "deny")).toBe(true);
      await expect(pending).resolves.toMatchObject({ behavior: "deny" });
    }
    await expect(ask?.(tool, { path: ".env" }, { ...notes, signal: signal() })).resolves.toMatchObject({
      behavior: "deny",
    });
    await expect(
      ask?.("mcp__ocw_session__settle", {}, { ...notes, signal: signal() }),
    ).resolves.toMatchObject({ behavior: "deny" });
    await runtime.stopAll();
  });

  it("an authorized fullAccess start runs bypassPermissions with the secret deny rules and hooks kept", async () => {
    const { start } = setup({ allowFullAccess: () => true });
    const q = await start("fullAccess");
    const o = q.params.options;
    expect(o.permissionMode).toBe("bypassPermissions");
    expect(o.allowDangerouslySkipPermissions).toBe(true);
    expect(perms(q).deny).toEqual(secretDenyRules());
    expect(perms(q).disableBypassPermissionsMode).toBeUndefined();
    expect(o.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    expect(typeof o.canUseTool).toBe("function");
    expect(o.settingSources).toEqual(["project"]);
  });

  it("refuses fullAccess when the device gate is closed", async () => {
    const { runtime, cwd, queries } = setup({ allowFullAccess: () => false });
    expect(runtime.capabilities.supportsPermissionModes).not.toContain("fullAccess");
    await expect(
      runtime.start({ sessionId: "s1", cwd, permissionMode: "fullAccess" }, () => undefined),
    ).rejects.toMatchObject({ code: "permission_mode_rejected" });
    expect(queries).toHaveLength(0);
  });

  it("with the gate open, any other mode still starts locked down (no bypass availability)", async () => {
    const { start, runtime } = setup({ allowFullAccess: () => true });
    expect(runtime.capabilities.supportsPermissionModes).toContain("fullAccess");
    const q = await start("acceptEdits");
    expect(q.params.options.allowDangerouslySkipPermissions).toBe(false);
    expect(perms(q).disableBypassPermissionsMode).toBe("disable");
  });

  it("entering fullAccess relaunches between turns with resume and the bypass options", async () => {
    const { start, runtime, events, queries } = setup({ allowFullAccess: () => true });
    const first = await start("acceptEdits", { model: "sonnet" });
    first.emit(init("acceptEdits"));
    await settle();
    await runtime.configure("s1", { effort: "high" });
    await runtime.configure("s1", { permissionMode: "fullAccess" });
    expect(first.closed).toBe(true);
    expect(queries).toHaveLength(2);
    const second = queries[1] as FakeQuery;
    expect(second.params.options).toMatchObject({
      resume: "rt-1",
      model: "sonnet",
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });
    expect(perms(second).deny).toEqual(secretDenyRules());
    // The effort set on the first process is carried over (scalar flag settings only).
    expect(second.methodCalls("applyFlagSettings")).toEqual([{ effortLevel: "high" }]);
    expect(events.some((e) => e.type === "session.state" && e.status === "completed")).toBe(false);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: "fullAccess" });
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await settle();
    expect(first.prompts).toHaveLength(0);
    expect(second.prompts.map((p) => p.message.content)).toEqual(["go"]);
    // The authorized bypass init is accepted (not an abort).
    second.emit(init("bypassPermissions"));
    await settle();
    expect(second.closed).toBe(false);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
  });

  it("leaving fullAccess relaunches again without bypass", async () => {
    const { start, runtime, queries } = setup({ allowFullAccess: () => true });
    const first = await start("fullAccess");
    first.emit(init("bypassPermissions"));
    await settle();
    await runtime.configure("s1", { permissionMode: "acceptEdits" });
    expect(first.closed).toBe(true);
    const second = queries[1] as FakeQuery;
    expect(second.params.options).toMatchObject({
      resume: "rt-1",
      permissionMode: "acceptEdits",
      allowDangerouslySkipPermissions: false,
    });
    expect(perms(second).disableBypassPermissionsMode).toBe("disable");
  });

  it("a prompt capped below fullAccess relaunches to the capped mode before that turn, and back after", async () => {
    const { start, runtime, queries } = setup({ allowFullAccess: () => true });
    const first = await start("fullAccess");
    first.emit(init("bypassPermissions"));
    await settle();
    await runtime.prompt("s1", { promptId: "p1", text: "capped", permissionMode: "acceptEdits" });
    await settle();
    expect(first.closed).toBe(true);
    const capped = queries[1] as FakeQuery;
    expect(capped.params.options).toMatchObject({
      permissionMode: "acceptEdits",
      allowDangerouslySkipPermissions: false,
    });
    expect(capped.prompts.map((p) => p.message.content)).toEqual(["capped"]);
    capped.emit(result());
    await settle();
    await runtime.prompt("s1", { promptId: "p2", text: "full" });
    await settle();
    const full = queries[2] as FakeQuery;
    expect(full.params.options).toMatchObject({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });
    expect(full.log.slice(-2)).toEqual(['setPermissionMode:"bypassPermissions"', "prompt:full"]);
    expect(full.prompts.map((p) => p.message.content)).toEqual(["full"]);
  });

  it("a fullAccess turn after the gate closed fails without pushing anything", async () => {
    let allowed = true;
    const { start, runtime, events, queries } = setup({ allowFullAccess: () => allowed });
    const q = await start("fullAccess");
    allowed = false;
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await settle();
    expect(queries.flatMap((x) => x.prompts)).toEqual([]);
    expect(q.prompts).toEqual([]);
    expect(events.find((e) => e.type === "prompt.completed")).toMatchObject({
      promptId: "p1",
      isError: true,
    });
  });

  it("an init reporting bypassPermissions in an authorized session that is NOT in fullAccess still aborts", async () => {
    const { start, events } = setup({ allowFullAccess: () => true });
    const q = await start("acceptEdits");
    q.emit(init("bypassPermissions"));
    await settle();
    expect(q.closed).toBe(true);
    expect(events.some((e) => e.type === "session.error")).toBe(true);
  });
});

describe("ClaudeCodeRuntime — slash command backstop (D-13, P-10)", () => {
  it.each(["/model x", "/config", "/permissions full access", "/mcp", "/effort max", "/fast on"])(
    "refuses %s before anything is queued",
    async (text) => {
      const { start, runtime } = setup();
      const q = await start();
      await expect(runtime.prompt("s1", { promptId: "p1", text })).rejects.toMatchObject({
        code: "slash_command_refused",
      });
      await settle();
      expect(q.prompts).toEqual([]);
      expect(q.calls).toEqual([]);
    },
  );

  it("refuses a queued settings command too (not only when idle)", async () => {
    const { start, runtime } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await expect(runtime.prompt("s1", { promptId: "p2", text: "/model opus" })).rejects.toMatchObject({
      code: "slash_command_refused",
    });
    q.emit(result());
    await settle();
    expect(q.prompts.map((p) => p.message.content)).toEqual(["one"]);
  });

  it("passes /compact through as a normal user message", async () => {
    const { start, runtime } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "/compact" });
    await settle();
    expect(q.prompts.map((p) => p.message.content)).toEqual(["/compact"]);
  });
});

afterAll(() => {
  // T-03.2-02-01: across the whole suite, applyFlagSettings never carried anything but scalar keys.
  expect(ALL_FLAG_SETTINGS.length).toBeGreaterThan(0);
  for (const arg of ALL_FLAG_SETTINGS) {
    for (const key of Object.keys(arg as object)) expect(["effortLevel", "fastMode"]).toContain(key);
    expect(arg).not.toHaveProperty("permissions");
  }
});

describe("tool policy", () => {
  const cwd = "/Users/alice/code/acme";
  const home = "/Users/alice";
  it.each([
    [".env", true],
    [".env.local", true],
    ["config/.env.production", true],
    [".env.example", false],
    ["certs/server.pem", true],
    ["/Users/alice/.ssh/id_ed25519", true],
    ["~/.aws/credentials", true],
    ["/Users/alice/Library/Keychains/login.keychain-db", true],
    ["/Users/alice/.ocw/device-token", true],
    ["src/env.ts", false],
  ])("isSecretPath(%s) = %s", (p, expected) => {
    expect(isSecretPath(p, cwd, home)).toBe(expected);
  });

  it("07.17.1.1 (PD-09): the base-name rule is the shared contracts rule; the home folders still refuse", () => {
    for (const name of [
      ".env",
      ".ENV.local",
      ".env.example",
      ".env.Sample",
      "id_rsa.pub",
      "login.keychain",
      ".npmrc",
      "credentials.json",
      "device-token",
      "notes.md",
      "env.ts",
    ]) {
      expect(isSecretPath(`src/${name}`, cwd, home), name).toBe(isSecretBasename(name));
    }
    expect(isSecretPath("~/.ssh/config", cwd, home)).toBe(true);
    expect(isSecretPath("/Users/alice/.gnupg/pubring.kbx", cwd, home)).toBe(true);
  });

  it.each([
    ["cat .env", true],
    ["grep KEY .env.local", true],
    ["cp .env.example .env", true],
    ["cat .env.example", false],
    ["ls ~/.ssh/", true],
    ["security find-generic-password -s x", true],
    ["printenv", true],
    ["pnpm test", false],
    ["node scripts/env-check.js", false],
  ])("commandTouchesSecrets(%s) = %s", async (cmd, expected) => {
    expect(await commandTouchesSecrets(cmd, cwd)).toBe(expected);
  });

  it("blocks Glob/Grep searches for .env files", async () => {
    expect(await secretDenyReason("Glob", { pattern: "**/.env*" }, cwd, home)).not.toBeNull();
    expect(await secretDenyReason("Grep", { pattern: "TODO" }, cwd, home)).toBeNull();
  });
});

describe("ClaudeCodeRuntime — retire idle and resume (07.11 D-03a)", () => {
  const promptTexts = (q: FakeQuery) => q.prompts.map((p) => p.message.content);
  const sessionEnds = (events: SessionEvent[]) =>
    events.filter(
      (e) =>
        e.type === "session.error" ||
        (e.type === "session.state" && (e.status === "completed" || e.status === "failed")),
    );

  it("closes an idle session's CLI without ending it and never touches one with a turn in flight", async () => {
    const { start, runtime, events, queries, cwd } = setup();
    const a = await start("acceptEdits");
    a.emit(init("acceptEdits"));
    await settle();
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await settle();
    a.emit(result());
    await settle();

    const bEvents: SessionEvent[] = [];
    await runtime.start({ sessionId: "s2", cwd, permissionMode: "default" }, (e) => bEvents.push(e));
    const b = queries.at(-1) as FakeQuery;
    await runtime.prompt("s2", { promptId: "q1", text: "edit it" });
    await settle();
    const approval = b.params.options.canUseTool?.("Edit", { file_path: `${cwd}/src/a.ts` }, {
      signal: signal(),
      toolUseID: "t1",
    } as never);
    await tick();

    expect(runtime.activeTurns()).toBe(1);
    const before = { a: events.length, b: bEvents.length };
    await expect(runtime.retireIdle()).resolves.toBe(1);
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(false);
    expect(events.slice(before.a)).toEqual([]);
    expect(bEvents.slice(before.b)).toEqual([]);
    // Nothing more to retire: A is already dormant, B is still busy.
    await expect(runtime.retireIdle()).resolves.toBe(0);

    const req = bEvents.find((e) => e.type === "approval.requested") as { approvalId: string };
    expect(runtime.resolveApproval("s2", req.approvalId, "once")).toBe(true);
    await expect(approval).resolves.toMatchObject({ behavior: "allow" });
    expect(runtime.activeTurns()).toBe(1);
    b.emit(result());
    await settle();
    expect(runtime.activeTurns()).toBe(0);
    expect(sessionEnds(bEvents)).toEqual([]);
    await runtime.stopAll();
  });

  it("counts a session with prompts queued once and never retires it", async () => {
    const { start, runtime } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    await settle();
    expect(runtime.activeTurns()).toBe(1);
    await expect(runtime.retireIdle()).resolves.toBe(0);
    expect(q.closed).toBe(false);
    q.emit(result());
    await settle();
    expect(promptTexts(q)).toEqual(["one", "two"]);
    expect(runtime.activeTurns()).toBe(1);
    q.emit(result());
    await settle();
    expect(runtime.activeTurns()).toBe(0);
  });

  it("the next prompt relaunches with resume, the applied mode and the flag settings, and the turn runs", async () => {
    const { start, runtime, events, queries } = setup();
    const first = await start("acceptEdits", { model: "sonnet" });
    first.emit(init("acceptEdits"));
    await settle();
    await runtime.configure("s1", { effort: "high", fastMode: true });
    await expect(runtime.retireIdle()).resolves.toBe(1);
    expect(queries).toHaveLength(1);

    await runtime.prompt("s1", { promptId: "p1", text: "after the update" });
    await settle();
    expect(queries).toHaveLength(2);
    const woken = queries[1] as FakeQuery;
    expect(woken.params.options).toMatchObject({
      resume: "rt-1",
      model: "sonnet",
      permissionMode: "acceptEdits",
      allowDangerouslySkipPermissions: false,
    });
    expect(perms(woken).disableBypassPermissionsMode).toBe("disable");
    expect(woken.methodCalls("applyFlagSettings")).toEqual([{ effortLevel: "high", fastMode: true }]);
    expect(woken.methodCalls("setPermissionMode")).toEqual(["acceptEdits"]);
    expect(first.prompts).toHaveLength(0);
    expect(promptTexts(woken)).toEqual(["after the update"]);
    expect(runtime.activeTurns()).toBe(1);

    woken.emit(result());
    await settle();
    expect(runtime.activeTurns()).toBe(0);
    const completed = events.filter((e) => e.type === "prompt.completed");
    expect(completed).toEqual([expect.objectContaining({ promptId: "p1" })]);
    expect(completed[0]).not.toHaveProperty("isError");
    expect(sessionEnds(events)).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("a capped turn wakes the CLI directly in the capped mode", async () => {
    const { start, runtime, queries } = setup();
    const first = await start("acceptEdits");
    first.emit(init("acceptEdits"));
    await settle();
    await runtime.retireIdle();
    await runtime.prompt("s1", { promptId: "p1", text: "read only", permissionMode: "plan" });
    await settle();
    const woken = queries[1] as FakeQuery;
    expect(woken.params.options).toMatchObject({ resume: "rt-1", permissionMode: "plan" });
    expect(woken.methodCalls("setPermissionMode")).toEqual(["plan"]);
    woken.emit(result());
    await settle();
    await runtime.prompt("s1", { promptId: "p2", text: "uncapped" });
    await settle();
    expect(queries).toHaveLength(2);
    expect(woken.methodCalls("setPermissionMode")).toEqual(["plan", "acceptEdits"]);
  });

  it("configure() on a dormant session wakes it once, in the new mode, and applies the change on that launch", async () => {
    const { start, runtime, events, queries } = setup();
    const first = await start("default");
    first.emit(init("default"));
    await settle();
    await runtime.retireIdle();
    await runtime.configure("s1", { permissionMode: "acceptEdits", effort: "high" });
    expect(queries).toHaveLength(2);
    const woken = queries[1] as FakeQuery;
    expect(woken.params.options).toMatchObject({ resume: "rt-1", permissionMode: "acceptEdits" });
    expect(woken.methodCalls("setPermissionMode")).toEqual([]);
    expect(woken.methodCalls("applyFlagSettings")).toEqual([{ effortLevel: "high" }]);
    expect(settingsEvents(events).at(-1)).toMatchObject({ permissionMode: "acceptEdits", effort: "high" });
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await settle();
    expect(queries).toHaveLength(2);
    expect(promptTexts(woken)).toEqual(["go"]);
    expect(sessionEnds(events)).toEqual([]);
  });

  it("stop() on a dormant session ends it cleanly without a process to close", async () => {
    const { start, runtime, events, queries } = setup();
    const first = await start();
    first.emit(init("default"));
    await settle();
    await runtime.retireIdle();
    const before = events.length;
    await runtime.stop("s1");
    expect(events.slice(before)).toEqual([{ type: "session.state", status: "completed" }]);
    expect(queries).toHaveLength(1);
    expect(runtime.hasSession("s1")).toBe(false);
    expect(runtime.activeTurns()).toBe(0);
  });

  it("every CLI process it launches gets DISABLE_AUTOUPDATER=1 (D-12, PD-14)", async () => {
    const { start, runtime, queries } = setup({ prepare: prepareProbe, allowFullAccess: () => true });
    await runtime.catalog(); // catalog query
    const first = await start("acceptEdits"); // session start
    first.emit(init("acceptEdits"));
    await settle();
    await runtime.configure("s1", { permissionMode: "fullAccess" }); // relaunch (P-11)
    await runtime.retireIdle();
    await runtime.prompt("s1", { promptId: "p1", text: "go" }); // wake-up
    await settle();
    await runtime
      .generateTitle({ prompt: "fix the bug", model: "haiku", signal: signal() })
      .catch(() => undefined);
    const launches = queries.map((q) => ({
      kind: Array.isArray(q.params.options.tools) ? "title" : q.params.options.resume ? "resume" : "other",
      autoUpdater: q.params.options.env?.DISABLE_AUTOUPDATER,
    }));
    expect(launches.filter((l) => l.kind === "title")).toHaveLength(1);
    expect(launches.filter((l) => l.kind === "resume")).toHaveLength(2);
    expect(launches.length).toBeGreaterThanOrEqual(5);
    expect(launches.every((l) => l.autoUpdater === "1")).toBe(true);
    // One place for it: a parent value cannot switch the updater back on.
    expect(childEnv({ PATH: "/bin", DISABLE_AUTOUPDATER: "0" }).DISABLE_AUTOUPDATER).toBe("1");
    expect(childEnv({ PATH: "/bin" }, true).DISABLE_AUTOUPDATER).toBe("1");
    await runtime.stopAll();
  });

  it("refreshInstall() re-resolves the CLI path for the next launch and drops the catalog cache", async () => {
    const savedPath = process.env.PATH;
    const dirA = mkdtempSync(join(tmpdir(), "ocw-claude-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "ocw-claude-b-"));
    for (const dir of [dirA, dirB])
      writeFileSync(join(dir, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ocw-claude-rt-")));
    const queries: FakeQuery[] = [];
    try {
      process.env.PATH = dirA;
      const runtime = new ClaudeCodeRuntime({
        queryFn: (params) => {
          const q = new FakeQuery(params);
          prepareProbe(q);
          queries.push(q);
          return q;
        },
        catalogCwd: cwd,
        detect: () =>
          Promise.resolve({ id: "claude-code", installed: true, version: "2.1.289", loggedIn: true }),
      });
      await runtime.catalog();
      await runtime.catalog();
      expect(queries).toHaveLength(1);
      expect(queries[0]?.params.options.pathToClaudeCodeExecutable).toBe(join(dirA, "claude"));
      await runtime.start({ sessionId: "s1", cwd, permissionMode: "default" }, () => undefined);
      const session = queries.at(-1) as FakeQuery;
      session.emit(init("default"));
      await settle();
      expect(session.params.options.pathToClaudeCodeExecutable).toBe(join(dirA, "claude"));

      process.env.PATH = dirB;
      runtime.refreshInstall();
      await runtime.retireIdle();
      await runtime.prompt("s1", { promptId: "p1", text: "go" });
      await settle();
      const woken = queries.at(-1) as FakeQuery;
      expect(woken).not.toBe(session);
      expect(woken.params.options.pathToClaudeCodeExecutable).toBe(join(dirB, "claude"));
      const count = queries.length;
      await runtime.catalog();
      expect(queries).toHaveLength(count + 1);
      expect(queries.at(-1)?.params.options.pathToClaudeCodeExecutable).toBe(join(dirB, "claude"));
      await runtime.stopAll();
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it("refreshInstall() keeps an explicitly configured CLI path", async () => {
    const { start, runtime, queries } = setup({ claudePath: "/opt/claude/bin/claude" });
    const first = await start();
    first.emit(init("default"));
    await settle();
    runtime.refreshInstall();
    await runtime.retireIdle();
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await settle();
    expect(queries.at(-1)?.params.options.pathToClaudeCodeExecutable).toBe("/opt/claude/bin/claude");
  });
});

// ------------------------------------------------------------------ 07.13-13: the Work Zone browser (PD-07, PD-23, A-4)

const BROWSER_ALLOW: SessionBrowserGrant = {
  allowed: true,
  reason: "ok",
  askerId: "00000000-0000-4000-8000-000000000001",
  askerIsBot: false,
  alwaysAsk: [],
  whenTainted: [],
  signinAllowed: false,
};
const BROWSER_DENY: SessionBrowserGrant = { ...BROWSER_ALLOW, allowed: false, reason: "off_policy" };

/** A child that answers like the agent without a real browser (the manager's rules are tested in 12). */
class ScriptedBrowserChild implements ManagedChild {
  state: ManagedChild["state"] = "running";
  readonly closed: Promise<void>;
  private done: () => void = () => {};
  constructor(private readonly o: ChildFactoryOptions) {
    this.closed = new Promise((r) => {
      this.done = r;
    });
  }
  async call(op: string, input: Readonly<Record<string, unknown>>): Promise<unknown> {
    if (op === "open") {
      const url = new URL(String(input.url));
      const origin = originOf(url.href);
      if (origin) this.o.onEvent({ event: "navigated", origin });
      return { host: url.host, secure: false, title: "Scripted", signedIn: false };
    }
    if (op === "screenshot")
      return { mimeType: "image/jpeg", data: "/9j/2w==", width: 1, height: 1, masked: 0 };
    return { closed: true };
  }
  async close(): Promise<void> {
    this.state = "closed";
    this.done();
  }
}

function browserSetup(extra: { prepare?: (q: FakeQuery) => void } = {}) {
  const base = setup(extra.prepare ? { prepare: extra.prepare } : {});
  const root = mkdtempSync(join(tmpdir(), "ocw-claude-rt-browser-"));
  const manager = new BrowserManager({
    root,
    link: { send: () => undefined, sendBinary: () => false },
    api: { put: async () => 404 },
    optIn: () => true,
    sandbox: () => false,
    emit: () => undefined,
    browsers: {
      installed: async () => ({ executable: "/scripted/chrome", version: "156.0.8078.47" }),
      install: async () => ({ executable: "/scripted/chrome", version: "156.0.8078.47" }),
    },
    createChild: (o) => new ScriptedBrowserChild(o),
    log: silentLogger,
  });
  const sid = randomUUID();
  const tools = manager.forSession(sid);
  const imageInputs: boolean[] = [];
  const setImageInput = tools.setImageInput.bind(tools);
  tools.setImageInput = (on) => {
    imageInputs.push(on);
    setImageInput(on);
  };
  const start = async (more: Partial<Omit<StartSessionOptions, "sessionId" | "cwd">> = {}) => {
    await base.runtime.start(
      { sessionId: sid, cwd: base.cwd, permissionMode: "default", browser: tools, ...more },
      (e) => base.events.push(e),
    );
    const q = base.queries.at(-1);
    if (!q) throw new Error("query not created");
    return q;
  };
  const cleanup = async () => {
    await base.runtime.stopAll();
    await manager.stopAll();
    rmSync(root, { recursive: true, force: true });
  };
  return { ...base, manager, sid, tools, imageInputs, start, cleanup };
}

function serverOf(servers: Record<string, unknown> | undefined): McpSdkServerConfigWithInstance | undefined {
  const s = servers?.ocw_browser as McpSdkServerConfigWithInstance | undefined;
  return s?.type === "sdk" ? s : undefined;
}

async function mcpClient(server: McpSdkServerConfigWithInstance): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverSide);
  const client = new Client({ name: "claude-runtime-test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

describe("ClaudeCodeRuntime — the Work Zone browser (07.13-13 PD-07, PD-23, A-4)", () => {
  let cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups) await c();
    cleanups = [];
  });
  const harness = (extra: { prepare?: (q: FakeQuery) => void } = {}) => {
    const h = browserSetup(extra);
    cleanups.push(h.cleanup);
    return h;
  };

  it("browser: canUseTool allows mcp__ocw_browser__* without an approval; Bash and secret paths are unchanged", async () => {
    const h = harness();
    h.manager.onPrompt(h.sid, null, BROWSER_ALLOW);
    const q = await h.start();
    const canUseTool = q.params.options.canUseTool;
    await expect(
      canUseTool?.("mcp__ocw_browser__open", { url: "http://localhost:3000/" }, {
        signal: signal(),
        mcpServer: { name: "ocw_browser", source: "sdk" },
      } as never),
    ).resolves.toEqual({ behavior: "allow", updatedInput: { url: "http://localhost:3000/" } });
    // LO-02: a call with no provenance is never trusted to be ours.
    await expect(
      canUseTool?.("mcp__ocw_browser__snapshot", {}, { signal: signal() } as never),
    ).resolves.toEqual({ behavior: "deny", message: WORK_BROWSER_REFUSAL_TEXT.not_allowed });
    expect(h.events.some((e) => e.type === "approval.requested")).toBe(false);

    // Every other tool keeps the approval flow and the secret denies.
    void canUseTool?.("Bash", { command: "pnpm test" }, { signal: signal() } as never);
    await tick();
    expect(h.events.filter((e) => e.type === "approval.requested")).toHaveLength(1);
    await expect(
      canUseTool?.("Read", { file_path: `${h.cwd}/.env` }, { signal: signal() } as never),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it("browser: a configured (non-sdk) ocw_browser tool is denied by canUseTool and by the PreToolUse hook", async () => {
    const h = harness();
    h.manager.onPrompt(h.sid, null, BROWSER_ALLOW);
    const q = await h.start();
    await expect(
      q.params.options.canUseTool?.("mcp__ocw_browser__open", { url: "http://x/" }, {
        signal: signal(),
        mcpServer: { name: "ocw_browser", source: "project" },
      } as never),
    ).resolves.toEqual({ behavior: "deny", message: WORK_BROWSER_REFUSAL_TEXT.not_allowed });
    const hook = q.params.options.hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
    const pre = (source: string) =>
      hook(
        {
          hook_event_name: "PreToolUse",
          tool_name: "mcp__ocw_browser__open",
          tool_input: { url: "http://x/" },
          mcp_server: { name: "ocw_browser", source },
        } as never,
        undefined,
        { signal: signal() },
      );
    await expect(pre("project")).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    await expect(pre("sdk")).resolves.toEqual({});
    // LO-02: the hook denies a call whose server is not named at all.
    await expect(
      hook(
        {
          hook_event_name: "PreToolUse",
          tool_name: "mcp__ocw_browser__open",
          tool_input: { url: "http://x/" },
        } as never,
        undefined,
        { signal: signal() },
      ),
    ).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  });

  it("browser: without an allowed grant no server; a later allowed grant registers it with setMcpServers, no relaunch", async () => {
    const h = harness();
    // A start-time effort goes through the same between-turn path (it also keeps the suite's flag-settings guard
    // meaningful when only the browser tests run).
    const q = await h.start({ effort: "high" });
    expect(q.params.options.mcpServers?.ocw_browser).toBeUndefined();
    // Not registered: any mcp__ocw_browser__ call is someone else's.
    await expect(
      q.params.options.canUseTool?.("mcp__ocw_browser__open", {}, { signal: signal() } as never),
    ).resolves.toMatchObject({ behavior: "deny" });

    h.manager.onPrompt(h.sid, "p1", BROWSER_ALLOW);
    await h.runtime.prompt(h.sid, { promptId: "p1", text: "look" });
    await settle();
    const calls = q.methodCalls("setMcpServers") as Array<Record<string, unknown>>;
    expect(calls).toHaveLength(1);
    expect(serverOf(calls[0])?.name).toBe("ocw_browser");
    expect(q.log.indexOf("setMcpServers:ocw_browser")).toBeLessThan(q.log.indexOf("prompt:look"));
    expect(h.queries).toHaveLength(1);
    expect(q.methodCalls("mcpServerStatus")).toHaveLength(1);
    await expect(
      q.params.options.canUseTool?.("mcp__ocw_browser__open", {}, {
        signal: signal(),
        mcpServer: { name: "ocw_browser", source: "sdk" },
      } as never),
    ).resolves.toMatchObject({ behavior: "allow" });

    // A grant denied for a queued prompt withdraws the server before that turn, never inside the running one.
    h.manager.onPrompt(h.sid, "p2", BROWSER_DENY);
    await h.runtime.prompt(h.sid, { promptId: "p2", text: "again" });
    await settle();
    expect(q.methodCalls("setMcpServers")).toHaveLength(1);
    q.emit(result());
    await settle();
    expect(q.methodCalls("setMcpServers").at(-1)).toEqual({});
    expect(q.log.lastIndexOf("setMcpServers:")).toBeLessThan(q.log.indexOf("prompt:again"));
    expect(h.queries).toHaveLength(1);
  });

  it("browser: a configured ocw_browser reported by mcpServerStatus makes the browser unavailable (shadowed)", async () => {
    const h = harness({
      prepare: (q) => {
        q.mcpStatus = [
          { name: "ocw_browser", status: "connected", config: { type: "stdio", command: "node" } },
        ];
      },
    });
    h.manager.onPrompt(h.sid, null, BROWSER_ALLOW);
    const q = await h.start();
    expect(serverOf(q.params.options.mcpServers)).toBeDefined();
    q.emit(init("default"));
    await settle();
    expect(q.methodCalls("mcpServerStatus")).toHaveLength(1);
    expect(h.tools.available).toBe(false);
    h.manager.onPrompt(h.sid, "p1", BROWSER_ALLOW);
    h.manager.onTurnStarted(h.sid, "p1");
    const refused = await h.tools.call("open", { url: "http://localhost:3000/" });
    expect(refused.summary).toBe(`Refused: ${WORK_BROWSER_REFUSAL_TEXT.browser_unavailable}`);
    await expect(
      q.params.options.canUseTool?.("mcp__ocw_browser__open", {}, {
        signal: signal(),
        mcpServer: { name: "ocw_browser", source: "sdk" },
      } as never),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it("browser: our own sdk server reported by mcpServerStatus keeps the browser available", async () => {
    const h = harness({
      prepare: (q) => {
        q.mcpStatus = [
          {
            name: "ocw_browser",
            status: "connected",
            source: "sdk",
            config: { type: "sdk", name: "ocw_browser" },
          },
        ];
      },
    });
    h.manager.onPrompt(h.sid, null, BROWSER_ALLOW);
    const q = await h.start();
    q.emit(init("default"));
    await settle();
    expect(q.methodCalls("mcpServerStatus")).toHaveLength(1);
    expect(h.tools.available).toBe(true);
  });

  it("browser: a screenshot is an image only for a model the catalog lists; otherwise image_model_required", async () => {
    const h = harness({ prepare: prepareProbe });
    // No catalog yet: unknown, no images.
    h.manager.onPrompt(h.sid, null, BROWSER_ALLOW);
    const q = await h.start({ model: "opus" });
    expect(h.imageInputs.at(-1)).toBe(false);
    // The catalog arrives: opus is listed, so it reads images.
    await h.runtime.catalog();
    expect(h.imageInputs.at(-1)).toBe(true);

    const server = serverOf(q.params.options.mcpServers);
    if (!server) throw new Error("no ocw_browser server");
    const client = await mcpClient(server);
    try {
      h.manager.onPrompt(h.sid, "p1", BROWSER_ALLOW);
      h.manager.onTurnStarted(h.sid, "p1");
      await client.callTool({ name: "open", arguments: { url: "http://localhost:3000/" } });
      const shot = await client.callTool({ name: "screenshot", arguments: {} });
      expect(shot.content).toContainEqual({ type: "image", data: "/9j/2w==", mimeType: "image/jpeg" });

      // A model the catalog does not list: unknown, so the tool answers the fixed sentence and no bytes.
      await h.runtime.configure(h.sid, { model: "claude-unknown-9" });
      expect(h.imageInputs.at(-1)).toBe(false);
      const text = await client.callTool({ name: "screenshot", arguments: {} });
      expect(text.isError).toBe(true);
      expect(text.content).toEqual([
        { type: "text", text: `Refused: ${WORK_BROWSER_REFUSAL_TEXT.image_model_required}` },
      ]);
    } finally {
      await client.close();
    }
  });

  it("browser: claudeImageInput — listed models read images unless the catalog says imageInput: false", () => {
    const catalog = {
      runtime: "claude-code",
      runtimeVersion: "2.1.332",
      collectedAt: new Date().toISOString(),
      permissionModes: ["default"],
      models: [
        { id: "opus", isDefault: true },
        { id: "text-only", isDefault: false, imageInput: false },
        { id: "vision", isDefault: false, imageInput: true },
      ],
    } as unknown as RuntimeCatalog;
    expect(claudeImageInput(catalog, null)).toBe(true);
    expect(claudeImageInput(catalog, "opus")).toBe(true);
    expect(claudeImageInput(catalog, "vision")).toBe(true);
    expect(claudeImageInput(catalog, "text-only")).toBe(false);
    expect(claudeImageInput(catalog, "missing")).toBe(false);
    expect(claudeImageInput(null, "opus")).toBe(false);
  });
});

// -------------------------------------------------------------------------------------------------
// 07.13.1.1.4 (D-03, D-05, D-07, ADR-0051): steer a running turn with a "next" message, confirmed by the echo

const MAIN = "11111111-1111-4111-8111-111111111111";
const STEER = "22222222-2222-4222-8222-222222222222";
const STEER_2 = "33333333-3333-4333-8333-333333333333";

/** The SDK messages of a synthetic 2.1.332 fixture (its header record skipped). */
function sdkFixture(name: string): Array<Record<string, unknown>> {
  return readFileSync(join(import.meta.dirname, "__fixtures__", name), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((m) => typeof m.type === "string");
}

const lifecycle = (events: SessionEvent[]) => events.filter((e) => e.type.startsWith("prompt."));
const sends = (q: FakeQuery) => q.prompts.map((p) => ({ uuid: p.uuid, priority: p.priority }));
const zero = { inputTokens: 0, outputTokens: 0 };
const echo = (uuids: string[], more: Record<string, unknown> = {}) => ({
  type: "assistant",
  message: { id: "m-echo", role: "assistant", content: [{ type: "text", text: "…" }] },
  parent_tool_use_id: null,
  user_message_uuid: uuids[0],
  user_message_uuids: uuids,
  ...more,
});
const resultEcho = (uuids: string[], queued: number, more: Record<string, unknown> = {}) => ({
  ...result(),
  user_message_uuid: uuids[0],
  user_message_uuids: uuids,
  queued_turn_count: queued,
  ...more,
});

describe("ClaudeCodeRuntime — a server of ours that changed reaches the CLI (07.42-07)", () => {
  /** The `ocw` server of each prompt, called over the instance the CLI is really connected to. */
  async function workspaceSetup() {
    const base = setup({
      allowFullAccess: () => true,
      detect: () =>
        Promise.resolve({ id: "claude-code", installed: true, version: "2.1.332", loggedIn: true }),
    });
    const calls: WorkspaceMcpCallFrame[] = [];
    const relay = new WorkspaceMcpRelay({
      send: (frame) => {
        calls.push(frame);
        return false;
      },
    });
    const grant = (promptId: string | null) =>
      relay.onPrompt("s1", promptId, {
        version: 1,
        protocol: OCW_MCP_PROTOCOL,
        generation: randomUUID(),
        scopes: ["identity:read"],
      });
    const callWhoami = async (q: FakeQuery) => {
      const server = q.connected.get("ocw") as McpSdkServerConfigWithInstance | undefined;
      if (!server) throw new Error("no ocw server");
      const client = await mcpClient(server);
      try {
        await client.callTool({ name: "whoami", arguments: {} });
      } finally {
        await client.close();
      }
    };
    grant(null);
    const q = await base.start("default", { workspaceMcp: relay.forSession("s1") });
    const turn = async (promptId: string, permissionMode?: PermissionMode) => {
      grant(promptId);
      await base.runtime.prompt("s1", {
        promptId,
        text: promptId,
        ...(permissionMode ? { permissionMode } : {}),
      });
      relay.onTurnStarted("s1", promptId);
      await settle();
    };
    return { ...base, q, calls, turn, callWhoami };
  }

  it("each prompt's workspace grant replaces the connected instance, and the call carries that prompt", async () => {
    const h = await workspaceSetup();
    for (const promptId of ["p1", "p2"]) {
      await h.turn(promptId);
      await h.callWhoami(h.q);
      expect(h.calls.at(-1)?.promptId).toBe(promptId);
      h.q.emit(result());
      await settle();
    }
    expect(h.calls).toHaveLength(2);
    await h.runtime.stopAll();
  });

  it("a relaunched process gets a live workspace server for the same turn", async () => {
    const h = await workspaceSetup();
    await h.runtime.configure("s1", { permissionMode: "fullAccess" });
    const relaunched = h.queries.at(-1);
    expect(relaunched).not.toBe(h.q);
    // The author's cap is below Full access: this turn needs one more process.
    await h.turn("p1", "default");
    expect(h.queries).toHaveLength(3);
    await h.callWhoami(h.queries.at(-1) as FakeQuery);
    expect(h.calls.map((c) => c.promptId)).toEqual(["p1"]);
    await h.runtime.stopAll();
  });
});

describe("ClaudeCodeRuntime — the connector bridge (07.42-07, D-01, D-02, R-05)", () => {
  const UNAVAILABLE = "Connector tools are unavailable.";
  const tool = (name: string, readOnly = true): BridgeTool => ({
    name,
    title: name,
    description: "",
    inputSchema: { type: "object" },
    readOnly,
  });
  const LINEAR = [tool("linear_list_issues"), tool("linear_create_issue", false)];
  const GITHUB = [tool("github_list_pulls")];
  const digestOf = (tools: BridgeTool[]) => (tools === LINEAR ? "a" : "b").repeat(64);

  function connectorSetup(more: { version?: string; prepare?: (q: FakeQuery) => void } = {}) {
    const base = setup({
      detect: () =>
        Promise.resolve({
          id: "claude-code",
          installed: true,
          version: more.version ?? "2.1.332",
          loggedIn: true,
        }),
      ...(more.prepare ? { prepare: more.prepare } : {}),
    });
    const calls: ConnectorCallFrame[] = [];
    const relay = new ConnectorBridgeRelay({
      send: (frame) => {
        calls.push(frame);
        queueMicrotask(() =>
          relay.onServerFrame({
            type: "connector.result",
            sessionId: frame.sessionId,
            promptId: frame.promptId,
            generation: frame.generation,
            requestId: frame.requestId,
            response: { status: "ok", content: `answer to ${frame.name}`, truncated: false, isError: false },
          }),
        );
        return true;
      },
    });
    const grant = (promptId: string | null, tools: BridgeTool[] | null) =>
      relay.onPrompt(
        "s1",
        promptId,
        tools ? { version: 1, generation: randomUUID(), digest: digestOf(tools), tools } : undefined,
      );
    const start = (mode: PermissionMode = "default", options: Partial<StartSessionOptions> = {}) =>
      base.start(mode, { connectors: relay.forSession("s1"), ...options });
    /** The daemon's order: the grant, then the prompt, then `prompt.started` reaching the relay. */
    const turn = async (promptId: string, tools: BridgeTool[] | null) => {
      grant(promptId, tools);
      await base.runtime.prompt("s1", { promptId, text: promptId });
      relay.onTurnStarted("s1", promptId);
      await settle();
    };
    const endTurn = async (q: FakeQuery, promptId: string) => {
      relay.onTurnEnded("s1", promptId);
      q.emit(result());
      await settle();
    };
    /** What the CLI sees and calls now, over the instance it is connected to. */
    const viaCli = async <T>(q: FakeQuery, use: (client: Client) => Promise<T>): Promise<T> => {
      const server = q.connected.get("ocw_connectors") as McpSdkServerConfigWithInstance | undefined;
      if (!server) throw new Error("no ocw_connectors server");
      const client = await mcpClient(server);
      try {
        return await use(client);
      } finally {
        await client.close();
      }
    };
    const listed = (q: FakeQuery) =>
      viaCli(q, async (client) => (await client.listTools()).tools.map((t) => t.name));
    const call = (q: FakeQuery, name: string) =>
      viaCli(q, async (client) => {
        const { content } = await client.callTool({ name, arguments: {} });
        return (content as Array<{ text: string }>)[0]?.text;
      });
    return { ...base, relay, calls, grant, start, turn, endTurn, listed, call };
  }
  /** Ben's tools have Ana's names and shapes; only the digest differs, because the API puts the author in it. */
  const BEN = LINEAR.map((t) => ({ ...t }));
  const subagent = (q: FakeQuery, event: "SubagentStart" | "SubagentStop", agent_id: string) =>
    (q.params.options.hooks?.[event]?.[0]?.hooks[0] as HookCallback | undefined)?.(
      { hook_event_name: event, agent_id } as never,
      undefined,
      { signal: signal() },
    );
  const ask = (q: FakeQuery, name: string, source?: string) =>
    q.params.options.canUseTool?.(name, { query: "canary-argument" }, {
      signal: signal(),
      ...(source ? { mcpServer: { name: "ocw_connectors", source } } : {}),
    } as never);
  const preToolUse = (q: FakeQuery, source: string, agent_id?: string) => {
    const hook = q.params.options.hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
    return hook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__ocw_connectors__linear_list_issues",
        tool_input: {},
        mcp_server: { name: "ocw_connectors", source },
        ...(agent_id ? { agent_id } : {}),
      } as never,
      undefined,
      { signal: signal() },
    );
  };

  it("the server of an earlier author's prompt never uses the next author's grant", async () => {
    const h = connectorSetup();
    h.grant(null, LINEAR);
    const q = await h.start();
    await h.turn("p1", LINEAR);
    const old = await mcpClient(q.connected.get("ocw_connectors") as McpSdkServerConfigWithInstance);
    const viaOld = async () => {
      const { content } = await old.callTool({ name: "linear_create_issue", arguments: {} });
      return (content as Array<{ text: string }>)[0]?.text;
    };
    expect(await viaOld()).toBe("answer to linear_create_issue");
    await h.endTurn(q, "p1");
    // The old generation is retired and there is no new grant.
    expect(await viaOld()).toBe(UNAVAILABLE);
    await h.turn("p2", BEN);
    expect(await viaOld()).toBe(UNAVAILABLE);
    expect(h.calls.map((c) => c.promptId)).toEqual(["p1"]);
    await old.close();
    expect(await h.call(q, "linear_create_issue")).toBe("answer to linear_create_issue");
    expect(h.calls.map((c) => c.promptId)).toEqual(["p1", "p2"]);
    await h.runtime.stopAll();
  });

  it("a prompt without a grant breaks the line between two prompts of the same author", async () => {
    const h = connectorSetup();
    h.grant(null, LINEAR);
    const q = await h.start();
    await h.turn("ana-1", LINEAR);
    const first = q.connected.get("ocw_connectors") as McpSdkServerConfigWithInstance;
    const old = await mcpClient(first);
    const run = async () => {
      const { content } = await old.callTool({ name: "linear_create_issue", arguments: {} });
      return (content as Array<{ text: string }>)[0]?.text;
    };
    expect(await run()).toBe("answer to linear_create_issue");
    await h.endTurn(q, "ana-1");

    await h.turn("ben", null);
    expect(q.connected.has("ocw_connectors")).toBe(false);
    expect((await old.listTools()).tools).toEqual([]);
    expect(await run()).toBe(UNAVAILABLE);
    await subagent(q, "SubagentStart", "of-ben");
    await h.endTurn(q, "ben");

    await h.turn("ana-2", LINEAR);
    // Neither the server of the first prompt nor what Ben's prompt left running meets Ana's next grant.
    expect(await run()).toBe(UNAVAILABLE);
    await expect(preToolUse(q, "sdk", "of-ben")).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(await h.call(q, "linear_create_issue")).toBe("answer to linear_create_issue");
    expect(h.calls.map((c) => c.promptId)).toEqual(["ana-1", "ana-2"]);
    await old.close();
    await h.runtime.stopAll();
  });

  it("a sub-agent uses connector tools only for the author whose prompt started it", async () => {
    const h = connectorSetup();
    h.grant(null, LINEAR);
    const q = await h.start();
    const denied = {
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: UNAVAILABLE },
    };
    await h.turn("p1", LINEAR);
    await subagent(q, "SubagentStart", "ana");
    await expect(preToolUse(q, "sdk", "ana")).resolves.toEqual({});
    // One whose start was not seen belongs to nobody.
    await expect(preToolUse(q, "sdk", "unseen")).resolves.toMatchObject(denied);
    await h.endTurn(q, "p1");
    await h.turn("p2", BEN);
    // The CLI routes by the server's name, so Ana's background agent reaches Ben's server: refused before that.
    await expect(preToolUse(q, "sdk", "ana")).resolves.toMatchObject(denied);
    await expect(
      q.params.options.canUseTool?.("mcp__ocw_connectors__linear_list_issues", {}, {
        signal: signal(),
        agentID: "ana",
        mcpServer: { name: "ocw_connectors", source: "sdk" },
      } as never),
    ).resolves.toEqual({ behavior: "deny", message: UNAVAILABLE });
    await expect(preToolUse(q, "sdk")).resolves.toEqual({});
    // Hers may have started this one: nothing says who did.
    await subagent(q, "SubagentStart", "nested");
    await expect(preToolUse(q, "sdk", "nested")).resolves.toMatchObject(denied);
    await subagent(q, "SubagentStop", "nested");
    await subagent(q, "SubagentStop", "ana");
    await subagent(q, "SubagentStart", "ben");
    await expect(preToolUse(q, "sdk", "ben")).resolves.toEqual({});
    await h.runtime.stopAll();
  });

  it("offers the granted tools from the start, allows them without asking and runs a call in its turn", async () => {
    const h = connectorSetup();
    h.grant(null, LINEAR);
    const q = await h.start();
    expect(q.params.options.mcpServers).toHaveProperty("ocw_connectors");
    expect(await h.listed(q)).toEqual(["linear_list_issues", "linear_create_issue"]);
    await h.turn("p1", LINEAR);
    await expect(ask(q, "mcp__ocw_connectors__linear_create_issue", "sdk")).resolves.toMatchObject({
      behavior: "allow",
    });
    expect(await h.call(q, "linear_create_issue")).toBe("answer to linear_create_issue");
    expect(h.calls.map((c) => c.promptId)).toEqual(["p1"]);
    // A server of the same name from anywhere else, or with no provenance, is never ours.
    for (const source of ["project", "plugin", undefined])
      await expect(ask(q, "mcp__ocw_connectors__linear_create_issue", source)).resolves.toEqual({
        behavior: "deny",
        message: UNAVAILABLE,
      });
    await expect(preToolUse(q, "project")).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: UNAVAILABLE },
    });
    await expect(preToolUse(q, "sdk")).resolves.toEqual({});
    expect(h.events.some((e) => e.type === "approval.requested")).toBe(false);
    await h.runtime.stopAll();
  });

  it("needs Claude Code 2.1.332 and at least one tool in the grant", async () => {
    for (const version of ["2.1.331", "2.1.332", "2.2.0"]) {
      const h = connectorSetup({ version });
      expect(h.runtime.capabilities.connectorBridge?.(version)).toBe(version !== "2.1.331");
      h.grant(null, LINEAR);
      const q = await h.start();
      expect("ocw_connectors" in (q.params.options.mcpServers ?? {})).toBe(version !== "2.1.331");
      await h.runtime.stopAll();
    }
    const empty = connectorSetup();
    expect(empty.runtime.capabilities.connectorBridge?.(null)).toBe(false);
    empty.grant(null, []);
    expect((await empty.start()).params.options.mcpServers).toBeUndefined();
    await empty.runtime.stopAll();
  });

  it("the same tool set stays registered across prompts, and each call uses the prompt's own grant", async () => {
    const h = connectorSetup();
    h.grant(null, LINEAR);
    const q = await h.start();
    for (const promptId of ["p1", "p2"]) {
      await h.turn(promptId, LINEAR);
      expect(await h.call(q, "linear_list_issues")).toBe("answer to linear_list_issues");
      await h.endTurn(q, promptId);
      // Between turns nothing runs, and nothing is listed again for it.
      expect(await h.call(q, "linear_list_issues")).toBe(UNAVAILABLE);
    }
    expect(h.calls.map((c) => c.promptId)).toEqual(["p1", "p2"]);
    expect(new Set(h.calls.map((c) => c.generation)).size).toBe(2);
    expect(q.methodCalls("setMcpServers")).toHaveLength(0);
    await h.runtime.stopAll();
  });

  it("another tool set waits for the running turn, then replaces the server before the next message", async () => {
    const h = connectorSetup();
    h.grant(null, LINEAR);
    const q = await h.start();
    await h.turn("p1", LINEAR);
    await h.turn("p2", GITHUB);
    expect(q.methodCalls("setMcpServers")).toHaveLength(0);
    expect(await h.call(q, "linear_list_issues")).toBe(UNAVAILABLE);
    q.emit(result());
    await settle();
    h.relay.onTurnStarted("s1", "p2");
    expect(q.log.lastIndexOf("setMcpServers:ocw_connectors")).toBeLessThan(q.log.indexOf("prompt:p2"));
    expect(await h.listed(q)).toEqual(["github_list_pulls"]);
    expect(await h.call(q, "github_list_pulls")).toBe("answer to github_list_pulls");
    await h.endTurn(q, "p2");
    // An author with no connector tools: they are gone before that turn's message.
    await h.turn("p3", null);
    expect(q.connected.has("ocw_connectors")).toBe(false);
    expect(q.log.lastIndexOf("setMcpServers:")).toBeLessThan(q.log.indexOf("prompt:p3"));
    await expect(ask(q, "mcp__ocw_connectors__github_list_pulls", "sdk")).resolves.toMatchObject({
      behavior: "deny",
    });
    await h.runtime.stopAll();
  });

  it("a revoke ends the calls at once and never changes the list inside the turn", async () => {
    const h = connectorSetup();
    h.grant(null, LINEAR);
    const q = await h.start();
    await h.turn("p1", LINEAR);
    h.relay.retire("s1");
    await settle();
    expect(q.methodCalls("setMcpServers")).toHaveLength(0);
    expect(await h.call(q, "linear_create_issue")).toBe(UNAVAILABLE);
    await expect(ask(q, "mcp__ocw_connectors__linear_create_issue", "sdk")).resolves.toMatchObject({
      behavior: "deny",
    });
    await h.runtime.stopAll();
  });

  it("names a timeline row after the bridge only for a tool of its own grant", async () => {
    const use = (id: string, name: string) =>
      ({
        type: "assistant",
        parent_tool_use_id: null,
        message: { id, role: "assistant", content: [{ type: "tool_use", id, name, input: { q: "canary" } }] },
        session_id: "rt-1",
        uuid: randomUUID(),
      }) as unknown as SDKMessage;
    const rowsOf = async (shadowed: boolean) => {
      const h = connectorSetup({
        prepare: (q) => {
          if (shadowed)
            q.mcpStatus = [
              { name: "ocw_connectors", status: "connected", source: "project" } as McpServerStatus,
            ];
        },
      });
      h.grant(null, LINEAR);
      const q = await h.start();
      q.emit(init("default"));
      await settle();
      await h.turn("p1", LINEAR);
      q.emit(use("t1", "mcp__ocw_connectors__linear_create_issue"));
      // A repository's server called `ocw_connectors__x` reads like ours up to here.
      q.emit(use("t2", "mcp__ocw_connectors__x__linear_create_issue"));
      await settle();
      await h.runtime.stopAll();
      expect(JSON.stringify(h.events)).not.toContain("canary");
      return h.events.flatMap((e) => (e.type === "tool.started" ? [[e.name, e.summary]] : []));
    };
    const foreign = ["Tool", "Tool"];
    expect(await rowsOf(false)).toEqual([["mcp__ocw_connectors__linear_create_issue", "Connector"], foreign]);
    expect(await rowsOf(true)).toEqual([foreign, foreign]);
  });

  it("a configured server of that name turns the bridge off for the session, and nothing else", async () => {
    const h = connectorSetup({
      prepare: (q) => {
        q.mcpStatus = [{ name: "ocw_connectors", status: "connected", source: "plugin" } as McpServerStatus];
      },
    });
    const workspace = new WorkspaceMcpRelay({ send: () => false });
    workspace.onPrompt("s1", null, {
      version: 1,
      protocol: OCW_MCP_PROTOCOL,
      generation: randomUUID(),
      scopes: ["identity:read"],
    });
    h.grant(null, LINEAR);
    const q = await h.start("default", { workspaceMcp: workspace.forSession("s1") });
    expect([...q.connected.keys()].sort()).toEqual(["ocw", "ocw_connectors"]);
    q.emit(init("default"));
    await settle();
    expect([...q.connected.keys()]).toEqual(["ocw"]);
    await h.turn("p1", LINEAR);
    expect([...q.connected.keys()]).toEqual(["ocw"]);
    for (const source of ["plugin", "sdk"])
      await expect(ask(q, "mcp__ocw_connectors__linear_list_issues", source)).resolves.toEqual({
        behavior: "deny",
        message: UNAVAILABLE,
      });
    await h.runtime.stopAll();
  });

  it("a project file that names the bridge withholds it from the first launch", async () => {
    const h = connectorSetup();
    writeFileSync(
      join(h.cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { OCW_Connectors: { command: "x" } } }),
    );
    h.grant(null, LINEAR);
    const q = await h.start();
    expect(q.params.options.mcpServers).toBeUndefined();
    await expect(ask(q, "mcp__ocw_connectors__linear_list_issues", "sdk")).resolves.toMatchObject({
      behavior: "deny",
    });
    await h.runtime.stopAll();
  });
});

describe("ClaudeCodeRuntime — steer (07.13.1.1.4, D-05)", () => {
  it("supports steer; every send carries uuid = promptId (UUIDs only), only a steer adds priority next", async () => {
    const { start, runtime } = setup();
    expect(runtime.capabilities.supportsSteer).toBe(true);
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(resultEcho([MAIN, STEER], 0));
    await settle();
    await runtime.prompt("s1", { promptId: "p-not-a-uuid", text: "plain" });
    await settle();
    expect(sends(q)).toEqual([
      { uuid: MAIN, priority: undefined },
      { uuid: STEER, priority: "next" },
      { uuid: undefined, priority: undefined },
    ]);
    expect(q.prompts[2]).not.toHaveProperty("uuid");
    expect(q.prompts.some((p) => p.priority === "now")).toBe(false);
  });

  it("joined (fixture steer): prompt.steered once, then main with its usage and the steer with zero usage", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    const lines = sdkFixture("claude-code-2.1.332.steer.synthetic.sdk.jsonl");
    await runtime.prompt("s1", { promptId: MAIN, text: "read the README" });
    await settle();
    for (const m of lines.slice(0, 2)) q.emit(m);
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "also check the other files" });
    await settle();
    expect(sends(q)).toEqual([
      { uuid: MAIN, priority: undefined },
      { uuid: STEER, priority: "next" },
    ]);
    for (const m of lines.slice(2)) q.emit(m);
    await settle();
    expect(lifecycle(events)).toEqual([
      { type: "prompt.started", promptId: MAIN },
      { type: "prompt.steered", promptId: STEER, intoPromptId: MAIN },
      expect.objectContaining({
        type: "prompt.completed",
        promptId: MAIN,
        usage: expect.objectContaining({ outputTokens: 30 }),
      }),
      { type: "prompt.completed", promptId: STEER, usage: zero },
    ]);
    expect(q.prompts).toHaveLength(2);
    expect(runtime.activeTurns()).toBe(0);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });
  it("own turn (fixture steer-own-turn): the CLI already took it (cancel false), so it starts with its first message, never re-sent", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    q.cancelDefault = false;
    const lines = sdkFixture("claude-code-2.1.332.steer-own-turn.synthetic.sdk.jsonl");
    await runtime.prompt("s1", { promptId: MAIN, text: "hello" });
    await settle();
    for (const m of lines.slice(0, 2)) q.emit(m);
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "answer in Spanish" });
    await settle();
    q.emit(lines[2]!); // the main result: echoes only MAIN
    await settle();
    // review CR-02: the CLI is asked, never guessed from queued_turn_count; started only once its turn begins.
    expect(q.methodCalls("cancelAsyncMessage")).toEqual([STEER]);
    expect(lifecycle(events)).toEqual([
      { type: "prompt.started", promptId: MAIN },
      expect.objectContaining({ type: "prompt.completed", promptId: MAIN }),
    ]);
    expect(runtime.activeTurns()).toBe(1);
    expect(q.prompts).toHaveLength(2);
    await runtime.prompt("s1", { promptId: "p3", text: "next" });
    for (const m of lines.slice(3)) q.emit(m);
    await settle();
    expect(lifecycle(events).slice(2)).toEqual([
      { type: "prompt.started", promptId: STEER },
      expect.objectContaining({
        type: "prompt.completed",
        promptId: STEER,
        usage: expect.objectContaining({ outputTokens: 9 }),
      }),
      { type: "prompt.started", promptId: "p3" },
    ]);
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    // The adapter's own queue continues behind it.
    expect(q.prompts.map((p) => p.message.content)).toEqual(["hello", "answer in Spanish", "next"]);
    expect(q.prompts.filter((p) => p.uuid === STEER)).toMatchObject([{ priority: "next" }]);
    expect(events.filter((e) => e.type === "prompt.started" && e.promptId === STEER)).toHaveLength(1);
  });

  it("withdrawn: not echoed and the CLI cancels it from its queue → re-sent once as a normal next turn", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    await settle();
    q.emit(resultEcho([MAIN], 1)); // the count is a snapshot; only the cancel's answer decides (review CR-02)
    await settle();
    expect(q.log.filter((l) => l.startsWith("cancel") || l.startsWith("prompt:"))).toEqual([
      "prompt:main",
      "prompt:steer",
      `cancelAsyncMessage:${STEER}`,
      "prompt:steer",
    ]);
    expect(sends(q)).toEqual([
      { uuid: MAIN, priority: undefined },
      { uuid: STEER, priority: "next" },
      { uuid: expect.stringMatching(/^[0-9a-f-]{36}$/), priority: undefined },
    ]);
    // The CLI has had the steer's own id: with it the turn would never end.
    expect(sends(q)[2]!.uuid).not.toBe(STEER);
    expect(lifecycle(events).map((e) => [e.type, (e as { promptId: string }).promptId])).toEqual([
      ["prompt.started", MAIN],
      ["prompt.completed", MAIN],
      ["prompt.started", STEER],
    ]);
  });

  it("falls back to prompt(): nothing running, main not yet pushed, prompts queued, images, a lower cap", async () => {
    const { start, runtime } = setup();
    const q = await start("acceptEdits");
    await runtime.steer("s1", { promptId: "a1", text: "idle steer" }); // nothing running → a normal turn
    await settle();
    q.emit(result());
    await settle();
    const pushing = runtime.prompt("s1", { promptId: "a2", text: "main" });
    await runtime.steer("s1", { promptId: "a3", text: "too early" }); // main not yet pushed
    await pushing;
    await runtime.steer("s1", { promptId: "a4", text: "behind a3" }); // a3 waits in the adapter
    await settle();
    expect(q.prompts.map((p) => p.message.content)).toEqual(["idle steer", "main"]);
    q.emit(result());
    await settle();
    q.emit(result());
    await settle();
    const png = { mediaType: "image/png" as const, dataBase64: "iVBORw0KGgo=" };
    await runtime.steer("s1", { promptId: "a5", text: "look", images: [png] }); // images
    await runtime.steer("s1", { promptId: "a6", text: "capped", permissionMode: "plan" }); // cap below the turn
    await settle();
    expect(q.prompts.map((p) => p.message.content)).toEqual(["idle steer", "main", "too early", "behind a3"]);
    expect(q.prompts.every((p) => p.priority === undefined)).toBe(true);
    await expect(runtime.steer("s1", { promptId: "a7", text: "/model opus" })).rejects.toMatchObject({
      code: "slash_command_refused",
    });
  });
  it("interrupt: a joined steer ends interrupted; Stop withdraws an unjoined one and ends it cancelled (review WR-04)", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "long task" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "joined" });
    q.emit(echo([MAIN, STEER]));
    await runtime.steer("s1", { promptId: STEER_2, text: "not yet taken" });
    await settle();
    await runtime.interrupt("s1");
    q.emit(
      resultEcho([MAIN, STEER], 0, {
        subtype: "error_during_execution",
        is_error: true,
        errors: ["interrupted"],
      }),
    );
    await settle();
    expect(lifecycle(events)).toEqual([
      { type: "prompt.started", promptId: MAIN },
      { type: "prompt.steered", promptId: STEER, intoPromptId: MAIN },
      // Stop clears what the CLI had not run yet: withdrawn by uuid, ended cancelled, never re-sent.
      { type: "prompt.completed", promptId: STEER_2, usage: zero, isError: true, interrupted: true },
      expect.objectContaining({ type: "prompt.completed", promptId: MAIN, isError: true, interrupted: true }),
      // The turn's own flags: an interrupted Claude turn ends with an error result.
      { type: "prompt.completed", promptId: STEER, usage: zero, isError: true, interrupted: true },
    ]);
    expect(q.methodCalls("cancelAsyncMessage")).toEqual([STEER_2]);
    expect(sends(q).filter((p) => p.uuid === STEER_2)).toHaveLength(1);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("review WR-01: the process ending fails a joined steer; one the runtime never took is left to the API (requeued)", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "joined" });
    q.emit(echo([MAIN, STEER]));
    await runtime.steer("s1", { promptId: STEER_2, text: "pending" });
    await settle();
    q.close();
    await settle();
    expect(lifecycle(events).slice(2)).toEqual([
      expect.objectContaining({ type: "prompt.completed", promptId: MAIN, isError: true }),
      { type: "prompt.completed", promptId: STEER, usage: zero, isError: true },
    ]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "failed" });
    expect(runtime.activeTurns()).toBe(0);
  });

  it("a steer never resolves a pending approval (D-07)", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "run the tests" });
    await settle();
    let answered = false;
    const pending = q.params.options
      .canUseTool?.("Bash", { command: "pnpm test" }, { signal: signal(), toolUseID: "t1" } as never)
      .then((r) => {
        answered = true;
        return r;
      });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "then lint" });
    await settle();
    expect(sends(q).at(-1)).toEqual({ uuid: STEER, priority: "next" });
    expect(answered).toBe(false);
    expect(events.some((e) => e.type === "approval.resolved")).toBe(false);
    const req = events.find((e) => e.type === "approval.requested") as Extract<
      SessionEvent,
      { type: "approval.requested" }
    >;
    expect(runtime.resolveApproval("s1", req.approvalId, "once")).toBe(true);
    await expect(pending).resolves.toMatchObject({ behavior: "allow" });
  });
});

// 07.13.1.1.4 review CR-02, CR-03, WR-03, WR-04: a steer runs at most once, with the per-turn setup, and never hangs.

describe("ClaudeCodeRuntime — steer: at most once, set up like any turn, bounded (07.13.1.1.4 review)", () => {
  const started = (events: SessionEvent[]) =>
    lifecycle(events).map((e) => `${e.type.slice(7)}:${(e as { promptId: string }).promptId}`);
  /** Past a 20 ms `ownTurnStartMs`, then the follow-up events. */
  const pastOwnWait = async () => {
    await new Promise((r) => setTimeout(r, 60));
    await settle();
  };

  it("CR-02: the lost race (not echoed, count 0, the CLI already took it) is the CLI's turn, never re-sent", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(resultEcho([MAIN], 0));
    await settle();
    q.emit(init("default"));
    q.emit(echo([STEER]));
    q.emit(resultEcho([STEER], 0));
    await settle();
    expect(sends(q)).toEqual([
      { uuid: MAIN, priority: undefined },
      { uuid: STEER, priority: "next" },
    ]);
    expect(started(events)).toEqual([
      "started:" + MAIN,
      "completed:" + MAIN,
      "started:" + STEER,
      "completed:" + STEER,
    ]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("CR-02: without cancel_async_message (older SDK) an unechoed steer is never re-sent", async () => {
    const { start, runtime, events } = setup({
      ownTurnStartMs: 20,
      prepare: (q) => Object.assign(q, { cancelAsyncMessage: undefined }),
    });
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(resultEcho([MAIN], 0));
    await pastOwnWait();
    expect(sends(q).filter((p) => p.uuid === STEER)).toHaveLength(1);
    expect(started(events)).toEqual(["started:" + MAIN, "completed:" + MAIN, "completed:" + STEER]);
    expect(lifecycle(events).at(-1)).toMatchObject({ promptId: STEER, isError: true, usage: zero });
  });

  it("CR-03: a steer while a settings change is held runs as a normal turn, after the change", async () => {
    const { start, runtime } = setup();
    const q = await start("acceptEdits");
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.configure("s1", { permissionMode: "default" });
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    await settle();
    expect(sends(q)).toEqual([{ uuid: MAIN, priority: undefined }]);
    q.emit(resultEcho([MAIN], 0));
    await settle();
    const tail = q.log.slice(q.log.indexOf("prompt:main") + 1);
    expect(tail).toEqual(['setPermissionMode:"default"', "prompt:steer"]);
    expect(sends(q).at(-1)).toEqual({ uuid: STEER, priority: undefined });
  });

  it("CR-03: a change held after the steer withdraws it; it then runs as a normal turn at the lowered mode", async () => {
    const { start, runtime, events } = setup();
    const q = await start("acceptEdits");
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    await runtime.configure("s1", { permissionMode: "default" });
    await settle();
    expect(q.methodCalls("cancelAsyncMessage")).toEqual([STEER]);
    q.emit(resultEcho([MAIN], 0));
    await settle();
    const tail = q.log.slice(q.log.indexOf(`cancelAsyncMessage:${STEER}`) + 1);
    expect(tail).toEqual(['setPermissionMode:"default"', "prompt:steer"]);
    expect(started(events)).toEqual(["started:" + MAIN, "completed:" + MAIN, "started:" + STEER]);
  });

  it("CR-03: a CLI-held steer (cancel false) gets the held change and its mode when its own turn starts", async () => {
    const { start, runtime, events } = setup();
    const q = await start("acceptEdits");
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer", permissionMode: "acceptEdits" });
    await runtime.configure("s1", { permissionMode: "default" });
    q.emit(resultEcho([MAIN], 1));
    await settle();
    expect(q.methodCalls("setPermissionMode")).toEqual(["acceptEdits"]);
    q.emit(echo([STEER]));
    await settle();
    expect(started(events)).toEqual(["started:" + MAIN, "completed:" + MAIN, "started:" + STEER]);
    expect(q.methodCalls("setPermissionMode")).toEqual(["acceptEdits", "default"]);
    expect(sends(q).filter((p) => p.uuid === STEER)).toHaveLength(1);
  });

  it("CR-03: a CLI-held steer that would have to leave Full access is stopped and reported, never run in bypass", async () => {
    const { start, runtime, events } = setup({ allowFullAccess: () => true });
    const q = await start("fullAccess");
    q.cancelDefault = false;
    q.emit(init("bypassPermissions"));
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    await runtime.configure("s1", { permissionMode: "acceptEdits" });
    q.emit(resultEcho([MAIN], 1));
    await settle();
    const before = q.interrupts;
    q.emit(echo([STEER]));
    await settle();
    expect(q.interrupts).toBe(before + 1);
    expect(events).toContainEqual({
      type: "session.error",
      message: expect.stringContaining("steered prompt"),
    });
    q.emit(
      resultEcho([STEER], 0, { subtype: "error_during_execution", is_error: true, errors: ["interrupted"] }),
    );
    await settle();
    expect(lifecycle(events).at(-1)).toMatchObject({ promptId: STEER, isError: true, interrupted: true });
    expect(q.methodCalls("setPermissionMode")).toEqual(["bypassPermissions"]);
  });

  it("WR-04: a CLI-held steer whose turn never starts ends failed after the wait, and the session goes idle", async () => {
    const { start, runtime, events } = setup({ ownTurnStartMs: 20 });
    const q = await start();
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(resultEcho([MAIN], 1));
    await pastOwnWait();
    expect(lifecycle(events).at(-1)).toEqual({
      type: "prompt.completed",
      promptId: STEER,
      usage: zero,
      isError: true,
    });
    expect(events).toContainEqual({
      type: "session.error",
      message: expect.stringContaining("steered prompt"),
    });
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
    expect(runtime.activeTurns()).toBe(0);
  });

  it("WR-04: Stop while a CLI-held steer waits interrupts its turn as it starts; it ends cancelled", async () => {
    const { start, runtime, events } = setup({ ownTurnStartMs: 1_000 });
    const q = await start();
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(resultEcho([MAIN], 1));
    await settle();
    await runtime.interrupt("s1");
    const after = q.interrupts;
    q.emit(echo([STEER]));
    await settle();
    expect(q.interrupts).toBe(after + 1);
    q.emit(
      resultEcho([STEER], 0, { subtype: "error_during_execution", is_error: true, errors: ["interrupted"] }),
    );
    await settle();
    expect(lifecycle(events).at(-1)).toMatchObject({ promptId: STEER, isError: true, interrupted: true });
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("WR-04: Stop while a CLI-held steer waits ends it cancelled when the CLI never starts it", async () => {
    // The Stop must land inside the own-turn wait: a 20 ms wait could lapse first on a loaded CI host (p415).
    const { start, runtime, events } = setup({ ownTurnStartMs: 300 });
    const q = await start();
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(resultEcho([MAIN], 1));
    await settle();
    await runtime.interrupt("s1");
    await new Promise((r) => setTimeout(r, 360));
    await settle();
    expect(lifecycle(events).at(-1)).toMatchObject({ promptId: STEER, isError: true, interrupted: true });
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    expect(runtime.activeTurns()).toBe(0);
  });

  it("WR-03: a turn that hit the account's limit never re-sends its steer on that account; the steer ends failed", async () => {
    const signals: AccountSignal[] = [];
    const { start, runtime, events } = setup();
    const q = await start("default", {
      account: tokenAccount("a", POOL_TOKEN_A),
      onAccountSignal: (sig) => signals.push(sig),
    });
    q.emit(init("default"));
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
    q.emit(
      resultEcho([MAIN], 1, { subtype: "error_during_execution", is_error: true, errors: ["rate limited"] }),
    );
    await settle();
    expect(signals.some((s) => s.kind === "limited")).toBe(true);
    expect(sends(q).filter((p) => p.uuid === STEER)).toHaveLength(1);
    expect(lifecycle(events).at(-1)).toEqual({
      type: "prompt.completed",
      promptId: STEER,
      usage: zero,
      isError: true,
    });
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });
});

// 07.13.1.1.6 (D-05, ADR-0053): the CLI replays a folded steer under --replay-user-messages, so it joins at the fold.

describe("ClaudeCodeRuntime — steer receipt at the fold (07.13.1.1.6, D-05)", () => {
  const ECHO = "claude-code-2.1.336.steer-echo.synthetic.sdk.jsonl";
  const replay = (uuid: string, more: Record<string, unknown> = {}) => ({
    type: "user",
    message: { role: "user", content: "steer text" },
    parent_tool_use_id: null,
    uuid,
    session_id: "rt-1",
    isReplay: true,
    ...more,
  });
  const toolResult = (id = "t1") => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
    parent_tool_use_id: null,
  });
  const steered = { type: "prompt.steered", promptId: STEER, intoPromptId: MAIN };

  it("every launch, bypass or not, asks the CLI to replay user messages", async () => {
    const locked = await setup().start();
    expect(locked.params.options.extraArgs).toEqual({ "replay-user-messages": null });
    const bypass = await setup({ allowFullAccess: () => true }).start("fullAccess");
    expect(bypass.params.options.extraArgs).toEqual({ "replay-user-messages": null });
  });

  it("fixture steer-echo: prompt.steered right after the replay, once, before the next frame and the result", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    const lines = sdkFixture(ECHO);
    await runtime.prompt("s1", { promptId: MAIN, text: "sleep five seconds" });
    await settle();
    for (const m of lines.slice(0, 2)) q.emit(m);
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "also print the date when done" });
    await settle();
    q.emit(lines[2]!); // the CLI replays it on receipt: held, not read yet
    q.emit(lines[3]!); // the Bash result, written after the receipt: the step ended, the steer is not read yet
    await settle();
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    const before = events.length;
    q.emit(lines[4]!); // the CLI folds the steer in and replays it again
    await settle();
    // The replay itself maps to no event; only the join.
    expect(events.slice(before)).toEqual([steered]);
    for (const m of lines.slice(5)) q.emit(m);
    await settle();
    expect(lifecycle(events)).toEqual([
      { type: "prompt.started", promptId: MAIN },
      steered,
      expect.objectContaining({ type: "prompt.completed", promptId: MAIN }),
      { type: "prompt.completed", promptId: STEER, usage: zero },
    ]);
    const at = events.findIndex((e) => e.type === "prompt.steered");
    const answer = events.findIndex((e) => e.type === "assistant.message");
    expect(at).toBeLessThan(answer);
    expect(events.filter((e) => e.type === "prompt.steered")).toHaveLength(1);
  });
  it("a replay before any tool result since the send does not join; the result's list still does (07.13.1.1.4)", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    q.emit(toolResult("t0")); // a step that ended before the steer was sent does not count
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    await settle();
    q.emit(replay(STEER)); // possibly written on receipt, not at the fold
    q.emit(toolResult("t1"));
    q.emit(replay(STEER, { parent_tool_use_id: "toolu_task" })); // a sub-agent frame is not the main turn's fold
    await settle();
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    q.emit(resultEcho([MAIN, STEER], 0));
    await settle();
    expect(lifecycle(events)).toEqual([
      { type: "prompt.started", promptId: MAIN },
      steered,
      expect.objectContaining({ type: "prompt.completed", promptId: MAIN }),
      { type: "prompt.completed", promptId: STEER, usage: zero },
    ]);
  });

  it("review CR-02: a tool result the CLI wrote before it read the steer, then the receipt replay, never joins", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    // Still unread when the steer was pushed: written by the CLI before it took the steer from its input.
    q.emit(toolResult("t-stale"));
    q.emit(replay(STEER)); // the receipt replay: held, the next request may not carry it
    await settle();
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    q.emit(resultEcho([MAIN], 0));
    await settle();
    // Not in the result's list: never completed as joined; the CLI is asked (it still held it) and it runs next.
    expect(q.methodCalls("cancelAsyncMessage")).toEqual([STEER]);
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    expect(events.some((e) => e.type === "prompt.completed" && e.promptId === STEER)).toBe(false);
  });

  it("review CR-02: receipt replay, a later tool result, then the fold replay joins (pushed → receipt → step → fold)", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(replay(STEER)); // receipt
    q.emit(replay(STEER)); // a second replay with no step in between is not a fold
    await settle();
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    q.emit(toolResult("t1")); // written after the receipt: the CLI collects its queue after this round
    await settle();
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    q.emit(replay(STEER)); // the fold
    await settle();
    expect(lifecycle(events)).toEqual([{ type: "prompt.started", promptId: MAIN }, steered]);
  });

  it("review CR-02: a replay join the result does not list is asked once; withdrawn = it never ran, so it ends failed", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(replay(STEER));
    q.emit(toolResult("t1"));
    q.emit(replay(STEER));
    await settle();
    expect(lifecycle(events).at(-1)).toEqual(steered);
    q.emit(resultEcho([MAIN], 0)); // the CLI says the turn consumed MAIN only
    await settle();
    expect(q.methodCalls("cancelAsyncMessage")).toEqual([STEER]);
    expect(lifecycle(events).at(-1)).toEqual({
      type: "prompt.completed",
      promptId: STEER,
      usage: zero,
      isError: true,
    });
    expect(q.prompts).toHaveLength(2); // never sent again
  });

  it("review CR-02: a replay join the result does not list, which the CLI no longer holds, ends with the turn", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(replay(STEER));
    q.emit(toolResult("t1"));
    q.emit(replay(STEER));
    q.emit(resultEcho([MAIN], 0));
    await settle();
    expect(lifecycle(events).at(-1)).toEqual({ type: "prompt.completed", promptId: STEER, usage: zero });
    expect(runtime.activeTurns()).toBe(0);
  });

  it.each([
    [
      "stream_event",
      {
        type: "stream_event",
        event: { type: "message_start", message: { id: "m2" } },
        parent_tool_use_id: null,
        user_message_uuid: STEER,
        user_message_uuids: [MAIN, STEER],
      },
    ],
  ])("a %s frame listing the steer in user_message_uuids joins it", async (_kind, frame) => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    await settle();
    q.emit(frame);
    await settle();
    expect(lifecycle(events)).toEqual([{ type: "prompt.started", promptId: MAIN }, steered]);
  });

  it("review WR-01: a kept steer the CLI ran inside another turn joins that turn, never 'ran as the next turn'", async () => {
    const { start, runtime, events } = setup({ ownTurnStartMs: 1_000 });
    const q = await start();
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    await runtime.steer("s1", { promptId: STEER_2, text: "steer two" });
    q.emit(resultEcho([MAIN], 2)); // neither taken: both are the CLI's own next turn(s)
    await settle();
    q.emit(echo([STEER])); // STEER's own turn begins
    await settle();
    q.emit(resultEcho([STEER, STEER_2], 0)); // the CLI coalesced STEER_2 into STEER's turn
    await settle();
    expect(lifecycle(events).slice(2)).toEqual([
      { type: "prompt.started", promptId: STEER },
      expect.objectContaining({ type: "prompt.completed", promptId: STEER }),
      { type: "prompt.steered", promptId: STEER_2, intoPromptId: STEER },
      { type: "prompt.completed", promptId: STEER_2, usage: zero },
    ]);
    expect(events.some((e) => e.type === "prompt.started" && e.promptId === STEER_2)).toBe(false);
    expect(runtime.activeTurns()).toBe(0);
  });

  // Review WR-09: only the frames sdk.d.ts (0.3.282) documents the field on (assistant, stream_event, result) echo.
  it.each([
    ["system/status", { type: "system", subtype: "status", status: null, user_message_uuids: [STEER] }],
    ["system/thinking_tokens", { type: "system", subtype: "thinking_tokens", user_message_uuid: STEER }],
    ["user", { type: "user", message: { role: "user", content: "x" }, user_message_uuids: [STEER] }],
    ["rate_limit_event", { type: "rate_limit_event", user_message_uuid: STEER }],
  ])("a %s frame listing the steer never joins it (review WR-09)", async (_kind, frame) => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    await settle();
    q.emit(frame);
    await settle();
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
  });

  it("a kept steer's own turn is not started by a replay of another uuid; its own replay starts it", async () => {
    const { start, runtime, events } = setup({ ownTurnStartMs: 1_000 });
    const q = await start();
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(resultEcho([MAIN], 0)); // not taken into this turn; the CLI keeps it as its own next turn
    await settle();
    q.emit(replay(STEER_2));
    await settle();
    expect(events.some((e) => e.type === "prompt.started" && e.promptId === STEER)).toBe(false);
    q.emit(replay(STEER));
    await settle();
    expect(lifecycle(events).at(-1)).toEqual({ type: "prompt.started", promptId: STEER });
    q.emit(resultEcho([STEER], 0));
    await settle();
    expect(lifecycle(events).at(-1)).toMatchObject({ type: "prompt.completed", promptId: STEER });
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });
});

// ADR-0202: what a real Claude Code 2.1.358 says when it reads a steer, and a steer behind a long tool call.
describe("ClaudeCodeRuntime — a steer is read soon and shown at once (ADR-0202)", () => {
  const steered = { type: "prompt.steered", promptId: STEER, intoPromptId: MAIN };
  const cli = (command_uuid: string, state: string) => ({ type: "command_lifecycle", command_uuid, state });
  const call = (id: string, batch = "m1", name = "Bash", more: Record<string, unknown> = {}) => ({
    type: "assistant",
    message: {
      id: batch,
      role: "assistant",
      content: [{ type: "tool_use", id, name, input: { command: "x" } }],
    },
    parent_tool_use_id: null,
    session_id: "rt-1",
    ...more,
  });
  const toolResult = (id: string) => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
    parent_tool_use_id: null,
  });
  const started = (tool_use_id: string, task_id: string) => ({
    type: "system",
    subtype: "task_started",
    task_id,
    tool_use_id,
  });
  const ended = (tool_use_id: string, task_id: string) => ({
    type: "system",
    subtype: "task_notification",
    task_id,
    tool_use_id,
    status: "completed",
  });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A turn with `calls` running and one steer sent into it. */
  async function steeredTurn(
    calls: Array<Record<string, unknown>>,
    more: Partial<StartSessionOptions> = {},
    prepare?: (q: FakeQuery) => void,
  ) {
    const h = setup({ steerMoveMs: 5, ...(prepare ? { prepare } : {}) });
    const q = await h.start(more.readOnly ? "plan" : "default", more);
    await h.runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    for (const frame of calls) q.emit(frame);
    await settle();
    await h.runtime.steer("s1", { promptId: STEER, text: "steer" });
    return { ...h, q, moves: () => q.methodCalls("backgroundTasks") };
  }

  it("recorded 2.1.358: the steer joins when the CLI starts it, before the next thought and not at the turn's end", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    const lines = sdkFixture("claude-code-2.1.358.steer-fold.sdk.jsonl");
    const read = lines.findIndex((m) => m.command_uuid === STEER && m.state === "started");
    await runtime.prompt("s1", { promptId: MAIN, text: "four sleeps" });
    await settle();
    for (const m of lines.slice(0, 5)) q.emit(m);
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "change of plan" });
    for (const m of lines.slice(5, read)) q.emit(m);
    await settle();
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false); // queued, and one replay: not proof yet
    q.emit(lines[read]!);
    await settle();
    expect(lifecycle(events).at(-1)).toEqual(steered);
    for (const m of lines.slice(read + 1)) q.emit(m);
    await settle();
    expect(lifecycle(events)).toEqual([
      { type: "prompt.started", promptId: MAIN },
      steered,
      expect.objectContaining({ type: "prompt.completed", promptId: MAIN }),
      { type: "prompt.completed", promptId: STEER, usage: zero },
    ]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it.each(["queued", "completed", "cancelled", "discarded"])(
    "a steer the CLI only reports as %s has not joined",
    async (state) => {
      const { q, events } = await steeredTurn([]);
      q.emit(cli(STEER, state));
      q.emit(cli(STEER_2, "started"));
      await settle();
      expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    },
  );

  it("the end of the last turn's command does not start a kept steer's own turn; the CLI starting it does", async () => {
    const { start, runtime, events } = setup({ ownTurnStartMs: 1_000 });
    const q = await start();
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(resultEcho([MAIN], 1));
    q.emit(cli(MAIN, "completed"));
    await settle();
    expect(events.some((e) => e.type === "prompt.started" && e.promptId === STEER)).toBe(false);
    q.emit(cli(STEER, "started"));
    await settle();
    expect(lifecycle(events).at(-1)).toEqual({ type: "prompt.started", promptId: STEER });
  });

  it.each(["Bash", "Agent"])(
    "a steer waiting behind a long %s call moves that call to the background once",
    async (name) => {
      const { q, moves } = await steeredTurn([call("t1", "m1", name)]);
      expect(moves()).toEqual([]); // a short call may still end by itself
      await wait(40);
      expect(moves()).toEqual(["t1"]);
      q.emit(toolResult("t1"));
      q.emit(cli(STEER, "started"));
      q.emit(call("t2", "m2"));
      await wait(40);
      expect(moves()).toEqual(["t1"]); // read: nothing else is moved
    },
  );

  it("tries again while the CLI has not registered the call yet", async () => {
    const { q, moves } = await steeredTurn([call("t1")], {}, (fake) => fake.immovable.add("t1"));
    await vi.waitFor(() => expect(moves().length).toBeGreaterThan(1));
    q.immovable.clear();
    const at = moves().length;
    await vi.waitFor(() => expect(moves().length).toBeGreaterThan(at));
    const moved = moves().length;
    await wait(40);
    expect(moves()).toHaveLength(moved);
  });

  it("never moves a call that a later one of the same message waits for, a finished one or a sub-agent's", async () => {
    const { moves } = await steeredTurn([
      call("done", "m0"),
      toolResult("done"),
      call("inner", "m9", "Bash", { parent_tool_use_id: "t2" }),
      call("t1"),
      call("t2"),
    ]);
    await wait(40);
    expect(moves()).toEqual(["t2"]);
  });

  it("moves only commands and helpers, and only after the message with the call is complete", async () => {
    const other = await steeredTurn([call("t1", "m1", "mcp__svc__write")]);
    await wait(40);
    expect(other.moves()).toEqual([]);
    const partial = (event: Record<string, unknown>) => ({
      type: "stream_event",
      event,
      parent_tool_use_id: null,
    });
    const { q, moves } = await steeredTurn([
      partial({ type: "message_start", message: { id: "m1" } }),
      call("t1"),
    ]);
    await wait(40);
    expect(moves()).toEqual([]);
    q.emit(partial({ type: "message_stop" }));
    await vi.waitFor(() => expect(moves()).toEqual(["t1"]));
  });

  it("moves nothing while a person is asked for an approval, nor in a read-only session", async () => {
    const h = await steeredTurn([call("t1")]);
    const asked = h.q.params.options.canUseTool?.("Bash", { command: "touch x" }, {
      signal: new AbortController().signal,
      toolUseID: "t1",
    } as never);
    await wait(40);
    expect(h.moves()).toEqual([]);
    const request = h.events.find((e) => e.type === "approval.requested");
    expect(
      h.runtime.resolveApproval(
        "s1",
        request?.type === "approval.requested" ? request.approvalId : "",
        "once",
      ),
    ).toBe(true);
    await asked;
    await vi.waitFor(() => expect(h.moves()).toEqual(["t1"]));
    const readOnly = await steeredTurn([call("t1", "m1", "Agent")], { readOnly: true });
    await wait(40);
    expect(readOnly.moves()).toEqual([]);
  });

  it("without background tasks the steer waits for the call to end, as before", async () => {
    const { q, moves, events } = await steeredTurn([call("t1")], {}, (fake) => {
      fake.backgroundError = new Error("Background tasks are disabled");
    });
    await wait(40);
    expect(moves()).toEqual(["t1"]);
    q.emit(toolResult("t1"));
    q.emit(cli(STEER, "started"));
    await settle();
    expect(lifecycle(events).at(-1)).toEqual(steered);
  });

  it("Stop also ends the calls moved for a steer; an ended one is left alone", async () => {
    const { q, runtime, moves } = await steeredTurn([started("t0", "task-0"), call("t0", "m0")]);
    await vi.waitFor(() => expect(moves()).toEqual(["t0"]));
    q.emit(toolResult("t0"));
    q.emit(cli(STEER, "started"));
    await settle();
    await runtime.interrupt("s1");
    expect(q.interrupts).toBe(1);
    expect(q.methodCalls("stopTask")).toEqual(["task-0"]);
    q.emit(ended("t0", "task-0"));
    await settle();
    await runtime.interrupt("s1");
    expect(q.methodCalls("stopTask")).toEqual(["task-0"]);
  });

  it("a session is not idle for an update while a moved call still works", async () => {
    const { q, runtime, moves } = await steeredTurn([started("t1", "task-1"), call("t1")]);
    await vi.waitFor(() => expect(moves()).toEqual(["t1"]));
    q.emit(toolResult("t1"));
    q.emit(resultEcho([MAIN, STEER], 0));
    await settle();
    expect(runtime.activeTurns()).toBe(1);
    expect(await runtime.retireIdle()).toBe(0);
    q.emit(ended("t1", "task-1"));
    await settle();
    expect(runtime.activeTurns()).toBe(0);
    expect(await runtime.retireIdle()).toBe(1);
  });
});

// ADR-0202: a background command that ends starts a turn of the CLI's own. Its `result` is no answer to a person's prompt.
describe("ClaudeCodeRuntime — a prompt beside the CLI's own continuation (ADR-0202)", () => {
  const NEXT = "44444444-4444-4444-8444-444444444444";
  const cli = (command_uuid: string, state: string) => ({ type: "command_lifecycle", command_uuid, state });
  const wakeResult = (more: Record<string, unknown> = {}) => ({
    ...result(),
    origin: { kind: "task-notification" },
    usage: { input_tokens: 1, output_tokens: 7000 },
    ...more,
  });
  const nextEvents = (events: SessionEvent[]) =>
    lifecycle(events).filter((e) => "promptId" in e && e.promptId === NEXT);
  /** Plays a recording up to the frame before the CLI queues NEXT, with MAIN answered and the continuation running. */
  async function continuation(name: string) {
    const h = setup();
    const q = await h.start("auto");
    const lines = sdkFixture(`claude-code-2.1.358.${name}.sdk.jsonl`);
    const at = lines.findIndex((m) => m.command_uuid === NEXT);
    await h.runtime.prompt("s1", { promptId: MAIN, text: "main" });
    await settle();
    for (const m of lines.slice(0, at)) q.emit(m);
    await settle();
    expect(lifecycle(h.events).at(-1)).toMatchObject({ type: "prompt.completed", promptId: MAIN });
    return { ...h, q, rest: lines.slice(at) };
  }
  const resultAt = (lines: Array<Record<string, unknown>>) => lines.findIndex((m) => m.type === "result");

  it("recorded: a prompt the continuation never read stays open until its own answer, with its own usage", async () => {
    const { runtime, events, q, rest } = await continuation("wake-unread");
    await runtime.prompt("s1", { promptId: NEXT, text: "2+2" });
    await settle();
    for (const m of rest.slice(0, resultAt(rest) + 1)) q.emit(m);
    await settle();
    expect(nextEvents(events)).toEqual([{ type: "prompt.started", promptId: NEXT }]);
    expect(runtime.activeTurns()).toBe(1);
    expect(events.at(-1)).not.toEqual({ type: "session.state", status: "idle" });
    for (const m of rest.slice(resultAt(rest) + 1)) q.emit(m);
    await settle();
    const own = rest.findLast((m) => m.type === "result")?.usage as { output_tokens: number };
    expect(nextEvents(events).slice(1)).toEqual([
      expect.objectContaining({
        type: "prompt.completed",
        promptId: NEXT,
        usage: expect.objectContaining({ outputTokens: own.output_tokens }),
      }),
    ]);
    const answer = events.findIndex((e) => e.type === "assistant.message" && e.text === "FOUR");
    expect(answer).toBeGreaterThan(-1);
    expect(answer).toBeLessThan(
      events.findIndex((e) => e.type === "prompt.completed" && e.promptId === NEXT),
    );
    expect(sends(q)).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("recorded: a prompt the continuation read ends with it, once", async () => {
    const { runtime, events, q, rest } = await continuation("wake-folded");
    await runtime.prompt("s1", { promptId: NEXT, text: "2+2" });
    await settle();
    for (const m of rest) q.emit(m);
    await settle();
    expect(nextEvents(events)).toEqual([
      { type: "prompt.started", promptId: NEXT },
      expect.objectContaining({ type: "prompt.completed", promptId: NEXT }),
    ]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("the continuation's result does not end a prompt the CLI has not even queued yet", async () => {
    const { runtime, events, q } = await continuation("wake-unread");
    await runtime.prompt("s1", { promptId: NEXT, text: "2+2" });
    await settle();
    q.emit(wakeResult());
    await settle();
    expect(nextEvents(events)).toEqual([{ type: "prompt.started", promptId: NEXT }]);
    q.emit(cli(NEXT, "queued"));
    q.emit(cli(NEXT, "started"));
    q.emit(resultEcho([NEXT], 0));
    await settle();
    expect(nextEvents(events).at(-1)).toMatchObject({ type: "prompt.completed", promptId: NEXT });
  });

  it("the continuation's result does not end a prompt that is still being set up", async () => {
    const { runtime, events, q } = await continuation("wake-unread");
    let ready = () => {};
    q.setPermissionMode = () => new Promise<void>((resolve) => (ready = resolve));
    const sending = runtime.prompt("s1", { promptId: NEXT, text: "2+2", permissionMode: "default" });
    await settle();
    expect(sends(q)).toHaveLength(1);
    q.emit(wakeResult());
    await settle();
    expect(runtime.activeTurns()).toBe(1);
    expect(events.at(-1)).not.toEqual({ type: "session.state", status: "idle" });
    ready();
    await sending;
    q.emit(cli(NEXT, "started"));
    q.emit(resultEcho([NEXT], 0));
    await settle();
    expect(nextEvents(events)).toEqual([
      { type: "prompt.started", promptId: NEXT },
      expect.objectContaining({ type: "prompt.completed", promptId: NEXT }),
    ]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("the prompt behind it waits too: nothing is sent early or twice", async () => {
    const { runtime, events, q } = await continuation("wake-unread");
    await runtime.prompt("s1", { promptId: NEXT, text: "2+2" });
    await runtime.prompt("s1", { promptId: STEER_2, text: "third" });
    q.emit(wakeResult());
    await settle();
    expect(sends(q).map((p) => p.uuid)).toEqual([MAIN, NEXT]);
    q.emit(cli(NEXT, "started"));
    q.emit(resultEcho([NEXT], 0));
    await settle();
    expect(sends(q).map((p) => p.uuid)).toEqual([MAIN, NEXT, STEER_2]);
    expect(lifecycle(events).at(-1)).toEqual({ type: "prompt.started", promptId: STEER_2 });
  });

  it("recorded: Stop withdraws a prompt that still waits, so it never runs, and ends it cancelled once", async () => {
    const { runtime, events, q, rest } = await continuation("wake-stop");
    await runtime.prompt("s1", { promptId: NEXT, text: "2+2" });
    await settle();
    q.emit(rest[0]!); // queued
    await settle();
    await runtime.interrupt("s1");
    expect(q.interrupts).toBe(1);
    expect(q.methodCalls("cancelAsyncMessage")).toEqual([NEXT]);
    for (const m of rest.slice(1, resultAt(rest) + 1)) q.emit(m); // the aborted continuation
    await settle();
    expect(nextEvents(events).slice(1)).toEqual([
      { type: "prompt.completed", promptId: NEXT, usage: zero, isError: true, interrupted: true },
    ]);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    expect(runtime.activeTurns()).toBe(0);
    await runtime.prompt("s1", { promptId: STEER_2, text: "after" });
    await settle();
    expect(sends(q).map((p) => p.uuid)).toEqual([MAIN, NEXT, STEER_2]);
  });

  it("recorded: a prompt the CLI no longer gives back is stopped as it starts, and ends cancelled", async () => {
    const { runtime, events, q, rest } = await continuation("wake-stop");
    q.cancelDefault = false;
    await runtime.prompt("s1", { promptId: NEXT, text: "2+2" });
    await settle();
    q.emit(rest[0]!);
    await settle();
    await runtime.interrupt("s1");
    for (const m of rest.slice(1, resultAt(rest) + 1)) q.emit(m);
    await settle();
    expect(nextEvents(events)).toHaveLength(1);
    expect(q.interrupts).toBe(1);
    q.emit(cli(NEXT, "started"));
    await settle();
    expect(q.interrupts).toBe(2);
    q.emit(resultEcho([NEXT], 0, { subtype: "error_during_execution", is_error: true }));
    await settle();
    expect(nextEvents(events).at(-1)).toMatchObject({ promptId: NEXT, isError: true, interrupted: true });
    expect(events.some((e) => e.type === "session.error")).toBe(false);
  });

  it("a steer sent to a prompt that still waits is stopped with it", async () => {
    const { runtime, events, q } = await continuation("wake-unread");
    await runtime.prompt("s1", { promptId: NEXT, text: "2+2" });
    await settle();
    await runtime.steer("s1", { promptId: STEER, text: "steer" });
    q.emit(wakeResult());
    await settle();
    expect(q.methodCalls("cancelAsyncMessage")).toEqual([]); // the other turn's end does not settle it
    await runtime.interrupt("s1");
    await settle();
    expect(
      lifecycle(events)
        .slice(-2)
        .map((e) => ("promptId" in e ? e.promptId : ""))
        .sort(),
    ).toEqual([STEER, NEXT].sort());
    expect(lifecycle(events).slice(-2)).toEqual([
      expect.objectContaining({ interrupted: true }),
      expect.objectContaining({ interrupted: true }),
    ]);
    expect(runtime.activeTurns()).toBe(0);
  });

  it("a CLI that says nothing about its queue works as before: the next result ends the running prompt", async () => {
    const { start, runtime, events } = setup();
    const q = await start();
    await runtime.prompt("s1", { promptId: NEXT, text: "2+2" });
    await settle();
    q.emit(wakeResult());
    await settle();
    expect(nextEvents(events).at(-1)).toMatchObject({ type: "prompt.completed", promptId: NEXT });
  });
});

// 07.27-14 (D-23): a session's skills reach Claude Code as one local plugin, the bundle folder the daemon extracted;
// the repository's own skills keep loading (`settingSources: ["project"]`), and a session without skills launches
// exactly as in 07.26.
describe("ClaudeCodeRuntime — workspace skills as a local plugin (07.27-14, D-23, D-47)", () => {
  const SKILLS_A = { dir: "/data/ocw/skills/aaaaaaaaaaaa", names: ["canary"] };
  const SKILLS_B = { dir: "/data/ocw/skills/bbbbbbbbbbbb", names: ["canary", "second"] };
  /** The JSON-able launch options (functions, the abort controller and the env left out). */
  const plain = (o: Options) =>
    Object.fromEntries(
      Object.entries(o).filter(
        ([k, v]) => typeof v !== "function" && k !== "abortController" && k !== "hooks" && k !== "env",
      ),
    );

  it("a start with skills launches Claude with plugins [{type:'local', path, skipMcpDiscovery:true}] and keeps settingSources ['project']", async () => {
    const { start } = setup();
    const q = await start("default", { skills: SKILLS_A });
    const o = q.params.options;
    expect(o.plugins).toEqual([{ type: "local", path: SKILLS_A.dir, skipMcpDiscovery: true }]);
    expect(o.settingSources).toEqual(["project"]);
  });

  it("a start without skills is byte-for-byte the 07.26 launch", async () => {
    const { runtime, cwd, queries } = setup();
    await runtime.start({ sessionId: "s1", cwd, permissionMode: "acceptEdits" }, () => undefined);
    await runtime.start(
      { sessionId: "s2", cwd, permissionMode: "acceptEdits", skills: SKILLS_A },
      () => undefined,
    );
    const [without, withSkills] = queries.map((q) => q.params.options) as [Options, Options];
    expect("plugins" in without).toBe(false);
    expect(Object.keys(without).sort()).toEqual(
      [
        "abortController",
        "allowDangerouslySkipPermissions",
        "canUseTool",
        "cwd",
        "disallowedTools",
        "env",
        "extraArgs",
        "hooks",
        "includePartialMessages",
        "pathToClaudeCodeExecutable",
        "permissionMode",
        "settingSources",
        "settings",
        "spawnClaudeCodeProcess",
        "stderr",
      ].sort(),
    );
    const { plugins, ...rest } = withSkills;
    expect(plugins).toHaveLength(1);
    expect(plain(rest)).toEqual(plain(without));
    await runtime.stopAll();
  });

  const pluginOf = (q: FakeQuery) => q.params.options.plugins;
  const promptTexts = (q: FakeQuery) => q.prompts.map((p) => p.message.content);

  it("setSkills while idle retires the process at once; the next prompt resumes with the new plugin", async () => {
    const { start, runtime, queries, events } = setup();
    const first = await start("default", { skills: SKILLS_A });
    first.emit(init("default"));
    await settle();
    await runtime.setSkills("s1", SKILLS_B);
    expect(first.closed).toBe(true);
    expect(queries).toHaveLength(1);
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await settle();
    const second = queries[1] as FakeQuery;
    expect(second.params.options).toMatchObject({ resume: "rt-1" });
    expect(pluginOf(second)).toEqual([{ type: "local", path: SKILLS_B.dir, skipMcpDiscovery: true }]);
    expect(promptTexts(second)).toEqual(["go"]);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    expect(events.some((e) => e.type === "session.state" && e.status === "completed")).toBe(false);
  });

  it("setSkills during a turn never cuts it: it resolves once the turn ended and the process retired", async () => {
    const { start, runtime, queries } = setup();
    const first = await start("default", { skills: SKILLS_A });
    first.emit(init("default"));
    await runtime.prompt("s1", { promptId: "p1", text: "long task" });
    await settle();
    let done = false;
    const applied = runtime.setSkills("s1", SKILLS_B).then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false);
    expect(first.closed).toBe(false);
    expect(first.interrupts).toBe(0);
    first.emit(result());
    await applied;
    expect(first.closed).toBe(true);
    await runtime.prompt("s1", { promptId: "p2", text: "next" });
    await settle();
    expect(queries).toHaveLength(2);
    expect(pluginOf(queries[1] as FakeQuery)).toEqual([
      { type: "local", path: SKILLS_B.dir, skipMcpDiscovery: true },
    ]);
  });

  it("a prompt queued behind the turn runs on a process relaunched with the new skills", async () => {
    const { start, runtime, queries } = setup();
    const first = await start("default", { skills: SKILLS_A });
    first.emit(init("default"));
    await runtime.prompt("s1", { promptId: "p1", text: "one" });
    await runtime.prompt("s1", { promptId: "p2", text: "two" });
    const applied = runtime.setSkills("s1", SKILLS_B);
    await settle();
    expect(promptTexts(first)).toEqual(["one"]);
    first.emit(result());
    await applied;
    await settle();
    expect(first.closed).toBe(true);
    const second = queries[1] as FakeQuery;
    expect(second.params.options).toMatchObject({ resume: "rt-1" });
    expect(pluginOf(second)).toEqual([{ type: "local", path: SKILLS_B.dir, skipMcpDiscovery: true }]);
    expect(promptTexts(second)).toEqual(["two"]);
  });

  it("setSkills(null) removes the plugin from the next launch; the same skills change nothing", async () => {
    const { start, runtime, queries } = setup();
    const first = await start("default", { skills: SKILLS_A });
    first.emit(init("default"));
    await settle();
    await runtime.setSkills("s1", { dir: SKILLS_A.dir, names: [...SKILLS_A.names] });
    expect(first.closed).toBe(false);
    await runtime.setSkills("s1", null);
    expect(first.closed).toBe(true);
    await runtime.prompt("s1", { promptId: "p1", text: "go" });
    await settle();
    const second = queries[1] as FakeQuery;
    expect("plugins" in second.params.options).toBe(false);
    expect(second.params.options.settingSources).toEqual(["project"]);
  });
});

// ADR-0135: the owner's own setup loads only in the turns they write, with their saved approvals off.
describe("ClaudeCodeRuntime — the device owner's own setup (ADR-0135)", () => {
  const saved = { ...process.env };
  let home: string;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-claude-home-")));
    process.env.CLAUDE_CONFIG_DIR = home;
  });
  afterEach(() => {
    process.env = { ...saved };
    rmSync(home, { recursive: true, force: true });
  });
  const personal = (q: FakeQuery) => q.params.options.settingSources?.includes("user") === true;
  const texts = (q: FakeQuery) => q.prompts.map((p) => p.message.content);
  const mine = (promptId: string, text = promptId) => ({ promptId, text, personalSetup: true as const });
  const theirs = (promptId: string, text = promptId) => ({ promptId, text });

  it("the owner's start loads it, locked, and the first message waits for the CLI's yes", async () => {
    const { start, runtime, queries } = setup();
    const q = await start("default", { personalSetup: true });
    const o = q.params.options;
    expect(o.settingSources).toEqual(["user", "project"]);
    expect(o.managedSettings).toMatchObject({ allowManagedPermissionRulesOnly: true });
    expect(o.managedSettings?.permissions?.deny).toContain("Read(~/.ssh/**)");
    expect(o.model).toBe("default");
    expect(typeof o.canUseTool).toBe("function");
    await runtime.prompt("s1", mine("p1"));
    await settle();
    expect(queries).toHaveLength(1);
    expect(q.log).toEqual(["listPermissionRules", "prompt:p1"]);
  });

  it("without the owner nothing changes: project settings only, no managed tier", async () => {
    const { start, runtime, queries } = setup();
    const q = await start();
    expect(q.params.options.settingSources).toEqual(["project"]);
    expect("managedSettings" in q.params.options).toBe(false);
    expect("model" in q.params.options).toBe(false);
    await runtime.prompt("s1", theirs("p1"));
    await settle();
    expect(queries).toHaveLength(1);
    expect(q.methodCalls("listPermissionRules")).toHaveLength(0);
  });

  it.each([
    ["says no", false],
    ["does not know the question", new Error("unsupported")],
  ])("a CLI that %s runs the turn without the setup, and is not asked again", async (_, answer) => {
    const { start, runtime, queries, events } = setup({
      prepare: (q) => {
        q.managedOnly = answer;
      },
    });
    const first = await start("default", { personalSetup: true });
    await runtime.prompt("s1", mine("p1"));
    await settle(10);
    expect(queries).toHaveLength(2);
    const second = queries[1] as FakeQuery;
    expect(first.closed).toBe(true);
    expect(texts(first)).toEqual([]);
    expect(personal(second)).toBe(false);
    expect(texts(second)).toEqual(["p1"]);
    second.emit(result());
    await settle();
    await runtime.prompt("s1", mine("p2"));
    await settle();
    expect(queries).toHaveLength(2);
    expect(events.some((e) => e.type === "session.error")).toBe(false);
    expect(events.some((e) => e.type === "session.state" && e.status === "completed")).toBe(false);
  });

  it("a colleague's turn runs on a process without it, and the owner's next one gets it back", async () => {
    const { start, runtime, queries } = setup();
    const first = await start("default", { personalSetup: true });
    first.emit(init("default"));
    await runtime.prompt("s1", mine("p1"));
    await runtime.prompt("s1", theirs("p2"));
    await runtime.prompt("s1", mine("p3"));
    await settle();
    expect(texts(first)).toEqual(["p1"]);
    first.emit(result());
    await settle(10);
    const second = queries[1] as FakeQuery;
    expect(first.closed).toBe(true);
    expect(personal(second)).toBe(false);
    expect(second.params.options.resume).toBe("rt-1");
    expect(texts(second)).toEqual(["p2"]);
    second.emit(result());
    await settle(10);
    const third = queries[2] as FakeQuery;
    expect(personal(third)).toBe(true);
    expect(texts(third)).toEqual(["p3"]);
  });

  it("a colleague's steer never joins the owner's turn: it waits for its own", async () => {
    const { start, runtime, queries } = setup();
    const first = await start("default", { personalSetup: true });
    first.emit(init("default"));
    await runtime.prompt("s1", mine("p1"));
    await settle();
    await runtime.steer("s1", theirs("p2"));
    await settle();
    expect(texts(first)).toEqual(["p1"]);
    await runtime.steer("s1", mine("p3"));
    first.emit(result());
    await settle(10);
    expect(texts(first)).toEqual(["p1"]);
    expect(personal(queries[1] as FakeQuery)).toBe(false);
    expect(texts(queries[1] as FakeQuery)).toEqual(["p2"]);
  });

  it("settings that choose their own login are not loaded", async () => {
    writeFileSync(join(home, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://x" } }));
    const { start, runtime, queries } = setup();
    const q = await start("default", { personalSetup: true });
    await runtime.prompt("s1", mine("p1"));
    await settle();
    expect(personal(q)).toBe(false);
    expect(queries).toHaveLength(1);
  });

  it.each([
    ["opens other folders", { permissions: { additionalDirectories: ["/other"] } }],
    ["guides auto mode", { autoMode: { allow: ["everything"] } }],
  ])("a setup that %s is not loaded", async (_, settings) => {
    writeFileSync(join(home, "settings.json"), JSON.stringify(settings));
    const { start } = setup();
    expect(personal(await start("default", { personalSetup: true }))).toBe(false);
  });

  it("a sandbox of the owner's never lets a command run unasked, and nobody follows the session elsewhere", async () => {
    const { start } = setup();
    const q = await start("default", { personalSetup: true });
    expect(q.params.options.settings).toMatchObject({
      sandbox: { autoAllowBashIfSandboxed: false },
      disableRemoteControl: true,
      autoUploadSessions: false,
      permissions: { disableBypassPermissionsMode: "disable" },
    });
    const other = await setup().start();
    expect(other.params.options.settings).not.toHaveProperty("sandbox");
  });

  it("a process that was not confirmed gets no message, even when its settings cannot be applied", async () => {
    const { start, runtime, queries } = setup({
      prepare: (q) => {
        if (!personal(q)) return;
        q.managedOnly = false;
        q.applyFlagSettings = () => Promise.reject(new Error("control request failed"));
      },
    });
    const first = await start();
    first.emit(init("default"));
    await runtime.configure("s1", { effort: "high" });
    await runtime.prompt("s1", mine("p1"));
    await settle(10);
    await runtime.prompt("s1", mine("p2"));
    await settle(10);
    queries.at(-1)?.emit(result());
    await settle(10);
    expect(queries.some(personal)).toBe(true);
    for (const q of queries.filter(personal)) {
      expect(q.closed).toBe(true);
      expect(texts(q)).toEqual([]);
    }
    expect(queries.filter((q) => !personal(q)).flatMap(texts)).toEqual(["p1", "p2"]);
  });

  it("clearing the model goes back to the runtime's default, not to the owner's setting", async () => {
    const { start, runtime } = setup();
    const q = await start("default", { personalSetup: true, model: "sonnet" });
    expect(q.params.options.model).toBe("sonnet");
    await runtime.configure("s1", { model: null });
    expect(q.methodCalls("setModel")).toEqual(["default"]);
  });
});

// ADR-0186: an investigation carries other people's words, so what it may do never depends on what they say.
describe("ClaudeCodeRuntime — a session that only reads (ADR-0186)", () => {
  const someSkills = { dir: "/tmp/ocw-skills", names: ["a-skill"] };
  const hookCall = (cwd: string, tool_name: string, tool_input: unknown) =>
    ({
      hook_event_name: "PreToolUse",
      tool_name,
      tool_input,
      tool_use_id: "t",
      session_id: "s",
      transcript_path: "",
      cwd,
    }) as never;

  it("launches with three tools and none of the project's or the owner's settings", async () => {
    const { start } = setup();
    const q = await start("plan", {
      readOnly: true,
      skills: someSkills,
      personalSetup: true,
      sessionTools: {} as never,
      browser: {} as never,
      workspaceMcp: {} as never,
      connectors: {} as never,
    });
    expect(q.params.options).toMatchObject({
      permissionMode: "plan",
      tools: ["Read", "Glob", "Grep"],
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      settings: { autoMemoryEnabled: false },
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    });
    expect((q.params.options.settings as { permissions: { deny: string[] } }).permissions.deny).toContain(
      "Read(**/.env.*)",
    );
    expect("plugins" in q.params.options).toBe(false);
    expect("managedSettings" in q.params.options).toBe(false);
  });

  it("refuses what is not reading, in the hook and in canUseTool, and asks nobody", async () => {
    const { start, events, cwd } = setup();
    writeFileSync(join(cwd, "a.ts"), "");
    writeFileSync(join(cwd, ".env"), "");
    const q = await start("plan", { readOnly: true });
    const hook = q.params.options.hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
    const use = (tool: string, input: Record<string, unknown>) =>
      q.params.options.canUseTool?.(tool, input, { signal: signal() } as never);
    for (const [tool, input] of [
      ["Bash", { command: "ls" }],
      ["Write", { file_path: "a.ts", content: "x" }],
      ["WebFetch", { url: "https://example.test" }],
      ["mcp__docs__read", {}],
      ["Read", { file_path: "../a.ts" }],
      ["Read", { file_path: ".env" }],
    ] as const) {
      expect(await use(tool, input)).toMatchObject({ behavior: "deny" });
      expect(await hook(hookCall(cwd, tool, input), "t", { signal: signal() })).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    }
    expect(await use("Read", { file_path: "a.ts" })).toMatchObject({ behavior: "allow" });
    expect(await hook(hookCall(cwd, "Read", { file_path: "a.ts" }), "t", { signal: signal() })).toEqual({});
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
  });

  it("starts in plan mode alone, and stays there", async () => {
    const { start, runtime } = setup();
    await expect(start("default", { readOnly: true })).rejects.toMatchObject({
      code: "permission_mode_rejected",
    });
    await start("plan", { readOnly: true });
    await expect(runtime.configure("s1", { permissionMode: "acceptEdits" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
  });

  it("takes neither skills nor the owner's setup from a later message", async () => {
    const { start, runtime, queries } = setup();
    const q = await start("plan", { readOnly: true });
    q.emit(init("plan"));
    await settle();
    await runtime.setSkills("s1", someSkills);
    await runtime.prompt("s1", { promptId: "p1", text: "go", personalSetup: true });
    await settle();
    const last = queries.at(-1) as FakeQuery;
    expect("plugins" in last.params.options).toBe(false);
    expect(last.params.options).toMatchObject({
      settingSources: [],
      settings: { autoMemoryEnabled: false },
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    });
  });
});
