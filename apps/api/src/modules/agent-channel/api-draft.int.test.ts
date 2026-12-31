import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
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
  for (let i = 0; i < 3; i++) expect(await post(target, index())).toMatchObject({ status: "index" });
  expect(await post(target, index())).toMatchObject({ code: "api_draft_turn_limit" });
  expect(await post(target, inline())).toMatchObject({ status: "card_posted" });
  const calls = await s.su.query(
    "select decision from app.agent_tool_calls where tool='ocw_api_draft' and event_id=$1",
    [target.eventId],
  );
  expect(calls.rows.filter((c) => c.decision === "allowed")).toHaveLength(4);
});
it("lets the agent correct its draft in the same turn, three drafts at most", async () => {
  const target = await begin();
  const named = (value: string) => ({
    ...inline(),
    definition: { ...inline().definition, fixedQuery: [{ name: "region", value }] },
  });
  const ids: string[] = [];
  for (const name of ["First", "Second", "Third"]) {
    const draft = await post(target, named(name));
    expect(draft).toMatchObject({ status: "card_posted" });
    ids.push(draft.draftId);
  }
  expect(new Set(ids).size).toBe(3);
  expect(await post(target, named("Fourth"))).toMatchObject({ code: "api_draft_turn_limit" });
  // The one card shows the last of them.
  const row = await requestFor(ids[2] as string);
  expect(row.candidate.apiDraftId).toBe(ids[2]);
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
