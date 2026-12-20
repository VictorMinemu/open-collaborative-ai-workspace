import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  McpSdkServerConfigWithInstance,
  McpServerConfig,
  Options,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OCW_MCP_PROTOCOL, OcwMcpScope, type WorkspaceMcpCallFrame } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { AsyncQueue } from "../async-queue.js";
import { ClaudeCodeRuntime } from "../claude/claude-runtime.js";
import { ClaudeEventMapper } from "../claude/mapper.js";
import { SessionToolRelay } from "../session-tools/relay.js";
import { WorkspaceMcpRelay } from "./relay.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of clean.splice(0).reverse()) await close();
});
async function fixture(version: string | null = "2.1.332", collision = false, enabled = true) {
  const sessionId = randomUUID(),
    cwd = await mkdtemp(join(tmpdir(), "ocw-sdk-fixture-"));
  clean.push(() => rm(cwd, { recursive: true, force: true }));
  if (collision) await writeFile(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { ocw: {} } }));
  const calls: WorkspaceMcpCallFrame[] = [];
  const relay = new WorkspaceMcpRelay({
    send: (f) => {
      calls.push(f);
      return false;
    },
  });
  const session = new SessionToolRelay({ send: () => false, rootsFor: () => [cwd], ocwHome: cwd });
  const grant = () => {
    const id = randomUUID();
    relay.onPrompt(sessionId, id, {
      version: 1,
      protocol: OCW_MCP_PROTOCOL,
      generation: randomUUID(),
      scopes: OcwMcpScope.options.slice(),
    });
    relay.onTurnStarted(sessionId, id);
  };
  if (enabled) grant();
  session.onPrompt(sessionId, null, { rename: true, settle: false, namingRules: null });
  const updates: Record<string, McpServerConfig>[] = [];
  const options: Options[] = [];
  const out = new AsyncQueue<SDKMessage>();
  const runtime = new ClaudeCodeRuntime({
    claudePath: join(cwd, "synthetic"),
    catalogCwd: cwd,
    detect: async () => ({ id: "claude-code", version, installed: true, loggedIn: true }),
    queryFn: (params) => {
      options.push(params.options);
      return {
        interrupt: async () => undefined,
        close: () => out.close(),
        setModel: async () => {},
        setPermissionMode: async () => {},
        applyFlagSettings: async () => {},
        initializationResult: async () => ({ models: [] }),
        getContextUsage: async () => ({ maxTokens: 10000, model: "fixture" }),
        setMcpServers: async (servers) => {
          updates.push(servers);
        },
        mcpServerStatus: async () => [],
        [Symbol.asyncIterator]: () => out[Symbol.asyncIterator](),
      };
    },
  });
  clean.push(async () => {
    out.close();
    await runtime.stopAll();
    await relay.stop();
    await session.stop();
  });
  await runtime.start(
    {
      sessionId,
      cwd,
      permissionMode: "default",
      workspaceMcp: relay.forSession(sessionId),
      sessionTools: session.forSession(sessionId),
    },
    () => {},
  );
  return { cwd, grant, relay, runtime, sessionId, options: options[0]!, updates, calls };
}
async function sdk(config: unknown) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  const server = (config as McpSdkServerConfigWithInstance).instance;
  const client = new Client({ name: "fixture", version: "1.0.0" });
  await server.connect(s);
  await client.connect(c);
  clean.push(async () => {
    await client.close();
    await server.close();
  });
  return () => client.callTool({ name: "whoami", arguments: {} });
}
it("refreshes alongside the session server, invalidates stale callbacks and withdraws on a conflicting project alias", async () => {
  const f = await fixture();
  expect(Object.keys(f.options.mcpServers ?? {}).sort()).toEqual(["ocw", "ocw_session"]);
  const old = await sdk(f.options.mcpServers?.ocw);
  await old();
  expect(f.calls).toHaveLength(1);
  f.grant();
  await vi.waitFor(() => expect(f.updates.at(-1)?.ocw).toBeDefined());
  const next = await sdk(f.updates.at(-1)?.ocw);
  await old();
  await next();
  expect(f.calls).toHaveLength(2);
  await writeFile(join(f.cwd, ".mcp.json"), JSON.stringify({ mcpServers: { ocw: {} } }));
  f.grant();
  await vi.waitFor(() => expect(Object.keys(f.updates.at(-1) ?? {})).toEqual(["ocw_session"]));
  await next();
  expect(f.calls).toHaveLength(2);
});
it("does not register an unsupported, disabled or already shadowed alias", async () => {
  for (const f of [
    await fixture("2.1.330"),
    await fixture("2.1.332", true),
    await fixture("2.1.332", false, false),
  ]) {
    expect(f.options.mcpServers?.ocw).toBeUndefined();
    expect(f.options.mcpServers?.ocw_session).toBeDefined();
  }
});
it("withdraws from a live query on revoke and hides SDK data from tool events and raw fallback", async () => {
  const f = await fixture();
  f.relay.retire(f.sessionId);
  await vi.waitFor(() => expect(Object.keys(f.updates.at(-1) ?? {})).toEqual(["ocw_session"]));
  const mapper = new ClaudeEventMapper();
  const marker = "private-fixture-output";
  const map = (m: unknown) => mapper.map(m as SDKMessage);
  const events = [
    ...map({
      type: "assistant",
      message: {
        id: "m",
        content: [{ type: "tool_use", id: "u", name: "mcp__ocw__post", input: { body: marker } }],
      },
    }),
    ...map({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "u", is_error: true, content: marker }] },
    }),
    ...map({ type: "other", name: "mcp__ocw__post", output: marker }),
  ];
  expect(events).toContainEqual(expect.objectContaining({ type: "tool.started", name: "mcp__ocw__post" }));
  expect(events).toContainEqual(expect.objectContaining({ type: "tool.completed", ok: false }));
  expect(JSON.stringify(events)).not.toContain(marker);
});
