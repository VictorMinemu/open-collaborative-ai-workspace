import { randomUUID } from "node:crypto";
import { AgentCard, type ComputerCardView } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { invite, pairDevice } from "../../testing-workzone";

/**
 * ADR-0185: the owner connects a computer or chooses a folder from the private chat with their personal agent, and the
 * agent goes on by itself. Ana (developer) and Ben (developer) have a personal agent each; Sam is an admin, Nia a
 * standard member who may not pair; Olga belongs to another organization.
 */

const cellToken = "ocw-test-cell-token-computers-0123456789";
const FOLDERS = {
  host: "desktop" as const,
  projectCreate: { version: 1 as const, root: true, clone: false },
  projectFolders: 1,
};
type Json = Record<string, unknown>;
type Person = { client: TestClient; userId: string; agentId: string; dm: string };
let s: TestStack, db: pg.Client, sam: TestClient, olga: TestClient;
let ana: Person, ben: Person, nia: Person;
const open: FakeDevice[] = [];

async function ok(res: ReturnType<TestClient["request"]>) {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body!;
}
async function person(email: string, name: string, role: "developer" | "standard"): Promise<Person> {
  const { client, userId } = await invite(s, sam, email, name, role);
  const personal = await ok(client.request("POST", "/api/v1/agents/personal", {}));
  const agentId = (personal.agent as { id: string }).id;
  await db.query("update app.agents set status='ready' where id=$1", [agentId]);
  return { client, userId, agentId, dm: String(personal.dmId) };
}
async function turnOf(p: Person, body = "Order the invoices on my computer") {
  await finishFixtureTurns(s, db, p.dm, p.agentId);
  const m = await ok(p.client.request("POST", `/api/v1/conversations/${p.dm}/messages`, { body }));
  return eventually(
    async () =>
      (await db.query("select event_id from app.agent_turns where message_id=$1", [m.id])).rows[0]
        ?.event_id as string | undefined,
  );
}
async function call(p: Person, eventId: string, input: Json, status = 200): Promise<Json> {
  const r = await fetch(`${s.baseUrl}/agent-channel/v1/computers`, {
    method: "POST",
    headers: { authorization: `Bearer ${cellToken}`, "content-type": "application/json" },
    body: JSON.stringify({ agentId: p.agentId, eventId, ...input }),
  });
  const data = (await r.json()) as Json;
  expect(r.status, JSON.stringify(data)).toBe(status);
  return data;
}
const cardOf = async (who: TestClient, id: string) =>
  AgentCard.parse(await ok(who.request("GET", `/api/v1/cards/${id}`)));
const view = async (p: Person, id: string) => (await cardOf(p.client, id)).computer as ComputerCardView;
const act = (who: TestClient, id: string, body: Json) =>
  who.request("POST", `/api/v1/cards/${id}/computer`, body);
/** The turns the card started, as the cell receives them. */
const wakes = async (id: string) =>
  (
    await db.query(
      "select payload from app.stream_events where type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$1 order by seq",
      [id],
    )
  ).rows.map((r) => r.payload as Json & { cardAction: Json; eventId: string; turn: Json });
const contextOf = async (eventId: string) =>
  (await db.query("select payload from app.stream_events where payload->>'eventId'=$1", [eventId])).rows[0]
    .payload.turn as Json;
async function connect(token: string, opts: Parameters<typeof FakeDevice.connect>[3] = FOLDERS) {
  const device = await FakeDevice.connect(s.baseUrl, token, undefined, opts);
  open.push(device);
  return device;
}
const online = (deviceId: string, status = "online") =>
  eventually(
    async () =>
      (await db.query("select status from app.devices where id=$1", [deviceId])).rows[0]?.status === status,
  );

beforeAll(async () => {
  process.env.OCW_DEVICE_OFFLINE_GRACE_MS = "300";
  s = await startTestStack({ env: { OCW_CELL_TOKEN: cellToken, OCW_MODEL_PROVIDER: "mock" } });
  db = new pg.Client({ connectionString: s.db.superuserUrl });
  await db.connect();
  sam = new TestClient(s.baseUrl);
  await ok(
    sam.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Sam Admin",
      email: "sam@example.test",
      password: "correct-horse-battery",
      orgName: "Acme",
    }),
  );
  ana = await person("ana@example.test", "Ana Lee", "developer");
  ben = await person("ben@example.test", "Ben Roe", "developer");
  nia = await person("nia@example.test", "Nia Fox", "standard");
  const other = await invite(s, sam, "olga@example.test", "Olga", "developer");
  olga = other.client;
  await moveToNewOrganization(db, other.userId, "developer");
}, 180_000);

afterAll(async () => {
  for (const d of open) d.close();
  await db?.end();
  await s?.stop();
  delete process.env.OCW_DEVICE_OFFLINE_GRACE_MS;
});

describe("a person with no computer yet", () => {
  let event = "";
  let cardId = "";
  let token = "";
  let deviceId = "";

  it("the turn says so, and the agent gets one card instead of directions", async () => {
    event = await turnOf(ana);
    const context = await contextOf(event);
    expect(context.computers).toEqual([]);
    expect(context.tools).toContain("ocw_computer");
    const answer = await call(ana, event, { need: "computer" });
    expect(answer).toMatchObject({ status: "waiting", step: "connect" });
    cardId = String(answer.messageId);
    expect(await cardOf(ana.client, cardId)).toMatchObject({
      kind: "computer",
      platformOwned: true,
      status: "pending",
      actions: [],
      computer: { state: "connect", need: "computer", deviceId: null, deviceName: null, error: null },
    });
    // A repeated call of the same turn is the same card, and may ask for more.
    expect(await call(ana, event, { need: "folder" })).toEqual({ ...answer });
    expect((await view(ana, cardId)).need).toBe("folder");
  });

  it("nobody else sees or decides it", async () => {
    for (const who of [ben.client, sam, olga]) {
      expect((await who.request("GET", `/api/v1/cards/${cardId}`)).status).toBe(404);
      expect((await act(who, cardId, { action: "decline" })).status).toBe(404);
    }
    expect((await act(new TestClient(s.baseUrl), cardId, { action: "decline" })).status).toBe(401);
    expect((await view(ana, cardId)).state).toBe("connect");
  });

  it("connecting it moves the card to the folder without waking the agent", async () => {
    ({ deviceId, token } = await pairDevice(s, ana.client, "Office laptop"));
    // Somebody else's computer changes nothing.
    const bens = await pairDevice(s, ben.client, "Ben laptop");
    const benDevice = await connect(bens.token);
    await online(bens.deviceId);
    expect((await view(ana, cardId)).state).toBe("connect");
    benDevice.close();
    const device = await connect(token);
    const moved = await eventually(async () => {
      const v = await view(ana, cardId);
      return v.state === "folder" ? v : undefined;
    });
    expect(moved).toMatchObject({ deviceId, deviceName: "Office laptop" });
    expect(await wakes(cardId)).toEqual([]);
    device.capabilities([], false);
  });

  it("refuses a folder on a computer that is not theirs, and a path in place of the reference", async () => {
    const [bens] = (await db.query("select id from app.devices where owner_user_id=$1", [ben.userId])).rows;
    const body = { action: "folder", folder: randomUUID(), name: "Invoices" };
    expect((await act(ana.client, cardId, { ...body, deviceId: bens.id })).status).toBe(404);
    expect((await act(ana.client, cardId, { ...body, deviceId, folder: "C:\\Invoices" })).status).toBe(400);
    expect((await act(ana.client, cardId, { ...body, deviceId, name: "C:\\Invoices" })).status).toBe(400);
  });

  const creationIn = async () => {
    const v = await view(ana, cardId);
    expect(v.state).toBe("adding");
    return v.creationId!;
  };

  it("a folder the computer refuses can be chosen again on the same card", async () => {
    const device = open.at(-1)!;
    expect(
      (await act(ana.client, cardId, { action: "folder", deviceId, folder: randomUUID(), name: "System" }))
        .body,
    ).toEqual({ state: "adding" });
    const id = await creationIn();
    // One folder at a time.
    expect(
      (await act(ana.client, cardId, { action: "folder", deviceId, folder: randomUUID(), name: "Two" }))
        .status,
    ).toBe(409);
    expect((await act(ana.client, cardId, { action: "decline" })).status).toBe(409);
    const versionOf = async () =>
      (await db.query("select version from app.message_cards where message_id=$1", [cardId])).rows[0].version;
    const before = await versionOf();
    await device.command("project.create");
    device.ack(id, false, "folder_refused");
    const again = await eventually(async () => {
      const v = await view(ana, cardId);
      return v.state === "folder" ? v : undefined;
    });
    expect(again).toMatchObject({ error: "folder_refused", creationId: null, projectName: "System" });
    // A new version: every open page reads the card again instead of waiting in "Adding".
    expect(await versionOf()).toBe(before + 1);
    expect(await wakes(cardId)).toEqual([]);
  });

  it("the added folder is the person's own project and the agent goes on by itself, once", async () => {
    const device = open.at(-1)!;
    const folder = randomUUID();
    await ok(act(ana.client, cardId, { action: "folder", deviceId, folder, name: "Invoices" }));
    const id = await creationIn();
    const cmd = await device.command("project.create");
    expect(cmd.payload).toMatchObject({ name: "Invoices", source: { kind: "folder", folder } });
    // What the turn read after posting the card still marks the one that goes on.
    await db.query("update app.agent_turns set tainted=true where event_id=$1", [event]);
    device.answerProjectCreate(id, { localId: "lp_invoices", name: "Invoices" }, "invoices");
    device.ack(id);
    const done = await eventually(async () => {
      const v = await view(ana, cardId);
      return v.state === "done" ? v : undefined;
    });
    expect(done).toMatchObject({ deviceName: "Office laptop", projectName: "Invoices", error: null });
    const [project] = (
      await db.query("select id, personal, created_by from app.projects where local_id='lp_invoices'")
    ).rows;
    expect(project).toMatchObject({ personal: true, created_by: ana.userId });
    const events = await wakes(cardId);
    expect(events).toHaveLength(1);
    expect(events[0]!.cardAction).toMatchObject({
      kind: "computer",
      outcome: "approved",
      computer: { deviceId, deviceName: "Office laptop", project: { id: project.id, name: "Invoices" } },
    });
    const [turn] = (
      await db.query("select user_id, tainted, tools from app.agent_turns where event_id=$1", [
        events[0]!.eventId,
      ])
    ).rows;
    expect(turn).toMatchObject({ user_id: ana.userId, tainted: true });
    expect(turn.tools).toContain("ocw_computer");
    expect((await act(ana.client, cardId, { action: "decline" })).status).toBe(409);
    // Reconnecting never wakes it again.
    device.close();
    await online(deviceId, "offline");
    await connect(token);
    await online(deviceId);
    expect(await wakes(cardId)).toHaveLength(1);
  });

  it("a folder that was added although the card never heard it does not hold the card", async () => {
    const set = (from: string, to: string, status: string) =>
      db.query(
        "update app.message_cards set status=$4, fields=replace(fields::text,$2,$3)::jsonb where message_id=$1",
        [cardId, `\\"state\\":\\"${from}\\"`, `\\"state\\":\\"${to}\\"`, status],
      );
    await set("done", "adding", "running");
    expect(await view(ana, cardId)).toMatchObject({ state: "done", projectName: "Invoices", error: null });
    const answer = await call(ana, await turnOf(ana), { need: "folder" });
    expect(answer).toMatchObject({ status: "waiting", step: "folder" });
    expect(answer.messageId).not.toBe(cardId);
    expect(await ok(act(ana.client, String(answer.messageId), { action: "decline" }))).toEqual({
      state: "declined",
    });
    const { rows } = await db.query("select status from app.message_cards where message_id=$1", [cardId]);
    expect(rows).toEqual([{ status: "succeeded" }]);
  });

  it("the next turn knows the computer: nothing to ask, nothing to show", async () => {
    const next = await turnOf(ana, "And the receipts?");
    expect((await contextOf(next)).computers).toEqual([
      { id: deviceId, name: "Office laptop", platform: expect.any(String), connected: true, folders: true },
    ]);
    expect(await call(ana, next, { need: "computer" })).toEqual({
      status: "connected",
      computers: [expect.objectContaining({ id: deviceId, connected: true })],
    });
    expect(await call(ana, next, { need: "folder", deviceId: randomUUID() })).toEqual({
      status: "refused",
      code: "device_not_found",
    });
    const [bens] = (await db.query("select id from app.devices where owner_user_id=$1", [ben.userId])).rows;
    expect(await call(ana, next, { need: "folder", deviceId: bens.id })).toMatchObject({
      code: "device_not_found",
    });
  });

  it("records ids only: no folder, computer or project name", async () => {
    const rows = (
      await db.query(
        "select metadata from app.audit_events where action like 'agent.computer_card%' or (action='bot.tool_call' and metadata::text like '%ocw_computer%')",
      )
    ).rows;
    expect(rows.length).toBeGreaterThan(4);
    expect(JSON.stringify(rows)).not.toMatch(/Invoices|Office|laptop/u);
    const fields = (await db.query("select fields from app.message_cards where message_id=$1", [cardId]))
      .rows;
    expect(JSON.stringify(fields)).not.toMatch(/Invoices|Office|laptop/u);
  });
});

describe("a computer that is off", () => {
  let deviceId = "";
  let token = "";
  beforeAll(async () => {
    ({ deviceId, token } = await pairDevice(s, ben.client, "Studio PC"));
  });

  it("asking again replaces the card; switching it on wakes the agent once", async () => {
    const first = await call(ben, await turnOf(ben), { need: "computer", deviceId });
    expect(first).toMatchObject({ status: "waiting", step: "connect" });
    const second = await call(ben, await turnOf(ben), { need: "computer", deviceId });
    expect((await view(ben, String(first.messageId))).state).toBe("replaced");
    const cardId = String(second.messageId);
    expect(await view(ben, cardId)).toMatchObject({ state: "connect", deviceId, deviceName: "Studio PC" });
    expect((await act(ben.client, cardId, { action: "continue", deviceId })).status).toBe(409);
    const device = await connect(token);
    await eventually(async () => (await view(ben, cardId)).state === "done");
    expect((await wakes(cardId)).map((w) => w.cardAction.computer)).toEqual([
      { deviceId, deviceName: "Studio PC", project: null },
    ]);
    expect(await wakes(String(first.messageId))).toEqual([]);
    device.close();
    await online(deviceId, "offline");
  });

  it("days later it closes the card without starting yesterday's work", async () => {
    const { messageId } = await call(ben, await turnOf(ben), { need: "computer", deviceId });
    const cardId = String(messageId);
    await db.query("update app.message_cards set created_at=now()-interval '25 hours' where message_id=$1", [
      cardId,
    ]);
    const device = await connect(token);
    await eventually(async () => (await view(ben, cardId)).state === "done");
    expect(await wakes(cardId)).toEqual([]);
    device.close();
    await online(deviceId, "offline");
  });

  it("Not now closes it, and connecting later wakes nobody", async () => {
    const { messageId } = await call(ben, await turnOf(ben), { need: "folder", deviceId });
    const cardId = String(messageId);
    expect(await ok(act(ben.client, cardId, { action: "decline" }))).toEqual({ state: "declined" });
    const device = await connect(token);
    await online(deviceId);
    expect((await view(ben, cardId)).state).toBe("declined");
    expect(await wakes(cardId)).toEqual([]);
    device.close();
    await online(deviceId, "offline");
  });
});

describe("who may ask", () => {
  it("after outside content the card is still only a card", async () => {
    const event = await turnOf(ben);
    await db.query("update app.agent_turns set tainted=true where event_id=$1", [event]);
    expect(await call(ben, event, { need: "folder" })).toMatchObject({ status: "waiting", step: "connect" });
  });

  it("someone who may not add a computer hears it from the agent, with no card that cannot work", async () => {
    const event = await turnOf(nia);
    expect(await call(nia, event, { need: "computer" })).toEqual({
      status: "refused",
      code: "pair_not_allowed",
    });
    expect(
      (
        await db.query("select 1 from app.message_cards where conversation_id=$1 and kind='computer'", [
          nia.dm,
        ])
      ).rows,
    ).toEqual([]);
  });

  it("another agent's turn, a finished one and one that was not offered it are refused", async () => {
    const event = await turnOf(ana);
    await call({ ...ben }, event, { need: "computer" }, 404);
    await call(ana, randomUUID(), { need: "computer" }, 404);
    await db.query("update app.agent_turns set tools=array_remove(tools,'ocw_computer') where event_id=$1", [
      event,
    ]);
    expect(await call(ana, event, { need: "folder" })).toMatchObject({ code: "not_in_turn" });
    await finishFixtureTurns(s, db, ana.dm, ana.agentId);
    await call(ana, event, { need: "computer" }, 404);
  });

  it("an agent can never post the card itself", async () => {
    const r = await fetch(`${s.baseUrl}/agent-channel/v1/cards`, {
      method: "POST",
      headers: { authorization: `Bearer ${cellToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        agentId: ana.agentId,
        conversationId: ana.dm,
        card: { kind: "computer", title: "x", summary: "x", fields: [], status: "pending", actions: [] },
      }),
    });
    expect(r.status).toBe(400);
  });
});
