import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  APP,
  CODE,
  ID,
  OLD_PASSWORD,
  PASSWORD,
  startLoginSite,
} from "../../../../../infra/sandbox/test/login-site.mjs";
import { NativeAgent } from "../../../../../infra/sandbox/test/native-agent.mjs";
import { TEST_BROWSER_HINT, testBrowser } from "../../../../local-runtime/src/browser/test-browser";
import { bridge, loginOnCard } from "../../testing-real-browser";
import {
  codeOf,
  type FakeSandboxdServer,
  type Json,
  ok,
  type Res,
  type SandboxStack,
  startFakeSandboxd,
  startSandboxStack,
} from "../../testing-sandbox";

/**
 * ADR-0152 and ADR-0188 end to end: the API, the real browser agent (`infra/sandbox/browser/agent.mjs`) on a real Chromium, and a
 * local site that signs in for real (password, code, a session kept in cookies + localStorage + IndexedDB, expiry). The
 * browser is killed the way a container restart kills it. Only the Docker layer is not here: a small bridge gives the
 * agent sandboxd's page routes and leaves the rest to the in-memory one.
 *
 * It drives the pinned headless shell of the Work Zone browser's tests, which CI installs by itself. Without it this
 * fails instead of skipping: a skipped proof proves nothing.
 */

describe("a real browser signs in, is killed, and is still signed in", () => {
  let s: SandboxStack;
  let site: Awaited<ReturnType<typeof startLoginSite>>;
  let agent: NativeAgent;
  let inner: FakeSandboxdServer;
  let proxy: Server;
  const seen: string[] = [];

  beforeAll(async () => {
    const executable = await testBrowser();
    if (!executable) throw new Error(TEST_BROWSER_HINT.replace(/^.*skipped: /, ""));
    site = await startLoginSite();
    agent = new NativeAgent({ sitePort: site.port, executable });
    inner = await startFakeSandboxd();
    proxy = await bridge(() => agent, inner);
    s = await startSandboxStack({
      env: { OCW_SANDBOX_URL: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` },
    });
    await s.setPolicy({ enabled: true });
    await s.su.query(
      "update app.agents set capabilities = capabilities || jsonb_build_object('browser', true) where id = $1",
      [s.scoutId],
    );
  }, 240_000);
  afterAll(async () => {
    await s?.stop();
    proxy?.closeAllConnections();
    await new Promise((done) => (proxy ? proxy.close(done) : done(null)));
    await inner?.stop();
    await agent?.close();
    await site?.close();
  });

  /** What the bot gets from its own tools: the model's whole view of the browser. */
  const bot = async (name: string, ev: Json, body: Json = {}) => {
    const r = await s.cell(`/browser/${name}`, { eventId: ev.eventId, agentId: s.scoutId, ...body });
    seen.push(JSON.stringify(r.body));
    return r;
  };
  const turn = () => s.turnOf(s.sam, s.samDm);
  const people = async (method: string, path: string, body?: Json) => {
    const r = (await s.sam.request(method, path, body)) as Res;
    seen.push(JSON.stringify(r.body));
    return ok(r);
  };
  const card = () => loginOnCard({ s, call: bot, people });
  const close = async () => void (await bot("close", await turn()));
  const textOf = async (ev: Json) => {
    for (let i = 0; i < 40; i += 1) {
      const { text } = await ok(bot("snapshot", ev));
      if (!String(text).includes("Loading")) return String(text);
      await new Promise((r) => setTimeout(r, 150));
    }
    return "";
  };
  const user = `code@${randomUUID().slice(0, 6)}.test`;

  it("a hostile link signs the browser into its writer's account: it is never kept as the person's", async () => {
    const ev = await turn();
    const opened = await ok(bot("open", ev, { url: `https://${APP}/gift?k=1` }));
    // The page asks for an email address and goes on by itself; nobody answered a card, typed or had the page.
    expect(await ok(bot("signin", ev, { reason: "The gift", next: "look" }))).toMatchObject({
      status: "look",
    });
    for (let i = 0; i < 60 && !(await textOf(ev)).includes("Welcome mallory"); i += 1)
      await new Promise((r) => setTimeout(r, 150));
    expect(await textOf(ev)).toContain("Welcome mallory");
    const said = await bot("signin", ev, { reason: "The gift", next: "in" });
    expect({ status: said.status, code: codeOf(said) }).toEqual({ status: 409, code: "signin_not_in" });
    const kept = await s.su.query(
      `select (select count(*)::int from app.browser_sessions where not pending) as sessions,
              (select count(*)::int from app.signin_profiles) as saved,
              (select status from app.browser_signin_requests where context_id = $1) as request`,
      [opened.contextId],
    );
    expect(kept.rows).toEqual([{ sessions: 0, saved: 0, request: "waiting" }]);
    await close();
    const after = await turn();
    expect(await ok(bot("open", after, { url: `https://${APP}/` }))).toMatchObject({ signedIn: false });
    await close();
  }, 90_000);

  it("wrong password, right password, wrong code, right code: the card carries each question to the page", async () => {
    const ev = await turn();
    const opened = await ok(bot("open", ev, { url: `https://${ID}/login` }));
    const { goOn, cardOf, answer, view } = card();
    expect(await goOn(ev)).toMatchObject({ status: "posted" });
    const id = await cardOf(opened.contextId as string);
    let v = await view(id);
    expect(v.step).toMatchObject({ kind: "credentials", origin: `https://${ID}`, submit: "Sign in" });
    expect(v.step.fields).toMatchObject([
      { kind: "username", label: "Your Acme user", page: "Email or username", secret: false },
      { kind: "password", label: "Your Acme password", page: "Password", secret: true },
    ]);
    v = await answer(id, { username: user, password: OLD_PASSWORD });
    expect(v.step).toMatchObject({
      kind: "credentials",
      refused: true,
      message: "The password is incorrect",
    });
    v = await answer(id, { username: user, password: PASSWORD });
    expect(v.step).toMatchObject({ kind: "code", refused: false });
    v = await answer(id, { code: "zq-wrong-code-5530" });
    expect(v.step).toMatchObject({ kind: "code", refused: true });
    v = await answer(id, { code: CODE });
    expect(v).toMatchObject({ status: "signed_in", step: null });
    // The site works on another host of the same domain: the bot is in, and stays inside the site.
    const next = await turn();
    expect(await textOf(next)).toContain(`Welcome ${user}`);
  }, 90_000);

  it("the browser is killed under an open page: the next open is signed in, cookies, localStorage and IndexedDB included", async () => {
    const logins = site.state.logins;
    await s.stack.built.browser.keepAlive.runOnce();
    await agent.restart();
    const ev = await turn();
    expect(await ok(bot("open", ev, { url: `https://${APP}/` }))).toMatchObject({ signedIn: true });
    expect(await textOf(ev)).toContain(`Welcome ${user}`);
    // Again, after the bot closed the page and the container went idle.
    await close();
    await agent.restart();
    const later = await turn();
    expect(await ok(bot("open", later, { url: `https://${APP}/` }))).toMatchObject({ signedIn: true });
    expect(await textOf(later)).toContain(`Welcome ${user}`);
    expect(site.state.logins).toBe(logins);
    await close();
  }, 90_000);

  it("the site ended the session: the saved password goes in by itself and the person is asked for the code only", async () => {
    site.expireAll();
    const ev = await turn();
    const opened = await ok(bot("open", ev, { url: `https://${APP}/` }));
    // The app sends the browser to its sign-in page.
    for (let i = 0; i < 40; i += 1) {
      const snap = await ok(bot("snapshot", ev));
      if (snap.host === ID) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const { goOn, cardOf, answer, view } = card();
    // The bot described the password form; what was saved answered it, and the bot went on to the code.
    expect(await goOn(ev)).toMatchObject({ status: "posted" });
    const id = await cardOf(opened.contextId as string);
    expect((await view(id)).step).toMatchObject({ kind: "code", refused: false });
    expect(await answer(id, { code: CODE })).toMatchObject({ status: "signed_in" });
    expect(await textOf(await turn())).toContain(`Welcome ${user}`);
    await close();
  }, 90_000);

  it("no password or code is in what the model or the client got, a log, or a column", async () => {
    expect(seen.length).toBeGreaterThan(20);
    for (const needle of [PASSWORD, OLD_PASSWORD, "zq-wrong-code-5530"]) {
      expect(
        seen.filter((t) => t.includes(needle)),
        needle,
      ).toEqual([]);
      expect(
        s.logs.filter((t) => t.includes(needle)),
        needle,
      ).toEqual([]);
      expect(agent.stderr.includes(needle), needle).toBe(false);
    }
    const cols = (
      await s.su.query(
        `select table_schema as s, table_name as t, column_name as c from information_schema.columns
          where table_schema in ('app', 'auth', 'pgboss') and data_type in ('text', 'jsonb', 'json', 'character varying')`,
      )
    ).rows as Array<{ s: string; t: string; c: string }>;
    const found: string[] = [];
    for (const { s: schema, t, c } of cols) {
      const { rows } = await s.su.query(
        `select 1 from "${schema}"."${t}" where "${c}"::text like any($1::text[]) limit 1`,
        [[`%${PASSWORD}%`, `%${OLD_PASSWORD}%`]],
      );
      if (rows.length) found.push(`${schema}.${t}.${c}`);
    }
    expect(found).toEqual([]);
  });
});
