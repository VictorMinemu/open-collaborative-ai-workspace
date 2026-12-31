import { randomUUID } from "node:crypto";
import {
  CONNECT_LIMITS,
  connectModelSentence,
  connectText,
  ExternalMcpScope,
  OCW_MCP_PROTOCOL,
  type OcwMcpResponse,
  OcwMcpScope,
  WORKSPACE_ONLY_MCP_SCOPES,
  WorkSessionDetail,
  WorkspaceMcpGrant,
  WorkspaceMcpResultFrame,
} from "@ocw/contracts";
import { deviceCommands } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ConnectFixture, seedSharedZendesk, startConnectFixture } from "../../testing-connect";
import { assertNoGlobalFetch, connectOAuth, type Json, ok } from "../../testing-connectors";
import { eventually, type FakeDevice } from "../../testing-device";
import {
  type BridgeHost,
  type BridgeLease,
  bridgeHost,
  CLAUDE_BRIDGE,
  completeBridgePrompt,
  type HostOptions,
  startBridgePrompt,
} from "../../testing-work-connectors";
import { fixtureMcp, mcpFixture } from "../../testing-workspace-mcp";
import { setAudience, startSession } from "../../testing-workzone";
import { applyRegistryRows } from "../connectors/registry-mirror";
import type { McpAuthority } from "./dispatch";

/**
 * 07.42-15 (ADR-0117 §6; D-04, CC-23): the `ocw` tools `connect` and `connections` over a real signed Device Link. They
 * start 07.41's pipelines as the prompt's author, and only a daemon that announces the connector bridge hears of them.
 *
 * Víctor (admin) owns the device. Ana and Ben, standard members, may work on it. Eve is in organization B.
 */

const [CONNECT, MANAGE] = WORKSPACE_ONLY_MCP_SCOPES;
const done = (name: string, summary: string) => ({ name, status: "ok", result: { state: "done", summary } });

async function ocw(
  device: FakeDevice,
  lease: BridgeLease,
  name: string,
  args: Json = {},
): Promise<OcwMcpResponse> {
  const requestId = randomUUID();
  device.send({ type: "workspace.mcp.call", ...lease, requestId, call: { name, arguments: args } });
  const frame = await device.next((f) => f.type === "workspace.mcp.result" && f.requestId === requestId);
  return WorkspaceMcpResultFrame.parse(frame).response;
}

describe("who is offered them", () => {
  const setup = mcpFixture(undefined, { connectorBridge: CLAUDE_BRIDGE });

  type Lease = Awaited<ReturnType<ReturnType<typeof setup>["open"]>>;
  const scopesOf = async (lease: Lease) => {
    const { f, ref } = setup();
    const { core, workSession } = f.stack.built;
    return core.db.withTenant({ organizationId: f.orgA, userId: null }, async (tx) => {
      const principal = await workSession.resolveMcpPrincipal(tx, ref, lease);
      return principal?.scopes ?? null;
    });
  };
  const statusFor = async (client: ReturnType<typeof setup>["f"]["sam"], sessionId: string) =>
    WorkSessionDetail.parse((await client.request("GET", `/api/v1/work-sessions/${sessionId}`)).body)
      .workspaceMcpStatus;
  /** Refused by the service, with nothing about them in `whoami`, and left out of a new grant for the same prompt. */
  const refused = async (lease: Lease) => {
    const { f, ref } = setup();
    const { core, workSession, workspaceMcp } = f.stack.built;
    const call = (name: string, args: Json = {}) =>
      workspaceMcp.dispatch(
        {
          organizationId: f.orgA,
          userId: f.samId,
          resolve: (tx) => workSession.resolveMcpPrincipal(tx, ref, lease),
          retain: async () => true,
        },
        { name, arguments: args },
        { protocol: OCW_MCP_PROTOCOL },
      );
    expect(await call("connect", { service: "Notion" })).toEqual({ status: "denied" });
    expect(await call("connections", { action: "list", service: "Notion" })).toEqual({ status: "denied" });
    const me = await call("whoami");
    expect(me).toMatchObject({ status: "ok", result: { memberId: f.samId } });
    expect(JSON.stringify(me)).not.toContain("connectors:");
    const grant = await core.db.withTenant({ organizationId: f.orgA, userId: null }, async (tx) => {
      const [command] = await tx
        .select()
        .from(deviceCommands)
        .where(and(eq(deviceCommands.workSessionId, lease.sessionId), eq(deviceCommands.kind, "prompt")));
      if (!command) throw new Error("no prompt command");
      const payload = { promptId: lease.promptId };
      return workSession.grantMcpCommand(
        tx,
        ref,
        { ...command, payload },
        fixtureMcp,
        workspaceMcp.supported,
      );
    });
    expect(grant?.scopes).toContain("identity:read");
    expect(JSON.stringify(grant)).not.toContain("connectors:");
  };

  it("the prompt's author, who alone sees them in the session's tools", async () => {
    const { f, open, device } = setup();
    const lease = await open();
    expect(await statusFor(f.sam, lease.sessionId)).toEqual({
      status: "available",
      operations: OcwMcpScope.options,
    });
    expect(await statusFor(f.victor, lease.sessionId)).toEqual({ status: "unavailable" });
    expect(await ocw(device, lease, "whoami")).toMatchObject({
      status: "ok",
      result: { memberId: f.samId, operations: OcwMcpScope.options },
    });
  });

  it("the author still, after the session read outside content", async () => {
    const { f, open } = setup();
    const lease = await open();
    await f.su.query("update app.work_sessions set mcp_tainted = true where id = $1", [lease.sessionId]);
    const status = await statusFor(f.sam, lease.sessionId);
    if (status?.status !== "available") throw new Error("no tools");
    expect(status.operations).toEqual(expect.arrayContaining([CONNECT, MANAGE]));
    expect(status.operations).not.toContain("chat:post");
  });

  it("nobody in plan mode", async () => {
    const { f, open } = setup();
    const lease = await open();
    await f.su.query("update app.work_prompts set permission_mode = 'plan' where id = $1", [lease.promptId]);
    expect(await scopesOf(lease)).toEqual(ExternalMcpScope.options);
    expect(await statusFor(f.sam, lease.sessionId)).toEqual({
      status: "available",
      operations: ExternalMcpScope.options,
    });
    await refused(lease);
  });

  it("nobody on a prompt a bot wrote", async () => {
    const { f, sponsored } = setup();
    const lease = await sponsored();
    const scopes = await scopesOf(lease);
    expect(scopes).toContain("identity:read");
    for (const scope of WORKSPACE_ONLY_MCP_SCOPES) expect(scopes).not.toContain(scope);
    const status = await statusFor(f.sam, lease.sessionId);
    expect(status).toMatchObject({ status: "available" });
    expect(JSON.stringify(status)).not.toContain("connectors:");
    await refused(lease);
  });

  it("nobody on a prompt a bot proposed", async () => {
    const { f, open } = setup();
    const lease = await open();
    await f.su.query("update app.work_prompts set proposed_by_agent_id = $2 where id = $1", [
      lease.promptId,
      f.keeperId,
    ]);
    expect(await scopesOf(lease)).toEqual(ExternalMcpScope.options);
    await refused(lease);
  });
});

describe("calling them", () => {
  let f: ConnectFixture;
  let host: BridgeHost;
  let notion: Json;
  const devices: FakeDevice[] = [];
  const q = async (text: string, values: unknown[] = []) => (await f.s.su.query(text, values)).rows as Json[];
  const requests = () => q("select * from app.connect_requests order by created_at");

  const hostOf = async (options: HostOptions, owner = f.s.victor, users = [f.anaId, f.benId]) => {
    const opened = await bridgeHost(f.s, owner, users, { workspaceMcp: fixtureMcp, ...options });
    devices.push(opened.device);
    return opened;
  };
  const grantOf = (payload: Json) => WorkspaceMcpGrant.parse(payload.workspaceMcp);
  async function prompt(author = f.ana, on = host, sessionId?: string): Promise<BridgeLease> {
    const started = await startBridgePrompt(f.s, on, author, sessionId);
    const { generation } = grantOf(started.payload);
    return { sessionId: started.sessionId, promptId: started.promptId, generation };
  }
  const connect = (lease: BridgeLease, args: Json) => ocw(host.device, lease, "connect", args);
  const connections = (lease: BridgeLease, args: Json) => ocw(host.device, lease, "connections", args);
  const cardEvents = async (sessionId: string) =>
    (
      await q(
        "select payload->'event'->>'cardId' as id from app.stream_events where stream_id = $1 and payload->'event'->>'type' = 'connector.card' order by seq",
        [`ws:${sessionId}`],
      )
    ).map((r) => r.id);
  async function cardOf(answer: Promise<OcwMcpResponse>): Promise<Json> {
    const response = await answer;
    expect(response).toMatchObject({ status: "ok", result: { state: "pending" } });
    const { result } = response as { result: Json };
    expect(Object.keys(result).sort()).toEqual(["cardId", "state"]);
    const [row] = await q("select * from app.connect_requests where id = $1", [result.cardId]);
    return row as Json;
  }
  /** Lets `then` finish before the service answers the API's first question about how people sign in. */
  function whilePreviewing(then: () => Promise<unknown>) {
    const { fake } = f.s;
    const { handle } = fake;
    let ran = 0;
    fake.handle = (req, res, url) => {
      if (ran++ > 0) return handle(req, res, url);
      void then().then(() => handle(req, res, url));
      return true;
    };
    return {
      ran: () => ran > 0,
      stop: () => {
        fake.handle = handle;
      },
    };
  }
  /** The device's own authority for `lease`, to call the service with a signal of this test's. */
  function authorityOf(lease: BridgeLease, change: { promptId?: string } = {}): McpAuthority {
    const { workSession } = f.s.stack.built;
    const device = { deviceId: host.deviceId, organizationId: f.s.orgA, ownerUserId: f.s.victorId };
    return {
      organizationId: f.s.orgA,
      userId: f.anaId,
      resolve: async (tx) => {
        const p = await workSession.resolveMcpPrincipal(tx, device, lease);
        return p?.source.kind === "device" ? { ...p, source: { ...p.source, ...change } } : p;
      },
      retain: async () => true,
    };
  }
  const dispatch = (authority: McpAuthority, args: Json, signal?: AbortSignal) =>
    f.s.stack.built.workspaceMcp.dispatch(
      authority,
      { name: "connect", arguments: args },
      { protocol: OCW_MCP_PROTOCOL, ...(signal ? { signal } : {}) },
    );

  beforeAll(async () => {
    f = await startConnectFixture();
    notion = await f.registerService("Notion");
    await f.registerService("Trello");
    await seedSharedZendesk(f, { label: "soporte@", audience: { kind: "company" } });
    host = await hostOf({});
  }, 240_000);
  beforeEach(async () => {
    await q("delete from app.connect_requests");
    await q("delete from app.connect_work_calls");
  });
  afterEach(() => {
    assertNoGlobalFetch(f.s);
    f.s.fake.setScenario({});
  });
  afterAll(async () => {
    await Promise.all(devices.map((d) => d.close()));
    await f?.stop();
  });

  describe("a daemon from before the bridge", () => {
    it("never reads their names: not in a grant, not in an answer", async () => {
      const old = await hostOf({ bridge: null });
      const started = await startBridgePrompt(f.s, old, f.ana);
      const grant = grantOf(started.payload);
      expect(grant.scopes).toEqual(ExternalMcpScope.options);
      const lease = { ...started, generation: grant.generation };
      const { sessionId, promptId, generation } = lease;
      const of = { sessionId, promptId, generation };
      expect(await ocw(old.device, of, "whoami")).toMatchObject({
        status: "ok",
        result: { memberId: f.anaId, operations: ExternalMcpScope.options },
      });
      expect(await ocw(old.device, of, "connect", { service: "Notion" })).toEqual({ status: "denied" });
      expect(old.frames.length).toBeGreaterThan(3);
      for (const scope of WORKSPACE_ONLY_MCP_SCOPES) expect(old.frames.join("\n")).not.toContain(scope);
      expect(await requests()).toEqual([]);
    });
  });

  it("a plan-mode session's prompt is granted the other tools only", async () => {
    const id = await startSession(f.ana, host.device, host.projectId, { permissionMode: "plan" });
    const { payload } = await startBridgePrompt(f.s, host, f.ana, id);
    expect(grantOf(payload).scopes).toEqual(ExternalMcpScope.options);
  });

  it("connect posts the author's card in the session and answers its id only", async () => {
    const lease = await prompt();
    const row = await cardOf(connect(lease, { service: "Notion" }));
    expect(row).toMatchObject({
      asker_user_id: f.anaId,
      work_session_id: lease.sessionId,
      prompt_id: lease.promptId,
      turn_event_id: null,
      widget: "sign_in",
      state: "idle",
      audience: { kind: "owner" },
    });
    expect(await requests()).toHaveLength(1);
    expect(await cardEvents(lease.sessionId)).toEqual([row.id]);
    const audit = await q(
      "select actor_id, result, metadata from app.audit_events where action = 'workspace_mcp.call' and session_id = $1",
      [lease.sessionId],
    );
    expect(audit).toEqual([
      {
        actor_id: f.anaId,
        result: "success",
        metadata: { operation: "connect", scope: CONNECT, status: "ok" },
      },
    ]);
  });

  it("another author's prompt in the same session is theirs, never the creator's or the device owner's", async () => {
    const anas = await prompt();
    await setAudience(f.ana, anas.sessionId, { kind: "people", userIds: [f.benId] });
    await completeBridgePrompt(f.s, host, anas);
    const bens = await prompt(f.ben, host, anas.sessionId);
    const row = await cardOf(connect(bens, { service: "Notion" }));
    expect(row).toMatchObject({ asker_user_id: f.benId, prompt_id: bens.promptId });
  });

  it("the same ask from the same prompt is the same card", async () => {
    const lease = await prompt();
    const first = await cardOf(connect(lease, { service: "Notion" }));
    expect((await cardOf(connect(lease, { service: "notion" }))).id).toBe(first.id);
    expect(await requests()).toHaveLength(1);
    expect(await cardEvents(lease.sessionId)).toEqual([first.id]);
  });

  it("a cut call ends at once, whatever the service does, and the next one finds its card", async () => {
    const lease = await prompt();
    const cut = new AbortController();
    let answer = () => {};
    const slow = whilePreviewing(() => new Promise<void>((resolve) => (answer = resolve)));
    try {
      const call = dispatch(authorityOf(lease), { service: "Notion" }, cut.signal);
      await eventually(async () => slow.ran());
      cut.abort();
      expect(await call).toEqual({ status: "unavailable" });
      expect(await requests()).toEqual([]);
      answer();
      await eventually(async () => (await requests()).length === 1);
      const row = await cardOf(connect(lease, { service: "Notion" }));
      expect(await requests()).toMatchObject([{ id: row.id }]);
    } finally {
      answer();
      slow.stop();
    }
  });

  it("a prompt that turns to plan mode meanwhile is refused", async () => {
    const lease = await prompt();
    const slow = whilePreviewing(() =>
      q("update app.work_prompts set permission_mode = 'plan' where id = $1", [lease.promptId]),
    );
    try {
      expect(await dispatch(authorityOf(lease), { service: "Notion" })).toEqual({ status: "denied" });
      expect(slow.ran()).toBe(true);
    } finally {
      slow.stop();
    }
  });

  it("a prompt the pipeline no longer finds running is a refusal in words, with its own audit row", async () => {
    const lease = await prompt();
    const promptId = randomUUID();
    expect(await dispatch(authorityOf(lease, { promptId }), { service: "Notion" })).toEqual(
      done("connect", connectModelSentence("en", "not_in_turn", { service: "Notion" })),
    );
    expect(await requests()).toEqual([]);
    expect(
      await q(
        `select actor_id, user_id, session_id, device_id, resource_type, resource_id, result, metadata
           from app.audit_events where action = 'connector.connect_requested' and metadata->>'promptId' = $1`,
        [promptId],
      ),
    ).toEqual([
      {
        actor_id: f.anaId,
        user_id: f.anaId,
        session_id: lease.sessionId,
        device_id: host.deviceId,
        resource_type: "connect_request",
        resource_id: promptId,
        result: "denied",
        metadata: { promptId, requestId: null, outcome: "not_in_turn" },
      },
    ]);
  });

  it("a service with one address per customer asks for the company's name in words, then goes on", async () => {
    const client = await f.s.stack.built.core.db.pool.connect();
    try {
      const counts = { upserted: 0, removed: 0, hidden: 0, skipped: 0 };
      const row = {
        name: "io.github.fake/tenantly",
        version: "1.0.0",
        title: "Tenantly",
        description: null,
        website_url: null,
        remote_type: "streamable_http",
        remote_url_template: "https://{workspace}.tpl.test/mcp",
        url_variables: { workspace: { isRequired: true } },
        header_inputs: [{ name: "X-Tenant-Key", isSecret: true }],
        status: "active",
        updated_at_registry: "2026-12-10T09:00:00Z",
        search_text: "io.github.fake/tenantly tenantly",
      } as Parameters<typeof applyRegistryRows>[1][number];
      await applyRegistryRows(client, [row], counts);
      expect(counts.upserted).toBe(1);
    } finally {
      client.release();
    }
    const lease = await prompt();
    expect(await connect(lease, { service: "Tenantly" })).toEqual(
      done("connect", connectModelSentence("en", "needs_workspace", { service: "Tenantly" })),
    );
    expect(await cardOf(connect(lease, { service: "Tenantly", workspace: "acme" }))).toMatchObject({
      widget: "choice",
    });
  });

  describe("with an account of her own", () => {
    beforeAll(async () => {
      expect((await connectOAuth(f.s, f.ana, notion.id)).status).toBe(302);
      await q(
        "update app.connector_accounts set label = 'ana@private.test', label_key = 'ana@private.test' where server_id = $1 and owner_user_id = $2",
        [notion.id, f.anaId],
      );
    });

    it("connect says it is connected, and a list names each account and who uses it", async () => {
      const lease = await prompt();
      expect(await connect(lease, { service: "Notion" })).toEqual(
        done(
          "connect",
          `${connectModelSentence("en", "already_connected", { service: "Notion" })}\n- ana@private.test · their own`,
        ),
      );
      expect(await connections(lease, { action: "list", service: "notion" })).toEqual(
        done("connections", "Here is who can use Notion.\n- ana@private.test · only you"),
      );
      expect(await connections(lease, { action: "list", service: "Zendesk" })).toEqual(
        done("connections", "Here is who can use Zendesk.\n- soporte@ · the whole company"),
      );
      expect(await requests()).toEqual([]);
    });

    it("nobody reads the list in the session's timeline, not even when the device sends it along", async () => {
      const lease = await prompt();
      await setAudience(f.ana, lease.sessionId, { kind: "people", userIds: [f.benId] });
      const answer = await connections(lease, { action: "list", service: "Notion" });
      const output = JSON.stringify(answer);
      expect(output).toContain("ana@private.test");
      const toolUseId = "toolu_list";
      host.device.event(lease.sessionId, {
        type: "tool.started",
        toolUseId,
        name: "mcp__ocw__connections",
        summary: output,
      });
      host.device.event(lease.sessionId, {
        type: "tool.completed",
        toolUseId,
        ok: true,
        summary: output,
        output,
      });
      host.device.event(lease.sessionId, { type: "runtime.raw", rawType: "workspace", data: { output } });
      const events = () =>
        q("select payload from app.stream_events where stream_id = $1", [`ws:${lease.sessionId}`]);
      await eventually(async () => JSON.stringify(await events()).includes("runtime.raw"));
      const seen = JSON.stringify(await events());
      expect(seen).toContain("tool.completed");
      expect(seen).not.toContain("private.test");
      for (const reader of [f.ana, f.ben]) {
        for (const path of ["", "/transcript"]) {
          const read = await ok(reader.request("GET", `/api/v1/work-sessions/${lease.sessionId}${path}`));
          expect(JSON.stringify(read)).not.toContain("private.test");
        }
      }
    });

    it("a change posts a confirm card and changes nothing", async () => {
      const lease = await prompt();
      const row = await cardOf(connections(lease, { action: "disconnect", service: "Notion" }));
      expect(row).toMatchObject({ intent: "connections", widget: "confirm", asker_user_id: f.anaId });
      expect(
        await q("select count(*)::int as n from app.connector_accounts where label = $1", [
          "ana@private.test",
        ]),
      ).toEqual([{ n: 1 }]);
      const admins = await prompt(f.s.victor);
      const grant = { action: "grant", service: "Zendesk", for: { kind: "people", names: ["Ana Ruiz"] } };
      expect(await connections(admins, grant)).toEqual(
        done("connections", connectModelSentence("en", "nothing_to_change", { service: "Zendesk" })),
      );
    });
  });

  it("every refusal of the pipeline is its own sentence", async () => {
    const lease = await prompt();
    const key = `sk-proj-${"a1B2c3D4e5F6".repeat(4)}`;
    const typed = await connect(lease, { service: key });
    expect(typed).toEqual(done("connect", connectModelSentence("en", "key_in_chat")));
    expect(await connect(lease, { service: "Trello", for: { kind: "teams", names: ["Nadie"] } })).toEqual(
      done("connect", connectText("en", "model_name_not_found", { name: "Nadie" })),
    );
    expect(await connect(lease, { service: "Trello", for: { kind: "bot", name: "Ghost" } })).toEqual(
      done("connect", connectText("en", "model_bot_not_found", { name: "Ghost" })),
    );
    expect(await connections(lease, { action: "disconnect", service: "Zendesk" })).toEqual(
      done("connections", connectModelSentence("en", "not_allowed")),
    );
    for (let i = 0; i < CONNECT_LIMITS.connectPerTurn; i++)
      expect(await connect(lease, { service: "/Users/ana/notes" })).toEqual(
        done("connect", "I couldn't find a service called that service."),
      );
    expect(await connect(lease, { service: "Trello" })).toEqual(
      done("connect", connectModelSentence("en", "limit_reached")),
    );
    expect(await requests()).toEqual([]);
  });

  it("after outside content she connects for herself, and shares with nobody", async () => {
    const lease = await prompt();
    await q("update app.work_sessions set mcp_tainted = true where id = $1", [lease.sessionId]);
    const outside = connectModelSentence("en", "outside_content");
    for (const words of [
      { kind: "teams", names: ["Soporte"] },
      { kind: "bot", name: "Nova" },
    ]) {
      expect(await connect(lease, { service: "Trello", for: words })).toEqual(done("connect", outside));
      expect(await connections(lease, { action: "grant", service: "Zendesk", for: words })).toEqual(
        done("connections", outside),
      );
    }
    expect(await cardOf(connect(lease, { service: "Trello" }))).toMatchObject({
      tainted: true,
      audience: { kind: "owner" },
    });
  });

  it("a bot named as the audience follows the rule of a person's chat turn", async () => {
    const lease = await prompt(f.s.victor);
    const row = await cardOf(connect(lease, { service: "Notion", for: { kind: "bot", name: "Soporte" } }));
    expect(row.audience).toEqual({ kind: "bot", agentId: f.soporteId });
  });

  it("nothing but the contract's words is read", async () => {
    const lease = await prompt();
    for (const extra of [
      { url: "https://evil.test/mcp" },
      { organizationId: f.s.orgB },
      { userId: f.benId },
      { workspace: "evil.test/mcp" },
      { language: "es" },
    ])
      expect(await dispatch(authorityOf(lease), { service: "Notion", ...extra })).toEqual({
        status: "invalid",
      });
    expect(await requests()).toEqual([]);
  });

  it("another organization's device reaches nothing with this prompt's lease", async () => {
    const lease = await prompt();
    const eves = await hostOf({}, f.s.eve, []);
    eves.device.send({
      type: "workspace.mcp.call",
      ...lease,
      requestId: randomUUID(),
      call: { name: "connect", arguments: { service: "Notion" } },
    });
    expect(await ocw(host.device, lease, "whoami")).toMatchObject({ status: "ok" });
    expect(eves.device.frames.filter((m) => m.type === "workspace.mcp.result")).toEqual([]);
    expect(await requests()).toEqual([]);
  });
});
