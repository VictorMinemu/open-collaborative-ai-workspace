import { afterAll, beforeAll, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type ConnectFixture, startConnectFixture } from "../../testing-connect";
import { connectOrgOAuth, type Json, ok, registerOrgConnector } from "../../testing-connectors";

/**
 * ADR-0182: when a company service only needs a yes, `ocw_connect` asks for it in the chat with one tap: the owner's
 * (off in this assistant) or an admin's (kept out of personal assistants). Nobody is sent to Settings, and nobody but
 * the right person can say it.
 */

let f: ConnectFixture;
let drive: Json;
/** Víctor's own assistant. */
let vega: { id: string; dm: string };

const su = async (sql: string, values: unknown[] = []) => (await f.s.su.query(sql, values)).rows as Json[];
const toolsOf = (ev: Json, server: Json) =>
  (ev.turn.tools as string[]).filter((t) => t.startsWith(server.safeName));
const ana = () => f.turnOf(f.ana, f.novaDm, f.novaId);
const victor = () => f.turnOf(f.s.victor, vega.dm, vega.id);
const allowed = async (server: Json) =>
  (await su("select personal_allowed from app.mcp_servers where id = $1", [server.id]))[0]?.personal_allowed;

/** The view of the card a connect call just posted, as `who` reads it. */
async function cardOf(who: TestClient, ev: Json): Promise<Json> {
  const [row] = await su(
    "select card_message_id from app.connect_requests where turn_event_id = $1 order by created_at desc limit 1",
    [ev.eventId],
  );
  return { messageId: row?.card_message_id, ...(await view(who, row?.card_message_id)) };
}
const view = async (who: TestClient, messageId: string) =>
  (await ok(who.request("GET", `/api/v1/cards/${messageId}`))).connect as Json;
const tap = (who: TestClient, card: Json) =>
  who.request("POST", `/api/v1/connect/${card.requestId}/choose`, {
    actionHash: card.actionHash,
    optionIds: [card.options[0].id],
  });
const continued = async (messageId: string) =>
  (
    await su(
      "select payload from app.stream_events where type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $1",
      [messageId],
    )
  ).map((r) => r.payload as Json);

beforeAll(async () => {
  f = await startConnectFixture();
  drive = await registerOrgConnector(f.s, { name: "Company Drive", personalAllowed: true });
  expect((await connectOrgOAuth(f.s, f.s.victor, drive.id)).status).toBe(302);
  const made = await ok(f.s.victor.request("POST", "/api/v1/agents/personal", { name: "Vega" }));
  vega = { id: made.agent.id, dm: made.dmId };
  await su("update app.agents set status = 'ready' where id = $1", [vega.id]);
}, 240_000);

afterAll(async () => {
  await f?.stop();
});

it("a service its owner turned off comes back with one tap, and the assistant goes on by itself", async () => {
  const path = `/api/v1/agents/${f.novaId}/capabilities`;
  await ok(
    f.ana.request("PATCH", path, { toolSelection: { sourceKind: "mcp", sourceId: drive.id, names: [] } }),
  );
  const ev = await ana();
  expect(toolsOf(ev, drive)).toEqual([]);
  expect(await ok(f.connect(ev, { service: "Company Drive" }))).toMatchObject({
    outcome: "card_posted",
    card: "choice",
  });
  const card = await cardOf(f.ana, ev);
  expect(card).toMatchObject({ question: "use_service", options: [{ label: "Turn on here" }] });
  // Only the person who asked.
  expect((await tap(f.ben, card)).status).toBe(404);
  expect((await tap(f.ana, card)).status).toBe(200);
  expect(await view(f.ana, card.messageId)).toMatchObject({ state: "done" });
  const [next] = await continued(card.messageId);
  expect(toolsOf(next as Json, drive)).toContain(`${drive.safeName}__whoami`);
  expect(await su("select 1 from app.bot_tool_grants where agent_id = $1", [f.novaId])).toEqual([]);
  // One use.
  expect((await tap(f.ana, card)).status).toBe(409);
  // With it on, there is nothing to ask.
  expect(await ok(f.connect(await ana(), { service: "Company Drive" }))).toMatchObject({
    outcome: "already_connected",
  });
});

it("an assistant somebody else designed gets a company service from its owner's yes", async () => {
  await su("update app.agents set created_by = $2 where id = $1", [f.novaId, f.s.victorId]);
  try {
    const ev = await ana();
    expect(toolsOf(ev, drive)).toEqual([]);
    await ok(f.connect(ev, { service: "Company Drive" }));
    const card = await cardOf(f.ana, ev);
    expect(card.question).toBe("use_service");
    expect((await tap(f.ana, card)).status).toBe(200);
    expect(toolsOf(await ana(), drive)).toContain(`${drive.safeName}__whoami`);
  } finally {
    await su(
      "update app.agents set created_by = $2, capabilities = capabilities - 'connectorReadSelections' where id = $1",
      [f.novaId, f.anaId],
    );
  }
});

it("a service kept out of personal assistants: a member hears who can allow it, an admin allows it with one tap", async () => {
  await su("update app.mcp_servers set personal_allowed = false where id = $1", [drive.id]);
  const asked = await ana();
  const refused = (await f.connect(asked, { service: "Company Drive" })).body as Json;
  expect(refused).toMatchObject({ ok: false, code: "not_allowed" });
  expect(refused.sentence).toContain("An admin allows it by asking their own assistant");
  expect(await su("select 1 from app.connect_requests where turn_event_id = $1", [asked.eventId])).toEqual(
    [],
  );

  const ev = await victor();
  await ok(f.connect(ev, { service: "Company Drive" }));
  const card = await cardOf(f.s.victor, ev);
  expect(card).toMatchObject({ question: "allow_service" });
  expect(await allowed(drive)).toBe(false);
  expect((await tap(f.s.victor, card)).status).toBe(200);
  expect(await allowed(drive)).toBe(true);
  const [next] = await continued(card.messageId);
  expect(toolsOf(next as Json, drive)).toContain(`${drive.safeName}__whoami`);
  expect(toolsOf(await ana(), drive)).toContain(`${drive.safeName}__whoami`);
});

it("the yes never widens what the owner had narrowed: a shorter list and stored permissions stay as they are", async () => {
  const path = `/api/v1/agents/${vega.id}/capabilities`;
  const known = (
    await su("select openclaw_name from app.mcp_server_tools where server_id = $1", [drive.id])
  ).map((t) => t.openclaw_name as string);
  const kept = `${drive.safeName}__whoami`;
  expect(known.length).toBeGreaterThan(1);
  const allow = async () => {
    await su("update app.mcp_servers set personal_allowed = false where id = $1", [drive.id]);
    const ev = await victor();
    await ok(f.connect(ev, { service: "Company Drive" }));
    const card = await cardOf(f.s.victor, ev);
    expect(card.question).toBe("allow_service");
    expect((await tap(f.s.victor, card)).status).toBe(200);
    expect(await allowed(drive)).toBe(true);
    return toolsOf(await victor(), drive);
  };
  await su("update app.mcp_servers set personal_allowed = true where id = $1", [drive.id]);
  const selection = { sourceKind: "mcp", sourceId: drive.id };
  try {
    await ok(f.s.victor.request("PATCH", path, { toolSelection: { ...selection, names: [kept] } }));
    expect(await allow()).toEqual([kept]);
    // Stored permissions, with no list of its own.
    await su("update app.agents set capabilities = capabilities - 'connectorReadSelections' where id = $1", [
      vega.id,
    ]);
    await su(
      `insert into app.bot_tool_grants (organization_id, agent_id, source_kind, source_id, tool_name, created_by)
       select organization_id, id, 'mcp', $2, $3, $4 from app.agents where id = $1`,
      [vega.id, drive.id, kept, f.s.victorId],
    );
    expect(await allow()).toEqual([kept]);
  } finally {
    await su("delete from app.bot_tool_grants where agent_id = $1", [vega.id]);
    await su("update app.agents set capabilities = capabilities - 'connectorReadSelections' where id = $1", [
      vega.id,
    ]);
  }
});

it("an admin who lost the right before the tap, or who read outside content, allows nothing", async () => {
  await su("update app.mcp_servers set personal_allowed = false where id = $1", [drive.id]);
  const ev = await victor();
  await ok(f.connect(ev, { service: "Company Drive" }));
  const card = await cardOf(f.s.victor, ev);
  await su("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
  expect((await tap(f.s.victor, card)).status).toBe(403);
  expect(await allowed(drive)).toBe(false);

  const tainted = await victor();
  await su("update app.agent_turns set tainted = true where event_id = $1", [tainted.eventId]);
  expect((await f.connect(tainted, { service: "Company Drive" })).body).toMatchObject({
    ok: false,
    code: "outside_content",
  });

  const last = await victor();
  await ok(f.connect(last, { service: "Company Drive" }));
  const late = await cardOf(f.s.victor, last);
  await su("update app.org_members set role = 'standard' where user_id = $1", [f.s.victorId]);
  try {
    expect((await tap(f.s.victor, late)).status).toBe(403);
    expect(await allowed(drive)).toBe(false);
  } finally {
    await su("update app.org_members set role = 'admin' where user_id = $1", [f.s.victorId]);
  }
});

it("a per-person service: after the admin's yes the same card is their own sign-in", async () => {
  const notes = await f.registerService("Meeting Notes", { personalAllowed: false });
  const asked = await ana();
  expect((await f.connect(asked, { service: "Meeting Notes" })).body).toMatchObject({ code: "not_allowed" });
  const ev = await victor();
  await ok(f.connect(ev, { service: "Meeting Notes", for: { kind: "me" } }));
  const card = await cardOf(f.s.victor, ev);
  expect(card.question).toBe("allow_service");
  expect((await tap(f.s.victor, card)).body).toEqual({ next: "card" });
  expect(await allowed(notes)).toBe(true);
  expect(await view(f.s.victor, card.messageId)).toMatchObject({ widget: "sign_in", state: "idle" });
  // The member now gets the sign-in at once.
  expect(await ok(f.connect(await ana(), { service: "Meeting Notes" }))).toMatchObject({ card: "sign_in" });
});

it("a service the person may not use is never offered by any card", async () => {
  await su("update app.mcp_servers set personal_allowed = true where id = $1", [drive.id]);
  await su(
    `insert into app.mcp_server_audiences (organization_id, server_id, kind, target_id, created_by)
     select organization_id, id, 'user', $2, $3 from app.mcp_servers where id = $1`,
    [drive.id, f.benId, f.s.victorId],
  );
  const ev = await ana();
  expect((await f.connect(ev, { service: "Company Drive" })).body?.outcome).not.toBe("already_connected");
  expect(await su("select 1 from app.connect_requests where turn_event_id = $1", [ev.eventId])).toEqual([]);
  await su("delete from app.mcp_server_audiences where server_id = $1", [drive.id]);
});

it("a service that is not answering is never offered to be allowed: a yes would change nothing", async () => {
  await su("update app.mcp_servers set personal_allowed = false, status = 'error' where id = $1", [drive.id]);
  try {
    const ev = await victor();
    await f.connect(ev, { service: "Company Drive" });
    expect(await su("select 1 from app.connect_requests where turn_event_id = $1", [ev.eventId])).toEqual([]);
    expect(await allowed(drive)).toBe(false);
  } finally {
    await su("update app.mcp_servers set personal_allowed = true, status = 'ready' where id = $1", [
      drive.id,
    ]);
  }
});
