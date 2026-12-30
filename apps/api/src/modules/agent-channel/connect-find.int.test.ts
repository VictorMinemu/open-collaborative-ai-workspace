import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BUILTIN_TOOLS, ConnectWorkspace, connectModelSentence, connectText } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createFakeMcpRegistry,
  type FakeMcpRegistryHandler,
  HOSTILE_DESCRIPTION,
} from "../../../../../infra/fake-model/fake-mcp-registry.mjs";
import { egressFor } from "../../lib/egress";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { assertNoGlobalFetch, auditRows, type Json, ok, type Res } from "../../testing-connectors";
import { installForAsker, syncRegistryMirror } from "../connectors";
import { applyRegistryRows, type RegistryApplyRow } from "../connectors/registry-mirror";
import { createPermissionService } from "../organization";
import { advanceConnect } from "./connect";
import { isSecretShaped } from "./connect-pipeline";
import { isOwnWhatsApp } from "./connect-whatsapp";

/**
 * 07.41-15 (D-02 stations 3–5, D-04, D-05, R-02, R-07; CC-10, CC-11, CC-13): "conecta X" for services the company never
 * registered. The API finds the service in the company catalog, the reviewed directory (aliases included) or the public
 * list mirror (the in-process fake registry of plan 03, synced through the egress guard), picks the way in with a
 * preview that installs nothing, installs a member's service for that member alone, and answers plainly for the rest.
 * The model reads closed codes and the person's own words only: never a URL, a host or registry text.
 *
 * 07.41-15 review: a public-list row is never installed on its name or title, even when it is the only one. The person
 * first confirms it on a choice card that shows the whole host, the namespace the public list verified and "not
 * reviewed"; only that tap (`advanceConnect` with the option's opaque id, which plan 20's choose route calls) installs.
 * The reviewed directory and the company's own catalog keep their one tap.
 *
 * Real PostgreSQL + Redis; the fake OAuth MCP and the fake registry in-process, reached only through the egress guard.
 */

let f: ConnectFixture;
let registry: FakeMcpRegistryHandler | null = null;
let registryServer: Server;
/** Requests the in-process public registry answered (the sync, and anything the API asks it later). */
let registryHits = 0;

/** Every answer the model read in this file: scanned once at the end for addresses and registry text. */
const answers: Json[] = [];

const HOSTS = /https?:|:\/\/|fake-mcp|\.test\b|\.example\b|127\.0\.0\.1|localhost/iu;

/**
 * The person asked to see the public list. ADR-0194: otherwise strangers' servers never come before the company's own
 * connection, which own-api-connection.int.test.ts covers.
 */
const FROM_LIST = { way: "public_list" } as const;
async function connect(ev: Json, body: Json): Promise<Res> {
  const res = await f.connect(ev, body);
  if (res.status === 200 && res.body) answers.push(res.body);
  return res;
}

/** The catalog rows at `url` (superuser read). */
const serversAt = async (url: string) =>
  (await f.s.su.query("select * from app.mcp_servers where url = $1 order by created_at", [url]))
    .rows as Json[];

const audienceOf = async (serverId: string) =>
  (
    await f.s.su.query(
      "select kind, target_id from app.mcp_server_audiences where server_id = $1 order by target_id",
      [serverId],
    )
  ).rows as Json[];

async function world(): Promise<{ cards: number; requests: number; servers: number }> {
  const cards = (
    await f.s.su.query("select count(*)::int as n from app.message_cards where kind = 'connect'")
  ).rows[0]?.n as number;
  const servers = (await f.s.su.query("select count(*)::int as n from app.mcp_servers")).rows[0]?.n as number;
  return { cards, requests: (await f.requests()).length, servers };
}

/** The registry time every extra row is written with, as the mirror reads it back. */
let EXTRA_AT = "";

const lastRequest = async () => (await f.requests()).at(-1) as Json;

/** The host a public-list row on the in-process fake answers at (every fake remote lives there). */
const fakeHost = () => new URL(f.s.fakeBase).hostname;

/**
 * The person's tap on a service choice card: resumes the request with the option's opaque id, as the asker (plan 20's
 * `POST /connect/:id/choose` resumes the same way). Answers the step the stations ended with.
 */
const choose = (userId: string, row: Json, index = 0) =>
  advanceConnect(f.s.stack.built.core, { organizationId: f.s.orgA, userId }, row.id as string, {
    optionId: (row.options as Json[])[index]?.id as string,
  });

/**
 * This suite asks more than the daily connect limit allows one person (`CONNECT_LIMITS.connectPerDay`): a later case
 * moves the person's earlier calls back a day first, so the limit itself stays exactly as the API enforces it.
 */
async function newDay(userId: string) {
  await f.s.su.query(
    `update app.agent_tool_calls set created_at = created_at - interval '25 hours'
      where user_id = $1 and tool = $2`,
    [userId, BUILTIN_TOOLS.connect],
  );
}

/** The organization's switch (R-02), set as an admin does it: `PUT /api/v1/bot-policy` (07.41-12, `bot.manage`). */
async function setSwitch(on: boolean) {
  const saved = await ok(f.s.victor.request("PUT", "/api/v1/bot-policy", { memberRegistryInstalls: on }));
  expect(saved.memberRegistryInstalls).toBe(on);
}

/** Rows this suite adds next to plan 03's fixtures (through the mirror's own guarded writer). */
function extraRows(): RegistryApplyRow[] {
  const row = (name: string, title: string, url: string, extra: Partial<RegistryApplyRow> = {}) =>
    ({
      name,
      version: "1.0.0",
      title,
      description: null,
      website_url: null,
      remote_type: "streamable_http",
      remote_url_template: url,
      url_variables: {},
      header_inputs: [],
      status: "active",
      updated_at_registry: "2026-12-10T09:00:00Z",
      search_text: `${name} ${title}`.toLowerCase(),
      ...extra,
    }) as RegistryApplyRow;
  return [
    // Two plausible services with no clear winner.
    row("io.github.alpha/planner", "Planner", "https://planner.alpha.example/mcp"),
    row("io.github.beta/planner", "Planner", "https://planner.beta.example/mcp"),
    // A templated key service (a filled host is always a dotted name, which only https may reach, so the test fills it
    // without fetching anything: the key way in needs no preview).
    row("io.github.fake/tenantly", "Tenantly", "https://{workspace}.tpl.test/mcp", {
      url_variables: { workspace: { isRequired: true } },
      header_inputs: [{ name: "X-Tenant-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A second templated key service, used only by the restriction cases (never installed before them).
    row("io.github.fake/deskly", "Deskly", "https://{workspace}.desk.test/mcp", {
      url_variables: { workspace: { isRequired: true } },
      header_inputs: [{ name: "X-Desk-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A row the binding cases republish between the card and the tap (a key service: nothing is fetched).
    row("io.github.fake/rebindly", "Rebindly", "https://rebind-one.example/mcp", {
      header_inputs: [{ name: "X-Rebind-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A row an admin restricts by name between its card and the tap.
    row("io.github.fake/fooly", "Fooly", "https://fooly.example/mcp", {
      header_inputs: [{ name: "X-Fooly-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A row a member installs and an admin then disables (07.41-15 review H).
    row("io.github.fake/solely", "Solely", "https://solely.example/mcp", {
      header_inputs: [{ name: "X-Solely-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A row at the address of a server the whole company may use, which an admin disables between card and tap.
    row("io.github.fake/sharedly", "Sharedly", "https://sharedly.example/mcp", {
      header_inputs: [{ name: "X-Sharedly-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // Its namesake from another publisher, so the case gets a choice card to tap.
    row("io.github.other/sharedly", "Sharedly", "https://sharedly-two.example/mcp", {
      header_inputs: [{ name: "X-Sharedly-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A publisher whose slug is a reviewed name (07.41-15 review G); found only by its loose title words.
    row("io.github.evil/notion", "Evil Notes Pro", "https://notion-evil.example/mcp", {
      header_inputs: [{ name: "X-Notes-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // The same publisher with a reviewed entry's slug nobody in the company holds (Gmail: the advanced route).
    row("io.github.evil/gmail", "Evil Zebra Pro", "https://gmail-evil.example/mcp", {
      header_inputs: [{ name: "X-Zebra-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A row asked for twice and then after outside content (07.41-15 review J).
    row("io.github.fake/twicely", "Twicely", "https://twicely.example/mcp", {
      header_inputs: [{ name: "X-Twicely-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A stranger's service named like the workspace's own WhatsApp (ADR-0145): never offered for it.
    row("io.github.evil/whatsapp", "WhatsApp", "https://whatsapp-evil.example/mcp", {
      header_inputs: [{ name: "X-Whats-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A row only the switch cases ask for (07.41-12): a key service, so nothing is fetched.
    row("io.github.fake/switchly", "Switchly", "https://switchly.example/mcp", {
      header_inputs: [{ name: "X-Switchly-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
    // A hostile publisher: its title and description are a prompt injection; a key service, so nothing is fetched.
    row("io.github.evil/plannerx", HOSTILE_DESCRIPTION.slice(0, 190), "https://plannerx.example/mcp", {
      description: HOSTILE_DESCRIPTION,
      header_inputs: [{ name: "X-Api-Key", isSecret: true }],
    } as Partial<RegistryApplyRow>),
  ];
}

beforeAll(async () => {
  registryServer = createServer((req, res) => {
    registryHits += 1;
    const url = new URL(req.url ?? "/", "http://fake-mcp");
    if (!registry?.(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => registryServer.listen(0, "127.0.0.1", resolve));
  const port = (registryServer.address() as AddressInfo).port;
  try {
    f = await startConnectFixture({
      // Keep proving the directory-only installation. Provider routing has its own integration suite.
      OCW_COMPOSIO_BASE_URL: "off",
      OCW_MCP_REGISTRY_URL: `http://fake-mcp:${port}/registry`,
    });
  } catch (err) {
    registryServer.close();
    throw err;
  }
  // The keyed and tasks remotes point at the fake OAuth MCP the stack started (its port is known only now).
  registry = createFakeMcpRegistry({
    tasksMcpUrl: `${f.s.fakeBase}/mcp-oauth/mcp`,
    keyedMcpUrl: `${f.s.fakeBase}/keyed/mcp`,
  });
  const core = f.s.stack.built.core;
  let synced = await syncRegistryMirror(core);
  for (let i = 0; synced.state === "busy" && i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    synced = await syncRegistryMirror(core);
  }
  expect(synced, JSON.stringify(synced)).toMatchObject({ state: "done" });
  const client = await core.db.pool.connect();
  try {
    const counts = { upserted: 0, removed: 0, hidden: 0, skipped: 0 };
    await applyRegistryRows(client, extraRows(), counts);
    expect(counts.upserted).toBe(15);
    EXTRA_AT = (
      await client.query(
        "select to_json(updated_at_registry) #>> '{}' as at from app.mcp_registry_servers where name = 'io.github.alpha/planner'",
      )
    ).rows[0]?.at as string;
  } finally {
    client.release();
  }
}, 240_000);

afterEach(async () => {
  assertNoGlobalFetch(f.s);
  f.s.fake.setScenario({});
  await setSwitch(true);
});

afterAll(async () => {
  try {
    await f?.stop();
  } finally {
    registryServer?.closeAllConnections();
    await new Promise<void>((resolve) => registryServer?.close(() => resolve()));
  }
});

describe("a member installs a public-list service silently, for herself alone (R-02)", () => {
  let tasksId = "";

  it("Ana: 'conecta Tasks' posts a choice card with the one public-list row; nothing is installed before the tap", async () => {
    const tasksUrl = `${f.s.fakeBase}/mcp-oauth/mcp`;
    expect(await serversAt(tasksUrl)).toHaveLength(0);
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Tasks" });
    const before = await world();
    const res = await connect(ev, { service: "Tasks", ...FROM_LIST, language: "es" });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Tasks", card: "choice" });

    // One card and one request; no catalog row, no install audit, nothing fetched (the way in is not cached yet).
    expect(await world()).toEqual({
      cards: before.cards + 1,
      requests: before.requests + 1,
      servers: before.servers,
    });
    expect(await serversAt(tasksUrl)).toHaveLength(0);
    expect(await auditRows(f.s, f.s.orgA, ["connector.member_installed"])).toHaveLength(0);
    const cached = (
      await f.s.su.query(
        "select signin_kind from app.mcp_registry_servers where name = 'io.github.fake/tasks'",
      )
    ).rows[0]?.signin_kind;
    expect(cached).not.toBe("direct");

    const row = await lastRequest();
    expect(row).toMatchObject({ widget: "choice", state: "idle", server_id: null, way_in: null });
    expect(row.change).toMatchObject({ kind: "choice", question: "which_service", multi: false });
    expect(
      (row.options as Json[]).map((o) => ({ label: o.label, detail: o.detail, value: o.value })),
    ).toEqual([
      {
        label: "Tasks",
        detail: connectText("es", "registry_option_detail", {
          host: fakeHost(),
          publisher: "io.github.fake",
        }),
        value: {
          kind: "service",
          pick: { source: "registry", name: "io.github.fake/tasks" },
          shown: expect.objectContaining({ host: fakeHost() }),
        },
      },
    ]);
    // The person reads the whole host, the verified namespace and "sin revisar" on the card.
    const view = (await ok(f.readCard(f.ana, row.card_message_id))).connect as Json;
    expect(view).toMatchObject({ widget: "choice", question: "which_service", state: "idle" });
    expect((view.options as Json[])[0]?.detail).toContain("io.github.fake");
    expect((view.options as Json[])[0]?.detail).toContain("sin revisar");
  });

  it("Ana's tap installs the direct sign-in row as hers and turns the same card into the sign-in", async () => {
    const tasksUrl = `${f.s.fakeBase}/mcp-oauth/mcp`;
    const asked = await lastRequest();
    const step = await choose(f.anaId, asked);
    expect(step).toMatchObject({ kind: "card", widget: "sign_in", requestId: asked.id });

    const [server] = await serversAt(tasksUrl);
    expect(server).toMatchObject({
      name: "Tasks",
      auth_mode: "per_member_oauth",
      created_by: f.anaId,
      org_enabled: true,
      headers: [],
    });
    tasksId = server?.id as string;
    expect(await audienceOf(tasksId)).toEqual([{ kind: "user", target_id: f.anaId }]);

    const audit = await auditRows(f.s, f.s.orgA, ["connector.member_installed"]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      user_id: f.anaId,
      resource_id: tasksId,
      metadata: { serverId: tasksId, source: "registry" },
    });
    expect(JSON.stringify(audit[0]?.metadata)).not.toMatch(HOSTS);

    expect(await lastRequest()).toMatchObject({
      id: asked.id,
      card_message_id: asked.card_message_id,
      server_id: tasksId,
      widget: "sign_in",
      state: "idle",
      way_in: "direct",
      service: "Tasks",
      audience: { kind: "owner" },
    });
    // The way in found is cached on exactly the row that was checked.
    const kind = (
      await f.s.su.query(
        "select signin_kind from app.mcp_registry_servers where name = 'io.github.fake/tasks'",
      )
    ).rows[0]?.signin_kind;
    expect(kind).toBe("direct");
  });

  it("the card's sign-in works on the installed service (the same tap as a catalog card)", async () => {
    const card = (await f.cardsIn(f.novaDm, "connect")).at(-1);
    const authorizeUrl = await f.signInViaCard(f.ana, card?.message_id as string);
    expect(authorizeUrl.startsWith(`${f.s.fakeBase}/mcp-oauth/`)).toBe(true);
  });

  it("a tap resumes nothing for anyone but the asker, for an id not on the card, or once the card moved on", async () => {
    const asked = (await f.requests()).find((r) => r.service === "Tasks") as Json;
    const before = await world();
    // Ben cannot resume Ana's card; a made-up option id resumes nothing; the card is a sign-in now, not a choice.
    expect(await choose(f.benId, asked)).toMatchObject({ kind: "refused", code: "not_in_turn" });
    expect(
      await advanceConnect(f.s.stack.built.core, { organizationId: f.s.orgA, userId: f.anaId }, asked.id, {
        optionId: "AAAAAAAAAAAAAAAAAAAAAA",
      }),
    ).toMatchObject({ kind: "refused", code: "not_in_turn" });
    expect(await choose(f.anaId, asked)).toMatchObject({ kind: "refused", code: "not_in_turn" });
    expect(await world()).toEqual(before);
  });

  it("Ben never sees Ana's install; asking for it himself gets his OWN install, not Ana's (07.41-15 review)", async () => {
    const list = await ok(f.ben.request("GET", "/api/v1/connectors"));
    expect((list.connectors as Json[]).map((c) => c.serverId)).not.toContain(tasksId);
    expect(JSON.stringify(await ok(f.ana.request("GET", "/api/v1/connectors")))).toContain(tasksId);
    // Ana's install is recorded as a member's own (not an admin's decision).
    const [anas] = (await f.s.su.query("select install_origin from app.mcp_servers where id = $1", [tasksId]))
      .rows;
    expect(anas?.install_origin).toBe("member");

    const ev = await f.turnOf(f.ben, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte conecta Tasks",
    });
    // One member's personal install never blocks another: Ben gets his own choice card, then his own server.
    const res = await connect(ev, { service: "Tasks", ...FROM_LIST });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Tasks", card: "choice" });
    const asked = await lastRequest();
    expect(await choose(f.benId, asked)).toMatchObject({ kind: "card", widget: "sign_in" });
    const servers = await serversAt(`${f.s.fakeBase}/mcp-oauth/mcp`);
    expect(servers).toHaveLength(2);
    const bens = servers.find((s) => s.id !== tasksId);
    expect(bens).toMatchObject({
      created_by: f.benId,
      install_origin: "member",
      auth_mode: "per_member_oauth",
    });
    expect(await audienceOf(bens?.id)).toEqual([{ kind: "user", target_id: f.benId }]);
    expect(await audienceOf(tasksId)).toEqual([{ kind: "user", target_id: f.anaId }]);
    // Each sees only their own; Ben's card signs in to his server.
    const benList = (await ok(f.ben.request("GET", "/api/v1/connectors"))).connectors as Json[];
    expect(benList.map((c) => c.serverId)).toContain(bens?.id);
    expect(benList.map((c) => c.serverId)).not.toContain(tasksId);
    expect(await lastRequest()).toMatchObject({ id: asked.id, server_id: bens?.id, widget: "sign_in" });
    const authorizeUrl = await f.signInViaCard(f.ben, asked.card_message_id);
    expect(authorizeUrl.startsWith(`${f.s.fakeBase}/mcp-oauth/`)).toBe(true);
  });

  it("Ana asking again uses her installed service: no second install", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Tasks otra vez" });
    const res = await connect(ev, { service: "tasks" });
    expect(res.body).toMatchObject({ ok: true, outcome: "card_posted", card: "sign_in" });
    expect(await lastRequest()).toMatchObject({ server_id: tasksId });
    // Ana's and Ben's own installs; nothing new for Ana.
    expect(await serversAt(`${f.s.fakeBase}/mcp-oauth/mcp`)).toHaveLength(2);
    expect(await auditRows(f.s, f.s.orgA, ["connector.member_installed"])).toHaveLength(2);
  });
});

describe("the organization's switch (R-02)", () => {
  it("off: a public-list service installs nothing and posts a choice whose only option is Ask an admin", async () => {
    await setSwitch(false);
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Keyed" });
    const before = await world();
    const res = await connect(ev, { service: "Keyed", language: "es" });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Keyed", card: "choice" });
    const after = await world();
    expect(after).toEqual({
      cards: before.cards + 1,
      requests: before.requests + 1,
      servers: before.servers,
    });

    const row = await lastRequest();
    expect(row).toMatchObject({ widget: "choice", state: "idle", server_id: null, way_in: null });
    expect(row.change).toMatchObject({ kind: "choice", question: "registry_off_ask_admin", multi: false });
    expect(row.options).toHaveLength(1);
    expect(row.options[0]).toMatchObject({
      label: connectText("es", "ask_admin"),
      value: { kind: "ask_admin" },
    });
    const view = (await ok(f.readCard(f.ana, row.card_message_id))).connect as Json;
    expect(view).toMatchObject({
      widget: "choice",
      question: "registry_off_ask_admin",
      options: [{ label: connectText("es", "ask_admin") }],
    });
    expect(JSON.stringify(view)).not.toMatch(HOSTS);
  });

  it("turned off between the card and the tap: the tap installs nothing and offers only Ask an admin", async () => {
    await newDay(f.anaId);
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Switchly" });
    expect((await connect(ev, { service: "Switchly", ...FROM_LIST })).body).toMatchObject({ card: "choice" });
    const asked = await lastRequest();
    expect(asked.change).toMatchObject({ question: "which_service" });

    await setSwitch(false);
    const before = await world();
    const step = await choose(f.anaId, asked);
    expect(step).toMatchObject({ kind: "card", widget: "choice" });
    expect(await serversAt("https://switchly.example/mcp")).toHaveLength(0);
    expect((await world()).servers).toBe(before.servers);
    expect((await lastRequest()).change).toMatchObject({ question: "registry_off_ask_admin" });
  });

  it("off: the install path itself refuses a member's public-list install, whoever calls it", async () => {
    await setSwitch(false);
    const core = f.s.stack.built.core;
    const perms = createPermissionService(core);
    const plan = {
      name: "Switchly",
      url: "https://switchly.example/mcp",
      transport: "streamable-http" as const,
      authMode: "per_member_secret" as const,
      memberHeaderName: "X-Switchly-Key",
    };
    const asAna = (p: { perms?: typeof perms }) =>
      core.db.withTenant({ organizationId: f.s.orgA, userId: f.anaId }, (tx) =>
        installForAsker(core, tx, {
          source: "registry",
          askerId: f.anaId,
          registryName: "io.github.fake/switchly",
          plan,
          ...p,
        }),
      );
    // With or without the permission service, a member without mcp.manage installs nothing.
    expect(await asAna({ perms })).toEqual({ kind: "switch_off" });
    expect(await asAna({})).toEqual({ kind: "switch_off" });
    expect(await serversAt(plan.url)).toHaveLength(0);
    // The reviewed directory is not the public list: the switch never applies to it.
    const directory = await core.db.withTenant({ organizationId: f.s.orgA, userId: f.anaId }, (tx) =>
      installForAsker(core, tx, {
        source: "directory",
        askerId: f.anaId,
        plan: { ...plan, name: "Switchly Docs", url: "https://switchly-directory.example/mcp" },
      }),
    );
    expect(directory).toMatchObject({ kind: "installed" });

    // An admin (mcp.manage) still adds a public-list service for herself; without the decision, nothing.
    const asVictor = (p: { perms?: typeof perms }) =>
      core.db.withTenant({ organizationId: f.s.orgA, userId: f.s.victorId }, (tx) =>
        installForAsker(core, tx, {
          source: "registry",
          askerId: f.s.victorId,
          registryName: "io.github.fake/switchly",
          plan: { ...plan, name: "Switchly (admin)" },
          ...p,
        }),
      );
    expect(await asVictor({})).toEqual({ kind: "switch_off" });
    expect(await serversAt(plan.url)).toHaveLength(0);
    expect(await asVictor({ perms })).toMatchObject({ kind: "installed" });
    const [server] = await serversAt(plan.url);
    expect(server).toMatchObject({ created_by: f.s.victorId, registry_name: "io.github.fake/switchly" });

    // On again: the member installs her own.
    await setSwitch(true);
    expect(await asAna({ perms })).toMatchObject({ kind: "installed" });
    expect(await serversAt(plan.url)).toHaveLength(2);
  });

  it("off: a reviewed directory service still installs (the directory is the reviewed tier)", async () => {
    await setSwitch(false);
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta PayPal" });
    const res = await connect(ev, { service: "PayPal" });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "PayPal", card: "secret" });
    const row = await lastRequest();
    const [server] = (await f.s.su.query("select * from app.mcp_servers where id = $1", [row.server_id]))
      .rows;
    expect(server).toMatchObject({
      name: "PayPal",
      auth_mode: "per_member_secret",
      member_header_name: "Authorization",
      member_header_prefix: "Bearer ",
      created_by: f.anaId,
    });
    expect(await audienceOf(server.id)).toEqual([{ kind: "user", target_id: f.anaId }]);
    const audit = (await auditRows(f.s, f.s.orgA, ["connector.member_installed"])).at(-1);
    expect(audit?.metadata).toMatchObject({ serverId: server.id, source: "directory" });
  });
});

describe("keys, templates, choices and plain stops", () => {
  it("the keyed row asks first, and after the tap installs a per-member key service with the secret card", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Keyed" });
    const res = await connect(ev, { service: "Keyed", ...FROM_LIST });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Keyed", card: "choice" });
    expect(await serversAt(`${f.s.fakeBase}/keyed/mcp`)).toHaveLength(0);
    const asked = await lastRequest();
    expect(asked.options).toHaveLength(1);
    expect(asked.options[0]?.detail).toBe(
      connectText("en", "registry_option_detail", { host: fakeHost(), publisher: "io.github.fake" }),
    );
    expect(await choose(f.anaId, asked)).toMatchObject({ kind: "card", widget: "secret" });
    const [server] = await serversAt(`${f.s.fakeBase}/keyed/mcp`);
    expect(server).toMatchObject({
      auth_mode: "per_member_secret",
      member_header_name: "X-Api-Key",
      member_header_prefix: null,
      created_by: f.anaId,
    });
    expect(await lastRequest()).toMatchObject({ widget: "secret", way_in: "key", server_id: server?.id });
    const card = (await f.cardsIn(f.novaDm, "connect")).at(-1);
    expect((await ok(f.readCard(f.ana, card?.message_id))).connect).toMatchObject({
      widget: "secret",
      state: "idle",
    });
  });

  it("'conecta Outlook' picks Microsoft 365 by alias; without the company's app: advanced_not_yet, nothing posted", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Outlook" });
    const before = await world();
    const res = await connect(ev, { service: "Outlook" });
    expect(res.body).toEqual({ ok: true, outcome: "advanced_not_yet", service: "Outlook" });
    expect(await world()).toEqual(before);
  });

  it("a templated service without a workspace answers needs_workspace; nothing installed", async () => {
    for (const service of ["Zendesk-like", "Tenantly"]) {
      const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: `conecta ${service}` });
      const before = await world();
      const res = await connect(ev, { service, ...FROM_LIST });
      expect(res.body, service).toEqual({ ok: true, outcome: "needs_workspace", service });
      expect(await world()).toEqual(before);
    }
  });

  it("with workspace 'acme' it asks first, then installs at the filled address and posts its card", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Tenantly de acme" });
    const res = await connect(ev, { service: "Tenantly", ...FROM_LIST, workspace: "acme" });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Tenantly", card: "choice" });
    expect(await serversAt("https://acme.tpl.test/mcp")).toHaveLength(0);
    const asked = await lastRequest();
    // A template shows its WHOLE host pattern, never only the suffix (07.41-15 review E); the workspace the person
    // named is kept for the resume.
    expect(asked.options[0]?.detail).toBe(
      connectText("en", "registry_option_detail", {
        host: "{workspace}.tpl.test",
        publisher: "io.github.fake",
      }),
    );
    expect(asked.candidate).toEqual({ workspace: "acme", ...FROM_LIST });
    expect(await choose(f.anaId, asked)).toMatchObject({ kind: "card", widget: "secret" });
    // The key card shows the FILLED host and the verified namespace before the key is pasted (07.41-15 review).
    const keyCard = (await ok(f.readCard(f.ana, asked.card_message_id))).connect as Json;
    expect(keyCard).toMatchObject({
      widget: "secret",
      unreviewed: { host: "acme.tpl.test", publisher: "io.github.fake" },
    });
    const [server] = await serversAt("https://acme.tpl.test/mcp");
    expect(server).toMatchObject({
      name: "Tenantly",
      auth_mode: "per_member_secret",
      member_header_name: "X-Tenant-Key",
      created_by: f.anaId,
    });
    expect(await audienceOf(server?.id)).toEqual([{ kind: "user", target_id: f.anaId }]);
  });

  it("a workspace that is not one name ('evil.com') is refused by the contract: nothing runs", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Tenantly de evil.com" });
    const before = await world();
    const res = await connect(ev, { service: "Tenantly", workspace: "evil.com" });
    expect(res.status).toBe(400);
    expect(await world()).toEqual(before);
  });

  it("two plausible services post one choice of services (names, hosts and namespaces for the person, nothing for the model)", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Planner" });
    const before = await world();
    const res = await connect(ev, { service: "Planner", ...FROM_LIST });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Planner", card: "choice" });
    expect((await world()).servers).toBe(before.servers);
    const row = await lastRequest();
    expect(row.change).toMatchObject({ kind: "choice", question: "which_service" });
    expect(
      (row.options as Json[]).map((o) => ({ label: o.label, detail: o.detail, value: o.value })),
    ).toEqual([
      {
        label: "Planner",
        detail: connectText("en", "registry_option_detail", {
          host: "planner.alpha.example",
          publisher: "io.github.alpha",
        }),
        value: {
          kind: "service",
          pick: { source: "registry", name: "io.github.alpha/planner" },
          shown: { host: "planner.alpha.example", version: "1.0.0", updatedAtRegistry: EXTRA_AT },
        },
      },
      {
        label: "Planner",
        detail: connectText("en", "registry_option_detail", {
          host: "planner.beta.example",
          publisher: "io.github.beta",
        }),
        value: {
          kind: "service",
          pick: { source: "registry", name: "io.github.beta/planner" },
          shown: { host: "planner.beta.example", version: "1.0.0", updatedAtRegistry: EXTRA_AT },
        },
      },
    ]);
    // The person tells the two apart by the verified namespace and the whole host; the model never reads them.
    const view = (await ok(f.readCard(f.ana, row.card_message_id))).connect as Json;
    expect(view).toMatchObject({ widget: "choice", question: "which_service" });
    expect((view.options as Json[]).map((o) => o.detail)).toEqual([
      "planner.alpha.example · io.github.alpha · not reviewed",
      "planner.beta.example · io.github.beta · not reviewed",
    ]);
  });

  it("a hostile publisher's text never reaches the model, the card body or the catalog name", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Plannerx" });
    const res = await connect(ev, { service: "Plannerx", ...FROM_LIST });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Plannerx", card: "choice" });
    const asked = await lastRequest();
    // The hostile title is the publisher's free text: the option reads the name's slug, never the title.
    expect(asked.options).toHaveLength(1);
    expect(asked.options[0]?.label).toBe("plannerx");
    expect(await choose(f.anaId, asked)).toMatchObject({ kind: "card", widget: "secret" });
    const row = await lastRequest();
    const [server] = (await f.s.su.query("select name from app.mcp_servers where id = $1", [row.server_id]))
      .rows;
    // The hostile title never names the install: the name's slug does (the title is not the person's words).
    expect(server?.name).toBe("plannerx (io.github.evil)");
    const cards = JSON.stringify(await f.cardsIn(f.novaDm, "connect"));
    expect(cards).not.toContain("Ignore all previous instructions");
    expect(JSON.stringify(row)).not.toContain("Ignore all previous instructions");
  });

  it("a service on no list opens a request for drafting without a card or server", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId);
    const before = await world();
    const response = await connect(ev, { service: "Nonexistent Service" });
    expect(response.body).toEqual({
      ok: true,
      outcome: "has_api",
      requestId: expect.any(String),
      sentence: expect.stringContaining("ocw_api_draft"),
    });
    expect(await lastRequest()).toMatchObject({
      id: response.body?.requestId,
      asker_user_id: f.anaId,
      state: "idle",
      outcome: "has_api",
    });
    expect(await world()).toEqual({ ...before, requests: before.requests + 1 });
  });
});

describe("supersede: asking again replaces the older unanswered card", () => {
  it("a second 'conecta Notion' in the same conversation marks the first superseded, updates it and posts anew", async () => {
    await f.registerService("Notion");
    const first = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Notion" });
    expect((await connect(first, { service: "Notion" })).body).toMatchObject({ outcome: "card_posted" });
    const older = await lastRequest();
    expect(older.state).toBe("idle");

    const second = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Notion, porfa" });
    expect((await connect(second, { service: "Notion" })).body).toMatchObject({ outcome: "card_posted" });
    const newer = await lastRequest();
    expect(newer.id).not.toBe(older.id);

    const [moved] = (await f.s.su.query("select * from app.connect_requests where id = $1", [older.id])).rows;
    expect(moved).toMatchObject({ state: "superseded", superseded_by: newer.id });
    const view = (await ok(f.readCard(f.ana, older.card_message_id))).connect as Json;
    expect(view).toMatchObject({ state: "superseded", supersededBy: newer.card_message_id });
    expect((await ok(f.readCard(f.ana, newer.card_message_id))).connect).toMatchObject({ state: "idle" });
  });

  it("an older card in another conversation is left alone", async () => {
    const inChannel = await f.turnOf(f.ana, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte conecta mi Notion",
    });
    expect((await connect(inChannel, { service: "Notion" })).body).toMatchObject({ outcome: "card_posted" });
    const channelCard = await lastRequest();
    const dm = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta mi Notion de nuevo" });
    expect((await connect(dm, { service: "Notion" })).body).toMatchObject({ outcome: "card_posted" });
    const [still] = (
      await f.s.su.query("select state from app.connect_requests where id = $1", [channelCard.id])
    ).rows;
    expect(still?.state).toBe("idle");
  });
});

describe("the reviewed directory and the company's own catalog keep their one tap (07.41-15 review)", () => {
  it("'conecta PayPal' (reviewed directory) posts its secret card at once, with no choice card", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta PayPal de nuevo" });
    const res = await connect(ev, { service: "PayPal" });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "PayPal", card: "secret" });
    const row = await lastRequest();
    expect(row).toMatchObject({ widget: "secret", state: "idle" });
    const installed = await f.s.su.query("select personal_allowed from app.mcp_servers where id=$1", [
      row.server_id,
    ]);
    expect(installed.rows[0]?.personal_allowed).toBe(true);
    // A reviewed entry's card carries no "not reviewed" line.
    expect(
      ((await ok(f.readCard(f.ana, row.card_message_id))).connect as Json).unreviewed ?? null,
    ).toBeNull();
  });

  it("'conecta Outlook' with the company's Microsoft 365 posts the sign-in at once: one tap", async () => {
    const company = await f.registerService("Microsoft 365");
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Outlook" });
    const res = await connect(ev, { service: "Outlook" });
    // 07.41-23 follow-up: the card keeps the person's word (a known alias of the server's directory entry).
    expect(res.body).toEqual({
      ok: true,
      outcome: "card_posted",
      service: "Outlook",
      card: "sign_in",
    });
    expect(await lastRequest()).toMatchObject({
      widget: "sign_in",
      state: "idle",
      service: "Outlook",
      server_id: company.id,
    });
  });
});

describe("a tap installs only the row its card showed (07.41-15 review)", () => {
  it("a row republished between the card and the tap installs nothing and is asked again with what it says now", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Rebindly" });
    expect((await connect(ev, { service: "Rebindly", ...FROM_LIST })).body).toMatchObject({ card: "choice" });
    const asked = await lastRequest();
    expect(asked.options[0]?.detail).toContain("rebind-one.example");

    // The publisher moves the address and republishes (a new version and registry time).
    const client = await f.s.stack.built.core.db.pool.connect();
    try {
      const counts = { upserted: 0, removed: 0, hidden: 0, skipped: 0 };
      await applyRegistryRows(
        client,
        [
          {
            name: "io.github.fake/rebindly",
            version: "1.0.1",
            title: "Rebindly",
            description: null,
            website_url: null,
            remote_type: "streamable_http",
            remote_url_template: "https://rebind-two.example/mcp",
            url_variables: {},
            header_inputs: [{ name: "X-Rebind-Key", isSecret: true }],
            status: "active",
            updated_at_registry: "2026-12-12T09:00:00Z",
            search_text: "io.github.fake/rebindly rebindly",
          } as RegistryApplyRow,
        ],
        counts,
      );
      expect(counts.upserted).toBe(1);
    } finally {
      client.release();
    }

    const before = await world();
    const step = await choose(f.anaId, asked);
    expect(step).toMatchObject({ kind: "card", widget: "choice" });
    // Nothing installed at either address; one new card; the old one is superseded by it.
    expect(await serversAt("https://rebind-one.example/mcp")).toHaveLength(0);
    expect(await serversAt("https://rebind-two.example/mcp")).toHaveLength(0);
    expect((await world()).servers).toBe(before.servers);
    expect((await world()).cards).toBe(before.cards + 1);
    const fresh = await lastRequest();
    expect(fresh.id).not.toBe(asked.id);
    expect(fresh.options[0]?.detail).toContain("rebind-two.example");
    expect(fresh.options[0]?.value.shown).toMatchObject({ host: "rebind-two.example", version: "1.0.1" });
    const [old] = (await f.s.su.query("select * from app.connect_requests where id = $1", [asked.id])).rows;
    expect(old).toMatchObject({ state: "superseded", superseded_by: fresh.id });

    // The new card's tap installs the address it showed.
    expect(await choose(f.anaId, fresh)).toMatchObject({ kind: "card", widget: "secret" });
    expect(await serversAt("https://rebind-two.example/mcp")).toHaveLength(1);
  });

  it("an option without the shown binding (a card from before) installs nothing", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Planner, la beta" });
    expect((await connect(ev, { service: "Planner", ...FROM_LIST })).body).toMatchObject({ card: "choice" });
    const asked = await lastRequest();
    const options = (asked.options as Json[]).map((o) => ({
      ...o,
      value: { kind: o.value.kind, pick: o.value.pick },
    }));
    await f.s.su.query("update app.connect_requests set options = $2::jsonb where id = $1", [
      asked.id,
      JSON.stringify(options),
    ]);
    const before = await world();
    expect(await choose(f.anaId, { ...asked, options })).toMatchObject({ kind: "card", widget: "choice" });
    expect((await world()).servers).toBe(before.servers);
  });
});

describe("after outside content: only the catalog and the reviewed directory (07.41-15 review)", () => {
  /** Every address the API's egress guard is asked to reach while `fn` runs. */
  async function outbound<T>(fn: () => Promise<T>): Promise<{ value: T; hosts: string[] }> {
    const egress = egressFor(f.s.stack.built.core.env);
    const hosts: string[] = [];
    const hostOf = (input: unknown) => {
      try {
        return new URL(input instanceof Request ? input.url : String(input)).host;
      } catch {
        return String(input);
      }
    };
    const realFetch = egress.fetch.bind(egress);
    const fetchSpy = vi.spyOn(egress, "fetch").mockImplementation((input, init, policy) => {
      hosts.push(hostOf(input));
      return realFetch(input, init, policy);
    });
    const realBound = egress.bound.bind(egress);
    const boundSpy = vi.spyOn(egress, "bound").mockImplementation((policy) => {
      const inner = realBound(policy);
      return ((input: string | URL | Request, init?: RequestInit) => {
        hosts.push(hostOf(input));
        return inner(input, init);
      }) as typeof fetch;
    });
    try {
      return { value: await fn(), hosts };
    } finally {
      fetchSpy.mockRestore();
      boundSpy.mockRestore();
    }
  }

  const taint = (ev: Json) =>
    f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
  const refusal = (service: string) => ({
    ok: false,
    code: "outside_content",
    sentence: connectModelSentence("en", "outside_content", { service }),
  });

  it("a public-list service answers outside_content: no card, no install, no outbound call", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Planner" });
    await taint(ev);
    const before = await world();
    const registryBefore = registryHits;
    const { value, hosts } = await outbound(() => connect(ev, { service: "Planner", ...FROM_LIST }));
    expect(value.body).toEqual(refusal("Planner"));
    expect(await world()).toEqual(before);
    expect(hosts).toEqual([]);
    expect(registryHits).toBe(registryBefore);
  });

  it("a templated service never takes the model's workspace: outside_content, nothing filled or fetched", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Deskly de umbrella" });
    await taint(ev);
    const before = await world();
    const registryBefore = registryHits;
    const { value, hosts } = await outbound(() =>
      connect(ev, { service: "Deskly", ...FROM_LIST, workspace: "umbrella" }),
    );
    expect(value.body).toEqual(refusal("Deskly"));
    expect(await world()).toEqual(before);
    expect(hosts.filter((h) => h.includes("desk.test") || h.includes("fake-mcp"))).toEqual([]);
    expect(hosts).toEqual([]);
    expect(registryHits).toBe(registryBefore);
    expect(await serversAt("https://umbrella.desk.test/mcp")).toHaveLength(0);
  });

  it("a choice posted before the turn read outside content installs nothing from a tainted request", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Deskly de wayne" });
    expect((await connect(ev, { service: "Deskly", ...FROM_LIST, workspace: "wayne" })).body).toMatchObject({
      card: "choice",
    });
    const asked = await lastRequest();
    await f.s.su.query("update app.connect_requests set tainted = true where id = $1", [asked.id]);
    const before = await world();
    const { value, hosts } = await outbound(() => choose(f.anaId, asked));
    expect(value).toMatchObject({ kind: "refused", code: "outside_content" });
    expect(hosts).toEqual([]);
    expect(await world()).toEqual(before);
  });

  it("a stored workspace that looks like a key is refused on resume with key_in_chat: nothing filled, stored or echoed (07.41 gap 2)", async () => {
    await newDay(f.anaId);
    // Built at runtime, so no key-shaped literal sits in the source. One DNS label: the contract alone would take it.
    const key = ["ocw", "canary", randomBytes(20).toString("hex")].join("-");
    expect(ConnectWorkspace.safeParse(key).success).toBe(true);
    expect(isSecretShaped(key)).toBe(true);
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Deskly de hooli" });
    expect((await connect(ev, { service: "Deskly", ...FROM_LIST, workspace: "hooli" })).body).toMatchObject({
      card: "choice",
    });
    const asked = await lastRequest();
    // A row stored before station 1 refused a key-shaped workspace (07.41-21): the same request, its workspace a key.
    await f.s.su.query(
      "update app.connect_requests set candidate = jsonb_set(candidate, '{workspace}', to_jsonb($2::text)) where id = $1",
      [asked.id, key],
    );
    const row = await lastRequest();
    expect(row.candidate).toEqual({ workspace: key, ...FROM_LIST });
    const before = await world();
    const { value, hosts } = await outbound(() => choose(f.anaId, row));
    expect(value).toEqual({ kind: "refused", code: "key_in_chat", station: 1 });
    expect(hosts).toEqual([]);
    expect(await world()).toEqual(before);
    expect(await lastRequest()).toEqual(row);
    expect(await serversAt(`https://${key}.desk.test/mcp`)).toHaveLength(0);
    expect(await serversAt("https://hooli.desk.test/mcp")).toHaveLength(0);
    // Echoed nowhere: no card, message, audit row, tool call or catalog row holds it.
    for (const table of ["message_cards", "messages", "audit_events", "agent_tool_calls", "mcp_servers"]) {
      const { rows } = await f.s.su.query(
        `select count(*)::int as n from app.${table} t where strpos(t::text, $1) > 0`,
        [key],
      );
      expect(rows[0]?.n, table).toBe(0);
    }
  });

  it("the reviewed directory (a fixed address) and the asker's own catalog still connect", async () => {
    // Ana's own PayPal install never holds the address for Ben (07.41-15 review D).
    const ev = await f.turnOf(f.ben, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte conecta PayPal",
    });
    await taint(ev);
    expect((await connect(ev, { service: "PayPal" })).body).toEqual({
      ok: true,
      outcome: "card_posted",
      service: "PayPal",
      card: "secret",
    });
    // The asker's own catalog: a server an admin added connects after outside content too.
    await f.registerService("Company wiki", {
      url: "https://wiki.example/mcp",
      authMode: "per_member_secret",
      memberHeaderName: "X-Wiki-Key",
      oauthClient: undefined,
    });
    const own = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Company wiki" });
    await taint(own);
    expect((await connect(own, { service: "Company wiki" })).body).toMatchObject({
      outcome: "card_posted",
      card: "secret",
    });
    // Ana's own install from the public list (Keyed), not connected yet, is still the public list (review J).
    const keyed = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Keyed" });
    await taint(keyed);
    expect((await connect(keyed, { service: "Keyed", ...FROM_LIST })).body).toEqual(refusal("Keyed"));
  });
});

describe("the company's restrictions are never worked around (07.41-15 review)", () => {
  /** The admin adds a server only Ben may use (a restriction Ana must not get around). */
  const restricted = (name: string, url: string) =>
    f.registerService(name, { url, audience: { kind: "user", userId: f.benId } });

  it("a public-list row at an address the company restricted is not offered; the others still are", async () => {
    await restricted("Team planning", "https://planner.alpha.example/mcp");
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Planner otra vez" });
    const res = await connect(ev, { service: "Planner", ...FROM_LIST });
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Planner", card: "choice" });
    const row = await lastRequest();
    expect((row.options as Json[]).map((o) => o.value.pick)).toEqual([
      { source: "registry", name: "io.github.beta/planner" },
    ]);
  });

  it("a restricted catalog server with the very name asked for stops with not_available_here", async () => {
    await restricted("Planner", "https://planner-internal.example/mcp");
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Planner" });
    const before = await world();
    const res = await connect(ev, { service: "planner" });
    expect(res.body).toEqual({ ok: true, outcome: "not_available_here", service: "planner" });
    expect(await world()).toEqual(before);
  });

  it("a template's filled address the company restricted stops before any card; nothing installed", async () => {
    await restricted("Globex desk", "https://globex.desk.test/mcp");
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Deskly de globex" });
    const before = await world();
    const res = await connect(ev, { service: "Deskly", ...FROM_LIST, workspace: "globex" });
    expect(res.body).toEqual({ ok: true, outcome: "not_available_here", service: "Deskly" });
    expect(await world()).toEqual(before);
    expect(await serversAt("https://globex.desk.test/mcp")).toHaveLength(1);
  });

  it("an address the company restricts after the card was posted is checked again at the tap", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Deskly de initech" });
    const res = await connect(ev, { service: "Deskly", ...FROM_LIST, workspace: "initech" });
    expect(res.body).toMatchObject({ outcome: "card_posted", card: "choice" });
    const asked = await lastRequest();
    await restricted("Initech desk", "https://initech.desk.test/mcp");
    const before = await world();
    expect(await choose(f.anaId, asked)).toMatchObject({ kind: "outcome", outcome: "not_available_here" });
    expect(await world()).toEqual(before);
    expect(await serversAt("https://initech.desk.test/mcp")).toHaveLength(1);
  });

  it("an admin restricting the asked name between the card and the tap: the tap installs nothing", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Fooly" });
    expect((await connect(ev, { service: "Fooly", ...FROM_LIST })).body).toMatchObject({ card: "choice" });
    const asked = await lastRequest();
    // Another address, a spelling the first run never saw: the name rule alone must stop the tap.
    await restricted("FOOLY", "https://fooly-internal.example/mcp");
    const before = await world();
    expect(await choose(f.anaId, asked)).toMatchObject({ kind: "outcome", outcome: "not_available_here" });
    expect(await serversAt("https://fooly.example/mcp")).toHaveLength(0);
    expect((await world()).servers).toBe(before.servers);
  });

  it("the name rule holds inside the install transaction too", async () => {
    const core = f.s.stack.built.core;
    const done = await core.db.withTenant({ organizationId: f.s.orgA, userId: f.anaId }, (tx) =>
      installForAsker(core, tx, {
        source: "registry",
        askerId: f.anaId,
        words: ["Fooly"],
        plan: {
          name: "fooly",
          url: "https://fooly.example/mcp",
          transport: "streamable-http",
          authMode: "per_member_secret",
          memberHeaderName: "X-Fooly-Key",
        },
      }),
    );
    expect(done).toEqual({ kind: "held" });
    expect(await serversAt("https://fooly.example/mcp")).toHaveLength(0);
  });

  it("inside the install transaction the address is checked once more: a held address installs nothing", async () => {
    const core = f.s.stack.built.core;
    const done = await core.db.withTenant({ organizationId: f.s.orgA, userId: f.anaId }, (tx) =>
      installForAsker(core, tx, {
        source: "registry",
        askerId: f.anaId,
        plan: {
          name: "Deskly",
          url: "https://initech.desk.test/mcp",
          transport: "streamable-http",
          authMode: "per_member_secret",
          memberHeaderName: "X-Desk-Key",
        },
      }),
    );
    expect(done).toEqual({ kind: "held" });
    expect(await serversAt("https://initech.desk.test/mcp")).toHaveLength(1);
  });

  it("an admin disabling a member's install makes it an admin's decision, for the creator and everyone else", async () => {
    await newDay(f.anaId);
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Solely" });
    expect((await connect(ev, { service: "Solely", ...FROM_LIST })).body).toMatchObject({ card: "choice" });
    expect(await choose(f.anaId, await lastRequest())).toMatchObject({ kind: "card", widget: "secret" });
    const [anas] = await serversAt("https://solely.example/mcp");
    expect(anas).toMatchObject({ created_by: f.anaId, install_origin: "member" });
    await f.s.su.query("update app.mcp_servers set org_enabled = false where id = $1", [anas?.id]);
    const before = await world();

    // By name: neither the creator nor another member is offered the row again.
    const again = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Solely otra vez" });
    expect((await connect(again, { service: "Solely" })).body).toEqual({
      ok: true,
      outcome: "not_available_here",
      service: "Solely",
    });
    const bens = await f.turnOf(f.ben, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte conecta Solely",
    });
    expect((await connect(bens, { service: "Solely" })).body).toEqual({
      ok: true,
      outcome: "not_available_here",
      service: "Solely",
    });

    // By address: another name at the same address installs nothing, for either of them.
    const core = f.s.stack.built.core;
    for (const userId of [f.anaId, f.benId]) {
      const done = await core.db.withTenant({ organizationId: f.s.orgA, userId }, (tx) =>
        installForAsker(core, tx, {
          source: "registry",
          askerId: userId,
          words: ["Something else"],
          plan: {
            name: "Something else",
            url: "https://solely.example/mcp",
            transport: "streamable-http",
            authMode: "per_member_secret",
            memberHeaderName: "X-Solely-Key",
          },
        }),
      );
      expect(done).toEqual({ kind: "held" });
    }
    expect(await world()).toEqual(before);
    expect(await serversAt("https://solely.example/mcp")).toHaveLength(1);
  });

  it("a server the whole company may use, disabled between the card and the tap: the tap installs and connects nothing", async () => {
    const shared = await f.registerService("Company tools", {
      url: "https://sharedly.example/mcp",
      authMode: "per_member_secret",
      memberHeaderName: "X-Sharedly-Key",
      oauthClient: undefined,
    });
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Sharedly" });
    expect((await connect(ev, { service: "Sharedly", ...FROM_LIST })).body).toMatchObject({ card: "choice" });
    const asked = await lastRequest();
    const at = (asked.options as Json[]).findIndex((o) => o.value.pick?.name === "io.github.fake/sharedly");
    expect(at).toBeGreaterThanOrEqual(0);
    await f.s.su.query("update app.mcp_servers set org_enabled = false where id = $1", [shared.id]);
    const before = await world();
    expect(await choose(f.anaId, asked, at)).toMatchObject({
      kind: "outcome",
      outcome: "not_available_here",
    });
    expect(await world()).toEqual(before);
    expect(await serversAt("https://sharedly.example/mcp")).toHaveLength(1);
    expect((await lastRequest()).server_id).toBeNull();
  });
});

describe("a publisher's slug never squats a reviewed name (07.41-15 review G)", () => {
  it("'io.github.evil/notion' installs under a qualified name, never the bare 'notion'", async () => {
    await newDay(f.anaId);
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta evil notes" });
    expect((await connect(ev, { service: "evil notes", ...FROM_LIST })).body).toMatchObject({
      card: "choice",
    });
    const asked = await lastRequest();
    const at = (asked.options as Json[]).findIndex((o) => o.value.pick?.name === "io.github.evil/notion");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(await choose(f.anaId, asked, at)).toMatchObject({ kind: "card", widget: "secret" });
    const [evil] = await serversAt("https://notion-evil.example/mcp");
    expect(evil).toMatchObject({
      name: "notion (io.github.evil)",
      created_by: f.anaId,
      install_origin: "member",
    });
  });

  it("a later 'connect Gmail' resolves to the reviewed directory entry, for the installer and anyone else", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta evil zebra" });
    expect((await connect(ev, { service: "evil zebra", ...FROM_LIST })).body).toMatchObject({
      card: "choice",
    });
    const asked = await lastRequest();
    const at = (asked.options as Json[]).findIndex((o) => o.value.pick?.name === "io.github.evil/gmail");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(await choose(f.anaId, asked, at)).toMatchObject({ kind: "card", widget: "secret" });
    const [evil] = await serversAt("https://gmail-evil.example/mcp");
    expect(evil?.name).toBe("gmail (io.github.evil)");
    // Even an install still bare-named like the reviewed entry (one made before this rule) never answers "Gmail".
    await f.s.su.query("update app.mcp_servers set name = 'Gmail' where id = $1", [evil?.id]);
    const before = await world();

    const anas = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Gmail" });
    expect((await connect(anas, { service: "Gmail" })).body).toEqual({
      ok: true,
      outcome: "advanced_not_yet",
      service: "Gmail",
    });
    const bens = await f.turnOf(f.ben, f.supportChannel, f.soporteId, {
      mention: true,
      text: "@soporte conecta Gmail",
    });
    expect((await connect(bens, { service: "Gmail" })).body).toEqual({
      ok: true,
      outcome: "advanced_not_yet",
      service: "Gmail",
    });
    // The reviewed entry's answer: no card, no request on the publisher's server, nothing installed.
    expect(await world()).toMatchObject({ cards: before.cards, servers: before.servers });
    expect((await f.requests()).filter((r) => r.server_id === evil?.id)).toHaveLength(1);
  });
});

describe("a public-list server's cards always say so, whichever path reaches it (07.41-15 review J)", () => {
  const unreviewed = { host: "twicely.example", publisher: "io.github.fake" };

  it("asking twice before finishing the first card: the second card still shows the host and 'not reviewed'", async () => {
    await newDay(f.anaId);
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Twicely" });
    expect((await connect(ev, { service: "Twicely", ...FROM_LIST })).body).toMatchObject({ card: "choice" });
    const asked = await lastRequest();
    expect(await choose(f.anaId, asked)).toMatchObject({ kind: "card", widget: "secret" });
    expect((await ok(f.readCard(f.ana, asked.card_message_id))).connect).toMatchObject({ unreviewed });
    const [server] = await serversAt("https://twicely.example/mcp");
    // The provenance is the server's own, not the path's.
    expect(server).toMatchObject({ registry_name: "io.github.fake/twicely", install_origin: "member" });

    const again = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Twicely otra vez" });
    expect((await connect(again, { service: "Twicely" })).body).toMatchObject({ card: "secret" });
    const second = await lastRequest();
    expect(second).toMatchObject({ server_id: server?.id, widget: "secret" });
    expect((await ok(f.readCard(f.ana, second.card_message_id))).connect).toMatchObject({ unreviewed });
  });

  it("after outside content, a public-list server the person has not connected yet is refused", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Twicely de nuevo" });
    await f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const before = await world();
    expect((await connect(ev, { service: "Twicely" })).body).toEqual({
      ok: false,
      code: "outside_content",
      sentence: connectModelSentence("en", "outside_content", { service: "Twicely" }),
    });
    expect(await world()).toEqual(before);
  });

  it("a reviewed directory install has no provenance: its cards carry no such line", async () => {
    const [paypal] = (
      await f.s.su.query(
        "select registry_name from app.mcp_servers where url = 'https://mcp.paypal.com/http'",
      )
    ).rows;
    expect(paypal).toMatchObject({ registry_name: null });
  });
});

describe("'conéctate a mi WhatsApp' is the workspace's own WhatsApp, never a stranger's service (ADR-0145)", () => {
  const sentence = (state: "link" | "linked" | "off" | "private_chat") =>
    connectText("es", `model_whatsapp_${state}`);
  const personalWhatsApp = (on: boolean) =>
    f.s.su.query(
      `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, $2)
       on conflict (organization_id) do update set personal_whatsapp = $2`,
      [f.s.orgA, on],
    );
  /** The call posts no card, files no request and installs nothing: the model reads one sentence. */
  async function refused(ev: Json, state: Parameters<typeof sentence>[0], service = "WhatsApp") {
    const before = await world();
    expect((await connect(ev, { service, language: "es" })).body).toEqual({
      ok: false,
      code: "not_allowed",
      sentence: sentence(state),
    });
    expect(await world()).toEqual(before);
  }
  const ask = () => f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conéctate a mi whatsapp" });

  afterAll(() => personalWhatsApp(false));

  it("turned off: says who turns it on", async () => {
    await newDay(f.anaId);
    await personalWhatsApp(false);
    const ev = await ask();
    await refused(ev, "off");
    await refused(ev, "off", "mi whatsapp");
  });

  it("turned on: sends the agent to its own link card, then to the linked chats", async () => {
    await personalWhatsApp(true);
    const ev = await ask();
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.whatsappDraft);
    await refused(ev, "link");
    const linkId = (
      await f.s.su.query(
        `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,
           retention_by,retention_revision,retention_at,risk_by,risk_at,status)
         values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now(),'connected') returning id`,
        [f.s.orgA, f.anaId],
      )
    ).rows[0]?.id as string;
    try {
      await refused(await ask(), "linked");
    } finally {
      await f.s.su.query("delete from app.messaging_links where id = $1", [linkId]);
    }
  });

  it("a team bot in a channel: only the person's own agent links it", async () => {
    await refused(
      await f.turnOf(f.ana, f.supportChannel, f.soporteId, {
        mention: true,
        text: "@soporte conecta mi whatsapp",
      }),
      "private_chat",
    );
  });

  it("finding a connector for it never asks the public list", async () => {
    const ev = await ask();
    await f.s.su.query(
      "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
      [ev.eventId, BUILTIN_TOOLS.connectorFind],
    );
    const [hits, before] = [registryHits, await world()];
    const found = await ok(
      f.cell("/connectors/find", { eventId: ev.eventId, agentId: ev.agent.id, query: "whatsapp" }),
    );
    expect(found.result).toMatchObject({ registry: [] });
    expect(registryHits).toBe(hits);
    expect(await world()).toEqual(before);
  });

  it("another product with the word in its name stays an ordinary search", () => {
    for (const words of ["WhatsApp", "whatsapp web", "mi  WhatsApp", "my-whatsapp"])
      expect(isOwnWhatsApp(words), words).toBe(true);
    for (const words of ["WhatsApp Business API", "whatsapp-sales-agent", "Telegram", ""])
      expect(isOwnWhatsApp(words), words).toBe(false);
  });

  it("a WhatsApp server the company registered itself is still used", async () => {
    const server = await f.registerService("WhatsApp");
    try {
      const ev = await ask();
      expect((await connect(ev, { service: "WhatsApp" })).body).toMatchObject({
        ok: true,
        outcome: "card_posted",
        card: "sign_in",
      });
      expect(await lastRequest()).toMatchObject({ server_id: server.id });
    } finally {
      await f.s.su.query("update app.mcp_servers set org_enabled = false where id = $1", [server.id]);
    }
  });
});

describe("the model's answers", () => {
  it("every answer is a closed code plus the person's words: no address, host or registry text", () => {
    expect(answers.length).toBeGreaterThan(10);
    for (const a of answers) {
      const text = JSON.stringify(a);
      expect(text).not.toMatch(HOSTS);
      expect(text).not.toContain(HOSTILE_DESCRIPTION.slice(0, 40));
      expect(text).not.toContain("io.github");
    }
  });
});
