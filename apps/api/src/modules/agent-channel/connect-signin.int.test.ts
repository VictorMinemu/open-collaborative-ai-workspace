import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { assertNoGlobalFetch, auditRows, type Json, ok } from "../../testing-connectors";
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
      expect(await decidedAudits(row.id)).toHaveLength(0);
    } finally {
      await f.s.su.query(
        "delete from app.permission_rules where organization_id = $1 and subject_id = $2 and permission = 'connector.connect'",
        [f.s.orgA, f.anaId],
      );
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
