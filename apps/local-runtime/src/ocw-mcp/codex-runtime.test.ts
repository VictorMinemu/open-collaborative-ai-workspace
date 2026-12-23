import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OCW_MCP_PROTOCOL, OcwMcpScope, type SessionEvent } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime, codexShimFor } from "../codex/codex-runtime.js";
import { CodexEventMapper } from "../codex/mapper.js";
import { SessionToolRelay } from "../session-tools/relay.js";
import { WorkspaceMcpRelay } from "./relay.js";
import { WorkspaceShimRegistry } from "./shim-token.js";
import { ScriptedAppServer } from "./testing-app-server.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of clean.splice(0).reverse()) await close();
});
async function setup({
  collision = false,
  version = "0.172.0",
  resume = false,
  rollouts = null as Set<string> | null,
  config = '[mcp_servers."ocw"]\nenabled = true\n',
  folder = "",
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "ocw-stdio-spec-"));
  clean.push(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "project", folder),
    sessionId = randomUUID(),
    localId = `lp_${randomUUID()}`;
  await mkdir(join(home, "project", ".codex"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  if (collision) await writeFile(join(home, "project", ".codex", "config.toml"), config);
  const relay = new WorkspaceMcpRelay({ send: () => false });
  const registry = new WorkspaceShimRegistry(home, () => localId);
  const handle = registry.handle(sessionId, localId, relay.forSession(sessionId));
  const sessionTools = new SessionToolRelay({ send: () => false, rootsFor: () => [cwd], ocwHome: home });
  sessionTools.onPrompt(sessionId, null, { rename: true, namingRules: null, settle: true });
  const servers: ScriptedAppServer[] = [];
  const runtime = new CodexRuntime({
    codexPath: join(home, "synthetic"),
    browserShim: codexShimFor(home),
    detect: async () => ({ id: "codex", installed: true, loggedIn: true, version }),
    spawnAppServer: ({ args }) => {
      const s = new ScriptedAppServer(args ?? []);
      s.rollouts = rollouts;
      s.startedThreadId = `thread-${servers.length + 1}`;
      servers.push(s);
      return s;
    },
  });
  clean.push(async () => {
    await runtime.stopAll();
    await registry.stop();
    await relay.stop();
    await sessionTools.stop();
  });
  function grant() {
    const promptId = randomUUID();
    relay.onPrompt(sessionId, promptId, {
      version: 1,
      generation: randomUUID(),
      protocol: OCW_MCP_PROTOCOL,
      scopes: OcwMcpScope.options.slice(),
    });
    relay.onTurnStarted(sessionId, promptId);
    return promptId;
  }
  grant();
  const events: SessionEvent[] = [];
  await runtime.start(
    {
      sessionId,
      cwd,
      workspaceMcp: handle,
      sessionTools: sessionTools.forSession(sessionId),
      permissionMode: "default",
      ...(resume ? { resumeRuntimeSessionId: "thread-1" } : {}),
    },
    (e) => events.push(e),
  );
  return { sessionId, relay, grant, runtime, servers, events };
}
function capability(server: ScriptedAppServer) {
  const env = server.args.find((a) => a.startsWith("mcp_servers.ocw.env="));
  const match = env?.match(/OCW_WORKSPACE_TOKEN_FILE=("[^"]+")/);
  if (!match) throw Error("Workspace server is absent");
  return JSON.parse(match[1]!) as string;
}
it("attaches the fixed CLI with no raw capability and rotates before the next turn or reattachment", async () => {
  const { sessionId, runtime, grant, relay, servers } = await setup({ resume: true });
  const first = servers[0]!,
    old = capability(first);
  expect(first.received.some((m) => m.method === "thread/resume")).toBe(true);
  const token = (await readFile(old, "utf8")).trim();
  expect(first.args.join(" ").includes(token)).toBe(false);
  expect(first.args.some((a) => a.includes('"workspace-mcp"'))).toBe(true);
  expect(first.args.some((a) => a.includes('"session-mcp"'))).toBe(true);
  expect(first.args.some((a) => a === 'mcp_servers.ocw.default_tools_approval_mode="approve"')).toBe(false);
  const p = grant();
  await runtime.prompt(sessionId, { promptId: p, text: "synthetic" });
  await vi.waitFor(() => expect(servers[1]?.received.some((m) => m.method === "turn/start")).toBe(true));
  expect(await lstat(old).catch(() => null)).toBeNull();
  const second = capability(servers[1]!);
  expect(second === old).toBe(false);
  servers[1]!.completeTurn();
  relay.retire(sessionId);
  await vi.waitFor(async () => expect(await lstat(second).catch(() => null)).toBeNull());
  await runtime.prompt(sessionId, { promptId: randomUUID(), text: "another" });
  await vi.waitFor(() => expect(servers[2]?.received.some((m) => m.method === "turn/start")).toBe(true));
  expect(servers[2]!.args.some((a) => a.startsWith("mcp_servers.ocw.command"))).toBe(false);
  servers[2]!.completeTurn();
});
it("does not install the shim on unsupported CLIs or conflicting project settings", async () => {
  for (const { servers } of [await setup({ collision: true }), await setup({ version: "0.171.0" })]) {
    expect(servers[0]!.args.some((a) => a.includes('"workspace-mcp"'))).toBe(false);
    expect(servers[0]!.args.some((a) => a.includes('"session-mcp"'))).toBe(true);
  }
});
it.each([
  ["in a parent folder of the session's", { folder: "packages/app" }],
  ["behind a hex escape", { config: '[mcp_servers."\\x6fcw"]\nenabled = true\n' }],
  ["under an escaped table", { config: '["mcp_server\\u0073".ocw]\nenabled = true\n' }],
])("finds the name in a project's settings %s", async (_, options) => {
  const { servers } = await setup({ collision: true, ...options });
  expect(servers[0]!.args.some((a) => a.includes('"workspace-mcp"'))).toBe(false);
});
it("reserves the name in a form Codex can load: a server without a transport stops the app-server", async () => {
  const reserved = async (options: Parameters<typeof setup>[0]) =>
    (await setup(options)).servers[0]!.args.filter(
      (a) => a.startsWith("mcp_servers.ocw") && !/_/.test(a.slice(12)),
    );
  expect(await reserved({ version: "0.171.0" })).toEqual([
    'mcp_servers.ocw={enabled=false,command="ocw-disabled"}',
  ]);
  // Codex refuses a command beside the address that the project gave.
  const config = '[mcp_servers.ocw]\nurl = "https://x.test/mcp"\n';
  expect(await reserved({ collision: true, config })).toEqual(["mcp_servers.ocw.enabled=false"]);
});
it("retires a child capability on stop and removes raw MCP arguments, outputs and errors", async () => {
  const { servers, runtime, sessionId } = await setup();
  const file = capability(servers[0]!);
  await runtime.stop(sessionId);
  expect(await lstat(file).catch(() => null)).toBeNull();
  const mapper = new CodexEventMapper();
  const marker = "private-fixture-output";
  const item = {
    type: "mcpToolCall",
    server: "ocw",
    tool: "read",
    id: "u",
    arguments: { query: marker },
    error: null,
    status: "completed",
    result: { content: [{ type: "text", text: marker }] },
  };
  const events = ["item/started", "item/completed", "custom/unknown"].flatMap((method) =>
    mapper.map({ method, params: { item } }),
  );
  expect(events).toContainEqual(expect.objectContaining({ type: "tool.started", name: "mcp__ocw__read" }));
  expect(events).toContainEqual(expect.objectContaining({ type: "tool.completed", ok: true }));
  expect(JSON.stringify(events)).not.toContain(marker);
});
it("a workspace change before the first turn restarts on a fresh thread, never a resume of a turnless one", async () => {
  // Codex writes a thread's rollout with its first turn: resuming a thread that never ran one fails.
  const rollouts = new Set<string>();
  const { sessionId, runtime, grant, servers, events } = await setup({ rollouts });
  expect(servers[0]!.received.map((m) => m.method)).toContain("thread/start");
  const p = grant(); // a new workspace generation reaches the session after its thread/start
  await runtime.prompt(sessionId, { promptId: p, text: "first" });
  await vi.waitFor(() => expect(servers[1]?.received.some((m) => m.method === "turn/start")).toBe(true));
  expect(servers[0]!.killed).toContain("SIGTERM");
  expect(servers[1]!.received.map((m) => m.method)).not.toContain("thread/resume");
  expect(servers[1]!.received.find((m) => m.method === "turn/start")?.params?.threadId).toBe("thread-2");
  // The new thread is reported like a start, so a later resume names it.
  expect(events.filter((e) => e.type === "session.started")).toEqual([
    expect.objectContaining({ runtimeSessionId: "thread-1" }),
    expect.objectContaining({ runtimeSessionId: "thread-2" }),
  ]);
  expect(events.some((e) => e.type === "session.error")).toBe(false);
  servers[1]!.completeTurn();
  await vi.waitFor(() =>
    expect(events).toContainEqual(expect.objectContaining({ type: "prompt.completed", promptId: p })),
  );
  expect(events.find((e) => e.type === "prompt.completed" && e.promptId === p)).not.toHaveProperty("isError");
  // Once a turn ran, the thread has a rollout and a later restart resumes it (A-02).
  await runtime.prompt(sessionId, { promptId: grant(), text: "second" });
  await vi.waitFor(() => expect(servers[2]?.received.some((m) => m.method === "turn/start")).toBe(true));
  expect(servers[2]!.received.find((m) => m.method === "thread/resume")?.params?.threadId).toBe("thread-2");
  expect(servers[2]!.received.map((m) => m.method)).not.toContain("thread/start");
  servers[2]!.completeTurn();
});
