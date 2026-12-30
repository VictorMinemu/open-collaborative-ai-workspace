import { randomUUID } from "node:crypto";
import { API_DRAFT_LIMITS } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  type ApiConnectorsStack,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { CONNECT_CELL_TOKEN, type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { type Json, ok } from "../../testing-connectors";

let s: ApiConnectorsStack, f: ConnectFixture;
beforeAll(async () => {
  s = await startApiConnectorsStack({ env: { OCW_CELL_TOKEN: CONNECT_CELL_TOKEN } });
  f = await startConnectFixture({}, s);
}, 240000);
afterAll(async () => s?.stop());
async function begin() {
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
  const request = (await ok(f.connect(ev, { service: "Catalog " + randomUUID().slice(0, 6) }))).requestId;
  return { eventId: ev.eventId, agentId: f.novaId, request };
}
const post = (target: Json, source: Json) => ok(f.cell("/connectors/api-draft", { ...target, source }));
const index = () => ({ kind: "openapi", mode: "index", url: s.fakeRestBase + "/openapi.json" });
const inline = () => ({ kind: "definition", definition: fakeItemsDefinition(s.fakeRestBase) });
const requestFor = async (draftId: string) =>
  (
    await s.su.query(
      "select r.*,d.source,d.outside_content,d.base_version_id from app.connect_requests r join app.api_connector_drafts d on d.connect_request_id=r.id where d.id=$1",
      [draftId],
    )
  ).rows[0];
it("indexes and stages a reviewed selection once per turn, never sending a credential", async () => {
  const target = await begin();
  const result = await post(target, index());
  expect(result.status).toBe("index");
  expect(result.operations).toHaveLength(6);
  expect(s.fakeRest.stats().requests).toContainEqual(
    expect.objectContaining({
      authKind: "none",
      path: "/rest/openapi.json",
      method: "GET",
      accept: expect.stringContaining("application/yaml"),
    }),
  );
  expect(
    (await s.su.query("select tainted from app.agent_turns where event_id=$1", [target.eventId])).rows[0]
      .tainted,
  ).toBe(true);
  const op = "GET /v1/items";
  const source = {
    ...index(),
    mode: "include",
    include: [op, "GET /v1/items/{id}", "POST /v1/items"],
    names: { [op]: "browse" },
    descriptions: { [op]: "Browse items" },
    keyCheck: op,
  };
  const first = await post(target, source);
  expect(first).toMatchObject({ status: "card_posted", tools: 3 });
  expect(await post(target, source)).toEqual({ status: "same_draft", draftId: first.draftId });
  const row = await requestFor(first.draftId);
  expect(row).toMatchObject({ widget: "secret", source: { host: "fake-rest" }, outside_content: true });
  expect((await ok(f.ana.request("GET", "/api/v1/cards/" + row.card_message_id))).connect.api).toMatchObject({
    outsideContent: true,
    sourceHost: "fake-rest",
    // Never the title of the document ("Fake Items"): colleagues find the connection by this name.
    service: row.service,
    total: 6,
  });
  // The agent's own correction is still a part of that document.
  const fixed = await post(target, inline());
  expect((await requestFor(fixed.draftId)).source).toMatchObject({ kind: "docs", total: 6 });
});
it("offers the tool with connect and bounds calls per turn", async () => {
  const target = await begin();
  for (let i = 0; i < API_DRAFT_LIMITS.indexCallsPerTurn; i++)
    expect(await post(target, index())).toMatchObject({ status: "index" });
  expect(await post(target, index())).toMatchObject({ code: "api_draft_turn_limit" });
  expect(await post(target, inline())).toMatchObject({ status: "card_posted" });
  const calls = await s.su.query(
    "select decision from app.agent_tool_calls where tool='ocw_api_draft' and event_id=$1",
    [target.eventId],
  );
  expect(calls.rows.filter((c) => c.decision === "allowed")).toHaveLength(
    API_DRAFT_LIMITS.indexCallsPerTurn + 1,
  );
});
it("lets the agent correct its draft in the same turn, a few drafts at most", async () => {
  const target = await begin();
  const named = (value: string) => ({
    ...inline(),
    definition: { ...inline().definition, fixedQuery: [{ name: "region", value }] },
  });
  const ids: string[] = [];
  for (let i = 0; i < API_DRAFT_LIMITS.stagedPerTurn; i++) {
    const name = "Draft " + i;
    const draft = await post(target, named(name));
    expect(draft).toMatchObject({ status: "card_posted" });
    ids.push(draft.draftId);
  }
  expect(new Set(ids).size).toBe(API_DRAFT_LIMITS.stagedPerTurn);
  expect(await post(target, named("One more"))).toMatchObject({ code: "api_draft_turn_limit" });
  // The one card shows the last of them.
  const last = ids.at(-1) as string;
  const row = await requestFor(last);
  expect(row.candidate.apiDraftId).toBe(last);
  const card = (await ok(f.ana.request("GET", "/api/v1/cards/" + row.card_message_id))).connect;
  expect(card).toMatchObject({ widget: "secret", confirm: true });
});
it("does not mark an inline draft as external until the turn has read outside content", async () => {
  const target = await begin();
  const result = await post(target, inline());
  expect(result.status).toBe("card_posted");
  expect((await requestFor(result.draftId)).outside_content).toBe(false);
});
it("keeps the request scoped to its asker and propagates outside content to inline drafts", async () => {
  const target = await begin();
  const other = await f.turnOf(f.ben, f.supportChannel, f.soporteId, {
    mention: true,
    text: "@soporte prepara una conexión",
  });
  const calls = s.fakeRest.stats().requests.length;
  expect(
    await post({ eventId: other.eventId, agentId: f.soporteId, request: target.request }, index()),
  ).toMatchObject({ code: "request_not_found" });
  expect(s.fakeRest.stats().requests).toHaveLength(calls);
  await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [target.eventId]);
  const result = await post(target, inline());
  expect((await requestFor(result.draftId)).outside_content).toBe(true);
});
it("refuses a missing, expired or unoffered request before fetching", async () => {
  const target = await begin();
  expect(await post({ ...target, request: randomUUID() }, index())).toMatchObject({
    code: "request_not_found",
  });
  await s.su.query("update app.connect_requests set expires_at=now() where id=$1", [target.request]);
  expect(await post(target, index())).toMatchObject({ code: "request_not_found" });
  await s.su.query("update app.agent_turns set tools=array_remove(tools,'ocw_api_draft') where event_id=$1", [
    target.eventId,
  ]);
  expect(await post(target, index())).toMatchObject({ code: "not_in_turn" });
});
it("refuses untrusted destinations and blocked definitions, exposing no text from the failed field", async () => {
  const target = await begin();
  expect(await post(target, { ...index(), url: "https://localhost/openapi.json" })).toMatchObject({
    code: "spec_unreachable",
  });
  const def = fakeItemsDefinition(s.fakeRestBase);
  const secret = "sk_live_" + "a2b3c4".repeat(8);
  const answer = await post(target, {
    kind: "definition",
    definition: { ...def, fixedHeaders: [{ name: "Authorization", value: secret }] },
  });
  expect(answer).toMatchObject({ code: "api_definition_refused" });
  expect(JSON.stringify(answer)).not.toContain(secret);
});
it.each([
  ["binary", "unsupported_spec"],
  ["redirect", "spec_unreachable"],
  ["bigBody", "spec_too_large"],
  ["error", "spec_unreachable"],
] as const)("refuses a %s document", async (mode, code) => {
  const target = await begin();
  try {
    s.fakeRest.configure(mode === "error" ? { status: 500 } : { mode });
    const result = await post(target, index());
    expect(result).toMatchObject({ status: "refused", code });
    if (mode === "redirect") expect(result.redirectHost).toBeTruthy();
  } finally {
    s.fakeRest.reset();
  }
});
it("only an editor can read a definition and confirm its changes", async () => {
  const definition = fakeItemsDefinition(s.fakeRestBase);
  const { server, version } = await seedApiConnector(s, { owner: f.anaId, definition });
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
  const target = { eventId: ev.eventId, agentId: f.novaId, connector: server.safeName };
  expect(await post(target, { kind: "current" })).toMatchObject({ status: "current", seq: 1, definition });
  const other = await seedApiConnector(s, { owner: f.benId, definition });
  expect(await post({ ...target, connector: other.server.safeName }, { kind: "current" })).toMatchObject({
    code: "not_editor",
  });
  expect(
    await post(target, {
      kind: "definition",
      definition: { ...definition, baseUrl: "https://other.example" },
    }),
  ).toMatchObject({ code: "api_definition_refused", codes: ["host_changed"] });
  const changed = await post(target, {
    kind: "definition",
    definition: { ...definition, tools: definition.tools.slice(0, -1) },
  });
  expect(changed).toMatchObject({ status: "card_posted" });
  const row = await requestFor(changed.draftId);
  expect(row).toMatchObject({
    widget: "confirm",
    server_id: server.id,
    base_version_id: version.id,
    change: { kind: "update" },
  });
  const card = await ok(f.ana.request("GET", "/api/v1/cards/" + row.card_message_id));
  expect(card.connect.api).toMatchObject({ changes: { removed: ["echo_auth"] }, accounts: { own: 1 } });
  await ok(f.ana.request("POST", "/api/v1/connect/" + row.id + "/confirm", { actionHash: row.action_hash }));
  expect((await ok(f.ana.request("GET", "/api/v1/cards/" + row.card_message_id))).connect).toMatchObject({
    widget: "receipt",
    outcome: "updated",
  });
});

/** ADR-0204: more kinds of document, and connections that grow by parts. */
const spec = (name: string, more: Json = {}) => ({
  kind: "openapi",
  mode: "include",
  include: "all",
  url: `${s.fakeRestBase}/specs/${name}`,
  ...more,
});
const cardOf = async (row: Json) =>
  (await ok(f.ana.request("GET", "/api/v1/cards/" + row.card_message_id))).connect;
const titles = (api: Json) => api.actions.map((a: Json) => a.title);

it("drafts from Swagger 2.0 and from a document split over files", async () => {
  // This stack has no https, so the agent gives the address, as for a company's own server.
  const old = await post(await begin(), spec("swagger2.json", { baseUrl: s.fakeRestBase }));
  expect(old).toMatchObject({ status: "card_posted", tools: 2, total: 2, droppedCount: 0 });

  const split = await post(await begin(), spec("split.json"));
  expect(split).toMatchObject({
    status: "card_posted",
    tools: 1,
    total: 2,
    dropped: [{ key: "POST /v1/items", reason: "external_ref" }],
  });
  const fetched = s.fakeRest.stats().requests.filter((r: Json) => r.path.includes("/split"));
  expect(fetched.map((r: Json) => r.path)).toEqual(
    expect.arrayContaining(["/rest/specs/split.json", "/rest/specs/split-items.json"]),
  );
  for (const r of fetched) expect(r).toMatchObject({ method: "GET", authKind: "none" });
  const api = (await cardOf(await requestFor(split.draftId))).api;
  expect(api).toMatchObject({ outsideContent: true, total: 2 });
});

it("grows a draft by parts on its one card, and never says a part is the whole", async () => {
  const target = await begin();
  const first = await post(target, spec("items.json", { include: ["GET /v1/items"] }));
  expect(first).toMatchObject({ status: "card_posted", tools: 1, total: 6 });
  const second = await post(target, spec("orders.json", { add: true }));
  expect(second).toMatchObject({ status: "card_posted", tools: 3, added: 2, already: 1, total: 8 });
  const row = await requestFor(second.draftId);
  expect(row.id).toBe(target.request);
  expect(row.candidate.apiDraftId).toBe(second.draftId);
  const { api } = await cardOf(row);
  expect(titles(api)).toEqual(["list_items", "list_orders", "create_order"]);
  expect(api).toMatchObject({ total: 8, outsideContent: true });
  expect(await post(target, spec("orders.json", { add: true }))).toMatchObject({ code: "nothing_new" });
  // The same document again brings the rest of it, and is not counted twice.
  expect(await post(target, spec("items.json", { add: true, include: ["POST /v1/items"] }))).toMatchObject({
    tools: 4,
    added: 1,
    total: 8,
  });
});

it("says which permissions a sign-in asks for, and which ones an addition brings", async () => {
  const target = await begin();
  const first = await post(target, spec("oauth-items.json"));
  expect(first).toMatchObject({ status: "card_posted", tools: 1 });
  const read = { name: "items.read", note: "Read the items" };
  expect((await cardOf(await requestFor(first.draftId))).api.permissions).toEqual([read]);
  const second = await post(target, spec("oauth-orders.json", { add: true }));
  expect(second).toMatchObject({ status: "card_posted", tools: 2, added: 1 });
  const row = await requestFor(second.draftId);
  // The words a permission had stay: another document does not say what it is.
  expect((await cardOf(row)).api.permissions).toEqual([
    read,
    { name: "orders.read", note: "Read every order", added: true },
  ]);
  const { rows } = await s.su.query("select payload,draft_sha256 from app.api_connector_drafts where id=$1", [
    second.draftId,
  ]);
  expect(rows[0].payload.auth.scopes).toEqual(["items.read", "orders.read"]);
  // A new version of the draft in the same turn does not make them old.
  const third = await post(target, {
    kind: "definition",
    definition: { ...rows[0].payload, fixedQuery: [{ name: "region", value: "eu" }] },
  });
  expect(third).toMatchObject({ status: "card_posted" });
  expect((await cardOf(await requestFor(third.draftId))).api.permissions).toEqual([
    read,
    { name: "orders.read", note: "Read every order", added: true },
  ]);
  // Somewhere else the same names are other permissions: nobody described them, and all are asked for anew.
  const { auth } = rows[0].payload;
  const elsewhere = await post(target, {
    kind: "definition",
    definition: { ...rows[0].payload, auth: { ...auth, tokenUrl: "https://fake-rest/other/token" } },
  });
  expect(elsewhere).toMatchObject({ status: "card_posted" });
  expect((await cardOf(await requestFor(elsewhere.draftId))).api.permissions).toEqual([
    { name: "items.read", added: true },
    { name: "orders.read", added: true },
  ]);
});

it("names where the documentation is only when all of it comes from there", async () => {
  const target = await begin();
  const first = await post(target, spec("items.json", { include: ["GET /v1/items"] }));
  const row = await requestFor(first.draftId);
  const { hostname } = new URL(s.fakeRestBase);
  expect((await cardOf(row)).api).toMatchObject({ sourceHost: hostname, outsideContent: true });
  const same = await post(target, spec("orders.json", { add: true, include: ["GET /v1/orders"] }));
  expect((await cardOf(await requestFor(same.draftId))).api.sourceHost).toBe(hostname);
  // As if the first part had been read somewhere else.
  await s.su.query(
    "update app.api_connector_drafts set source=jsonb_set(source,'{host}','\"other.example\"') where id=$1",
    [same.draftId],
  );
  const mixed = await post(target, spec("orders.json", { add: true }));
  expect(mixed).toMatchObject({ status: "card_posted", added: 1 });
  const { api } = await cardOf(await requestFor(mixed.draftId));
  expect(api.outsideContent).toBe(true);
  expect(api).not.toHaveProperty("sourceHost");
  // And it does not come back with the next part.
  const again = await post(target, spec("items.json", { add: true, include: ["POST /v1/items"] }));
  expect((await cardOf(await requestFor(again.draftId))).api).not.toHaveProperty("sourceHost");
});

it("does not replace a draft that reached the card while a document was being read", async () => {
  const target = await begin();
  await post(target, spec("items.json", { include: ["GET /v1/items"] }));
  s.fakeRest.configure({ reset: true, delayMs: 1500 });
  try {
    const late = post(target, spec("orders.json", { add: true }));
    // The addition has already taken what it starts from: its document is on the way.
    await vi.waitFor(() => expect(s.fakeRest.stats().requests).toHaveLength(1), { timeout: 5000 });
    // One person reads one document at a time.
    expect(await post(target, spec("items.json"))).toMatchObject({ code: "parser_busy" });
    const other = await post(target, inline());
    expect(other).toMatchObject({ status: "card_posted" });
    expect(await late).toMatchObject({ status: "refused", code: "edit_conflict" });
    expect((await requestFor(other.draftId)).candidate.apiDraftId).toBe(other.draftId);
  } finally {
    s.fakeRest.configure({ delayMs: 0 });
  }
});

it("adds to a saved connection: one card with what is new, one hash over the whole, conflict if it changed", async () => {
  const definition = fakeItemsDefinition(s.fakeRestBase);
  const { server, version } = await seedApiConnector(s, { owner: f.anaId, definition });
  const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
  const target = { eventId: ev.eventId, agentId: f.novaId, connector: server.safeName };
  const before = definition.tools.length;
  const first = await post(target, spec("orders.json", { add: true, include: ["GET /v1/orders"] }));
  expect(first).toMatchObject({ status: "card_posted", tools: before + 1, added: 1 });
  const row = await requestFor(first.draftId);
  expect((await cardOf(row)).api).toMatchObject({
    changes: { added: ["list_orders"], removed: [], changed: [] },
    actions: expect.arrayContaining([expect.objectContaining({ title: "list_orders", change: "added" })]),
  });
  // The next part goes on the card that is still waiting, and the old yes no longer counts.
  const second = await post(target, spec("orders.json", { add: true }));
  expect(second).toMatchObject({ status: "card_posted", tools: before + 2, added: 1, already: 2 });
  const now = await requestFor(second.draftId);
  expect(now).toMatchObject({ id: row.id, base_version_id: version.id });
  const confirm = (actionHash: string) =>
    f.ana.request("POST", "/api/v1/connect/" + row.id + "/confirm", { actionHash });
  expect((await confirm(row.action_hash)).status).toBe(409);
  await ok(confirm(now.action_hash));
  const versions = async () =>
    (
      await s.su.query(
        "select seq,definition,outside_content from app.api_connector_versions where server_id=$1 order by seq",
        [server.id],
      )
    ).rows;
  const saved = await versions();
  expect(saved).toHaveLength(2);
  expect(saved[1].outside_content).toBe(true);
  expect(saved[1].definition.tools.slice(0, before)).toEqual(saved[0].definition.tools);
  expect(saved[1].definition.tools.slice(before).map((t: Json) => t.name)).toEqual([
    "list_orders",
    "create_order",
  ]);
  // Somebody else's address or key never comes in by adding.
  expect(
    await post(target, spec("orders.json", { add: true, baseUrl: "https://other.example" })),
  ).toMatchObject({ code: "other_service" });
  // A card made from a version that is no longer the last one is refused.
  const stale = await post(target, spec("items.json", { add: true, include: ["GET /v1/items/{id}"] }));
  if (stale.status === "card_posted") {
    const waiting = await requestFor(stale.draftId);
    await s.su.query(
      "insert into app.api_connector_versions select (jsonb_populate_record(v, jsonb_build_object('id', gen_random_uuid(), 'seq', v.seq+1, 'definition_sha256', repeat('0',64)))).* from app.api_connector_versions v where server_id=$1 and seq=2",
      [server.id],
    );
    const late = await f.ana.request("POST", "/api/v1/connect/" + waiting.id + "/confirm", {
      actionHash: waiting.action_hash,
    });
    expect(late.status).toBe(409);
    expect(await versions()).toHaveLength(3);
  } else expect(stale).toMatchObject({ code: "nothing_new" });
});
