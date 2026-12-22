import { CONNECT_COPY, CONNECTOR_DIRECTORY, FORMER_MEMBER_NAME, FORMER_TEAM_NAME } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { type Json, join, ok } from "../../testing-connectors";
import { type ConnectRequestRow, loadConnectRequest, supersede, transition } from "./connect-requests";
import { updateConnectCard } from "./connect-view";

/**
 * 07.41-06 (D-03, R-04; T-07.41-06-02, -04): the views against the real tables, as the asker's own tenant transaction
 * (the card's REST snapshot). Audience lines name the teams and people the viewer may see, count the active people an
 * audience reaches (a team counts the teams below it), read "Former team" / "Former member" for a deleted unit or a
 * deactivated member, and never carry an id. A newer request supersedes the asker's own open cards for the same service
 * and label only, never another person's or a done one.
 *
 * Real PostgreSQL + Redis; the fake OAuth-protected MCP server, as in connect-ask.
 */

let f: ConnectFixture;
let gusId = "";
const unit: Record<string, string> = {};

const core = () => f.s.stack.built.core;
const asAna = <T>(fn: Parameters<ReturnType<typeof core>["db"]["withTenant"]>[1]) =>
  core().db.withTenant({ organizationId: f.s.orgA, userId: f.anaId }, fn) as Promise<T>;

/** `who` asks `agentId` in `conversationId` to connect `body`; answers the new request row (superuser read). */
async function ask(
  who: TestClient,
  conversationId: string,
  agentId: string,
  body: Json,
  opts: { mention?: boolean; text?: string } = {},
): Promise<Json> {
  const before = new Set((await f.requests()).map((r) => r.id as string));
  const ev = await f.turnOf(who, conversationId, agentId, opts);
  const res = await f.connect(ev, body);
  expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, outcome: "card_posted" });
  const row = (await f.requests()).find((r) => !before.has(r.id as string));
  if (!row) throw new Error("no new request");
  return row;
}

const setAudience = (requestId: string, audience: unknown, language = "en") =>
  f.s.su.query("update app.connect_requests set audience = $2::jsonb, language = $3 where id = $1", [
    requestId,
    JSON.stringify(audience),
    language,
  ]);

const anaView = async (messageId: string) => (await ok(f.readCard(f.ana, messageId))).connect as Json;

beforeAll(async () => {
  f = await startConnectFixture();
  await f.registerService("Notion");
  const mk = async (kind: string, name: string, parentId: string | null) =>
    (await ok(f.s.victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;
  unit.ops = await mk("department", "Ops", null);
  unit.soporte = await mk("team", "Soporte", unit.ops);
  unit.n2 = await mk("team", "Soporte N2", unit.soporte);
  unit.temp = await mk("team", "Temp", unit.ops);
  for (const [unitId, userId] of [
    [unit.soporte, f.anaId],
    [unit.soporte, f.benId],
    [unit.n2, f.s.samId],
  ] as const) {
    await ok(f.s.victor.request("POST", `/api/v1/units/${unitId}/members`, { userId, role: "member" }));
  }
  gusId = (await join(f.s, "gus@example.test", "Gus Grey"))[1];
  // A deleted unit and a deactivated member: the request keeps their ids.
  await ok(f.s.victor.request("DELETE", `/api/v1/units/${unit.temp}`));
  await f.s.su.query(
    "update app.org_members set deactivated_at = now() where organization_id = $1 and user_id = $2",
    [f.s.orgA, gusId],
  );
}, 240_000);

afterAll(async () => {
  await f?.stop();
});

describe("audience lines name what the asker may see, with counts (R-04; T-07.41-06-02)", () => {
  let request: Json;

  beforeAll(async () => {
    request = await ask(f.ana, f.novaDm, f.novaId, { service: "Notion" });
  });

  it("one team plus a deleted one: Soporte and Former team; Soporte reaches its members and those below it", async () => {
    await setAudience(request.id, { kind: "units", unitIds: [unit.temp, unit.soporte] });
    const view = await anaView(request.card_message_id);
    expect(view).toMatchObject({ viewerIsAsker: true, widget: "sign_in", state: "idle" });
    // Ana and Ben in Soporte, Sam in Soporte N2 below it.
    expect(view.audience).toEqual({
      kind: "teams",
      names: ["Soporte", FORMER_TEAM_NAME],
      more: 0,
      people: 3,
    });
    const text = JSON.stringify(view);
    for (const id of [unit.temp, unit.soporte, unit.n2]) expect(text).not.toContain(id);
  });

  it("people with a deactivated member: Ben and Former member, one person reached", async () => {
    await setAudience(request.id, { kind: "people", userIds: [gusId, f.benId] });
    const view = await anaView(request.card_message_id);
    expect(view.audience).toEqual({
      kind: "people",
      names: ["Ben Ortega", FORMER_MEMBER_NAME],
      more: 0,
      people: 1,
    });
    expect(JSON.stringify(view)).not.toContain(gusId);
    expect(JSON.stringify(view)).not.toContain(f.benId);
  });

  it("in Spanish the gone names read in Spanish", async () => {
    await setAudience(request.id, { kind: "units", unitIds: [unit.temp, unit.soporte] }, "es");
    const view = await anaView(request.card_message_id);
    expect(view).toMatchObject({ language: "es" });
    expect(view.audience).toMatchObject({ names: ["Soporte", CONNECT_COPY.es.former_team] });
  });

  it("the company counts its active members", async () => {
    await setAudience(request.id, { kind: "company" });
    const active = (
      await f.s.su.query(
        "select count(*)::int as n from app.org_members where organization_id = $1 and deactivated_at is null",
        [f.s.orgA],
      )
    ).rows[0]?.n as number;
    expect(active).toBeGreaterThan(3);
    expect((await anaView(request.card_message_id)).audience).toEqual({
      kind: "company",
      names: [],
      more: 0,
      people: active,
    });
  });

  it("the asker's view is the asker's alone: Ben cannot read the DM card, Eve reads nothing", async () => {
    expect((await f.readCard(f.ben, request.card_message_id)).status).toBe(404);
    expect((await f.readCard(f.s.eve, request.card_message_id)).status).toBe(404);
  });
});

describe("supersede and transitions on real rows (T-07.41-06-04)", () => {
  let older: Json;
  let newer: Json;
  let otherLabel: Json;
  let done: Json;
  let bens: Json;

  beforeAll(async () => {
    // Since 07.41-15 the driver itself supersedes the asker's open card for the same service and label in the SAME
    // conversation when it posts a new one. So `done` is asked (and closed) before `older`, and `newer` is asked in
    // another conversation: the driver leaves `older` idle, and the hand-run `supersede` below (no conversation
    // filter) is what moves it.
    otherLabel = await ask(f.ana, f.novaDm, f.novaId, { service: "Notion", account: "info@" });
    done = await ask(f.ana, f.novaDm, f.novaId, { service: "Notion" });
    await f.s.su.query(
      "update app.connect_requests set widget = 'receipt', state = 'done', outcome = 'connected', expires_at = null where id = $1",
      [done.id],
    );
    older = await ask(f.ana, f.novaDm, f.novaId, { service: "Notion" });
    bens = await ask(
      f.ben,
      f.supportChannel,
      f.soporteId,
      { service: "Notion" },
      { mention: true, text: "@soporte conecta mi Notion" },
    );
    newer = await ask(
      f.ana,
      f.supportChannel,
      f.soporteId,
      { service: "Notion" },
      { mention: true, text: "@soporte conecta mi Notion" },
    );
    // The driver's own supersede ran for each request and spared these (another label, closed, another conversation).
    expect(await stateOf(older.id)).toEqual({ state: "idle", superseded_by: null });
    expect(await stateOf(otherLabel.id)).toEqual({ state: "idle", superseded_by: null });
    expect(await stateOf(done.id)).toEqual({ state: "done", superseded_by: null });
  });

  const stateOf = async (id: string) =>
    (await f.s.su.query("select state, superseded_by from app.connect_requests where id = $1", [id])).rows[0];

  it("never touches another person's rows, even when asked to", async () => {
    const moved = await asAna<ConnectRequestRow[]>((tx) =>
      supersede(tx, { askerId: f.benId, service: "Notion", label: null, newRequestId: newer.id }),
    );
    expect(moved).toEqual([]);
    expect(await stateOf(bens.id)).toEqual({ state: "idle", superseded_by: null });
  });

  it("marks the asker's open cards for the same service and label superseded, and only those", async () => {
    const moved = await asAna<ConnectRequestRow[]>(async (tx) => {
      const rows = await supersede(tx, {
        askerId: f.anaId,
        service: "  NOTION ",
        label: null,
        newRequestId: newer.id,
      });
      for (const row of rows) await updateConnectCard(tx, core(), row);
      return rows;
    });
    // The first describe's request (also Notion, no label) and `older`.
    expect(moved.map((r) => r.id)).toContain(older.id);
    for (const r of moved) {
      expect(r).toMatchObject({ askerUserId: f.anaId, state: "superseded", supersededBy: newer.id });
      expect(r.label).toBeNull();
    }
    expect(await stateOf(older.id)).toEqual({ state: "superseded", superseded_by: newer.id });
    expect(await stateOf(newer.id)).toEqual({ state: "idle", superseded_by: null });
    expect(await stateOf(otherLabel.id)).toEqual({ state: "idle", superseded_by: null });
    expect(await stateOf(done.id)).toEqual({ state: "done", superseded_by: null });
    expect(await stateOf(bens.id)).toEqual({ state: "idle", superseded_by: null });
  });

  it("the superseded card reads Replaced for everyone and points the asker at the newer card", async () => {
    const view = await anaView(older.card_message_id);
    expect(view).toMatchObject({ state: "superseded", supersededBy: newer.card_message_id });
    const [card] = (await f.cardsIn(f.novaDm, "connect")).filter(
      (c) => c.message_id === older.card_message_id,
    );
    expect(card).toMatchObject({ status: "cancelled", status_label: "Replaced" });
  });

  it("a request moves only along the table, optimistically", async () => {
    await asAna(async (tx) => {
      const row = await loadConnectRequest(tx, newer.id);
      if (!row) throw new Error("no row");
      await expect(transition(tx, row, { widget: "receipt", state: "done" })).rejects.toMatchObject({
        code: "invalid_transition",
      });
      const pending = await transition(tx, row, { widget: "sign_in", state: "pending" });
      expect(pending).toMatchObject({ widget: "sign_in", state: "pending" });
      // The row the caller decided from is stale now: a second move from it applies nothing.
      expect(await transition(tx, row, { widget: "sign_in", state: "pending" })).toBeNull();
      if (!pending) throw new Error("no pending row");
      expect(await transition(tx, pending, { widget: "sign_in", state: "failed" })).toMatchObject({
        state: "failed",
      });
    });
    expect(await stateOf(newer.id)).toMatchObject({ state: "failed" });
  });

  it("a superseded or done row never moves on", async () => {
    await asAna(async (tx) => {
      for (const id of [older.id, done.id]) {
        const row = await loadConnectRequest(tx, id);
        if (!row) throw new Error("no row");
        await expect(transition(tx, row, { widget: "sign_in", state: "pending" })).rejects.toMatchObject({
          code: "invalid_transition",
        });
      }
    });
  });
});

describe("one name for the service on every card (07.41-23 follow-up)", () => {
  it("'conecta Outlook' straight to the company's Microsoft 365 sign-in: the card says Outlook; the provider only at the entry's own address", async () => {
    const company = await f.registerService("Microsoft 365");
    const before = new Set((await f.requests()).map((r) => r.id as string));
    const ev = await f.turnOf(f.ana, f.novaDm, f.novaId, { text: "conecta Outlook" });
    const res = await f.connect(ev, { service: "Outlook" });
    // The model reads the person's word back, as it does after a question card.
    expect(res.body).toEqual({ ok: true, outcome: "card_posted", service: "Outlook", card: "sign_in" });
    const request = (await f.requests()).find((r) => !before.has(r.id as string));
    expect(request).toMatchObject({ widget: "sign_in", service: "Outlook", server_id: company.id });
    // The test server answers at the fake's address, not Microsoft's: the sign-in line names no provider.
    const view = await anaView(request?.card_message_id);
    expect(view).toMatchObject({ viewerIsAsker: true, widget: "sign_in", service: "Outlook" });
    expect(view.signInService ?? null).toBeNull();
    // At the reviewed entry's own address (read from the server row in Ana's transaction), it does.
    const entryUrl = CONNECTOR_DIRECTORY.find((e) => e.id === "microsoft-365-mcp")?.url;
    await f.s.su.query("update app.mcp_servers set url = $2 where id = $1", [company.id, entryUrl]);
    expect(await anaView(request?.card_message_id)).toMatchObject({
      service: "Outlook",
      signInService: "Outlook (Microsoft 365)",
    });
  });
});
