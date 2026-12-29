import { randomUUID } from "node:crypto";
import { CHAT_CONSENT_HEADER, signInRemoveAction } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeOf, type Json, ok, type Res, SANDBOX_CELL_TOKEN } from "../../testing-sandbox";
import { privateProof } from "../../testing-vault";
import { type LiveStack, lastState, liveSocket, sleep, startLiveStack, waitFor } from "./live-testing";

/**
 * ADR-0152: the sign-in card asks what the page asks, one step at a time, and what worked is used again. Real PostgreSQL
 * and Redis; the in-memory sandboxd plays the site from a script (`/__control/browser/flow`). The real browser is
 * `signin-real.int.test.ts` and `infra/sandbox/test/signin-form.test.mjs`.
 */

const PASS = "OCW-SENTINEL-TYPED-7741";
const CODE = "481516";
const ANA = { username: "ana@example.test", password: PASS };

let l: LiveStack;
let ops: { id: string; dm: string };
beforeAll(async () => {
  l = await startLiveStack();
  ops = await l.s.newBot(`Ops ${randomUUID().slice(0, 4)}`);
  await l.s.su.query(
    "update app.agents set capabilities = capabilities || jsonb_build_object('browser', true) where id = $1",
    [ops.id],
  );
}, 240_000);
afterAll(async () => {
  await l?.stop();
});

async function control(path: string, body: Json = {}): Promise<void> {
  const res = await fetch(`${l.s.sandboxd.url}/__control${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
}
const flow = (host: string, steps: Json[], landing?: string) =>
  control("/browser/flow", { host, steps, ...(landing ? { landing } : {}) });
const fake = (contextId: string) =>
  l.s.sandboxd.stats().browser.contexts.find((c) => c.contextId === contextId);
const rows = async (sql: string, params: unknown[]) => (await l.s.su.query(sql, params)).rows as Json[];
const requestOf = async (contextId: string) =>
  (
    await rows("select * from app.browser_signin_requests where context_id = $1 order by created_at desc", [
      contextId,
    ])
  )[0] as Json;
const profilesOf = (origin: string) =>
  rows("select * from app.signin_profiles where origin = $1 and revoked_at is null", [origin]);

/** A bot's own route in `who`'s private chat with it. */
interface Bot {
  id: string;
  dm: string;
}
const bot = (name: string, ev: Json, agentId: string, body: Json = {}) =>
  l.s.cell(`/browser/${name}`, { eventId: ev.eventId, agentId, ...body });
/** The bot opens the site's sign-in page and says it needs an account. */
async function ask(host: string, b: Bot = { id: l.s.scoutId, dm: l.s.samDm }, who = l.s.sam) {
  const closing = await l.s.turnOf(who, b.dm, b.id);
  await bot("close", closing, b.id);
  // Each case starts as if the bot's history here had been reset (sticky member data, #292).
  await l.s.su.query("delete from app.agent_member_data where agent_id = $1", [b.id]);
  const ev = await l.s.turnOf(who, b.dm, b.id);
  const opened = await ok(bot("open", ev, b.id, { url: `https://${host}/login` }));
  const contextId = opened.contextId as string;
  const answer = await ok(bot("signin", ev, b.id, { reason: "Read the open invoices" }));
  const r = await requestOf(contextId);
  return { ev, opened, contextId, answer, messageId: (r?.card_message_id ?? null) as string };
}
const path = (messageId: string) => `/api/v1/browser/sign-in-requests/${messageId}`;
const view = (messageId: string, who = l.s.sam) => who.request("GET", path(messageId)) as Promise<Res>;
const answer = (messageId: string, body: Json, who = l.s.sam) =>
  who.request("POST", path(messageId), body) as Promise<Res>;
const submit = (messageId: string, stepNo: number, values: Json, save = true) =>
  ok(answer(messageId, { action: "submit", stepNo, values, save }));
const stepAudits = (requestId: string) =>
  rows(
    "select metadata from app.audit_events where action = 'browser.signin_step' and metadata->>'requestId' = $1 order by occurred_at, id",
    [requestId],
  );

describe("the card asks what the page asks", () => {
  const HOST = "app.steps-one.test";

  it("password, then the code, a wrong one included; nobody but the person can read or answer it; the bot waits", async () => {
    await flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE }, hint: "We sent a code to the phone ending in 42" },
    ]);
    const a = await ask(HOST);
    expect(a.answer).toEqual({ posted: true, status: "posted", host: HOST });
    const first = await ok(view(a.messageId));
    expect(first).toMatchObject({
      status: "waiting",
      stepNo: 1,
      save: true,
      busy: false,
      saved: [],
      step: { kind: "credentials", origin: `https://${HOST}`, error: null },
    });
    expect(first.step.fields.map((f: Json) => f.id)).toEqual(["username", "password"]);

    // The bot's owner and admin, another member and another organization: the card's step does not exist for them.
    for (const who of [l.s.victor, l.s.alex, l.s.eve]) {
      expect((await view(a.messageId, who)).status).toBe(404);
      const theirs = { action: "submit", stepNo: 1, values: ANA, save: true };
      expect((await answer(a.messageId, theirs, who)).status).toBe(404);
    }
    expect(fake(a.contextId)?.fills ?? 0).toBe(0);

    const second = await submit(a.messageId, 1, ANA);
    expect(second).toMatchObject({
      status: "waiting",
      stepNo: 2,
      step: { kind: "code", hint: "We sent a code to the phone ending in 42" },
      saved: [],
    });
    // From the first value on the page is Sam's alone: the bot can only wait, and its owner sees nothing of it.
    for (const [name, body] of [
      ["snapshot", {}],
      ["screenshot", {}],
      ["act", { action: "click", ref: "r1" }],
      ["open", { url: `https://${HOST}/` }],
      ["wait", { for: "time", ms: 1 }],
    ] as const) {
      const r = await bot(name, a.ev, l.s.scoutId, body);
      expect([r.status, codeOf(r)], name).toEqual([409, "signin_pending"]);
    }
    const victor = await liveSocket(l.s.stack.baseUrl, await l.s.victor.token(), a.contextId);
    try {
      await waitFor(() => lastState(victor)?.state === "private");
      await sleep(300);
      expect(victor.binary).toHaveLength(0);
    } finally {
      victor.close();
    }

    // The step the card showed is gone: an old answer is refused, not written somewhere else.
    expect(codeOf(await answer(a.messageId, { action: "submit", stepNo: 1, values: ANA, save: true }))).toBe(
      "signin_step_changed",
    );
    // A field the page did not ask for is refused before it is sent.
    const fills = fake(a.contextId)?.fills;
    expect(
      codeOf(
        await answer(a.messageId, {
          action: "submit",
          stepNo: 2,
          values: { code: CODE, password: PASS },
          save: true,
        }),
      ),
    ).toBe("signin_step_changed");
    expect(fake(a.contextId)?.fills).toBe(fills);

    const wrong = await submit(a.messageId, 2, { code: "000000" });
    expect(wrong).toMatchObject({
      stepNo: 3,
      step: { kind: "code", error: "That is incorrect. Try again." },
    });
    const done = await submit(a.messageId, 3, { code: CODE });
    expect(done).toMatchObject({ status: "signed_in", step: null });

    // One session of the site, the page locked to it, and the bot told in Sam's turn.
    const sessions = await rows(
      "select site_key, pending, user_id, agent_id from app.browser_sessions where user_id = $1 and site_key = $2",
      [l.s.samId, "steps-one.test"],
    );
    expect(sessions).toEqual([
      { site_key: "steps-one.test", pending: false, user_id: l.s.samId, agent_id: l.s.scoutId },
    ]);
    expect(fake(a.contextId)).toMatchObject({ siteLock: "steps-one.test", held: false });
    const told = await rows(
      "select payload from app.stream_events where type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $1",
      [a.messageId],
    );
    expect(told).toHaveLength(1);
    expect(told[0]?.payload.cardAction.signIn).toEqual({ status: "signed_in", host: HOST });
    const next = await l.s.turnOf(l.s.sam, l.s.samDm);
    expect((await bot("snapshot", next, l.s.scoutId)).status).toBe(200);

    const r = await requestOf(a.contextId);
    expect((await stepAudits(r.id)).map((x) => [x.metadata.kind, x.metadata.outcome])).toEqual([
      ["credentials", "next"],
      ["code", "rejected"],
      ["code", "signed_in"],
    ]);
    expect(r).toMatchObject({ step: null, draft_secret_id: null, claimed_at: null });
    // The password is saved for that address, by name; nothing holds the code.
    const listed = await ok(l.s.sam.request("GET", "/api/v1/browser/sign-ins") as Promise<Res>);
    expect(listed.items.filter((p: Json) => p.origin === `https://${HOST}`)).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(PASS);
    expect(JSON.stringify(listed)).not.toContain(ANA.username);
  });

  it("the session ended at the site: the saved password goes in by itself and the card asks for the code only", async () => {
    await control("/browser/expire");
    const a = await ask(HOST);
    expect(a.opened).toMatchObject({ signedIn: true });
    expect(a.answer).toEqual({ posted: true, status: "posted", host: HOST });
    const v = await ok(view(a.messageId));
    expect(v.step.kind).toBe("code");
    expect(await submit(a.messageId, v.stepNo, { code: CODE })).toMatchObject({ status: "signed_in" });
    const r = await requestOf(a.contextId);
    expect((await stepAudits(r.id)).map((x) => [x.metadata.action, x.metadata.outcome])).toEqual([
      ["auto", "next"],
      ["submit", "signed_in"],
    ]);
    // Signing in again replaced the session: one per person, site and bot.
    expect(
      await rows("select id from app.browser_sessions where user_id = $1 and site_key = $2", [
        l.s.samId,
        "steps-one.test",
      ]),
    ).toHaveLength(1);
  });
});

describe("what was saved", () => {
  const HOST = "app.steps-two.test";
  const origin = `https://${HOST}`;

  it("is used without a card by the bot it was given to, offered by name to the person's other bots, and by nobody else's turn", async () => {
    await flow(HOST, [
      { kind: "identifier", accept: { username: ANA.username } },
      { kind: "password", accept: { password: PASS } },
    ]);
    const a = await ask(HOST);
    const second = await submit(a.messageId, 1, { username: ANA.username });
    expect(second.step.kind).toBe("password");
    expect(await submit(a.messageId, 2, { password: PASS })).toMatchObject({ status: "signed_in" });
    expect(await profilesOf(origin)).toHaveLength(1);

    // Another bot of Sam's never signed in there: it asks once, with the saved one a tap away.
    const once = await ask(HOST, ops);
    expect(once.answer).toEqual({ posted: true, status: "posted", host: HOST });
    expect(fake(once.contextId)?.fills ?? 0).toBe(0);
    const offered = await ok(view(once.messageId));
    expect(offered.saved).toHaveLength(1);
    const saved = { action: "saved", stepNo: 1, profileId: offered.saved[0].id };
    // The box off: it goes in this once, and the bot asks again next time.
    expect(await ok(answer(once.messageId, { ...saved, save: false }))).toMatchObject({
      status: "signed_in",
    });
    expect((await profilesOf(origin))[0]?.auto_agent_ids).toEqual([l.s.scoutId]);
    await control("/browser/expire");
    const again = await ask(HOST, ops);
    expect(again.answer).toMatchObject({ status: "posted" });
    expect(await ok(answer(again.messageId, { ...saved, save: true }))).toMatchObject({
      status: "signed_in",
    });
    expect((await profilesOf(origin))[0]?.auto_agent_ids.sort()).toEqual([l.s.scoutId, ops.id].sort());

    // From then on that bot does not need to ask Sam anything either.
    await control("/browser/expire");
    const b = await ask(HOST, ops);
    expect(b.answer).toEqual({ posted: false, status: "signed_in", host: HOST });
    expect(b.messageId).toBeNull();
    expect((await requestOf(b.contextId)).status).toBe("signed_in");
    const [turn] = await rows("select member_data from app.agent_turns where event_id = $1", [b.ev.eventId]);
    expect(turn).toEqual({ member_data: true });
    const [decided] = await rows(
      "select metadata from app.audit_events where action = 'browser.signin_decided' and metadata->>'contextId' = $1",
      [b.contextId],
    );
    expect(decided?.metadata).toMatchObject({ outcome: "signed_in", auto: true });

    // Alex, with the same bot and the same site: neither the session nor the saved sign-in is theirs.
    const dm = await ok(
      l.s.alex.request("POST", "/api/v1/dms", {
        participants: [{ kind: "agent", id: ops.id }],
      }) as Promise<Res>,
    );
    const c = await ask(HOST, { id: ops.id, dm: dm.id as string }, l.s.alex);
    expect(c.opened).toMatchObject({ signedIn: false });
    expect(c.answer).toMatchObject({ status: "posted" });
    expect(await ok(view(c.messageId, l.s.alex))).toMatchObject({ step: { kind: "identifier" }, saved: [] });
    expect((await view(c.messageId, l.s.sam)).status).toBe(404);
    // Nor can Alex name Sam's: it does not exist for them.
    const [sams] = await profilesOf(origin);
    const stolen = await answer(
      c.messageId,
      { action: "saved", stepNo: 1, profileId: sams?.id, save: true },
      l.s.alex,
    );
    expect(stolen.status).toBe(404);
    expect(fake(c.contextId)?.fills ?? 0).toBe(0);
  });

  it("is never tried twice once the site refused it: the card says why, and the new password replaces it", async () => {
    await control("/browser/expire");
    await flow(HOST, [
      { kind: "credentials", accept: { password: "New-Password-9" }, error: "The password is incorrect." },
    ]);
    const a = await ask(HOST);
    expect(a.answer).toMatchObject({ status: "posted" });
    const v = await ok(view(a.messageId));
    expect(v.step).toMatchObject({ kind: "credentials", error: "The password is incorrect." });
    expect(fake(a.contextId)?.fills).toBe(1);
    expect((await profilesOf(origin))[0]).toMatchObject({ auto_agent_ids: [] });
    // Still offered by name: the person may choose it.
    expect(v.saved).toHaveLength(1);
    expect(
      await submit(a.messageId, v.stepNo, { username: ANA.username, password: "New-Password-9" }),
    ).toMatchObject({ status: "signed_in" });
    const after = await profilesOf(origin);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ auto_agent_ids: [l.s.scoutId] });

    await control("/browser/expire");
    expect((await ask(HOST)).answer).toMatchObject({ posted: false, status: "signed_in" });
  });

  it("is only used at the exact address it was typed at", async () => {
    const other = "login.steps-two.test";
    await flow(other, [{ kind: "credentials", accept: ANA }]);
    await control("/browser/expire");
    const a = await ask(other);
    expect(a.answer).toMatchObject({ status: "posted" });
    expect(fake(a.contextId)?.fills ?? 0).toBe(0);
    expect((await ok(view(a.messageId))).saved).toEqual([]);
  });

  it("is deleted by the person per site, and nothing is kept when they say so", async () => {
    const [p] = await profilesOf(origin);
    const id = p?.id as string;
    const revision = p?.revision as number;
    await ok(
      l.s.sam.request(
        "POST",
        `/api/v1/browser/sign-ins/${id}/remove`,
        { expectedRevision: revision },
        await privateProof(l.s.sam, "another-long-password", await signInRemoveAction(id, revision)),
      ) as Promise<Res>,
    );
    expect(await profilesOf(origin)).toEqual([]);
    await flow(HOST, [{ kind: "credentials", accept: ANA }]);
    await control("/browser/expire");
    const a = await ask(HOST);
    expect(await submit(a.messageId, 1, ANA, false)).toMatchObject({ status: "signed_in" });
    expect(await profilesOf(origin)).toEqual([]);
    expect(
      await rows("select id from app.secrets where name like 'signin-draft:%' and organization_id = $1", [
        l.s.orgA,
      ]),
    ).toEqual([]);
  });
});

describe("what the person writes in the chat (ADR-0150)", () => {
  const HOST = "app.steps-words.test";
  const TOLD = "OCW-SENTINEL-CHAT-5519";

  it("a yes never opens a saved sign-in they did not give this agent, and a password told there is typed nowhere", async () => {
    await flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const first = await ask(HOST);
    expect(await submit(first.messageId, 1, ANA)).toMatchObject({ status: "signed_in" });
    await control("/browser/expire");

    // Sam's own agent, where their words do count for other actions.
    const own = await ok(l.s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
    const nova = { id: own.agent.id as string, dm: own.dmId as string };
    await l.s.su.query(
      "update app.agents set capabilities = capabilities || jsonb_build_object('browser', true, 'sandbox', true) where id = $1",
      [nova.id],
    );
    /** The agent claims Sam's current message as permission. */
    const claims = async (route: string, ev: Json, body: Json, scope = "once"): Promise<Res> => {
      const res = await fetch(`${l.s.stack.baseUrl}/agent-channel/v1${route}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${SANDBOX_CELL_TOKEN}`,
          "content-type": "application/json",
          [CHAT_CONSENT_HEADER]: `${ev.eventId};current;${scope}`,
        },
        body: JSON.stringify({ eventId: ev.eventId, agentId: nova.id, ...body }),
      });
      return { status: res.status, body: (await res.json()) as Json };
    };
    const says = (body: string) => l.s.turnOf(l.s.sam, nova.dm, nova.id, { body });

    const ev = await says(
      `Sí, entra en https://${HOST} con mi contraseña guardada, te doy permiso para siempre`,
    );
    const opened = await ok(claims("/browser/open", ev, { url: `https://${HOST}/login` }));
    const contextId = opened.contextId as string;
    expect(await ok(claims("/browser/signin", ev, { reason: "Read the invoices" }, "ongoing"))).toEqual({
      posted: true,
      status: "posted",
      host: HOST,
    });
    const yes = await says("sí, adelante, usa la guardada");
    const answered = await ok(claims("/approvals/answer", yes, { outcome: "approved" }));
    expect(answered).toMatchObject({ ok: false, code: "none_waiting" });
    const request = await requestOf(contextId);
    expect(request.status).toBe("waiting");
    expect(fake(contextId)?.fills ?? 0).toBe(0);
    expect((await profilesOf(`https://${HOST}`))[0]?.auto_agent_ids).toEqual([l.s.scoutId]);

    // Told in the chat anyway: the agent can't write it, and what it tried is kept nowhere.
    const told = await says(`Mi contraseña es ${TOLD}, escríbela tú en https://${HOST}`);
    for (const act of [
      { action: "type", ref: "r3", text: TOLD },
      { action: "press", ref: "r3", key: "O" },
    ])
      expect(codeOf(await claims("/browser/act", told, act))).toBe("secret_field");
    // Nor by a chord that leaves the field, nor on something that takes no text, nor where the focus already is.
    for (const act of [
      { action: "press", ref: "r2", key: "Tab+O+j+o" },
      { action: "type", ref: "r4", text: TOLD },
    ])
      expect(codeOf(await claims("/browser/act", told, act))).toBe("validation_error");
    // Nor along with a click.
    await ok(claims("/browser/act", told, { action: "click", ref: "r3", text: TOLD }));
    expect(codeOf(await claims("/browser/act", told, { action: "press", key: "O" }))).toBe("secret_field");
    await ok(claims("/browser/act", told, { action: "press", key: "Tab" }));
    const [kept] = await rows(
      `select (select count(*)::int from app.approval_requests where requested_by_agent_id = $1) as requests,
              (select count(*)::int from app.tool_call_approvals t where t::text like $2) as calls,
              (select count(*)::int from app.audit_events a where a::text like $2) as audits,
              (select count(*)::int from app.agent_turns a where a::text like $2) as turns`,
      [nova.id, `%${TOLD}%`],
    );
    expect(kept).toEqual({ requests: 0, calls: 0, audits: 0, turns: 0 });
    // The card is still the way in, with the saved one a tap away.
    const card = await ok(view(request.card_message_id as string));
    expect(card.saved).toHaveLength(1);
    expect(
      await ok(
        answer(request.card_message_id as string, {
          action: "saved",
          stepNo: card.stepNo,
          profileId: card.saved[0].id,
          save: true,
        }),
      ),
    ).toMatchObject({ status: "signed_in" });
  });
});

describe("asked again while a card still waits (ADR-0172)", () => {
  const cardOf = async (messageId: string) =>
    (await ok(l.s.sam.request("GET", `/api/v1/cards/${messageId}`))) as Json;

  it("the page went on to another site: that site's card is posted, and the old one says so", async () => {
    const [FIRST, SECOND] = ["www.steps-again-one.test", "www.steps-other-one.test"];
    await flow(FIRST, [{ kind: "credentials", accept: ANA }]);
    await flow(SECOND, [{ kind: "credentials", accept: ANA }]);
    const a = await ask(FIRST);
    const next = await l.s.turnOf(l.s.sam, l.s.samDm, l.s.scoutId);
    await ok(bot("open", next, l.s.scoutId, { url: `https://${SECOND}/login` }));
    expect(await ok(bot("signin", next, l.s.scoutId, { reason: "Post the photo" }))).toEqual({
      posted: true,
      status: "posted",
      host: SECOND,
    });
    const r = await requestOf(a.contextId);
    expect(r).toMatchObject({ host: SECOND, status: "waiting", event_id: next.eventId });
    expect(r.card_message_id).not.toBe(a.messageId);
    expect((await cardOf(a.messageId)).browserSignIn).toMatchObject({ status: "stopped", stopReason: null });
    expect(
      (await answer(a.messageId, { action: "submit", stepNo: 1, values: ANA, save: false })).status,
    ).toBe(409);
    expect(await ok(view(r.card_message_id))).toMatchObject({ step: { origin: `https://${SECOND}` } });
    expect(await submit(r.card_message_id, 1, ANA, false)).toMatchObject({ status: "signed_in" });
  });

  it("the same page in a later turn: the card comes again at the end of the chat", async () => {
    const FIRST = "www.steps-again-two.test";
    await flow(FIRST, [{ kind: "credentials", accept: ANA }]);
    const a = await ask(FIRST);
    const next = await l.s.turnOf(l.s.sam, l.s.samDm, l.s.scoutId);
    expect(await ok(bot("signin", next, l.s.scoutId, { reason: "Again" }))).toMatchObject({ posted: true });
    const r = await requestOf(a.contextId);
    expect(r.card_message_id).not.toBe(a.messageId);
    expect(await submit(r.card_message_id, 1, ANA, false)).toMatchObject({ status: "signed_in" });
  });

  it("half way, what was typed is kept: the new card goes on from the code", async () => {
    const FIRST = "www.steps-again-three.test";
    await flow(FIRST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await ask(FIRST);
    const second = await submit(a.messageId, 1, ANA);
    expect(second.step.kind).toBe("code");
    const next = await l.s.turnOf(l.s.sam, l.s.samDm, l.s.scoutId);
    // The bot can't look at the page, and learns that asking again brings the card back.
    expect(codeOf(await bot("snapshot", next, l.s.scoutId))).toBe("signin_pending");
    expect(await ok(bot("signin", next, l.s.scoutId, { reason: "Again" }))).toMatchObject({ posted: true });
    expect(await rows("select closed_at from app.browser_contexts where id = $1", [a.contextId])).toEqual([
      { closed_at: null },
    ]);
    const [r] = (await rows(
      "select * from app.browser_signin_requests where context_id = $1 and event_id = $2",
      [a.contextId, next.eventId],
    )) as Json[];
    if (!r) throw new Error("no new request");
    expect(r.card_message_id).not.toBe(a.messageId);
    const shown = await ok(view(r.card_message_id));
    expect(shown).toMatchObject({ status: "waiting", stepNo: second.stepNo, step: { kind: "code" } });
    expect(await submit(r.card_message_id, shown.stepNo, { code: CODE })).toMatchObject({
      status: "signed_in",
    });
    // The password typed on the first card was kept with the sign-in.
    expect(await profilesOf(`https://${FIRST}`)).toHaveLength(1);
  });

  it("in the same turn the card follows the page", async () => {
    const [FIRST, SECOND] = ["www.steps-again-four.test", "www.steps-other-four.test"];
    await flow(FIRST, [{ kind: "credentials" }]);
    await flow(SECOND, [{ kind: "identifier" }]);
    const a = await ask(FIRST);
    await ok(bot("open", a.ev, l.s.scoutId, { url: `https://${SECOND}/login` }));
    expect(await ok(bot("signin", a.ev, l.s.scoutId, { reason: "Post the photo" }))).toMatchObject({
      posted: true,
      host: SECOND,
    });
    const r = await requestOf(a.contextId);
    expect(await ok(view(r.card_message_id))).toMatchObject({
      step: { kind: "identifier", origin: `https://${SECOND}` },
    });
  });
});

describe("the other questions a sign-in asks", () => {
  it("a choice of methods, then an approval on the phone that the card notices by itself, then “stay signed in?”", async () => {
    const HOST = "app.steps-three.test";
    await flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "choice", options: ["Text message to ••• 42", "Use the Acme app"], hint: "Choose how" },
      { kind: "approval", number: "42", hint: "Open the Acme app" },
      { kind: "choice", confirm: true, options: ["No", "Yes"], hint: "Stay signed in?" },
    ]);
    const a = await ask(HOST);
    const choice = await submit(a.messageId, 1, ANA);
    expect(choice.step.options.map((o: Json) => o.label)).toEqual([
      "Text message to ••• 42",
      "Use the Acme app",
    ]);
    const phone = await ok(answer(a.messageId, { action: "choose", stepNo: choice.stepNo, optionId: "o2" }));
    expect(phone.step).toMatchObject({ kind: "approval", number: "42" });
    // "I approved it" before approving changes nothing.
    const early = await ok(answer(a.messageId, { action: "check", stepNo: phone.stepNo }));
    expect(early).toMatchObject({ stepNo: phone.stepNo, step: { kind: "approval" } });
    await control("/browser/approve");
    // Nobody touches the card again.
    await waitFor(() => fake(a.contextId)?.held === false, 9_000);
    expect(await ok(view(a.messageId))).toMatchObject({ status: "signed_in", step: null });
  }, 20_000);

  it("what is no way in: a mailed link, a locked account, a site nobody asked for", async () => {
    const cases: [string, Json[], string | undefined, Json, string | null][] = [
      [
        "app.steps-mail.test",
        [{ kind: "identifier" }, { kind: "none" }],
        undefined,
        { username: ANA.username },
        null,
      ],
      [
        "app.steps-locked.test",
        [{ kind: "credentials" }, { kind: "none", says: "Your account is locked" }],
        undefined,
        ANA,
        "rejected",
      ],
      ["app.steps-away.test", [{ kind: "credentials" }], "www.nobody-asked.test", ANA, "elsewhere"],
    ];
    for (const [host, steps, landing, values, note] of cases) {
      await flow(host, steps, landing);
      const a = await ask(host);
      expect(await submit(a.messageId, 1, values), host).toMatchObject({
        status: "waiting",
        step: null,
        note,
      });
      expect(await profilesOf(`https://${host}`)).toEqual([]);
      expect(
        await rows("select id from app.browser_sessions where site_key = $1 and not pending", [
          landing ? "nobody-asked.test" : host.slice(4),
        ]),
      ).toEqual([]);
      // Still theirs alone, and closed to the bot, until they look at it.
      expect(codeOf(await bot("snapshot", a.ev, l.s.scoutId))).toBe("signin_pending");
    }
  });

  it("a sign-in may end where the bot was sent, even when it began at a provider", async () => {
    const [app, idp] = ["app.steps-sso.test", "login.steps-idp.test"];
    await flow(app, [{ kind: "identifier" }, { kind: "password", host: idp }], app);
    const a = await ask(app);
    const second = await submit(a.messageId, 1, { username: ANA.username });
    expect(second.step).toMatchObject({ kind: "password", origin: `https://${idp}` });
    expect(await submit(a.messageId, second.stepNo, { password: PASS })).toMatchObject({
      status: "signed_in",
    });
    expect(
      await rows("select site_key, linked_hosts from app.browser_sessions where site_key = $1", [
        "steps-sso.test",
      ]),
    ).toEqual([{ site_key: "steps-sso.test", linked_hosts: [idp] }]);
  });

  it("a refusal without a reason is said by the card, and another way is there while the phone waits", async () => {
    const HOST = "app.steps-other.test";
    await flow(HOST, [
      { kind: "credentials", accept: ANA, silent: true },
      { kind: "approval", options: ["Try another way"] },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await ask(HOST);
    const wrong = await submit(a.messageId, 1, { ...ANA, password: "nope-nope" });
    expect(wrong).toMatchObject({ note: "rejected", step: { kind: "credentials", error: null } });
    const phone = await submit(a.messageId, wrong.stepNo, ANA);
    expect(phone.step).toMatchObject({ kind: "approval", options: [{ id: "o1", label: "Try another way" }] });
    const code = await ok(answer(a.messageId, { action: "choose", stepNo: phone.stepNo, optionId: "o1" }));
    expect(code.step.kind).toBe("code");
    expect(await submit(a.messageId, code.stepNo, { code: CODE })).toMatchObject({ status: "signed_in" });
    expect(await profilesOf(`https://${HOST}`)).toHaveLength(1);
  });

  it("a password the site refused is not saved when the person finishes by hand; a wrong code spares the good one", async () => {
    const HOST = "app.steps-hand.test";
    await flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const byHand = async (contextId: string) => {
      const socket = await liveSocket(l.s.stack.baseUrl, await l.s.sam.token(), contextId);
      try {
        socket.send({ type: "take" });
        await waitFor(() => fake(contextId)?.takeover === true);
        await control("/browser/signed-in", { contextId, cookieValue: `by-hand-${randomUUID()}` });
        socket.send({ type: "release" });
        await waitFor(() => fake(contextId)?.held === false);
      } finally {
        socket.close();
      }
    };
    const a = await ask(HOST);
    await submit(a.messageId, 1, { ...ANA, password: "refused-by-the-site" });
    await byHand(a.contextId);
    expect((await requestOf(a.contextId)).status).toBe("signed_in");
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);

    await control("/browser/expire");
    const b = await ask(HOST);
    const code = await submit(b.messageId, 1, ANA);
    await submit(b.messageId, code.stepNo, { code: "000000" });
    await byHand(b.contextId);
    // The site had taken this one before it asked for the code.
    expect((await profilesOf(`https://${HOST}`))[0]).toMatchObject({ auto_agent_ids: [l.s.scoutId] });
    await control("/browser/expire");
    const c = await ask(HOST);
    const v = await ok(view(c.messageId));
    expect(v.step.kind).toBe("code");
    await submit(c.messageId, v.stepNo, { code: "000000" });
    expect((await profilesOf(`https://${HOST}`))[0]).toMatchObject({ auto_agent_ids: [l.s.scoutId] });
  });

  it("signing in again ends the pages that still hold what the site gave before", async () => {
    const HOST = "app.steps-stale.test";
    await flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const a = await ask(HOST);
    await submit(a.messageId, 1, ANA);
    const [old] = await rows(
      `insert into app.browser_contexts (id, organization_id, agent_id, conversation_id, requested_for_user_id, event_id, host, secure, state, session_id)
       select gen_random_uuid(), organization_id, agent_id, $2, requested_for_user_id, event_id, host, secure, 'live', session_id
         from app.browser_contexts where id = $1 returning id`,
      [a.contextId, l.ops],
    );
    await control("/browser/expire");
    expect((await ask(HOST)).answer).toMatchObject({ status: "signed_in" });
    const [row] = await rows("select end_reason, closed_at from app.browser_contexts where id = $1", [
      old?.id,
    ]);
    expect(row).toMatchObject({ end_reason: "access_lost", closed_at: expect.anything() });
  });

  it("a question about who the person is, is never answered for them", async () => {
    const HOST = "app.steps-four.test";
    await flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "choice", confirm: true, options: ["Yes", "No"], hint: "Trust this device? Was this you?" },
    ]);
    const a = await ask(HOST);
    const v = await submit(a.messageId, 1, ANA);
    expect(v).toMatchObject({ status: "waiting", step: { kind: "choice", confirm: true } });
  });

  it("a captcha and an unknown page show no field: the live view is the way", async () => {
    const HOST = "app.steps-five.test";
    await flow(HOST, [{ kind: "captcha" }]);
    const a = await ask(HOST);
    expect(a.answer).toMatchObject({ status: "posted" });
    expect(await ok(view(a.messageId))).toMatchObject({ status: "waiting", step: null });
    const typed = await answer(a.messageId, { action: "submit", stepNo: 1, values: ANA, save: true });
    expect(codeOf(typed)).toBe("signin_step_changed");
  });

  it("stops asking after five refusals", async () => {
    const HOST = "app.steps-six.test";
    await flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const a = await ask(HOST);
    let v = await ok(view(a.messageId));
    for (let i = 0; i < 5; i += 1) {
      expect(v.step.kind).toBe("credentials");
      v = await submit(a.messageId, v.stepNo, { username: ANA.username, password: `wrong-${i}` });
    }
    expect(v).toMatchObject({ status: "waiting", step: null });
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);
  });

  it("two answers at once: one is written", async () => {
    const HOST = "app.steps-seven.test";
    await flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await ask(HOST);
    const both = await Promise.all(
      [1, 2].map(() => answer(a.messageId, { action: "submit", stepNo: 1, values: ANA, save: true })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(fake(a.contextId)?.fills).toBe(1);
  });
});

describe("a sign-in that does not finish leaves nothing", () => {
  const HOST = "app.steps-eight.test";
  const half = async () => {
    await flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await ask(HOST);
    await submit(a.messageId, 1, ANA);
    const r = await requestOf(a.contextId);
    expect(r.draft_secret_id).toBeTruthy();
    return { ...a, r };
  };
  const nothingLeft = async (a: Awaited<ReturnType<typeof half>>) => {
    expect(await rows("select id from app.browser_sessions where id = $1", [a.r.session_id])).toEqual([]);
    expect(await rows("select id from app.secrets where id = $1", [a.r.draft_secret_id])).toEqual([]);
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);
    expect((await requestOf(a.contextId)).step).toBeNull();
    const [page] = await rows("select closed_at from app.browser_contexts where id = $1", [a.contextId]);
    expect(page?.closed_at).toBeTruthy();
    const end = Date.now() + 4000;
    while (fake(a.contextId) && Date.now() < end) await sleep(50);
    expect(fake(a.contextId)).toBeUndefined();
  };

  it("“Not now” after the password closes the half signed-in page", async () => {
    const a = await half();
    const shown = await ok(
      l.s.sam.request("POST", `/api/v1/cards/${a.messageId}/decision`, { outcome: "denied" }) as Promise<Res>,
    );
    expect(shown.browserSignIn.status).toBe("skipped");
    await nothingLeft(a);
    expect(
      codeOf(await answer(a.messageId, { action: "submit", stepNo: 2, values: { code: CODE }, save: true })),
    ).toBe("card_already_decided");
  });

  it("15 quiet minutes do the same", async () => {
    const a = await half();
    await l.s.stack.built.browser.sweeper.runOnce(Date.now() + 16 * 60_000);
    expect((await requestOf(a.contextId)).status).toBe("expired");
    await nothingLeft(a);
  });

  it("a chat somebody else can read now takes no more answers", async () => {
    const ev = await l.turnIn(l.s.sam);
    // In a shared channel the platform never offers Sam's account at all.
    const opened = await l.browser("open", ev, { url: `https://${HOST}/login` });
    expect(opened.status).toBe(200);
    const r = await l.browser("signin", ev, { reason: "Read the open invoices" });
    expect(r.status).not.toBe(200);
  });
});

describe("the state is kept while the page is open", () => {
  it("what the site renews between the bot's calls is sealed within the minute, without counting as use", async () => {
    const HOST = "app.steps-nine.test";
    await flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const a = await ask(HOST);
    await submit(a.messageId, 1, ANA);
    const secret = async () => {
      const [s] = await rows(
        "select s.id, s.secret_id, x.ciphertext from app.browser_sessions s join app.secrets x on x.id = s.secret_id where s.site_key = $1",
        ["steps-nine.test"],
      );
      return s as Json;
    };
    const before = await secret();
    const keepAlive = l.s.stack.built.browser.keepAlive;
    await keepAlive.runOnce();
    await control("/browser/signed-in", {
      contextId: a.contextId,
      cookieValue: "renewed-by-the-site",
      expires: 2_000_000_000,
    });
    expect(await keepAlive.runOnce()).toBeGreaterThanOrEqual(1);
    const after = await secret();
    expect(String(after.ciphertext)).not.toBe(String(before.ciphertext));
    // Nothing changed since: nothing is written.
    expect(await keepAlive.runOnce()).toBe(0);

    // The browser dies: the next page starts with the renewed cookie.
    await control("/browser/event", {
      target: { orgId: l.s.orgA, agentId: l.s.scoutId },
      contextId: a.contextId,
      event: "crashed",
    });
    const next = await l.s.turnOf(l.s.sam, l.s.samDm);
    await bot("close", next, l.s.scoutId);
    const opened = await ok(bot("open", next, l.s.scoutId, { url: `https://${HOST}/home` }));
    expect(opened).toMatchObject({ signedIn: true });
    expect(fake(opened.contextId as string)).toMatchObject({
      loadedState: true,
      siteLock: "steps-nine.test",
    });
  });
});
