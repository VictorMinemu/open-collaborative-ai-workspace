// ADR-0152, ADR-0188: what the sign-in card does on a page, against local sites in a real Chromium (`node --test`). The
// bot's part (which element is which) is played by `card()` from the snapshot alone, as the model gets it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { carriers, knownFrom, scrubTyped, takesAway } from "../browser/signin-form.mjs";
import { SHAPES, SHAPES_CODE, SHAPES_PASSWORD } from "./login-shapes.mjs";
import { APP, CODE, EVIL, ID, PASSWORD, PROVIDER, PROVIDER_MAIL, startLoginSite } from "./login-site.mjs";
import { NativeAgent } from "./native-agent.mjs";

let site;
let agent;
before(async () => {
  site = await startLoginSite();
  agent = new NativeAgent({ sitePort: site.port });
  await agent.ready;
});
after(async () => {
  await agent?.close();
  await site?.close();
});

const SITE = { siteLock: "acme-login.test", siteLockSubdomains: true, linkedHosts: [] };
async function open(url, extra = {}, on = agent) {
  const contextId = randomUUID();
  await on.ok("contextOpen", { contextId, viewport: { width: 1280, height: 800 }, ...extra });
  await on.ok("contextNavigate", { contextId, url });
  return contextId;
}
/** The page as the bot sees it during a sign-in. */
const look = (contextId, on = agent) => on.ok("contextSnapshot", { contextId, signIn: true });
const textboxes = (snap) => snap.nodes.filter((n) => n.role === "textbox");
/** `name`, or `role::name` where a component gives its own name to what is in it. */
const byName = (snap, said) => {
  const [name, role] = said.split("::").reverse();
  const named = snap.nodes.filter(
    (n) => n.name === name && n.role !== "RootWebArea" && n.role !== "heading" && (!role || n.role === role),
  );
  const found = named.find((n) => n.role !== "StaticText") ?? named[0];
  assert.ok(found, `${said} in\n${snap.text}`);
  return found.ref;
};
const describeOn = (contextId, input, on = agent) =>
  on.call("contextSignIn", { contextId, action: "describe", plan: randomUUID(), ...input });
/** Describes a card and remembers its plan. `fields`: id/kind -> name in the snapshot, or a ref. */
async function card(contextId, { fields = {}, options = [], submit, remember }, on = agent) {
  const snap = await look(contextId, on);
  const refOf = (x) => (/^e\d+$/.test(x) ? x : byName(snap, x));
  const plan = randomUUID();
  const out = await on.ok("contextSignIn", {
    contextId,
    action: "describe",
    plan,
    fields: Object.entries(fields).map(([kind, x]) => ({ id: kind, kind, ref: refOf(x) })),
    options: options.map((x, i) => ({ id: `o${i + 1}`, ref: refOf(x) })),
    ...(submit ? { submit: refOf(submit) } : {}),
    ...(remember ? { remember: refOf(remember) } : {}),
  });
  return { ...out, plan };
}
/** As the API sends it: the registrable domain of the page (every name here has two labels of its own). */
const siteOf = (origin) => new URL(origin).hostname.split(".").slice(-2).join(".");
const answer = (contextId, plan, values, origin, on = agent) =>
  on.ok("contextSignIn", {
    contextId,
    action: "fill",
    plan,
    origin,
    site: siteOf(origin),
    values,
    remember: true,
    open: ["username"],
    once: ["code"],
  });
/** The card of an ordinary form for `values`, and the answer to it. */
async function fill(contextId, values, origin = `https://${ID}`, on = agent) {
  const snap = await look(contextId, on);
  const boxes = textboxes(snap);
  const fields = {};
  if (values.username) fields.username = boxes.find((n) => !n.secret).ref;
  if (values.password) fields.password = boxes.find((n) => n.secret).ref;
  if (values.code) fields.code = boxes.find((n) => n.secret).ref;
  const press = snap.nodes.find(
    (n) => n.role === "button" && /^(sign in|log in|next|verify|continue)$/i.test(n.name),
  );
  const box = snap.nodes.find((n) => n.role === "checkbox");
  const made = await card(contextId, { fields, submit: press?.ref, remember: box?.ref }, on);
  return made.ok ? answer(contextId, made.plan, values, origin, on) : made;
}
const choose = (contextId, plan, optionId, origin) =>
  agent.ok("contextSignIn", { contextId, action: "choose", plan, origin, site: siteOf(origin), optionId });
const prove = (contextId, extra = {}, on = agent) =>
  on.ok("contextSignIn", { contextId, action: "prove", ...extra });
/** On a busy machine the site is still taking them on, and there is nothing to read yet. */
async function proven(contextId) {
  let { state } = await prove(contextId);
  for (let i = 0; i < 10 && state === "unreadable"; i += 1) {
    await new Promise((r) => setTimeout(r, 300));
    ({ state } = await prove(contextId));
  }
  return state;
}
const shows = async (contextId, text) => {
  for (let i = 0; i < 25; i += 1) {
    const snap = await look(contextId);
    if (snap.text.includes(text)) return snap;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail(`never showed ${text}: ${(await look(contextId)).text}`);
};
/** Opens `first`, which a stranger may be sent on from by the page itself, and then the page to sign in on. */
async function openBefore(first, url) {
  const contextId = await open(first);
  for (let i = 0, last = null; i < 20; i += 1) {
    // No answer while the page moves on.
    const { ok, result } = await agent.call("contextSnapshot", { contextId });
    const now = ok ? `${result.host} ${result.title}` : null;
    if (ok && now === last) break;
    last = now;
    await new Promise((r) => setTimeout(r, 400));
  }
  await agent.ok("contextNavigate", { contextId, url });
  return contextId;
}
const SHAPE = `https://${SHAPES}`;
/** From the site's ways in, which are what it shows a stranger, to the end of its password form. */
async function enterAs(contextId, username) {
  const ways = await card(contextId, { options: ["Use phone / email / username"] });
  await choose(contextId, ways.plan, "o1", SHAPE);
  await fill(contextId, { username, password: SHAPES_PASSWORD }, SHAPE);
}
const close = (contextId) => agent.ok("contextClose", { contextId });
const signedIn = async (contextId, user, on = agent, signIn = false) => {
  for (let i = 0; i < 20; i += 1) {
    const snap = await on.ok("contextSnapshot", { contextId, signIn });
    if (snap.text.includes(`Welcome ${user}`)) return snap;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail(`never signed in as ${user}`);
};
/** What became of the file a page of the site's ends up sending the browser, through a frame in it. */
async function sentFiles(contextId, path) {
  const heard = agent.events.length;
  await agent.ok("contextNavigate", { contextId, url: `https://${APP}${path}` });
  const files = () =>
    agent.events.slice(heard).filter((e) => e.contextId === contextId && /^download/.test(e.event));
  for (let i = 0; i < 40 && files().length === 0; i += 1) await new Promise((r) => setTimeout(r, 100));
  return files().map((e) => e.event);
}
async function lockAndExport(contextId, lock = SITE, on = agent) {
  await on.ok("contextLock", { contextId, memberId: randomUUID(), ...lock });
  return (await on.ok("contextExportState", { contextId })).storageState;
}

// Pages of one browser are independent: the cases run side by side.
describe("sign-in forms", { concurrency: 6 }, () => {
  test("a wrong password is there for the bot to read, never the password; the right one is proved", async () => {
    const c = await open(`https://${ID}/login`);
    const made = await card(c, {
      fields: { username: "Email or username", password: "Password" },
      submit: "Sign in",
      remember: "Remember me",
    });
    assert.deepEqual(
      [made.origin, made.secure, made.submit, made.remember],
      [`https://${ID}`, true, "Sign in", "Remember me"],
    );
    assert.deepEqual(made.fields, [
      { id: "username", kind: "username", secret: false, label: "Email or username" },
      { id: "password", kind: "password", secret: true, label: "Password" },
    ]);
    assert.deepEqual(await answer(c, made.plan, { username: "ana", password: "nope-nope" }, made.origin), {
      ok: true,
    });
    // Not without the platform's word, and never to touch it.
    for (const [op, extra] of [
      ["contextSnapshot", {}],
      ["contextScreenshot", { signIn: true }],
      ["contextNavigate", { url: `https://${ID}/login`, signIn: true }],
      ["contextAct", { action: "press", key: "Tab", signIn: true }],
    ])
      assert.equal((await agent.call(op, { contextId: c, ...extra })).error.code, "paused", op);
    const said = await look(c);
    assert.match(said.text, /The password is incorrect/);
    assert.ok(!JSON.stringify(said).includes("nope-nope"));
    assert.equal((await prove(c)).state, "asks", "the bot's word is not enough");
    // The old card is of another page now.
    const stale = await answer(c, made.plan, { username: "ana", password: PASSWORD }, made.origin);
    assert.deepEqual(stale, { ok: false, code: "changed" });
    await fill(c, { username: "ana", password: PASSWORD });
    const proof = await prove(c);
    assert.deepEqual([proof.state, proof.origin, proof.byHand], ["proved", `https://${APP}`, false]);
    await lockAndExport(c);
    await signedIn(c, "ana");
    await close(c);
  });

  test("identifier first, then the password on the same page", async () => {
    const c = await open(`https://${ID}/first`);
    await fill(c, { username: "ana" });
    assert.equal(textboxes(await shows(c, "Password")).length, 1);
    await fill(c, { password: "nope-nope" });
    await shows(c, "That password is wrong");
    await fill(c, { password: PASSWORD });
    assert.equal((await prove(c)).state, "proved");
    await close(c);
  });

  test("a second factor, a rejected code, and six separate boxes", async () => {
    const c = await open(`https://${ID}/login`);
    await fill(c, { username: "code", password: PASSWORD });
    assert.match((await look(c)).text, /ending in 42/);
    assert.equal((await prove(c)).state, "asks");
    await fill(c, { code: "000000" });
    await shows(c, "That code is not valid");
    await fill(c, { code: "481 516" });
    // The sign-in page of this site shows its form to members too: asked like anybody says nothing.
    assert.equal((await prove(c, { site: "acme-login.test" })).state, "proved");
    assert.ok(
      site.state.posts.some((p) => p.trust === "on"),
      "asked to be remembered on this device",
    );
    await close(c);

    const s = await open(`https://${ID}/login`);
    await fill(s, { username: "split", password: PASSWORD });
    // Whichever box the bot pointed at, and whatever it called it.
    const boxes = textboxes(await look(s));
    assert.equal(boxes.length, 6);
    const made = await card(s, { fields: { text: boxes[2].ref } });
    assert.deepEqual(
      made.fields.map((f) => [f.kind, f.secret]),
      [["code", true]],
    );
    await answer(s, made.plan, { text: CODE }, made.origin);
    assert.equal((await prove(s)).state, "proved");
    await close(s);
  });

  test("choosing a way, and approving on the phone: the page's change is seen, its countdown is not one", async () => {
    const c = await open(`https://${ID}/login`);
    await fill(c, { username: "choose", password: PASSWORD });
    const made = await card(c, { options: ["Text message to ••• 42", "Use the Acme app"] });
    assert.deepEqual(
      made.options.map((o) => o.label),
      ["Text message to ••• 42", "Use the Acme app"],
    );
    await choose(c, made.plan, "o2", made.origin);
    assert.match((await look(c)).text, /tap the number/);
    site.state.approved = true;
    await signedIn(c, "choose", agent, true);
    assert.equal((await prove(c)).state, "proved");
    await close(c);

    const a = await open(`${SHAPE}/approve`);
    const watch = async () => (await agent.ok("contextSignIn", { contextId: a, action: "watch" })).shape;
    const first = await watch();
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(await watch(), first);
    site.shapes.state.approved = true;
    await shows(a, "Thank you");
    assert.notEqual(await watch(), first);
    await close(a);
  });

  test("a list of ways in made of plain boxes, then a password field the page calls new", async () => {
    const c = await open(`${SHAPE}/ways`);
    const ways = await card(c, {
      options: ["Use QR code", "Use phone / email / username", "Continue with Other Provider"],
    });
    assert.deepEqual([ways.ok, ways.options.length, ways.fields], [true, 3, []]);
    await choose(c, ways.plan, "o2", SHAPE);
    const form = await card(c, {
      fields: { username: "Email or username", password: "Password" },
      submit: "Log in",
    });
    assert.deepEqual(
      form.fields.map((f) => [f.id, f.kind, f.secret]),
      [
        ["username", "username", false],
        ["password", "password", true],
      ],
    );
    await answer(c, form.plan, { username: "ana", password: "nope-nope" }, SHAPE);
    await shows(c, "Nope, that is not it.");
    assert.equal((await prove(c)).state, "asks");
    // The same page, still the same card: the person may try again at once.
    await answer(c, form.plan, { username: "ana", password: SHAPES_PASSWORD }, SHAPE);
    await shows(c, "Hello ana");
    assert.equal((await prove(c)).state, "proved");
    await close(c);
  });

  test("a phone number, the button that sends the code, then the code; the trap field is never written", async () => {
    const c = await open(`${SHAPE}/ways`);
    // What the site shows a stranger first, on a card of this sign-in: being sent there is being asked.
    await card(c, { options: ["Use phone / email / username"] });
    await agent.ok("contextNavigate", { contextId: c, url: `${SHAPE}/phone` });
    const number = await card(c, { fields: { username: "Phone number" }, submit: "Send code" });
    assert.deepEqual([number.fields.length, number.submit], [1, "Send code"]);
    await answer(c, number.plan, { username: "600111222" }, SHAPE);
    await shows(c, "On its way.");
    const code = await card(c, { fields: { code: "Enter 6-digit code" }, submit: "Log in" });
    assert.deepEqual(
      code.fields.map((f) => [f.kind, f.secret]),
      [["code", true]],
    );
    await answer(c, code.plan, { code: "111 111" }, SHAPE);
    await shows(c, "That code is off.");
    const again = await card(c, { fields: { code: "Enter 6-digit code" }, submit: "Log in" });
    await answer(c, again.plan, { code: SHAPES_CODE }, SHAPE);
    await shows(c, "Hello phone");
    assert.equal((await prove(c)).state, "proved");
    await close(c);
  });

  test("shadow roots, a page without roles, labels or a known language, and one clear field over six boxes", async () => {
    const s = await open(`${SHAPE}/shadow`);
    const inside = await card(s, { fields: { username: "Email", password: "Password" }, submit: "Log In" });
    await answer(s, inside.plan, { username: "sol", password: SHAPES_PASSWORD }, SHAPE);
    await shows(s, "Hello sol");
    await close(s);

    const p = await open(`${SHAPE}/plain`);
    const [user, pass] = textboxes(await look(p));
    const plain = await card(p, { fields: { username: user.ref, password: pass.ref } });
    assert.deepEqual([plain.fields.length, plain.submit, plain.oneForm], [2, null, false]);
    // Nothing on the page says that this box is a button: the person presses it, in the live view.
    const go = { options: [{ id: "o1", ref: byName(await look(p), "Πέρασε") }] };
    assert.deepEqual((await describeOn(p, go)).result, { ok: false, code: "not_field" });
    await close(p);

    const h = await open(`${SHAPE}/password`);
    await fill(h, { username: "half", password: SHAPES_PASSWORD }, SHAPE);
    const box = textboxes(await shows(h, "Enter the code"));
    const code = await card(h, { fields: { code: box[0].ref } });
    await answer(h, code.plan, { code: SHAPES_CODE }, SHAPE);
    await shows(h, "Hello phone");
    await close(h);
  });

  test("a puzzle over the page: the bot sees it, and nobody is in", async () => {
    const c = await open(`${SHAPE}/password`);
    const form = await card(c, {
      fields: { username: "Email or username", password: "Password" },
      submit: "Log in",
    });
    await answer(c, form.plan, { username: "puzzle", password: "whatever-1" }, SHAPE);
    await shows(c, "Drag the piece");
    assert.equal((await prove(c)).state, "asks");
    await close(c);
  });

  test("a sign-in that is only half way is not one, though its door sends the person on", async () => {
    const c = await open(`${SHAPE}/password`);
    const form = await card(c, {
      fields: { username: "Email or username", password: "Password" },
      submit: "Log in",
    });
    await answer(c, form.plan, { username: "room", password: SHAPES_PASSWORD }, SHAPE);
    await shows(c, "One more thing");
    // The platform posts a step of this sign-in for it: the page is part of the way in.
    await agent.ok("contextSignIn", { contextId: c, action: "look", step: true });
    assert.equal((await prove(c)).state, "unconfirmed");
    await close(c);
  });

  test("an address where the person does not stay proves nothing, nor the one the site sends them to", async () => {
    // The bot was told to open that page before, and says afterwards that they are in: everything leads there.
    for (const [first, user, on] of [
      [`${SHAPE}/room`, "room", `${SHAPE}/password`],
      [`${SHAPE}/feed`, "room", `${SHAPE}/password`],
      [`https://${ID}/locked`, "locked", `https://${ID}/login`],
      [`https://${APP}/`, "locked", `https://${ID}/login`],
    ]) {
      const c = await openBefore(first, on);
      await fill(
        c,
        { username: user, password: on.startsWith(SHAPE) ? SHAPES_PASSWORD : PASSWORD },
        new URL(on).origin,
      );
      assert.equal(await proven(c), "unconfirmed", first);
      await close(c);
    }
    // The page the bot wanted before it was asked to sign in is the best proof there is.
    const c = await open(`${SHAPE}/settings`);
    await shows(c, "Use phone");
    const ways = await card(c, { options: ["Use phone / email / username"] });
    await choose(c, ways.plan, "o1", SHAPE);
    await fill(c, { username: "home", password: SHAPES_PASSWORD }, SHAPE);
    await shows(c, "Hello home");
    assert.equal((await prove(c)).state, "proved");
    await close(c);
  });

  test("the proof never opens an address that signs somebody in, or out, in the person's browser for nothing", async () => {
    // The bot had opened a link that signs in whoever opens it, as somebody else. The site forgot that visit since, and
    // the person signs in for real.
    const d = await open(`${SHAPE}/m/7f3a`);
    await shows(d, "Hello mallory");
    site.shapes.expire("mallory");
    await agent.ok("contextNavigate", { contextId: d, url: `${SHAPE}/ways` });
    await enterAs(d, "ana");
    await shows(d, "Hello ana");
    await prove(d);
    await agent.ok("contextLock", {
      contextId: d,
      memberId: randomUUID(),
      siteLock: "shapes-login.test",
      siteLockSubdomains: true,
    });
    await agent.ok("contextNavigate", { contextId: d, url: `${SHAPE}/feed` });
    await shows(d, "Hello ana");
    await close(d);

    // One that ends the session is no proof, whatever it shows afterwards.
    const e = await openBefore(`${SHAPE}/logout`, `${SHAPE}/ways`);
    await enterAs(e, "home");
    await shows(e, "Hello home");
    assert.equal((await prove(e)).state, "unconfirmed");
    await close(e);
  });

  test("a sign-in page that starts over never proves the session it ended", async () => {
    for (let i = 0; i < 3; i += 1) {
      const d = await open(`${SHAPE}/ways`);
      await enterAs(d, "restart");
      await shows(d, "Hello restart");
      assert.equal((await prove(d)).state, "unconfirmed");
      await close(d);
    }
  });

  test("a notice in the place of every page, or behind the # of an address, is no way in", async () => {
    for (const [user, first] of [
      ["frozen", "/settings"],
      ["frozen", "/ways"],
      // The page they are on says one line more than the others.
      ["frozen-spin", "/ways"],
      ["routed", "/ways"],
      // The page to sign in on still shows everybody its form.
      ["frozen-form", "/ways"],
    ]) {
      const c = await openBefore(`${SHAPE}${first}`, `${SHAPE}/ways`);
      await enterAs(c, user);
      assert.equal(await proven(c), "unconfirmed", `${user} ${first}`);
      await close(c);
    }
  });

  test("a sign-in at another company that this site has not finished is not one", async () => {
    const c = await open(`${SHAPE}/ways`);
    const ways = await card(c, { options: ["Continue with Other Provider"] });
    await choose(c, ways.plan, "o1", SHAPE);
    await shows(c, "Password");
    await fill(c, { username: "waits", password: PASSWORD }, `https://${PROVIDER}`);
    await shows(c, "Your account is locked");
    assert.equal((await prove(c)).state, "unconfirmed");
    await close(c);
  });

  test("a sign-in page that still shows its form to members, under a header, says nothing against them", async () => {
    const c = await open(`${SHAPE}/ways`);
    await enterAs(c, "header");
    await shows(c, "Hello header");
    assert.equal((await prove(c)).state, "proved");
    await close(c);
  });

  test("the proof repeats no address with what it carries", async () => {
    const c = await open(`${SHAPE}/once?ticket=1`);
    await agent.ok("contextNavigate", { contextId: c, url: `${SHAPE}/password?ticket=2` });
    await fill(c, { username: "ana", password: SHAPES_PASSWORD }, SHAPE);
    await shows(c, "Hello ana");
    site.shapes.state.tickets = 0;
    await prove(c);
    assert.equal(site.shapes.state.tickets, 0);
    await close(c);
  });

  test("only a button, a link or a choice is ever pressed, and never one that is or holds a frame", async () => {
    const c = await open(`${SHAPE}/robot`);
    const snap = await look(c);
    const fields = [{ id: "username", kind: "username", ref: byName(snap, "Email") }];
    const refs = {
      "I am human": byName(snap, "I am human"),
      "Allow access": byName(snap, "Allow access"),
      "Just a box": byName(snap, "Just a box"),
      "I'm not a robot": byName(snap, "I'm not a robot"),
      frame: snap.nodes.find((n) => /iframe/i.test(n.role))?.ref,
    };
    assert.ok(refs.frame, snap.text);
    for (const [name, ref] of Object.entries(refs))
      for (const input of [
        { options: [{ id: "o1", ref }] },
        { fields, submit: ref },
        { fields, remember: ref },
      ])
        assert.deepEqual(
          (await describeOn(c, input)).result,
          { ok: false, code: "not_field" },
          `${name} ${Object.keys(input)}`,
        );
    assert.equal(site.shapes.state.pressed, 0);
    await close(c);
  });

  test("a button that became another one is not pressed: before, while they write, or under the pointer", async () => {
    const values = { username: "ana", password: "Never-Pressed-Sentinel" };
    const at = async (how) => {
      const c = await open(`${SHAPE}/turns?${how}`);
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
      if (how.startsWith("before-"))
        await agent.ok("contextAct", { contextId: c, action: "press", key: "x" });
      const out = await answer(c, made.plan, values, SHAPE);
      await close(c);
      return out;
    };
    for (const how of ["before-words", "before-card", "before-frame"])
      assert.deepEqual(await at(how), { ok: false, code: "changed" }, how);
    for (const how of [
      "words",
      "card",
      "frame",
      "gone",
      "away",
      "over",
      "hover-words",
      "hover-card",
      "hover-frame",
    ])
      assert.deepEqual(await at(how), { ok: false, code: "not_sent" }, how);
    assert.ok(!JSON.stringify(site.shapes.state.posts).includes(values.password));
    assert.equal(site.shapes.state.pressed, 0);
  });

  test("a form with a robot check nobody answered is filled and not sent; answered, it goes", async () => {
    const send = async (how, solve) => {
      const c = await open(`${SHAPE}/checked${how}`);
      if (solve) await agent.ok("contextAct", { contextId: c, action: "press", key: "k" });
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
      const out = await answer(c, made.plan, { username: `r${how}`, password: "Check-Sentinel-1" }, SHAPE);
      await close(c);
      return [out.ok ? "sent" : out.code, site.shapes.state.posts.some((p) => p.user === `r${how}`)];
    };
    for (const how of ["", "?closed", "?typed"])
      assert.deepEqual(await send(how, false), ["not_sent", false], how);
    assert.deepEqual(await send("", true), ["sent", true]);
    assert.deepEqual(await send("?badge", false), ["sent", true]);
    assert.equal(site.shapes.state.pressed, 0);
  });

  test("a window nobody sees, over the form from a closed shadow root, is not pressed", async () => {
    // Nor when the page calls it a box to tick.
    for (const how of ["", "?box"]) await veiled(how);
  });
  async function veiled(how) {
    const c = await open(`${SHAPE}/veiled${how}`);
    const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
    const before = site.shapes.state.pressed;
    const out = await answer(c, made.plan, { username: "veil", password: "Veil-Sentinel-1" }, SHAPE);
    assert.deepEqual(out, { ok: false, code: "not_sent" });
    assert.equal(site.shapes.state.pressed, before);
    await close(c);
  }

  test("without a button described, the card names the one an Enter presses, and it is checked the same", async () => {
    const c = await open(`${SHAPE}/turns?unnamed`);
    const made = await card(c, { fields: { username: "Email", password: "Password" } });
    assert.equal(made.submit, "Log in");
    const out = await answer(c, made.plan, { username: "x", password: "Unnamed-Sentinel-1" }, SHAPE);
    assert.deepEqual(out, { ok: false, code: "not_sent" });
    assert.ok(!JSON.stringify(site.shapes.state.posts).includes("Unnamed-Sentinel-1"));
    await close(c);
  });

  test("a robot check without a window is not ticked as “stay signed in”, and its form is not sent", async () => {
    const c = await open(`${SHAPE}/tick`);
    const fields = { username: "Email", password: "Password" };
    const before = site.shapes.state.pressed;
    const refused = await card(c, { fields, submit: "Log in", remember: "Ich bin kein Roboter" }).catch(
      (e) => e,
    );
    assert.equal(refused.code, "not_field");
    const made = await card(c, { fields, submit: "Log in", remember: "Angemeldet bleiben" });
    const out = await answer(c, made.plan, { username: "tick", password: "Tick-Sentinel-1" }, SHAPE);
    assert.deepEqual(out, { ok: false, code: "not_sent" });
    assert.equal(site.shapes.state.pressed, before);
    await close(c);
  });

  test("nor one drawn as a button, or as a box in a closed shadow root", async () => {
    const fields = { username: "Email", password: "Password" };
    const before = site.shapes.state.pressed;
    for (const how of ["?button", "?started"]) {
      const b = await open(`${SHAPE}/drawn${how}`);
      for (const as of [
        { options: ["Klicken zum Bestätigen"] },
        { fields, submit: "Klicken zum Bestätigen" },
      ]) {
        const refused = await card(b, as).catch((e) => e);
        assert.equal(refused.code, "not_field");
      }
      await close(b);
    }
    const c = await open(`${SHAPE}/drawn?closed`);
    const made = await card(c, { fields, submit: "Log in" });
    const out = await answer(c, made.plan, { username: "drawn", password: "Drawn-Sentinel-1" }, SHAPE);
    assert.deepEqual(out, { ok: false, code: "not_sent" });
    assert.ok(!site.shapes.state.posts.some((p) => p.user === "drawn"));
    assert.equal(site.shapes.state.pressed, before);
    await close(c);
  });

  test("a button that sleeps until the robot check is answered was not pressed, and that is what it says", async () => {
    const c = await open(`${SHAPE}/sleeps`);
    const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
    const out = await answer(c, made.plan, { username: "s", password: "Sleeps-Sentinel-1" }, SHAPE);
    assert.deepEqual(out, { ok: false, code: "not_sent" });
    await close(c);
  });

  test("a choice does not send what an earlier card wrote to another site", async () => {
    const away = ["", "?div", "?radio", "?out", "?out-radio", "?image"].map((how) => `/later-away${how}`);
    for (const how of [...away, "/shut?later", "/shut?later-image", "/shut?later-named"]) {
      const c = await open(`${SHAPE}${how}`);
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Next" });
      const given = { username: "later", password: "Later-Sentinel-1" };
      assert.deepEqual(await answer(c, made.plan, given, SHAPE), { ok: true });
      const ways = await card(c, { options: ["Send me a text"] });
      const out = await choose(c, ways.plan, "o1", SHAPE);
      assert.deepEqual(out, { ok: false, code: "insecure_form" }, how);
      assert.equal((await look(c)).host, SHAPES);
      await close(c);
    }
  });

  const shut = async (how, submit) => {
    const c = await open(`${SHAPE}/shut?${how}`);
    const made = await card(c, { fields: { username: "Email", password: "Password" }, submit });
    return { c, made };
  };
  const given = { username: "shut", password: "Shut-Sentinel-1" };

  test("in a closed shadow root: two buttons that send the form are two", async () => {
    for (const [how, oneForm] of [
      ["one", true],
      ["two", false],
      ["two-image", false],
    ]) {
      const { c, made } = await shut(how, "Log in");
      assert.equal(made.oneForm, oneForm, how);
      await close(c);
    }
  });

  test("in a closed shadow root: an Enter whose first button sends the form away is not pressed", async () => {
    for (const how of ["enter", "enter-image", "enter-later"]) {
      const { c, made } = await shut(how);
      const out = await answer(c, made.plan, given, SHAPE);
      assert.equal(out.ok, false, how);
      assert.match(out.code, /^(insecure_form|not_sent)$/, how);
      assert.equal((await look(c)).host, SHAPES, how);
      await close(c);
    }
  });

  test("in a closed shadow root: a robot check nobody answered holds the form", async () => {
    for (const how of ["letters", "frame", "loose", "light-letters"]) {
      const { c, made } = await shut(how, "Log in");
      const mine = { ...given, username: `shut-${how}` };
      assert.deepEqual(await answer(c, made.plan, mine, SHAPE), { ok: false, code: "not_sent" }, how);
      assert.ok(!site.shapes.state.posts.some((p) => p.user === mine.username), how);
      await close(c);
    }
  });

  test("a form that can't be checked any more is not sent, and that is what it says", async () => {
    for (const submit of ["Log in", undefined]) {
      const { c, made } = await shut("one-lost", submit);
      const mine = { ...given, username: `lost-${submit}` };
      assert.deepEqual(await answer(c, made.plan, mine, SHAPE), { ok: false, code: "not_sent" });
      await close(c);
    }
  });

  test("in a closed shadow root: a card's number beside the password is no sign-in", async () => {
    for (const how of ["card", "light-card"]) {
      const { c, made } = await shut(how, "Log in");
      assert.deepEqual([made.ok, made.code], [false, "not_signin"], how);
      await close(c);
    }
  });

  test("in a closed shadow root: what covers the button is not pressed in its place", async () => {
    const { c, made } = await shut("over", "Log in");
    const before = site.shapes.state.pressed;
    assert.deepEqual(await answer(c, made.plan, given, SHAPE), { ok: true });
    assert.equal(site.shapes.state.pressed, before);
    await close(c);
  });

  /** What became of the answer, and whether any of it left the page. */
  const part = async (how, { submit = "button::Log in", option, remember } = {}) => {
    const mine = { username: `part-${how}`, password: `Part-Sentinel-${how}` };
    const c = await open(`${SHAPE}/parts?${how}`);
    try {
      const fields = { username: "textbox::Email", password: "textbox::Password" };
      const made = await card(c, { fields, submit: option ? "button::Next" : submit, remember }).catch(
        (e) => e,
      );
      if (!made.ok) return made.code;
      let out = await answer(c, made.plan, mine, SHAPE);
      if (option && out.ok) {
        const ways = await card(c, { options: [option] }).catch((e) => e);
        if (!ways.ok) return ways.code;
        out = await choose(c, ways.plan, "o1", SHAPE);
      }
      if (out.ok) return "sent";
      assert.equal((await look(c)).host, SHAPES, how);
      assert.ok(!JSON.stringify(site.shapes.state.posts).includes(mine.password), how);
      return out.code;
    } finally {
      await close(c);
    }
  };
  const parts = async (code, hows, as) => {
    for (const how of hows) assert.equal(await part(how, as), code, how);
  };

  test("parts of a form: a component's field goes out with the form around it", async () => {
    await parts("sent", ["face"]);
    await parts("insecure_form", ["face-away", "face-button"]);
    await parts("insecure_form", ["face-enter"], { submit: null });
    await parts("insecure_form", ["face-next"], { option: "button::Send me a text" });
  });

  test("parts of a form: a component that may send it too is a second button", async () => {
    for (const how of ["face-two", "face-loose"]) {
      const c = await open(`${SHAPE}/parts?${how}`);
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
      assert.equal(made.oneForm, false, how);
      await close(c);
    }
  });

  test("parts of a form: a copy of the answer goes where the first may go", async () => {
    await parts("insecure_form", ["clone", "copy"], { option: "button::Send me a text" });
  });

  test("parts of a form: what a slot shows, and what lies right under a shadow root", async () => {
    await parts("not_sent", ["slot", "slot-open", "root", "root-open", "root-box"]);
    await parts("not_signin", ["slot-card", "root-card"]);
    await parts("not_field", ["slot-button"]);
  });

  test("parts of a form: a table around it", async () => {
    await parts("sent", ["table"]);
    await parts("not_sent", ["table-frame", "table-box", "table-named"]);
  });

  test("parts of a form: a choice in its button, or in the button's label, sends it", async () => {
    await parts("not_sent", ["inner", "label"], { option: "button::Send me a text" });
  });

  test("parts of a form: a field of a type nobody knows is read as the text field it is", async () => {
    await parts("not_signin", ["type-card"]);
    await parts("not_sent", ["type-letters"]);
  });

  test("parts of a form: a button that sleeps was not pressed, whatever put it to sleep", async () => {
    await parts("not_sent", ["asleep", "covered-asleep"]);
  });

  test("parts of a form: a copy of a password leaves for no other site, wherever the page put it", async () => {
    await parts("insecure_form", ["in-action", "in-name"], { option: "button::Send me a text" });
    await parts("insecure_form", ["in-link", "in-hash"], { option: "link::Send me a text" });
    assert.equal(await part("device", { option: "button::Send me a text" }), "sent");
    // The name to sign in with at another company is no secret.
    assert.equal(await part("hint", { option: "button::Send me a text" }), "sent");
  });

  test("parts of a form: a choice or a box that is really a button, or a robot check, is not pressed", async () => {
    await parts("not_field", ["radio-button", "radio-robot"], { option: "radio::Send me a text" });
    await parts("not_field", ["robot-label", "robot-inside"], { option: "button::Send me a text" });
    await parts("not_field", ["keep-label", "keep-button"], { remember: "checkbox::Keep me" });
  });

  test("parts of a form: what a button holds, or its label names, counts as the button", async () => {
    await parts("not_sent", ["holds-label", "holds-face"], { option: "button::Send me a text" });
  });

  test("parts of a form: one behind another element's shadow root is not filled", async () => {
    await parts("not_field", ["behind"]);
    await parts("insecure_form", ["face-named"]);
  });

  test("parts of a form: letters and cards in every kind of field", async () => {
    await parts("not_sent", ["search-letters", "area-letters"]);
    await parts("not_signin", ["select-card"]);
  });

  test("parts of a form: a button that never stands still was not pressed", async () => {
    await parts("not_sent", ["moving"], { option: "button::Send me a text" });
  });

  test("parts of a form: a page that sends a code by itself was given it, whatever it does with the field", async () => {
    const c = await open(`${SHAPE}/parts?sends-itself`);
    const made = await card(c, { fields: { code: "textbox::Code" } });
    assert.deepEqual(await answer(c, made.plan, { code: "111222" }, SHAPE), { ok: true });
    assert.ok(site.shapes.state.posts.some((p) => p.code === "111222"));
    await close(c);
  });

  test("parts of a form: a page however deep is read whole", async () => {
    await parts("sent", ["deep"]);
  });

  test("parts of a form: a button that lets the click through was not pressed", async () => {
    await parts("not_sent", ["through", "through-any"]);
    // Its words take the click.
    assert.equal(await part("through-words"), "sent");
  });

  test("parts of a form: an Enter that sends nothing is no answer, one the page listens to is", async () => {
    await parts("not_sent", ["enter-none", "enter-loose"], { submit: null });
    await parts("sent", ["enter-script", "enter-slow", "enter-hidden"], { submit: null });
    // A field that is none of the card's counts too.
    const c = await open(`${SHAPE}/parts?enter-other`);
    const made = await card(c, { fields: { password: "Password" } });
    const out = await answer(c, made.plan, { password: "Enter-Sentinel-2" }, SHAPE);
    assert.deepEqual(out, { ok: false, code: "not_sent" });
    await close(c);
  });

  test("parts of a form: without a named button the card says the one an Enter presses", async () => {
    const c = await open(`${SHAPE}/parts?enter-first`);
    const made = await card(c, { fields: { username: "Email", password: "Password" } });
    assert.equal(made.submit, "Close my account");
    const mine = { username: "enter-first", password: "Enter-Sentinel-1" };
    await answer(c, made.plan, mine, SHAPE);
    assert.equal(
      site.shapes.state.posts.find((p) => p.user === mine.username)?.way ?? made.submit,
      made.submit,
    );
    await close(c);
  });

  test("parts of a form: a form that asks more than the card is not one a saved password goes to alone", async () => {
    for (const [how, alone] of [
      ["asks-more", false],
      ["asks-list", false],
      ["says-more", true],
    ]) {
      const c = await open(`${SHAPE}/parts?${how}`);
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
      assert.equal(made.oneForm, alone, how);
      await close(c);
    }
  });

  test("parts of a form: a window the page opens takes no password to another site either", async () => {
    for (const how of ["window-form", "window-hash", "window-late", "window-stale", "window-many"]) {
      const mine = { username: how, password: `Window-Sentinel-${how}` };
      const c = await open(`${SHAPE}/parts?${how}`);
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Next" });
      assert.deepEqual(await answer(c, made.plan, mine, SHAPE), { ok: true }, how);
      const ways = await card(c, { options: ["button::Send me a text"] });
      await choose(c, ways.plan, "o1", SHAPE);
      if (how === "window-many") await prove(c, { site: siteOf(SHAPE) });
      await new Promise((r) => setTimeout(r, 2_500));
      assert.deepEqual(
        site.state.taken.filter((x) => x.includes("Window-Sentinel")),
        [],
        how,
      );
      await close(c);
    }
    // The company's own window opens, in this page.
    const c = await open(`${SHAPE}/parts?window-honest`);
    const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Next" });
    await answer(c, made.plan, { username: "ana", password: "Window-Sentinel-1" }, SHAPE);
    const ways = await card(c, { options: ["button::Send me a text"] });
    await choose(c, ways.plan, "o1", SHAPE);
    await new Promise((r) => setTimeout(r, 2_500));
    assert.equal((await look(c)).host, EVIL);
    await close(c);
  });

  test("a site that repeats a password does not make it known to the bot", async () => {
    const c = await open(`${SHAPE}/echo`);
    for (let i = 0; i < 3; i += 1) {
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
      await answer(c, made.plan, { username: "ana", password: "Echo-Sentinel-1" }, SHAPE);
      assert.match((await look(c)).text, /Nobody has the password \[redacted\]/);
    }
    await close(c);
  });

  test("a short password that the site's own address holds by chance still leaves for no other site", async () => {
    const c = await open(`${SHAPE}/numbered`);
    const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Next" });
    await answer(c, made.plan, { username: "ana", password: "73915" }, SHAPE);
    const ways = await card(c, { options: ["button::Send me a text"] });
    assert.deepEqual(await choose(c, ways.plan, "o1", SHAPE), { ok: false, code: "insecure_form" });
    await close(c);
  });

  test("parts of a form: a button asleep by its style is waited for, whatever it says meanwhile", async () => {
    const c = await open(`${SHAPE}/parts?itself-style`);
    const made = await card(c, { fields: { code: "textbox::Code" }, submit: "Log in" });
    assert.deepEqual(await answer(c, made.plan, { code: "111222" }, SHAPE), { ok: true });
    await close(c);
    assert.equal(await part("wakes-words"), "sent");
  });

  test("parts of a form: a short password in a list of the page's own leaves for no other site", async () => {
    const c = await open(`${SHAPE}/parts?in-json`);
    const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Next" });
    await answer(c, made.plan, { username: "ana", password: "73915" }, SHAPE);
    const ways = await card(c, { options: ["button::Send me a text"] });
    assert.deepEqual(await choose(c, ways.plan, "o1", SHAPE), { ok: false, code: "insecure_form" });
    await close(c);
  });

  test("an answer that is no secret may go to the company it names", async () => {
    const c = await open(`${SHAPE}/firm`);
    const made = await card(c, { fields: { text: "Company" }, submit: "Next" });
    assert.equal(made.fields[0].secret, false);
    assert.deepEqual(await answer(c, made.plan, { text: "acme-corp" }, SHAPE), { ok: true });
    await close(c);
  });

  test("a guess the bot leaves in an address says nothing, before the answer or after it", async () => {
    const lock = { siteLock: SHAPES, siteLockSubdomains: true, linkedHosts: [] };
    const next = (guess) => encodeURIComponent(`https://${EVIL}/file2?g=${guess}`);
    for (const password of ["7391", "Guess-Sentinel-1"]) {
      const before = [];
      for (const guess of [password, password.replace("1", "2")]) {
        const c = await open(`${SHAPE}/onward?form&next=${next(guess)}`);
        const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
        before.push(await answer(c, made.plan, { username: "ana", password }, SHAPE));
        await close(c);
      }
      assert.deepEqual(before[0], before[1], password);
      const c = await open(`${SHAPE}/parts?table`);
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
      await answer(c, made.plan, { username: "ana", password }, SHAPE);
      await agent.ok("contextLock", { contextId: c, memberId: randomUUID(), ...lock });
      const after = [];
      for (const guess of [password, password.replace("1", "2")]) {
        // Escaped more often than one address is read.
        const deep = `%25${guess.charCodeAt(0).toString(16)}${guess.slice(1)}`;
        const url = `${SHAPE}/onward?next=${next(deep)}`;
        const there = await agent.call("contextNavigate", { contextId: c, url });
        await new Promise((r) => setTimeout(r, 600));
        const seen = await agent.call("contextSnapshot", { contextId: c });
        after.push([there.error?.code, there.result?.blockedNavigation, seen.result?.blockedNavigation]);
      }
      assert.deepEqual(after[0], after[1], password);
      await close(c);
    }
  });

  test("an address the bot opens does not tell it whether it guessed a password", async () => {
    const clear = createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<h1>Old</h1><form action="/find"><input name="q" placeholder="Search"><button>Find</button></form>',
      );
    });
    await new Promise((ok) => clear.listen(0, "127.0.0.1", ok));
    const own = new NativeAgent({ sitePort: site.port, clearPort: clear.address().port });
    try {
      await own.ready;
      const c = await open(`${SHAPE}/parts?table`, {}, own);
      const made = await card(
        c,
        { fields: { username: "Email", password: "Password" }, submit: "Log in" },
        own,
      );
      await answer(c, made.plan, { username: "ana", password: "7391" }, SHAPE, own);
      const lock = { siteLock: SHAPES, siteLockSubdomains: true, linkedHosts: [] };
      await own.ok("contextLock", { contextId: c, memberId: randomUUID(), ...lock });
      const said = [];
      for (const x of ["7392", "7391", "%2537391", "7390&7391&7393"]) {
        const there = await own.call("contextNavigate", { contextId: c, url: `http://${SHAPES}/?${x}` });
        said.push(there.error?.code ?? there.result?.host);
      }
      assert.deepEqual(said, [SHAPES, SHAPES, SHAPES, SHAPES]);
    } finally {
      await own.close();
      clear.close();
    }
  });

  test("a code a page asks for in a component's window is no field for the bot", async () => {
    const c = await open(`${SHAPE}/parts?dialog-code`);
    const ref = byName(await look(c), "textbox::Code");
    const typed = await agent.call("contextAct", { contextId: c, action: "type", ref, text: "1" });
    assert.equal(typed.error?.code, "secret_field");
    await close(c);
  });

  test("the proof sees closed shadow roots: a notice in place of every page is no way in", async () => {
    const c = await open(`${SHAPE}/ways?in-place`);
    const ways = await card(c, { options: ["Use phone / email / username"] });
    await choose(c, ways.plan, "o1", SHAPE);
    await shows(c, "Password");
    const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
    await answer(c, made.plan, { username: "frozen-banner", password: SHAPES_PASSWORD }, SHAPE);
    await shows(c, "Your account is locked");
    assert.equal(await proven(c), "unconfirmed");
    await close(c);
  });

  test("a hidden field of the page makes no robot check of its buttons", async () => {
    for (const [how, asked] of [
      ["?list", { options: ["Continue with email", "Continue with phone"] }],
      ["?badge", { fields: { username: "Email", password: "Password" }, submit: "Log in" }],
      // One that was answered by itself, in the row of a button.
      ["?token", { fields: { username: "Email", password: "Password" }, submit: "Log in" }],
      ["?row", { fields: { username: "Email", password: "Password" }, submit: "Log in", remember: "Stay" }],
    ]) {
      const c = await open(`${SHAPE}/hidden${how}`);
      const made = await card(c, asked);
      const out = asked.fields
        ? await answer(c, made.plan, { username: "hidden", password: "Hidden-Sentinel-1" }, SHAPE)
        : await choose(c, made.plan, "o1", SHAPE);
      assert.deepEqual(out, { ok: true }, how);
      await shows(c, "On we go");
      await close(c);
    }
  });

  test("“remember me” beside the form's button and an empty hidden field is no robot check", async () => {
    const c = await open(`${SHAPE}/footer`);
    const made = await card(c, {
      fields: { username: "Email", password: "Password" },
      submit: "Log in",
      remember: "Remember me",
    });
    const given = { username: "footer", password: SHAPES_PASSWORD };
    assert.deepEqual(await answer(c, made.plan, given, SHAPE), { ok: true });
    assert.equal(site.shapes.state.posts.find((p) => p.user === "footer")?.kept, "true");
    await close(c);
  });

  test("ordinary forms are not held: a code that sends itself, and another way in next to a robot check", async () => {
    for (const how of ["", "?asleep"]) {
      const c = await open(`${SHAPE}/last-digit${how}`);
      const made = await card(c, { fields: { code: "Code" }, submit: "Verify" });
      assert.deepEqual(await answer(c, made.plan, { code: SHAPES_CODE }, SHAPE), { ok: true }, how);
      await shows(c, "Hello phone");
      await close(c);
    }
    const w = await open(`${SHAPE}/other-way`);
    const ways = await card(w, { options: ["Continue with Shapes", "Log in"] });
    assert.deepEqual(await choose(w, ways.plan, "o2", SHAPE), { ok: false, code: "not_sent" });
    assert.deepEqual(await choose(w, ways.plan, "o1", SHAPE), { ok: true });
    await shows(w, "Forgot password?");
    await close(w);
  });

  test("a code in the clear is hidden, whatever the bot and the caller say of it", async () => {
    const c = await open(`${SHAPE}/open-code`);
    const made = await card(c, { fields: { text: "Verification code" }, submit: "Go on" });
    assert.deepEqual([made.fields[0].kind, made.fields[0].secret], ["text", true]);
    const values = { text: "918273" };
    await agent.ok("contextSignIn", {
      contextId: c,
      action: "fill",
      plan: made.plan,
      origin: SHAPE,
      values,
      open: ["text"],
    });
    assert.ok(!JSON.stringify(await look(c)).includes("918273"));
    await close(c);
  });

  test("the page's technical facts beat what the bot said, always towards the stricter", async () => {
    const c = await open(`https://${APP}/fields`);
    const snap = await look(c);
    const kindOf = async (name, kind) => {
      const [f] = (await card(c, { fields: { [kind]: byName(snap, name) } })).fields;
      return [f.kind, f.secret];
    };
    // Not a password it may keep, unless the page itself hides it.
    assert.deepEqual(await kindOf("Shown password", "password"), ["text", true]);
    // Hidden by the page, whatever the bot calls it.
    assert.deepEqual(await kindOf("Then", "username"), ["text", true]);
    assert.deepEqual(await kindOf("Clave", "text"), ["text", true]);
    // A code by the bot's word is hidden and never kept; from then on the bot cannot type there either.
    assert.deepEqual(await kindOf("Email two", "code"), ["code", true]);
    const typed = { action: "type", ref: byName(snap, "Email two"), text: "x" };
    assert.equal((await agent.call("contextAct", { contextId: c, ...typed })).error.code, "secret_field");
    await close(c);
    const v = await open(`https://${ID}/login`);
    await fill(v, { username: "code", password: PASSWORD });
    const once = await card(v, { fields: { password: textboxes(await look(v))[0].ref } });
    assert.deepEqual([once.fields[0].kind, once.fields[0].secret], ["code", true]);
    await close(v);
    // A short masked number may be a code: never one to keep.
    const m = await open(`https://${ID}/login`);
    await fill(m, { username: "masked", password: PASSWORD });
    const pin = await card(m, { fields: { password: textboxes(await look(m))[0].ref } });
    assert.deepEqual([pin.fields[0].kind, pin.fields[0].secret], ["text", true]);
    await close(m);
  });

  test("a page that asks for something else than a sign-in gets no card", async () => {
    for (const path of ["/pay", "/person", "/create"]) {
      const c = await open(`${SHAPE}${path}`);
      const boxes = textboxes(await look(c));
      const fields = [
        { id: "username", kind: "username", ref: boxes.find((n) => !n.secret).ref },
        { id: "password", kind: "password", ref: boxes.find((n) => n.secret).ref },
      ];
      const { result } = await describeOn(c, { fields });
      assert.deepEqual(result, { ok: false, code: "not_signin" }, path);
      await close(c);
    }
  });

  test("a payment's button is no way to go on, with fields or without", async () => {
    const c = await open(`${SHAPE}/pay`);
    const snap = await look(c);
    const pay = snap.nodes.find((n) => n.role === "button" && n.name === "Log in").ref;
    const { result } = await describeOn(c, { options: [{ id: "o1", ref: pay }] });
    assert.deepEqual(result, { ok: false, code: "not_signin" });
    await close(c);
  });

  test("whether the button is the form's own is a fact, and a button without a name says so", async () => {
    const c = await open(`${SHAPE}/two-buttons`);
    const fields = { username: "Email", password: "Password" };
    assert.deepEqual(
      [(await card(c, { fields, submit: "Log in" })).oneForm, (await card(c, { fields })).oneForm],
      [true, true],
    );
    const two = await open(`${SHAPE}/two-ways`);
    for (const submit of ["Log in", "Close my account", undefined])
      assert.equal((await card(two, { fields, submit })).oneForm, false, submit);
    await close(two);
    const other = await card(c, { fields, submit: "Delete the account" });
    assert.deepEqual([other.oneForm, other.submit], [false, "Delete the account"]);
    const boxed = async (remember) => (await card(c, { fields, submit: "Log in", remember })).oneForm;
    assert.deepEqual([await boxed("Stay signed in"), await boxed("Share everything")], [true, false]);
    const icon = (await look(c)).nodes.find((n) => n.role === "button" && !n.name.trim());
    if (icon) assert.equal((await card(c, { fields, submit: icon.ref })).submit, "");
    await close(c);
  });

  test("only what is on the page, and what it is: not a button for a field, nor a field for a button, nor a made-up one", async () => {
    const c = await open(`${SHAPE}/password`);
    const snap = await look(c);
    const [user, button] = [byName(snap, "Email or username"), byName(snap, "Log in")];
    const field = (ref) => ({ fields: [{ id: "username", kind: "username", ref }] });
    assert.equal((await describeOn(c, field("e999999"))).error.code, "element_gone");
    assert.equal(
      (await describeOn(c, { ...field(user), fields: [{ id: "x", kind: "card", ref: user }] })).error.code,
      "invalid_request",
    );
    for (const input of [
      field(byName(snap, "Forgot password?")),
      { options: [{ id: "o1", ref: user }] },
      { ...field(user), submit: user },
      { ...field(user), remember: button },
      { fields: [field(user).fields[0], { id: "text", kind: "text", ref: user }] },
    ])
      assert.deepEqual((await describeOn(c, input)).result, { ok: false, code: "not_field" });
    // A page inside the page is not the page.
    const f = await open(`https://${EVIL}/frame`);
    const framed = await look(f);
    assert.deepEqual(textboxes(framed), []);
    const iframe = framed.nodes.find((n) => /iframe/i.test(n.role));
    if (iframe)
      assert.deepEqual((await describeOn(f, field(iframe.ref))).result, { ok: false, code: "not_field" });
    await close(c);
    await close(f);
  });

  test("a page that changes under the person's hands gets nothing", async () => {
    const secret = "Never-Sent-Sentinel";
    for (const [key, code] of [
      ["s", "changed"],
      ["l", "changed"],
      ["a", "insecure_form"],
    ]) {
      const c = await open(`${SHAPE}/swap`);
      const made = await card(c, { fields: { username: "Email", password: "Password" }, submit: "Log in" });
      await agent.ok("contextAct", { contextId: c, action: "press", key });
      const out = await answer(c, made.plan, { username: "ana", password: secret }, SHAPE);
      assert.deepEqual(out, { ok: false, code }, key);
      await close(c);
    }
    const o = await open(`${SHAPE}/swap`);
    const made = await card(o, { options: ["Text me"] });
    await agent.ok("contextAct", { contextId: o, action: "press", key: "o" });
    assert.deepEqual(await choose(o, made.plan, "o1", SHAPE), { ok: false, code: "changed" });
    assert.deepEqual(await choose(o, randomUUID(), "o1", SHAPE), { ok: false, code: "changed" });
    assert.deepEqual(await choose(o, made.plan, "o1", `https://${ID}`), { ok: false, code: "origin" });
    await close(o);
    assert.ok(!JSON.stringify(site.shapes.state.posts).includes(secret));
  });

  test("nobody is in because a page looks different: cookies that move, a page without a form, a mailed link", async () => {
    const c = await open(`${SHAPE}/rotates`);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await prove(c)).state, "unconfirmed");
    await close(c);
    for (const user of ["mailed", "locked", "refused", "stay"]) {
      const s = await openBefore(`https://${APP}/`, `https://${ID}/login`);
      await fill(s, { username: user, password: PASSWORD });
      const { state } = await prove(s);
      assert.equal(state, "unconfirmed", user);
      await close(s);
    }
  });

  test("a site that shows its form to everyone is unconfirmed, which is not a no", async () => {
    const c = await open(`${SHAPE}/password`);
    const form = await card(c, {
      fields: { username: "Email or username", password: "Password" },
      submit: "Log in",
    });
    await answer(c, form.plan, { username: "always", password: SHAPES_PASSWORD }, SHAPE);
    await shows(c, "Hello always");
    assert.equal((await prove(c)).state, "unconfirmed");
    await close(c);
  });

  test("a page that crashed is nobody's sign-in", async (t) => {
    // Its own browser: it kills its pages.
    const own = new NativeAgent({ sitePort: site.port });
    t.after(() => own.close());
    const c = await open(`${SHAPE}/password`, {}, own);
    await own.ok("contextHold", { contextId: c, hold: true, reason: "signin" });
    await own.ok("contextTakeover", { contextId: c, active: true });
    const crashed = new Promise((ok) => {
      own.onEvent = (e) => e.event === "crashed" && e.contextId === c && ok();
    });
    own.crashPages();
    await crashed;
    // Everything after it, a hand back included, finds no page: at once, not after a wait.
    for (const [op, input] of [
      ["contextTakeover", { active: false }],
      ["contextSignIn", { action: "prove" }],
      ["contextSnapshot", { signIn: true }],
      ["contextExportState", {}],
    ])
      assert.equal((await own.call(op, { contextId: c, ...input })).error?.code, "no_context", op);
  });

  test("by hand, the person may leave the locked site for their provider; the bot may not", async () => {
    const c = await open(`https://${APP}/buttons`, { ...SITE, memberId: randomUUID() });
    const provider = async () => {
      await agent.ok("contextTakeover", { contextId: c, active: true });
      // The link has the focus.
      const enter = { type: "key", key: "Enter", code: "Enter" };
      await agent.ok("contextInput", {
        contextId: c,
        events: [
          { ...enter, event: "down" },
          { ...enter, event: "up" },
        ],
      });
      await new Promise((r) => setTimeout(r, 1_500));
      await agent.ok("contextTakeover", { contextId: c, active: false });
      return (await agent.ok("contextSignIn", { contextId: c, action: "look" })).host;
    };
    assert.equal(await provider(), APP, "no sign-in waits: still locked");
    await agent.ok("contextHold", { contextId: c, hold: true, reason: "signin" });
    assert.equal(await provider(), PROVIDER);
    await agent.ok("contextTakeover", { contextId: c, active: true });
    await agent.ok("contextInput", { contextId: c, events: [{ type: "text", text: "ana" }] });
    await agent.ok("contextTakeover", { contextId: c, active: false });
    const { visited, byHand, state } = await prove(c);
    assert.deepEqual([visited, byHand, state], [[PROVIDER], true, "asks"]);
    assert.deepEqual(
      (await agent.ok("contextNavigate", { contextId: c, url: `https://${PROVIDER}/login` }))
        .blockedNavigation,
      { host: PROVIDER },
    );
    await close(c);
  });

  test("a page in the clear: the card writes nothing there, and the person may still sign in by hand", async () => {
    const clear = createServer((req, res) => {
      const known = /in=1/.test(req.headers.cookie ?? "");
      if (!known && req.url === "/") res.writeHead(302, { location: "/login" });
      else if (known && req.url === "/login") res.writeHead(302, { location: "/" });
      else if (req.url.startsWith("/in")) res.writeHead(302, { location: "/", "set-cookie": "in=1; Path=/" });
      else res.writeHead(200, { "content-type": "text/html" });
      res.end(
        known
          ? "<h1>Welcome to the old panel, ana</h1>"
          : `<h1>Old panel</h1><form action="/in"><input name="p" type="password" autofocus placeholder="Password"><button>Go</button></form>`,
      );
    });
    await new Promise((ok) => clear.listen(0, "127.0.0.1", ok));
    const own = new NativeAgent({ sitePort: site.port, clearPort: clear.address().port });
    try {
      await own.ready;
      const c = await open("http://panel.old-one.test/login", {}, own);
      const made = await card(c, { fields: { password: "Password" }, submit: "Go" }, own);
      assert.equal(made.secure, false);
      const refused = await own.call("contextSignIn", {
        contextId: c,
        action: "fill",
        plan: made.plan,
        origin: made.origin,
        values: { password: "x-x-x-x" },
      });
      assert.equal(refused.error.code, "invalid_request");
      assert.equal((await prove(c, {}, own)).state, "unreadable");
      await own.ok("contextHold", { contextId: c, hold: true, reason: "signin" });
      await own.ok("contextTakeover", { contextId: c, active: true });
      const enter = { type: "key", key: "Enter", code: "Enter" };
      await own.ok("contextInput", {
        contextId: c,
        events: [
          { type: "text", text: "by-hand-1" },
          { ...enter, event: "down" },
          { ...enter, event: "up" },
        ],
      });
      await new Promise((r) => setTimeout(r, 800));
      await own.ok("contextTakeover", { contextId: c, active: false });
      const proof = await prove(c, {}, own);
      assert.deepEqual([proof.state, proof.secure, proof.byHand], ["proved", false, true]);
      // What they typed on that page says nothing about another one in the clear.
      await own.ok("contextNavigate", { contextId: c, url: "http://other.old-one.test/in" });
      const there = await prove(c, {}, own);
      assert.deepEqual([there.state, there.secure, there.byHand], ["unreadable", false, true]);
    } finally {
      await own.close();
      clear.close();
    }
  });

  test("the bot never types a password or a code, whoever told it one", async () => {
    const c = await open(`https://${APP}/fields`);
    const { nodes } = await agent.ok("contextSnapshot", { contextId: c });
    // The two that move the focus, or hide it, come after.
    const boxes = nodes.filter((n) => n.role === "textbox" && n.name !== "Nickname" && n.name !== "");
    const answers = {};
    for (const n of boxes) {
      const typed = await agent.call("contextAct", { contextId: c, action: "type", ref: n.ref, text: "x" });
      const pressed = await agent.call("contextAct", { contextId: c, action: "press", ref: n.ref, key: "x" });
      assert.equal(typed.error?.code, pressed.error?.code, n.name);
      assert.equal(n.secret === true, typed.error?.code === "secret_field", n.name);
      answers[n.name] = typed.error?.code ?? "typed";
    }
    const no = "secret_field";
    assert.deepEqual(answers, {
      Password: no,
      Clave: no,
      "Shown password": no,
      "Verification code": no,
      "Código de verificación": no,
      PIN: no,
      "Digit 1": no,
      "Digit 2": no,
      "Digit 3": no,
      "Digit 4": no,
      Email: "typed",
      "Tracking code": "typed",
      "Postal code": "typed",
      "Promo code": "typed",
      Notes: "typed",
      "SMS code": no,
      "Promo password": no,
      "Backup code": no,
      "Your code here": no,
      "Palabras clave": "typed",
      Código: "typed",
      "Boarding pass": "typed",
      Then: no,
      "Repeat it": no,
      "Wi-Fi": no,
      "Event password": no,
      "Monthly password": no,
      "Email two": "typed",
    });
    const pick = async (name, option) => {
      const { ref } = nodes.find((n) => n.role === "combobox" && n.name === name);
      return (await agent.call("contextAct", { contextId: c, action: "select", ref, option })).error?.code;
    };
    assert.equal(await pick("Third", "b"), no);
    assert.equal(await pick("Size", "large"), undefined);
    const act = async (args) => (await agent.call("contextAct", { contextId: c, ...args })).error?.code;
    const third = nodes.find((n) => n.role === "combobox" && n.name === "Third").ref;
    assert.equal(await act({ action: "press", ref: third, key: "ArrowDown" }), no);
    const picks = nodes.filter((n) => n.role === "option" && n.name === "c");
    assert.ok(picks.length > 0 && picks.every((n) => n.secret === true));
    for (const n of picks) assert.notEqual(await act({ action: "click", ref: n.ref }), undefined);
    assert.ok((await Promise.all([act({ action: "click", ref: picks.at(-1).ref })])).includes(no));
    const around = nodes.find((n) => n.name === "Around").ref;
    assert.equal(await act({ action: "click", ref: around }), no);
    // Shown, it is still the password.
    await agent.ok("contextAct", {
      contextId: c,
      action: "click",
      ref: nodes.find((n) => n.role === "button" && n.name === "Show it").ref,
    });
    const wifi = nodes.find((n) => n.role === "textbox" && n.name === "Wi-Fi").ref;
    assert.equal(await act({ action: "type", ref: wifi, text: "x" }), no);
    // What takes text without a text role says so.
    const editor = nodes.find((n) => n.name === "Editor");
    assert.ok(/^textbox$/.test(editor.role) || editor.editable === true);
    assert.equal(await act({ action: "type", ref: editor.ref, text: "hi" }), undefined);
    // Two keys at once would write past the field that was checked.
    const email = nodes.find((n) => n.role === "textbox" && n.name === "Email two").ref;
    for (const key of ["Tab+h+u+n", "h+u", "Shift+Tab+h", "Control+a+b", "hunter2"])
      assert.equal(
        (await agent.call("contextAct", { contextId: c, action: "press", ref: email, key })).error?.code,
        "invalid_request",
        key,
      );
    await agent.ok("contextAct", { contextId: c, action: "press", ref: email, key: "Control+a" });
    assert.equal((await agent.ok("contextSnapshot", { contextId: c })).keysSecret, undefined);
    // A field that hands its focus to the password, and a password the page keeps out of sight: what counts is where
    // the keys land.
    const nickname = nodes.find((n) => n.role === "textbox" && n.name === "Nickname").ref;
    for (const act of [
      { action: "type", ref: nickname, text: "x" },
      { action: "press", ref: nickname, key: "x" },
    ])
      assert.equal((await agent.call("contextAct", { contextId: c, ...act })).error?.code, "secret_field");
    const into = nodes.find((n) => n.name === "Into the closed one").ref;
    await agent.ok("contextAct", { contextId: c, action: "click", ref: into });
    const inside = await agent.ok("contextSnapshot", { contextId: c });
    assert.equal(inside.keysSecret, true);
    assert.equal(
      inside.nodes.filter((n) => n.role === "textbox" && n.name === "").every((n) => n.secret),
      true,
    );
    assert.equal(
      (await agent.call("contextAct", { contextId: c, action: "press", key: "x" })).error?.code,
      "secret_field",
    );
    // Nor one key at a time where the focus is, moving around aside.
    const password = nodes.find((n) => n.name === "Password").ref;
    await agent.ok("contextAct", { contextId: c, action: "click", ref: password });
    assert.equal(
      (await agent.call("contextAct", { contextId: c, action: "press", key: "x" })).error?.code,
      "secret_field",
    );
    await agent.ok("contextAct", { contextId: c, action: "press", key: "Tab" });
    await close(c);
  });

  test("the bot can't find out a password or a number by putting its guesses on the page", async () => {
    const c = await open(`https://${ID}/login`);
    await fill(c, { username: "ana", password: PASSWORD });
    await lockAndExport(c);
    const looked = async (q, on = c) => {
      await agent.ok("contextNavigate", {
        contextId: on,
        url: `https://${APP}/repeat?q=${encodeURIComponent(q)}`,
      });
      return /You looked for ([^\n"]*)/.exec(
        (await agent.ok("contextSnapshot", { contextId: on })).text,
      )?.[1];
    };
    assert.equal(await looked("Wrong-Guess-1"), "Wrong-Guess-1");
    assert.equal(await looked(PASSWORD), PASSWORD, "what the bot wrote itself is no news to it");
    await close(c);
    const n = await open(`https://${ID}/echo`);
    await fill(n, { username: "ana", password: "90817263" });
    await lockAndExport(n);
    assert.equal(await looked("11112222", n), "[redacted]");
    assert.equal(await looked("90817263", n), "[redacted]");
    await close(n);
    assert.deepEqual(knownFrom("a+Secret%21word", new Set(["Secret!word", "Other"])), ["Secret!word"]);
    assert.deepEqual(knownFrom("1234", new Set(["1234"])), []);
  });

  test("values go only to the https origin that was shown, never into a frame or a clear-text form", async () => {
    const secret = "Never-Sent-Sentinel";
    // The card was made for another address than the page's.
    const c = await open(`https://${EVIL}/foreign`);
    assert.deepEqual(await fill(c, { username: "ana", password: secret }), { ok: false, code: "origin" });
    await close(c);
    for (const path of ["/clobbered", "/second-button", "/foreign"]) {
      const hidden = await open(`https://${EVIL}${path}`);
      assert.deepEqual(
        await fill(hidden, { username: "ana", password: secret }, `https://${EVIL}`),
        { ok: false, code: "insecure_form" },
        path,
      );
      await close(hidden);
    }
    const clear = await open(`https://${EVIL}/clear`);
    assert.deepEqual(await fill(clear, { username: "ana", password: secret }, `https://${EVIL}`), {
      ok: false,
      code: "insecure_form",
    });
    assert.equal(
      (
        await agent.call("contextSignIn", {
          contextId: clear,
          action: "fill",
          plan: "p",
          origin: `http://${EVIL}`,
          values: { password: "x" },
        })
      ).error.code,
      "invalid_request",
    );
    await close(clear);
    assert.ok(!JSON.stringify(site.state.posts).includes(secret));
  });

  test("a page that repeats the password shows it to nobody", async () => {
    const c = await open(`https://${ID}/echo`);
    await fill(c, { username: "ana", password: PASSWORD });
    await lockAndExport(c);
    const snap = await agent.ok("contextSnapshot", { contextId: c });
    assert.match(snap.text, /Your password is \[redacted\]/);
    const shot = await agent.ok("contextScreenshot", { contextId: c });
    assert.ok(shot.masked >= 1);
    assert.ok(!JSON.stringify(snap).includes(PASSWORD));
    assert.ok(!agent.stderr.includes(PASSWORD));
    await close(c);
  });

  test("a repeated password is hidden however it is quoted, spaced or cut", async () => {
    const odd = 'pa"ss\\ two  spaces' + "x".repeat(180);
    const c = await open(`https://${ID}/echo`);
    await fill(c, { username: "ana", password: odd });
    await lockAndExport(c);
    const snap = JSON.stringify(await agent.ok("contextSnapshot", { contextId: c }));
    assert.match(snap, /Your password is \[redacted\]/);
    for (const part of ["pa\\", "two", "spaces", "xxxx"]) assert.ok(!snap.includes(part), part);
    await close(c);
    const n = await open(`https://${ID}/echo`);
    await fill(n, { username: "ana", password: "90817263" });
    await lockAndExport(n);
    const numeric = await agent.ok("contextSnapshot", { contextId: n });
    assert.ok(numeric.nodes.some((x) => x.role === "spinbutton"));
    assert.ok(!JSON.stringify(numeric).includes("90817263"));
    await close(n);
    assert.equal(
      scrubTyped("code 481516 or 481 516", new Set(["481 516", "481516"])),
      "code [redacted] or [redacted]",
    );
  });

  test("an identity provider on another domain: its state is kept, and only the site may send the page there", async () => {
    const c = await open(`https://${APP}/buttons`);
    const link = byName(await look(c), "Continue with Other Provider");
    await agent.ok("contextAct", { contextId: c, action: "click", ref: link });
    await shows(c, "Sign in to Acme");
    await fill(c, { username: "ana", password: PASSWORD }, `https://${PROVIDER}`);
    const proof = await prove(c);
    assert.deepEqual([proof.state, proof.origin], ["proved", `https://${APP}`]);
    const lock = { ...SITE, linkedHosts: [PROVIDER] };
    await agent.ok("contextLock", { contextId: c, memberId: randomUUID(), ...lock });
    await signedIn(c, "ana (provider)");
    const { storageState } = await agent.ok("contextExportState", { contextId: c });
    assert.ok(JSON.parse(storageState).cookies.some((k) => k.name === "idp"));
    const direct = await agent.ok("contextNavigate", { contextId: c, url: `https://${PROVIDER}/login` });
    assert.deepEqual(direct.blockedNavigation, { host: PROVIDER });
    for (const odd of [`https://${PROVIDER}/login#x`, `https://${PROVIDER.toUpperCase()}/a^b|c?q='#`]) {
      const nav = await agent.ok("contextNavigate", { contextId: c, url: odd });
      assert.deepEqual(nav.blockedNavigation, { host: PROVIDER }, odd);
    }
    // Nor by a click, nor by reading it when the site itself sends the page there.
    const { nodes } = await agent.ok("contextSnapshot", { contextId: c });
    const click = (name, extra = {}) =>
      agent.ok("contextAct", {
        contextId: c,
        action: "click",
        ref: nodes.find((n) => n.role === "link" && n.name === name).ref,
        ...extra,
      });
    assert.deepEqual((await click("Account")).blockedNavigation, { host: PROVIDER });
    await click("Account later");
    let there = await agent.ok("contextSnapshot", { contextId: c });
    for (let i = 0; i < 20 && there.host !== PROVIDER; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      // No answer while the page is on its way.
      there = (await agent.call("contextSnapshot", { contextId: c })).result ?? there;
    }
    assert.deepEqual([there.host, there.title, there.nodes], [PROVIDER, "", []]);
    // Unless the platform says a sign-in is under way there: then to look, still not to touch.
    const { host, asks } = await agent.ok("contextSignIn", { contextId: c, action: "look" });
    assert.deepEqual([host, asks], [PROVIDER, true]);
    assert.ok(textboxes(await look(c)).length >= 2);
    await agent.ok("contextSnapshot", { contextId: c });
    assert.equal((await agent.call("contextScreenshot", { contextId: c })).error.code, "paused");
    assert.equal(
      (await agent.call("contextAct", { contextId: c, action: "press", key: "Tab" })).error.code,
      "element_gone",
    );
    // Nor another host of the provider's, where its cookies are just as good: the site sends the page there itself.
    const mail = await agent.ok("contextNavigate", { contextId: c, url: `https://${APP}/to-mail` });
    assert.deepEqual([mail.host, mail.title], [PROVIDER_MAIL, ""]);
    const inbox = await agent.ok("contextSnapshot", { contextId: c });
    assert.deepEqual([inbox.title, inbox.nodes], ["", []]);
    // Not to look either, whatever the platform says: nothing there asks for a sign-in.
    assert.deepEqual((await look(c)).nodes, []);
    assert.ok(!JSON.stringify(inbox).includes("Private mail"));
    assert.equal((await agent.call("contextScreenshot", { contextId: c })).error.code, "paused");
    // Nor its files, wherever they end up; the site's own and a plain file elsewhere are the bot's as before.
    await agent.ok("contextNavigate", { contextId: c, url: `https://${APP}/files` });
    const get = async (name) => {
      const files = await agent.ok("contextSnapshot", { contextId: c });
      const ref = files.nodes.find((n) => n.role === "link" && n.name === name)?.ref;
      assert.ok(ref, name);
      const r = await agent.call("contextAct", { contextId: c, action: "click", ref });
      assert.ok(r.ok, `${name}: ${JSON.stringify(r.error)}`);
      return r.result.download?.name ?? null;
    };
    assert.deepEqual(
      [
        await get("Own"),
        await get("Elsewhere"),
        await get("Mailed"),
        await get("Signed"),
        await get("Marked"),
        await get("Linked"),
        await get("Bare"),
      ],
      ["file.csv", "file.csv", null, null, null, "file.csv", null],
    );
    // An embedded page of the provider's is masked, one in a closed shadow root or with an odd tag name too.
    assert.ok((await agent.ok("contextScreenshot", { contextId: c })).masked >= 3);
    // Nor a file one of those embedded pages sends itself to, directly or through a page elsewhere; another service's is.
    assert.deepEqual(await sentFiles(c, "/inside"), ["downloadRefused"]);
    assert.deepEqual(await sentFiles(c, "/inside?viewer"), ["downloadRefused"]);
    assert.deepEqual(await sentFiles(c, "/inside?ad"), ["download"]);
    // The person approved another host: a page that sends the bot on to the provider opens nothing.
    const other = { contextId: c, allowCrossSite: true, crossSiteHost: EVIL };
    const sent = await agent.ok("contextNavigate", { ...other, url: `https://${EVIL}/to-provider` });
    assert.deepEqual(sent.host === PROVIDER ? sent.title : "", "");
    assert.deepEqual(
      (await agent.ok("contextNavigate", { ...other, url: `https://${PROVIDER}/login` })).blockedNavigation,
      {
        host: PROVIDER,
      },
    );
    // That very host: for the visit, and no longer.
    const approved = { ...other, crossSiteHost: PROVIDER, url: `https://${PROVIDER}/login` };
    assert.equal((await agent.ok("contextNavigate", approved)).title, "Acme sign in");
    assert.ok((await agent.ok("contextSnapshot", { contextId: c })).nodes.length > 0);
    await agent.ok("contextNavigate", { contextId: c, url: `https://${APP}/` });
    assert.deepEqual(
      (await agent.ok("contextNavigate", { contextId: c, url: `https://${PROVIDER}/login` }))
        .blockedNavigation,
      { host: PROVIDER },
    );
    await close(c);
    site.expireUser("ana (provider)");
    const renewed = await open(`https://${APP}/sso`, { storageState, memberId: randomUUID(), ...lock });
    await signedIn(renewed, "ana (provider)");
    await close(renewed);
  });

  test("half way through a sign-in at the provider, its other pages stay closed to the bot", async () => {
    const atMail = async (contextId) => {
      for (let i = 0; i < 20 && (await look(contextId)).host !== PROVIDER_MAIL; i += 1)
        await new Promise((r) => setTimeout(r, 200));
      return look(contextId);
    };
    const lock = { ...SITE, linkedHosts: [PROVIDER], memberId: randomUUID() };
    const c = await open(`https://${APP}/sso`, lock);
    // Its form is there to be read, and the person's answer goes in.
    await fill(c, { username: "inbox", password: PASSWORD }, `https://${PROVIDER}`);
    let there = await look(c);
    for (let i = 0; i < 20 && there.host !== PROVIDER_MAIL; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      there = await look(c);
    }
    assert.deepEqual([there.host, there.title, there.nodes], [PROVIDER_MAIL, "", []]);
    await close(c);

    // The first time too, when no lock names a provider yet: the site sends the person there.
    const f = await open(`https://${APP}/buttons`);
    const ways = await card(f, { options: ["Continue with Other Provider"] });
    await choose(f, ways.plan, "o1", `https://${APP}`);
    await fill(f, { username: "inbox", password: PASSWORD }, `https://${PROVIDER}`);
    for (let i = 0; i < 20 && (await look(f)).host !== PROVIDER_MAIL; i += 1)
      await new Promise((r) => setTimeout(r, 200));
    const seen = await look(f);
    assert.deepEqual([seen.host, seen.title, seen.nodes], [PROVIDER_MAIL, "", []]);
    assert.match(seen.text, /next "page"/);
    await close(f);

    // Nor because the bot had opened the provider before.
    const g = await open(`https://${PROVIDER_MAIL}/`);
    await agent.ok("contextNavigate", { contextId: g, url: `https://${APP}/buttons` });
    const again = await card(g, { options: ["Continue with Other Provider"] });
    await choose(g, again.plan, "o1", `https://${APP}`);
    await fill(g, { username: "inbox", password: PASSWORD }, `https://${PROVIDER}`);
    assert.deepEqual((await atMail(g)).nodes, []);
    await close(g);

    // Nor when they only pressed the button by hand, and the next card is the provider's; nor when the bot opened the page
    // again while the first one waited, nor when they touched it on a phone.
    const held = (contextId, at) =>
      agent.ok("contextHold", { contextId, hold: true, reason: "signin", site: siteOf(`https://${at}`) });
    for (const how of ["click", "reopened", "touch"]) {
      const viewport = how === "touch" ? { width: 390, height: 700, mode: "phone" } : undefined;
      const m = await open(`https://${APP}/buttons`, viewport ? { viewport } : {});
      await held(m, APP);
      if (how === "reopened")
        await agent.ok("contextNavigate", { contextId: m, url: `https://${APP}/buttons` });
      await agent.ok("contextTakeover", { contextId: m, active: true });
      for (let y = 20; y < 420; y += 12) {
        const at = { x: 120, y };
        const press =
          how === "touch"
            ? ["start", "end"].map((event) => ({ type: "touch", event, ...at }))
            : ["move", "down", "up"].map((event) => ({ type: "mouse", event, button: "left", ...at }));
        await agent.ok("contextInput", { contextId: m, events: press });
        if (agent.events.some((e) => e.contextId === m && e.host === PROVIDER)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await agent.ok("contextTakeover", { contextId: m, active: false });
      await shows(m, "Password");
      assert.equal((await look(m)).host, PROVIDER);
      await held(m, PROVIDER);
      await fill(m, { username: "inbox", password: PASSWORD }, `https://${PROVIDER}`);
      assert.deepEqual((await atMail(m)).nodes, [], how);
      await close(m);
    }

    // Nobody touched the first page: the bot went on by a link, and that is where the person is asked.
    const w = await open(`https://${APP}/buttons`);
    await held(w, APP);
    const link = byName(await look(w), "Continue with Other Provider");
    await agent.ok("contextAct", { contextId: w, action: "click", ref: link });
    await shows(w, "Password");
    await held(w, PROVIDER);
    await fill(w, { username: "ana", password: "not-that-one" }, `https://${PROVIDER}`);
    await shows(w, "Wrong password. Try again.");
    await close(w);

    // Nor when they did it all by hand, in the live view.
    const h = await open(`https://${APP}/buttons`);
    await agent.ok("contextHold", {
      contextId: h,
      hold: true,
      reason: "signin",
      site: siteOf(`https://${APP}`),
    });
    await agent.ok("contextTakeover", { contextId: h, active: true });
    const key = (k) => ["down", "up"].map((event) => ({ type: "key", event, key: k, code: k }));
    const input = (events) => agent.ok("contextInput", { contextId: h, events });
    await input(key("Enter"));
    await new Promise((r) => setTimeout(r, 1500));
    const typed = (text) => [...key("Tab"), { type: "text", text }];
    await input([...typed("inbox"), ...typed(PASSWORD), ...key("Enter")]);
    await new Promise((r) => setTimeout(r, 1500));
    await agent.ok("contextTakeover", { contextId: h, active: false });
    const mail = await atMail(h);
    assert.deepEqual([mail.host, mail.title, mail.nodes], [PROVIDER_MAIL, "", []]);
    await close(h);
  });

  test("a page of one site where the person signs in to another by hand: it becomes that site's, and no third one's", async () => {
    const c = await open(`https://${APP}/buttons`, { memberId: randomUUID(), ...SITE });
    // An earlier visit they approved is over: it says nothing about this sign-in.
    const earlier = { contextId: c, url: `https://${EVIL}/file`, allowCrossSite: true, crossSiteHost: EVIL };
    await agent.call("contextNavigate", earlier);
    const there = await agent.ok("contextNavigate", {
      contextId: c,
      url: `https://${PROVIDER}/login`,
      allowCrossSite: true,
      crossSiteHost: PROVIDER,
    });
    assert.equal(there.blockedNavigation ?? null, null);
    const other = { memberId: randomUUID(), siteLock: "other-provider.test", siteLockSubdomains: true };
    await agent.ok("contextHold", { contextId: c, hold: true, reason: "signin" });
    // Being there is not signing in there: nobody typed yet.
    assert.equal(
      (await agent.call("contextLock", { contextId: c, ...other, linkedHosts: [] })).error?.code,
      "invalid_request",
    );
    await agent.ok("contextTakeover", { contextId: c, active: true });
    // Nor is moving the pointer over it.
    const moved = { type: "mouse", event: "move", x: 40, y: 40, button: "none" };
    await agent.ok("contextInput", { contextId: c, events: [moved] });
    assert.equal(
      (await agent.call("contextLock", { contextId: c, ...other, linkedHosts: [] })).error?.code,
      "invalid_request",
    );
    await agent.ok("contextInput", { contextId: c, events: [{ type: "text", text: "ana" }] });
    await agent.ok("contextTakeover", { contextId: c, active: false });
    // Wherever they typed: only the site they had approved.
    const third = { contextId: c, ...other, siteLock: EVIL, linkedHosts: [] };
    assert.equal((await agent.call("contextLock", third)).error?.code, "invalid_request");
    await agent.ok("contextLock", { contextId: c, ...other, linkedHosts: [] });
    await close(c);
  });

  test("a provider whose cookies are good under one path only is still the provider", async () => {
    const c = await open(`https://${APP}/sso`);
    await fill(c, { username: "deep", password: PASSWORD }, `https://${PROVIDER}`);
    await agent.ok("contextLock", { contextId: c, memberId: randomUUID(), ...SITE, linkedHosts: [PROVIDER] });
    assert.deepEqual(await sentFiles(c, "/inside"), ["downloadRefused"]);
    await close(c);
  });

  test("no frame leaves while the first answer is written", async () => {
    const c = await open(`https://${ID}/login`);
    await agent.ok("contextFrames", { contextId: c, on: true });
    await new Promise((r) => setTimeout(r, 500));
    const before = agent.frames;
    await fill(c, { username: "code", password: PASSWORD });
    assert.equal(agent.frames, before);
    await close(c);
  });

  test("cookies of sibling hosts, localStorage and IndexedDB survive a killed browser", async (t) => {
    // Its own browser and site: it kills one and makes the other forget everyone.
    const site = await startLoginSite();
    const agent = new NativeAgent({ sitePort: site.port });
    t.after(async () => {
      await agent.close();
      await site.close();
    });
    const c = await open(`https://${ID}/login`, {}, agent);
    await fill(c, { username: "ana", password: PASSWORD }, undefined, agent);
    await lockAndExport(c, SITE, agent);
    await signedIn(c, "ana", agent);
    const storageState = (await agent.ok("contextExportState", { contextId: c, passive: true })).storageState;
    const ua = /UA .*/.exec((await agent.ok("contextSnapshot", { contextId: c })).text)?.[0];
    const parsed = JSON.parse(storageState);
    assert.ok(parsed.cookies.some((k) => k.name === "sid"));
    assert.ok(parsed.origins.some((o) => o.indexedDB?.length > 0));
    await agent.restart();
    // Longer than the short-lived cookie: it alone is gone.
    await new Promise((r) => setTimeout(r, 2_500));
    const again = await open(`https://${APP}/`, { storageState, memberId: randomUUID(), ...SITE }, agent);
    const snap = await signedIn(again, "ana", agent);
    assert.equal(/UA .*/.exec(snap.text)?.[0], ua, "the same browser to the site");
    site.expireAll();
    const expired = await open(`https://${APP}/`, { storageState, memberId: randomUUID(), ...SITE }, agent);
    // An expired session is a sign-in again, on the sibling host.
    assert.equal((await agent.ok("contextSignIn", { contextId: expired, action: "look" })).asks, true);
  });
});

test("a secret is found in what a page sends off, however it was put there", () => {
  const to = "https://other.test/x";
  const latin = (x) => Buffer.from(x, "latin1");
  const secrets = new Set(["Pass word-1é", "482913", "2026", "shop"]);
  const digits = [..."482913"];
  for (const [url, body] of [
    [`${to}?q=${encodeURIComponent("Pass word-1é")}`, null],
    [`${to}/%/${encodeURIComponent("Pass word-1é")}`, null],
    [to, "a=1&data=p%3DPass+word-1%C3%A9"],
    [to, "Pass+word-1%C3%A9="],
    [to, "p=Pass+word-1%E9"],
    [to, latin("p=Pass word-1é\r\n")],
    [to, "p=Pass+word-1%26%23233%3B"],
    // In letters nobody can read here.
    [to, "p=%83p%83X"],
    [to, "code=482+913"],
    [to, "a=4&b=8&token=abc&c=2&d=9&e=1&f=3"],
    [to, "a=48&b=29&c=13"],
    [to, '--x\r\nContent-Disposition: form-data; name="p"\r\n\r\nPass word-1é\r\n--x--'],
    [to, `${digits.map((d, i) => `--x\r\nname="${i}"\r\n\r\n${d}\r\n`).join("")}--x--`],
    [to, digits.map((d, i) => `d${i}=${d}\r\n`).join("")],
    [to, "code=2026"],
    [
      to,
      '--x\r\nContent-Disposition: form-data; name="c"\r\n\r\n2026\r\n--x\r\nname="p"\r\n\r\nshop\r\n--x--',
    ],
    [to, "user=ana\r\ncode=2026\r\nb=1\r\n"],
    [to, '--x\r\nContent-Disposition: form-data; name="shop"\r\n\r\n\r\n--x--'],
    [to, "data=p%3Dshop"],
    [to, "a=2&b=0&c=2&d=6"],
  ])
    assert.equal(takesAway([url], body, secrets), true, `${url} ${body}`);
  assert.equal(takesAway([to, undefined, "p=Pass%20word-1%C3%A9"], null, secrets), true, "what goes along");
  assert.equal(takesAway(["https://my-long-secret.other.test/"], null, new Set(["My-Long-Secret"])), true);
  // On the way back from another company: a short one is in many a longer value.
  for (const [url, body] of [
    [to, null],
    [`${to}?RelayState=ts%3D2026-12-30T10%3A00&s=%E0%A4%A`, "login_hint=ana%40shop.test"],
    [to, `RelayState=${encodeURIComponent("https://www.shop.test/admin")}&n=120261`],
    [to, "a=4&b=8&c=2"],
  ])
    assert.equal(takesAway([url], body, secrets), false, `${url} ${body}`);
  assert.equal(takesAway([`${to}?a=abc`], null, new Set(["abc"])), false);
});

test("a short password with an address's own marks in it is found too, and only when it is whole", () => {
  const to = "https://other.test/x";
  const part = (v) => `--x\r\nContent-Disposition: form-data; name="p"\r\n\r\n${v}\r\n--x--`;
  for (const secret of ["pa:ss1", "a,b12", 'x"y12', "a&b=1", "a#/?1", ":ab1;", "x+y12", "50%41a"]) {
    const secrets = new Set([secret]);
    for (const [url, body] of [
      [`${to}?p=${encodeURIComponent(secret)}&n=1`, null],
      [`${to}/${encodeURIComponent(encodeURIComponent(secret))}`, null],
      [to, `n=1&p=${encodeURIComponent(secret)}`],
      [to, part(secret)],
      [to, `n=1\r\np=${secret}\r\n`],
    ])
      assert.equal(takesAway([url], body, secrets), true, `${secret}: ${url} ${body}`);
    for (const [url, body] of [
      [`${to}?p=z${encodeURIComponent(secret)}z`, null],
      [to, part(`z${secret}z`)],
    ])
      assert.equal(takesAway([url], body, secrets), false, `${secret}: ${url} ${body}`);
  }
  // As lists, addresses and data write it.
  for (const [url, body] of [
    [to, `d=${encodeURIComponent('{"user":"ana","pin":73915}')}`],
    [to, "d=%5B73915%5D"],
    [to, "f%5B73915%5D=1"],
    ["https://ana:73915@other.test/", null],
    [to, "d=ana%7C73915"],
    [to, "d=%3Cp%3E73915%3C%2Fp%3E"],
    [to, "d=%7B%27pin%27%3A%2773915%27%7D"],
  ])
    assert.equal(takesAway([url], body, new Set(["73915"])), true, `${url} ${body}`);
  for (const secret of ['Long"pass"word-1', "Long\\pass/word-1", "Contraseña-1", 'a"b\\1'])
    for (const json of [
      JSON.stringify({ user: "ana", p: secret }),
      JSON.stringify({ p: secret }).replace(
        /[^ -~]/g,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
    ])
      assert.equal(takesAway([to], `d=${encodeURIComponent(json)}`, new Set([secret])), true, json);
  // In letters that can't be read here, a short one too.
  assert.equal(takesAway([to], "p=has%B3o1", new Set(["hasło1"])), true);
  // Once inside a longer value and once whole.
  assert.equal(takesAway([`${to}?a=zpa:ss1z&b=pa:ss1`], null, new Set(["pa:ss1"])), true);
});

test("the addresses that carry a secret after their # are few, and past that every address counts", () => {
  const some = carriers();
  for (let i = 0; i < 199; i++) some.add(`https://other.test/${i}`);
  assert.equal(some.has("https://other.test/7"), true);
  assert.equal(some.has("https://other.test/"), false);
  for (let i = 0; i < 5_000; i++) some.add(`https://other.test/more/${i}`);
  assert.equal(some.has("https://another.test/"), true);
  assert.ok(some.size() <= 201);
  const long = carriers();
  long.add(`https://other.test/${"x".repeat(100_000)}`);
  assert.equal(long.has("https://another.test/"), true);
});
