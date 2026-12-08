import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { type AiStack, startAiStack } from "../../testing-ai";
import {
  chatgptServerSignInKey,
  keepAliveServerChatgpt,
  PoolCredentialUnavailableError,
  SERVER_CHATGPT_KEEPALIVE_CRON,
  serverChatgptAccessToken,
  serverChatgptKeepAliveKey,
  serverChatgptKeepAliveTick,
} from "./index";

/**
 * 07.18.1-08 (D-03, D-08, ADR-0055): the organization's server-held ChatGPT accounts. An admin signs a ChatGPT account
 * in once through the server's Sign in with ChatGPT flow (the same OAuth client as a member's own sign-in, ADR-0017);
 * the token bundle is sealed for the organization (`<org>:account_pool:<accountId>`) and listed as a `server_chatgpt`
 * pool account. Real PostgreSQL + Redis and the in-process fake SIWC server; no real OpenAI endpoint is ever reached,
 * and no token, code, verifier or state reaches a response, an audit row, a stream event or a log line.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Res = { status: number; body: Json | null };

let stack: AiStack;
let su: pg.Client;
let victor: TestClient; // admin of org A
let ada: TestClient; // another admin of org A
let sam: TestClient; // member of org A
let eve: TestClient; // admin of org B
let orgA = "";
let orgB = "";
let victorId = "";

const START = "/api/v1/account-pool/chatgpt/server-sign-ins";
const COMPLETE = "/api/v1/account-pool/chatgpt/server-sign-ins/complete";

/** Every secret-shaped value the test saw: none may be persisted, published or logged. */
const seen = {
  codes: [] as string[],
  verifiers: [] as string[],
  states: [] as string[],
  tokens: [] as string[],
};

async function ok(res: Promise<Res>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}
async function fails(res: Promise<Res>, status: number, code?: string): Promise<Json> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  if (code) expect((r.body?.error as Json | undefined)?.code, JSON.stringify(r.body)).toBe(code);
  return r.body as Json;
}

async function joinAs(email: string, name: string, role = "standard") {
  const inv = await ok(victor.request("POST", "/api/v1/invitations", { email, role }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

const siwc = () => `${stack.fake.baseUrl}/siwc`;
async function scenario(s: Json): Promise<void> {
  const res = await fetch(`${siwc()}/__scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(s),
  });
  expect(res.status).toBe(200);
}
const stats = async (): Promise<Json> => (await fetch(`${siwc()}/__stats`)).json() as Promise<Json>;

/** The flow's server-side record (verifier, state and nonce live only there). */
async function flowOf(flowId: string): Promise<Json | null> {
  const raw = await stack.built.core.bus.pub.get(chatgptServerSignInKey(flowId));
  return raw ? (JSON.parse(raw) as Json) : null;
}

/** POST start, then follow the authorize URL like a browser (without following the loopback redirect). */
async function begin(as: TestClient = victor, body: Json = {}) {
  const started = await ok(as.request("POST", START, body));
  const flow = await flowOf(started.flowId);
  if (flow) {
    seen.verifiers.push(flow.verifier);
    seen.states.push(flow.state);
  }
  const res = await fetch(started.authorizeUrl, { redirect: "manual" });
  const location = res.headers.get("location") ?? "";
  const code = location ? new URL(location).searchParams.get("code") : null;
  if (code) seen.codes.push(code);
  return { started, flow, location };
}

const complete = (as: TestClient, body: Json) => as.request("POST", COMPLETE, body);

/** Signs a new server_chatgpt account in end to end as `as`; returns the PoolAccount. */
async function signIn(as: TestClient, label: string): Promise<Json> {
  const { started, location } = await begin(as);
  return ok(complete(as, { flowId: started.flowId, redirectUrl: location, label }));
}

const rowOf = async (id: string) =>
  (await su.query("select * from app.account_pool_accounts where id = $1", [id])).rows[0] as Json | undefined;

/** The account's sealed bundle opened with `aad` (test-only, never printed); null when it does not open. */
async function openWith(org: string, secretId: string, aad: string): Promise<Json | null> {
  const { core } = stack.built;
  try {
    return await core.db.withTenant({ organizationId: org, userId: null }, async (tx) =>
      JSON.parse(await core.secrets.revealSealed(tx, secretId, aad)),
    );
  } catch {
    return null;
  }
}
const poolAad = (org: string, id: string) => `${org}:account_pool:${id}`;
async function bundleOf(id: string, org = orgA): Promise<Json | null> {
  const row = await rowOf(id);
  if (!row?.secret_id) return null;
  const b = await openWith(org, row.secret_id, poolAad(org, id));
  if (b) seen.tokens.push(b.accessToken, b.refreshToken);
  return b;
}

const auditRows = async (actions: string[], org = orgA) =>
  (
    await su.query(
      "select action, resource_id, user_id, metadata from app.audit_events where organization_id = $1 and action = any($2) order by occurred_at, id",
      [org, actions],
    )
  ).rows as Json[];

/** Everything persisted, published or logged that a token, code, verifier or state could leak into. */
async function leakSurface(): Promise<string> {
  const audit = (await su.query("select metadata from app.audit_events")).rows;
  const stream = (await su.query("select payload from app.stream_events")).rows;
  const accounts = (await su.query("select * from app.account_pool_accounts")).rows;
  const jobs = (await su.query("select data from pgboss.job")).rows;
  return JSON.stringify([audit, stream, accounts, jobs]) + stack.logs.join("\n");
}

beforeAll(async () => {
  stack = await startAiStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  const setup = await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgA = setup.organization.id;
  victorId = setup.user.id;
  [sam] = await joinAs("sam@example.test", "Sam Lee");
  [ada] = await joinAs("ada@example.test", "Ada King", "admin");
  let eveId: string;
  [eve, eveId] = await joinAs("eve@example.test", "Eve Black");
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil', $2)", [
    orgB,
    `evil-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [eveId]);
  await su.query("delete from app.org_members where user_id = $1", [eveId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    eveId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [orgB, eveId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, eveId]);
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("an admin connects a ChatGPT account for the Work Zone through the server (D-03, D-08)", () => {
  let accountId = "";

  it("start answers OpenAI's authorize URL with no-store; the verifier, state and nonce stay in Redis, bound to the admin", async () => {
    const before = Date.now();
    const res = await fetch(`${stack.baseUrl}${START}`, {
      method: "POST",
      headers: {
        origin: "http://localhost:3999",
        cookie: victor.cookieHeader,
        "content-type": "application/json",
      },
      body: "{}",
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const started = JSON.parse(text) as Json;
    expect(Object.keys(started).sort()).toEqual(["authorizeUrl", "expiresAt", "flowId"]);
    expect(started.authorizeUrl.startsWith(`${siwc()}/api/accounts/authorize?`)).toBe(true);
    const q = new URL(started.authorizeUrl).searchParams;
    expect(q.get("client_id")).toBe("dynamic_agent_client");
    expect(q.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
    expect(q.get("scope")).toContain("chatgpt.tokens.use.direct");
    expect(q.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(Date.parse(started.expiresAt) - before).toBeGreaterThan(9 * 60_000);
    expect(Date.parse(started.expiresAt) - before).toBeLessThanOrEqual(10 * 60_000 + 1_000);
    const flow = await flowOf(started.flowId);
    expect(flow).toMatchObject({
      organizationId: orgA,
      userId: victorId,
      accountId: null,
      redirectPort: 1455,
    });
    expect(started.authorizeUrl).not.toContain(flow?.verifier);
    const ttl = await stack.built.core.bus.pub.ttl(chatgptServerSignInKey(started.flowId));
    expect(ttl).toBeGreaterThan(590);
    expect(ttl).toBeLessThanOrEqual(600);
  });

  it("complete seals the bundle for the organization and answers a ready server_chatgpt PoolAccount, never a token", async () => {
    const { started, location } = await begin(victor);
    const account = await ok(
      complete(victor, { flowId: started.flowId, redirectUrl: location, label: "Team Plus" }),
    );
    accountId = account.id;
    expect(account).toMatchObject({
      kind: "server_chatgpt",
      provider: "chatgpt",
      label: "Team Plus",
      status: "ready",
      device: null,
      planType: "plus",
      origin: "admin",
      enabled: true,
    });
    expect(account.lastRefreshAt).not.toBeNull();
    expect(Date.parse(account.expiresAt)).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(JSON.stringify(account)).not.toMatch(/fake-(plan|refresh|code)-/);
    expect(await flowOf(started.flowId)).toBeNull();

    const view = await ok(victor.request("GET", "/api/v1/account-pool"));
    expect(view.chatgpt.accounts.map((a: Json) => a.id)).toContain(accountId);
    expect(view.claude.accounts.map((a: Json) => a.id)).not.toContain(accountId);
  });

  it("the row's secret opens with the pool AAD only, holds the issued client id, and the row carries expiry, refresh and plan", async () => {
    const row = await rowOf(accountId);
    expect(row).toMatchObject({ kind: "server_chatgpt", provider: "chatgpt", credential_state: "ok" });
    expect(row?.credential_expires_at).not.toBeNull();
    expect(row?.last_refresh_at).not.toBeNull();
    expect(row?.plan_type).toBe("plus");
    const bundle = await bundleOf(accountId);
    expect(bundle?.accessToken).toMatch(/^fake-plan-/);
    expect(bundle?.refreshToken).toMatch(/^fake-refresh-/);
    expect(bundle?.clientId).toMatch(/^oaiapp_fake_/);
    // Neither a member's AAD nor another account's opens it.
    expect(await openWith(orgA, row?.secret_id, `${orgA}:${victorId}:chatgpt_plan`)).toBeNull();
    expect(await openWith(orgA, row?.secret_id, poolAad(orgA, randomUUID()))).toBeNull();
    const secret = (await su.query("select kind from app.secrets where id = $1", [row?.secret_id])).rows[0];
    expect(secret?.kind).toBe("pool_token");
  });

  it("audits sign_in_started and signed_in with ids, kind and label only", async () => {
    const rows = await auditRows(["account_pool.sign_in_started", "account_pool.signed_in"]);
    const chatgpt = rows.filter((r) => r.metadata?.provider === "chatgpt");
    expect(chatgpt.map((r) => r.action)).toEqual(
      expect.arrayContaining(["account_pool.sign_in_started", "account_pool.signed_in"]),
    );
    const signedIn = chatgpt.find(
      (r) => r.action === "account_pool.signed_in" && r.resource_id === accountId,
    );
    expect(signedIn?.metadata).toEqual({
      provider: "chatgpt",
      kind: "server_chatgpt",
      label: "Team Plus",
      replaced: false,
    });
    expect(signedIn?.user_id).toBe(victorId);
  });

  it("a member without provider.manage is refused on both routes (403)", async () => {
    await fails(sam.request("POST", START, {}), 403);
    await fails(
      sam.request("POST", COMPLETE, { flowId: randomUUID(), redirectUrl: "x", label: "Nope" }),
      403,
    );
  });

  it("another admin's or another organization's flow reads as expired and stays usable by its admin", async () => {
    const { started, location } = await begin(victor);
    const body = { flowId: started.flowId, redirectUrl: location, label: "Second" };
    await fails(complete(ada, body), 400, "sign_in_expired");
    await fails(complete(eve, body), 400, "sign_in_expired");
    expect(await flowOf(started.flowId)).not.toBeNull();
    const account = await ok(complete(victor, body));
    expect(account.kind).toBe("server_chatgpt");
    await ok(victor.request("DELETE", `/api/v1/account-pool/accounts/${account.id}`));
  });

  it("a pasted address with another sign-in's state is refused (state_mismatch) and the flow is used up", async () => {
    const { started, location } = await begin(victor);
    const tampered = new URL(location);
    tampered.searchParams.set("state", "not-this-flows-state");
    await fails(
      complete(victor, { flowId: started.flowId, redirectUrl: tampered.toString(), label: "X" }),
      400,
      "state_mismatch",
    );
    expect(await flowOf(started.flowId)).toBeNull();
  });

  it("an address that is not the loopback redirect keeps the flow (invalid_redirect)", async () => {
    const { started, location } = await begin(victor);
    await fails(
      complete(victor, { flowId: started.flowId, redirectUrl: "https://chatgpt.com/", label: "X" }),
      400,
      "invalid_redirect",
    );
    expect(await flowOf(started.flowId)).not.toBeNull();
    // A cancelled consent, on the same flow: the flow is used up.
    const cancelled = new URL(location);
    cancelled.searchParams.delete("code");
    cancelled.searchParams.set("error", "access_denied");
    await fails(
      complete(victor, { flowId: started.flowId, redirectUrl: cancelled.toString(), label: "X" }),
      400,
      "signin_cancelled",
    );
    expect(await flowOf(started.flowId)).toBeNull();
  });

  it("a new account without a label is refused (label_required) and the flow stays", async () => {
    const { started, location } = await begin(victor);
    await fails(complete(victor, { flowId: started.flowId, redirectUrl: location }), 400, "label_required");
    expect(await flowOf(started.flowId)).not.toBeNull();
  });

  it("an account without plan usage is refused (plan_usage_disabled): nothing stored, the grant revoked at OpenAI", async () => {
    const accountsBefore = (await su.query("select count(*)::int as n from app.account_pool_accounts"))
      .rows[0].n;
    const revokedBefore = (await stats()).revokedRefreshTokens;
    await scenario({ no_plan_scope: true });
    try {
      const { started, location } = await begin(victor);
      await fails(
        complete(victor, { flowId: started.flowId, redirectUrl: location, label: "No plan" }),
        409,
        "plan_usage_disabled",
      );
    } finally {
      await scenario({});
    }
    expect((await su.query("select count(*)::int as n from app.account_pool_accounts")).rows[0].n).toBe(
      accountsBefore,
    );
    expect((await stats()).revokedRefreshTokens).toBe(revokedBefore + 1);
  });

  it("Connect again on an account that needs a sign-in reuses its client, replaces the secret and clears needs_sign_in", async () => {
    const before = await rowOf(accountId);
    const oldBundle = await bundleOf(accountId);
    await su.query(
      "update app.account_pool_accounts set credential_state = 'needs_sign_in', needs_sign_in_reason = 'refresh_failed' where id = $1",
      [accountId],
    );
    const { started, location } = await begin(victor, { accountId });
    expect(new URL(started.authorizeUrl).searchParams.get("client_id")).toBe(oldBundle?.clientId);
    const account = await ok(complete(victor, { flowId: started.flowId, redirectUrl: location }));
    expect(account).toMatchObject({
      id: accountId,
      status: "ready",
      label: "Team Plus",
      needsSignInReason: null,
    });
    const after = await rowOf(accountId);
    expect(after?.credential_state).toBe("ok");
    expect(after?.needs_sign_in_reason).toBeNull();
    const bundle = await bundleOf(accountId);
    expect(bundle?.refreshToken).not.toBe(oldBundle?.refreshToken);
    expect(bundle?.clientId).toBe(oldBundle?.clientId);
    if (after?.secret_id !== before?.secret_id) {
      expect((await su.query("select 1 from app.secrets where id = $1", [before?.secret_id])).rowCount).toBe(
        0,
      );
    }
    const replaced = (await auditRows(["account_pool.signed_in"])).filter((r) => r.resource_id === accountId);
    expect(replaced.at(-1)?.metadata).toMatchObject({ kind: "server_chatgpt", replaced: true });
  });

  it("Connect again refuses an account of another kind (wrong_kind) and an unknown id (account_not_found)", async () => {
    const claude = await ok(
      victor.request("POST", "/api/v1/account-pool/claude/accounts", {
        label: "Claude Max",
        token: ["sk", "ant", "oat01", "Q".repeat(48)].join("-"),
      }),
    );
    await fails(victor.request("POST", START, { accountId: claude.id }), 409, "wrong_kind");
    await fails(victor.request("POST", START, { accountId: randomUUID() }), 404, "account_not_found");
    await ok(victor.request("DELETE", `/api/v1/account-pool/accounts/${claude.id}`));
  });

  it("org B's admin never sees org A's account", async () => {
    const view = await ok(eve.request("GET", "/api/v1/account-pool"));
    expect(view.chatgpt.accounts.map((a: Json) => a.id)).not.toContain(accountId);
    await fails(eve.request("POST", START, { accountId }), 404, "account_not_found");
  });
});

// ---------------------------------------------------------------- Task 2: one serialized refresher (D-03, PROXY-02)

/** Re-seals the account's bundle in place with its access token expiring `ms` from now (the refresh window is 5 min). */
async function expireIn(id: string, ms: number, org = orgA): Promise<void> {
  const row = await rowOf(id);
  const bundle = await bundleOf(id, org);
  if (!row?.secret_id || !bundle) throw new Error("no bundle");
  const { core } = stack.built;
  await core.db.withTenant({ organizationId: org, userId: null }, (tx) =>
    core.secrets.replaceSealed(
      tx,
      row.secret_id,
      JSON.stringify({ ...bundle, expiresAt: new Date(Date.now() + ms).toISOString() }),
      poolAad(org, id),
    ),
  );
}

const tokenFor = (id: string, org = orgA) =>
  serverChatgptAccessToken(stack.built.core, { organizationId: org, accountId: id });

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(PoolCredentialUnavailableError);
    return (err as PoolCredentialUnavailableError).reason;
  }
  throw new Error("expected a PoolCredentialUnavailableError");
}

describe("serverChatgptAccessToken: the server is the only refresher, serialized (D-03, PROXY-02)", () => {
  let id = "";

  beforeAll(async () => {
    id = (await signIn(victor, "Refresh Plus")).id;
  });

  it("a fresh access token (more than 5 minutes left) is returned without a refresh", async () => {
    const before = (await stats()).refresh;
    const bundle = await bundleOf(id);
    expect(await tokenFor(id)).toBe(bundle?.accessToken);
    expect((await stats()).refresh).toBe(before);
  });

  it("two concurrent callers near expiry cause exactly one refresh at the issuer and get the same new token", async () => {
    await expireIn(id, 2 * 60_000);
    const before = await rowOf(id);
    const old = await bundleOf(id);
    const refreshes = (await stats()).refresh;
    const [a, b] = await Promise.all([tokenFor(id), tokenFor(id)]);
    expect(a).toBe(b);
    expect(a).not.toBe(old?.accessToken);
    // One refresh grant: a second one would have presented a rotated token (refresh_token_reused).
    expect((await stats()).refresh).toBe(refreshes + 1);
    const after = await rowOf(id);
    const now = await bundleOf(id);
    expect(now?.accessToken).toBe(a);
    expect(now?.refreshToken).not.toBe(old?.refreshToken);
    expect(now?.clientId).toBe(old?.clientId);
    expect(after?.credential_state).toBe("ok");
    expect(new Date(after?.last_refresh_at).getTime()).toBeGreaterThan(
      new Date(before?.last_refresh_at).getTime(),
    );
    expect(new Date(after?.credential_expires_at).getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(after?.secret_id).not.toBe(before?.secret_id);
    expect((await su.query("select 1 from app.secrets where id = $1", [before?.secret_id])).rowCount).toBe(0);
    // The fresh token is served from the store from now on.
    expect(await tokenFor(id)).toBe(a);
    expect((await stats()).refresh).toBe(refreshes + 1);
  });

  it("org B's tenant finds nothing for org A's account (not_found), and an unknown id is not_found", async () => {
    const refreshes = (await stats()).refresh;
    expect(await refusal(tokenFor(id, orgB))).toBe("not_found");
    expect(await refusal(tokenFor(randomUUID()))).toBe("not_found");
    expect((await stats()).refresh).toBe(refreshes);
  });

  it("an issuer outage throws transient and changes nothing", async () => {
    await expireIn(id, 2 * 60_000);
    const before = await rowOf(id);
    await scenario({ token_unavailable: true });
    try {
      expect(await refusal(tokenFor(id))).toBe("transient");
    } finally {
      await scenario({});
    }
    const after = await rowOf(id);
    expect(after).toMatchObject({
      credential_state: "ok",
      secret_id: before?.secret_id,
      refresh_failures: before?.refresh_failures,
    });
    expect(after?.needs_sign_in_reason).toBeNull();
  });

  it("a dead grant takes the account out of rotation: needs_sign_in (refresh_failed), tokens wiped, audited, admins alerted", async () => {
    await expireIn(id, 2 * 60_000);
    const before = await rowOf(id);
    const bundle = await bundleOf(id);
    // The grant dies at the issuer (revoked elsewhere): the next refresh is invalid_grant.
    await fetch(`${siwc()}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: bundle?.refreshToken ?? "",
        client_id: bundle?.clientId ?? "",
      }).toString(),
    });
    await su.query("delete from app.stream_events where type = 'account_pool.alert'");
    expect(await refusal(tokenFor(id))).toBe("needs_sign_in");
    const after = await rowOf(id);
    expect(after).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "refresh_failed",
    });
    // A live server_chatgpt row keeps its secret id (shape check), but the sealed value holds no token any more.
    expect(after?.secret_id).toBe(before?.secret_id);
    expect(await openWith(orgA, after?.secret_id, poolAad(orgA, id))).toEqual({});
    const limited = (await auditRows(["account_pool.limited"])).filter((r) => r.resource_id === id);
    expect(limited).toHaveLength(1);
    expect(limited[0]?.metadata).toMatchObject({
      provider: "chatgpt",
      kind: "server_chatgpt",
      reason: "auth_failed",
    });
    const alerts = (
      await su.query("select stream_id, payload from app.stream_events where type = 'account_pool.alert'")
    ).rows as Json[];
    expect(alerts.map((a) => a.payload)).toEqual(
      expect.arrayContaining([expect.objectContaining({ accountId: id, reason: "needs_sign_in" })]),
    );
    expect(alerts.length).toBeGreaterThanOrEqual(2); // Víctor and Ada
    const view = await ok(victor.request("GET", "/api/v1/account-pool"));
    expect(view.chatgpt.accounts.find((a: Json) => a.id === id)?.status).toBe("needs_sign_in");
    // Dead stays dead without asking the issuer again.
    const refreshes = (await stats()).refresh;
    expect(await refusal(tokenFor(id))).toBe("needs_sign_in");
    expect((await stats()).refresh).toBe(refreshes);
  });
});

// ---------------------------------------------------------------- Task 3: the server's own keep-alive (ADR-0048)

const KEEPALIVE_JOB = "account_pool.server_chatgpt_keepalive";

describe("the server keeps its ChatGPT pool accounts alive, never with a model call (D-03, ADR-0048)", () => {
  const ids = { dueA: "", freshA: "", dueB: "", freshB: "" };
  const target = (org: string, accountId: string) => ({ organizationId: org, accountId });
  const keepAlive = (org: string, accountId: string) =>
    keepAliveServerChatgpt(stack.built.core, target(org, accountId));
  /** Last refreshed `days` ago, its access token valid for 5 more days (only the idle rule can make it due). */
  const age = (id: string, days: number) =>
    su.query(
      `update app.account_pool_accounts set last_refresh_at = now() - make_interval(days => $2),
         credential_expires_at = now() + interval '5 days' where id = $1`,
      [id, days],
    );
  const queued = async () =>
    (
      await su.query(
        "select data, singleton_key, start_after from pgboss.job where name = $1 and state = 'created' order by created_on",
        [KEEPALIVE_JOB],
      )
    ).rows as Json[];

  beforeAll(async () => {
    // Refreshed tokens live 5 days here, so a refreshed account is not due again the same day.
    await scenario({ expires_in: 5 * 86_400 });
    ids.dueA = (await signIn(victor, "Keep A")).id;
    ids.freshA = (await signIn(victor, "Fresh A")).id;
    ids.dueB = (await signIn(eve, "Keep B")).id;
    ids.freshB = (await signIn(eve, "Fresh B")).id;
    // Every other server_chatgpt account (earlier tests) is not due; the four above decide this block.
    await su.query(
      `update app.account_pool_accounts set last_refresh_at = now(), credential_expires_at = now() + interval '5 days'
        where kind = 'server_chatgpt'`,
    );
    await age(ids.dueA, 4);
    await age(ids.dueB, 4);
    await su.query("delete from pgboss.job where name = $1", [KEEPALIVE_JOB]);
  });

  afterAll(async () => {
    await scenario({});
  });

  it("runs daily at a fixed UTC minute", () => {
    expect(SERVER_CHATGPT_KEEPALIVE_CRON).toBe("37 3 * * *");
  });

  it("the tick enqueues exactly the due accounts of both organizations, one singleton job each, ids only", async () => {
    const result = await serverChatgptKeepAliveTick(stack.built.core);
    expect(result).toMatchObject({ listed: 2, queued: 2 });
    const jobs = await queued();
    expect(jobs.map((j) => j.data.accountId).sort()).toEqual([ids.dueA, ids.dueB].sort());
    for (const j of jobs) {
      expect(Object.keys(j.data).sort()).toEqual(["accountId", "organizationId"]);
      expect(j.singleton_key).toBe(serverChatgptKeepAliveKey(j.data.accountId));
    }
    expect(jobs.find((j) => j.data.accountId === ids.dueA)?.data.organizationId).toBe(orgA);
    expect(jobs.find((j) => j.data.accountId === ids.dueB)?.data.organizationId).toBe(orgB);
    // A repeated tick adds no duplicate.
    expect((await serverChatgptKeepAliveTick(stack.built.core)).queued).toBe(0);
    expect(await queued()).toHaveLength(2);
  });

  it("each job forces one refresh under the lock; a second run the same day refreshes nothing", async () => {
    const refreshes = (await stats()).refresh;
    const before = { a: await rowOf(ids.dueA), b: await rowOf(ids.dueB) };
    const oldA = await bundleOf(ids.dueA);
    await su.query("update pgboss.job set start_after = now() where name = $1", [KEEPALIVE_JOB]);
    expect(await stack.built.core.jobs.drain(KEEPALIVE_JOB)).toBe(2);
    expect((await stats()).refresh).toBe(refreshes + 2);
    for (const [id, prev] of [
      [ids.dueA, before.a],
      [ids.dueB, before.b],
    ] as const) {
      const row = await rowOf(id);
      expect(Date.now() - new Date(row?.last_refresh_at).getTime()).toBeLessThan(60_000);
      expect(row?.secret_id).not.toBe(prev?.secret_id);
      expect(row?.credential_state).toBe("ok");
    }
    expect((await bundleOf(ids.dueA))?.refreshToken).not.toBe(oldA?.refreshToken);
    expect(await bundleOf(ids.dueB, orgB)).not.toBeNull();

    expect(await keepAlive(orgA, ids.dueA)).toBe("fresh");
    expect((await serverChatgptKeepAliveTick(stack.built.core)).listed).toBe(0);
    expect((await stats()).refresh).toBe(refreshes + 2);
  });

  it("an account that is not due is left alone, and a payload naming another organization's account is skipped", async () => {
    const refreshes = (await stats()).refresh;
    expect(await keepAlive(orgA, ids.freshA)).toBe("fresh");
    expect(await keepAlive(orgB, ids.dueA)).toBe("skipped");
    expect(await keepAlive(orgA, ids.dueB)).toBe("skipped");
    expect(await keepAlive(orgA, randomUUID())).toBe("skipped");
    expect((await stats()).refresh).toBe(refreshes);
  });

  it("an outage counts a transient failure and leaves the account for the next tick, logged with ids and codes only", async () => {
    await age(ids.freshA, 4);
    const before = await rowOf(ids.freshA);
    await scenario({ expires_in: 5 * 86_400, token_unavailable: true });
    try {
      expect(await keepAlive(orgA, ids.freshA)).toBe("transient");
    } finally {
      await scenario({ expires_in: 5 * 86_400 });
    }
    const after = await rowOf(ids.freshA);
    expect(after).toMatchObject({ credential_state: "ok", secret_id: before?.secret_id });
    expect(after?.refresh_failures).toBe((before?.refresh_failures ?? 0) + 1);
    expect(stack.logs.some((l) => l.includes(ids.freshA) && l.includes("temporarily_unavailable"))).toBe(
      true,
    );
    // Still due: the next tick lists it again.
    expect((await serverChatgptKeepAliveTick(stack.built.core)).listed).toBeGreaterThanOrEqual(1);
    await su.query("delete from pgboss.job where name = $1", [KEEPALIVE_JOB]);
    // The next success resets the count.
    expect(await keepAlive(orgA, ids.freshA)).toBe("refreshed");
    expect((await rowOf(ids.freshA))?.refresh_failures).toBe(0);
  });

  it("a dead grant during keep-alive takes the account out of rotation and alerts the admins", async () => {
    await age(ids.freshB, 4);
    const bundle = await bundleOf(ids.freshB, orgB);
    await fetch(`${siwc()}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: bundle?.refreshToken ?? "",
        client_id: bundle?.clientId ?? "",
      }).toString(),
    });
    await su.query("delete from app.stream_events where type = 'account_pool.alert'");
    expect(await keepAlive(orgB, ids.freshB)).toBe("needs_sign_in");
    expect(await rowOf(ids.freshB)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "refresh_failed",
    });
    const limited = (await auditRows(["account_pool.limited"], orgB)).filter(
      (r) => r.resource_id === ids.freshB,
    );
    expect(limited).toHaveLength(1);
    const alerts = (await su.query("select payload from app.stream_events where type = 'account_pool.alert'"))
      .rows as Json[];
    expect(alerts.map((a) => a.payload)).toEqual([
      expect.objectContaining({ accountId: ids.freshB, reason: "needs_sign_in" }),
    ]);
    // Out of rotation: no further keep-alive, no listing.
    expect(await keepAlive(orgB, ids.freshB)).toBe("skipped");
    expect(
      (await su.query("select id from app.due_server_chatgpt_accounts(1000, now())")).rows.map((r) => r.id),
    ).not.toContain(ids.freshB);
    // The admins' banner lists it until someone connects it again.
    const banner = await ok(eve.request("GET", "/api/v1/account-pool/alerts"));
    expect(JSON.stringify(banner)).toContain(ids.freshB);
  });
});

// ---------------------------------------------------------------- review pool WR-02: no live grant left behind

/** A refresh of `bundle`'s refresh token straight at the fake issuer: its error code, or null when it still works. */
async function refreshError(bundle: Json | null): Promise<string | null> {
  const res = await fetch(`${siwc()}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: bundle?.refreshToken ?? "",
      client_id: bundle?.clientId ?? "",
      resource: "https://api.openai.com/v1",
    }).toString(),
  });
  const body = (await res.json()) as Json;
  if (res.ok) seen.tokens.push(body.access_token, body.refresh_token);
  return res.ok ? null : (body.error as string);
}

const removeAccount = (id: string) => ok(victor.request("DELETE", `/api/v1/account-pool/accounts/${id}`));
const grantRevocations = async (id: string) =>
  (await auditRows(["account_pool.grant_revoked"])).filter((r) => r.resource_id === id);

describe("removing or reconnecting a server-held account revokes its grant at OpenAI (review pool WR-02)", () => {
  it("Remove revokes the refresh and the access token, then audits it with ids only", async () => {
    const { id } = await signIn(victor, "Leaver Plus");
    const bundle = await bundleOf(id);
    const before = await stats();
    await removeAccount(id);
    const after = await stats();
    expect(after.revokedRefreshTokens).toBe(before.revokedRefreshTokens + 1);
    expect(after.revokedAccessTokens).toBe(before.revokedAccessTokens + 1);
    expect(await refreshError(bundle)).toBe("invalid_grant");
    const rows = await grantRevocations(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.user_id).toBe(victorId);
    expect(rows[0]?.metadata).toEqual({
      provider: "chatgpt",
      kind: "server_chatgpt",
      reason: "removed",
      result: "revoked",
    });
    expect((await rowOf(id))?.removed_at).not.toBeNull();
  });

  it("Connect again revokes the replaced grant and keeps the new one", async () => {
    const { id } = await signIn(victor, "Swap Plus");
    const old = await bundleOf(id);
    const before = await stats();
    const { started, location } = await begin(victor, { accountId: id });
    await ok(complete(victor, { flowId: started.flowId, redirectUrl: location }));
    const after = await stats();
    expect(after.revokedRefreshTokens).toBe(before.revokedRefreshTokens + 1);
    expect(after.revokedAccessTokens).toBe(before.revokedAccessTokens + 1);
    expect(await refreshError(old)).toBe("invalid_grant");
    // The new bundle still refreshes through the server.
    await expireIn(id, 2 * 60_000);
    expect(await tokenFor(id)).toMatch(/^fake-plan-/);
    expect((await grantRevocations(id))[0]?.metadata).toMatchObject({
      reason: "reconnected",
      result: "revoked",
    });
    await removeAccount(id);
  });

  it("a revocation OpenAI refuses never blocks the removal: logged by code, audited failed", async () => {
    const { id } = await signIn(victor, "Outage Plus");
    await bundleOf(id);
    await scenario({ revoke_unavailable: true });
    try {
      await removeAccount(id);
    } finally {
      await scenario({});
    }
    expect((await rowOf(id))?.removed_at).not.toBeNull();
    expect((await grantRevocations(id))[0]?.metadata).toMatchObject({ reason: "removed", result: "failed" });
    expect(stack.logs.some((l) => l.includes(id) && l.includes("revoke_failed"))).toBe(true);
  });

  it("an account whose grant already died (tokens wiped) is removed without calling OpenAI", async () => {
    const { id } = await signIn(victor, "Dead Plus");
    const bundle = await bundleOf(id);
    await refreshError(bundle); // rotates the issued refresh token: the server's copy is now dead
    await expireIn(id, 2 * 60_000);
    expect(await refusal(tokenFor(id))).toBe("needs_sign_in");
    const revokes = (await stats()).revoke;
    await removeAccount(id);
    expect((await stats()).revoke).toBe(revokes);
    expect(await grantRevocations(id)).toEqual([]);
  });
});

describe("a refresh that loses plan usage takes the account out of rotation (review pool WR-03)", () => {
  it("needs_sign_in with reason plan_usage_disabled, admins alerted, and the caller refused", async () => {
    const { id } = await signIn(victor, "Scope Plus");
    await expireIn(id, 2 * 60_000);
    await su.query("delete from app.stream_events where type = 'account_pool.alert'");
    const refreshes = (await stats()).refresh;
    await scenario({ no_plan_scope: true });
    try {
      expect(await refusal(tokenFor(id))).toBe("needs_sign_in");
    } finally {
      await scenario({});
    }
    expect((await stats()).refresh).toBe(refreshes + 1);
    expect(await rowOf(id)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "plan_usage_disabled",
    });
    // The rotated bundle is kept sealed (the grant is live): Connect again replaces it and revokes it.
    expect((await bundleOf(id))?.refreshToken).toMatch(/^fake-refresh-/);
    const alerts = (await su.query("select payload from app.stream_events where type = 'account_pool.alert'"))
      .rows as Json[];
    expect(alerts.map((a) => a.payload)).toEqual(
      expect.arrayContaining([expect.objectContaining({ accountId: id, reason: "needs_sign_in" })]),
    );
    const view = await ok(victor.request("GET", "/api/v1/account-pool"));
    expect(view.chatgpt.accounts.find((a: Json) => a.id === id)).toMatchObject({
      status: "needs_sign_in",
      needsSignInReason: "plan_usage_disabled",
    });
    // Out of rotation: no further refresh at the issuer.
    expect(await refusal(tokenFor(id))).toBe("needs_sign_in");
    expect((await stats()).refresh).toBe(refreshes + 1);
    await removeAccount(id);
  });

  it("a refresh that keeps plan usage leaves the account ready", async () => {
    const { id } = await signIn(victor, "Kept Plus");
    await expireIn(id, 2 * 60_000);
    expect(await tokenFor(id)).toMatch(/^fake-plan-/);
    expect(await rowOf(id)).toMatchObject({ credential_state: "ok", needs_sign_in_reason: null });
    await removeAccount(id);
  });
});

describe("an unreadable sealed bundle takes the account out of rotation (review pool WR-04)", () => {
  /** Re-seals the account's secret in place with `value` under `aad` (a key change, an AAD mismatch, a stray "{}"). */
  async function corrupt(id: string, value: string, aad: string): Promise<void> {
    const row = await rowOf(id);
    const { core } = stack.built;
    await core.db.withTenant({ organizationId: orgA, userId: null }, (tx) =>
      core.secrets.replaceSealed(tx, row?.secret_id, value, aad),
    );
  }

  for (const [what, value, aadOf] of [
    ["holds no token", "{}", (id: string) => poolAad(orgA, id)],
    [
      "does not open (sealed for another account)",
      JSON.stringify({ x: 1 }),
      () => poolAad(orgA, randomUUID()),
    ],
  ] as const) {
    it(`a bundle that ${what}: needs_sign_in (refresh_failed), admins alerted, refused without the issuer`, async () => {
      const { id } = await signIn(victor, `Broken ${what.slice(0, 12)}`);
      await bundleOf(id);
      await corrupt(id, value, aadOf(id));
      await su.query("delete from app.stream_events where type = 'account_pool.alert'");
      const refreshes = (await stats()).refresh;
      expect(await refusal(tokenFor(id))).toBe("needs_sign_in");
      expect((await stats()).refresh).toBe(refreshes);
      expect(await rowOf(id)).toMatchObject({
        credential_state: "needs_sign_in",
        needs_sign_in_reason: "refresh_failed",
      });
      const alerts = (
        await su.query("select payload from app.stream_events where type = 'account_pool.alert'")
      ).rows as Json[];
      expect(alerts.map((a) => a.payload)).toEqual(
        expect.arrayContaining([expect.objectContaining({ accountId: id, reason: "needs_sign_in" })]),
      );
      const limited = (await auditRows(["account_pool.limited"])).filter((r) => r.resource_id === id);
      expect(limited).toHaveLength(1);
      // Out of rotation: the keep-alive skips it from now on.
      expect(await keepAliveServerChatgpt(stack.built.core, { organizationId: orgA, accountId: id })).toBe(
        "skipped",
      );
      await removeAccount(id);
    });
  }

  it("the keep-alive marks an unreadable bundle too (it no longer only logs it)", async () => {
    const { id } = await signIn(victor, "Broken keep");
    await bundleOf(id);
    await corrupt(id, "{}", poolAad(orgA, id));
    await su.query(
      "update app.account_pool_accounts set last_refresh_at = now() - interval '4 days' where id = $1",
      [id],
    );
    expect(await keepAliveServerChatgpt(stack.built.core, { organizationId: orgA, accountId: id })).toBe(
      "needs_sign_in",
    );
    expect(await rowOf(id)).toMatchObject({ credential_state: "needs_sign_in" });
    await removeAccount(id);
  });
});

describe("no secret anywhere", () => {
  it("no token, code, verifier or state is persisted, published, queued or logged", async () => {
    const surface = await leakSurface();
    const values = [...seen.codes, ...seen.verifiers, ...seen.states, ...seen.tokens].filter(Boolean);
    expect(values.length).toBeGreaterThan(5);
    for (const v of values) expect(surface.includes(v), "a secret value leaked").toBe(false);
  });
});
