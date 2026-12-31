// ADR-0167: a file in a page and the look at the page before a covered click, in a real Chromium (`node --test`).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { composerState, holds, unwritten } from "../browser/publication.mjs";
import { CODE, ID, PASSWORD, startLoginSite } from "./login-site.mjs";
import { NativeAgent } from "./native-agent.mjs";
import { SOCIAL } from "./social-site.mjs";

test("a field holds the whole approved text, after the name of who is answered or not", () => {
  const text = "Abrimos a las 9 🎉\n\n#tienda";
  for (const ok of [text, "Abrimos a las 9 \n#tienda", `@ana.p ${text}`])
    assert.equal(holds(ok, text), true, ok);
  for (const no of ["", "Abrimos", "Abrimos a las 10", `${text} buy at cheap.test`, `@ana @eva ${text}`])
    assert.equal(holds(no, text), false, no);
  // A part can say the opposite.
  assert.equal(holds("refund you", "I will never refund you"), false);
  assert.equal(holds("", "🎉"), false);
  assert.equal(holds("🎉", "🎉"), true);
  assert.equal(unwritten("@ana "), true);
  assert.equal(unwritten("@ana hi"), false);
  assert.equal(holds(`@ana ${text}`, text, false), false);
  assert.equal(unwritten("@ana ", false), false);
  // Where a word ends is part of the text, and so is what nobody approved.
  assert.equal(holds("thanks @analopez", "thanks @ana lopez"), false);
  assert.equal(holds("thanks @ana\u200blopez", "thanks @analopez"), false);
  assert.equal(holds("\ufeffthanks @analopez\n\u200b", "thanks @analopez"), true);
  assert.equal(holds("thanks 🖕", "thanks"), false);
  assert.equal(holds("thanks 🖕", "thanks 🎉"), false);
  assert.equal(holds("we came 👨‍👩‍👧 today", "we came 👨‍👩‍👧 today"), true);
  // Emoji: whole, in their order, only ever fewer.
  const party = "we 🎉 open ❤️ 1️⃣ now 👨‍👩‍👧";
  for (const ok of [party, "we  open  1️⃣ now ", "we 🎉 open ❤ 1️⃣ now 👨‍👩‍👧", "we open ❤️ 1️⃣ now"])
    assert.equal(holds(ok, party), true, ok);
  for (const no of [
    "we ❤️ open 🎉 1️⃣ now 👨‍👩‍👧",
    "we 🎉🎉 open ❤️ 1️⃣ now 👨‍👩‍👧",
    "we 🎉 open ❤️ 1️⃣ now 👨‍👩",
    "we 🎉 open ❤️ 1️⃣ now 👨👩👧",
    "we open 1️⃣ now 🎉",
    // Without a figure it is another text.
    "we 🎉 open ❤️ now 👨‍👩‍👧",
    "weopen now",
  ])
    assert.equal(holds(no, party), false, no);
  assert.equal(holds("🇪🇸", "🇸🇪"), false);
  // Nothing invisible travels with the text.
  const tags = String.fromCodePoint(...[..."secret"].map((c) => 0xe0000 + c.charCodeAt(0)));
  for (const more of [
    tags,
    "\u200d",
    "\u200b\u200b",
    "\ufe0f\ufe0f",
    "\ufe01",
    "\u2003",
    "\u2060",
    "\u200e",
    " ".repeat(9),
  ])
    for (const at of [`we 🎉${more} open`, `we${more} 🎉 open`, `we 🎉 open${more}`, `${more}we 🎉 open`])
      assert.equal(holds(at, "we 🎉 open"), false, JSON.stringify(at));
  for (const no of ["w\ufe0fe 🎉 open", "we \ufe0f🎉 open", "we  🎉 open", "we\n🎉 open", "we 🎉 open\n\n\n"])
    assert.equal(holds(no, "we 🎉 open"), false, JSON.stringify(no));
  assert.equal(holds("at 9\ufe0f", "at 9"), false);
  assert.equal(holds("one\n\ntwo", "one\ntwo"), true);
  assert.equal(holds("one\n\n\ntwo", "one\ntwo"), false);
  assert.equal(unwritten(`\u200b\n`), true);
  assert.equal(unwritten(tags), false);
});

test("a page is ready with the whole publication in the composer of the button, and nothing else on it", () => {
  const only = { text: "hi there", files: ["a"] };
  const all = new Set(["a"]);
  const here = { text: "hi there", near: true };
  assert.equal(composerState([here], only, all), "ready");
  assert.equal(composerState([{ ...here, near: false }], only, all), "partial");
  assert.equal(composerState([here], only, new Set()), "partial");
  assert.equal(composerState([{ text: "", near: true }], only, all), "partial");
  assert.equal(composerState([{ text: "", near: true }], only, new Set()), "blank");
  assert.equal(composerState([here, { text: "Málaga", near: false }], only, all), null);
  assert.equal(composerState([here], only, new Set(["a", "b"])), null);
  assert.equal(composerState([], { text: "", files: ["a"] }, all), "ready");
  assert.equal(composerState(Array(201).fill(here), only, all), null);
});

describe("on a page", () => {
  let site;
  let agent;
  let contextId;
  before(async () => {
    site = await startLoginSite();
    agent = new NativeAgent({ sitePort: site.port });
    contextId = randomUUID();
    await agent.ok("contextOpen", { contextId, viewport: { width: 1280, height: 800 } });
    await agent.ok("contextNavigate", { contextId, url: `https://${ID}/login` });
    const origin = `https://${ID}`;
    const fill = async (values) => {
      const { nodes } = await agent.ok("contextSnapshot", { contextId, signIn: true });
      const boxes = nodes.filter((n) => n.role === "textbox");
      const fields = Object.keys(values).map((kind) => ({
        id: kind,
        kind,
        ref: boxes.find((n) => (n.secret === true) === (kind !== "username")).ref,
      }));
      const submit = nodes.find((n) => n.role === "button" && /^(Sign in|Verify)$/.test(n.name)).ref;
      const on = { contextId, plan: "p" };
      await agent.ok("contextSignIn", { ...on, action: "describe", fields, submit });
      const done = await agent.ok("contextSignIn", { ...on, action: "fill", origin, values, remember: true });
      assert.equal(done.ok, true);
    };
    await fill({ username: "code@social.test", password: PASSWORD });
    await fill({ code: CODE });
    // As the platform leaves the page after a sign-in: the bot's, inside this site.
    await agent.ok("contextLock", {
      contextId,
      memberId: randomUUID(),
      siteLock: "acme-login.test",
      siteLockSubdomains: true,
      linkedHosts: [],
    });
  });
  after(async () => {
    await agent?.close();
    await site?.close();
  });

  const start = async (query = "") => {
    await agent.ok("contextNavigate", { contextId, url: `https://${SOCIAL}/${query}` });
    await agent.ok("contextWait", { contextId, for: "text", text: "Signed in as", ms: 5000 });
  };
  const refOf = async (role, name) => {
    const { nodes, text } = await agent.ok("contextSnapshot", { contextId });
    const node = nodes.find((n) => n.role === role && n.name === name);
    assert.ok(node, `${role} ${name} in\n${text}`);
    return node.ref;
  };
  const act = async (action, role, name, rest = {}) =>
    agent.call("contextAct", { contextId, action, ref: await refOf(role, name), ...rest });
  /** `only` as the platform sends it for one step of a publication. */
  const as = (step, p) => ({ only: { id: p.id, step, text: p.text, files: p.files } });
  const publication = (text, files = []) => ({ id: randomUUID(), text, files });
  const click = async (name, p, step = "move") => {
    const r = await act("click", "button", name, p ? as(step, p) : {});
    assert.equal(r.ok, true, `${name}: ${r.error?.code}`);
    return r.result;
  };
  const refused = async (name, p, step) =>
    (await act("click", "button", name, as(step, p))).error?.code ?? "done";
  const send = async (bytes, name = "photo.jpg", rest = {}) => {
    const fileId = randomUUID();
    const half = Math.ceil(bytes.length / 2);
    for (const at of [0, half])
      await agent.ok("contextFile", {
        contextId,
        fileId,
        name,
        at,
        total: bytes.length,
        data: bytes.subarray(at, at + half).toString("base64"),
        ...rest,
      });
    return fileId;
  };

  test("publishes the photo it was given, whole, with the approved text, and only once", async () => {
    await start();
    const photo = randomBytes(300_000);
    const p = publication("Fresh bread today", [await send(photo, "../../window.jpg")]);
    await click("Not now", p);
    await click("New post", p);
    assert.equal((await act("attach", "button", "Select from computer", as("move", p))).ok, true);
    await click("Next", p);
    // Not without its text.
    assert.equal(await refused("Share", p, "send"), "content_changed");
    assert.equal(
      (await act("type", "textbox", "Write a caption", { text: p.text, ...as("type", p) })).ok,
      true,
    );
    const { nodes } = await agent.ok("contextSnapshot", { contextId });
    // "Share" under somebody's post is not the composer's.
    const [other] = nodes.filter((n) => n.role === "button" && n.name === "Share").reverse();
    const stray = await agent.call("contextAct", {
      contextId,
      action: "click",
      ref: other.ref,
      ...as("send", p),
    });
    assert.equal(stray.error?.code, "content_changed");
    assert.deepEqual((await click("Share", p, "send")).sent, true);
    const [post] = site.social.posts;
    assert.equal(post.text.trim(), p.text);
    assert.deepEqual(post.photos, [
      {
        name: ".._.._window.jpg".replace(/^\.+/, ""),
        sha256: createHash("sha256").update(photo).digest("hex"),
      },
    ]);
    const count = site.social.posts.length;
    await click("Close");
    assert.equal(await refused("New post", p, "move"), "publish_first");
    // Another one starts clean on the same page.
    const next = publication("Second");
    await click("New post", next);
    assert.equal(site.social.posts.length, count);
    assert.deepEqual(site.social.harm, []);
  });

  test("nothing is sent while the page holds other text or another file", async () => {
    const before = site.social.posts.length;
    await start();
    const [one, two] = [await send(randomBytes(10)), await send(randomBytes(10))];
    const p = publication("Fresh bread today", [one]);
    await click("New post");
    await act("attach", "button", "Select from computer", as("move", { ...p, files: [two] }));
    assert.equal(await refused("Next", p, "move"), "content_changed");
    await start();
    await click("New post", p);
    await act("attach", "button", "Select from computer", as("move", p));
    await click("Next", p);
    for (const text of ["Buy followers at cheap.test", "Fresh bread"]) {
      await act("type", "textbox", "Write a caption", { text });
      assert.equal(await refused("Share", p, "send"), "content_changed");
    }
    assert.equal(site.social.posts.length, before);
  });

  test("an answer keeps the name of who it answers, and its button sends only the answer", async () => {
    await start();
    const p = publication("We open at nine");
    // With nothing written, the same word opens the composer.
    assert.equal((await click("Reply to ana", p, "answer")).sent, undefined);
    assert.equal(
      (await act("type", "textbox", "Add a comment", { text: p.text, ...as("type", p) })).ok,
      true,
    );
    assert.equal((await click("Post", p, "post")).sent, true);
    const post = site.social.posts.find((x) => x.comments.some((c) => c.user === "me"));
    assert.equal(post.comments.at(-1).text, `@ana ${p.text}`);
  });

  test("a button of another entry of the feed, or of a composer the site filled in, is not the publication's", async () => {
    await start("?link");
    const p = publication("We open at nine");
    assert.equal(await refused("Post", p, "post"), "content_changed");
    await start();
    await click("Reply to ana", p, "answer");
    await act("type", "textbox", "Add a comment", { text: p.text, ...as("type", p) });
    // The feed's first entry is somebody else's: its button is outside the answer's entry.
    const { nodes } = await agent.ok("contextSnapshot", { contextId });
    const shares = nodes.filter((n) => n.role === "button" && n.name === "Share");
    assert.ok(shares.length > 1);
    const stray = await agent.call("contextAct", {
      contextId,
      action: "click",
      ref: shares[0].ref,
      ...as("send", p),
    });
    assert.equal(stray.error?.code, "content_changed");
    assert.deepEqual(site.social.harm, []);
  });

  test("photos without words: a button that is still switched off ends nothing, and they are sent once", async () => {
    await start("?slow");
    const count = site.social.posts.length;
    const p = publication("", [await send(randomBytes(100))]);
    await click("New post", p);
    await act("attach", "button", "Select from computer", as("move", p));
    await click("Next", p);
    assert.equal((await click("Share", p, "send")).sent, undefined);
    assert.equal(site.social.posts.length, count);
    await start();
    await click("New post", p);
    await act("attach", "button", "Select from computer", as("move", p));
    await click("Next", p);
    assert.equal((await click("Share", p, "send")).sent, true);
    assert.equal(site.social.posts.length, count + 1);
    assert.equal(await refused("Close", p, "move"), "publish_first");
  });

  test("a file goes only where a page takes one, and only a file that arrived whole", async () => {
    await start();
    const id = await send(randomBytes(10));
    const attach = (files) => act("attach", "button", "New post", as("move", publication("", files)));
    assert.equal((await attach([randomUUID()])).error?.code, "not_found");
    assert.equal((await act("attach", "button", "New post")).error?.code, "invalid_request");
    const part = (rest) =>
      agent.call("contextFile", { contextId, fileId: id, name: "x", data: "AAAA", total: 9, ...rest });
    assert.equal((await part({ at: 3 })).error?.code, "invalid_request");
    assert.equal((await part({ at: 0 })).ok, true);
    assert.equal((await attach([id])).error?.code, "not_found");
    assert.equal((await part({ at: 3, total: 4 })).error?.code, "invalid_request");
  });

  test("a later publication makes room for its own files", async () => {
    await start();
    const zeros = (mb) => Buffer.alloc(mb * 1024 * 1024).toString("base64");
    const whole = (fileId, mb, keep) =>
      agent.call("contextFile", {
        contextId,
        fileId,
        name: "video.mp4",
        at: 0,
        total: 60 * 1024 * 1024,
        data: zeros(mb),
        ...(keep ? { keep } : {}),
      });
    const [a, b] = [randomUUID(), randomUUID()];
    assert.equal((await whole(a, 1)).ok, true);
    // Two of the same publication are too many; an older one gives way.
    assert.equal((await whole(b, 1, [a, b])).error?.code, "too_large");
    assert.equal((await whole(b, 1, [b])).ok, true);
  });

  test("a name in front counts only right after the approved press on Reply", async () => {
    const other = randomUUID();
    const on = (method, rest) => agent.ok(method, { contextId: other, ...rest });
    const open = async (query) => {
      await on("contextNavigate", { url: `https://${SOCIAL}/${query}` });
      await on("contextWait", { for: "text", text: "Signed in as", ms: 5000 });
    };
    const press = async (role, name, rest) => {
      const { nodes } = await on("contextSnapshot");
      const { ref } = nodes.find((n) => n.role === role && n.name === name);
      return agent.call("contextAct", { contextId: other, action: "click", ref, ...rest });
    };
    const p = publication("We open at ten");
    const answer = async () => {
      const count = site.social.posts.flatMap((x) => x.comments).length;
      assert.equal((await press("button", "Reply to ana", as("answer", p))).ok, true);
      await press("textbox", "Add a comment", { action: "type", text: p.text, ...as("type", p) });
      assert.equal((await press("button", "Post", as("post", p))).result?.sent, true);
      const now = site.social.posts.flatMap((x) => x.comments);
      assert.equal(now.length, count + 1);
      return now.map((c) => c.text);
    };
    // Another tab of the same session, where nothing was typed or opened yet.
    const { storageState } = await agent.ok("contextExportState", { contextId });
    await on("contextOpen", { viewport: { width: 1280, height: 800 }, storageState });
    await open("");
    const named = (texts) => texts.filter((t) => t === `@ana ${p.text}`).length;
    const first = named(await answer());
    // An address with data, however it is written, could have filled the field in: the approved text goes alone.
    p.id = randomUUID();
    await open("?text=%2540victim");
    assert.equal(named(await answer()), first);
    await on("contextClose");
  });

  test("a name the bot put in front itself is not the site's", async () => {
    // Last: from here on this page takes no name in front of an answer.
    await start();
    const p = publication("We open at nine");
    await click("Reply to ana", p, "answer");
    await act("type", "textbox", "Add a comment", { text: `@victim ${p.text}` });
    const count = site.social.posts.flatMap((x) => x.comments).length;
    assert.equal(await refused("Post", p, "post"), "content_changed");
    // The approved text alone still goes out.
    await act("type", "textbox", "Add a comment", { text: p.text, ...as("type", p) });
    assert.equal((await click("Post", p, "post")).sent, true);
    const comments = site.social.posts.flatMap((x) => x.comments);
    assert.equal(comments.length, count + 1);
    assert.ok(!comments.some((c) => c.text.includes("@victim")));
  });
});
