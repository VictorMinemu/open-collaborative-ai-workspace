// ADR-0152: the sign-in reader and writer against a local site in a real Chromium (`node --test`).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { knownFrom, scrubTyped } from "../browser/signin-form.mjs";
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
const read = async (contextId, on = agent) =>
  (await on.ok("contextSignIn", { contextId, action: "read" })).step;
const fill = (contextId, values, origin = `https://${ID}`, on = agent) =>
  on.ok("contextSignIn", { contextId, action: "fill", origin, values, remember: true });
const close = (contextId) => agent.ok("contextClose", { contextId });
const kinds = (step) => step.fields.map((f) => f.kind);
const signedIn = async (contextId, user, on = agent) => {
  for (let i = 0; i < 20; i += 1) {
    const snap = await on.ok("contextSnapshot", { contextId });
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
  test("credentials: a rejected password asks again with the reason, the right one signs in", async () => {
    const c = await open(`https://${ID}/login`);
    const step = await read(c);
    assert.equal(step.kind, "credentials");
    assert.equal(step.origin, `https://${ID}`);
    assert.deepEqual(
      step.fields.map((f) => [f.id, f.label]),
      [
        ["username", "Email or username"],
        ["password", "Password"],
      ],
    );
    const wrong = await fill(c, { username: "ana", password: "nope-nope" });
    assert.equal(wrong.step.kind, "credentials");
    assert.equal(wrong.step.error, "The password is incorrect.");
    const right = await fill(c, { username: "ana", password: PASSWORD });
    assert.equal(right.step.kind, "none");
    // The bot stays out until the platform locked the page to its site.
    assert.equal((await agent.call("contextSnapshot", { contextId: c })).error.code, "paused");
    assert.equal((await agent.call("contextScreenshot", { contextId: c })).error.code, "paused");
    await lockAndExport(c);
    await signedIn(c, "ana");
    await close(c);
  });

  test("identifier first, then the password on the same page, with an error that has no markup", async () => {
    const c = await open(`https://${ID}/first`);
    const first = await read(c);
    assert.deepEqual([first.kind, kinds(first)], ["identifier", ["username"]]);
    const second = await fill(c, { username: "ana" });
    assert.deepEqual([second.step.kind, kinds(second.step)], ["password", ["password"]]);
    const wrong = await fill(c, { password: "nope-nope" });
    assert.deepEqual([wrong.step.kind, wrong.step.error], ["password", "That password is wrong"]);
    assert.equal((await fill(c, { password: PASSWORD })).step.kind, "none");
    await close(c);
  });

  test("a second factor, a rejected code, and six separate boxes", async () => {
    const c = await open(`https://${ID}/login`);
    const code = (await fill(c, { username: "code", password: PASSWORD })).step;
    assert.deepEqual([code.kind, kinds(code)], ["code", ["code"]]);
    assert.match(code.hint, /ending in 42/);
    assert.deepEqual(
      code.options.map((o) => o.label),
      ["Try another way"],
    );
    const wrong = (await fill(c, { code: "000000" })).step;
    assert.deepEqual([wrong.kind, wrong.error], ["code", "That code is not valid. Try again."]);
    assert.equal((await fill(c, { code: "481 516" })).step.kind, "none");
    assert.ok(
      site.state.posts.some((p) => p.trust === "on"),
      "asked to be remembered on this device",
    );
    await close(c);

    const s = await open(`https://${ID}/login`);
    const split = (await fill(s, { username: "split", password: PASSWORD })).step;
    assert.deepEqual([split.kind, split.fields.length], ["code", 1]);
    assert.equal((await fill(s, { code: CODE })).step.kind, "none");
    await close(s);
  });

  test("choosing a method, approving on the phone, and staying signed in", async () => {
    const c = await open(`https://${ID}/login`);
    const choice = (await fill(c, { username: "choose", password: PASSWORD })).step;
    assert.equal(choice.kind, "choice");
    assert.deepEqual(
      choice.options.map((o) => o.label),
      ["Text message to ••• 42", "Use the Acme app"],
    );
    const choose = (o) =>
      agent.ok("contextSignIn", {
        contextId: c,
        action: "choose",
        origin: `https://${ID}`,
        optionId: o.id,
        label: o.label,
      });
    const phone = (await choose(choice.options[1])).step;
    assert.deepEqual([phone.kind, phone.number], ["approval", "42"]);
    site.state.approved = true;
    let now = phone;
    for (let i = 0; i < 30 && now.kind !== "none"; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      now = (await agent.ok("contextSignIn", { contextId: c, action: "check" })).step;
    }
    assert.equal(now.kind, "none");
    await close(c);

    const s = await open(`https://${ID}/login`);
    const stay = (await fill(s, { username: "stay", password: PASSWORD })).step;
    assert.deepEqual(
      [stay.kind, stay.confirm, stay.options.map((o) => o.label)],
      ["choice", true, ["No", "Yes"]],
    );
    await close(s);
  });

  test("no form is not always a way in: a mailed link, a locked account, a page still loading", async () => {
    const next = async (user) => {
      const c = await open(`https://${ID}/login`);
      const { step } = await fill(c, { username: user, password: PASSWORD });
      await close(c);
      return step;
    };
    const mailed = await next("mailed");
    assert.deepEqual([mailed.kind, mailed.error], ["unknown", null]);
    const locked = await next("locked");
    assert.match(locked.error, /has been locked/);
    // A refusal on a page of its own, with only a link back.
    const refused = await next("refused");
    assert.match(refused.error, /Invalid username or password/);
    // Blank for a while, then "Signing you in…", then in.
    const slow = await next("slow");
    assert.deepEqual([slow.kind, slow.error, slow.origin], ["none", null, `https://${APP}`]);
  });

  test("a refusal without a form is told from a small page that is inside", async () => {
    // Not from the front page: signed out, it sends itself to the sign-in and may win over the next address.
    const c = await open(`https://${APP}/words?t=hello`);
    const says = async (t) => {
      await agent.ok("contextNavigate", {
        contextId: c,
        url: `https://${APP}/words?t=${encodeURIComponent(t)}`,
      });
      return (await read(c)).error;
    };
    for (const t of [
      "Invalid username or password.",
      "Login failed. Back to login",
      "Sign in failed",
      "Bad credentials",
      "The password you entered is incorrect.",
      "Your email and password do not match",
      "Contraseña no válida",
      "Usuario o contraseña incorrectos.",
      "This account does not exist.",
      "Hello. Please contact your administrator.",
    ])
      assert.ok(await says(t), t);
    for (const t of [
      "Account: ana. 2 failed jobs",
      "Signed in. Last login failed yesterday",
      "Your code is not valid until June",
      "3 users, 1 build failed",
      "Account overview. Payment failed",
      "Your account has 3 invalid rows",
      "Welcome ana",
    ])
      assert.equal(await says(t), null, t);
    await close(c);
  });

  test("a masked code is a code, and an app's own question is never “stay signed in”", async () => {
    const c = await open(`https://${ID}/login`);
    const code = (await fill(c, { username: "masked", password: PASSWORD })).step;
    assert.deepEqual([code.kind, kinds(code)], ["code", ["code"]]);
    await close(c);
    const d = await open(`https://${ID}/login`);
    const consent = (await fill(d, { username: "consent", password: PASSWORD })).step;
    assert.deepEqual([consent.kind, consent.confirm], ["choice", false]);
    await close(d);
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
      return agent.ok("contextSignIn", { contextId: c, action: "read" });
    };
    assert.equal((await provider()).step.origin, `https://${APP}`, "no sign-in waits: still locked");
    await agent.ok("contextHold", { contextId: c, hold: true, reason: "signin" });
    const there = await provider();
    assert.equal(there.step.origin, `https://${PROVIDER}`);
    await agent.ok("contextInput", { contextId: c, events: [{ type: "text", text: "ana" }] });
    assert.deepEqual((await agent.ok("contextSignIn", { contextId: c, action: "read" })).visited, [PROVIDER]);
    await agent.ok("contextTakeover", { contextId: c, active: false });
    assert.deepEqual(
      (await agent.ok("contextNavigate", { contextId: c, url: `https://${PROVIDER}/login` }))
        .blockedNavigation,
      { host: PROVIDER },
    );
    await close(c);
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

  test("what is not a sign-in, and what a person must finish", async () => {
    const cases = [
      [`https://${APP}/nothing`, null],
      [`https://${ID}/signup`, "unknown"],
      [`https://${EVIL}/frame`, "unknown"],
    ];
    for (const [url, kind] of cases) {
      const c = await open(url);
      if (kind) assert.equal((await read(c)).kind, kind, url);
      await close(c);
    }
    const c = await open(`https://${ID}/login`);
    assert.equal((await fill(c, { username: "captcha", password: PASSWORD })).step.kind, "captcha");
    await close(c);
  });

  test("values go only to the https origin that was shown, never into a frame or a clear-text form", async () => {
    const secret = "Never-Sent-Sentinel";
    const c = await open(`https://${EVIL}/frame`);
    assert.deepEqual(await fill(c, { username: "ana", password: secret }), { ok: false, code: "origin" });
    assert.deepEqual(await fill(c, { username: "ana", password: secret }, `https://${EVIL}`), {
      ok: false,
      code: "changed",
    });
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
    const c = await open(`https://${APP}/sso`);
    const step = await read(c);
    assert.deepEqual([step.kind, step.origin], ["credentials", `https://${PROVIDER}`]);
    assert.equal(
      (await fill(c, { username: "ana", password: PASSWORD }, `https://${PROVIDER}`)).step.kind,
      "none",
    );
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
      there = await agent.ok("contextSnapshot", { contextId: c });
    }
    assert.deepEqual([there.host, there.title, there.nodes], [PROVIDER, "", []]);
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
    assert.equal(
      (await read(expired, agent)).kind,
      "credentials",
      "an expired session is a sign-in again, on the sibling host",
    );
  });
});
