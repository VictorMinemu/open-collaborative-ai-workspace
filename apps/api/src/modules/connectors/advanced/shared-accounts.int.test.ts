import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { completeHostedSignIn } from "../../../testing-advanced";
import { type Json, ok } from "../../../testing-connectors";
import {
  type Assistant,
  adminOf,
  approve,
  benOf,
  connectOutlook,
  type OutlookFixture,
  outlookTurn,
  startOutlook,
  teamOf,
} from "../../../testing-outlook";
import { computeTurn, turnPolicy } from "../../bot-capabilities/turn-policy";
import { createPermissionService } from "../../organization";
import { accountCandidates } from "../account-store";

/**
 * ADR-0191: the agent finds every account its person may use, their own and the shared ones. Ana administers the
 * company and connected everything herself, through her own assistant: five accounts of her own and three for others.
 * Ben has one of his own and is in the Sales team; he connected none of the shared ones.
 */

const READ = "OUTLOOK_FETCH_EMAILS";
const SEND = "OUTLOOK_SEND_EMAIL";
const MAIL = { to: "client@example.test", subject: "Hola", body: "Hola" };
const OWN = ["one", "two", "three", "four", "five"];
const BEN = "ben@outlook.test";

let o: OutlookFixture;
let ben: Assistant;
let victor: Assistant;
beforeAll(async () => {
  o = await startOutlook();
  const { s, ana } = o;
  ben = await benOf(o);
  victor = await adminOf(o);
  await teamOf(o, "Sales", [ana.userId, ben.userId]);
  await teamOf(o, "Finance", [ana.userId]);
  await s.su.query("update app.org_members set role='admin' where user_id=$1", [ana.userId]);
  await s.su.query("update auth.member set role='admin' where user_id=$1", [ana.userId]);
  for (const name of OWN) await connectOutlook(o, ana, `${name}@outlook.test`, { account: name });
  for (const [account, who] of [
    ["info@shop.test", { kind: "teams", names: ["Sales"] }],
    ["billing@shop.test", { kind: "teams", names: ["Finance"] }],
    ["hello@shop.test", { kind: "company" }],
  ] as const)
    await connectOutlook(o, ana, account, { account, for: who });
  await connectOutlook(o, ben, BEN, { account: BEN });
}, 180_000);
afterAll(async () => {
  await o?.f.stop();
}, 60_000);

let before = 0;
beforeEach(() => {
  before = o.s.fakeComposio.state().toolCalls.length;
});
const reached = () => o.s.fakeComposio.state().toolCalls.slice(before);
/** Every account name the list carries. */
const namesOf = (entry: { accounts?: { name: string }[]; moreAccounts?: { name: string }[] }) =>
  [...(entry.accounts ?? []), ...(entry.moreAccounts ?? [])].map((a) => a.name).sort();

it("cause A: five accounts of her own hide none of the shared ones", async () => {
  const turn = await outlookTurn(o, o.ana, "mira el correo de info@shop.test");
  expect(namesOf(await turn.list())).toEqual(
    [...OWN, "billing@shop.test", "hello@shop.test", "info@shop.test"].sort(),
  );
}, 60_000);

it("cause B: an account of his own hides none of the shared ones somebody else connected", async () => {
  const turn = await outlookTurn(o, ben, "mira el correo de info@shop.test");
  expect(namesOf(await turn.list())).toEqual([BEN, "hello@shop.test", "info@shop.test"]);
  expect(await ok(turn.call(READ, {}, "info@shop.test"))).toMatchObject({
    account: { name: "info@shop.test" },
  });
  expect(reached()).toEqual([{ tool: READ, mailbox: "info@shop.test" }]);
}, 60_000);

it("a read that names no account still uses the person's own", async () => {
  const turn = await outlookTurn(o, ben);
  expect(await ok(turn.call(READ))).toMatchObject({ account: { name: BEN } });
  expect(reached()).toEqual([{ tool: READ, mailbox: BEN }]);
}, 60_000);

it("a change names its account, and one through the team's waits for the person", async () => {
  const turn = await outlookTurn(o, ben);
  const unnamed = await turn.call(SEND, MAIL);
  expect(unnamed.body?.error).toMatchObject({ code: "account_choice_required", details: { nameIt: true } });
  const waiting = await turn.call(SEND, MAIL, "info@shop.test");
  expect(waiting.body?.error).toMatchObject({ code: "approval_required" });
  expect(reached()).toEqual([]);
  // Approved, it goes from the team's mailbox once, and from no other.
  const approved = await approve(o, ben, waiting.body?.error.details.approval.id);
  await ok(turn.call(SEND, MAIL, "info@shop.test", approved));
  expect(reached()).toEqual([{ tool: SEND, mailbox: "info@shop.test" }]);
}, 60_000);

/** Ben's turn in a channel that Víctor (in no team) also reads, with the team bot. */
const inChannel = () =>
  o.f.turnOf(ben.who, o.f.supportChannel, o.f.soporteId, { mention: true, text: "@soporte el correo" });
const inPrivate = (a: Assistant) => o.f.turnOf(a.who, a.dm, a.agentId, { text: "el correo" });
const outlook = (extra: Json = {}) => ({ service: "Outlook", for: { kind: "me" }, language: "en", ...extra });

it("connecting what the person can already use names it, and whose it is, and posts no card", async () => {
  const cards = (await o.f.cardsIn(ben.dm, "connect")).length;
  const usable = [
    { name: BEN, whose: "own" },
    { name: "info@shop.test", whose: "teams", teams: ["Sales"] },
    { name: "hello@shop.test", whose: "company" },
  ];
  for (const account of [undefined, "info@shop.test", "INFO@shop.test"]) {
    const asked = await o.f.connect(await inPrivate(ben), outlook(account ? { account } : {}));
    expect(asked.body).toMatchObject({ ok: true, outcome: "already_connected", accounts: usable });
  }
  expect((await o.f.cardsIn(ben.dm, "connect")).length).toBe(cards);
}, 60_000);

it("an account the person may not use is told by nothing: not the list, a call, nor connecting it", async () => {
  const turn = await outlookTurn(o, ben, "mira el correo de billing@shop.test");
  expect(JSON.stringify(await turn.list())).not.toMatch(/billing|Finance/u);
  const missing = await turn.call(READ, {}, "nobody@shop.test");
  const refused = await turn.call(READ, {}, "billing@shop.test");
  expect(refused.body?.error).toMatchObject({ code: "account_not_found" });
  // The same answer as for an account that does not exist.
  expect(refused.body?.error).toEqual(missing.body?.error);
  expect(JSON.stringify(refused.body)).not.toMatch(/billing|Finance/u);

  const asked = await o.f.connect(await inPrivate(ben), outlook({ account: "billing@shop.test" }));
  expect(asked.body).toMatchObject({ ok: true, outcome: "card_posted", card: "sign_in" });
  expect(asked.body?.accounts).toBeUndefined();
  const listed = await o.f.connections(await inPrivate(ben), { action: "list", service: "Outlook" });
  expect(JSON.stringify(listed.body)).not.toMatch(/billing|Finance/u);
  expect(listed.body?.accounts.map((a: Json) => [a.label, a.canUse])).toEqual([
    [BEN, undefined],
    ["hello@shop.test", undefined],
    ["info@shop.test", undefined],
  ]);
  expect(reached()).toEqual([]);
}, 60_000);

it("where other people read, only what every one of them may use is named, and no team", async () => {
  const asked = await o.f.connect(await inChannel(), outlook({ account: "info@shop.test" }));
  expect(asked.body?.outcome).not.toBe("already_connected");
  expect(asked.body?.accounts).toBeUndefined();
  const all = await o.f.connect(await inChannel(), outlook());
  expect(JSON.stringify(all.body)).not.toMatch(/info@|billing@|ben@|Sales|Finance/u);
  const listed = await o.f.connections(await inChannel(), { action: "list", service: "Outlook" });
  expect(listed.body).toMatchObject({ onlyShared: true });
  expect(JSON.stringify(listed.body)).not.toMatch(/info@|billing@|ben@|Sales|Finance/u);
}, 60_000);

it("who manages an account and may not use it is told exactly that", async () => {
  const listed = await o.f.connections(await inPrivate(victor), { action: "list", service: "Outlook" });
  expect(listed.body?.accounts.map((a: Json) => [a.label, a.canUse])).toEqual([
    ["billing@shop.test", false],
    ["hello@shop.test", undefined],
    ["info@shop.test", false],
  ]);
}, 60_000);

it("sharing under a name that is taken says by whom only to who may see that account", async () => {
  const known = await o.f.connect(await inPrivate(victor), {
    ...outlook({ account: "info@shop.test" }),
    for: { kind: "company" },
  });
  expect(known.body).toMatchObject({
    outcome: "already_connected",
    accounts: [{ name: "info@shop.test", whose: "teams", canUse: false }],
  });

  for (const table of ["app.org_members", "auth.member"])
    await o.s.su.query(`update ${table} set role='lead' where user_id=$1`, [ben.userId]);
  const support = await teamOf(o, "Support", []);
  await ok(
    o.s.victor.request("POST", `/api/v1/units/${support}/members`, { userId: ben.userId, role: "lead" }),
  );
  const hidden = await o.f.connect(await inPrivate(ben), {
    ...outlook({ account: "billing@shop.test" }),
    for: { kind: "teams", names: ["Support"] },
  });
  expect(hidden.body).toMatchObject({ ok: false, code: "not_allowed" });
  expect(hidden.body?.sentence).toBe(
    "That name can't be used for a shared Outlook account. Call again with another name.",
  );
}, 60_000);

it("another organization finds none of them", async () => {
  const { s } = o;
  const [server] = (await s.su.query("select id from app.mcp_servers where provider_toolkit='outlook'"))
    .rows as { id: string }[];
  const candidates = (organizationId: string, userId: string) =>
    s.stack.built.core.db.withTenant({ organizationId, userId }, (tx) =>
      accountCandidates(tx, { serverId: server?.id ?? "", userId, agentId: null }),
    );
  expect((await candidates(s.orgA, ben.userId)).length).toBe(3);
  expect(await candidates(s.orgB, s.eveId)).toEqual([]);
  expect(await candidates(s.orgB, ben.userId)).toEqual([]);
}, 60_000);

it("shared accounts stay out of unattended work, a colleague's request and content from outside", async () => {
  const { core } = o.s.stack.built;
  const perms = createPermissionService(core);
  const shared = async (how: Json) => {
    const computed = await core.db.withTenant({ organizationId: o.s.orgA, userId: ben.userId }, (tx) =>
      computeTurn(
        tx,
        perms,
        {
          agentId: ben.agentId,
          humanUserId: ben.userId,
          conversationId: ben.dm,
          conversationKind: "dm",
          ...how,
        },
        core.env,
      ),
    );
    return [...(computed?.sharedWrites.keys() ?? [])].length > 0;
  };
  expect(await shared({})).toBe(true);
  expect(await shared({ unattended: true })).toBe(false);
  expect(await shared({ unattended: true, ownerRun: true })).toBe(false);
  expect(await shared({ tainted: true, broughtOutside: true })).toBe(false);

  for (const origin of ["automation", "consult", "task", "person_request"]) {
    const ev = await inPrivate(ben);
    const [server] = (
      await o.s.su.query("select safe_name from app.mcp_servers where provider_toolkit='outlook'")
    ).rows as { safe_name: string }[];
    await o.s.su.query("update app.agent_turns set origin_kind=$2 where event_id=$1", [ev.eventId, origin]);
    const call = await o.f.cell("/connectors/call", {
      eventId: ev.eventId,
      agentId: ben.agentId,
      connector: server?.safe_name,
      tool: READ,
      arguments: {},
      account: "info@shop.test",
    });
    expect(call.status, origin).not.toBe(200);
    expect(JSON.stringify(call.body), origin).not.toContain("info@shop.test");
  }
  expect(reached()).toEqual([]);
}, 90_000);

it("a delivery that brought outside content never reaches a shared account later in its turn", async () => {
  const [server] = (
    await o.s.su.query("select safe_name from app.mcp_servers where provider_toolkit='outlook'")
  ).rows as { safe_name: string }[];
  const read = async (ev: Json) =>
    o.f.cell("/connectors/call", {
      eventId: ev.eventId,
      agentId: ben.agentId,
      connector: server?.safe_name,
      tool: READ,
      arguments: {},
      account: "info@shop.test",
    });
  const { core } = o.s.stack.built;
  const stored = async (eventId: string) =>
    (
      await o.s.su.query(
        "select tool_flags, message_id, tools, tainted from app.agent_turns where event_id=$1",
        [eventId],
      )
    ).rows[0];
  // The same message delivered again as the platform does when it carries something from outside.
  const fromOutside = async (): Promise<Json> => {
    const { message_id } = await stored((await inPrivate(ben)).eventId);
    const eventId = randomUUID();
    await core.db.withTenant({ organizationId: o.s.orgA, userId: ben.userId }, async (tx) => {
      const decision = await turnPolicy(tx, core, createPermissionService(core), {
        agentId: ben.agentId,
        humanUserId: ben.userId,
        conversationId: ben.dm,
        conversationKind: "dm",
        messageId: message_id,
        eventId,
        taintedAtStart: true,
      });
      expect(decision.deliver).toBe(true);
    });
    return { eventId, agent: { id: ben.agentId } };
  };
  const change = async (sql: string): Promise<Json> => {
    const ev = await inPrivate(ben);
    await o.s.su.query(`update app.agent_turns set ${sql} where event_id=$1`, [ev.eventId]);
    return ev;
  };
  // What a delivery stores by itself, and a turn that only read something outside later: the shared account answers.
  const later = await change("tainted=true");
  expect((await stored(later.eventId)).tool_flags["turn:delivery"]).toEqual({ broughtOutside: false });
  expect((await read(later)).status).toBe(200);
  const sofar = reached().length;

  // Brought with the delivery, or not known: the call is refused, and no answer names the account.
  const brought = await fromOutside();
  expect((await stored(brought.eventId)).tool_flags["turn:delivery"]).toEqual({ broughtOutside: true });
  // The service itself is there: it is his own account's.
  expect((await stored(brought.eventId)).tools.some((t: string) => t.endsWith(READ))).toBe(true);
  for (const ev of [brought, await change("tainted=true, tool_flags=tool_flags - 'turn:delivery'")]) {
    const call = await read(ev);
    expect(call.status).not.toBe(200);
    expect(JSON.stringify(call.body)).not.toContain("info@shop.test");
    const asked = await o.f.connect(ev, outlook({}));
    expect(JSON.stringify(asked.body)).not.toContain("info@shop.test");
  }
  expect(reached().length).toBe(sofar);
}, 90_000);

/** Adds copies of the person's own account, past what connecting allows; answers how to take them away. */
async function copies(a: Assistant, n: number) {
  await o.s.su.query(
    `insert into app.connector_accounts
     select (jsonb_populate_record(null::app.connector_accounts, to_jsonb(c) || jsonb_build_object(
       'id', gen_random_uuid(), 'label', 'copy '||i, 'label_key', 'copy '||i, 'is_default', false,
       'account_label', 'copy'||i||'@outlook.test', 'provider_external_id', 'ca_copy'||i))).*
     from (select * from app.connector_accounts where owner_user_id=$1 order by created_at limit 1) c,
       generate_series(1,$2::int) i`,
    [a.userId, n],
  );
  return () =>
    o.s.su.query("delete from app.connector_accounts where owner_user_id=$1 and label like 'copy %'", [
      a.userId,
    ]);
}
const links = () => o.s.fakeComposio.state().hits["POST /connected_accounts/link"] ?? 0;

it("a full set of accounts is said before anybody signs in, wherever it is found out", async () => {
  // Asked in the chat: no card at all.
  const cards = (await o.f.cardsIn(o.ana.dm, "connect")).length;
  const asked = await o.f.connect(await inPrivate(o.ana), outlook({ account: "six" }));
  expect(asked.body).toMatchObject({ ok: false, code: "not_allowed" });
  expect(asked.body?.sentence).toMatch(/All 5 accounts of their own.*removed first/u);
  expect((await o.f.cardsIn(o.ana.dm, "connect")).length).toBe(cards);

  // Filled while a card waited: the tap says so, and the provider is never asked.
  await ok(o.f.connect(await inPrivate(ben), outlook({ account: "extra" })));
  const id = (await o.f.cardsIn(ben.dm, "connect")).at(-1)?.message_id as string;
  const card = async () => (await ok(o.f.readCard(ben.who, id))).connect as Json;
  let undo = await copies(ben, 4);
  const before = links();
  const view = await card();
  const tap = await o.f.tap(ben.who, view.requestId, view.actionHash);
  expect([tap.status, tap.body?.error.code]).toEqual([409, "connector_account_cap"]);
  expect(links()).toBe(before);
  expect(await card()).toMatchObject({
    state: "failed",
    error: { code: "connector_account_cap", retryable: true },
  });
  await undo();

  // One was removed, so Try again works; filled again meanwhile, saving still refuses.
  const url = await o.f.signInViaCard(ben.who, id);
  undo = await copies(ben, 4);
  await completeHostedSignIn(o.s, url, ben.who, "allow", "extra@outlook.test");
  expect(await card()).toMatchObject({ state: "failed", error: { code: "connector_account_cap" } });
  await undo();
}, 90_000);

it("twenty accounts of his own hide none of the shared ones, and any of them can be named", async () => {
  const undo = await copies(ben, 19);
  try {
    const turn = await outlookTurn(o, ben, "mira el correo de info@shop.test");
    const entry = await turn.list();
    expect(entry.accounts).toHaveLength(5);
    expect(entry.accountsNotShown).toBeUndefined();
    expect(namesOf(entry)).toEqual(
      [
        BEN,
        "hello@shop.test",
        "info@shop.test",
        ...Array.from({ length: 19 }, (_, i) => `copy ${i + 1}`),
      ].sort(),
    );
    const unnamed = (await turn.call(SEND, MAIL)).body?.error.details;
    expect(unnamed.accounts).toHaveLength(5);
    expect([...unnamed.accounts, ...unnamed.moreAccounts]).toHaveLength(22);
    expect(await ok(turn.call(READ, {}, "info@shop.test"))).toMatchObject({
      account: { name: "info@shop.test", whose: "teams", teams: ["Sales"] },
    });
    expect(reached()).toEqual([{ tool: READ, mailbox: "info@shop.test" }]);
  } finally {
    await undo();
  }
}, 60_000);
