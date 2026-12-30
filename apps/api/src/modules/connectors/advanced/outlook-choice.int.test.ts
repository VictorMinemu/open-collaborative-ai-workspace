import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { fails, ok } from "../../../testing-connectors";
import {
  type Assistant,
  approve,
  benOf,
  connectOutlook,
  type OutlookFixture,
  outlookTurn,
  startOutlook,
} from "../../../testing-outlook";
import { accountCandidates } from "../account-store";

/**
 * ADR-0166: two Outlook accounts of one person, and one of a colleague. The model names the account; nothing is sent
 * from another one, between accounts, people or companies. The fake provider says which mailbox each call reached.
 */

const STUDIO = "studio@outlook.test";
const PERSONAL = "personal@outlook.test";
const BEN = "ben@outlook.test";
const SEND = "OUTLOOK_SEND_EMAIL";
const READ = "OUTLOOK_FETCH_EMAILS";
const MAIL = { to: "client@example.test", subject: "Hola", body: "Hola" };

let o: OutlookFixture;
let ben: Assistant;
beforeAll(async () => {
  o = await startOutlook();
  ben = await benOf(o);
  await connectOutlook(o, o.ana, STUDIO);
  await connectOutlook(o, o.ana, PERSONAL, { account: "personal" });
  await connectOutlook(o, ben, BEN);
}, 90000);
afterAll(async () => {
  await o?.f.stop();
}, 60000);

let before = 0;
beforeEach(() => {
  before = o.s.fakeComposio.state().toolCalls.length;
});
/** What reached a mailbox during this test. */
const reached = () => o.s.fakeComposio.state().toolCalls.slice(before);
const sent = () => reached().filter((c) => c.tool === SEND);

it("lists each account with its address, and which one is the default", async () => {
  expect((await (await outlookTurn(o, o.ana)).list()).accounts).toEqual([
    { name: "personal", address: PERSONAL, whose: "own", default: false },
    { name: STUDIO, whose: "own", default: true },
  ]);
  expect((await (await outlookTurn(o, ben)).list()).accounts).toEqual([
    { name: BEN, whose: "own", default: true },
  ]);
}, 60000);

it("reads from the default and says which account answered", async () => {
  const turn = await outlookTurn(o, o.ana);
  expect(await ok(turn.call(READ))).toMatchObject({ account: { name: STUDIO } });
  expect(await ok(turn.call(READ, {}, "personal"))).toMatchObject({
    account: { name: "personal", address: PERSONAL },
  });
  expect(reached().map((c) => c.mailbox)).toEqual([STUDIO, PERSONAL]);
}, 60000);

it("sends nothing until the account is named, without a card for the person", async () => {
  const cards = (await o.f.cardsIn(o.ana.dm)).length;
  const refused = await (await outlookTurn(o, o.ana)).call(SEND, MAIL);
  expect(refused.status).toBe(409);
  expect(refused.body?.error).toMatchObject({
    code: "account_choice_required",
    details: { accounts: ["personal", STUDIO], nameIt: true },
  });
  expect((await o.f.cardsIn(o.ana.dm)).length).toBe(cards);
  expect(sent()).toEqual([]);
}, 60000);

it.each([
  ["its name", "personal", PERSONAL],
  ["its address", "Personal@Outlook.test", PERSONAL],
  ["the other one", STUDIO, STUDIO],
])(
  "sends only from the account named by %s, shown on the card the person approves",
  async (_n, account, mailbox) => {
    const turn = await outlookTurn(o, o.ana);
    const waiting = await turn.call(SEND, { ...MAIL, subject: account }, account);
    expect(waiting.body?.error, JSON.stringify(waiting.body)).toMatchObject({ code: "approval_required" });
    const id = waiting.body?.error.details.approval.id as string;
    const view = (await ok(o.ana.who.request("GET", `/api/v1/approvals/${id}`))).view;
    expect([view.account.name, view.account.address]).toContain(mailbox);
    expect(sent()).toEqual([]);

    const eventId = await approve(o, o.ana, id);
    // The yes was for this account: naming the other one does not move it, and the answer says which one it was.
    const other = account === STUDIO ? "personal" : STUDIO;
    const moved = await turn.call(SEND, { ...MAIL, subject: account }, other, eventId);
    expect(await ok(moved)).toMatchObject({ isError: false });
    expect([moved.body?.account.name, moved.body?.account.address]).toContain(mailbox);
    expect(sent()).toEqual([{ tool: SEND, mailbox }]);
  },
  60000,
);

it("permission given in the chat sends only from an account the person said, else the card shows it", async () => {
  const send = async (n: number, text: string, account?: string, by = o.ana) =>
    (await outlookTurn(o, by, text, true)).call(SEND, { ...MAIL, subject: `Permiso ${n}` }, account);
  const to = "a client@example.test";
  // Nobody said which account: no default, and the one the agent picked waits on its card.
  expect((await send(1, `Mándalo ${to}`)).body?.error).toMatchObject({ code: "account_choice_required" });
  for (const [n, text] of [
    [2, `Mándalo ${to}`],
    [3, `Mándalo ${to} desde ${STUDIO}`],
    [4, `Mándalo ${to} desde ${STUDIO} o desde ${PERSONAL}`],
  ] as const) {
    const waits = await send(n, text, "personal");
    expect(waits.body?.error, text).toMatchObject({ code: "approval_required" });
    const id = waits.body?.error.details.approval.id as string;
    const { view } = await ok(o.ana.who.request("GET", `/api/v1/approvals/${id}`));
    expect(view.account).toMatchObject({ name: "personal", address: PERSONAL });
  }
  expect(sent()).toEqual([]);

  expect(await ok(send(5, `Mándalo ${to} desde ${PERSONAL}.`, "personal"))).toMatchObject({ isError: false });
  expect(await ok(send(6, `Mándalo ${to} desde mi correo personal`, "personal"))).toMatchObject({
    isError: false,
  });
  // With one account there is nothing to choose.
  expect(await ok(send(7, `Mándalo ${to}`, undefined, ben))).toMatchObject({ isError: false });
  expect(sent().map((c) => c.mailbox)).toEqual([PERSONAL, PERSONAL, BEN]);
}, 60000);

/** A send the agent says `text` allows, from "personal". */
const allowedSend = async (text: string, mail: Record<string, string>) =>
  (await outlookTurn(o, o.ana, text, true)).call(SEND, { ...MAIL, ...mail }, "personal");
const agentSays = (body: string) => {
  const { db, chatAgent } = o.s.stack.built.core;
  return db.withTenant({ organizationId: o.s.orgA, userId: null }, (tx) =>
    chatAgent.postAgentMessageIn(tx, {
      agentId: o.ana.agentId,
      conversationId: o.ana.dm,
      threadRootId: null,
      body,
      idempotencyKey: randomUUID(),
    }),
  );
};

it("an account the person said still counts when the agent writes it in the mail", async () => {
  const waits = await allowedSend(`Mándalo desde ${STUDIO} o desde ${PERSONAL}`, {
    subject: "Dos cuentas",
    body: `Responde a ${STUDIO}`,
  });
  expect(waits.body?.error, JSON.stringify(waits.body)).toMatchObject({ code: "approval_required" });
  expect(sent()).toEqual([]);
}, 60000);

it("a yes answers only the agent's message right before it", async () => {
  // The cards earlier tests left waiting count towards the limit.
  await o.s.su.query("update app.approval_requests set expires_at = now() where status = 'pending'");
  // An answer the person chose earlier that day named the account for something else.
  await outlookTurn(o, o.ana, "personal");
  await o.s.su.query(
    `update app.messages set origin_kind = 'question_answer'
      where id = (select id from app.messages where conversation_id = $1 and author_kind = 'user' order by seq desc limit 1)`,
    [o.ana.dm],
  );
  await agentSays("Tengo listo el correo. ¿Lo envío?");
  const older = await allowedSend("Sí, envíalo", { subject: "Respuesta antigua" });
  expect(older.body?.error, JSON.stringify(older.body)).toMatchObject({ code: "approval_required" });

  await agentSays("Lo enviaré desde personal.");
  await agentSays("Tengo listo el otro correo. ¿Lo envío?");
  const notLast = await allowedSend("Sí, envíalo", { subject: "No es el último" });
  expect(notLast.body?.error, JSON.stringify(notLast.body)).toMatchObject({ code: "approval_required" });
  expect(sent()).toEqual([]);

  await agentSays("Lo enviaré desde personal. ¿Va bien?");
  expect(await ok(allowedSend("Sí, envíalo", { subject: "Justo antes" }))).toMatchObject({ isError: false });
  expect(sent().map((c) => c.mailbox)).toEqual([PERSONAL]);
}, 60000);

it("never falls back to the other account when the named one fails or must sign in again", async () => {
  o.s.fakeComposio.control({ failingMailboxes: [PERSONAL] });
  const down = await (await outlookTurn(o, o.ana)).call(READ, {}, "personal");
  expect(down.body).toMatchObject({ isError: true, account: { name: "personal", address: PERSONAL } });
  o.s.fakeComposio.control({ failingMailboxes: ["nobody@outlook.test"] });
  await o.s.su.query("update app.connector_accounts set status='needs_reconnect' where label='personal'");
  const turn = await outlookTurn(o, o.ana);
  for (const tool of [READ, SEND])
    expect((await turn.call(tool, MAIL, "personal")).body?.error).toMatchObject({ code: "needs_reconnect" });
  expect((await turn.list()).accounts).toContainEqual({
    name: "personal",
    whose: "own",
    address: PERSONAL,
    default: false,
    needsReconnect: true,
  });
  await o.s.su.query("update app.connector_accounts set status='connected' where label='personal'");
  expect(reached()).toEqual([]);
}, 60000);

it("one person's accounts are neither named nor used by another person", async () => {
  const turn = await outlookTurn(o, ben);
  for (const name of ["personal", PERSONAL, STUDIO])
    expect((await turn.call(READ, {}, name)).body?.error).toMatchObject({
      code: "account_not_found",
      details: { accounts: [BEN] },
    });
  expect(await ok(turn.call(READ))).toMatchObject({ account: { name: BEN } });
  expect(reached().map((c) => c.mailbox)).toEqual([BEN]);
}, 60000);

it("another company sees none of them, even by id", async () => {
  const { rows } = await o.s.su.query(
    "select id, server_id, owner_user_id from app.connector_accounts where label='personal'",
  );
  const { id, server_id: serverId, owner_user_id: owner } = rows[0];
  const { db } = o.s.stack.built.core;
  for (const userId of [o.s.eveId, owner]) {
    const found = await db.withTenant({ organizationId: o.s.orgB, userId }, (tx) =>
      accountCandidates(tx, { serverId, userId, agentId: null }),
    );
    expect(found).toEqual([]);
  }
  await fails(o.s.eve.request("DELETE", `/api/v1/connectors/${serverId}/accounts/${id}`), 404);
}, 60000);
