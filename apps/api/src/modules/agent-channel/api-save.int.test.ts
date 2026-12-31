import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ApiConnectorsStack,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { CONNECT_CELL_TOKEN, type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { ok } from "../../testing-connectors";
import { stageApiDraft } from "../connectors";
import { postApiDraftCard } from "./api-draft-card";

let s: ApiConnectorsStack, f: ConnectFixture;
const published: string[] = [];
beforeAll(async () => {
  s = await startApiConnectorsStack({ env: { OCW_CELL_TOKEN: CONNECT_CELL_TOKEN, LOG_LEVEL: "debug" } });
  f = await startConnectFixture({}, s);
  const pub = s.stack.built.core.bus.pub as unknown as {
    publish(channel: string, message: string): Promise<number>;
  };
  const send = pub.publish.bind(pub);
  pub.publish = (channel, message) => {
    published.push(channel + " " + message);
    return send(channel, message);
  };
}, 240000);
afterAll(async () => s?.stop());
const key = randomUUID();
const rejectedKey = randomUUID();
const read = async (id: string) =>
  (await s.su.query("select * from app.connect_requests where id=$1", [id])).rows[0];
const save = (requestId: string, actionHash: string, value = key, who = f.ana) =>
  who.request("POST", "/api/v1/connect/" + requestId + "/secret", { actionHash, value, confirmed: true });
async function stage(service: string, existing?: string, check = true, patch: object = {}) {
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
  const requestId = existing ?? (await ok(f.connect(ev, { service }))).requestId;
  const ctx = { organizationId: s.orgA, userId: f.anaId },
    core = s.stack.built.core;
  const definition = {
    ...fakeItemsDefinition(check ? s.fakeRestBase : s.fakeRestBase + "/other"),
    ...(check ? { keyCheck: "list_items" } : {}),
    ...patch,
  };
  const draft = await stageApiDraft(core, ctx, {
    eventId: ev.eventId,
    agentId: f.novaId,
    conversationId: f.novaDm,
    connectRequestId: requestId,
    source: { kind: "openapi", host: "fake-rest" },
    outsideContent: true,
    definition,
  });
  const post = (userId: string) =>
    core.db.withTenant({ ...ctx, userId }, (tx) =>
      postApiDraftCard(tx, core, { requestId, draftId: draft.draftId }),
    );
  await expect(post(f.benId)).rejects.toMatchObject({ code: "request_not_found" });
  await post(f.anaId);
  const row = await read(requestId);
  expect(row).toMatchObject({
    widget: "secret",
    way_in: "key",
    state: "idle",
    card_message_id: expect.any(String),
  });
  return { ...row, draftId: draft.draftId };
}
it("keeps one card, supersedes the old version and refuses stale or foreign decisions", async () => {
  const row = await stage("First Items");
  const view = (await ok(f.ana.request("GET", "/api/v1/cards/" + row.card_message_id))).connect;
  expect(view).toMatchObject({
    widget: "secret",
    api: {
      host: "fake-rest",
      outsideContent: true,
      sourceHost: "fake-rest",
      actions: expect.arrayContaining([expect.objectContaining({ changesData: true, method: "POST" })]),
    },
  });
  const next = await stage("First Items", row.id, true, {
    fixedQuery: [{ name: "region", value: "north" }],
  });
  expect(next.card_message_id).toBe(row.card_message_id);
  expect(next.action_hash).not.toBe(row.action_hash);
  expect(
    (await s.su.query("select state from app.api_connector_drafts where id=$1", [row.draftId])).rows[0].state,
  ).toBe("superseded");
  expect((await save(row.id, row.action_hash)).status).toBe(409);
  expect((await save(row.id, next.action_hash, key, f.ben)).status).toBe(404);
});
it("refuses an expired card and a service no longer permitted before trying a key", async () => {
  const start = s.fakeRest.stats().requests.length;
  const expired = await stage("Expired Items");
  await s.su.query("update app.connect_requests set expires_at=now() where id=$1", [expired.id]);
  expect((await save(expired.id, expired.action_hash)).status).toBe(409);
  const blocked = await stage("Blocked Items");
  const env = s.stack.built.core.env;
  const hosts = env.OCW_EGRESS_TEST_HOSTS;
  try {
    Object.assign(env, { OCW_EGRESS_TEST_HOSTS: new Map() });
    const res = await save(blocked.id, blocked.action_hash);
    expect(res.status).toBe(422);
    expect(await read(blocked.id)).toMatchObject({ account_id: null, server_id: null });
  } finally {
    Object.assign(env, { OCW_EGRESS_TEST_HOSTS: hosts });
  }
  expect(s.fakeRest.stats().requests).toHaveLength(start);
});
it("sends nothing to an address a model proposed until the person confirms it", async () => {
  const row = await stage("Confirmed Items");
  const card = async () => (await ok(f.ana.request("GET", "/api/v1/cards/" + row.card_message_id))).connect;
  expect(await card()).toMatchObject({ confirm: true, audience: { kind: "me" }, api: { host: "fake-rest" } });
  const start = s.fakeRest.stats().requests.length;
  const res = await f.ana.request("POST", "/api/v1/connect/" + row.id + "/secret", {
    actionHash: row.action_hash,
    value: key,
  });
  expect(res).toMatchObject({ status: 400, body: { error: { code: "confirm_first" } } });
  expect(await read(row.id)).toMatchObject({ state: "idle", server_id: null, account_id: null });
  expect(s.fakeRest.stats().requests).toHaveLength(start);
});
it("stores an unchecked key without making a service request", async () => {
  const row = await stage("Unchecked Items", undefined, false);
  const start = s.fakeRest.stats().requests.length;
  await ok(save(row.id, row.action_hash));
  expect(await read(row.id)).toMatchObject({ state: "done", account_id: expect.any(String) });
  const receipt = (await ok(f.ana.request("GET", "/api/v1/cards/" + row.card_message_id))).connect;
  await ok(f.ana.request("POST", "/api/v1/connect/" + row.id + "/undo", { undoHash: receipt.undo.undoHash }));
  await ok(
    f.ana.request("POST", "/api/v1/connect/" + row.id + "/connect-again", { actionHash: row.action_hash }),
  );
  const back = await read(row.id);
  expect(back.candidate.publishedFromDraft).toBeUndefined();
  expect(back.action_hash).not.toBe(row.action_hash);
  expect((await save(row.id, row.action_hash)).status).toBe(409);
  await ok(save(row.id, back.action_hash));
  expect(await read(row.id)).toMatchObject({ state: "done", account_id: expect.any(String) });
  expect(s.fakeRest.stats().requests).toHaveLength(start);
});
it("rejects the wrong key before publishing, seals a retry, pins the version and connects another account", async () => {
  s.fakeRest.configure({ key, auth: { kind: "api_key_header" } });
  const row = await stage("Orders API");
  const failed = await save(row.id, row.action_hash, rejectedKey);
  expect(failed.body).toMatchObject({ error: { code: "key_rejected" } });
  expect(await read(row.id)).toMatchObject({ state: "failed", server_id: null });
  expect(
    (await s.su.query("select count(*)::int as n from app.mcp_servers where name='Orders API'")).rows[0].n,
  ).toBe(0);
  await ok(save(row.id, row.action_hash));
  const done = await read(row.id);
  expect(done).toMatchObject({
    state: "done",
    outcome: "connected",
    account_id: expect.any(String),
    server_id: expect.any(String),
  });
  const account = (
    await s.su.query(
      "select a.api_version_id,v.outside_content,v.source from app.connector_accounts a join app.api_connector_versions v on v.id=a.api_version_id where a.id=$1",
      [done.account_id],
    )
  ).rows[0];
  expect(account).toMatchObject({ outside_content: true, source: { host: "fake-rest" } });
  expect((await save(row.id, row.action_hash)).status).toBe(409);
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
  expect(await ok(f.connect(ev, { service: "Orders API", account: "Second" }))).toMatchObject({
    outcome: "card_posted",
    card: "secret",
  });
  const next = (await f.requests()).find((r) => r.turn_event_id === ev.eventId);
  if (!next) throw Error("missing request");
  expect((await ok(f.ana.request("GET", "/api/v1/cards/" + next.card_message_id))).connect.api.host).toBe(
    "fake-rest",
  );
  await ok(save(next.id, next.action_hash));
  const accounts = (
    await s.su.query("select api_version_id from app.connector_accounts where server_id=$1", [done.server_id])
  ).rows;
  expect(accounts).toEqual([
    { api_version_id: account.api_version_id },
    { api_version_id: account.api_version_id },
  ]);
  const named = (await read(next.id)).account_id;
  const reconnect = async (label?: string) => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    expect(
      await ok(f.connect(ev, { service: "Orders API", ...(label ? { account: label } : {}) })),
    ).toMatchObject({ card: "secret" });
    const result = (await f.requests()).find((r) => r.turn_event_id === ev.eventId);
    if (!result) throw Error("missing reconnect request");
    return result;
  };
  for (const [id, label] of [
    [named, "Second"],
    [done.account_id, undefined],
  ] as const) {
    await s.su.query("update app.connector_accounts set status='needs_reconnect' where id=$1", [id]);
    const first = await reconnect(label);
    expect(first.candidate.apiReconnect.accountId).toBe(id);
    await s.su.query(
      "update app.connector_accounts set connected_at=connected_at - interval '1 minute' where id=$1",
      [id],
    );
    const count = s.fakeRest.stats().requests.length;
    expect((await save(first.id, first.action_hash)).status).toBe(409);
    expect(s.fakeRest.stats().requests).toHaveLength(count);
    const latest = await reconnect(label);
    await ok(save(latest.id, latest.action_hash));
    expect(await read(latest.id)).toMatchObject({ state: "done", account_id: id });
  }
  expect(
    (
      await s.su.query("select id from app.connector_accounts where server_id=$1 and status='connected'", [
        done.server_id,
      ])
    ).rows,
  ).toHaveLength(2);
});

async function sharedCard(
  who: typeof f.ana,
  userId: string,
  service: string,
  audience: { kind: "people" | "teams"; names: string[] },
  inChannel = false,
  tainted = false,
) {
  const personal = inChannel
    ? null
    : await ok(who.request("POST", "/api/v1/agents/personal", { name: "Orion" }));
  const agentId = personal?.agent.id ?? f.soporteId;
  const conversationId = personal?.dmId ?? f.supportChannel;
  if (personal) await s.su.query("update app.agents set status='ready' where id=$1", [agentId]);
  const ev = await f.turnOf(
    who,
    conversationId,
    agentId,
    inChannel ? { mention: true, text: "@soporte conecta " + service } : {},
  );
  if (tainted) await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [ev.eventId]);
  const reply = await ok(f.connect(ev, { service, for: audience }));
  expect(reply.outcome).toBe("has_api");
  const requestId = reply.requestId;
  const ctx = { organizationId: s.orgA, userId },
    core = s.stack.built.core;
  const draft = await stageApiDraft(core, ctx, {
    eventId: ev.eventId,
    agentId,
    conversationId,
    connectRequestId: requestId,
    source: { kind: "openapi", host: "fake-rest" },
    outsideContent: true,
    definition: tainted
      ? { ...fakeItemsDefinition(s.fakeRestBase), name: service, keyCheck: "list_items" }
      : { ...fakeItemsDefinition(s.fakeRestBase + "/" + audience.kind), name: service },
  });
  await core.db.withTenant(ctx, (tx) => postApiDraftCard(tx, core, { requestId, draftId: draft.draftId }));
  return read(requestId);
}
it("discloses company-wide catalog visibility to the admin, keeping the preview and account private to their audiences", async () => {
  const row = await sharedCard(
    s.victor,
    s.victorId,
    "Restricted Orders",
    { kind: "people", names: ["Sam Lee"] },
    true,
  );
  const card = async (who: typeof f.ana) => (await ok(f.readCard(who, row.card_message_id))).connect;
  expect(await card(s.victor)).toMatchObject({ opensServer: "company", api: { host: "fake-rest" } });
  expect(await card(f.ben)).not.toHaveProperty("api");
  expect(JSON.stringify(await card(f.ben))).not.toContain("fake-rest");
  await ok(save(row.id, row.action_hash, key, s.victor));
  const done = await read(row.id);
  const account = (
    await s.su.query("select custody,audience_kind,api_version_id from app.connector_accounts where id=$1", [
      done.account_id,
    ])
  ).rows[0];
  expect(account).toEqual({ custody: "org", audience_kind: "people", api_version_id: expect.any(String) });
});
it("rechecks team leadership when saving and seals a shared account only for the authorized lead", async () => {
  const make = async (kind: string, name: string, parentId: string | null) =>
    (await ok(s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id;
  const unit = await make("team", "Service Desk", await make("department", "Operations", null));
  await s.su.query("update app.org_members set role='lead' where organization_id=$1 and user_id=$2", [
    s.orgA,
    s.alexId,
  ]);
  await ok(
    s.victor.request("POST", "/api/v1/units/" + unit + "/members", { userId: s.alexId, role: "lead" }),
  );
  const row = await sharedCard(s.alex, s.alexId, "Support Orders", {
    kind: "teams",
    names: ["Service Desk"],
  });
  const role = (value: string) =>
    s.su.query("update app.unit_memberships set role=$3 where unit_id=$1 and user_id=$2", [
      unit,
      s.alexId,
      value,
    ]);
  await role("member");
  try {
    expect((await save(row.id, row.action_hash, key, s.alex)).status).toBe(403);
    expect(await read(row.id)).toMatchObject({ server_id: null, account_id: null });
  } finally {
    await role("lead");
  }
  await ok(save(row.id, row.action_hash, key, s.alex));
  const done = await read(row.id);
  expect(
    (
      await s.su.query(
        "select custody,audience_kind,api_version_id from app.connector_accounts where id=$1",
        [done.account_id],
      )
    ).rows[0],
  ).toEqual({ custody: "org", audience_kind: "units", api_version_id: expect.any(String) });
});
it("finishes for a team after the turn read the documentation, on the card alone and with the mark kept", async () => {
  s.fakeRest.configure({ key, auth: { kind: "api_key_header" } });
  const row = await sharedCard(
    s.victor,
    s.victorId,
    "Desk Orders",
    { kind: "teams", names: ["Service Desk"] },
    false,
    true,
  );
  expect(row).toMatchObject({ tainted: true, audience: { kind: "units" } });
  expect((await ok(f.readCard(s.victor, row.card_message_id))).connect).toMatchObject({
    confirm: true,
    audience: { kind: "teams", names: ["Service Desk"] },
    api: { keyCheck: { title: "list_items", path: expect.stringMatching(/\/v1\/items$/u) } },
  });
  // The key is tried with the read the draft named, which the card states.
  const wrong = await save(row.id, row.action_hash, rejectedKey, s.victor);
  expect(wrong.body).toMatchObject({ error: { code: "key_rejected" } });
  await ok(save(row.id, row.action_hash, key, s.victor));
  const done = await read(row.id);
  expect(done).toMatchObject({ state: "done", outcome: "connected", tainted: true });
  const account = await s.su.query(
    "select custody,audience_kind,status from app.connector_accounts where id=$1",
    [done.account_id],
  );
  expect(account.rows[0]).toEqual({ custody: "org", audience_kind: "units", status: "connected" });
});
it("undo removes a fixed API account from the bot without going through MCP setup", async () => {
  const { server } = await seedApiConnector(s, {
    owner: s.victorId,
    definition: { ...fakeItemsDefinition(s.fakeRestBase + "/bot"), name: "Robot Orders" },
  });
  const atlas = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
  await s.su.query("update app.agents set status='ready' where id=$1", [atlas.agent.id]);
  const ev = await f.turnOf(s.victor, atlas.dmId, atlas.agent.id);
  const res = await ok(f.connect(ev, { service: "Robot Orders", for: { kind: "bot", name: "Soporte" } }));
  expect(res).toMatchObject({ outcome: "card_posted", card: "secret" });
  const row = (await f.requests()).find((r) => r.turn_event_id === ev.eventId);
  if (!row) throw Error("missing bot card");
  await ok(save(row.id, row.action_hash, key, s.victor));
  const receipt = (await ok(f.readCard(s.victor, row.card_message_id))).connect;
  const accounts = async () =>
    (
      await s.su.query("select id from app.connector_accounts where server_id=$1 and agent_id=$2", [
        server.id,
        f.soporteId,
      ])
    ).rows;
  expect(await accounts()).toHaveLength(1);
  await ok(
    s.victor.request("POST", "/api/v1/connect/" + row.id + "/undo", { undoHash: receipt.undo.undoHash }),
  );
  expect(await accounts()).toHaveLength(0);
});

it.each(["member", "admin", "colleague"] as const)(
  "keeps an open request out of reach of another %s",
  async (kind) => {
    const row = await stage("Private Orders " + kind);
    const user = kind === "colleague" ? f.ben : s.eve;
    const changeRole = (role: string) =>
      s.su.query("update app.org_members set role=$1 where user_id=$2 and organization_id=$3", [
        role,
        s.eveId,
        s.orgB,
      ]);
    if (kind === "member") await changeRole("standard");
    try {
      if (kind !== "colleague")
        expect((await ok(user.request("GET", "/api/v1/me/permissions"))).role).toBe(
          kind === "admin" ? "admin" : "standard",
        );
      const n = s.fakeRest.stats().requests.length;
      expect((await save(row.id, row.action_hash, key, user)).status).toBe(404);
      expect(await read(row.id)).toMatchObject({ state: "idle", server_id: null, account_id: null });
      expect(s.fakeRest.stats().requests).toHaveLength(n);
    } finally {
      if (kind === "member") await changeRole("admin");
    }
  },
);
it.each([
  "messages",
  "message_cards",
  "connect_requests",
  "audit_events",
  "api_connector_versions",
  "api_connector_drafts",
  "stream_events",
])("keeps both key canaries out of %s", async (table) => {
  const res = await s.su.query(
    "select count(*)::int as n,count(*) filter(where to_jsonb(t)::text like any($1::text[]))::int as leaks from app." +
      table +
      " t",
    [[key, rejectedKey].map((k) => "%" + k + "%")],
  );
  expect(res.rows[0].n).toBeGreaterThan(0);
  expect(res.rows[0].leaks).toBe(0);
});
it("keeps accepted and rejected keys out of captured requests and realtime delivery", () => {
  expect(s.logs.some((line) => line.includes("/api/v1/connect/:requestId/secret"))).toBe(true);
  expect(published.length).toBeGreaterThan(0);
  for (const secret of [key, rejectedKey]) {
    expect(s.logs.some((line) => line.includes(secret))).toBe(false);
    expect(published.some((line) => line.includes(secret))).toBe(false);
  }
});
