import { createHash, randomUUID } from "node:crypto";
import { ADVANCED_CALL_REFUSALS, BUILTIN_TOOLS } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { finishFixtureTurns } from "../../../testing";
import {
  ADVANCED_CELL_TOKEN,
  type AdvancedStack,
  completeHostedSignIn,
  saveComposioKey,
  startAdvancedStack,
} from "../../../testing-advanced";
import { startFakeModel } from "../../../testing-ai";
import { assertNoGlobalFetch, fails, type Json, ok } from "../../../testing-connectors";
import { eventually } from "../../../testing-device";
import {
  bridgeHost,
  bridgeToolName,
  callBridgeTool,
  completeBridgePrompt,
  grantOf,
  startBridgePrompt,
} from "../../../testing-work-connectors";
import { consentAccount } from "../../tool-approval/eligibility";
import { SESSION_PREFIX } from "../providers/composio";
import { createAdvancedJobs } from "./jobs";
import { ensureProviderServer } from "./servers";

function absent(surface: string, value: unknown, canaries: string[]) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of canaries) {
    for (const form of [
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret).toString("base64url"),
      Buffer.from(secret).toString("base64").replace(/=+$/, ""),
    ]) {
      if (text?.includes(form)) throw Error(`Credential or session URL in ${surface}`);
    }
  }
}

/** Read each table once. Identify a leak by column, without printing the offending value. */
async function scanDatabase(s: AdvancedStack, canaries: string[]) {
  const columns = await s.su.query<{ table_schema: string; table_name: string; columns: string[] }>(`
  select c.table_schema,c.table_name,array_agg(c.column_name::text) as columns
  from information_schema.columns c join information_schema.tables t using(table_schema,table_name)
  where (c.table_schema in ('app','auth') or (c.table_schema='pgboss' and c.table_name='job'))
   and t.table_type='BASE TABLE' and c.data_type in ('text','character varying','json','jsonb','ARRAY')
  group by c.table_schema,c.table_name`);
  const names = columns.rows.map((c) => `${c.table_schema}.${c.table_name}`);
  expect(names).toEqual(
    expect.arrayContaining([
      "app.messages",
      "app.message_cards",
      "app.audit_events",
      "app.stream_events",
      "pgboss.job",
    ]),
  );
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  for (const { table_schema, table_name, columns: cols } of columns.rows) {
    const table = `${quote(table_schema)}.${quote(table_name)}`;
    const rows = await s.su.query(`select ${cols.map(quote).join(",")} from ${table}`);
    for (const row of rows.rows)
      for (const [column, value] of Object.entries(row)) absent(`${table}.${column}`, value, canaries);
  }
}

async function scanRedis(s: AdvancedStack, keys: string[], expectSession: boolean) {
  const redis = s.stack.built.core.bus.pub;
  const { sessionUrls } = s.fakeComposio.state();
  const all = [...keys, ...sessionUrls];
  let cached = false;
  for await (const batch of redis.scanIterator({ COUNT: 200 })) {
    for (const name of batch) {
      absent("Redis key", name, all);
      const type = await redis.type(name);
      if (type === "none") continue;
      if (name.startsWith(`${SESSION_PREFIX}${s.orgA}:`)) {
        cached = true;
        const value = await redis.get(name);
        absent("session cache", value, keys);
        const session = JSON.parse(value ?? "null");
        expect(Object.keys(session).sort()).toEqual(["sessionId", "url"]);
        expect(sessionUrls.includes(session.url)).toBe(true);
        expect(session.url.endsWith(`/${session.sessionId}`)).toBe(true);
        const ttl = await redis.ttl(name);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(21600);
        expect((await s.browser.fetch(session.url)).status).toBe(401);
        continue;
      }
      let value: unknown;
      switch (type) {
        case "string":
          value = await redis.get(name);
          break;
        case "hash":
          value = await redis.hGetAll(name);
          break;
        case "list":
          value = await redis.lRange(name, 0, -1);
          break;
        case "set":
          value = await redis.sMembers(name);
          break;
        case "zset":
          value = await redis.zRange(name, 0, -1);
          break;
        case "stream":
          value = await redis.xRange(name, "-", "+");
          break;
        default:
          throw Error(`unread Redis type ${type}`);
      }
      absent(`Redis ${type}`, value, all);
    }
  }
  expect(cached).toBe(expectSession);
}

it.each(["Settings", "chat", "legacy"])(
  "%s keeps project keys and provider sessions out of storage, model, cell, logs, and Device Link",
  async (entry) => {
    const model = await startFakeModel();
    const s = await startAdvancedStack({
      logLevel: "debug",
      env: { OCW_AI_MOCK_BASE_URL: `${model.baseUrl}/v1` },
    }).catch(async (error) => {
      await model.stop();
      throw error;
    });
    const { core } = s.stack.built;
    const key = randomUUID(),
      replacement = randomUUID(),
      rejected = randomUUID();
    const keys = [key, replacement, rejected];
    s.fakeComposio.control({ validKeys: [key] });
    const responses: string[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const res = await inner(input, init);
      if ((input instanceof Request ? input.url : String(input)).startsWith(s.stack.baseUrl))
        responses.push(JSON.stringify([...res.headers]), await res.clone().text());
      return res;
    });
    async function cell(path: string, body?: unknown, status = 200): Promise<Json> {
      const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${ADVANCED_CELL_TOKEN}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const result = (await res.json()) as Json;
      expect(res.status, `${path} ${result.error?.code ?? ""}`).toBe(status);
      return result;
    }
    try {
      const admin = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
      const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
      await s.su.query("update app.agents set status='ready' where id=any($1)", [
        [admin.agent.id, nova.agent.id],
      ]);
      async function turn(agentId: string, dm: string, body: string) {
        await finishFixtureTurns(s.stack, s.su, dm);
        const msg = await ok(s.sam.request("POST", `/api/v1/conversations/${dm}/messages`, { body }));
        const { rows } = await s.su.query(
          "select payload from app.stream_events where stream_id=$1 and type='agent.mention.v1' and payload->'message'->>'id'=$2 and payload->'agent'->>'id'=$3",
          [`cell:${s.orgA}`, msg.id, agentId],
        );
        expect(rows.length).toBe(1);
        return { eventId: rows[0].payload.eventId, agentId };
      }
      async function fromChat() {
        const ev = await turn(nova.agent.id, nova.dmId, "Connect Gmail");
        expect(
          (await s.su.query("select tools from app.agent_turns where event_id=$1", [ev.eventId])).rows[0]
            .tools,
        ).toContain(BUILTIN_TOOLS.connect);
        const ask = await cell("/connect", { ...ev, service: "Gmail", for: { kind: "me" }, language: "en" });
        expect(ask.outcome).toBe("card_posted");
        const wait = (
          await s.su.query(
            "select * from app.advanced_connection_waiters where user_id=$1 and toolkit='gmail'",
            [s.samId],
          )
        ).rows[0];
        expect(wait?.status).toBe("waiting");
        const jobs = createAdvancedJobs(core);
        await jobs.notifyAdmins({ organizationId: s.orgA, requestId: wait.request_id });
        const adminCard = (
          await s.su.query(
            "select message_id from app.advanced_connection_admin_cards where request_id=$1 and admin_user_id=$2",
            [wait.request_id, s.victorId],
          )
        ).rows[0];
        expect(adminCard?.message_id).toBeTruthy();
        await ok(s.victor.request("GET", `/api/v1/cards/${adminCard.message_id}`));
        await ok(saveComposioKey(s, key));
        await jobs.wake({ organizationId: s.orgA, userId: s.samId, waiterId: wait.id });
        const row = (
          await s.su.query("select * from app.connect_requests where id=$1", [wait.connect_request_id])
        ).rows[0];
        expect(row.widget).toBe("sign_in");
        return ok(
          s.sam.request("POST", `/api/v1/connect/${row.id}/sign-in`, { actionHash: row.action_hash }),
        );
      }
      async function fromSettings() {
        await ok(saveComposioKey(s, key));
        const id = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
          ensureProviderServer(tx, core, { toolkit: "gmail", name: "Gmail", actorUserId: s.victorId }),
        );
        return ok(s.sam.request("POST", `/api/v1/connectors/${id}/advanced/sign-in`, {}));
      }
      const started = await (entry === "chat" ? fromChat() : fromSettings());
      expect((await completeHostedSignIn(s, started.authorizeUrl)).status).toBe(302);
      const server = (
        await s.su.query(
          "select id,name,safe_name as \"safeName\",status from app.mcp_servers where provider_toolkit='gmail'",
        )
      ).rows[0];
      expect(server.status).toBe("ready");
      const read = server.safeName + "__GMAIL_FETCH_EMAILS";
      const write = server.safeName + "__GMAIL_SEND_EMAIL";
      if (entry === "legacy") {
        // The previous "All" action persisted every selectable tool except the blocked send.
        await s.su.query(
          "insert into app.bot_tool_grants (organization_id,agent_id,source_kind,source_id,tool_name,created_by) values ($1,$2,'mcp',$3,$4,$5)",
          [s.orgA, nova.agent.id, server.id, read, s.samId],
        );
      }
      const tool = "GMAIL_FETCH_EMAILS";
      // Both entry points work in the owner's private chat with their personal assistant.
      const personal = await turn(nova.agent.id, nova.dmId, "Send mail");
      const delivered = (
        await s.su.query("select tools from app.agent_turns where event_id=$1", [personal.eventId])
      ).rows[0].tools;
      expect(delivered).toEqual(expect.arrayContaining([read, write]));
      {
        expect(delivered).toEqual(expect.arrayContaining(["ocw_connector_list", "ocw_connector_call"]));
        const list = await cell("/connectors/list", personal);
        const current = list.connectors.find((c: Json) => c.connector === server.safeName);
        expect(current?.tools.map((t: Json) => t.name)).toContain(tool);
        expect(current?.tools.map((t: Json) => t.name)).toContain("GMAIL_SEND_EMAIL");
        const send = { connector: server.safeName, tool: "GMAIL_SEND_EMAIL", arguments: {} };
        // Catalog discovery alone does not require a second confirmation. A real
        // connector result is outside content and the next write still needs review.
        expect((await cell("/connectors/call", { ...personal, ...send })).isError).toBe(false);
        const pending = await cell("/connectors/call", { ...personal, ...send }, 409);
        expect(pending.error.code).toBe("approval_required");
        const approval = (
          await s.su.query("select card_message_id,action_hash from app.approval_requests where id=$1", [
            pending.error.details.approval.id,
          ])
        ).rows[0];
        await ok(
          s.sam.request("POST", `/api/v1/cards/${approval.card_message_id}/decision`, {
            outcome: "approved",
            actionHash: approval.action_hash,
          }),
        );
        const replay = (
          await s.su.query(
            "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2",
            [`cell:${s.orgA}`, approval.card_message_id],
          )
        ).rows[0].payload;
        expect(replay.cardAction.grant.tool).toBe(write);
        expect(
          (await cell("/connectors/call", { ...personal, eventId: replay.eventId, ...send })).isError,
        ).toBe(false);
        expect(
          (await cell("/connectors/call", { ...personal, connector: server.safeName, tool, arguments: {} }))
            .isError,
        ).toBe(false);
        const endpoint = "/api/v1/agents/" + nova.agent.id + "/capabilities";
        const view = await ok(s.sam.request("GET", endpoint));
        expect(view.tools).toContainEqual(
          expect.objectContaining({ tool: read, granted: true, effective: true }),
        );
        expect(view.tools).toContainEqual(
          expect.objectContaining({ tool: write, granted: true, effective: true }),
        );
        const retained = [{ sourceKind: "mcp", sourceId: server.id, tool: read }];
        const all = [...retained, { sourceKind: "mcp", sourceId: server.id, tool: write }];
        await ok(s.sam.request("PATCH", endpoint, { tools: all }));
        const reduced = await ok(s.sam.request("PATCH", endpoint, { tools: retained }));
        expect(reduced.tools).toContainEqual(
          expect.objectContaining({ tool: write, granted: false, effective: false, reason: null }),
        );
        const disabled = await cell("/connectors/call", { ...personal, ...send }, 409);
        expect(disabled.error.code).toBe("policy_changed");
        const restored = await ok(s.sam.request("PATCH", endpoint, { tools: all }));
        expect(restored.tools).toContainEqual(
          expect.objectContaining({ tool: write, granted: true, effective: true }),
        );
        expect(
          (await s.su.query("select tool_name from app.bot_tool_grants where agent_id=$1", [nova.agent.id]))
            .rows,
        ).toEqual(entry === "legacy" ? [{ tool_name: read }] : []);
        await ok(s.sam.request("PATCH", endpoint, { tools: [] }));
        const later = await turn(nova.agent.id, nova.dmId, "Check my mail again");
        expect(
          (await s.su.query("select tools from app.agent_turns where event_id=$1", [later.eventId])).rows[0]
            .tools,
        ).not.toContain(read);
        const noMail = await cell("/connectors/call", { ...later, ...send }, 409);
        expect(noMail.error.code).toBe("not_in_turn");
      }
      // Neither an account linked to Nova nor a Settings sign-in grants a second bot implicit access.
      const second = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Second" }));
      await s.su.query("update app.agents set status='ready' where id=$1", [second.agent.id]);
      const other = await turn(second.agent.id, second.dmId, "Check my mail");
      const otherTools = (
        await s.su.query("select tools from app.agent_turns where event_id=$1", [other.eventId])
      ).rows[0].tools;
      expect(otherTools).not.toContain(read);
      expect(otherTools).not.toContain(write);
      const bot = await ok(
        s.victor.request("POST", "/api/v1/agents", {
          name: "Scout",
          username: "scout",
          instructions: "You are Scout.",
          modelProvider: "mock",
          modelId: "mock-1",
        }),
      );
      const dm = await ok(
        s.sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: bot.id }] }),
      );
      await ok(
        s.victor.request("PATCH", `/api/v1/agents/${bot.id}/capabilities`, {
          tools: [read, write].map((tool) => ({ sourceKind: "mcp", sourceId: server.id, tool })),
        }),
      );
      const botCall = async () =>
        cell("/connectors/call", {
          ...(await turn(bot.id, dm.id, "Read messages")),
          connector: server.safeName,
          tool,
          arguments: {},
        });
      const member = (
        await s.su.query(
          "select id,connected_at from app.connector_accounts where server_id=$1 and owner_user_id=$2",
          [server.id, s.samId],
        )
      ).rows[0];
      const binding = await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
        consentAccount(
          tx,
          { agentId: bot.id, userId: s.samId, serverId: server.id, connectionId: member.id },
          "provider_hosted",
        ),
      );
      expect(binding).toEqual([member.id, "provider", new Date(member.connected_at).toISOString()]);
      expect((await botCall()).isError).toBe(false);
      const sendTurn = await turn(bot.id, dm.id, "Send mail");
      const pending = await cell(
        "/connectors/call",
        {
          ...sendTurn,
          connector: server.safeName,
          tool: "GMAIL_SEND_EMAIL",
          arguments: {},
        },
        409,
      );
      expect(pending.error.code).toBe("approval_required");
      await cell("/cell");
      const host = await bridgeHost(s, s.victor, [s.samId]);
      try {
        const { lease } = grantOf(await startBridgePrompt(s, host, s.sam));
        const result = await callBridgeTool(host.device, lease, bridgeToolName(server, tool));
        expect(result).toMatchObject({ status: "ok", isError: false });
        await completeBridgePrompt(s, host, lease);
      } finally {
        await host.device.close();
      }
      await ok(
        s.sam.request("POST", "/api/v1/ai-chats", {
          clientMessageId: randomUUID(),
          body: "Review messages",
          model: { backend: "mock", provider: "mock", modelId: "mock-1" },
        }),
        201,
      );
      await eventually(async () => model.requests().length > 0);
      await scanRedis(s, keys, true);
      await fails(saveComposioKey(s, rejected), 422, "key_rejected");
      expect((await botCall()).isError).toBe(false);
      s.fakeComposio.control({ validKeys: [replacement] });
      await ok(saveComposioKey(s, replacement));
      await scanRedis(s, keys, false);
      expect((await botCall()).isError).toBe(false);
      await scanRedis(s, keys, true);
      const state = async () => (await ok(s.victor.request("GET", "/api/v1/connectors/advanced"))).state;
      for (const mode of ["plan_limit", "rate_limited", "down", "invalid_key"] as const) {
        s.fakeComposio.control({ mode });
        const before = s.fakeComposio.state().hits["GET /tool_router/session/:id"] ?? 0;
        const answer = await botCall();
        const reason = {
          plan_limit: "advanced_plan_limit",
          rate_limited: "advanced_busy",
          down: "advanced_unreachable",
          invalid_key: "advanced_needs_key",
        } as const;
        expect(answer.content).toBe(ADVANCED_CALL_REFUSALS[reason[mode]]);
        expect(s.fakeComposio.state().hits["GET /tool_router/session/:id"]).toBe(
          before + (mode === "rate_limited" ? 2 : 1),
        );
        expect(await state()).toBe(mode === "invalid_key" ? "needs_key" : "on");
      }
      const before = s.fakeComposio.state().hits;
      expect((await botCall()).content).toBe(ADVANCED_CALL_REFUSALS.advanced_needs_key);
      expect(
        (
          await s.su.query(
            "select count(*)::int n from app.audit_events where action='connections.advanced_key_failed'",
          )
        ).rows[0].n,
      ).toBe(1);
      await ok(s.victor.request("DELETE", "/api/v1/connectors/advanced"), 204);
      expect((await botCall()).content).toBe(ADVANCED_CALL_REFUSALS.advanced_off);
      expect(s.fakeComposio.state().hits).toEqual(before);
      await scanRedis(s, keys, false);
      s.fakeComposio.control({ mode: "ok" });
      await ok(saveComposioKey(s, replacement));
      expect((await botCall()).isError).toBe(false);
      await fails(s.alex.request("DELETE", `/api/v1/connector-accounts/${member.id}`), 404);
      await ok(s.sam.request("DELETE", `/api/v1/connector-accounts/${member.id}`));
      expect(s.fakeComposio.state().hits["DELETE /connected_accounts/:id"]).toBe(1);
      await scanRedis(s, keys, false);
      const observed = s.fakeComposio.state();
      expect(observed.keyOutsideHeader).toBe(false);
      expect(observed.sessionUrls.length).toBeGreaterThanOrEqual(2);
      for (const k of keys) expect(observed.keysSeen).toContain(createHash("sha256").update(k).digest("hex"));
      const canaries = [...keys, ...observed.sessionUrls];
      absent("provider requests", observed, keys);
      absent("model input", model.requests(), canaries);
      absent("device frames", host.frames, canaries);
      absent("API and cell responses", responses, canaries);
      absent("debug logs", s.logs, canaries);
      await scanDatabase(s, canaries);
      assertNoGlobalFetch(s);
    } finally {
      await Promise.all([s.stop(), model.stop()]);
    }
  },
  240000,
);
