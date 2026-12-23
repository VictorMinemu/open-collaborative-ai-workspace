import { connectText } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { canonicalHash } from "../../lib/canonical-json";
import { finishFixtureTurns } from "../../testing";
import {
  assertNoGlobalFetch,
  auditRows,
  CC_SECRET,
  type ConnectorsStack,
  connectOrgOAuth,
  type Json,
  ok,
  PRE_REGISTERED_CC,
  type Res,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { storeSharedAccount } from "../connectors";

/**
 * 07.41-22 (R-06, D-03; CC-11, CC-12; T-07.41-22-01 … -04): 07.40's `account_choice_required` on a bot's connector call
 * becomes ONE "Which mailbox?" choice card for the person who asked, instead of a bare refusal. The tap stores the choice
 * (a done `account_choice` connect request per asker × conversation × server), re-runs the bot's call through a card
 * action, and later calls in that conversation by that person settle the same tie with it (`pickAccount`'s
 * `chosenAccountId`). The choice never widens access: 07.40 decides again on every call, and a choice whose account the
 * person can no longer use is ignored (a fresh card offers only the usable ones).
 *
 * Cast (organization A): the Gmail-like org sign-in server has the company account and three equally specific team
 * mailboxes, soporte@ (Soporte), info@ (Info) and ventas@ (Ventas), three root departments. Sam is in all three; Alex and
 * Víctor are in Soporte and Info only. Scout is a team bot with Gmail's `whoami`; #ops is a private channel Víctor, Sam,
 * Alex and Scout read (so ventas@, which Alex and Víctor may not use, is never usable there).
 *
 * Real PostgreSQL + Redis; the fake OAuth-protected MCP server in-process, reached only through the egress guard.
 */

const CELL_TOKEN = "ocw-test-cell-token-connect-account-choice-012345";
const ASKED = /asked the person to choose/iu;

let s: ConnectorsStack;
let server: Json;
let safe = "";
let scoutId = "";
let samDm = "";
let alexDm = "";
let opsId = "";
const unit = { soporte: "", info: "", ventas: "" };
const account = { soporte: "", info: "", ventas: "", company: "" };

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

async function turnOf(
  who: { request: ConnectorsStack["victor"]["request"] },
  conversationId: string,
  mention = false,
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(s.stack, s.su, conversationId);
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: mention ? "@scout what's in the mailbox?" : "what's in the mailbox?",
      ...(mention ? { mentions: [{ kind: "agent", id: scoutId }] } : {}),
    }),
  );
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
      [`cell:${s.orgA}`, msg.id, scoutId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0].payload as Json;
}

const call = (eventId: string, account?: string) =>
  cell("/connectors/call", {
    eventId,
    agentId: scoutId,
    connector: safe,
    tool: "whoami",
    arguments: {},
    ...(account === undefined ? {} : { account }),
  });

/** The account the last completed whoami call of `userId` ran on (audit, ids only). */
async function lastAccount(userId: string): Promise<string | undefined> {
  const done = (await auditRows(s, s.orgA, ["bot.tool_call.completed"])).filter(
    (r) => r.user_id === userId && r.metadata.tool === `${safe}__whoami`,
  );
  return done.at(-1)?.metadata.accountId as string | undefined;
}

const completedCount = async () => (await auditRows(s, s.orgA, ["bot.tool_call.completed"])).length;

/** The account-choice requests of `userId` in `conversationId` (superuser read), oldest first. */
const choicesOf = async (userId: string, conversationId: string) =>
  (
    await s.su.query(
      "select * from app.connect_requests where intent = 'account_choice' and asker_user_id = $1 and conversation_id = $2 order by created_at",
      [userId, conversationId],
    )
  ).rows as Json[];

/** A card's stored title and its message body (the summary: search, notices, screen readers). */
const cardTextOf = async (messageId: string) =>
  (
    await s.su.query(
      "select c.title, m.body from app.message_cards c join app.messages m on m.id = c.message_id where c.message_id = $1",
      [messageId],
    )
  ).rows[0] as { title: string; body: string } | undefined;

/** The labels a 409 names, sorted. */
const labelsOf = (r: Res): string[] => [...((r.body?.error?.details?.accounts ?? []) as string[])].sort();

/** A request row's stored options (superuser read). */
const optionsOf = (row: Json | undefined): Json[] => (row?.options ?? []) as Json[];

/** `who`'s view of a card (the `connect` part). */
const viewOf = async (who: ConnectorsStack["sam"], messageId: string) =>
  (await ok(who.request("GET", `/api/v1/cards/${messageId}`))).connect as Json;

/** Taps the option labelled `label` on `who`'s view of the card `messageId`. */
async function tap(who: ConnectorsStack["sam"], messageId: string, label: string): Promise<Res> {
  const view = await viewOf(who, messageId);
  const option = (view.options as Json[]).find((o) => o.label === label);
  expect(option, `option ${label}`).toBeDefined();
  return who.request("POST", `/api/v1/connect/${view.requestId}/choose`, {
    actionHash: view.actionHash,
    optionIds: [option?.id],
  });
}

/** The card-action deliveries on the card `messageId` (the bot's re-run turns). */
const cardActions = async (messageId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $2",
      [`cell:${s.orgA}`, messageId],
    )
  ).rows.map((r) => r.payload as Json);

/** A client-credentials token for the fake's confidential client, obtained the way the API would. */
async function ccBundle(): Promise<Json> {
  const issuer = `${s.fakeBase}/mcp-oauth`;
  const resource = `${s.fakeBase}/mcp-oauth/mcp`;
  const res = await s.browser.fetch(
    `${issuer}/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: PRE_REGISTERED_CC,
        client_secret: CC_SECRET,
        resource,
      }).toString(),
    },
    { privateAllow: [`fake-mcp:${s.fakePort}`] },
  );
  const token = (await res.json()) as Json;
  expect(res.status, JSON.stringify(token)).toBe(200);
  return {
    kind: "client_credentials",
    clientId: PRE_REGISTERED_CC,
    clientSecret: CC_SECRET,
    tokenEndpoint: `${issuer}/token`,
    issuer,
    resource,
    revocationEndpoint: `${issuer}/revoke`,
    authMethod: "client_secret_post",
    scopes: [],
    accessToken: token.access_token,
    expiresAt: Date.now() + Number(token.expires_in) * 1000,
    issuedAt: Date.now(),
  };
}

async function teamAccount(label: string, unitId: string): Promise<string> {
  const { core } = s.stack.built;
  const bundle = await ccBundle();
  const row = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
    storeSharedAccount(tx, core, {
      serverId: server.id,
      label,
      audience: { kind: "units", unitIds: [unitId] },
      method: "client_credentials",
      // biome-ignore lint/suspicious/noExplicitAny: the test builds the sealed bundle literally
      bundle: bundle as any,
      createdBy: s.victorId,
    }),
  );
  return row.id;
}

/** No stable id of an account anywhere in `body`. */
function assertNoAccountIds(body: unknown) {
  const text = JSON.stringify(body);
  for (const id of Object.values(account)) if (id) expect(text).not.toContain(id);
}

beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  scoutId = (
    await ok(
      s.victor.request("POST", "/api/v1/agents", {
        name: "Scout",
        username: "scout",
        instructions: "You are Scout.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id;
  server = await registerOrgConnector(s, { name: "Gmail" });
  safe = server.safeName;
  expect((await connectOrgOAuth(s, s.victor, server.id)).status).toBe(302);
  account.company = String(
    (
      await s.su.query(
        "select id from app.connector_accounts where server_id = $1 and audience_kind = 'company'",
        [server.id],
      )
    ).rows[0]?.id,
  );
  const caps = await ok(s.victor.request("GET", `/api/v1/agents/${scoutId}/capabilities`));
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${scoutId}/capabilities`, {
      tools: [
        ...caps.tools
          .filter((t: Json) => t.granted)
          .map((t: Json) => ({ sourceKind: t.sourceKind, sourceId: t.sourceId, tool: t.tool })),
        { sourceKind: "mcp", sourceId: server.id, tool: `${safe}__whoami` },
        // A side-effecting tool (the fake declares it destructive), for the marks a choice must carry.
        { sourceKind: "mcp", sourceId: server.id, tool: `${safe}__create_record` },
      ],
    }),
  );
  const dept = async (name: string) =>
    (await ok(s.victor.request("POST", "/api/v1/units", { kind: "department", name, parentId: null }))).id;
  unit.soporte = await dept("Soporte");
  unit.info = await dept("Info");
  unit.ventas = await dept("Ventas");
  for (const [unitId, userId] of [
    [unit.soporte, s.samId],
    [unit.info, s.samId],
    [unit.ventas, s.samId],
    [unit.soporte, s.alexId],
    [unit.info, s.alexId],
    // Víctor created #ops, so he reads it: in Soporte and Info, so those two mailboxes may answer there.
    [unit.soporte, s.victorId],
    [unit.info, s.victorId],
  ] as const) {
    await ok(s.victor.request("POST", `/api/v1/units/${unitId}/members`, { userId }));
  }
  account.soporte = await teamAccount("soporte@", unit.soporte);
  account.info = await teamAccount("info@", unit.info);
  account.ventas = await teamAccount("ventas@", unit.ventas);
  samDm = (await ok(s.sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: scoutId }] })))
    .id;
  alexDm = (
    await ok(s.alex.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: scoutId }] }))
  ).id;
  opsId = (await ok(s.victor.request("POST", "/api/v1/channels", { name: "ops", visibility: "private" }))).id;
  for (const id of [s.samId, s.alexId])
    await ok(s.victor.request("POST", `/api/v1/channels/${opsId}/members`, { kind: "user", id }));
  await ok(s.victor.request("POST", `/api/v1/channels/${opsId}/members`, { kind: "agent", id: scoutId }));
}, 240_000);

afterEach(() => {
  assertNoGlobalFetch(s);
});

afterAll(async () => {
  await s?.stop();
});

let samCard = "";
let samChoiceTurn = "";

describe("two fitting accounts become one choice card (Task 1)", () => {
  it("Sam's unlabeled call posts one 'Which mailbox?' card, makes no call and tells the model the person was asked", async () => {
    const before = await completedCount();
    const ev = await turnOf(s.sam, samDm);
    samChoiceTurn = ev.eventId;
    const refused = await call(ev.eventId);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body?.error.code).toBe("account_choice_required");
    expect(refused.body?.error.message).toMatch(ASKED);
    // The plugin's signal that the card is posted: the model waits instead of asking again (07.41-22 follow-up).
    expect(refused.body?.error.details?.asked).toBe(true);
    expect(labelsOf(refused)).toEqual(["info@", "soporte@", "ventas@"]);
    assertNoAccountIds(refused.body);
    expect(await completedCount()).toBe(before);

    const [request, ...more] = await choicesOf(s.samId, samDm);
    expect(more).toEqual([]);
    expect(request).toMatchObject({
      intent: "account_choice",
      widget: "choice",
      state: "idle",
      server_id: server.id,
      agent_id: scoutId,
      turn_event_id: ev.eventId,
      service: "Gmail",
    });
    // The options keep the account ids on the server only; the hash binds the shown accounts.
    const values = optionsOf(request)
      .map((o) => o.value.accountId)
      .sort();
    expect(values).toEqual([account.soporte, account.info, account.ventas].sort());
    expect(request?.action_hash).toBe(
      canonicalHash({
        v: 1,
        requestId: request?.id,
        intent: "account_choice",
        serverId: server.id,
        accountIds: values,
        options: optionsOf(request).map((o) => o.id),
      }),
    );
    samCard = String(request?.card_message_id);
    // 07.41-22 follow-up: the card asks the question as its title, and its summary is the account choice's own copy.
    expect(await cardTextOf(samCard)).toEqual({
      title: "Which mailbox?",
      body: connectText("en", "summary_which_mailbox", { service: "Gmail" }),
    });
    expect(refused.body?.error.message).toBe(connectText("en", "model_account_choice_asked"));

    const view = await viewOf(s.sam, samCard);
    expect(view).toMatchObject({
      viewerIsAsker: true,
      widget: "choice",
      state: "idle",
      question: "which_mailbox",
      multi: false,
      selectedIds: [],
    });
    expect((view.options as Json[]).map((o) => o.label).sort()).toEqual(["info@", "soporte@", "ventas@"]);
    assertNoAccountIds(view);
  });

  it("a second refused call in the same turn, or a later turn while the card waits, posts no new card", async () => {
    const again = await call(samChoiceTurn);
    expect(again.status).toBe(409);
    expect(again.body?.error).toMatchObject({ code: "account_choice_required" });
    expect(again.body?.error.message).toMatch(ASKED);
    const later = await call((await turnOf(s.sam, samDm)).eventId);
    expect(later.body?.error.message).toMatch(ASKED);
    expect(await choicesOf(s.samId, samDm)).toHaveLength(1);
  });

  it("the model's sentence speaks the language of the waiting card (07.41-22 follow-up)", async () => {
    await s.su.query("update app.connect_requests set language = 'es' where card_message_id = $1", [samCard]);
    try {
      const again = await call(samChoiceTurn);
      expect(again.status).toBe(409);
      expect(again.body?.error).toMatchObject({
        code: "account_choice_required",
        message: connectText("es", "model_account_choice_asked"),
      });
      expect(await choicesOf(s.samId, samDm)).toHaveLength(1);
    } finally {
      await s.su.query("update app.connect_requests set language = 'en' where card_message_id = $1", [
        samCard,
      ]);
    }
  });

  it("in #ops Sam's card offers only the mailboxes usable there; Alex gets his own card and never Sam's", async () => {
    const samEv = await turnOf(s.sam, opsId, true);
    const sam = await call(samEv.eventId);
    expect(sam.status, JSON.stringify(sam.body)).toBe(409);
    expect(labelsOf(sam)).toEqual(["info@", "soporte@"]);
    const [samOps] = await choicesOf(s.samId, opsId);
    expect(
      optionsOf(samOps)
        .map((o) => o.value.accountId)
        .sort(),
    ).toEqual([account.soporte, account.info].sort());

    const alex = await call((await turnOf(s.alex, opsId, true)).eventId);
    expect(alex.status, JSON.stringify(alex.body)).toBe(409);
    expect(alex.body?.error.message).toMatch(ASKED);
    const [alexOps, ...extra] = await choicesOf(s.alexId, opsId);
    expect(extra).toEqual([]);
    expect(alexOps?.card_message_id).not.toBe(samOps?.card_message_id);

    // Alex reads Sam's card as a reader (no options, no request), and cannot choose on it.
    const reader = await viewOf(s.alex, String(samOps?.card_message_id));
    expect(reader).toMatchObject({ viewerIsAsker: false, widget: "choice" });
    expect(reader.options).toBeUndefined();
    expect(JSON.stringify(reader)).not.toContain(String(samOps?.id));
    const stolen = await s.alex.request("POST", `/api/v1/connect/${samOps?.id}/choose`, {
      actionHash: samOps?.action_hash,
      optionIds: [optionsOf(samOps)[0]?.id],
    });
    expect(stolen.status).toBe(404);
  });

  it("an automation run keeps 07.40's refusal: no card", async () => {
    const ev = await turnOf(s.alex, alexDm);
    await s.su.query("update app.agent_turns set origin_kind = 'automation' where event_id = $1", [
      ev.eventId,
    ]);
    const refused = await call(ev.eventId);
    expect(refused.status).toBe(409);
    expect(refused.body?.error).toMatchObject({
      code: "account_choice_required",
      message: "Choose an account for this call",
    });
    expect(await choicesOf(s.alexId, alexDm)).toEqual([]);
  });
});

describe("one tap decides the mailbox for the rest of the conversation (Task 2)", () => {
  it("a stale hash is refused; the tap marks the choice done, audits it with ids only and re-runs the bot", async () => {
    const view = await viewOf(s.sam, samCard);
    const soporte = (view.options as Json[]).find((o) => o.label === "soporte@");
    const stale = await s.sam.request("POST", `/api/v1/connect/${view.requestId}/choose`, {
      actionHash: "0".repeat(64),
      optionIds: [soporte?.id],
    });
    expect(stale.status).toBe(409);

    const chosen = await tap(s.sam, samCard, "soporte@");
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    expect(chosen.body).toEqual({ next: "card" });

    const [row] = await choicesOf(s.samId, samDm);
    expect(row).toMatchObject({ widget: "choice", state: "done", account_id: account.soporte });
    const done = await viewOf(s.sam, samCard);
    expect(done).toMatchObject({ widget: "choice", state: "done", selectedIds: [soporte?.id] });

    // One use: a second tap on the same card is refused.
    const twice = await s.sam.request("POST", `/api/v1/connect/${view.requestId}/choose`, {
      actionHash: view.actionHash,
      optionIds: [soporte?.id],
    });
    expect(twice.status).toBe(409);

    const audit = (await auditRows(s, s.orgA, ["connector.connect_decided"])).filter(
      (r) => r.resource_id === row?.id,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({ requestId: row?.id, widget: "choice", decision: "account_chosen" });
    expect(JSON.stringify(audit)).not.toMatch(/soporte@|info@|ventas@/u);

    const [delivery, ...others] = await cardActions(samCard);
    expect(others).toEqual([]);
    expect(delivery?.cardAction).toMatchObject({
      kind: "connect",
      outcome: "approved",
      connected: { service: "Gmail", label: "soporte@" },
    });
    // 07.41 review IN-07: Sam picked an account he already had; nothing was connected.
    expect(delivery?.message.text).toBe("Sam Lee chose the soporte@ account for Gmail.");

    // The re-run call picks soporte@ through the stored choice.
    const rerun = await call(String(delivery?.eventId));
    expect(rerun.status, JSON.stringify(rerun.body)).toBe(200);
    expect(await lastAccount(s.samId)).toBe(account.soporte);
  });

  it("later calls by Sam in the DM use soporte@ with no card; a named account still wins", async () => {
    const later = await call((await turnOf(s.sam, samDm)).eventId);
    expect(later.status, JSON.stringify(later.body)).toBe(200);
    expect(await lastAccount(s.samId)).toBe(account.soporte);
    const named = await call((await turnOf(s.sam, samDm)).eventId, "ventas@");
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect(await lastAccount(s.samId)).toBe(account.ventas);
    expect(await choicesOf(s.samId, samDm)).toHaveLength(1);
  });

  it("the choice holds only in its conversation and only for Sam", async () => {
    // #ops: Sam is still asked there (his own card there waits).
    const ops = await call((await turnOf(s.sam, opsId, true)).eventId);
    expect(ops.status).toBe(409);
    expect(ops.body?.error.message).toMatch(ASKED);
    // Alex in his DM: his own tie, his own card.
    const alex = await call((await turnOf(s.alex, alexDm)).eventId);
    expect(alex.status).toBe(409);
    expect(alex.body?.error.message).toMatch(ASKED);
    expect(await choicesOf(s.alexId, alexDm)).toHaveLength(1);
  });

  it("after Sam leaves Soporte the stored choice is ignored: a fresh card offers only the usable mailboxes", async () => {
    await ok(s.victor.request("DELETE", `/api/v1/units/${unit.soporte}/members/${s.samId}`));
    const ev = await turnOf(s.sam, samDm);
    const refused = await call(ev.eventId);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body?.error.message).toMatch(ASKED);
    expect(labelsOf(refused)).toEqual(["info@", "ventas@"]);
    const rows = await choicesOf(s.samId, samDm);
    expect(rows).toHaveLength(2);
    const fresh = rows[1] as Json;
    expect((fresh.options as Json[]).map((o) => o.value.accountId).sort()).toEqual(
      [account.info, account.ventas].sort(),
    );

    // Sam then leaves Ventas too: tapping ventas@ is refused (never a widening), and the card fails.
    await ok(s.victor.request("DELETE", `/api/v1/units/${unit.ventas}/members/${s.samId}`));
    const refusedTap = await tap(s.sam, String(fresh.card_message_id), "ventas@");
    expect(refusedTap.status, JSON.stringify(refusedTap.body)).toBe(403);
    const [, failed] = await choicesOf(s.samId, samDm);
    expect(failed).toMatchObject({ state: "failed", account_id: null });
    expect(await cardActions(String(fresh.card_message_id))).toEqual([]);

    // Only info@ is left: no tie, no card.
    const only = await call((await turnOf(s.sam, samDm)).eventId);
    expect(only.status, JSON.stringify(only.body)).toBe(200);
    expect(await lastAccount(s.samId)).toBe(account.info);
  });
});

/**
 * Security review (07.41-22): a choice never launders a turn's marks. The re-run turn carries the taint, member data and
 * session-output marks of the turn the card was posted from AND of every turn that reused the waiting card; the
 * originating turn is read again at the tap (marks only ever go up).
 */
describe("the choice carries the asking turns' marks (security review)", () => {
  // Sam is back in Soporte, so soporte@ and info@ both answer in #ops again (Alex's tie there).
  beforeAll(async () => {
    await ok(s.victor.request("POST", `/api/v1/units/${unit.soporte}/members`, { userId: s.samId }));
  });

  /** Alex's waiting card in `conversationId` (one posted by an earlier, unmarked turn). */
  const waitingCard = async (conversationId: string) => {
    const rows = (await choicesOf(s.alexId, conversationId)).filter((r) => r.state === "idle");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tainted).toBe(false);
    return rows[0] as Json;
  };

  /** The re-run turn's row after `who` taps `label` on `card`. */
  async function tapAndRerun(card: Json, label: string): Promise<Json> {
    const chosen = await tap(s.alex, String(card.card_message_id), label);
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    const [delivery] = await cardActions(String(card.card_message_id));
    expect(delivery?.cardAction.connected).toEqual({ service: "Gmail", label });
    return (
      await s.su.query(
        "select event_id, tainted, member_data, session_output_read from app.agent_turns where event_id = $1",
        [delivery?.eventId],
      )
    ).rows[0] as Json;
  }

  it("an untainted card reused by a tainted turn resumes tainted", async () => {
    const card = await waitingCard(alexDm);
    const ev = await turnOf(s.alex, alexDm);
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const asked = await call(ev.eventId);
    expect(asked.status).toBe(409);
    expect(asked.body?.error.message).toMatch(ASKED);
    // The same card waits (no second one), now marked tainted.
    const rows = await choicesOf(s.alexId, alexDm);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: card.id, tainted: true });

    const rerun = await tapAndRerun(card, "info@");
    expect(rerun.tainted).toBe(true);
  });

  it("a side-effecting call stays refused after a choice made from a turn that read session output", async () => {
    const card = await waitingCard(opsId);
    const ev = await turnOf(s.alex, opsId, true);
    await s.su.query("update app.agent_turns set session_output_read = true where event_id = $1", [
      ev.eventId,
    ]);
    const asked = await call(ev.eventId);
    expect(asked.status).toBe(409);
    expect(asked.body?.error.message).toMatch(ASKED);
    expect(await choicesOf(s.alexId, opsId)).toHaveLength(1);

    const rerun = await tapAndRerun(card, "soporte@");
    expect(rerun.session_output_read).toBe(true);
    const write = await cell("/connectors/call", {
      eventId: rerun.event_id,
      agentId: scoutId,
      connector: safe,
      tool: "create_record",
      arguments: { text: "from the choice" },
    });
    expect(write.status, JSON.stringify(write.body)).toBe(409);
    expect(write.body?.error.code).toBe("tainted");
  });
});
