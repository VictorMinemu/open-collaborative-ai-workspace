import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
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
import {
  type FakeSandboxdServer,
  type Json,
  ok,
  type Res,
  type SandboxStack,
  startFakeSandboxd,
  startSandboxStack,
} from "../../testing-sandbox";

/**
 * ADR-0152 end to end: the API, the real browser agent (`infra/sandbox/browser/agent.mjs`) on a real Chromium, and a
 * local site that signs in for real (password, code, a session kept in cookies + localStorage + IndexedDB, expiry). The
 * browser is killed the way a container restart kills it. Only the Docker layer is not here: a small bridge gives the
 * agent sandboxd's page routes and leaves the rest to the in-memory one.
 *
 * It drives the pinned headless shell of the Work Zone browser's tests, which CI installs by itself. Without it this
 * fails instead of skipping: a skipped proof proves nothing.
 */

const PAGE_OPS: Record<string, string> = {
  open: "contextOpen",
  navigate: "contextNavigate",
  snapshot: "contextSnapshot",
  act: "contextAct",
  screenshot: "contextScreenshot",
  wait: "contextWait",
  "export-state": "contextExportState",
  close: "contextClose",
  hold: "contextHold",
  lock: "contextLock",
  signin: "contextSignIn",
};
const NOT_FOUND = new Set(["no_context"]);

function bridge(agent: () => NativeAgent, inner: FakeSandboxdServer): Promise<Server> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const op = PAGE_OPS[/^\/v1\/browsers\/contexts\/([a-z-]+)$/.exec(req.url ?? "")?.[1] ?? ""];
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (op) {
        const { target: _target, reason: _reason, ...input } = JSON.parse(raw.toString("utf8")) as Json;
        const out = await agent().call(op, input);
        if (!out.ok) {
          send(NOT_FOUND.has(out.error.code) ? 404 : 409, {
            error: { code: out.error.code, message: "refused" },
          });
          return;
        }
        const result = out.result as Json;
        if (op === "contextScreenshot") delete result.maskRects;
        send(
          200,
          op === "contextHold"
            ? { held: input.hold === true }
            : op === "contextLock"
              ? { locked: true }
              : op === "contextOpen"
                ? { contextId: input.contextId }
                : op === "contextClose"
                  ? { closed: true }
                  : result,
        );
        return;
      }
      const up = await fetch(`${inner.url}${req.url}`, {
        method: req.method ?? "GET",
        headers: {
          authorization: req.headers.authorization ?? "",
          "content-type": req.headers["content-type"] ?? "application/json",
        },
        ...(raw.length ? { body: raw } : {}),
      });
      res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await up.arrayBuffer()));
    } catch {
      send(500, { error: { code: "internal", message: "bridge" } });
    }
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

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
  const cardOf = async (contextId: string) =>
    (
      await s.su.query(
        "select card_message_id as id from app.browser_signin_requests where context_id = $1 order by created_at desc limit 1",
        [contextId],
      )
    ).rows[0]?.id as string;
  const path = (id: string) => `/api/v1/browser/sign-in-requests/${id}`;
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

  it("wrong password, right password, wrong code, right code: the card carries each question to the page", async () => {
    const ev = await turn();
    const opened = await ok(bot("open", ev, { url: `https://${ID}/login` }));
    expect(await ok(bot("signin", ev, { reason: "Read the invoices" }))).toMatchObject({ status: "posted" });
    const id = await cardOf(opened.contextId as string);
    let v = await people("GET", path(id));
    expect(v.step).toMatchObject({ kind: "credentials", origin: `https://${ID}` });
    expect(v.step.fields.map((f: Json) => f.label)).toEqual(["Email or username", "Password"]);
    v = await people("POST", path(id), {
      action: "submit",
      stepNo: v.stepNo,
      values: { username: user, password: OLD_PASSWORD },
      save: true,
    });
    expect(v.step).toMatchObject({ kind: "credentials", error: "The password is incorrect." });
    v = await people("POST", path(id), {
      action: "submit",
      stepNo: v.stepNo,
      values: { username: user, password: PASSWORD },
      save: true,
    });
    expect(v.step).toMatchObject({ kind: "code" });
    expect(v.step.hint).toContain("42");
    v = await people("POST", path(id), {
      action: "submit",
      stepNo: v.stepNo,
      values: { code: "zq-wrong-code-5530" },
      save: true,
    });
    expect(v.step).toMatchObject({ kind: "code", error: "That code is not valid. Try again." });
    v = await people("POST", path(id), {
      action: "submit",
      stepNo: v.stepNo,
      values: { code: CODE },
      save: true,
    });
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
    expect(await ok(bot("signin", ev, { reason: "Read the invoices" }))).toMatchObject({ status: "posted" });
    const id = await cardOf(opened.contextId as string);
    const v = await people("GET", path(id));
    expect(v.step).toMatchObject({ kind: "code", error: null });
    expect(
      await people("POST", path(id), {
        action: "submit",
        stepNo: v.stepNo,
        values: { code: CODE },
        save: true,
      }),
    ).toMatchObject({ status: "signed_in" });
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
