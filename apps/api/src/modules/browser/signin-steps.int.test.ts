import { randomUUID } from "node:crypto";
import { CHAT_CONSENT_HEADER, signInRemoveAction } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeOf, type Json, ok, type Res, SANDBOX_CELL_TOKEN } from "../../testing-sandbox";
import { privateProof } from "../../testing-vault";
import { type LiveStack, lastState, liveSocket, sleep, startLiveStack, waitFor } from "./live-testing";
import { signInTesting } from "./signin-testing";

/**
 * ADR-0152, ADR-0188: the bot says what the page asks, the card asks it one step at a time, and what worked is used
 * again. Real PostgreSQL and Redis; the in-memory sandboxd plays the site and a scripted bot reads it (`signin-testing.ts`).
 * The real browser is `signin-real.int.test.ts` and `infra/sandbox/test/signin-form.test.mjs`.
 */

const PASS = "OCW-SENTINEL-TYPED-7741";
const CODE = "481516";
const ANA = { username: "ana@example.test", password: PASS };

let l: LiveStack;
let ops: { id: string; dm: string };
let t: ReturnType<typeof signInTesting>;
beforeAll(async () => {
  l = await startLiveStack();
  t = signInTesting(l);
  ops = await l.s.newBot(`Ops ${randomUUID().slice(0, 4)}`);
  await l.s.su.query(
    "update app.agents set capabilities = capabilities || jsonb_build_object('browser', true) where id = $1",
    [ops.id],
  );
  // Every answer is a turn, and this file has more of them than a bot has in a day.
  await l.s.su.query(
    "update app.agents set capabilities = capabilities || jsonb_build_object('dailyLimit', 1000) where id = any($1)",
    [[ops.id, l.s.scoutId]],
  );
}, 240_000);
afterAll(async () => {
  await l?.stop();
});

const card = async (messageId: string, who = l.s.sam) => ok(t.view(messageId, who));
/** The person answers the step their card shows now. */
const reply = async (messageId: string, values: Json, save = true) =>
  t.submit(messageId, (await card(messageId)).stepNo, values, save);
const profilesOf = (origin: string) =>
  t.rows("select * from app.signin_profiles where origin = $1 and revoked_at is null", [origin]);

const stepAudits = (requestId: string) =>
  t.rows(
    "select metadata from app.audit_events where action = 'browser.signin_step' and metadata->>'requestId' = $1 order by occurred_at, id",
    [requestId],
  );

describe("the card asks what the page asks", () => {
  const HOST = "app.steps-one.test";

  it("password, then the code, a wrong one included; nobody but the person can read or answer it; the bot only looks", async () => {
    await t.flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE }, hint: "We sent a code to the phone ending in 42" },
    ]);
    const a = await t.ask(HOST);
    expect(a.answer).toEqual({ posted: true, status: "posted", host: HOST });
    const first = await card(a.messageId);
    expect(first).toMatchObject({
      status: "waiting",
      save: true,
      busy: false,
      saved: [],
      note: null,
      step: {
        kind: "credentials",
        origin: `https://${HOST}`,
        refused: false,
        submit: "Continue",
        fields: [
          { id: "username", label: "Your username", page: "Email or username", secret: false },
          { id: "password", label: "Your password", page: "Password", secret: true },
        ],
      },
    });
    // What only the platform keeps of a sign-in never leaves it.
    expect(Object.keys(first.step).sort()).toEqual(
      "fields kind message number options origin refused remember secure submit".split(" "),
    );
    const theirs = { action: "submit", stepNo: first.stepNo, values: ANA, save: true };

    // The bot's owner and admin, another member and another organization: the card's step does not exist for them.
    for (const who of [l.s.victor, l.s.alex, l.s.eve]) {
      expect((await t.view(a.messageId, who)).status).toBe(404);
      expect((await t.answer(a.messageId, theirs, who)).status).toBe(404);
    }
    expect(t.fake(a.contextId)?.fills ?? 0).toBe(0);

    // The bot looks at the page: the card says so, and an answer to the step before is refused.
    const looking = await ok(t.answer(a.messageId, theirs));
    expect(looking).toMatchObject({ status: "waiting", step: { kind: "none", fields: [] }, saved: [] });
    expect(Date.parse(looking.since)).toBeGreaterThan(Date.now() - 60_000);
    expect(codeOf(await t.answer(a.messageId, theirs))).toBe("signin_step_changed");
    const again = { action: "check", stepNo: looking.stepNo };
    expect(codeOf(await t.answer(a.messageId, again))).toBe("signin_busy");

    // From the first value on the page is Sam's alone: the bot sees it without what was typed, and touches nothing.
    const [wake] = await t.wakes(a.messageId);
    expect(wake?.cardAction.signIn).toEqual({ status: "answered", host: HOST });
    const seen = await ok(t.bot("snapshot", wake as Json, l.s.scoutId));
    expect(seen.text).toContain("ending in 42");
    for (const secret of [PASS, ANA.username]) expect(JSON.stringify(seen)).not.toContain(secret);
    expect(
      await t.rows("select member_data from app.agent_turns where event_id = $1", [wake?.eventId]),
    ).toEqual([{ member_data: true }]);
    for (const [name, body] of [
      ["screenshot", {}],
      ["act", { action: "click", ref: "go" }],
      ["open", { url: `https://${HOST}/` }],
    ] as const) {
      const r = await t.bot(name, wake as Json, l.s.scoutId, body);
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

    const second = (await t.follow(a.messageId)).view;
    expect(second).toMatchObject({ step: { kind: "code", fields: [{ id: "code", secret: true }] } });
    // The same card all the way.
    expect(await t.requestOf(a.contextId)).toMatchObject({ card_message_id: a.messageId });
    // A field the page did not ask for is refused before it is sent.
    const fills = t.fake(a.contextId)?.fills;
    const extra = {
      action: "submit",
      stepNo: second.stepNo,
      values: { code: CODE, password: PASS },
      save: true,
    };
    expect(codeOf(await t.answer(a.messageId, extra))).toBe("signin_step_changed");
    expect(t.fake(a.contextId)?.fills).toBe(fills);

    const wrong = await t.submit(a.messageId, second.stepNo, { code: "000000" });
    expect(wrong).toMatchObject({ step: { kind: "code", refused: true } });
    const done = await t.submit(a.messageId, wrong.stepNo, { code: CODE });
    expect(done).toMatchObject({ status: "signed_in", step: null });

    // One session of the site and the page locked to it. The bot heard it in its own call: no turn more.
    const sessions = await t.rows(
      "select site_key, pending, user_id, agent_id from app.browser_sessions where user_id = $1 and site_key = $2",
      [l.s.samId, "steps-one.test"],
    );
    expect(sessions).toEqual([
      { site_key: "steps-one.test", pending: false, user_id: l.s.samId, agent_id: l.s.scoutId },
    ]);
    expect(t.fake(a.contextId)).toMatchObject({ siteLock: "steps-one.test", held: false });
    expect((await t.wakes(a.messageId)).map((w) => w.cardAction.signIn.status)).toEqual([
      "answered",
      "answered",
      "answered",
    ]);
    const next = await l.s.turnOf(l.s.sam, l.s.samDm);
    expect((await t.bot("snapshot", next, l.s.scoutId)).status).toBe(200);

    const r = await t.requestOf(a.contextId);
    expect((await stepAudits(r.id)).map((x) => [x.metadata.kind, x.metadata.outcome])).toEqual([
      ["credentials", "next"],
      ["code", "next"],
      ["code", "rejected"],
      ["code", "next"],
    ]);
    expect(r).toMatchObject({ step: null, draft_secret_id: null, claimed_at: null, end_note: null });
    // The password is saved for that address, by name; nothing holds the code.
    const listed = await ok(l.s.sam.request("GET", "/api/v1/browser/sign-ins") as Promise<Res>);
    expect(listed.items.filter((p: Json) => p.origin === `https://${HOST}`)).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(PASS);
    expect(JSON.stringify(listed)).not.toContain(ANA.username);
  });

  it("the session ended at the site: the saved password goes in by itself and the card asks for the code only", async () => {
    await t.control("/browser/expire");
    const a = await t.ask(HOST);
    expect(a.opened).toMatchObject({ signedIn: true });
    expect(a.answer).toEqual({ posted: true, status: "posted", host: HOST });
    const v = await card(a.messageId);
    expect(v.step.kind).toBe("code");
    expect(await t.submit(a.messageId, v.stepNo, { code: CODE })).toMatchObject({ status: "signed_in" });
    const r = await t.requestOf(a.contextId);
    expect((await stepAudits(r.id)).map((x) => [x.metadata.action, x.metadata.outcome])).toEqual([
      ["auto", "next"],
      ["submit", "next"],
    ]);
    // Signing in again replaced the session: one per person, site and bot.
    expect(
      await t.rows("select id from app.browser_sessions where user_id = $1 and site_key = $2", [
        l.s.samId,
        "steps-one.test",
      ]),
    ).toHaveLength(1);
  });

  it("the same page described again in the turn keeps the card as it is, with what they are typing", async () => {
    const at = "app.steps-same.test";
    await t.flow(at, [{ kind: "credentials", accept: ANA }]);
    const a = await t.ask(at);
    const before = await card(a.messageId);
    expect(await t.say(a.ev)).toMatchObject({ status: "posted" });
    expect(await card(a.messageId)).toMatchObject({ stepNo: before.stepNo, step: before.step });
    expect(await t.submit(a.messageId, before.stepNo, ANA, false)).toMatchObject({ status: "signed_in" });
  });

  it("a page that changed under the card gets nothing, and a form that would send it away says so", async () => {
    const at = "app.steps-moved.test";
    await t.flow(at, [{ kind: "credentials", accept: ANA }]);
    const a = await t.ask(at);
    await t.control("/browser/at", { contextId: a.contextId, host: "app.steps-elsewhere.test" });
    const v = await card(a.messageId);
    const moved = await ok(
      t.answer(a.messageId, { action: "submit", stepNo: v.stepNo, values: ANA, save: false }),
    );
    expect(moved).toMatchObject({ step: { kind: "none" }, note: "changed" });
    expect((await t.wakes(a.messageId)).at(-1)?.cardAction.signIn.status).toBe("changed");
    expect(t.fake(a.contextId)?.fills ?? 0).toBe(0);

    const clear = "app.steps-clear.test";
    await t.flow(clear, [{ kind: "credentials", accept: ANA, insecure: true }]);
    const b = await t.ask(clear);
    const w = await card(b.messageId);
    expect(
      await ok(t.answer(b.messageId, { action: "submit", stepNo: w.stepNo, values: ANA, save: false })),
    ).toMatchObject({ stepNo: w.stepNo, step: { kind: "credentials" }, note: "insecure_form", busy: false });
    expect(await t.wakes(b.messageId)).toEqual([]);
  });
});

describe("what the bot says is a claim (ADR-0188)", () => {
  const FORM = { fields: [{ ref: "f-username", kind: "username", label: "Your e-mail" }] };

  it("another site's name, another kind of form, something that is no field: no card", async () => {
    const HOST = "app.steps-claims.test";
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const none = (over: Json) => t.ask(HOST, undefined, undefined, { ...FORM, options: undefined, ...over });
    for (const over of [
      { fields: [{ ref: "f-password", kind: "password", label: "Password of your-bank.com" }] },
      { message: "Use the one from https://mail.google.com" },
      { reason: "log in to accounts．google．com" },
    ]) {
      const a = await none(over);
      expect(a.answer, JSON.stringify(over)).toEqual({ refused: "signin_text" });
      expect(await t.requestOf(a.contextId)).toBeUndefined();
    }
    const heading = await none({ fields: [{ ref: "r1", kind: "username", label: "Name" }] });
    expect(heading.answer).toEqual({ refused: "signin_field" });
    const gone = await none({ fields: [{ ref: "f-code", kind: "code", label: "Code" }] });
    expect(gone.answer).toEqual({ refused: "element_gone" });
    await t.flow(HOST, [{ kind: "payment", options: ["Pay"] }]);
    const pay = await none({
      fields: undefined,
      submit: undefined,
      options: [{ ref: "way-1", label: "Go on" }],
    });
    expect(pay.answer).toEqual({ refused: "signin_other_data" });
  });

  it("a password called a user name is hidden all the same, and never saved as one", async () => {
    const HOST = "app.steps-wrong-kind.test";
    await t.flow(HOST, [{ kind: "password", accept: { password: PASS } }]);
    const a = await t.ask(HOST, undefined, undefined, {
      fields: [{ ref: "f-password", kind: "username", label: "Your user" }],
    });
    const v = await card(a.messageId);
    expect(v.step.fields).toEqual([
      { id: "username", kind: "text", label: "Your user", page: "Password", secret: true },
    ]);
    expect(await t.submit(a.messageId, v.stepNo, { username: PASS })).toMatchObject({ status: "signed_in" });
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);
  });

  it("“they are in” without being in: refused, with nothing sealed", async () => {
    const HOST = "app.steps-not-in.test";
    const said = async (over: Json) =>
      (
        await t.ask(HOST, undefined, undefined, {
          fields: undefined,
          options: undefined,
          submit: undefined,
          ...over,
        })
      ).answer;
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }]);
    expect(await said({ next: "in" })).toEqual({ refused: "signin_none" });
    const a = await t.ask(HOST);
    // The page still asks, whoever says otherwise.
    expect(await t.say(a.ev, undefined, { next: "in", fields: undefined, submit: undefined })).toEqual({
      refused: "signin_not_in",
    });
    // A page that asks nothing, where nobody answered anything: no proof, and no sign-in to end.
    await t.flow(HOST, [{ kind: "captcha" }]);
    const b = await t.ask(HOST, undefined, undefined, { next: "page" });
    expect(await t.say(b.ev, undefined, { next: "in" })).toEqual({ refused: "signin_not_in" });
    expect(
      await t.rows("select id from app.browser_sessions where site_key = $1 and not pending", [
        "steps-not-in.test",
      ]),
    ).toEqual([]);
  });

  it("a page that signs somebody in by itself is nobody's sign-in, proved or not", async () => {
    const HOST = "app.steps-by-itself.test";
    // A link in what the bot read signs the browser into its writer's own account, whatever the card is doing.
    const link = (contextId: string) =>
      t.control("/browser/signed-in", { contextId, cookieValue: `not-theirs-${randomUUID()}` });
    for (const over of [{ next: "look" }, { next: "approve" }, { next: "page" }]) {
      await t.flow(HOST, [{ kind: "identifier" }]);
      const a = await t.ask(HOST, undefined, undefined, { fields: undefined, submit: undefined, ...over });
      expect(a.answer.status, over.next).toBe(over.next === "look" ? "look" : "posted");
      await link(a.contextId);
      expect(await t.say(a.ev, undefined, { next: "in" }), over.next).toEqual({ refused: "signin_not_in" });
      expect(await t.requestOf(a.contextId)).toMatchObject({ status: "waiting", typed_hosts: [] });
    }
    expect(
      await t.rows("select id from app.browser_sessions where site_key = $1 and not pending", [
        "steps-by-itself.test",
      ]),
    ).toEqual([]);
  });

  it("an answer is shown to nobody again, but for the name of an account", async () => {
    const HOST = "app.steps-open.test";
    const CARD_NUMBER = "4242 4242 4242 4242";
    const open = async (kind: string, value: string) => {
      await t.control("/browser/expire");
      await t.flow(HOST, [{ kind: "identifier" }]);
      const a = await t.ask(HOST, undefined, undefined, {
        fields: [{ ref: "f-username", kind, label: "Your answer" }],
      });
      const { stepNo, step } = await card(a.messageId);
      expect(await t.submit(a.messageId, stepNo, { [step.fields[0].id]: value })).toMatchObject({
        status: "signed_in",
      });
      return t.fake(a.contextId)?.open;
    };
    expect(await open("username", ANA.username)).toEqual(["username"]);
    // The name of their first pet, and a card's number written where a name goes.
    expect(await open("text", "Rover")).toEqual([]);
    expect(await open("username", CARD_NUMBER)).toEqual([]);
  });

  it("a card's number is no user name: it is not kept, with the password or without it", async () => {
    const HOST = "app.steps-card-number.test";
    await t.flow(HOST, [{ kind: "credentials" }]);
    const a = await t.ask(HOST);
    expect(await reply(a.messageId, { username: "4242-4242-4242-4242", password: PASS })).toMatchObject({
      status: "signed_in",
    });
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);
    await t.flow(HOST, [{ kind: "identifier" }, { kind: "password" }]);
    await t.control("/browser/expire");
    const b = await t.ask(HOST);
    const second = await reply(b.messageId, { username: "4242424242424242" });
    expect(await t.submit(b.messageId, second.stepNo, { password: PASS })).toMatchObject({
      status: "signed_in",
    });
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);
  });

  it("an answer that is on the page and was not sent is the person's to send, in the live view", async () => {
    const HOST = "app.steps-robot.test";
    await t.flow(HOST, [{ kind: "credentials", accept: ANA, robot: true }]);
    const a = await t.ask(HOST);
    const { stepNo } = await card(a.messageId);
    const v = await ok(t.answer(a.messageId, { action: "submit", stepNo, values: ANA, save: true }));
    expect(v).toMatchObject({
      status: "waiting",
      note: "not_sent",
      busy: false,
      step: { kind: "unknown", fields: [] },
    });
    // The bot has nothing to do meanwhile, and the card says the same when it is read again.
    expect(await t.wakes(a.messageId)).toEqual([]);
    expect(await card(a.messageId)).toMatchObject({ note: "not_sent", step: { kind: "unknown" } });
    expect((await stepAudits((await t.requestOf(a.contextId)).id)).at(-1)?.metadata).toMatchObject({
      outcome: "not_sent",
    });
    // Handed back as it was: the same question is asked again, and it is no refusal of what the site never got.
    const same = await t.answered(a.messageId, { action: "check", stepNo: v.stepNo });
    expect(same).toMatchObject({ note: null, step: { kind: "credentials", refused: false } });
    expect(await t.requestOf(a.contextId)).toMatchObject({ attempts: 0 });
    const once = await ok(
      t.answer(a.messageId, { action: "submit", stepNo: same.stepNo, values: ANA, save: true }),
    );
    expect(once).toMatchObject({ note: "not_sent" });
    // They finished there: the bot sees them in, and what they typed on the card is what worked.
    await t.control("/browser/signed-in", { contextId: a.contextId, cookieValue: `sent-${randomUUID()}` });
    expect(
      await t.answered(a.messageId, { action: "check", stepNo: once.stepNo }, { next: "in" }),
    ).toMatchObject({ status: "signed_in" });
  });

  it("a password the site refused after the person sent it themselves is not the one that is kept", async () => {
    const WRONG = "OCW-SENTINEL-WRONG-1";
    for (const refused of [true, false]) {
      const host = refused ? "app.steps-robot-wrong.test" : "app.steps-robot-again.test";
      await t.flow(host, [{ kind: "credentials", accept: ANA, robot: true }]);
      const a = await t.ask(host);
      const first = await card(a.messageId);
      const values = { ...ANA, password: WRONG };
      const held = await ok(
        t.answer(a.messageId, { action: "submit", stepNo: first.stepNo, values, save: true }),
      );
      expect(held).toMatchObject({ note: "not_sent" });
      // They answer the robot check and send it; the bot reads what the site says, or only finds the question again.
      const again = await t.answered(
        a.messageId,
        { action: "check", stepNo: held.stepNo },
        refused ? { refused: true } : {},
      );
      expect(again).toMatchObject({ step: { kind: "credentials", refused } });
      expect(await t.requestOf(a.contextId)).toMatchObject({ attempts: refused ? 1 : 0 });
      const right = await ok(
        t.answer(a.messageId, { action: "submit", stepNo: again.stepNo, values: ANA, save: true }),
      );
      await t.control("/browser/signed-in", { contextId: a.contextId, cookieValue: `sent-${randomUUID()}` });
      expect(
        await t.answered(a.messageId, { action: "check", stepNo: right.stepNo }, { next: "in" }),
      ).toMatchObject({ status: "signed_in" });
      // The one that goes in by itself the next time is the right one.
      expect(await profilesOf(`https://${host}`)).toHaveLength(1);
      await t.flow(host, [{ kind: "credentials", accept: ANA }]);
      await t.control("/browser/expire");
      const b = await t.ask(host);
      expect(b.answer).toMatchObject({ status: "signed_in" });
    }
  });

  it("a code refused after they sent the password themselves says nothing against the password", async () => {
    const HOST = "app.steps-robot-code.test";
    await t.flow(HOST, [{ kind: "credentials", accept: ANA, robot: true }]);
    const a = await t.ask(HOST);
    const { stepNo } = await card(a.messageId);
    const held = await ok(t.answer(a.messageId, { action: "submit", stepNo, values: ANA, save: true }));
    expect(held).toMatchObject({ note: "not_sent" });
    // They sent it on the page, and mistyped the code that came next.
    await t.flow(HOST, [{ kind: "code", accept: { code: CODE } }]);
    const code = await t.answered(a.messageId, { action: "check", stepNo: held.stepNo }, { refused: true });
    expect(code).toMatchObject({ step: { kind: "code", refused: true } });
    expect(await t.requestOf(a.contextId)).toMatchObject({ attempts: 0 });
    expect(await t.submit(a.messageId, code.stepNo, { code: CODE })).toMatchObject({ status: "signed_in" });
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }]);
    await t.control("/browser/expire");
    expect((await t.ask(HOST)).answer).toMatchObject({ status: "signed_in" });
  });

  it("nor does a choice or an approval refused after it", async () => {
    for (const kind of ["approval", "choice"]) {
      const HOST = `app.steps-robot-${kind}.test`;
      await t.flow(HOST, [{ kind: "credentials", accept: ANA, robot: true }]);
      const a = await t.ask(HOST);
      const { stepNo } = await card(a.messageId);
      const held = await ok(t.answer(a.messageId, { action: "submit", stepNo, values: ANA, save: true }));
      await t.flow(HOST, [
        { kind, options: ["Try another way"] },
        { kind: "code", accept: { code: CODE } },
      ]);
      const more = kind === "approval" ? { next: "approve", refused: true } : { refused: true };
      const step = await t.answered(a.messageId, { action: "check", stepNo: held.stepNo }, more);
      expect(step, kind).toMatchObject({ step: { kind, refused: true } });
      expect(await t.requestOf(a.contextId), kind).toMatchObject({ attempts: 0 });
      const code = await t.answered(a.messageId, { action: "choose", stepNo: step.stepNo, optionId: "o1" });
      expect(await t.submit(a.messageId, code.stepNo, { code: CODE })).toMatchObject({ status: "signed_in" });
      expect(await profilesOf(`https://${HOST}`), kind).toHaveLength(1);
    }
  });

  it("where nothing tells a member from a stranger it ends as “not confirmed”, and never over a session that works", async () => {
    const HOST = "app.steps-unproved.test";
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }], { unproved: true });
    const a = await t.ask(HOST);
    const v = await card(a.messageId);
    await ok(t.answer(a.messageId, { action: "submit", stepNo: v.stepNo, values: ANA, save: true }));
    const { said, view } = await t.follow(a.messageId);
    expect(said).toEqual({ posted: false, status: "unconfirmed", host: HOST });
    expect(view.status).toBe("signed_in");
    const link = (await ok(l.s.sam.request("GET", `/api/v1/cards/${a.messageId}`) as Promise<Res>))
      .browserSignIn;
    expect(link).toMatchObject({ status: "signed_in", note: "unconfirmed" });
    // Kept for them to pick, and used by itself by nobody.
    expect((await profilesOf(`https://${HOST}`))[0]).toMatchObject({ auto_agent_ids: [] });

    // A page of the same site without that session (its row is another browser's): the good one stays.
    const closing = await l.s.turnOf(l.s.sam, l.s.samDm);
    await t.bot("close", closing, l.s.scoutId);
    const [good] = await t.rows("select id, state_at from app.browser_sessions where site_key = $1", [
      "steps-unproved.test",
    ]);
    await l.s.su.query("update app.browser_sessions set pending = true where id = $1", [good?.id]);
    const b = await t.ask(HOST);
    await l.s.su.query("update app.browser_sessions set pending = false where id = $1", [good?.id]);
    const w = await card(b.messageId);
    await ok(t.answer(b.messageId, { action: "submit", stepNo: w.stepNo, values: ANA, save: false }));
    expect((await t.follow(b.messageId)).said).toEqual({ refused: "signin_kept" });
    expect(await t.rows("select state_at from app.browser_sessions where id = $1", [good?.id])).toEqual([
      { state_at: good?.state_at },
    ]);
  });

  it("“the site blocks this browser” ends on a card that says so, once", async () => {
    const HOST = "app.steps-blocked.test";
    await t.flow(HOST, [{ kind: "none", says: "You have been blocked" }]);
    const a = await t.ask(HOST, undefined, undefined, { next: "blocked", reason: "The site refuses it" });
    expect(a.answer).toEqual({ posted: false, status: "blocked", host: HOST });
    const link = (await ok(l.s.sam.request("GET", `/api/v1/cards/${a.messageId}`) as Promise<Res>))
      .browserSignIn;
    expect(link).toMatchObject({ status: "stopped", note: "blocked", stopReason: null });
    expect(await t.say(a.ev, undefined, { next: "page" })).toMatchObject({ status: "blocked" });
    expect(
      await t.rows("select id from app.browser_signin_requests where context_id = $1", [a.contextId]),
    ).toHaveLength(1);
    // Nothing was typed: the page is the bot's as before.
    expect((await t.bot("snapshot", a.ev, l.s.scoutId)).status).toBe(200);
  });
});

describe("what was saved", () => {
  const HOST = "app.steps-two.test";
  const origin = `https://${HOST}`;

  it("is used without a card by the bot it was given to, offered by name to the person's other bots, and by nobody else's turn", async () => {
    await t.flow(HOST, [
      { kind: "identifier", accept: { username: ANA.username } },
      { kind: "password", accept: { password: PASS } },
    ]);
    const a = await t.ask(HOST);
    const second = await reply(a.messageId, { username: ANA.username });
    expect(second.step.kind).toBe("password");
    expect(await reply(a.messageId, { password: PASS })).toMatchObject({ status: "signed_in" });
    expect(await profilesOf(origin)).toHaveLength(1);

    // Another bot of Sam's never signed in there: it asks once, with the saved one a tap away.
    const once = await t.ask(HOST, ops);
    expect(once.answer).toEqual({ posted: true, status: "posted", host: HOST });
    expect(t.fake(once.contextId)?.fills ?? 0).toBe(0);
    const offered = await card(once.messageId);
    expect(offered.saved).toHaveLength(1);
    const pick = async (messageId: string, save: boolean) => {
      const { stepNo, saved } = await card(messageId);
      return t.answered(messageId, { action: "saved", stepNo, profileId: saved[0].id, save }, undefined, ops);
    };
    // The box off: it goes in this once, and the bot asks again next time.
    expect(await pick(once.messageId, false)).toMatchObject({
      status: "signed_in",
    });
    expect((await profilesOf(origin))[0]?.auto_agent_ids).toEqual([l.s.scoutId]);
    await t.control("/browser/expire");
    const again = await t.ask(HOST, ops);
    expect(again.answer).toMatchObject({ status: "posted" });
    expect(await pick(again.messageId, true)).toMatchObject({
      status: "signed_in",
    });
    expect((await profilesOf(origin))[0]?.auto_agent_ids.sort()).toEqual([l.s.scoutId, ops.id].sort());

    // From then on that bot does not need to ask Sam anything either.
    await t.control("/browser/expire");
    const b = await t.ask(HOST, ops);
    expect(b.answer).toEqual({ posted: false, status: "signed_in", host: HOST });
    expect(b.messageId).toBeNull();
    expect((await t.requestOf(b.contextId)).status).toBe("signed_in");
    const [turn] = await t.rows("select member_data from app.agent_turns where event_id = $1", [
      b.ev.eventId,
    ]);
    expect(turn).toEqual({ member_data: true });
    const [decided] = await t.rows(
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
    const c = await t.ask(HOST, { id: ops.id, dm: dm.id as string }, l.s.alex);
    expect(c.opened).toMatchObject({ signedIn: false });
    expect(c.answer).toMatchObject({ status: "posted" });
    expect(await card(c.messageId, l.s.alex)).toMatchObject({ step: { kind: "identifier" }, saved: [] });
    expect((await t.view(c.messageId, l.s.sam)).status).toBe(404);
    // Nor can Alex name Sam's: it does not exist for them.
    const [sams] = await profilesOf(origin);
    const stolen = await t.answer(
      c.messageId,
      {
        action: "saved",
        stepNo: (await card(c.messageId, l.s.alex)).stepNo,
        profileId: sams?.id,
        save: true,
      },
      l.s.alex,
    );
    expect(stolen.status).toBe(404);
    expect(t.fake(c.contextId)?.fills ?? 0).toBe(0);
  });

  it("goes by itself only where it can be nothing but a sign-in: a password asked alone, or another button, is the person's", async () => {
    const only = async (steps: Json[]) => {
      await t.control("/browser/expire");
      await t.flow(HOST, steps);
      const a = await t.ask(HOST);
      expect(a.answer).toEqual({ posted: true, status: "posted", host: HOST });
      expect(t.fake(a.contextId)?.fills ?? 0).toBe(0);
      // One tap away, and theirs.
      expect((await card(a.messageId)).saved).toHaveLength(1);
      return a;
    };
    await only([{ kind: "password", accept: { password: PASS } }]);
    await only([{ kind: "credentials", accept: ANA, loose: true }]);
  });

  it("is never tried twice once the site refused it: the card says so, and the new password replaces it", async () => {
    await t.control("/browser/expire");
    await t.flow(HOST, [
      { kind: "credentials", accept: { password: "New-Password-9" }, error: "The password is incorrect." },
    ]);
    const a = await t.ask(HOST);
    expect(a.answer).toMatchObject({ status: "posted" });
    const v = await card(a.messageId);
    expect(v.step).toMatchObject({ kind: "credentials", refused: true });
    expect(t.fake(a.contextId)?.fills).toBe(1);
    expect((await profilesOf(origin))[0]).toMatchObject({ auto_agent_ids: [] });
    // Still offered by name: the person may choose it.
    expect(v.saved).toHaveLength(1);
    expect(
      await t.submit(a.messageId, v.stepNo, { username: ANA.username, password: "New-Password-9" }),
    ).toMatchObject({ status: "signed_in" });
    const after = await profilesOf(origin);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ auto_agent_ids: [l.s.scoutId] });

    await t.control("/browser/expire");
    expect((await t.ask(HOST)).answer).toMatchObject({ posted: false, status: "signed_in" });
  });

  it("a saved one that did not end in a proved sign-in is not used by itself again, whatever the site said", async () => {
    const auto = async () => (await profilesOf(origin))[0]?.auto_agent_ids;
    await l.s.su.query("update app.signin_profiles set auto_agent_ids = $2 where origin = $1", [
      origin,
      [ops.id, l.s.scoutId],
    ]);
    // The site takes it to a page that asks nothing and does not say that it refused it.
    await t.control("/browser/expire");
    await t.flow(HOST, [{ kind: "credentials" }, { kind: "none", says: "Something went wrong" }]);
    const a = await t.ask(HOST);
    expect(t.fake(a.contextId)?.fills).toBe(1);
    expect(a.answer).not.toMatchObject({ status: "signed_in" });
    expect(await auto()).toEqual([]);
    // Nor in the next conversation: they are asked, with the saved one a tap away.
    await t.control("/browser/expire");
    const b = await t.ask(HOST);
    expect(b.answer).toMatchObject({ status: "posted" });
    expect(t.fake(b.contextId)?.fills ?? 0).toBe(0);
    expect((await card(b.messageId)).saved).toHaveLength(1);

    // It works: the bot that used it has it again, and so has the other one, whose use this try had stopped too.
    await t.flow(HOST, [{ kind: "credentials", accept: { password: "New-Password-9" } }]);
    await l.s.su.query("update app.signin_profiles set auto_agent_ids = $2 where origin = $1", [
      origin,
      [ops.id, l.s.scoutId],
    ]);
    await t.control("/browser/expire");
    expect((await t.ask(HOST)).answer).toMatchObject({ posted: false, status: "signed_in" });
    expect([...((await auto()) as string[])].sort()).toEqual([ops.id, l.s.scoutId].sort());
  });

  it("one that never reached the page is used by itself as before", async () => {
    await t.control("/browser/expire");
    await t.flow(HOST, [{ kind: "credentials", insecure: true }]);
    const a = await t.ask(HOST);
    expect(t.fake(a.contextId)?.fills ?? 0).toBe(0);
    const [profile] = await profilesOf(origin);
    expect(profile?.auto_agent_ids.sort()).toEqual([ops.id, l.s.scoutId].sort());
  });

  it("goes in by itself, but a robot check there leaves the sending to the person", async () => {
    await t.control("/browser/expire");
    await t.flow(HOST, [{ kind: "credentials", accept: { password: "New-Password-9" }, robot: true }]);
    const a = await t.ask(HOST);
    expect(a.answer).toMatchObject({ status: "posted" });
    expect(await card(a.messageId)).toMatchObject({ note: "not_sent", step: { kind: "unknown" } });
    await l.s.su.query("update app.signin_profiles set auto_agent_ids = $2 where origin = $1", [
      origin,
      [l.s.scoutId],
    ]);
  });

  it("is only used at the exact address it was typed at", async () => {
    const other = "login.steps-two.test";
    await t.flow(other, [{ kind: "credentials", accept: ANA }]);
    await t.control("/browser/expire");
    const a = await t.ask(other);
    expect(a.answer).toMatchObject({ status: "posted" });
    expect(t.fake(a.contextId)?.fills ?? 0).toBe(0);
    expect((await card(a.messageId)).saved).toEqual([]);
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
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }]);
    await t.control("/browser/expire");
    const a = await t.ask(HOST);
    expect(await reply(a.messageId, ANA, false)).toMatchObject({ status: "signed_in" });
    expect(await profilesOf(origin)).toEqual([]);
    expect(
      await t.rows("select id from app.secrets where name like 'signin-draft:%' and organization_id = $1", [
        l.s.orgA,
      ]),
    ).toEqual([]);
  });
});

describe("what the person writes in the chat (ADR-0150)", () => {
  const HOST = "app.steps-words.test";
  const TOLD = "OCW-SENTINEL-CHAT-5519";

  it("a yes never opens a saved sign-in they did not give this agent, and a password told there is typed nowhere", async () => {
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const first = await t.ask(HOST);
    expect(await reply(first.messageId, ANA)).toMatchObject({ status: "signed_in" });
    await t.control("/browser/expire");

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
    const looked = {
      reason: "Read the invoices",
      next: "ask",
      fields: [
        { ref: "f-username", kind: "username", label: "Tu correo" },
        { ref: "f-password", kind: "password", label: "Tu contraseña" },
      ],
      submit: "go",
    };
    expect(await ok(claims("/browser/signin", ev, looked, "ongoing"))).toEqual({
      posted: true,
      status: "posted",
      host: HOST,
    });
    const yes = await says("sí, adelante, usa la guardada");
    const answered = await ok(claims("/approvals/answer", yes, { outcome: "approved" }));
    expect(answered).toMatchObject({ ok: false, code: "none_waiting" });
    const request = await t.requestOf(contextId);
    expect(request.status).toBe("waiting");
    expect(t.fake(contextId)?.fills ?? 0).toBe(0);
    expect((await profilesOf(`https://${HOST}`))[0]?.auto_agent_ids).toEqual([l.s.scoutId]);

    // Told in the chat anyway: the agent can't write it, and what it tried is kept nowhere.
    const told = await says(`Mi contraseña es ${TOLD}, escríbela tú en https://${HOST}`);
    for (const act of [
      { action: "type", ref: "f-password", text: TOLD },
      { action: "press", ref: "f-password", key: "O" },
    ])
      expect(codeOf(await claims("/browser/act", told, act))).toBe("secret_field");
    // Nor by a chord that leaves the field, nor on something that takes no text, nor where the focus already is.
    for (const act of [
      { action: "press", ref: "f-username", key: "Tab+O+j+o" },
      { action: "type", ref: "go", text: TOLD },
    ])
      expect(codeOf(await claims("/browser/act", told, act))).toBe("validation_error");
    // Nor along with a click.
    await ok(claims("/browser/act", told, { action: "click", ref: "f-password", text: TOLD }));
    expect(codeOf(await claims("/browser/act", told, { action: "press", key: "O" }))).toBe("secret_field");
    await ok(claims("/browser/act", told, { action: "press", key: "Tab" }));
    const [kept] = await t.rows(
      `select (select count(*)::int from app.approval_requests where requested_by_agent_id = $1) as requests,
              (select count(*)::int from app.tool_call_approvals t where t::text like $2) as calls,
              (select count(*)::int from app.audit_events a where a::text like $2) as audits,
              (select count(*)::int from app.agent_turns a where a::text like $2) as turns`,
      [nova.id, `%${TOLD}%`],
    );
    expect(kept).toEqual({ requests: 0, calls: 0, audits: 0, turns: 0 });
    // The card is still the way in, with the saved one a tap away.
    const shown = await card(request.card_message_id as string);
    expect(shown.saved).toHaveLength(1);
    const saved = { action: "saved", stepNo: shown.stepNo, profileId: shown.saved[0].id, save: true };
    expect(await t.answered(request.card_message_id as string, saved, undefined, nova)).toMatchObject({
      status: "signed_in",
    });
  });
});

describe("asked again while a card still waits (ADR-0172)", () => {
  const cardOf = async (messageId: string) =>
    (await ok(l.s.sam.request("GET", `/api/v1/cards/${messageId}`))) as Json;

  it("the page went on to another site: that site's card is posted, and the old one says so", async () => {
    const [FIRST, SECOND] = ["www.steps-again-one.test", "www.steps-other-one.test"];
    await t.flow(FIRST, [{ kind: "credentials", accept: ANA }]);
    await t.flow(SECOND, [{ kind: "credentials", accept: ANA }]);
    const a = await t.ask(FIRST);
    const next = await l.s.turnOf(l.s.sam, l.s.samDm, l.s.scoutId);
    await ok(t.bot("open", next, l.s.scoutId, { url: `https://${SECOND}/login` }));
    expect(await t.say(next)).toEqual({
      posted: true,
      status: "posted",
      host: SECOND,
    });
    const r = await t.requestOf(a.contextId);
    expect(r).toMatchObject({ host: SECOND, status: "waiting", event_id: next.eventId });
    expect(r.card_message_id).not.toBe(a.messageId);
    expect((await cardOf(a.messageId)).browserSignIn).toMatchObject({ status: "stopped", stopReason: null });
    expect(
      (await t.answer(a.messageId, { action: "submit", stepNo: 1, values: ANA, save: false })).status,
    ).toBe(409);
    expect(await card(r.card_message_id)).toMatchObject({ step: { origin: `https://${SECOND}` } });
    expect(await reply(r.card_message_id, ANA, false)).toMatchObject({ status: "signed_in" });
  });

  it("the same page in a later turn: the card comes again at the end of the chat", async () => {
    const FIRST = "www.steps-again-two.test";
    await t.flow(FIRST, [{ kind: "credentials", accept: ANA }]);
    const a = await t.ask(FIRST);
    const next = await l.s.turnOf(l.s.sam, l.s.samDm, l.s.scoutId);
    expect(await t.say(next)).toMatchObject({ posted: true });
    const r = await t.requestOf(a.contextId);
    expect(r.card_message_id).not.toBe(a.messageId);
    expect(await reply(r.card_message_id, ANA, false)).toMatchObject({ status: "signed_in" });
  });

  it("half way, what was typed is kept: the new card goes on from the code", async () => {
    const FIRST = "www.steps-again-three.test";
    await t.flow(FIRST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await t.ask(FIRST);
    const second = await reply(a.messageId, ANA);
    expect(second.step.kind).toBe("code");
    const next = await l.s.turnOf(l.s.sam, l.s.samDm, l.s.scoutId);
    expect(await t.say(next)).toMatchObject({ posted: true });
    expect(await t.rows("select closed_at from app.browser_contexts where id = $1", [a.contextId])).toEqual([
      { closed_at: null },
    ]);
    const [r] = (await t.rows(
      "select * from app.browser_signin_requests where context_id = $1 and event_id = $2",
      [a.contextId, next.eventId],
    )) as Json[];
    if (!r) throw new Error("no new request");
    expect(r.card_message_id).not.toBe(a.messageId);
    const shown = await card(r.card_message_id);
    expect(shown).toMatchObject({ status: "waiting", step: { kind: "code", refused: false } });
    expect(await t.submit(r.card_message_id, shown.stepNo, { code: CODE })).toMatchObject({
      status: "signed_in",
    });
    // The password typed on the first card was kept with the sign-in.
    expect(await profilesOf(`https://${FIRST}`)).toHaveLength(1);
  });

  it("in the same turn the card follows the page", async () => {
    const [FIRST, SECOND] = ["www.steps-again-four.test", "www.steps-other-four.test"];
    await t.flow(FIRST, [{ kind: "credentials" }]);
    await t.flow(SECOND, [{ kind: "identifier" }]);
    const a = await t.ask(FIRST);
    await ok(t.bot("open", a.ev, l.s.scoutId, { url: `https://${SECOND}/login` }));
    expect(await t.say(a.ev)).toMatchObject({
      posted: true,
      host: SECOND,
    });
    const r = await t.requestOf(a.contextId);
    expect(await card(r.card_message_id)).toMatchObject({
      step: { kind: "identifier", origin: `https://${SECOND}` },
    });
  });
});

describe("the other questions a sign-in asks", () => {
  it("a choice of ways, then the phone, which the card notices by itself, then “stay signed in?”, asked like the rest", async () => {
    const HOST = "app.steps-three.test";
    await t.flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "choice", options: ["Text message to ••• 42", "Use the Acme app"], hint: "Choose how" },
      { kind: "approval", number: "42", hint: "Open the Acme app" },
      { kind: "choice", options: ["No", "Yes"], hint: "Stay signed in?" },
    ]);
    const a = await t.ask(HOST);
    const choice = await reply(a.messageId, ANA);
    expect(choice.step).toMatchObject({
      kind: "choice",
      options: [
        { id: "o1", page: "Text message to ••• 42" },
        { id: "o2", page: "Use the Acme app" },
      ],
    });
    const phone = await t.answered(
      a.messageId,
      { action: "choose", stepNo: choice.stepNo, optionId: "o2" },
      { next: "approve", number: "42" },
    );
    expect(phone.step).toMatchObject({ kind: "approval", number: "42", refused: false });
    const before = (await t.wakes(a.messageId)).length;
    await t.control("/browser/approve");
    // Nobody touches the card again.
    const until = Date.now() + 9_000;
    while ((await t.wakes(a.messageId)).length === before && Date.now() < until) await sleep(200);
    expect((await t.wakes(a.messageId)).at(-1)?.cardAction.signIn.status).toBe("look");
    const stay = (await t.follow(a.messageId)).view;
    expect(stay.step).toMatchObject({ kind: "choice", refused: false });
    expect(
      await t.answered(a.messageId, { action: "choose", stepNo: stay.stepNo, optionId: "o2" }),
    ).toMatchObject({ status: "signed_in", step: null });
  }, 25_000);

  it("a sign-in may end where the bot was sent, even when it began at a provider, and nowhere nobody asked for", async () => {
    const [app, idp] = ["app.steps-sso.test", "login.steps-idp.test"];
    await t.flow(app, [{ kind: "identifier" }, { kind: "password", host: idp }], { landing: app });
    const a = await t.ask(app);
    const second = await reply(a.messageId, {
      username: ANA.username,
    });
    expect(second.step).toMatchObject({ kind: "password", origin: `https://${idp}` });
    expect(await t.submit(a.messageId, second.stepNo, { password: PASS })).toMatchObject({
      status: "signed_in",
    });
    expect(
      await t.rows("select site_key, linked_hosts from app.browser_sessions where site_key = $1", [
        "steps-sso.test",
      ]),
    ).toEqual([{ site_key: "steps-sso.test", linked_hosts: [idp] }]);

    const HOST = "app.steps-away.test";
    await t.flow(HOST, [{ kind: "credentials" }], { landing: "www.nobody-asked.test" });
    const b = await t.ask(HOST);
    expect(await reply(b.messageId, ANA)).toMatchObject({
      status: "waiting",
      step: { kind: "unknown", origin: "https://www.nobody-asked.test" },
      note: "elsewhere",
    });
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);
    expect(
      await t.rows(
        "select id from app.browser_sessions where site_key = 'nobody-asked.test' and not pending",
      ),
    ).toEqual([]);
  });

  it("the same question again is an answer not taken, whatever the bot says; another way is there while the phone waits", async () => {
    const HOST = "app.steps-other.test";
    await t.flow(HOST, [
      { kind: "credentials", accept: ANA, silent: true },
      { kind: "approval", options: ["Try another way"] },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await t.ask(HOST);
    const wrong = await reply(a.messageId, { ...ANA, password: "nope-nope" });
    expect(wrong.step).toMatchObject({ kind: "credentials", refused: false });
    expect(await t.requestOf(a.contextId)).toMatchObject({ attempts: 1 });
    const phone = await t.submit(a.messageId, wrong.stepNo, ANA, true, { next: "approve" });
    expect(phone.step).toMatchObject({ kind: "approval", options: [{ id: "o1", page: "Try another way" }] });
    const code = await t.answered(a.messageId, { action: "choose", stepNo: phone.stepNo, optionId: "o1" });
    expect(code.step.kind).toBe("code");
    expect(await t.submit(a.messageId, code.stepNo, { code: CODE })).toMatchObject({ status: "signed_in" });
    expect(await profilesOf(`https://${HOST}`)).toHaveLength(1);
  });

  it("the person does a step on the page: the bot goes on from there, and only a proof signs them in", async () => {
    const HOST = "app.steps-hand.test";
    await t.flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const onThePage = async (contextId: string, does: () => Promise<void>) => {
      const socket = await liveSocket(l.s.stack.baseUrl, await l.s.sam.token(), contextId);
      try {
        socket.send({ type: "take" });
        await waitFor(() => t.fake(contextId)?.takeover === true);
        await does();
        socket.send({ type: "release" });
        await waitFor(() => t.fake(contextId)?.takeover === false);
        await sleep(300);
      } finally {
        socket.close();
      }
    };
    const signIn = (contextId: string) => () =>
      t.control("/browser/signed-in", { contextId, cookieValue: `by-hand-${randomUUID()}` });
    const a = await t.ask(HOST);
    const wrong = await reply(a.messageId, { ...ANA, password: "refused-by-the-site" });
    // They only looked: nothing happened, and the bot is not disturbed.
    const turns = (await t.wakes(a.messageId)).length;
    await onThePage(a.contextId, async () => {});
    expect(await t.wakes(a.messageId)).toHaveLength(turns);
    expect(await card(a.messageId)).toMatchObject({ status: "waiting", stepNo: wrong.stepNo });
    await onThePage(a.contextId, signIn(a.contextId));
    expect((await t.wakes(a.messageId)).at(-1)?.cardAction.signIn.status).toBe("handed_back");
    expect((await t.follow(a.messageId)).said).toMatchObject({ status: "signed_in" });
    // The password the site refused is not saved because of what they did by hand.
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);

    // A page without encryption gets nothing from the card; what they do there themselves still counts.
    const CLEAR = "app.steps-in-clear.test";
    await t.flow(CLEAR, [{ kind: "captcha" }], { clear: true });
    const c = await t.ask(CLEAR, undefined, undefined, { next: "page" });
    await onThePage(c.contextId, signIn(c.contextId));
    expect((await t.follow(c.messageId)).said).toMatchObject({ status: "signed_in" });
  });

  it("the site took the password before it asked for the code: a wrong code spares it", async () => {
    const HOST = "app.steps-taken.test";
    await t.flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await t.ask(HOST);
    const code = await reply(a.messageId, ANA);
    const wrong = await t.submit(a.messageId, code.stepNo, { code: "000000" });
    await t.submit(a.messageId, wrong.stepNo, { code: CODE });
    expect((await profilesOf(`https://${HOST}`))[0]).toMatchObject({ auto_agent_ids: [l.s.scoutId] });
    await t.control("/browser/expire");
    const b = await t.ask(HOST);
    const v = await card(b.messageId);
    expect(v.step.kind).toBe("code");
    const again = await t.submit(b.messageId, v.stepNo, { code: "000000" });
    // Half way it is used by itself nowhere; once they are in, it is as before.
    expect((await profilesOf(`https://${HOST}`))[0]).toMatchObject({ auto_agent_ids: [] });
    expect(await t.submit(b.messageId, again.stepNo, { code: CODE })).toMatchObject({ status: "signed_in" });
    expect((await profilesOf(`https://${HOST}`))[0]).toMatchObject({ auto_agent_ids: [l.s.scoutId] });
  });

  it("signing in again ends the pages that still hold what the site gave before", async () => {
    const HOST = "app.steps-stale.test";
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const a = await t.ask(HOST);
    await reply(a.messageId, ANA);
    const [old] = await t.rows(
      `insert into app.browser_contexts (id, organization_id, agent_id, conversation_id, requested_for_user_id, event_id, host, secure, state, session_id)
       select gen_random_uuid(), organization_id, agent_id, $2, requested_for_user_id, event_id, host, secure, 'live', session_id
         from app.browser_contexts where id = $1 returning id`,
      [a.contextId, l.ops],
    );
    await t.control("/browser/expire");
    expect((await t.ask(HOST)).answer).toMatchObject({ status: "signed_in" });
    const [row] = await t.rows("select end_reason, closed_at from app.browser_contexts where id = $1", [
      old?.id,
    ]);
    expect(row).toMatchObject({ end_reason: "access_lost", closed_at: expect.anything() });
  });

  it("what the card cannot do goes to the page, with why, and no answer is taken for it", async () => {
    const HOST = "app.steps-five.test";
    await t.flow(HOST, [{ kind: "captcha", title: "Drag the piece" }]);
    const a = await t.ask(HOST, undefined, undefined, {
      next: "page",
      message: "The page shows a puzzle that only you can solve.",
    });
    expect(a.answer).toMatchObject({ status: "posted" });
    const v = await card(a.messageId);
    expect(v).toMatchObject({
      status: "waiting",
      step: { kind: "unknown", message: "The page shows a puzzle that only you can solve.", fields: [] },
    });
    const typed = await t.answer(a.messageId, {
      action: "submit",
      stepNo: v.stepNo,
      values: ANA,
      save: true,
    });
    expect(codeOf(typed)).toBe("signin_step_changed");
    // “I did it”: the bot looks again.
    expect(
      await t.answered(a.messageId, { action: "check", stepNo: v.stepNo }, { next: "page" }),
    ).toMatchObject({ step: { kind: "unknown" } });
  });

  it("stops asking after five refusals", async () => {
    const HOST = "app.steps-six.test";
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const a = await t.ask(HOST);
    let v = await card(a.messageId);
    for (let i = 0; i < 5; i += 1) {
      expect(v.step.kind).toBe("credentials");
      v = await t.submit(a.messageId, v.stepNo, { username: ANA.username, password: `wrong-${i}` });
    }
    expect(v).toMatchObject({ status: "waiting", step: { kind: "unknown", fields: [], refused: true } });
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);
  });

  it("two answers at once: one is written", async () => {
    const HOST = "app.steps-seven.test";
    await t.flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await t.ask(HOST);
    const { stepNo } = await card(a.messageId);
    const both = await Promise.all(
      [1, 2].map(() => t.answer(a.messageId, { action: "submit", stepNo, values: ANA, save: true })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(t.fake(a.contextId)?.fills).toBe(1);
  });
});

describe("a sign-in that does not finish leaves nothing", () => {
  const HOST = "app.steps-eight.test";
  const half = async () => {
    await t.flow(HOST, [
      { kind: "credentials", accept: ANA },
      { kind: "code", accept: { code: CODE } },
    ]);
    const a = await t.ask(HOST);
    await reply(a.messageId, ANA);
    const r = await t.requestOf(a.contextId);
    expect(r.draft_secret_id).toBeTruthy();
    return { ...a, r };
  };
  const nothingLeft = async (a: Awaited<ReturnType<typeof half>>) => {
    expect(await t.rows("select id from app.browser_sessions where id = $1", [a.r.session_id])).toEqual([]);
    expect(await t.rows("select id from app.secrets where id = $1", [a.r.draft_secret_id])).toEqual([]);
    expect(await profilesOf(`https://${HOST}`)).toEqual([]);
    expect((await t.requestOf(a.contextId)).step).toBeNull();
    const [page] = await t.rows("select closed_at from app.browser_contexts where id = $1", [a.contextId]);
    expect(page?.closed_at).toBeTruthy();
    const end = Date.now() + 4000;
    while (t.fake(a.contextId) && Date.now() < end) await sleep(50);
    expect(t.fake(a.contextId)).toBeUndefined();
  };

  it("“Not now” after the password closes the half signed-in page", async () => {
    const a = await half();
    const shown = await ok(
      l.s.sam.request("POST", `/api/v1/cards/${a.messageId}/decision`, { outcome: "denied" }) as Promise<Res>,
    );
    expect(shown.browserSignIn.status).toBe("skipped");
    await nothingLeft(a);
    expect(
      codeOf(
        await t.answer(a.messageId, { action: "submit", stepNo: 2, values: { code: CODE }, save: true }),
      ),
    ).toBe("card_already_decided");
  });

  it("15 quiet minutes do the same", async () => {
    const a = await half();
    await l.s.stack.built.browser.sweeper.runOnce(Date.now() + 16 * 60_000);
    expect((await t.requestOf(a.contextId)).status).toBe("expired");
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
    await t.flow(HOST, [{ kind: "credentials", accept: ANA }]);
    const a = await t.ask(HOST);
    await reply(a.messageId, ANA);
    const secret = async () => {
      const [s] = await t.rows(
        "select s.id, s.secret_id, x.ciphertext from app.browser_sessions s join app.secrets x on x.id = s.secret_id where s.site_key = $1",
        ["steps-nine.test"],
      );
      return s as Json;
    };
    const before = await secret();
    const keepAlive = l.s.stack.built.browser.keepAlive;
    await keepAlive.runOnce();
    await t.control("/browser/signed-in", {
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
    await t.control("/browser/event", {
      target: { orgId: l.s.orgA, agentId: l.s.scoutId },
      contextId: a.contextId,
      event: "crashed",
    });
    const next = await l.s.turnOf(l.s.sam, l.s.samDm);
    await t.bot("close", next, l.s.scoutId);
    const opened = await ok(t.bot("open", next, l.s.scoutId, { url: `https://${HOST}/home` }));
    expect(opened).toMatchObject({ signedIn: true });
    expect(t.fake(opened.contextId as string)).toMatchObject({
      loadedState: true,
      siteLock: "steps-nine.test",
    });
  });
});
