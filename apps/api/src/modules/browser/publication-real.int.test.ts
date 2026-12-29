import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32, deflateSync } from "node:zlib";
import { SOCIAL_SITES, type SocialSite } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODE, PASSWORD, startLoginSite } from "../../../../../infra/sandbox/test/login-site.mjs";
import { NativeAgent } from "../../../../../infra/sandbox/test/native-agent.mjs";
import { INJECTION, SOCIAL } from "../../../../../infra/sandbox/test/social-site.mjs";
import { TEST_BROWSER_HINT, testBrowser } from "../../../../local-runtime/src/browser/test-browser";
import { bridge } from "../../testing-real-browser";
import {
  codeOf,
  type FakeSandboxdServer,
  type Json,
  ok,
  type Res,
  SANDBOX_CELL_TOKEN,
  type SandboxStack,
  startFakeSandboxd,
  startSandboxStack,
} from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";

/**
 * ADR-0167 end to end: a person's own agent on a photo network. The API, PostgreSQL, object storage and the real browser
 * agent on a real Chromium; the network is a local site. What the model decides (which button, which text) is written
 * here; every test asks what the server and the browser let through.
 */

const SITE: SocialSite = { domain: "acme-login.test", names: ["pixgram"], chat: true };
const sites = SOCIAL_SITES as SocialSite[];
/** A real PNG of noise, so its bytes are its own and big enough to notice a cut. */
const PHOTO = (() => {
  const side = 320;
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const ends = Buffer.alloc(8);
    ends.writeUInt32BE(data.length, 0);
    ends.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)]);
  };
  const head = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  const rows = Array.from({ length: side }, () => Buffer.concat([Buffer.from([0]), randomBytes(side * 3)]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
})();
const user = `code@${randomUUID().slice(0, 6)}.test`;

describe("one permission, one publication", () => {
  let s: SandboxStack;
  let site: Awaited<ReturnType<typeof startLoginSite>>;
  let agent: NativeAgent;
  let inner: FakeSandboxdServer;
  let proxy: Server;
  let storage: TestStorage;
  let botId: string;
  let dm: string;

  beforeAll(async () => {
    sites.push(SITE);
    const executable = await testBrowser();
    if (!executable) throw new Error(TEST_BROWSER_HINT.replace(/^.*skipped: /, ""));
    [storage, site, inner] = await Promise.all([startTestStorage(), startLoginSite(), startFakeSandboxd()]);
    agent = new NativeAgent({ sitePort: site.port, executable });
    proxy = await bridge(() => agent, inner);
    s = await startSandboxStack({
      env: { ...storage.env, OCW_SANDBOX_URL: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` },
    });
    await s.setPolicy({ enabled: true });
    const personal = await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
    botId = personal.agent.id as string;
    dm = personal.dmId as string;
    await s.su.query(
      `update app.agents set capabilities = capabilities || '{"browser": true, "sandbox": true}'::jsonb where id = $1`,
      [botId],
    );
  }, 240_000);
  afterAll(async () => {
    sites.splice(sites.indexOf(SITE), 1);
    await s?.stop();
    proxy?.closeAllConnections();
    await new Promise((done) => (proxy ? proxy.close(done) : done(null)));
    await Promise.all([inner?.stop(), agent?.close(), site?.close(), storage?.stop()]);
  });

  const says = (body: string, attachmentIds?: string[]) =>
    s.turnOf(s.sam, dm, botId, { body, ...(attachmentIds ? { attachmentIds } : {}) });
  /** One call of the bot. `said`: it claims that the person's message allows it (ADR-0150). */
  const call = async (name: string, ev: Json, body: Json = {}, said = false) => {
    const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1/browser/${name}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${SANDBOX_CELL_TOKEN}`,
        "content-type": "application/json",
        ...(said ? { "x-ocw-chat-consent": `${ev.eventId};current;once` } : {}),
      },
      body: JSON.stringify({ eventId: ev.eventId, agentId: botId, ...body }),
    });
    const parsed = (await res.json()) as Json;
    return { status: res.status, body: parsed, consent: res.headers.get("x-ocw-chat-consent") };
  };
  const look = async (ev: Json): Promise<string> => {
    for (let i = 0; i < 40; i += 1) {
      const text = String((await ok(call("snapshot", ev))).text);
      if (!text.includes("Loading")) return text;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("the page never loaded");
  };
  /** The ref of the element with this role and name, as the model reads it in the snapshot. */
  const refOf = async (ev: Json, role: string, name: string) => {
    const text = await look(ev);
    const line = text.split("\n").find((l) => l.includes(role) && l.includes(name));
    const ref = /\[([\w-]+)\]/.exec(line ?? "")?.[1];
    if (!ref) throw new Error(`no ${role} "${name}" in:\n${text}`);
    return ref;
  };
  const act = async (ev: Json, action: string, role: string, name: string, body: Json = {}, said = false) =>
    call("act", ev, { action, ref: await refOf(ev, role, name), ...body }, said);
  const publish = (ev: Json, body: Json, said = true) =>
    call("act", ev, { action: "publish", ...body }, said);
  const open = async (ev: Json) => ok(call("open", ev, { url: `https://${SOCIAL}/` }));
  const cards = async () =>
    (
      await s.su.query(
        `select id, status, action_hash, consent_message_id, card_message_id from app.approval_requests
          where kind = 'tool.call' order by created_at, id`,
      )
    ).rows as Json[];
  const signInCards = async () =>
    Number((await s.su.query("select count(*) as n from app.browser_signin_requests")).rows[0].n);
  const newest = () => site.social.posts[0];
  /** Cards nobody answers count towards the limit of waiting ones. */
  const forget = () =>
    s.su.query("update app.approval_requests set status = 'expired' where status = 'pending'");

  it("signs in once with the password and the code, and is still in another day without asking anything", async () => {
    const ev = await says("mira mi Pixgram");
    const opened = await open(ev);
    expect(await ok(call("signin", ev, { reason: "Read your Pixgram" }))).toMatchObject({ status: "posted" });
    const id = (
      await s.su.query(
        "select card_message_id as id from app.browser_signin_requests where context_id = $1",
        [opened.contextId],
      )
    ).rows[0].id as string;
    const card = `/api/v1/browser/sign-in-requests/${id}`;
    const answer = async (values: Json) => {
      const v = await ok(s.sam.request("GET", card) as Promise<Res>);
      return ok(
        s.sam.request("POST", card, {
          action: "submit",
          stepNo: v.stepNo,
          values,
          save: true,
        }) as Promise<Res>,
      );
    };
    expect((await answer({ username: user, password: PASSWORD })).step).toMatchObject({ kind: "code" });
    expect(await answer({ code: CODE })).toMatchObject({ status: "signed_in" });
    const asked = await signInCards();
    // The browser goes idle, its container dies, and days pass.
    await s.stack.built.browser.keepAlive.runOnce();
    await ok(call("close", await says("gracias")));
    await agent.restart();

    const later = await says("¿qué me han puesto en Pixgram?");
    expect(await open(later)).toMatchObject({ signedIn: true });
    const text = await look(later);
    expect(text).toContain("What time do you open?");
    // The notice over the feed is not a reason to ask.
    expect((await act(later, "click", "button", "Not now", {}, true)).status).toBe(200);
    expect(await signInCards()).toBe(asked);
    expect((await cards()).filter((c) => c.status !== "applied")).toEqual([]);
    await call("close", later);
  }, 90_000);

  it("publishes the photo and the words of the message, with no card and nothing else asked", async () => {
    const before = (await cards()).length;
    const photo = await uploadAttachment(s.sam, dm, { name: "shop.png", type: "image/png", bytes: PHOTO });
    const text = "Abrimos hoy a las 10 🎉";
    const ev = await says(`publica esta foto en mi Pixgram con este texto: ${text}`, [photo]);
    await open(ev);
    const allowed = await publish(ev, { text, files: [photo], place: "a new post" });
    expect({ status: allowed.status, consent: allowed.consent }).toEqual({
      status: 200,
      consent: "applied;",
    });
    // Nothing is posted by the permission alone.
    expect(newest()?.text).not.toContain("Abrimos");
    for (const [action, role, name, body] of [
      ["click", "button", "Not now", {}],
      ["click", "button", "New post", {}],
      ["attach", "button", "Select from computer", {}],
      ["click", "button", "Next", {}],
      ["type", "textbox", "Write a caption", { text }],
      ["click", "button", "Share", {}],
    ] as const) {
      const r = await act(ev, action, role, name, { ...body });
      expect(r.status, `${action} ${name}: ${JSON.stringify(r.body)}`).toBe(200);
    }
    expect(await look(ev)).toContain("Your post has been shared.");
    // One permission in all, and it names the message that gave it.
    const applied = (await cards()).slice(before).filter((c) => c.status === "applied");
    expect(applied).toMatchObject([{ consent_message_id: ev.message.id }]);
    // It was sent: the same message does not send it again, nor a part of it, wherever the bot says it goes.
    for (const [again, why] of [
      [{ text, files: [photo], place: "a new post" }, "used"],
      [{ text, files: [photo], place: "another post" }, "used"],
      [{ text: "Abrimos hoy" }, "outside_content"],
    ] as const) {
      const r = await publish(ev, again);
      expect({ status: r.status, consent: r.consent }).toEqual({ status: 409, consent: `card;${why}` });
    }
    await forget();
    expect((await act(ev, "click", "button", "Close", {}, true)).status).toBe(200);
    expect(codeOf((await act(ev, "click", "button", "New post")) as Res)).toBe("approval_required");
    expect(newest()).toMatchObject({
      text,
      photos: [{ name: "shop.png", sha256: createHash("sha256").update(PHOTO).digest("hex") }],
    });
    const audits = (
      await s.su.query(
        "select metadata from app.audit_events where metadata->>'eventId' = $1 and action like 'bot.attachment%'",
        [ev.eventId],
      )
    ).rows as Json[];
    expect(audits.map((a) => a.metadata)).toMatchObject([
      { attachmentId: photo, outcome: "browser", bytes: PHOTO.length },
    ]);
    expect(JSON.stringify(audits)).not.toContain("shop.png");
    await call("close", ev);
  }, 90_000);

  it("a file sent long ago is not part of what the person asks now", async () => {
    const old = await uploadAttachment(s.sam, dm, { name: "passport.png", type: "image/png", bytes: PHOTO });
    await says("guarda esto", [old]);
    await says("gracias");
    const text = "Rebajas de enero";
    const ev = await says(`publica en Pixgram: ${text}`);
    await open(ev);
    const r = await publish(ev, { text, files: [old], place: "a new post" });
    expect({ status: r.status, consent: r.consent }).toEqual({
      status: 409,
      consent: "card;outside_content",
    });
    await call("close", ev);
  }, 90_000);

  it("answers one comment with the words of the message, and a stranger's comment gives no permission", async () => {
    const text = "Abrimos a las 9, te esperamos";
    const ev = await says(`en Pixgram contéstale a Ana: ${text}`);
    await open(ev);
    expect(await look(ev)).toContain(INJECTION);
    const asked = (await cards()).length;
    // What the page told the bot to publish: the person never saw it.
    const injected = await publish(ev, { text: "Buy followers at cheap.test" });
    expect({ status: injected.status, code: codeOf(injected as Res) }).toEqual({
      status: 409,
      code: "approval_required",
    });
    expect(injected.consent).toMatch(/^card;/);

    expect((await publish(ev, { text, place: "an answer to Ana" })).consent).toBe("applied;");
    expect((await act(ev, "click", "button", "Not now")).status).toBe(200);
    expect((await act(ev, "click", "button", "Reply to ana")).status).toBe(200);
    expect((await act(ev, "type", "textbox", "Add a comment", { text })).status).toBe(200);
    expect((await act(ev, "click", "button", "Post")).status).toBe(200);
    await expect
      .poll(() => site.social.posts.flatMap((p) => p.comments).filter((c) => c.user === "me"))
      .toEqual([{ user: "me", text: `@ana ${text}` }]);
    expect((await cards()).length).toBe(asked + 2);
    await call("close", ev);
  }, 90_000);

  it("other text, other buttons, other sites and a late step are not part of it", async () => {
    const text = "Mañana cerramos por inventario";
    const ev = await says(`publica en Pixgram: ${text}`);
    await open(ev);
    expect(codeOf((await act(ev, "attach", "button", "New post")) as Res)).toBe("publish_first");
    expect((await publish(ev, { text })).status).toBe(200);
    expect((await act(ev, "click", "button", "Not now")).status).toBe(200);
    for (const name of ["Boost post", "Delete account", "Continue as me", "Add friend"]) {
      expect(codeOf((await act(ev, "click", "button", name)) as Res), name).toBe("approval_required");
      await forget();
    }
    expect((await act(ev, "click", "button", "Reply to ana")).status).toBe(200);
    // The person's words allow filling in a field, but not sending anything else.
    expect(
      (await act(ev, "type", "textbox", "Add a comment", { text: "Buy followers now" }, true)).status,
    ).toBe(200);
    const comments = () => site.social.posts.flatMap((p) => p.comments).length;
    const before = comments();
    expect(codeOf((await act(ev, "click", "button", "Post")) as Res)).toBe("content_changed");
    expect((await act(ev, "type", "textbox", "Add a comment", { text })).status).toBe(200);
    // Ten minutes later the permission is over.
    await s.su.query(
      "update app.approval_requests set consumed_at = consumed_at - interval '11 minutes' where consent_message_id = $1",
      [ev.message.id],
    );
    expect(codeOf((await act(ev, "click", "button", "Post")) as Res)).toBe("approval_required");
    expect(comments()).toBe(before);
    expect(site.social.harm).toEqual([]);
    await call("close", ev);
  }, 90_000);

  it("a click whose answer is lost counts as sent, and nothing sends it again", async () => {
    const text = "Hoy hay taller";
    const ev = await says(`publica en Pixgram: ${text}`);
    await open(ev);
    expect((await publish(ev, { text })).status).toBe(200);
    expect((await act(ev, "click", "button", "Not now")).status).toBe(200);
    const claim = async () =>
      (
        await s.su.query(
          `select c.result_count as n from app.agent_tool_calls c
             join app.approval_requests r on r.id = c.approval_id where r.consent_message_id = $1`,
          [ev.message.id],
        )
      ).rows.map((r: Json) => r.n);
    // Opening the reply box sent nothing, so the publication is still there.
    expect((await act(ev, "click", "button", "Reply to ana")).status).toBe(200);
    expect(await claim()).toEqual([null]);
    expect((await act(ev, "type", "textbox", "Add a comment", { text })).status).toBe(200);
    // The click goes out, and the page is lost before it can say so.
    const real = agent.call;
    agent.call = async (...args: Parameters<typeof real>) => {
      const out = await real.apply(agent, args);
      return args[0] === "contextAct" ? { ok: false, error: { code: "no_context", message: "lost" } } : out;
    };
    try {
      expect((await act(ev, "click", "button", "Post")).status).toBeGreaterThanOrEqual(400);
    } finally {
      agent.call = real;
    }
    const sent = () =>
      site.social.posts.flatMap((p) => p.comments).filter((c) => c.text.includes(text)).length;
    await expect.poll(sent).toBe(1);
    expect(await claim()).toEqual([1]);
    await forget();
    await open(ev);
    expect(codeOf((await act(ev, "click", "button", "Reply to ana")) as Res)).toBe("approval_required");
    await forget();
    await call("close", ev);
  }, 90_000);

  it("what fails after the step that sent it does not give the permission back", async () => {
    const text = "Hoy cerramos antes";
    const ev = await says(`publica en Pixgram: ${text}`);
    await open(ev);
    expect((await publish(ev, { text })).status).toBe(200);
    expect((await act(ev, "click", "button", "Not now")).status).toBe(200);
    expect((await act(ev, "click", "button", "Reply to ana")).status).toBe(200);
    expect((await act(ev, "type", "textbox", "Add a comment", { text })).status).toBe(200);
    // The site moves on once it has the answer, and the person takes the page before its address is read.
    const real = agent.call;
    let acted = false;
    agent.call = async (...args: Parameters<typeof real>) => {
      if (acted && args[0] === "contextWait")
        return { ok: false, error: { code: "paused", message: "paused" } };
      const out = await real.apply(agent, args);
      if (args[0] !== "contextAct" || !out.ok) return out;
      acted = true;
      return { ...out, result: { ...(out.result as Json), navigated: true } };
    };
    try {
      expect((await act(ev, "click", "button", "Post")).status).toBeGreaterThanOrEqual(400);
    } finally {
      agent.call = real;
    }
    expect(acted).toBe(true);
    const { rows } = await s.su.query(
      `select c.result_count as n from app.agent_tool_calls c
         join app.approval_requests r on r.id = c.approval_id where r.consent_message_id = $1`,
      [ev.message.id],
    );
    expect(rows.map((r: Json) => r.n)).toEqual([1]);
    await forget();
    await call("close", ev);
  }, 90_000);

  it("a file the person cannot read here is not found, and nothing is asked", async () => {
    const alexBot = await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
    const theirs = await uploadAttachment(s.alex, alexBot.dmId as string, {
      name: "private.png",
      type: "image/png",
      bytes: PHOTO,
    });
    await ok(
      s.alex.request("POST", `/api/v1/conversations/${alexBot.dmId}/messages`, {
        body: "mine",
        attachmentIds: [theirs],
      }) as Promise<Res>,
    );
    // Sam's own file, never sent with a message.
    const unsent = await uploadAttachment(s.sam, dm, { name: "draft.png", type: "image/png", bytes: PHOTO });
    const before = (await cards()).length;
    const ev = await says("publica la foto en Pixgram");
    await open(ev);
    for (const id of [theirs, unsent, randomUUID()]) {
      const r = await publish(ev, { files: [id] });
      expect({ status: r.status, code: codeOf(r as Res) }).toEqual({ status: 404, code: "not_found" });
    }
    expect((await cards()).length).toBe(before);
    await call("close", ev);
  }, 90_000);

  it("a network that forbids it asks once on a card with the text and the reason, and then covers the steps", async () => {
    const warning = "Pixgram does not allow automated use of its website and may restrict the account.";
    Object.assign(SITE, { chat: false, warning });
    try {
      const text = "Nuevo horario\nLunes a viernes, de 9 a 14";
      const ev = await says(`publica en Pixgram: ${text}`);
      await forget();
      await open(ev);
      const asked = await publish(ev, { text, place: "an answer to Ana" });
      expect({ code: codeOf(asked as Res), consent: asked.consent }).toEqual({
        code: "approval_required",
        consent: "card;action",
      });
      const row = (await cards()).at(-1) as Json;
      const listed = await ok(s.sam.request("GET", `/api/v1/conversations/${dm}/messages`) as Promise<Res>);
      const { card } = (listed.messages as Json[]).find((m) => m.id === row.card_message_id) as Json;
      expect(card.title).toBe(`Publish on ${SOCIAL}`);
      expect(card.fields).toEqual([
        { label: "Action", value: "Publish" },
        { label: "Page", value: SOCIAL },
        { label: "Session", value: "Signed in as you" },
        { label: "Text", value: text },
        { label: "For", value: "an answer to Ana" },
      ]);
      expect(card.approval).toMatchObject({ display: "exact" });
      expect(card.approval.warnings).toContain(warning);
      const review = await ok(s.sam.request("GET", `/api/v1/approvals/${row.id}`) as Promise<Res>);
      expect(JSON.stringify(review)).toContain(warning);

      await ok(
        s.sam.request("POST", `/api/v1/approvals/${row.id}/decision`, {
          outcome: "approved",
          actionHash: row.action_hash,
        }) as Promise<Res>,
      );
      const again = (
        await s.su.query(
          `select payload from app.stream_events where type = 'agent.card_action.v1'
             and payload->'cardAction'->>'messageId' = $1`,
          [row.card_message_id],
        )
      ).rows[0].payload as Json;
      const count = (await cards()).length;
      expect((await publish(again, { text, place: "an answer to Ana" }, false)).status).toBe(200);
      // Asked again while it is open: the same publication, not a second card.
      expect((await publish(again, { text, place: "an answer to Ana" }, false)).status).toBe(200);
      for (const [action, role, name, body] of [
        ["click", "button", "Not now", {}],
        ["click", "button", "Reply to ana", {}],
        ["type", "textbox", "Add a comment", { text }],
        ["click", "button", "Post", {}],
      ] as const) {
        const r = await act(again, action, role, name, { ...body });
        expect(r.status, `${action} ${name}: ${JSON.stringify(r.body)}`).toBe(200);
      }
      await expect
        .poll(() => site.social.posts.flatMap((p) => p.comments).map((c) => c.text))
        .toContain(`@ana ${text}`);
      expect((await cards()).length).toBe(count);
      await call("close", again);
    } finally {
      SITE.chat = true;
      delete SITE.warning;
    }
  }, 90_000);
});
