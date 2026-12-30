import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type AdvancedStack,
  completeHostedSignIn,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../../testing-advanced";
import { type ConnectFixture, startConnectFixture } from "../../../testing-connect";
import { type Json, ok } from "../../../testing-connectors";
import { proposalDepsOf } from "../proposals";
import { providerToolkits } from "../providers/catalog";

/** ADR-0174: the services a person can ask for are the provider's, read from it; none of these is in our code. */
let s: AdvancedStack;
let f: ConnectFixture;
const copyKey = () => `ocw:advanced:toolkits:${s.orgA}`;
const redis = () => s.stack.built.core.bus.pub;

beforeAll(async () => {
  s = await startAdvancedStack();
  f = await startConnectFixture({}, s);
}, 120000);
afterAll(() => f?.stop());
beforeEach(async () => {
  s.fakeComposio.control({ reset: true });
  await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
});

const turn = () => f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conéctame esto" });
const ask = async (service: string, ev?: Json) =>
  (await f.connect(ev ?? (await turn()), { service, for: { kind: "me" }, language: "es" })).body;
const lastCard = async () => (await f.cardsIn(f.novaDm, "connect")).at(-1)?.message_id as string;
const view = async (id: string) => (await ok(f.readCard(f.ana, id))).connect;
const servers = async (toolkit: string) =>
  (await s.su.query("select name from app.mcp_servers where provider_toolkit=$1", [toolkit])).rows;
const origin = async (toolkit: string) =>
  (await s.su.query("select install_origin from app.mcp_servers where provider_toolkit=$1", [toolkit]))
    .rows[0]?.install_origin;
const signInPath = async (toolkit: string) =>
  `/api/v1/connectors/${(await s.su.query("select id from app.mcp_servers where provider_toolkit=$1", [toolkit])).rows[0].id}/advanced/sign-in`;
const accounts = async (toolkit: string) =>
  (
    await s.su.query(
      "select a.id from app.connector_accounts a join app.mcp_servers m on m.id=a.server_id where m.provider_toolkit=$1",
      [toolkit],
    )
  ).rows.length;
const membersAdd = (on: boolean) =>
  s.su.query(
    "insert into app.bot_policies (organization_id, member_registry_installs) values ($1,$2) on conflict (organization_id) do update set member_registry_installs=$2",
    [s.orgA, on],
  );
const reads = () => s.fakeComposio.state().hits["GET /toolkits"] ?? 0;

it("connects a service nobody wrote in the code, from the request to a connected account", async () => {
  expect(await ask("Google Ads")).toMatchObject({ ok: true, card: "sign_in", service: "Google Ads" });
  const id = await lastCard();
  expect(await view(id)).toMatchObject({ widget: "sign_in", advancedOn: true });
  await completeHostedSignIn(s, await f.signInViaCard(f.ana, id), f.ana);
  expect(await view(id)).toMatchObject({ widget: "receipt", state: "done" });
  expect(await ask("google ads")).toMatchObject({ outcome: "already_connected" });
});

it("connects one whose key the person types on the provider's page", async () => {
  expect(await ask("Odoo")).toMatchObject({ card: "sign_in", service: "Odoo" });
  await completeHostedSignIn(s, await f.signInViaCard(f.ana, await lastCard()), f.ana);
  expect(s.fakeComposio.state().lastConfig?.auth_config).toMatchObject({ authScheme: "API_KEY" });
  expect(await view(await lastCard())).toMatchObject({ widget: "receipt", state: "done" });
});

it("finds a service the provider added after the last read, without waiting for the copy to expire", async () => {
  expect(await ask("Brandnewly")).toMatchObject({ outcome: "has_api" });
  s.fakeComposio.control({
    toolkits: [{ slug: "brandnewly", name: "Brandnewly", schemes: ["OAUTH2"], managed: ["OAUTH2"] }],
  });
  // At most one read a minute for a name nobody has.
  const before = reads();
  expect(await ask("Brandnewly")).toMatchObject({ outcome: "has_api" });
  expect(reads()).toBe(before);
  const copy = JSON.parse((await redis().get(copyKey())) ?? "null");
  await redis().set(copyKey(), JSON.stringify({ ...copy, at: Date.now() - 61_000 }));
  expect(await ask("Brandnewly")).toMatchObject({ card: "sign_in", service: "Brandnewly" });
  expect(reads()).toBe(before + 1);
});

it("keeps the last copy when the provider does not answer", async () => {
  await ask("Zoho Payroll");
  const copy = JSON.parse((await redis().get(copyKey())) ?? "null");
  await redis().set(copyKey(), JSON.stringify({ ...copy, at: 0 }));
  s.fakeComposio.control({ mode: "down" });
  expect(await ask("Fixture Notes")).toMatchObject({ card: "sign_in", service: "Fixture Notes MCP" });
});

it("asks which one when several match, and signs in to the one tapped", async () => {
  expect(await ask("zoho")).toMatchObject({ card: "choice" });
  const id = await lastCard();
  const asked = await view(id);
  expect(asked.options.map((o: Json) => o.label)).toEqual(["Zoho Books", "Zoho Mail"]);
  // ADR-0182: said before choosing, as another company will keep the account.
  expect(asked.options.map((o: Json) => o.detail)).toEqual(["A través de Composio", "A través de Composio"]);
  await ok(
    f.ana.request("POST", `/api/v1/connect/${asked.requestId}/choose`, {
      optionIds: [asked.options[1].id],
      actionHash: asked.actionHash,
    }),
  );
  expect(await view(id)).toMatchObject({ widget: "sign_in", service: "Zoho Mail" });
  expect(await servers("zoho_mail")).toHaveLength(1);
  expect(await servers("zoho_books")).toHaveLength(0);
});

it("offers nothing that would fail or that is not wanted: a missing company app, TikTok, a service without accounts", async () => {
  for (const service of ["Shopify", "TikTok", "Hacker News"]) {
    expect(await ask(service), service).not.toHaveProperty("card");
  }
  s.fakeComposio.control({ ownApps: ["shopify"] });
  await redis().del(copyKey());
  expect(await ask("Shopify")).toMatchObject({ card: "sign_in" });
});

it("offers none of it after outside content, nor to a member while adding public services is off", async () => {
  const ev = await turn();
  await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [ev.eventId]);
  expect(await ask("zoho books", ev)).not.toHaveProperty("card");
  const policy = await ok(s.victor.request("GET", "/api/v1/bot-policy"));
  expect(policy).toHaveProperty("memberRegistryInstalls", true);
  await membersAdd(false);
  try {
    expect(await ask("zoho books")).not.toHaveProperty("card");
    expect(await servers("zoho_books")).toHaveLength(0);
  } finally {
    await membersAdd(true);
  }
  expect(await ask("zoho books")).toMatchObject({ card: "sign_in" });
});

it("treats a service a member brought in as unreviewed for whoever has not connected it", async () => {
  expect(await ask("zoho books")).toMatchObject({ card: "sign_in" });
  expect(await origin("zoho_books")).toBe("member");
  const ev = await turn();
  await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [ev.eventId]);
  expect(await ask("zoho books", ev)).not.toHaveProperty("card");
  const started = await ok(f.ana.request("POST", await signInPath("zoho_books"), {}));
  await membersAdd(false);
  try {
    expect(await ask("zoho books")).not.toHaveProperty("card");
    const found = await f.cell("/connectors/find", {
      eventId: (await turn()).eventId,
      agentId: f.novaId,
      query: "zoho books",
    });
    expect(found.body?.result.catalog).toEqual([]);
    // The same from Settings, and for a sign-in that was under way when the switch went off.
    const direct = await f.ana.request("POST", await signInPath("zoho_books"), {});
    expect(direct).toMatchObject({ status: 409, body: { error: { code: "not_allowed" } } });
    await completeHostedSignIn(s, started.authorizeUrl, f.ana);
    expect(await accounts("zoho_books")).toBe(0);
    await ok(f.ana.request("POST", await signInPath("googleads"), {}));
    // Connected before the switch went off: still theirs.
    expect(await ask("google ads")).toMatchObject({ outcome: "already_connected" });
  } finally {
    await membersAdd(true);
  }
  // An admin's decision on it makes it the company's.
  const [{ id }] = (await s.su.query("select id from app.mcp_servers where provider_toolkit='zoho_books'"))
    .rows;
  await ok(s.victor.request("PUT", `/api/v1/mcp-servers/${id}/audience`, { kind: "user", userId: f.anaId }));
  expect(await origin("zoho_books")).toBe("admin");
  await membersAdd(false);
  try {
    expect(await ask("zoho books")).toMatchObject({ card: "sign_in" });
  } finally {
    await membersAdd(true);
  }
});

it("keeps an admin's restriction of a name at the tap too", async () => {
  s.fakeComposio.control({
    toolkits: ["Acme Mail", "Acme Books"].map((name) => ({
      slug: name.toLowerCase().replace(" ", "_"),
      name,
      schemes: ["OAUTH2"],
      managed: ["OAUTH2"],
    })),
  });
  await redis().del(copyKey());
  expect(await ask("acme")).toMatchObject({ card: "choice" });
  const id = await lastCard();
  const asked = await view(id);
  expect(asked.options.map((o: Json) => o.label)).toEqual(["Acme Mail", "Acme Books"]);
  const held = await ok(
    s.victor.request("POST", "/api/v1/mcp-servers", {
      name: "Acme Mail",
      transport: "streamable-http",
      url: "https://mcp.acme-mail.test/mcp",
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
    }),
  );
  await ok(
    s.victor.request("PUT", `/api/v1/mcp-servers/${held.id}/audience`, { kind: "user", userId: s.victorId }),
  );
  await f.ana.request("POST", `/api/v1/connect/${asked.requestId}/choose`, {
    optionIds: [asked.options[0].id],
    actionHash: asked.actionHash,
  });
  expect(await view(id)).not.toMatchObject({ widget: "sign_in" });
  expect(await servers("acme_mail")).toHaveLength(0);
});

it("downloads the catalogue once for several people asking at the same time", async () => {
  await redis().del(copyKey());
  const before = reads();
  const { core } = s.stack.built;
  const ctx = { organizationId: s.orgA, userId: f.anaId };
  const lists = await Promise.all(
    ["Odoo", "Gmail", "Nowhere"].map((said) => providerToolkits(core, proposalDepsOf(core).perms, ctx, said)),
  );
  expect(lists.map((l) => l.length > 0)).toEqual([true, true, true]);
  expect(reads()).toBe(before + 1);
});

it("tells the assistant by name what it can connect, and keeps each company's copy apart", async () => {
  const ev = await turn();
  const found = await f.cell("/connectors/find", { eventId: ev.eventId, agentId: f.novaId, query: "zoho" });
  expect(found.body).toMatchObject({
    ok: true,
    result: { catalog: expect.arrayContaining([expect.objectContaining({ name: "Zoho Books" })]) },
  });
  expect(found.body?.result.card).toBeUndefined();
  const keys = await redis().keys("ocw:advanced:toolkits:*");
  expect(keys).toEqual([copyKey()]);
  expect(await redis().get(copyKey())).not.toContain(FAKE_COMPOSIO_KEY);
  await ok(s.victor.request("DELETE", "/api/v1/connectors/advanced"), 204);
  expect(await redis().get(copyKey())).toBeNull();
  // Without a key there is nothing to read: only a service this company already used asks its admin to turn it on again.
  expect(await ask("Zoho Desk")).not.toHaveProperty("card");
  expect(await ask("fixture notes mcp")).toMatchObject({ card: "waiting_admin" });
});
