import { randomUUID } from "node:crypto";
import {
  CONNECTOR_BRIDGE_LIMITS,
  type ConnectorBridgeCapability,
  ConnectorCallFrame,
  ConnectorResultFrame,
  ConnectorRevokeFrame,
} from "@ocw/contracts";
import { deviceCommands } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  auditRows,
  bundleOf,
  type ConnectorsStack,
  connectOAuth,
  fakeStats,
  insertConnectorAccount,
  type Json,
  ok,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { eventually, type FakeDevice } from "../../testing-device";
import { bridgeToolName, catalogToolName } from "../../testing-work-connectors";
import { CLAUDE_CATALOG, connectWithProject, pairDevice, startSession } from "../../testing-workzone";
import {
  type ConnectorCallOutcome,
  type ConnectorCallService,
  createConnectorCallService,
  type WorkPromptPrincipal,
} from "../connectors";
import type { DeviceCommandRow, DeviceRef } from "../device";
import { createPermissionService } from "../organization";
import { requesterRules } from "./approval-hold";
import { responseOf, runWorkConnectorCall } from "./call";
import { mintConnectorGrant } from "./grant";
import { createWorkConnectorsModule, type DeviceConnectorsRelay } from "./index";

/**
 * Phase 07.42-05 (ADR-0117 §1 to §3): one physical link's connector relay and the calls it runs, over a real signed
 * device socket, a real session and the fake OAuth MCP server. Plan 06 gives the relay its own place in the device hub;
 * until then the workspace factory's place lends it the verified socket.
 */
const bridge: ConnectorBridgeCapability = { version: 1, runtimes: ["claude-code"] };
type Sent = ConnectorResultFrame | ConnectorRevokeFrame;
type Lease = { sessionId: string; promptId: string; generation: string };

let s: ConnectorsStack;
let device: FakeDevice;
let deviceId: string;
let projectId: string;
let server: Json;
let accountId: string;
let relay: DeviceConnectorsRelay;
let ref: DeviceRef;
let connectorCalls: ConnectorCallService;
let sent: Sent[] = [];
let execute: ((real: () => Promise<ConnectorCallOutcome>) => Promise<ConnectorCallOutcome>) | null = null;

beforeAll(async () => {
  s = await startConnectorsStack();
  const { core, workSession, deviceHub } = s.stack.built;
  const calls = createConnectorCallService(core);
  connectorCalls = {
    ...calls,
    execute: (p) => (execute ? execute(() => calls.execute(p)) : calls.execute(p)),
  };
  const { bridge: factory } = createWorkConnectorsModule(core, {
    sessions: workSession,
    connectorCalls,
    approvals: null,
    perms: createPermissionService(core),
  });
  deviceHub.setWorkspaceMcp((socket, hello, current) => {
    ref = socket;
    relay = factory(socket, { ...hello, connectorBridge: bridge }, current, (frame) => {
      sent.push(structuredClone(frame));
    });
    return {
      offer: () => null,
      grant: async () => undefined,
      dispatchWorkspaceMcp: () => {},
      capabilities: () => {},
      retire: () => {},
      close: () => relay.close(),
    };
  });
  const paired = await pairDevice(s.stack, s.victor, "Service host");
  deviceId = paired.deviceId;
  ({ device, projectId } = await connectWithProject(
    s.stack,
    s.victor,
    paired.token,
    { localId: randomUUID(), name: "Synthetic project" },
    { host: "service" },
  ));
  await s.su.query("update app.devices set runtime_catalog = $2::jsonb where id = $1", [
    deviceId,
    JSON.stringify([CLAUDE_CATALOG]),
  ]);
  server = await registerConnector(s, { name: "CRM" });
  expect((await connectOAuth(s, s.victor, server.id as string)).status).toBe(302);
  await s.su.query("delete from app.mcp_server_tools where server_id = $1", [server.id]);
  for (const [name, readOnly] of [
    ["whoami", true],
    ["create_record", false],
  ] as const)
    await s.su.query(
      `insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only, input_schema)
       values ($1, $2, $3, $4, $5, '{"type":"object"}'::jsonb)`,
      [s.orgA, server.id, name, `${server.safeName}__${name}`, readOnly],
    );
  await s.su.query("update app.mcp_servers set status = 'ready' where id = $1", [server.id]);
  accountId = (await s.su.query("select id from app.connector_accounts where server_id = $1", [server.id]))
    .rows[0].id;
});
afterEach(() => {
  execute = null;
  s.fake.setScenario({});
});
afterAll(async () => {
  await device?.close();
  await s?.stop();
});

/** A tool's name in a grant, and the one rules, approvals and the audit use. */
const tool = (name = "whoami") => bridgeToolName(server, name);
const logicalTool = (name = "whoami") => catalogToolName(server, name);
const until = (hold: () => boolean) => eventually(async () => hold());

async function commandOf(sessionId: string, kind: "prompt" | "session.start"): Promise<DeviceCommandRow> {
  const [row] = await s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
    tx
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.workSessionId, sessionId), eq(deviceCommands.kind, kind))),
  );
  if (!row) throw Error(`No ${kind} command`);
  return row as DeviceCommandRow;
}

/** A running prompt of Víctor's, before any connector grant. */
async function running() {
  const sessionId = await startSession(s.victor, device, projectId);
  const prompt = await ok(
    s.victor.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, { body: "Review this" }),
  );
  const promptId = prompt.id as string;
  const command = await device.command("prompt", sessionId);
  device.ack(command.id);
  device.event(sessionId, { type: "prompt.started", promptId });
  await eventually(
    async () =>
      (await s.su.query("select status from app.work_prompts where id = $1", [promptId])).rows[0]?.status ===
      "running",
  );
  return { sessionId, promptId, command: await commandOf(sessionId, "prompt") };
}

async function granted() {
  const turn = await running();
  sent = [];
  const grant = await relay.grant(turn.command);
  if (!grant) throw Error("No connector grant");
  const lease: Lease = { sessionId: turn.sessionId, promptId: turn.promptId, generation: grant.generation };
  return { ...turn, grant, lease };
}

function send(lease: Lease, name = tool(), args: Json = {}, requestId: string = randomUUID()) {
  void relay.dispatch(
    ConnectorCallFrame.parse({ type: "connector.call", ...lease, requestId, name, arguments: args }),
    Date.now(),
  );
  return requestId;
}
const answerTo = (requestId: string) =>
  sent.find((f): f is ConnectorResultFrame => f.type === "connector.result" && f.requestId === requestId);
async function call(lease: Lease, name = tool(), args: Json = {}) {
  const requestId = send(lease, name, args);
  await until(() => !!answerTo(requestId));
  return answerTo(requestId)?.response;
}
const calls = async () => (await fakeStats(s)).mcpCalls;
const audits = async (promptId: string) =>
  (await auditRows(s, s.orgA, ["work_session.connector_call"])).filter(
    (r) => r.metadata.promptId === promptId,
  );
const generationOf = async (sessionId: string) =>
  (await s.su.query("select connector_generation g from app.work_sessions where id = $1", [sessionId]))
    .rows[0].g as string | null;

describe("a granted call", () => {
  it("answers with the author's account, is audited once and puts nothing private on the wire", async () => {
    const { grant, lease, promptId, sessionId } = await granted();
    expect(grant.tools.map((t) => t.name)).toEqual([tool()]);
    expect(relay.offer(sessionId, "claude-code")).toEqual({ supported: true, current: { promptId, grant } });
    expect(relay.offer(sessionId, "codex")?.supported).toBe(false);
    const response = await call(lease);
    expect(response).toMatchObject({ status: "ok", isError: false, truncated: false });
    expect(JSON.stringify(response)).toContain("sub_");
    const rows = await audits(promptId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ resource_id: sessionId, user_id: s.victorId });
    expect(rows[0]?.metadata).toEqual({
      accountId,
      audience: "owner",
      surface: "work_zone",
      credential: "member",
      tool: logicalTool(),
      promptId,
      generation: lease.generation,
      outcome: "ok",
      code: null,
      durationMs: expect.any(Number),
    });
    const bundle = await bundleOf(s, s.orgA, s.victorId, server.id as string);
    const wire = JSON.stringify([grant, sent]);
    for (const secret of [bundle?.accessToken, bundle?.refreshToken, accountId, server.id, s.fakeBase]) {
      expect(secret).toBeTruthy();
      expect(wire).not.toContain(secret);
    }
    for (const frame of sent)
      expect(
        (frame.type === "connector.result" ? ConnectorResultFrame : ConnectorRevokeFrame).parse(frame),
      ).toEqual(frame);
  });

  it("runs one request id once", async () => {
    const { lease } = await granted();
    const before = await calls();
    const requestId = send(lease);
    send(lease, tool(), {}, requestId);
    await until(() => !!answerTo(requestId));
    expect(await calls()).toBe(before + 1);
    send(lease, tool(), {}, requestId);
    await call(lease);
    expect(await calls()).toBe(before + 2);
    expect(sent.filter((f) => f.type === "connector.result" && f.requestId === requestId)).toHaveLength(1);
  });

  it("removes the service's own address from an answer", async () => {
    const { lease } = await granted();
    execute = async () => ({
      kind: "answer",
      answer: { content: `See ${server.url} and https://crm.test/1`, truncated: true, isError: true },
      scopeRefused: false,
      sent: true,
      durationMs: 1,
    });
    expect(await call(lease)).toEqual({
      status: "ok",
      content: "See (link) and https://crm.test/1",
      truncated: true,
      isError: true,
    });
  });
});

describe("a call that does not run", () => {
  it("answers unavailable for a lease this link does not hold, without a request to the service", async () => {
    const { lease } = await granted();
    const other = await running();
    const before = await calls();
    for (const changed of [
      { generation: randomUUID() },
      { promptId: other.promptId },
      { sessionId: other.sessionId },
      { sessionId: randomUUID() },
    ])
      expect(await call({ ...lease, ...changed })).toEqual({ status: "unavailable" });
    expect(await calls()).toBe(before);
  });

  it("answers unavailable when the prompt no longer holds the session, whatever this process remembers", async () => {
    const { lease, promptId } = await granted();
    const before = await calls();
    await s.su.query("update app.work_sessions set connector_generation = $2 where id = $1", [
      lease.sessionId,
      randomUUID(),
    ]);
    expect(await call(lease)).toEqual({ status: "unavailable" });
    expect(await calls()).toBe(before);
    expect(await audits(promptId)).toEqual([]);
  });

  it("refuses a name outside the grant and everything the author may no longer use", async () => {
    const { lease, promptId } = await granted();
    const before = await calls();
    const refusal = async (off: string, on: string, id: unknown = server.id) => {
      await s.su.query(off, [id]);
      try {
        return await call(lease);
      } finally {
        await s.su.query(on, [id]);
      }
    };
    expect(await call(lease, "not_in_grant")).toEqual({ status: "invalid" });
    const servers = (set: string) => `update app.mcp_servers set ${set} where id = $1`;
    expect(await refusal(servers("org_enabled = false"), servers("org_enabled = true"))).toEqual({
      status: "denied",
    });
    const accounts = (set: string) => `update app.connector_accounts set ${set} where id = $1`;
    expect(
      await refusal(accounts("status = 'needs_reconnect'"), accounts("status = 'connected'"), accountId),
    ).toMatchObject({ status: "refused", code: "needs_reconnect" });
    // Its owner is someone else now: for the author there is no account.
    expect(
      await refusal(
        accounts(`owner_user_id = '${s.alexId}'`),
        accounts(`owner_user_id = '${s.victorId}'`),
        accountId,
      ),
    ).toMatchObject({ status: "refused", code: "not_connected" });
    expect(await calls()).toBe(before);
    expect(
      (await audits(promptId)).map((r) => [r.metadata.outcome, r.metadata.code, r.metadata.tool]),
    ).toEqual([
      ["refused", "invalid", null],
      ["refused", "denied", logicalTool()],
      ["refused", "needs_reconnect", logicalTool()],
      ["refused", "not_connected", logicalTool()],
    ]);
  });

  it("asks which account when the server's rule says so, with labels only", async () => {
    const { lease } = await granted();
    const second = await insertConnectorAccount(s.su, {
      organization_id: s.orgA,
      server_id: server.id as string,
      custody: "member",
      owner_user_id: s.victorId,
      label: "Second account",
      is_default: false,
    });
    await s.su.query("update app.mcp_servers set account_choice = 'ask' where id = $1", [server.id]);
    try {
      const response = await call(lease);
      expect(response).toMatchObject({ status: "refused", code: "account_choice_required" });
      expect(JSON.stringify(response)).toContain("Second account");
      expect(JSON.stringify(response)).not.toContain(second.id);
    } finally {
      await s.su.query("update app.mcp_servers set account_choice = 'default' where id = $1", [server.id]);
      await s.su.query("delete from app.connector_accounts where id = $1", [second.id]);
    }
  });

  it("explains a missing permission of the account", async () => {
    const { lease, promptId } = await granted();
    s.fake.setScenario({ insufficient_scope: true });
    const response = await call(lease);
    expect(response).toMatchObject({ status: "refused", code: "insufficient_scope" });
    expect((await audits(promptId))[0]?.metadata).toMatchObject({
      tool: logicalTool(),
      outcome: "refused",
      code: "insufficient_scope",
    });
  });

  it.each([
    ["whoami", { kind: "refused", reason: "not_connected" }, { status: "refused", code: "not_connected" }],
    [
      "whoami",
      { kind: "failed", code: "egress_refused", outcome: "blocked" },
      { status: "refused", code: "blocked" },
    ],
    [
      "whoami",
      { kind: "failed", code: "upstream_error", outcome: "error" },
      { status: "refused", code: "error" },
    ],
    ["whoami", { kind: "failed", code: "timeout", outcome: "error" }, { status: "refused", code: "error" }],
  ] as const)("maps %s ending as %o", async (name, outcome, expected) => {
    const { lease, promptId } = await granted();
    execute = async () => ({ ...outcome, sent: true, durationMs: 5 });
    const response = await call(lease, tool(name));
    expect(response).toMatchObject(expected);
    const [row, ...rest] = await audits(promptId);
    expect(rest).toEqual([]);
    expect(row?.metadata).toMatchObject({ accountId, durationMs: 5 });
    expect(row?.metadata.outcome).toBe(expected.status);
  });

  it("does not know how a change that timed out ended", () => {
    const timedOut = { kind: "failed", code: "timeout", outcome: "error", durationMs: 5 } as const;
    const response = (sent: boolean, readOnly: boolean) =>
      responseOf({ ...timedOut, sent }, { readOnly, address: null });
    expect(response(true, false)).toEqual({ status: "unknown" });
    expect(response(true, true)).toMatchObject({ status: "refused", code: "error" });
    expect(response(false, false)).toMatchObject({ status: "refused", code: "error" });
  });
});

/** A stored rule, removed after `run`. A personal one names its person. */
async function withRule<T>(rule: Json, run: () => Promise<T>): Promise<T> {
  const row: Json = {
    organization_id: s.orgA,
    tool_pattern: logicalTool(),
    mode: "always",
    approver_kind: "requester",
    ...rule,
  };
  const columns = Object.keys(row);
  const { rows } = await s.su.query(
    `insert into app.tool_approval_policies (${columns.join(", ")})
     values (${columns.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    Object.values(row),
  );
  try {
    return await run();
  } finally {
    await s.su.query("delete from app.tool_approval_policies where id = $1", [rows[0].id]);
  }
}
/** `whoami` starts to change things after it was granted. */
async function whileChanging<T>(run: () => Promise<T>): Promise<T> {
  const set = (readOnly: boolean) =>
    s.su.query("update app.mcp_server_tools set read_only = $2 where server_id = $1 and name = 'whoami'", [
      server.id,
      readOnly,
    ]);
  await set(false);
  try {
    return await run();
  } finally {
    await set(true);
  }
}
const taintOf = async (sessionId: string) =>
  (
    await s.su.query(
      "select mcp_tainted, tainted_at is not null as at from app.work_sessions where id = $1",
      [sessionId],
    )
  ).rows[0] as { mcp_tainted: boolean; at: boolean };

/** One prompt with another mode, bot or requester than the real one: what it is offered, and one call of `whoami`. */
async function actingAs(over: Partial<WorkPromptPrincipal>) {
  const { lease, promptId } = await granted();
  const { core } = s.stack.built;
  const deps = { calls: connectorCalls, perms: createPermissionService(core) };
  const principal: WorkPromptPrincipal = {
    kind: "work_prompt",
    organizationId: s.orgA,
    authorUserId: s.victorId,
    requesterUserId: s.victorId,
    sponsorAgentId: null,
    workSessionId: lease.sessionId,
    promptId,
    deviceId,
    generation: lease.generation,
    tainted: false,
    permissionMode: "default",
    ...over,
  };
  return {
    lease,
    promptId,
    offered: async () => {
      const rules = await requesterRules(core, principal);
      const minted = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
        mintConnectorGrant(tx, principal, deps, rules),
      );
      return minted.grant.tools.map((t) => t.name);
    },
    call: () =>
      runWorkConnectorCall(
        core,
        {
          ...deps,
          sessions: { ...s.stack.built.workSession, resolveConnectorPrincipal: async () => principal },
        },
        {
          device: ref,
          lease: { ...lease, requestId: randomUUID() },
          name: tool(),
          arguments: {},
          entries: new Map([
            [
              tool(),
              {
                serverId: server.id as string,
                toolName: "whoami",
                logicalTool: logicalTool(),
                readOnly: true,
                title: "whoami",
                prepare: (args: Json) => ({ arguments: args }),
              },
            ],
          ]),
          check: async () => {},
          holdPlace: () => () => {},
          signal: new AbortController().signal,
        },
      ),
  };
}

/** This module has no approval service, so nobody can be asked: approval.int.test.ts covers the calls that are. */
describe("a call that would need a person's approval, with nobody to ask", () => {
  it("is refused for a tool that changes something, and the tool is never offered", async () => {
    const { grant, lease, promptId } = await granted();
    expect(grant.tools.map((t) => t.name)).not.toContain(tool("create_record"));
    expect(await call(lease, tool("create_record"))).toEqual({ status: "invalid" });
    const before = await calls();
    expect(await whileChanging(() => call(lease))).toEqual({ status: "denied" });
    expect(await calls()).toBe(before);
    expect((await audits(promptId)).map((r) => [r.metadata.outcome, r.metadata.code])).toEqual([
      ["refused", "invalid"],
      ["refused", "approval_required"],
    ]);
  });

  it("is refused for a change in default mode", async () => {
    const p = await actingAs({ permissionMode: "default" });
    const before = await calls();
    await whileChanging(async () => {
      expect(await p.offered()).toEqual([]);
      expect(await p.call()).toEqual({ status: "denied" });
    });
    expect(await calls()).toBe(before);
    expect(await p.offered()).toEqual([tool()]);
  });

  it.each(["acceptEdits", "auto", "fullAccess"] as const)(
    "in %s mode is one that a rule asks for, and no other",
    async (permissionMode) => {
      const p = await actingAs({ permissionMode });
      await whileChanging(async () => {
        const before = await calls();
        await withRule({}, async () => {
          expect(await p.offered()).toEqual([tool("create_record")]);
          expect(await p.call()).toEqual({ status: "denied" });
        });
        expect(await calls()).toBe(before);
        // The mode asks for nothing itself, so without a rule there is nobody to wait for.
        expect(await p.offered()).toEqual([tool("create_record"), tool()]);
        expect(await p.call()).toMatchObject({ status: "ok" });
        expect(await calls()).toBe(before + 1);
      });
    },
  );

  it("says so when plan mode is what forbids the change, and still reads", async () => {
    const p = await actingAs({ permissionMode: "plan" });
    const before = await calls();
    await whileChanging(async () => {
      // Offered all the same: the runtime learns from the answer that the mode is the reason.
      expect(await p.offered()).toEqual([tool("create_record"), tool()]);
      expect(await p.call()).toMatchObject({ status: "refused", code: "plan_mode" });
    });
    expect(await calls()).toBe(before);
    expect(await p.call()).toMatchObject({ status: "ok" });
  });

  it("is refused when a rule of the organization, of the server or of the author asks", async () => {
    const { lease, command } = await granted();
    const before = await calls();
    for (const rule of [
      { approver_kind: "admins" },
      { tool_pattern: `${server.safeName}__*`, approver_kind: "admins" },
      { scope_user_id: s.victorId },
    ])
      await withRule(rule, async () => {
        expect(await call(lease)).toEqual({ status: "denied" });
      });
    expect(await calls()).toBe(before);
    // Another person's own rule is theirs alone.
    await withRule({ scope_user_id: s.samId }, async () => {
      expect(await call(lease)).toMatchObject({ status: "ok" });
    });
    await withRule({}, async () => {
      expect(await relay.grant(command)).toBeUndefined();
    });
  });

  it("follows a rule for after outside content from the first answer on", async () => {
    await withRule({ mode: "when_tainted" }, async () => {
      const { lease, command } = await granted();
      expect(await call(lease)).toMatchObject({ status: "ok" });
      const before = await calls();
      expect(await call(lease)).toEqual({ status: "denied" });
      expect(await calls()).toBe(before);
      expect(await relay.grant(command)).toBeUndefined();
    });
  });

  it("follows the own rule of the person who asked a bot, which the sponsor cannot read", async () => {
    const agent = await bot([logicalTool()]);
    const p = await actingAs({ sponsorAgentId: agent, requesterUserId: s.samId });
    // Without the rule, the sponsor's own account does not cover the person who asked.
    expect(await p.call()).toMatchObject({ status: "refused", code: "account_not_found" });
    await withRule({ scope_user_id: s.samId }, async () => {
      expect(await p.call()).toEqual({ status: "denied" });
    });
  });
});

/** An organization bot with these connector tools switched on. */
async function bot(tools: string[]): Promise<string> {
  const name = `scout${randomUUID().slice(0, 8)}`;
  const created = await ok(
    s.victor.request("POST", "/api/v1/agents", {
      name,
      username: name,
      instructions: "You help.",
      modelProvider: "mock",
      modelId: "mock-1",
    }),
  );
  for (const t of tools)
    await s.su.query(
      "insert into app.bot_tool_grants (organization_id, agent_id, source_kind, source_id, tool_name) values ($1, $2, 'mcp', $3, $4)",
      [s.orgA, created.id, server.id, t],
    );
  return created.id as string;
}

describe("a bot's prompt", () => {
  it("uses only the tools the bot itself has", async () => {
    const before = await calls();
    const without = await actingAs({ sponsorAgentId: await bot([]) });
    expect(await without.offered()).toEqual([]);
    expect(await without.call()).toEqual({ status: "denied" });
    expect(await calls()).toBe(before);
    const having = await actingAs({ sponsorAgentId: await bot([logicalTool()]) });
    expect(await having.offered()).toEqual([tool()]);
    expect(await having.call()).toMatchObject({ status: "ok" });
  });

  it("keeps a denial that names the bot and none of its people", async () => {
    const agent = await bot([logicalTool()]);
    const p = await actingAs({ sponsorAgentId: agent });
    const own = await actingAs({});
    expect(await p.offered()).toEqual([tool()]);
    await ok(
      s.victor.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: null,
        subjectKind: "agent",
        subjectId: agent,
        permission: "bot.tool.use",
        tool: logicalTool(),
        effect: "deny",
      }),
    );
    const before = await calls();
    expect(await p.offered()).toEqual([]);
    expect(await p.call()).toEqual({ status: "denied" });
    expect(await calls()).toBe(before);
    expect(await own.offered()).toEqual([tool()]);
    expect(await own.call()).toMatchObject({ status: "ok" });
  });

  it("is refused once the bot is switched off", async () => {
    const agent = await bot([logicalTool()]);
    const p = await actingAs({ sponsorAgentId: agent });
    await s.su.query("update app.agents set status = 'disabled' where id = $1", [agent]);
    expect(await p.offered()).toEqual([]);
    expect(await p.call()).toEqual({ status: "denied" });
  });
});

describe("outside content", () => {
  it("taints the session with the first answer, not with the offer or a refusal", async () => {
    const { lease, sessionId } = await granted();
    execute = async () => ({
      kind: "failed",
      code: "egress_refused",
      outcome: "blocked",
      sent: false,
      durationMs: 1,
    });
    await call(lease);
    expect(await taintOf(sessionId)).toEqual({ mcp_tainted: false, at: false });
    execute = async () => ({
      kind: "answer",
      answer: { content: "It failed", truncated: false, isError: true },
      scopeRefused: false,
      sent: true,
      durationMs: 1,
    });
    expect(await call(lease)).toMatchObject({ status: "ok", isError: true });
    expect(await taintOf(sessionId)).toEqual({ mcp_tainted: true, at: false });
  });

  it("marks a session a bot started as one that read outside content", async () => {
    const agent = await bot([logicalTool()]);
    const p = await actingAs({ sponsorAgentId: agent });
    await s.su.query("update app.work_sessions set started_by_agent_id = $2 where id = $1", [
      p.lease.sessionId,
      agent,
    ]);
    expect(await p.call()).toMatchObject({ status: "ok" });
    expect(await taintOf(p.lease.sessionId)).toEqual({ mcp_tainted: true, at: true });
  });

  it("gives out nothing when the session cannot be marked", async () => {
    const { lease, promptId, sessionId } = await granted();
    const before = await calls();
    await s.su.query(
      "alter table app.work_sessions add constraint no_taint check (not mcp_tainted) not valid",
    );
    try {
      expect(await call(lease)).toEqual({ status: "unknown" });
    } finally {
      await s.su.query("alter table app.work_sessions drop constraint no_taint");
    }
    expect(await calls()).toBe(before + 1);
    expect(await audits(promptId)).toEqual([]);
    expect(await taintOf(sessionId)).toEqual({ mcp_tainted: false, at: false });
  });
});

describe("the life of a lease", () => {
  it("shows a start's tools and accepts no call for them", async () => {
    const { sessionId, promptId } = await running();
    sent = [];
    const grant = await relay.grant(await commandOf(sessionId, "session.start"));
    expect(grant?.tools.map((t) => t.name)).toEqual([tool()]);
    expect(await generationOf(sessionId)).toBeNull();
    expect(relay.offer(sessionId, "claude-code")?.current).toBeNull();
    expect(await call({ sessionId, promptId, generation: grant?.generation ?? "" })).toEqual({
      status: "unavailable",
    });
    // The first prompt of the same author keeps the same tool set.
    const prompt = await relay.grant(await commandOf(sessionId, "prompt"));
    expect(prompt?.digest).toBe(grant?.digest);
    expect(prompt?.generation).not.toBe(grant?.generation);
  });

  it("replaces the generation at a new grant and says so to the device", async () => {
    const { command, lease } = await granted();
    const next = await relay.grant(command);
    expect(sent).toEqual([
      { type: "connector.revoke", sessionId: lease.sessionId, generation: lease.generation },
    ]);
    expect(await call(lease)).toEqual({ status: "unavailable" });
    expect(await call({ ...lease, generation: next?.generation ?? "" })).toMatchObject({ status: "ok" });
  });

  it("sends no tools and keeps no generation when the author has none", async () => {
    const { sessionId, command } = await running();
    await s.su.query("update app.mcp_servers set org_enabled = false where id = $1", [server.id]);
    try {
      expect(await relay.grant(command)).toBeUndefined();
      expect(await generationOf(sessionId)).toBeNull();
    } finally {
      await s.su.query("update app.mcp_servers set org_enabled = true where id = $1", [server.id]);
    }
  });

  it("retires with the prompt it was granted to, and an answer that comes later goes nowhere", async () => {
    const { lease, sessionId, promptId } = await granted();
    let release = () => {};
    let started = false;
    execute = async () => {
      started = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        kind: "answer",
        answer: { content: "late", truncated: false, isError: false },
        scopeRefused: false,
        sent: true,
        durationMs: 1,
      };
    };
    const requestId = send(lease);
    await until(() => started);
    relay.retire(sessionId, true, randomUUID());
    expect(await generationOf(sessionId)).toBe(lease.generation);
    relay.retire(sessionId, true, promptId);
    await until(() => sent.some((f) => f.type === "connector.revoke"));
    expect(await generationOf(sessionId)).toBeNull();
    release();
    // It ran, so it is audited, but the device no longer holds this turn.
    await eventually(async () => (await audits(promptId)).length === 1);
    expect(await call(lease)).toEqual({ status: "unavailable" });
    expect(answerTo(requestId)).toBeUndefined();
  });

  it("bounds the calls at one time, and the calls of one lease", async () => {
    const { lease, sessionId } = await granted();
    await s.su.query("begin");
    try {
      await s.su.query("select id from app.work_sessions where id = $1 for update", [sessionId]);
      const waiting = Array.from({ length: CONNECTOR_BRIDGE_LIMITS.inflight }, () => send(lease));
      expect(await call(lease)).toEqual({ status: "unavailable" });
      expect(waiting.some((id) => answerTo(id))).toBe(false);
      await s.su.query("rollback");
      await until(() => waiting.every((id) => answerTo(id)?.response.status === "ok"));
    } finally {
      await s.su.query("rollback");
    }
    for (let n = CONNECTOR_BRIDGE_LIMITS.inflight + 1; n < CONNECTOR_BRIDGE_LIMITS.leaseCalls; n++)
      expect(
        relay.dispatch(
          { type: "connector.call", ...lease, requestId: randomUUID(), name: "nope", arguments: {} },
          0,
        ),
      ).toBeUndefined();
    expect(await call(lease)).toEqual({ status: "unavailable" });
    await until(() => sent.some((f) => f.type === "connector.revoke"));
    expect(relay.offer(sessionId, "claude-code")?.current).toBeNull();
  });

  it("ends when the device stops announcing the bridge", async () => {
    const { lease, command } = await granted();
    relay.capabilities({ version: 1, runtimes: ["claude-code"] });
    expect(await call(lease)).toMatchObject({ status: "ok" });
    relay.capabilities(undefined);
    await until(() => sent.some((f) => f.type === "connector.revoke"));
    expect(await call(lease)).toEqual({ status: "unavailable" });
    expect(await relay.grant(command)).toBeUndefined();
    relay.capabilities(bridge);
    expect(await relay.grant(command)).toBeDefined();
  });

  it("ends with the link", async () => {
    const { lease, sessionId, command } = await granted();
    relay.close();
    await eventually(async () => (await generationOf(sessionId)) === null);
    send(lease);
    expect(relay.offer(sessionId, "claude-code")).toBeNull();
    expect(await relay.grant(command)).toBeUndefined();
    expect(sent).toEqual([]);
  });
});
