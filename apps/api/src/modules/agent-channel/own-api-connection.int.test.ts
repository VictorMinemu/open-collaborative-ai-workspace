import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { type Json, ok } from "../../testing-connectors";
import { applyRegistryRows, type RegistryApplyRow } from "../connectors/registry-mirror";

/**
 * ADR-0194: "connect X" for a service without an official connection. The agent builds the company's own connection
 * from the service's documentation; strangers' servers in the public list never stand in the way, and a turn that read
 * the documentation first can still finish for a team the person named.
 */

vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 });

let f: ConnectFixture;
let support = "";

const row = (name: string, title: string, url: string): RegistryApplyRow =>
  ({
    name,
    version: "1.0.0",
    title,
    description: null,
    website_url: null,
    remote_type: "streamable_http",
    remote_url_template: url,
    url_variables: {},
    header_inputs: [{ name: "X-Api-Key", isSecret: true }],
    status: "active",
    updated_at_registry: "2026-12-10T09:00:00Z",
    search_text: `${name} ${title}`.toLowerCase(),
  }) as RegistryApplyRow;

const requestOf = async (id: string) =>
  (await f.s.su.query("select * from app.connect_requests where id = $1", [id])).rows[0] as Json;
const taint = (ev: Json) =>
  f.s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);

beforeAll(async () => {
  f = await startConnectFixture({ OCW_COMPOSIO_BASE_URL: "off" });
  const client = await f.s.stack.built.core.db.pool.connect();
  try {
    const counts = { upserted: 0, removed: 0, hidden: 0, skipped: 0 };
    await applyRegistryRows(
      client,
      [
        // Two strangers' servers named like the service, neither at its own domain.
        row("io.github.one/helpwoot-mcp", "Helpwoot", "https://helpwoot.one.example/mcp"),
        row("io.github.two/helpwoot", "Helpwoot tools", "https://tools.two.example/mcp"),
      ],
      counts,
    );
    expect(counts.upserted).toBe(2);
  } finally {
    client.release();
  }
  const unit = (kind: string, name: string, parentId: string | null) =>
    ok(f.s.victor.request("POST", "/api/v1/units", { kind, name, parentId }));
  support = (await unit("team", "Guest care", (await unit("department", "Operations", null)).id)).id;
}, 240_000);

afterAll(async () => {
  await f?.stop();
});

describe("a service only strangers publish a server for", () => {
  it("goes to the company's own connection, and says that others exist", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Helpwoot" });
    const res = await f.connect(ev, { service: "Helpwoot" });
    expect(res.body).toMatchObject({ ok: true, outcome: "has_api", requestId: expect.any(String) });
    expect(res.body?.sentence).toMatch(/2 unreviewed options.*public_list/u);
    expect(await f.cardsIn(f.novaDm, "connect")).toHaveLength(0);
  });

  it("goes straight there when the person asked for it", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "crea tú la conexión con Helpwoot" });
    const res = await f.connect(ev, { service: "Helpwoot", way: "own_api" });
    expect(res.body).toMatchObject({ outcome: "has_api" });
    expect(res.body?.sentence).not.toContain("unreviewed");
  });

  it("shows the unreviewed servers when the person asks to see them", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "enséñame los que hay sin revisar" });
    const res = await f.connect(ev, { service: "Helpwoot", way: "public_list" });
    expect(res.body).toMatchObject({ outcome: "card_posted", card: "choice" });
  });

  it("does so too after the turn read the documentation", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Helpwoot" });
    await taint(ev);
    const res = await f.connect(ev, { service: "Helpwoot" });
    expect(res.body).toMatchObject({ outcome: "has_api", requestId: expect.any(String) });
    expect(await requestOf(res.body?.requestId)).toMatchObject({
      tainted: true,
      audience: { kind: "owner" },
    });
  });
});

describe("for a team, after reading the documentation", () => {
  let atlas: Json;
  beforeAll(async () => {
    atlas = await ok(f.s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
    await f.s.su.query("update app.agents set status = 'ready' where id = $1", [atlas.agent.id]);
  });

  it("keeps the team the person wrote, and the mark", async () => {
    const ev = await f.turnOf(f.s.victor, atlas.dmId, atlas.agent.id, {
      text: "Conecta Helpwoot para el equipo Guest care",
    });
    await taint(ev);
    const res = await f.connect(ev, { service: "Helpwoot", for: { kind: "teams", names: ["Guest care"] } });
    expect(res.body).toMatchObject({ outcome: "has_api", requestId: expect.any(String) });
    expect(await requestOf(res.body?.requestId)).toMatchObject({
      tainted: true,
      audience: { kind: "units", unitIds: [support] },
    });
  });

  it("keeps a team the person did not write for the card, where they confirm it", async () => {
    const ev = await f.turnOf(f.s.victor, atlas.dmId, atlas.agent.id, { text: "Conecta Helpwoot" });
    await taint(ev);
    const res = await f.connect(ev, { service: "Helpwoot", for: { kind: "teams", names: ["Guest care"] } });
    expect(res.body).toMatchObject({ outcome: "has_api" });
    expect(await requestOf(res.body?.requestId)).toMatchObject({ tainted: true });
  });

  it("offers nobody without the right to share a way around it", async () => {
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "Conecta Helpwoot" });
    await taint(ev);
    const cards = (await f.cardsIn(f.novaDm, "connect")).length;
    const res = await f.connect(ev, { service: "Helpwoot", for: { kind: "company" } });
    expect(res.body).toMatchObject({ ok: false, code: "outside_content" });
    expect(await f.cardsIn(f.novaDm, "connect")).toHaveLength(cards);
  });

  it.each([
    ["a reviewed service", { service: "Notion", for: { kind: "teams", names: ["Guest care"] } }],
    [
      "the public list",
      { service: "Helpwoot", way: "public_list", for: { kind: "teams", names: ["Guest care"] } },
    ],
    ["a bot's fixed account", { service: "Helpwoot", for: { kind: "bot", name: "Atlas" } }],
  ])("never shares %s after outside content", async (_what, input) => {
    const ev = await f.turnOf(f.s.victor, atlas.dmId, atlas.agent.id, { text: "Conecta esto" });
    await taint(ev);
    const res = await f.connect(ev, input);
    expect(res.body).toMatchObject({ ok: false, code: "outside_content" });
  });
});
