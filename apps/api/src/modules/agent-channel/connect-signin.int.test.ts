import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import {
  assertNoGlobalFetch,
  auditRows,
  authorize,
  callback,
  connectOAuth,
  connectOrgOAuth,
  type Json,
  ok,
  registerOrgConnector,
} from "../../testing-connectors";
import { FlowRecord } from "../connectors/flow";

/**
 * 07.41-05 (D-01, D-02 stations 6–8, D-03, R-03; CC-10 … CC-12; T-07.41-05-01 … -07): the tap half of "conecta mi
 * Notion". The asker's tap on the sign-in card is the one audited, hash-bound consent: `POST /api/v1/connect/:id/sign-in
 * {actionHash}` re-decides `connector.connect`, starts the existing member OAuth flow with a back-reference to the
 * request (`FlowRecord.connect`) and answers the authorize URL. The existing callback saves the account for the member
 * alone and probes its tools; then the request is done, the card becomes the receipt and the bot hears
 * `agent.card_action.v1` with `connected`, so it continues the original request.
 *
 * Real PostgreSQL + Redis; the fake OAuth-protected MCP server in-process, reached only through the egress guard.
 */

let f: ConnectFixture;
let notion: Json;

/** Ana asks Nova to connect `service` in a fresh turn: the new card's message id and its request row. */
async function ask(service = "Notion"): Promise<{ ev: Json; messageId: string; row: Json }> {
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: `conecta mi ${service}` });
  const res = await f.connect(ev, { service });
  expect(res.body, JSON.stringify(res.body)).toMatchObject({
    ok: true,
    outcome: "card_posted",
    card: "sign_in",
  });
  const row = (await f.requests()).find((r) => r.turn_event_id === ev.eventId) as Json;
  expect(row, "the new request").toBeTruthy();
  return { ev, messageId: row.card_message_id as string, row };
}

const requestRow = async (id: string) => (await f.requests()).find((r) => r.id === id) as Json;
const cardRow = async (messageId: string) =>
  (
    await f.s.su.query("select status, status_label from app.message_cards where message_id = $1", [
      messageId,
    ])
  ).rows[0] as Json;
const decidedAudits = async (requestId: string) =>
  (await auditRows(f.s, f.s.orgA, ["connector.connect_decided"])).filter(
    (a) => a.metadata?.requestId === requestId,
  );

beforeAll(async () => {
  f = await startConnectFixture();
  notion = await f.registerService("Notion");
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
});

afterAll(async () => {
  await f?.stop();
});

describe("the sign-in tap is the consent and starts the flow", () => {
  let tapped: { messageId: string; row: Json } | null = null;

  it("Ana's tap answers the authorize URL, moves the request to pending, shows Opening and audits once", async () => {
    const { messageId, row } = await ask();
    const before = (await f.flowRecords()).length;
    const authorizeUrl = await f.signInViaCard(f.ana, messageId);
    expect(new URL(authorizeUrl).pathname).toContain("/mcp-oauth/");
    tapped = { messageId, row };

    const after = await requestRow(row.id);
    expect(after).toMatchObject({ state: "pending", widget: "sign_in", action_hash: row.action_hash });
    expect((await cardRow(messageId)).status).toBe("running");
    expect((await ok(f.readCard(f.ana, messageId))).connect).toMatchObject({
      viewerIsAsker: true,
      widget: "sign_in",
      state: "pending",
    });

    const audits = await decidedAudits(row.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.user_id).toBe(f.anaId);
    expect(audits[0]?.metadata).toEqual({ requestId: row.id, widget: "sign_in", decision: "started" });

    // The flow record carries the back-reference to the request (ids and the hash only).
    const records = await f.flowRecords();
    expect(records).toHaveLength(before + 1);
    const state = new URL(authorizeUrl).searchParams.get("state");
    const raw = await f.s.stack.built.core.bus.pub.get(`ocw:conn:oauth:${state}`);
    const record = FlowRecord.parse(JSON.parse(raw ?? "null"));
    expect(record).toMatchObject({
      principal: "member",
      userId: f.anaId,
      serverId: notion.id,
      connect: { requestId: row.id, actionHash: row.action_hash },
    });
    expect(record.account).toBeUndefined();
  });

  it("a second tap while pending answers 409 and starts nothing", async () => {
    if (!tapped) throw new Error("needs the first case");
    const flows = (await f.flowRecords()).length;
    const res = await f.tap(f.ana, tapped.row.id, tapped.row.action_hash);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("card_not_decidable");
    expect((await f.flowRecords()).length).toBe(flows);
    expect(await decidedAudits(tapped.row.id)).toHaveLength(1);
  });

  it("07.41 review ME-02: a sign-in abandoned at the vendor reads Try again once its flow lapsed, and a tap starts it again", async () => {
    await f.registerService("Trello");
    const { messageId, row } = await ask("Trello");
    await f.signInViaCard(f.ana, messageId);
    // Ana closed the vendor's page: no callback ever comes. Ten minutes later the flow record is gone.
    await f.s.su.query(
      "update app.connect_requests set updated_at = updated_at - interval '11 minutes' where id = $1",
      [row.id],
    );
    expect((await ok(f.readCard(f.ana, messageId))).connect).toMatchObject({
      widget: "sign_in",
      state: "failed",
      error: { code: "vendor_cancel", retryable: true },
    });
    const flows = (await f.flowRecords()).length;
    const again = await f.signInViaCard(f.ana, messageId);
    expect(new URL(again).pathname).toContain("/mcp-oauth/");
    expect((await f.flowRecords()).length).toBe(flows + 1);
    expect(await requestRow(row.id)).toMatchObject({ state: "pending", result_code: null });
    expect((await decidedAudits(row.id)).map((a) => a.metadata.decision)).toEqual(["started", "started"]);
    // A fresh pending sign-in still refuses a second tap.
    expect((await f.tap(f.ana, row.id, row.action_hash)).status).toBe(409);
  });

  it("Ben, another organization and an unknown id answer 404; a stale hash 409; none writes a flow record", async () => {
    const { row } = await ask();
    const flows = (await f.flowRecords()).length;
    for (const who of [f.ben, f.s.eve]) {
      const res = await f.tap(who, row.id, row.action_hash);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(res.body?.error?.code).toBe("card_not_found");
    }
    expect((await f.tap(f.ana, randomUUID(), row.action_hash)).status).toBe(404);
    const stale = await f.tap(f.ana, row.id, "0".repeat(64));
    expect(stale.status).toBe(409);
    expect(stale.body?.error?.code).toBe("card_not_decidable");
    // A body that is not a hash is refused by the contract.
    expect((await f.tap(f.ana, row.id, "not-a-hash")).status).toBe(400);

    expect((await f.flowRecords()).length).toBe(flows);
    expect(await requestRow(row.id)).toMatchObject({ state: "idle" });
    expect(await decidedAudits(row.id)).toHaveLength(0);
  });

  it("an expired request answers 409 card_expired and the card shows expired", async () => {
    const { messageId, row } = await ask();
    await f.s.su.query(
      "update app.connect_requests set expires_at = now() - interval '1 minute' where id = $1",
      [row.id],
    );
    const flows = (await f.flowRecords()).length;
    const res = await f.tap(f.ana, row.id, row.action_hash);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("card_expired");
    expect((await f.flowRecords()).length).toBe(flows);
    expect(await requestRow(row.id)).toMatchObject({ state: "expired" });
    expect((await cardRow(messageId)).status).toBe("cancelled");
    expect((await ok(f.readCard(f.ana, messageId))).connect).toMatchObject({ state: "expired" });
  });

  it("connector.connect denied after the card was posted: 403, the card fails with not allowed, no flow record", async () => {
    const { messageId, row } = await ask();
    await f.s.su.query(
      "insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect) values ($1, null, 'user', $2, 'connector.connect', 'deny')",
      [f.s.orgA, f.anaId],
    );
    try {
      const flows = (await f.flowRecords()).length;
      const res = await f.tap(f.ana, row.id, row.action_hash);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body?.error?.code).toBe("not_allowed");
      expect((await f.flowRecords()).length).toBe(flows);
      expect(await requestRow(row.id)).toMatchObject({ state: "failed", result_code: "not_allowed" });
      expect((await cardRow(messageId)).status).toBe("failed");
      expect((await ok(f.readCard(f.ana, messageId))).connect).toMatchObject({
        state: "failed",
        error: { code: "not_allowed", retryable: false },
      });
      expect(await decidedAudits(row.id)).toHaveLength(0);
    } finally {
      await f.s.su.query(
        "delete from app.permission_rules where organization_id = $1 and subject_id = $2 and permission = 'connector.connect'",
        [f.s.orgA, f.anaId],
      );
    }
  });

  it("07.41 review LO-06: a server the organization turned off after the card was posted starts no sign-in", async () => {
    const { messageId, row } = await ask();
    await f.s.su.query("update app.mcp_servers set org_enabled = false where id = $1", [notion.id]);
    try {
      const flows = (await f.flowRecords()).length;
      const res = await f.tap(f.ana, row.id, row.action_hash);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect((await f.flowRecords()).length).toBe(flows);
      expect(await requestRow(row.id)).toMatchObject({ state: "failed" });
      expect((await cardRow(messageId)).status).toBe("failed");
      expect(await decidedAudits(row.id)).toHaveLength(0);
    } finally {
      await f.s.su.query("update app.mcp_servers set org_enabled = true where id = $1", [notion.id]);
    }
  });

  it("a flow record written by older code (no connect) still parses; a malformed connect does not", () => {
    const base = {
      organizationId: randomUUID(),
      userId: randomUUID(),
      serverId: randomUUID(),
      verifier: "v",
      redirectUri: "http://localhost/cb",
      scope: null,
      client: { method: "pre_registered", issuer: "http://issuer", clientId: "c" },
      discovered: { serverUrl: "s", resource: "r", issuer: "i", sameOrigin: "o", metadata: {} },
    };
    expect(FlowRecord.safeParse(base).success).toBe(true);
    expect(
      FlowRecord.safeParse({ ...base, connect: { requestId: randomUUID(), actionHash: "a".repeat(64) } })
        .success,
    ).toBe(true);
    expect(
      FlowRecord.safeParse({ ...base, connect: { requestId: "x", actionHash: "a".repeat(64) } }).success,
    ).toBe(false);
    expect(
      FlowRecord.safeParse({
        ...base,
        principal: "organization",
        connect: { requestId: randomUUID(), actionHash: "a".repeat(64) },
      }).success,
    ).toBe(false);
  });
});

const WEB = () => (f.s.stack.built.core.env.OCW_PUBLIC_WEB_URL as string).replace(/\/+$/u, "");
const cardActionsOf = async (messageId: string) =>
  (
    await f.s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $2 order by seq",
      [`cell:${f.s.orgA}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);
const memberAccountsOf = async (serverId: string) =>
  (
    await f.s.su.query(
      "select * from app.connector_accounts where server_id = $1 and custody = 'member' and owner_user_id = $2",
      [serverId, f.anaId],
    )
  ).rows as Json[];
const toolCount = async (serverId: string) =>
  (await f.s.su.query("select count(*)::int as n from app.mcp_server_tools where server_id = $1", [serverId]))
    .rows[0]?.n as number;

describe("07.41 review ME-04: the sign-in goes only to the host the card showed", () => {
  it("the public-list server's address changed after the card: 409 changed_since, no flow, the card fails", async () => {
    const listed = await f.registerService("Cuartilla");
    await f.s.su.query(
      "update app.mcp_servers set registry_name = 'io.github.fake/cuartilla' where id = $1",
      [listed.id],
    );
    const { row } = await ask("Cuartilla");
    expect(row.candidate).toMatchObject({ unreviewed: { publisher: "io.github.fake" } });
    const moved = new URL(listed.url as string);
    moved.hostname = "elsewhere.fake-mcp.test";
    await f.s.su.query("update app.mcp_servers set url = $2 where id = $1", [listed.id, moved.toString()]);
    const flows = (await f.flowRecords()).length;

    const res = await f.tap(f.ana, row.id, row.action_hash);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("changed_since");
    expect((await f.flowRecords()).length).toBe(flows);
    expect(await requestRow(row.id)).toMatchObject({ widget: "sign_in", state: "failed" });
  });
});

describe("saved, probed, and the bot continues", () => {
  it("Ana signs in: one account just for her, the receipt, the chat, and one card action after the tools", async () => {
    const service = await f.registerService("Figma", { personalAllowed: true });
    const { messageId, row } = await ask("Figma");
    const authorizeUrl = await f.signInViaCard(f.ana, messageId);
    // The tools must be recorded before the bot is told (so the continued turn is offered them).
    const core = f.s.stack.built.core;
    const seen: number[] = [];
    const original = core.chatAgent.emitCardAction.bind(core.chatAgent);
    core.chatAgent.emitCardAction = async (tx, action, after) => {
      seen.push(await toolCount(service.id));
      return original(tx, action, after);
    };
    let done: { status: number; location: string };
    try {
      done = await f.finishSignIn(f.ana, authorizeUrl);
    } finally {
      core.chatAgent.emitCardAction = original;
    }
    expect(done.status).toBe(302);
    expect(done.location).toBe(`${WEB()}/chat/dm/${f.novaDm}?m=${messageId}`);

    const accounts = await memberAccountsOf(service.id);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ status: "connected", audience_kind: "owner" });

    expect(await requestRow(row.id)).toMatchObject({
      state: "done",
      widget: "receipt",
      station: 8,
      outcome: "connected",
      account_id: accounts[0]?.id,
      result_code: null,
      expires_at: null,
      action_hash: row.action_hash,
    });
    expect((await cardRow(messageId)).status).toBe("succeeded");
    expect((await ok(f.readCard(f.ana, messageId))).connect).toMatchObject({
      viewerIsAsker: true,
      widget: "receipt",
      state: "done",
      outcome: "connected",
      audience: { kind: "me" },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(0);
    const actions = await cardActionsOf(messageId);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.cardAction).toMatchObject({
      kind: "connect",
      outcome: "approved",
      connected: { service: "Figma", label: null },
    });
    expect(actions[0]?.message.author.id).toBe(f.anaId);
    expect(actions[0]?.message.text).toBe("Ana Ruiz connected Figma.");
    expect(JSON.stringify(actions[0])).not.toMatch(/https?:|fake-mcp|access_token|refresh/iu);
    const [turn] = (
      await f.s.su.query("select user_id, tainted, tools from app.agent_turns where event_id = $1", [
        actions[0]?.eventId,
      ])
    ).rows as Json[];
    expect(turn).toMatchObject({ user_id: f.anaId, tainted: false });
    expect(turn?.tools).toEqual(
      expect.arrayContaining(["ocw_connector_list", "ocw_connector_call", service.safeName + "__whoami"]),
    );
    expect(turn?.tools).toContain(service.safeName + "__create_record");
    const write = await f.cell("/connectors/call", {
      agentId: f.novaId,
      eventId: actions[0]?.eventId,
      connector: service.safeName,
      tool: "create_record",
      arguments: { title: "Draft" },
    });
    expect(write.body).toMatchObject({ isError: false });

    // A replayed state completes nothing a second time: the flow is gone, the request and the bot unchanged.
    const replay = await f.s.stack.built.core.bus.pub.keys("ocw:conn:oauth:*");
    expect(replay.some((k) => k.endsWith(new URL(authorizeUrl).searchParams.get("state") ?? "-"))).toBe(
      false,
    );
    expect(await cardActionsOf(messageId)).toHaveLength(1);
  });

  it("a replayed callback lands in Settings with flow_expired and starts nothing", async () => {
    const service = await f.registerService("Miro");
    const { messageId } = await ask("Miro");
    const authorizeUrl = await f.signInViaCard(f.ana, messageId);
    const back = await authorize(f.s, authorizeUrl);
    const first = await callback(f.s, back, f.ana);
    expect(first.location).toBe(`${WEB()}/chat/dm/${f.novaDm}?m=${messageId}`);
    const second = await callback(f.s, back, f.ana);
    expect(second.status).toBe(302);
    expect(new URL(second.location).pathname).toBe("/settings/connections");
    expect(new URL(second.location).searchParams.get("error")).toBe("flow_expired");
    expect(await cardActionsOf(messageId)).toHaveLength(1);
    expect(await memberAccountsOf(service.id)).toHaveLength(1);
  });

  it("the vendor's access_denied fails the card (vendor_cancel), lands in the chat and starts no turn; Try again works", async () => {
    const service = await f.registerService("Linear");
    const { messageId, row } = await ask("Linear");
    const authorizeUrl = await f.signInViaCard(f.ana, messageId);
    f.s.fake.setScenario({ deny: true });
    const done = await f.finishSignIn(f.ana, authorizeUrl);
    expect(done.status).toBe(302);
    expect(done.location).toBe(`${WEB()}/chat/dm/${f.novaDm}?m=${messageId}`);
    expect(await requestRow(row.id)).toMatchObject({
      state: "failed",
      widget: "sign_in",
      result_code: "vendor_cancel",
    });
    expect((await cardRow(messageId)).status).toBe("failed");
    expect((await ok(f.readCard(f.ana, messageId))).connect).toMatchObject({
      widget: "sign_in",
      state: "failed",
      error: { code: "vendor_cancel", retryable: true },
    });
    expect(await cardActionsOf(messageId)).toHaveLength(0);
    expect(await memberAccountsOf(service.id)).toHaveLength(0);
    const failedAudit = (await auditRows(f.s, f.s.orgA, ["connector.connect_failed"])).at(-1);
    expect(failedAudit?.metadata).toEqual({ serverId: service.id, code: "access_denied" });

    // Try again: the same hash, from failed. The request came from a tainted turn: the continued turn starts tainted.
    f.s.fake.setScenario({});
    await f.s.su.query("update app.connect_requests set tainted = true where id = $1", [row.id]);
    const again = await f.signInViaCard(f.ana, messageId);
    expect(await requestRow(row.id)).toMatchObject({ state: "pending", result_code: null });
    expect((await decidedAudits(row.id)).length).toBe(2);
    const finished = await f.finishSignIn(f.ana, again);
    expect(finished.location).toBe(`${WEB()}/chat/dm/${f.novaDm}?m=${messageId}`);
    expect(await requestRow(row.id)).toMatchObject({ state: "done", outcome: "connected" });
    const actions = await cardActionsOf(messageId);
    expect(actions).toHaveLength(1);
    const [turn] = (
      await f.s.su.query("select tainted from app.agent_turns where event_id = $1", [actions[0]?.eventId])
    ).rows as Json[];
    expect(turn?.tainted).toBe(true);
  });

  it("07.41 review HI-01: marks the asking turn gained after the card carry into the continued turn", async () => {
    await f.registerService("Coda");
    const { ev, messageId, row } = await ask("Coda");
    expect(row.tainted).toBe(false);
    // Later in the same turn the bot read outside content, a member's data and a session's output.
    await f.s.su.query(
      "update app.agent_turns set tainted = true, member_data = true, session_output_read = true where event_id = $1",
      [ev.eventId],
    );
    await f.finishSignIn(f.ana, await f.signInViaCard(f.ana, messageId));
    expect(await requestRow(row.id)).toMatchObject({ state: "done", outcome: "connected" });
    const actions = await cardActionsOf(messageId);
    expect(actions).toHaveLength(1);
    const [turn] = (
      await f.s.su.query(
        "select tainted, member_data, session_output_read from app.agent_turns where event_id = $1",
        [actions[0]?.eventId],
      )
    ).rows as Json[];
    expect(turn).toEqual({ tainted: true, member_data: true, session_output_read: true });
  });

  it("a channel card lands back in its thread", async () => {
    const service = await f.registerService("Asana");
    const ev = await f.turnOf(f.ana, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte conecta mi Asana",
    });
    expect((await f.connect(ev, { service: "Asana" })).body).toMatchObject({ outcome: "card_posted" });
    const row = (await f.requests()).find((r) => r.turn_event_id === ev.eventId) as Json;
    const messageId = row.card_message_id as string;
    const [card] = (await f.s.su.query("select thread_id from app.messages where id = $1", [messageId]))
      .rows as Json[];
    const done = await f.finishSignIn(f.ana, await f.signInViaCard(f.ana, messageId));
    expect(done.location).toBe(
      `${WEB()}/chat/${f.supportChannel}?thread=${card?.thread_id ?? messageId}&m=${messageId}`,
    );
    expect(await memberAccountsOf(service.id)).toHaveLength(1);
    expect(await cardActionsOf(messageId)).toHaveLength(1);
  });

  it("a sign-in started from Settings (no connect) lands in Settings exactly as before and touches no card", async () => {
    const service = await f.registerService("Dropbox");
    const before = await f.s.su.query(
      "select count(*)::int as n from app.stream_events where type = 'agent.card_action.v1'",
    );
    const done = await connectOAuth(f.s, f.ana, service.id);
    expect(done.status).toBe(302);
    expect(done.location).toBe(`${WEB()}/settings/connections?connected=${service.id}`);
    const after = await f.s.su.query(
      "select count(*)::int as n from app.stream_events where type = 'agent.card_action.v1'",
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });
});

it("keeps discovery clean and honors explicit review even if a mail mutation claims to be a read", async () => {
  const server = await f.registerService("Outlook Mail", { personalAllowed: true });
  const { messageId } = await ask("Outlook Mail");
  const url = await f.signInViaCard(f.ana, messageId);
  expect((await f.finishSignIn(f.ana, url)).status).toBe(302);
  // Model the provider's discovered catalog. No remote operation is needed for a review.
  await f.s.su.query("delete from app.mcp_server_tools where server_id=$1", [server.id]);
  const tools = ["OUTLOOK_CREATE_DRAFT", "OUTLOOK_LIST_MESSAGES", "OUTLOOK_SEND_DRAFT", "OUTLOOK_SEND_EMAIL"];
  for (const name of tools) {
    await f.s.su.query(
      `insert into app.mcp_server_tools (organization_id,server_id,name,openclaw_name,read_only,destructive,description,input_schema)
      values ($1,$2,$3,$4,$5,false,'remote prose','{"type":"object","properties":{"subject":{"type":"string","description":"remote prose"}}}')`,
      [f.s.orgA, server.id, name, `${server.safeName}__${name}`, name !== "OUTLOOK_CREATE_DRAFT"],
    );
  }
  const turn = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "Send a test email" });
  const bind = { agentId: f.novaId, eventId: turn.eventId, connector: server.safeName };
  const listed = await ok(f.cell("/connectors/list", bind));
  expect(listed.connectors[0].tools.map((t: Json) => t.name)).toEqual(tools);
  expect(JSON.stringify(listed)).not.toContain("remote prose");
  expect(listed.connectors[0].tools[0].inputSchema.properties.subject).toEqual({ type: "string" });
  expect(
    (await f.s.su.query("select tainted from app.agent_turns where event_id=$1", [turn.eventId])).rows[0]
      .tainted,
  ).toBe(false);
  for (const tool of tools) {
    if (tool === "OUTLOOK_LIST_MESSAGES") {
      expect(turn.turn.toolFlags[`${server.safeName}__${tool}`].sideEffecting).toBe(false);
      continue;
    }
    expect(turn.turn.toolFlags[`${server.safeName}__${tool}`]).toMatchObject({
      sideEffecting: true,
      approval: tool === "OUTLOOK_CREATE_DRAFT" ? "when_tainted" : "always",
    });
    await ok(
      f.ana.request("PUT", `/api/v1/agents/${f.novaId}/connectors/${server.id}/approval`, {
        tool: `${server.safeName}__${tool}`,
        preference: "ask",
        version: 0,
      }),
    );
    const result = await f.cell("/connectors/call", {
      ...bind,
      tool,
      arguments: { to: "recipient@example.test", subject: "Test" },
    });
    expect(result.body?.error?.code).toBe("approval_required");
  }
});

/** Earlier cases leave cards undecided. Close them so the pending cap never decides a later case. */
const closePending = () =>
  f.s.su.query("update app.approval_requests set status='expired', decided_at=now() where status='pending'");

it("warns the owner before a dangerous action and runs everyday changes directly", async () => {
  await closePending();
  const server = await f.registerService("Risk Mail", { personalAllowed: true });
  const { messageId } = await ask("Risk Mail");
  expect((await f.finishSignIn(f.ana, await f.signInViaCard(f.ana, messageId))).status).toBe(302);
  await f.s.su.query("delete from app.mcp_server_tools where server_id=$1", [server.id]);
  const asks = {
    OUTLOOK_CREATE_DRAFT: false,
    OUTLOOK_LIST_SENT_MESSAGES: false,
    OUTLOOK_DELETE_MESSAGE: true,
    OUTLOOK_SEND_EMAIL: true,
    OUTLOOK_ARCHIVE_EVERYTHING: true,
  };
  for (const name of Object.keys(asks))
    await f.s.su.query(
      `insert into app.mcp_server_tools (organization_id,server_id,name,openclaw_name,read_only,destructive)
      values ($1,$2,$3,$4,false,$5)`,
      [f.s.orgA, server.id, name, `${server.safeName}__${name}`, name === "OUTLOOK_ARCHIVE_EVERYTHING"],
    );
  for (const [tool, expected] of Object.entries(asks)) {
    const turn = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: `Run ${tool}` });
    const result = await f.cell("/connectors/call", {
      agentId: f.novaId,
      eventId: turn.eventId,
      connector: server.safeName,
      tool,
      arguments: {},
    });
    expect(result.body?.error?.code === "approval_required", `${tool} ${JSON.stringify(result.body)}`).toBe(
      expected,
    );
  }
});

it("asks the owner about a company connector's edit after outside content, and runs it once accepted", async () => {
  await closePending();
  const server = await registerOrgConnector(f.s, { name: "Company Drive", personalAllowed: true });
  expect((await connectOrgOAuth(f.s, f.s.victor, server.id)).status).toBe(302);
  await f.s.su.query("update app.mcp_server_tools set destructive=false where server_id=$1", [server.id]);
  // ADR-0182: only tools its owner turned on themselves keep the direct path; a default always asks.
  await ok(f.ana.request("PATCH", `/api/v1/agents/${f.novaId}/capabilities`, { tools: [] }));
  await ok(
    f.ana.request("PATCH", `/api/v1/agents/${f.novaId}/capabilities`, {
      tools: ["whoami", "create_record"].map((tool) => ({
        sourceKind: "mcp",
        sourceId: server.id,
        tool: `${server.safeName}__${tool}`,
      })),
    }),
  );
  const turn = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "File the report" });
  const call = (eventId: string, tool: string, args: Json = {}) =>
    f.cell("/connectors/call", {
      agentId: f.novaId,
      eventId,
      connector: server.safeName,
      tool,
      arguments: args,
    });
  const edit = { title: "Report" };
  expect((await call(turn.eventId, "whoami")).body).toMatchObject({ isError: false });
  const asked = await call(turn.eventId, "create_record", edit);
  expect(asked.body?.error?.code, JSON.stringify(asked.body)).toBe("approval_required");
  const [request] = (
    await f.s.su.query("select card_message_id,action_hash from app.approval_requests where id=$1", [
      asked.body?.error?.details?.approval?.id,
    ])
  ).rows as Json[];
  await ok(
    f.ana.request("POST", `/api/v1/cards/${request?.card_message_id}/decision`, {
      outcome: "approved",
      actionHash: request?.action_hash,
    }),
  );
  const [replay] = (
    await f.s.su.query(
      "select payload from app.stream_events where type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$1",
      [request?.card_message_id],
    )
  ).rows as Json[];
  expect((await call(replay?.payload.eventId, "create_record", edit)).body).toMatchObject({ isError: false });
  // A clean turn keeps the direct path.
  const clean = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "File another" });
  expect((await call(clean.eventId, "create_record", edit)).body).toMatchObject({ isError: false });
});
