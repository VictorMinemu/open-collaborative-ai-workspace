import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { CONNECTOR_BRIDGE_SERVER, type SessionEvent } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAKE_MCP_OAUTH_TOOLS } from "../../../infra/fake-model/fake-mcp-oauth.mjs";
import { AsyncQueue } from "../../local-runtime/src/async-queue";
import { CodexRuntime } from "../../local-runtime/src/codex/codex-runtime";
import { CONNECTOR_STATUS_TEXT } from "../../local-runtime/src/connectors/tools";
import { controlSocketPath } from "../../local-runtime/src/control-socket";
import { ClaudeCodeRuntime, Daemon, type QueryFn, type QueryHandle } from "../../local-runtime/src/index";
import { ScriptedAppServer } from "../../local-runtime/src/ocw-mcp/testing-app-server";
import { type PairingReview, pairByDeviceCode } from "../../local-runtime/src/pair";
import { testControlHost } from "../../local-runtime/src/testing-control";
import { testDeviceSupervisor } from "../../local-runtime/src/testing-signed-device";
import type { TestClient } from "./testing";
import {
  assertNoGlobalFetch,
  auditRows,
  bundleOf,
  type ConnectorsStack,
  connectionRow,
  fakeStats,
  type Json,
  join,
  ok,
  registerConnector,
  startConnectorsStack,
} from "./testing-connectors";
import { eventually } from "./testing-device";
import { approveTestDevice } from "./testing-device-grant";
import { connectBridgeAccount } from "./testing-work-connectors";
import { grantWorkHost, shareDevice, workPromptIntent } from "./testing-workzone";

/**
 * Phase 07.42-08 (ADR-0117; D-01 to D-03): the connector bridge with both halves real. A person asks, the API grants, the
 * daemon registers `ocw_connectors`, the runtime calls the tool, and the API runs it with that person's account. Only
 * three things are fakes: the runtimes' processes (no CLI, no model), the OAuth service and the pairing's key store.
 */

type QueryParams = Parameters<QueryFn>[0];
type SdkOptions = QueryParams["options"];
type Servers = NonNullable<SdkOptions["mcpServers"]>;
type SdkServer = Extract<Servers[string], { type: "sdk" }>;

const PREFIX = `mcp__${CONNECTOR_BRIDGE_SERVER}__`;
/** The API mints the names, so a tool is known by the service's own description of it. */
const descriptionOf = (name: string) => {
  const tool = FAKE_MCP_OAUTH_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`the fake service has no ${name}`);
  return tool.description;
};
const WHOAMI = descriptionOf("whoami");
const ECHO_AUTH = descriptionOf("echo_auth");
const CREATE = descriptionOf("create_record");
/** All that a turn sees, in order: the tools of the one connected service and the two of the mini apps (ADR-0173). */
const SEEN = [
  CREATE,
  expect.stringMatching(/^Mini apps of Tandem/),
  ECHO_AUTH,
  WHOAMI,
  expect.stringMatching(/^Rows of a Tandem mini app/),
];
const MODELS = [
  { value: "sonnet", displayName: "Sonnet", description: "Synthetic", supportsEffort: false },
] as unknown as Awaited<ReturnType<QueryHandle["initializationResult"]>>["models"];

/** What the model does in a turn: how long it takes, which tools it calls, by their descriptions, and with what. */
interface Script {
  call: string[];
  input?: Json;
  think: () => Promise<unknown>;
}

interface Turn {
  /** What the bridge listed when the turn began. Null = the CLI had no such server. */
  tools: Tool[] | null;
  results: CallToolResult[];
  /** The server instance that answered. */
  server?: SdkServer | undefined;
}

/**
 * Claude Code as the pinned SDK (0.3.282) drives it: a server name that is already there keeps its first instance, and
 * every tool call passes the `PreToolUse` hook and `canUseTool` before it runs. The script is the model: `think` is the time it takes, `call` the descriptions of the bridge tools
 * that each prompt calls.
 */
class SyntheticClaude implements QueryHandle {
  readonly turns: Turn[] = [];
  readonly connected = new Map<string, Servers[string]>();
  private readonly out = new AsyncQueue<unknown>();
  private readonly clients = new Map<unknown, Promise<Client>>();

  constructor(
    readonly params: QueryParams,
    private readonly script: Script,
  ) {
    for (const [name, server] of Object.entries(params.options.mcpServers ?? {}))
      this.connected.set(name, server);
    void this.run();
  }

  private async run() {
    for await (const message of this.params.prompt) {
      const text = String(message.message.content);
      try {
        await this.turn();
      } catch (error) {
        this.emit({ type: "assistant", message: textMessage(`The CLI failed on "${text}": ${error}`) });
      }
      this.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }
    this.out.close();
  }

  private async turn() {
    this.emit({
      type: "system",
      subtype: "init",
      session_id: randomUUID(),
      model: "claude-sonnet-5-5",
      permissionMode: this.params.options.permissionMode,
      claude_code_version: "2.1.332",
    });
    const server = this.connected.get(CONNECTOR_BRIDGE_SERVER) as SdkServer | undefined;
    const turn: Turn = { tools: null, results: [], server };
    this.turns.push(turn);
    if (server) {
      const client = await this.client(server);
      turn.tools = (await client.listTools()).tools;
      await this.script.think();
      for (const tool of turn.tools.filter((t) => this.script.call.includes(t.description ?? ""))) {
        const id = `toolu_${randomUUID()}`;
        const name = PREFIX + tool.name;
        this.emit({
          type: "assistant",
          message: {
            id: randomUUID(),
            role: "assistant",
            content: [{ type: "tool_use", id, name, input: this.script.input ?? {} }],
          },
        });
        const refusal = await this.refusal(name, id);
        const result = refusal
          ? { isError: true, content: [{ type: "text" as const, text: refusal }] }
          : ((await client.callTool({
              name: tool.name,
              arguments: this.script.input ?? {},
            })) as CallToolResult);
        turn.results.push(result);
        this.emit({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                is_error: result.isError === true,
                content: result.content,
              },
            ],
          },
          tool_use_result: result.content,
        });
      }
    }
    this.emit({ type: "assistant", message: textMessage("Synthetic answer") });
  }

  /** The two gates of the adapter, asked as the CLI asks them. Null = the call may run. */
  private async refusal(tool_name: string, toolUseID: string): Promise<string | null> {
    const { hooks, canUseTool } = this.params.options;
    const signal = new AbortController().signal;
    const provenance = { name: CONNECTOR_BRIDGE_SERVER, source: "sdk" };
    for (const hook of (hooks?.PreToolUse ?? []).flatMap((matcher) => matcher.hooks)) {
      const answer = (await hook(
        { hook_event_name: "PreToolUse", tool_name, tool_input: {}, mcp_server: provenance } as never,
        toolUseID,
        { signal },
      )) as Json;
      const { permissionDecision, permissionDecisionReason } = answer.hookSpecificOutput ?? {};
      if (permissionDecision === "deny") return String(permissionDecisionReason);
    }
    const decision = await canUseTool?.(tool_name, {}, { signal, toolUseID, mcpServer: provenance } as never);
    return decision?.behavior === "allow" ? null : (decision?.message ?? "No decision.");
  }

  /** A call with no turn behind it, as background work of the CLI could make. */
  async callNow(name: string | undefined) {
    const client = await this.client(this.connected.get(CONNECTOR_BRIDGE_SERVER) as SdkServer);
    return client.callTool({ name: name ?? "", arguments: {} });
  }

  private client(server: SdkServer): Promise<Client> {
    let client = this.clients.get(server.instance);
    if (!client) {
      client = (async () => {
        const [near, far] = InMemoryTransport.createLinkedPair();
        await server.instance.connect(far);
        const next = new Client({ name: "synthetic-claude", version: "0.0.0" });
        await next.connect(near);
        return next;
      })();
      this.clients.set(server.instance, client);
    }
    return client;
  }

  private emit(message: unknown) {
    if (!this.out.isClosed) this.out.push(message);
  }
  async setMcpServers(servers: Servers) {
    for (const name of this.connected.keys()) if (!(name in servers)) this.connected.delete(name);
    for (const [name, server] of Object.entries(servers))
      if (!this.connected.has(name)) this.connected.set(name, server);
    return { added: Object.keys(servers), removed: [], errors: {} };
  }
  async mcpServerStatus() {
    return [];
  }
  async interrupt() {}
  close() {
    this.out.close();
  }
  async setModel() {}
  async setPermissionMode() {}
  async applyFlagSettings() {}
  async initializationResult() {
    return { models: MODELS };
  }
  async getContextUsage() {
    return { maxTokens: 200_000, model: "claude-sonnet-5-5" };
  }
  [Symbol.asyncIterator]() {
    return this.out[Symbol.asyncIterator]() as ReturnType<QueryHandle[typeof Symbol.asyncIterator]>;
  }
}

/**
 * `codex app-server` as 0.172.0 and 0.179.0 drive an MCP server, without a model: one process per app-server, started
 * after the thread opened, and a list and a call per turn. The process is the real `ocw-runtime connectors-mcp`.
 */
class SyntheticCodex extends ScriptedAppServer {
  readonly turns: Array<Omit<Turn, "server">> = [];
  private readonly client: Promise<Client | null>;

  constructor(
    args: readonly string[],
    private readonly script: Script,
  ) {
    super(args);
    this.connectorStatus = "starting";
    this.client = this.connect();
    this.stdin.on("data", (chunk: string) => {
      if (chunk.includes('"method":"thread/start"') || chunk.includes('"method":"thread/resume"'))
        void this.client.then(
          (client) => client && this.reportServer(CONNECTOR_BRIDGE_SERVER, "ready"),
          () => this.reportServer(CONNECTOR_BRIDGE_SERVER, "failed"),
        );
      if (chunk.includes('"method":"turn/start"')) void this.turn().finally(() => this.completeTurn());
    });
  }

  private override(key: string) {
    const prefix = `mcp_servers.${CONNECTOR_BRIDGE_SERVER}.${key}=`;
    return this.args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? "";
  }

  private async connect(): Promise<Client | null> {
    if (this.override("enabled") !== "true") return null;
    const pairs = [...this.override("env").matchAll(/(\w+)=("(?:[^"\\]|\\.)*")/g)];
    const client = new Client({ name: "synthetic-codex", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: JSON.parse(this.override("command")),
        args: JSON.parse(this.override("args")),
        env: Object.fromEntries(pairs.map(([, name, value]) => [name, JSON.parse(value ?? "")])),
        stderr: "ignore",
      }),
    );
    return client;
  }

  private async turn() {
    const client = await this.client.catch(() => null);
    const turn: Omit<Turn, "server"> = { tools: null, results: [] };
    this.turns.push(turn);
    if (!client) return;
    turn.tools = (await client.listTools()).tools;
    await this.script.think();
    for (const { name } of turn.tools.filter((t) => this.script.call.includes(t.description ?? ""))) {
      const item = {
        type: "mcpToolCall",
        id: randomUUID(),
        server: CONNECTOR_BRIDGE_SERVER,
        tool: name,
        arguments: this.script.input ?? {},
      };
      const report = (method: string, rest: Json) =>
        this.notify(method, { threadId: "thread-1", turnId: "turn-1", item: { ...item, ...rest } });
      report("item/started", { status: "inProgress" });
      const result = (await client.callTool({ name, arguments: this.script.input ?? {} })) as CallToolResult;
      turn.results.push(result);
      report("item/completed", { status: result.isError ? "failed" : "completed", result, error: null });
    }
  }

  /** What a sub-agent or a background job of this process could still do. */
  async callNow(name: string | undefined) {
    return (await this.client)?.callTool({ name: name ?? "", arguments: {} });
  }

  override kill(signal?: NodeJS.Signals) {
    void this.client.then((client) => client?.close()).catch(() => {});
    super.kill(signal);
  }
}

const textMessage = (text: string) => ({
  id: randomUUID(),
  role: "assistant",
  model: "claude-sonnet-5-5",
  content: [{ type: "text", text }],
});

/**
 * The address the device knows. A signed device proves itself to the workspace's public address, so that must be a port
 * known before the API starts. It also keeps every byte the device received: an API frame is not masked.
 */
class PublicAddress {
  readonly received: Buffer[] = [];
  target = 0;
  private readonly sockets = new Set<Socket>();
  private readonly server: Server = createServer((device) => {
    const api = connect(this.target, "127.0.0.1");
    api.on("data", (bytes) => this.received.push(bytes));
    for (const [socket, other] of [
      [device, api],
      [api, device],
    ] as const) {
      this.sockets.add(socket);
      socket.on("error", () => other.destroy());
      socket.on("close", () => this.sockets.delete(socket));
      socket.pipe(other);
    }
  });
  async listen() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
  wire = () => Buffer.concat(this.received).toString("utf8");
}

describe("a Work Zone session on a real daemon and a real API", () => {
  const address = new PublicAddress();
  const logs: string[] = [];
  const queries: SyntheticClaude[] = [];
  const appServers: SyntheticCodex[] = [];
  /** What the adapter gave to the daemon, before the daemon's own redaction. */
  const emitted: Array<{ sessionId: string; event: SessionEvent }> = [];
  const script: Script = {
    call: [WHOAMI],
    // Calls leave the ordered chain of events, so one that overtakes `prompt.started` answers `unavailable`. No model is
    // that fast.
    think: () =>
      eventually(async () => {
        const { rows } = await s.su.query(
          `select 1 from app.work_prompts p join app.work_sessions w on w.id = p.work_session_id
            where p.status = 'running' and w.status = 'running'`,
        );
        return rows.length > 0;
      }),
  };
  let s: ConnectorsStack;
  let ana: TestClient;
  let anaId: string;
  let server: Json;
  let home: string;
  let daemon: Daemon | undefined;
  let projectId: string;

  beforeAll(async () => {
    const origin = await address.listen();
    s = await startConnectorsStack({ env: { OCW_PUBLIC_API_URL: origin } });
    address.target = Number(new URL(s.stack.baseUrl).port);
    [ana, anaId] = await join(s, "ana@example.test", "Ana Prieto");
    // This stack's callback is not the fake's usual one, so the workspace registers itself.
    server = await registerConnector(s, { name: "CRM", oauthClient: undefined });
    await connectBridgeAccount(s, ana, server.id);
    // The device's owner has an account of the same service. It must never answer for Ana.
    await connectBridgeAccount(s, s.victor, server.id);

    // Short: the runtime's control socket lives below it, and its path has a hard limit.
    home = realpathSync(mkdtempSync(joinPath(tmpdir(), "ocw-ct-")));
    const profile = joinPath(home, "profile");
    testControlHost().install();
    const project = joinPath(home, "synthetic-project");
    mkdirSync(project);
    const authority = testDeviceSupervisor(origin);
    const name = "Service host";
    let approved: Promise<unknown> | undefined;
    const pairing = {
      home: profile,
      serverUrl: origin,
      authority,
      name,
      onReview: ({ userCode }: PairingReview) => {
        approved = approveTestDevice(s.victor, userCode, name);
        void approved.catch(() => {});
      },
      out() {},
      warn() {},
      sleep: async (ms: number) => {
        await approved;
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    };
    const { deviceId } = await pairByDeviceCode(pairing);
    const log = (level: string) => (message: string, meta?: unknown) =>
      void logs.push(`${level} ${message} ${meta === undefined ? "" : JSON.stringify(meta)}`);
    const logger = { info: log("info"), warn: log("warn"), debug: log("debug"), error: log("error") };
    const runtime = new ClaudeCodeRuntime({
      claudePath: joinPath(home, "synthetic-claude"),
      catalogCwd: joinPath(home, "catalog"),
      detect: async () => ({ id: "claude-code", installed: true, version: "2.1.332", loggedIn: true }),
      logger,
      queryFn: (params) => {
        const query = new SyntheticClaude(params, script);
        queries.push(query);
        return query;
      },
    });
    const codex = new CodexRuntime({
      codexPath: joinPath(home, "synthetic-codex"),
      detect: async () => ({ id: "codex", installed: true, version: "0.172.0", loggedIn: true }),
      logger,
      browserShim: {
        command: process.execPath,
        entry: [joinPath(import.meta.dirname, "../../local-runtime/bin/ocw-runtime")],
        home: profile,
      },
      spawnAppServer: ({ args }) => {
        const appServer = new SyntheticCodex(args ?? [], script);
        appServers.push(appServer);
        return appServer;
      },
    });
    for (const adapter of [runtime, codex]) {
      const launch = adapter.start.bind(adapter);
      adapter.start = (options, sink) =>
        launch(options, (event) => {
          emitted.push({ sessionId: options.sessionId, event });
          sink(event);
        });
    }
    daemon = await Daemon.create({
      home: profile,
      env: { CODEX_HOME: joinPath(home, "codex"), OCW_RUNTIME_HOST: "service" },
      authority,
      config: { serverUrl: origin, deviceId, deviceKeyRef: authority.context.reference },
      controlSocket: controlSocketPath(profile),
      runtimes: [runtime, codex],
      logger,
      link: { backoffMinMs: 50, backoffMaxMs: 100 },
    });
    const local = await daemon.registry.add(project);
    await daemon.start();
    projectId = await eventually(async () => {
      const { projects } = await ok(s.victor.request("GET", "/api/v1/projects"));
      return projects.find((p: Json) => p.name === local.name)?.id as string | undefined;
    });
    await shareDevice(s.victor, deviceId, anaId);
    for (const runtime of ["claude-code", "codex"] as const)
      await grantWorkHost(s.stack, s.victor, { deviceId, projectId, runtime, maxMode: "default" });
  }, 240_000);

  afterAll(async () => {
    await daemon?.stop();
    await address.close();
    await s?.stop();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  const detailOf = (id: string) => ok(ana.request("GET", `/api/v1/work-sessions/${id}`));
  const explain = async (what: string, id: string) =>
    new Error(`${what}\n${JSON.stringify(await detailOf(id), null, 1)}\n--- daemon ---\n${logs.join("\n")}`);
  const waitFor = (id: string, what: string, done: (detail: Json) => boolean) =>
    eventually(async () => {
      const detail = await detailOf(id);
      return done(detail) ? detail : undefined;
    }, 20_000).catch(async () => {
      throw await explain(what, id);
    });
  const completed = (id: string, promptId: string) =>
    waitFor(id, "the prompt never completed", (d) =>
      d.prompts.some((p: Json) => p.id === promptId && p.status === "completed"),
    );
  const start = async (body: Json = {}) =>
    (await ok(ana.request("POST", "/api/v1/work-sessions", { projectId, runtime: "claude-code", ...body })))
      .id as string;
  const send = async (id: string, body: string) =>
    (await ok((await workPromptIntent(ana, id, { body })).send())).id as string;
  /** The CLI process of the newest session: it is the last one that was launched with our prompt stream. */
  const cli = () => {
    const query = queries.findLast((q) => q.turns.length > 0);
    if (!query) throw new Error("Claude Code ran no turn");
    return query;
  };
  const textOf = (result: CallToolResult | undefined) =>
    (result?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
  const auditOf = async (promptId: string) =>
    (await auditRows(s, s.orgA, ["work_session.connector_call"])).filter(
      (row) => row.metadata.promptId === promptId,
    );
  const subjectOf = (row: Json) => String(row.account_label).split("@")[0] as string;

  async function privateStrings() {
    const accounts = [
      await connectionRow(s, anaId, server.id),
      await connectionRow(s, s.victorId, server.id),
    ];
    const bundles = [
      await bundleOf(s, s.orgA, anaId, server.id),
      await bundleOf(s, s.orgA, s.victorId, server.id),
    ];
    const strings: string[] = [
      server.id,
      server.url,
      new URL(s.fakeBase).host,
      ...accounts.flatMap((row) => [row?.id, row?.secret_id, row?.account_label]),
      ...bundles.flatMap((bundle) => [bundle?.accessToken, bundle?.refreshToken]),
    ];
    for (const value of strings) expect(value).toBeTruthy();
    return strings;
  }

  it("calls whoami with its author's account, audited as work_zone, with nothing private on the device", async () => {
    const id = await start();
    await waitFor(id, "the session never became idle", (d) => d.session.status === "idle");
    const before = (await fakeStats(s)).mcpCalls;
    const promptId = await send(id, "Who am I in the CRM?");
    const detail = await completed(id, promptId);

    // What the model saw, under the names the API minted.
    const turn = cli().turns.at(-1);
    expect(turn?.tools?.map((t) => t.description).sort()).toEqual(SEEN);
    // The one that changes something is not told apart as read-only: calling it asks Ana first (the last test).
    expect(turn?.tools?.find((t) => t.description === CREATE)?.annotations?.readOnlyHint).not.toBe(true);
    const whoami = turn?.tools?.find((t) => t.description === WHOAMI) as Tool;
    expect(whoami.annotations?.readOnlyHint).toBe(true);

    // The answer is the one the service gives to Ana's own token.
    const account = (await connectionRow(s, anaId, server.id)) as Json;
    const owners = (await connectionRow(s, s.victorId, server.id)) as Json;
    expect(subjectOf(account)).toMatch(/^sub_/);
    expect(turn?.results, logs.join("\n")).toHaveLength(1);
    const answer = turn?.results[0];
    expect(answer?.isError, textOf(answer)).toBe(false);
    expect(textOf(answer)).toContain(subjectOf(account));
    expect(textOf(answer)).not.toContain(subjectOf(owners));
    const stats = await fakeStats(s);
    expect(stats.mcpCalls).toBe(before + 1);
    const token = (await bundleOf(s, s.orgA, anaId, server.id))?.accessToken as string;
    expect(stats.accessTokenHashes).toContain(createHash("sha256").update(token).digest("hex"));

    // The evidence names the tool as the workspace knows it, not by the name this grant gave the model.
    const known = await s.su.query(
      "select openclaw_name name from app.mcp_server_tools where server_id = $1 and name = 'whoami'",
      [server.id],
    );
    expect(known.rows).toHaveLength(1);
    const rows = await auditOf(promptId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: anaId,
      resource_id: id,
      metadata: {
        surface: "work_zone",
        accountId: account.id,
        tool: known.rows[0].name,
        outcome: "ok",
        promptId,
      },
    });

    // The device names the row after the bridge, with the fixed label and nothing of the call.
    const sent = emitted.filter((e) => e.sessionId === id).map((e) => e.event);
    const toolRows = sent.filter((e) => e.type.startsWith("tool."));
    const toolUseId = expect.any(String);
    expect(toolRows).toEqual([
      { type: "tool.started", toolUseId, name: PREFIX + whoami.name, summary: "Connector" },
      { type: "tool.completed", toolUseId, ok: true, summary: expect.any(String) },
    ]);
    // Everyone who reads the session gets the API's fixed category: the minted name says which service was used, and that
    // is for each viewer's own route (ADR-0117 section 3). The web shows the API's own `connector.call` instead.
    const events = detail.events.map((e: Json) => e.event) as Json[];
    expect(events.filter((e) => e.type.startsWith("tool."))).toEqual([
      { type: "tool.started", toolUseId, name: "Connector", summary: "Tool started" },
      { type: "tool.completed", toolUseId, ok: true, summary: "Tool completed" },
    ]);
    for (const timeline of [sent, detail.events])
      expect(JSON.stringify(timeline)).not.toContain(subjectOf(account));

    // Every place on the device where something private could have stayed.
    const wire = address.wire();
    expect(wire).toContain('"type":"connector.result"');
    expect(wire).toContain(whoami.name);
    expect(logs.length).toBeGreaterThan(0);
    const places = {
      wire,
      logs: logs.join("\n"),
      tools: JSON.stringify(turn?.tools),
      "adapter's events": JSON.stringify(sent),
      timeline: JSON.stringify(detail.events),
      answer: JSON.stringify(turn?.results),
    };
    for (const secret of await privateStrings())
      for (const [place, text] of Object.entries(places))
        expect(text.includes(secret), `a private string is in the ${place}`).toBe(false);
    assertNoGlobalFetch(s);
  });

  it("offers the tools from the start of the process, and to the next prompt without registering them again", async () => {
    script.call = [ECHO_AUTH];
    const id = await start({ prompt: "What did the service receive?" });
    const first = await waitFor(id, "the first prompt never completed", (d) =>
      d.prompts.some((p: Json) => p.status === "completed"),
    );
    const claude = cli();
    expect(claude.params.options.mcpServers).toHaveProperty(CONNECTOR_BRIDGE_SERVER);
    expect(claude.turns).toHaveLength(1);
    // This tool answers with the Authorization header it got, so the token itself is in the service's answer.
    // The API takes it out before the device sees the answer.
    const echoed = claude.turns[0]?.results[0];
    expect(echoed?.isError, textOf(echoed)).toBe(false);
    expect(textOf(echoed)).toMatch(/redacted/i);
    expect(await auditOf(first.prompts[0].id)).toHaveLength(1);

    script.call = [WHOAMI];
    const next = await send(id, "And who am I?");
    await completed(id, next);
    // Another generation, the same tools: the CLI keeps the server it has, and it uses the new prompt's grant.
    expect(cli()).toBe(claude);
    expect(claude.turns).toHaveLength(2);
    expect(claude.turns[1]?.server).toBe(claude.turns[0]?.server);
    const account = (await connectionRow(s, anaId, server.id)) as Json;
    expect(textOf(claude.turns[1]?.results[0])).toContain(subjectOf(account));
    expect(await auditOf(next)).toHaveLength(1);

    // Between turns the tool is still listed and does nothing.
    const before = (await fakeStats(s)).mcpCalls;
    expect(await claude.callNow(claude.turns[1]?.tools?.find((t) => t.description === WHOAMI)?.name)).toEqual(
      {
        isError: true,
        content: [{ type: "text", text: CONNECTOR_STATUS_TEXT.unavailable }],
      },
    );
    expect((await fakeStats(s)).mcpCalls).toBe(before);

    const answers = JSON.stringify(claude.turns.map(({ tools, results }) => ({ tools, results })));
    for (const secret of await privateStrings())
      for (const text of [address.wire(), logs.join("\n"), answers, JSON.stringify(await detailOf(id))])
        expect(text.includes(secret), "a private string reached the device or the timeline").toBe(false);
  });

  it("gives Codex the same call through the shim's own process, for every prompt of its author", async () => {
    script.call = [WHOAMI];
    const id = await start({ runtime: "codex" });
    await waitFor(id, "the session never became idle", (d) => d.session.status === "idle");
    const first = await send(id, "Who am I in the CRM?");
    await completed(id, first);
    /** The process that ran the last turn. The workspace bridge (`ocw`) still starts another one for each prompt. */
    const codex = () => appServers.findLast((server) => server.turns.length > 0) as SyntheticCodex;
    const turn = codex().turns.at(-1);
    expect(turn?.tools?.map((t) => t.description).sort(), logs.join("\n")).toEqual(SEEN);
    const account = (await connectionRow(s, anaId, server.id)) as Json;
    expect(turn?.results).toHaveLength(1);
    expect(turn?.results[0]?.isError, textOf(turn?.results[0])).toBe(false);
    expect(textOf(turn?.results[0])).toContain(subjectOf(account));
    const [row, ...others] = await auditOf(first);
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      user_id: anaId,
      resource_id: id,
      metadata: { surface: "work_zone", accountId: account.id, outcome: "ok", promptId: first },
    });

    const next = await send(id, "And again?");
    await completed(id, next);
    expect(appServers.flatMap((server) => server.turns)).toHaveLength(2);
    expect(textOf(codex().turns.at(-1)?.results[0])).toContain(subjectOf(account));
    expect(await auditOf(next)).toHaveLength(1);

    // Between turns the process still has its capability, and it can do nothing with it.
    const whoami = turn?.tools?.find((t) => t.description === WHOAMI)?.name;
    const before = (await fakeStats(s)).mcpCalls;
    expect(await codex().callNow(whoami)).toMatchObject({
      isError: true,
      content: [{ type: "text", text: CONNECTOR_STATUS_TEXT.unavailable }],
    });
    expect((await fakeStats(s)).mcpCalls).toBe(before);

    const sent = emitted.filter((e) => e.sessionId === id).map((e) => e.event);
    expect(sent.filter((e) => e.type === "tool.started")).toEqual(
      [first, next].map(() => ({
        type: "tool.started",
        toolUseId: expect.any(String),
        name: `${PREFIX}${whoami}`,
        summary: "Connector",
      })),
    );
    const texts = [
      address.wire(),
      logs.join("\n"),
      JSON.stringify(appServers.map(({ args, turns }) => ({ args, turns }))),
      JSON.stringify([sent, await detailOf(id)]),
    ];
    for (const secret of await privateStrings())
      for (const text of texts)
        expect(text.includes(secret), "a private string reached the device or the timeline").toBe(false);
  });

  it.each(["claude-code", "codex"] as const)(
    "holds a change %s asks for until its author allows it, and runs it once",
    async (runtime) => {
      script.call = [CREATE];
      script.input = { title: "Synthetic record" };
      const id = await start({ runtime });
      await waitFor(id, "the session never became idle", (d) => d.session.status === "idle");
      const before = (await fakeStats(s)).mcpCalls;
      const promptId = await send(id, "Add the record");
      const approval = await eventually(
        async () =>
          (
            await s.su.query(
              `select a.id, a.action_hash, a.status from app.approval_requests a
                 join app.work_connector_calls c on c.id = a.resource_id
                where a.kind = 'work_connector.call' and c.prompt_id = $1`,
              [promptId],
            )
          ).rows[0] as Json | undefined,
      );
      expect(approval.status).toBe("pending");
      expect((await fakeStats(s)).mcpCalls).toBe(before);
      expect((await detailOf(id)).prompts.find((p: Json) => p.id === promptId).status).toBe("running");

      await ok(
        ana.request("POST", `/api/v1/approvals/${approval.id}/decision`, {
          outcome: "approved",
          actionHash: approval.action_hash,
        }),
      );
      await completed(id, promptId);
      expect((await fakeStats(s)).mcpCalls).toBe(before + 1);
      const turn =
        runtime === "codex"
          ? appServers.findLast((a) => a.turns.length > 0)?.turns.at(-1)
          : cli().turns.at(-1);
      expect(turn?.results).toHaveLength(1);
      expect(turn?.results[0]?.isError, textOf(turn?.results[0])).toBe(false);
      expect(await auditOf(promptId)).toMatchObject([
        { user_id: anaId, metadata: { outcome: "ok", approvalId: approval.id } },
      ]);
    },
  );
});
