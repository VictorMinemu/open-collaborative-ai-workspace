import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { type ModelProxyStack, startModelProxyStack } from "../../testing-model-proxy";
import { invite, pairDevice } from "../../testing-workzone";
import { serverChatgptAccessToken } from "../account-pool";

/**
 * Phase 07.18.1-12 (D-03, D-05, D-07, D-09, PROXY-02, PROXY-04; ADR-0057) on a real PostgreSQL + Redis, the full API,
 * the fake Sign in with ChatGPT issuer and the fake OpenAI Responses upstream: a not-signed-in proxy device's Codex
 * request reaches `https://api.openai.com/v1/responses` (the fake) through the API's model proxy on the organization's
 * server-held ChatGPT account, byte-identical, and streams back in order. The server is the account's only holder and
 * refresher; every misuse is refused in OpenAI's own error envelope before any upstream call.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Text the request bodies carry; it must never reach a log line (D-10). */
const MARKER = "codex-proxy-body-marker-4c1e";
/** Every proxy credential and access token this file saw (scanned against the logs at the end). */
const SEEN: string[] = [];

let stack: ModelProxyStack;
let su: pg.Client;
let victor: TestClient; // admin
let sam: TestClient; // developer, owner of the devices
let orgA = "";

interface Dev {
  device: FakeDevice;
  deviceId: string;
  deviceToken: string;
  projectId: string;
}
let fresh: Dev; // proxy device, neither CLI signed in

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

/** Pair a device for Sam, connect it as a proxy device and announce one project. */
async function connectDevice(name: string, project: string): Promise<Dev> {
  const paired = await pairDevice(stack, sam, name);
  const device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
    accountPool: 1,
    modelProxy: 1,
    claudeLoggedIn: false,
    codexLoggedIn: false,
  });
  device.send({
    type: "projects.sync",
    projects: [{ localId: `lp_${project}`, name: project, gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  const projects = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
  return {
    device,
    deviceId: paired.deviceId,
    deviceToken: paired.token,
    projectId: projects.find((p) => p.name === project)!.id as string,
  };
}

// ---------------------------------------------------------------- server-held ChatGPT accounts (plan 08's routes)

const siwc = () => `${stack.fake.baseUrl}/siwc`;
const siwcStats = async (): Promise<Json> => (await fetch(`${siwc()}/__stats`)).json() as Promise<Json>;
async function scenario(s: Json): Promise<void> {
  const res = await fetch(`${siwc()}/__scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(s),
  });
  expect(res.status).toBe(200);
}

/** Víctor signs a ChatGPT account in for the Work Zone through the server, end to end; its pool account id. */
async function signIn(label: string): Promise<string> {
  const started = await ok(victor.request("POST", "/api/v1/account-pool/chatgpt/server-sign-ins", {}));
  const res = await fetch(started.authorizeUrl as string, { redirect: "manual" });
  const location = res.headers.get("location") ?? "";
  const account = await ok(
    victor.request("POST", "/api/v1/account-pool/chatgpt/server-sign-ins/complete", {
      flowId: started.flowId,
      redirectUrl: location,
      label,
    }),
  );
  return account.id as string;
}

const rowOf = async (id: string) =>
  (await su.query("select * from app.account_pool_accounts where id = $1", [id])).rows[0] as Json | undefined;
const poolAad = (id: string) => `${orgA}:account_pool:${id}`;

/** The account's sealed bundle (test-only, never printed). */
async function bundleOf(id: string): Promise<Json> {
  const row = await rowOf(id);
  const { core } = stack.built;
  const bundle = await core.db.withTenant({ organizationId: orgA, userId: null }, async (tx) =>
    JSON.parse(await core.secrets.revealSealed(tx, row?.secret_id, poolAad(id))),
  );
  SEEN.push(bundle.accessToken, bundle.refreshToken);
  return bundle as Json;
}

/** The account's current access token as the server holds it (no refresh while it is fresh). */
async function accessTokenOf(id: string): Promise<string> {
  const token = await serverChatgptAccessToken(stack.built.core, { organizationId: orgA, accountId: id });
  SEEN.push(token);
  return token;
}

// ---------------------------------------------------------------- Codex sessions and requests

/** Sam starts a Codex session on `dev` and brings it to idle; its id, the proxy JWT and the account of its start frame. */
async function startCodex(dev: Dev = fresh): Promise<{ id: string; jwt: string; accountId: string }> {
  const created = await ok(
    sam.request("POST", "/api/v1/work-sessions", { projectId: dev.projectId, runtime: "codex" }),
  );
  const id = created.id as string;
  const frame = await dev.device.command("session.start", id);
  const account = frame.payload.account as Json;
  expect(account.kind).toBe("proxy");
  expect(account.provider).toBe("chatgpt");
  SEEN.push(account.token as string);
  dev.device.ack(frame.id);
  dev.device.event(id, {
    type: "session.started",
    runtime: "codex",
    runtimeSessionId: `rt-${id}`,
    model: "gpt-6-astra",
    permissionMode: "default",
  });
  dev.device.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => {
    const d = await sam.request("GET", `/api/v1/work-sessions/${id}`);
    return (d.body?.session as { status?: string } | undefined)?.status === "idle";
  });
  return { id, jwt: account.token as string, accountId: account.accountId as string };
}

const proxyUrl = (path: string) => `${stack.baseUrl}/api/v1/model-proxy/openai${path}`;

/** A Responses request body as Codex sends it on the ChatGPT plan route (store false, stream true). */
const responsesBody = (text = `say hello ${MARKER}`) =>
  JSON.stringify({
    model: "gpt-6-astra",
    instructions: "You are Codex.",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
    tools: [],
    tool_choice: "auto",
    parallel_tool_calls: false,
    store: false,
    stream: true,
    include: [],
  });

/** Codex's Responses request under a custom provider (`base_url` = the proxy, `env_key` = the session's JWT). */
const responses = (authorization: string | null, body: string = responsesBody(), extra: Json = {}) =>
  fetch(proxyUrl("/v1/responses"), {
    method: "POST",
    headers: {
      ...(authorization ? { authorization } : {}),
      "content-type": "application/json",
      accept: "text/event-stream",
      originator: "codex_cli_rs",
      version: "0.172.0",
      session_id: "codex-session-1",
      "x-codex-turn-state": "turn-state-1",
      "openai-organization": "org-client",
      "openai-project": "proj-client",
      "chatgpt-account-id": "acct-client",
      cookie: "c=1",
      "x-forwarded-for": "203.0.113.9",
      ...extra,
    },
    body,
  });

/** The SSE event names of a stream body, in order. */
const eventNames = (text: string) =>
  text
    .split("\n")
    .filter((l) => l.startsWith("event: "))
    .map((l) => l.slice("event: ".length));

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

beforeAll(async () => {
  stack = await startModelProxyStack({ env: { LOG_LEVEL: "debug" } });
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
  orgA = setup.organization.id as string;
  ({ client: sam } = await invite(stack, victor, "sam@example.test", "Sam", "developer"));
  fresh = await connectDevice("Fresh Mac", "fresh-repo");
}, 180_000);

afterAll(async () => {
  await fresh?.device.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

/** Every test starts from an empty pool, the default policy, a normal issuer and no fake behaviour. */
beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.account_pool_policies");
  await stack.upstream.reset();
  await scenario({});
});

describe("tracer: a Codex Responses request streams through the proxy on a server-held ChatGPT account (D-07)", () => {
  it("reaches /v1/responses with the server's access token, byte-identical, and streams back in order", async () => {
    const g = await signIn("G");
    const { jwt, accountId } = await startCodex();
    expect(accountId).toBe(g);
    const token = await accessTokenOf(g);
    const body = responsesBody();
    const before = stack.fake.requests("responses").length;

    const res = await responses(`Bearer ${jwt}`, body);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("cache-control")).toContain("no-transform");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("set-cookie")).toBeNull();
    const names = eventNames(await res.text());
    expect(names[0]).toBe("response.created");
    expect(names.at(-1)).toBe("response.completed");
    expect(names).toContain("response.output_text.delta");

    const seen = stack.fake.requests("responses");
    expect(seen.length).toBe(before + 1);
    const upstream = seen.at(-1)!;
    expect(upstream.path).toBe("/v1/responses");
    expect(upstream.query).toBe("");
    expect(upstream.headers.authorization).toBe(`Bearer ${token}`);
    expect(upstream.rawBodySha256).toBe(sha256(body));
    expect(upstream.headers["accept-encoding"]).toBe("identity");
    // Codex's own headers pass; the billing-target, credential, cookie and forwarding headers do not.
    expect(upstream.headers.originator).toBe("codex_cli_rs");
    expect(upstream.headers.version).toBe("0.172.0");
    expect(upstream.headers.session_id).toBe("codex-session-1");
    expect(upstream.headers["x-codex-turn-state"]).toBe("turn-state-1");
    for (const name of [
      "openai-organization",
      "openai-project",
      "chatgpt-account-id",
      "cookie",
      "forwarded",
    ]) {
      expect(upstream.headers[name], name).toBeUndefined();
    }
    expect(Object.keys(upstream.headers).filter((k) => k.startsWith("x-forwarded-"))).toEqual([]);
    // The proxy credential never leaves the API, and the access token never comes back.
    expect(JSON.stringify(upstream.headers)).not.toContain(jwt);
  });

  it("GET /v1/models with the session credential answers the plan catalog; only client_version is forwarded", async () => {
    const g = await signIn("G");
    const { jwt } = await startCodex();
    const token = await accessTokenOf(g);
    const res = await fetch(proxyUrl("/v1/models?client_version=0.172.0&url=http://evil.test"), {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(res.status).toBe(200);
    const catalog = (await res.json()) as Json;
    expect(catalog.models.map((m: Json) => m.slug)).toContain("gpt-6-astra");
    const upstream = stack.fake.requests("models").at(-1)!;
    expect(upstream.path).toBe("/v1/models");
    expect(upstream.query).toBe("?client_version=0.172.0");
    expect(upstream.headers.authorization).toBe(`Bearer ${token}`);
  });

  it("GET /v1/models with the device's catalog credential answers the plan catalog on a usable account", async () => {
    const g = await signIn("G");
    const token = await accessTokenOf(g);
    const catalog = (
      await stack.built.core.identity.signModelProxyToken({
        use: "catalog",
        subject: fresh.deviceId,
        deviceId: fresh.deviceId,
        organizationId: orgA,
        runtime: "codex",
      })
    ).token;
    SEEN.push(catalog);
    const res = await fetch(proxyUrl("/v1/models"), { headers: { authorization: `Bearer ${catalog}` } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).models).toBeDefined();
    const upstream = stack.fake.requests("models").at(-1)!;
    expect(upstream.query).toBe("");
    expect(upstream.headers.authorization).toBe(`Bearer ${token}`);
  });

  it("review pool CR-01: the hub's own Codex catalog credential (account.sources) reads the OpenAI catalog", async () => {
    for (let i = fresh.device.frames.length - 1; i >= 0; i--) {
      if (fresh.device.frames[i]!.type === "account.sources") fresh.device.frames.splice(i, 1);
    }
    const g = await signIn("G");
    const token = await accessTokenOf(g);
    const frame = (await fresh.device.next(
      (f) => f.type === "account.sources" && (f.runtimes as Json).codex?.source === "pool",
    )) as Json;
    const codex = frame.catalogs?.codex?.token as string;
    expect(typeof codex).toBe("string");
    SEEN.push(codex, frame.catalog.token as string);
    expect(await stack.built.core.identity.verifyModelProxyToken(codex)).toMatchObject({
      use: "catalog",
      rt: "codex",
      sub: fresh.deviceId,
      dev: fresh.deviceId,
    });
    // The 07.18.1 field stays the Claude Code credential (an older proxy daemon reads it).
    expect(frame.catalogs["claude-code"].token).toBe(frame.catalog.token);
    const res = await fetch(proxyUrl("/v1/models"), { headers: { authorization: `Bearer ${codex}` } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).models).toBeDefined();
    expect(stack.fake.requests("models").at(-1)!.headers.authorization).toBe(`Bearer ${token}`);
  });

  it("the session keeps its sticky server_chatgpt account on every request (D-09)", async () => {
    const g = await signIn("G");
    const h = await signIn("H");
    const { jwt, accountId } = await startCodex();
    expect(accountId).toBe(g);
    const [tg, th] = [await accessTokenOf(g), await accessTokenOf(h)];
    for (let i = 0; i < 2; i++) {
      const res = await responses(`Bearer ${jwt}`);
      expect(res.status).toBe(200);
      await res.text();
      const auth = stack.fake.requests("responses").at(-1)!.headers.authorization;
      expect(auth).toBe(`Bearer ${tg}`);
      expect(auth).not.toBe(`Bearer ${th}`);
    }
  });
});

// ---------------------------------------------------------------- Task 2: the server is the only refresher (D-03)

/** Re-seals the account's bundle in place with its access token expiring `ms` from now (the refresh window is 5 min). */
async function expireIn(id: string, ms: number): Promise<Json> {
  const row = await rowOf(id);
  const bundle = await bundleOf(id);
  const { core } = stack.built;
  await core.db.withTenant({ organizationId: orgA, userId: null }, (tx) =>
    core.secrets.replaceSealed(
      tx,
      row?.secret_id,
      JSON.stringify({ ...bundle, expiresAt: new Date(Date.now() + ms).toISOString() }),
      poolAad(id),
    ),
  );
  return bundle;
}

/** Kills the account's grant at the issuer (revoked elsewhere): its next refresh answers invalid_grant. */
async function revokeGrant(bundle: Json): Promise<void> {
  const res = await fetch(`${siwc()}/oauth/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: bundle.refreshToken, client_id: bundle.clientId }).toString(),
  });
  expect(res.status).toBe(200);
}

const switchedEvents = async (id: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'work_session.event' and payload->'event'->>'type' = 'account.switched' order by seq",
      [`ws:${id}`],
    )
  ).rows.map((r) => r.payload.event as Json);

const auditOf = async (action: string, sessionId: string) =>
  (
    await su.query(
      "select metadata from app.audit_events where action = $1 and session_id = $2 order by occurred_at, id",
      [action, sessionId],
    )
  ).rows as Array<{ metadata: Json }>;

const poolAccountOf = async (sessionId: string) =>
  (await su.query("select pool_account_id from app.work_sessions where id = $1", [sessionId])).rows[0]
    ?.pool_account_id as string | null;

/** The issuer's `refresh_token_reused` answers when the file started: none may be added (D-03). */
let reusedAtStart = 0;

describe("the server refreshes the ChatGPT token, once, under concurrent proxied requests (D-03, PROXY-02)", () => {
  beforeAll(async () => {
    reusedAtStart = (await siwcStats()).refreshTokenReused as number;
  });

  it("one refresh under two concurrent requests: both 200 on the new access token, no refresh_token_reused", async () => {
    const g = await signIn("G");
    const { jwt } = await startCodex();
    const old = await expireIn(g, 60_000);
    const before = await siwcStats();
    const seenBefore = stack.fake.requests("responses").length;

    const [a, b] = await Promise.all([responses(`Bearer ${jwt}`), responses(`Bearer ${jwt}`)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(eventNames(await a.text()).at(-1)).toBe("response.completed");
    expect(eventNames(await b.text()).at(-1)).toBe("response.completed");

    const after = await siwcStats();
    expect(after.refresh).toBe(before.refresh + 1);
    expect(after.refreshTokenReused).toBe(before.refreshTokenReused);
    const fresh = await bundleOf(g);
    expect(fresh.accessToken).not.toBe(old.accessToken);
    expect(fresh.refreshToken).not.toBe(old.refreshToken);
    const upstream = stack.fake.requests("responses").slice(seenBefore);
    expect(upstream.map((r) => r.headers.authorization)).toEqual([
      `Bearer ${fresh.accessToken}`,
      `Bearer ${fresh.accessToken}`,
    ]);
    expect((await rowOf(g))?.credential_state).toBe("ok");
  });

  it("a dead grant moves the session to another server-held account (switch line and audit) and the request runs on it", async () => {
    const g = await signIn("G");
    const h = await signIn("H");
    const { id, jwt, accountId } = await startCodex();
    expect(accountId).toBe(g);
    const tokenH = await accessTokenOf(h);
    await revokeGrant(await expireIn(g, 60_000));

    const res = await responses(`Bearer ${jwt}`);
    expect(res.status).toBe(200);
    expect(eventNames(await res.text()).at(-1)).toBe("response.completed");
    expect(stack.fake.requests("responses").at(-1)!.headers.authorization).toBe(`Bearer ${tokenH}`);

    expect(await rowOf(g)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "refresh_failed",
    });
    expect(await poolAccountOf(id)).toBe(h);
    expect(await switchedEvents(id)).toEqual([
      { type: "account.switched", fromLabel: "G", toLabel: "H", reason: "unavailable", until: null },
    ]);
    const [audit, ...more] = await auditOf("account_pool.switched", id);
    expect(more).toHaveLength(0);
    expect(audit!.metadata).toMatchObject({ fromAccountId: g, toAccountId: h });
    // The next request stays on H without asking the issuer about G again.
    const refreshes = (await siwcStats()).refresh;
    const again = await responses(`Bearer ${jwt}`);
    expect(again.status).toBe(200);
    await again.text();
    expect(stack.fake.requests("responses").at(-1)!.headers.authorization).toBe(`Bearer ${tokenH}`);
    expect((await siwcStats()).refresh).toBe(refreshes);
  });

  it("a dead grant with no other account answers 429 in OpenAI's envelope with the no-account sentence; G needs a sign-in", async () => {
    const g = await signIn("G");
    const { jwt } = await startCodex();
    await revokeGrant(await expireIn(g, 60_000));
    const before = stack.fake.requests("responses").length;

    const res = await responses(`Bearer ${jwt}`);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: {
        code: "rate_limit_exceeded",
        type: "invalid_request_error",
        message: expect.stringContaining("No account in the pool is ready"),
      },
    });
    expect(stack.fake.requests("responses").length).toBe(before);
    expect(await rowOf(g)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "refresh_failed",
    });
  });

  it("an issuer outage answers 503 upstream_unavailable and changes nothing", async () => {
    const g = await signIn("G");
    const { jwt } = await startCodex();
    await expireIn(g, 60_000);
    const row = await rowOf(g);
    const before = stack.fake.requests("responses").length;
    await scenario({ token_unavailable: true });
    const res = await responses(`Bearer ${jwt}`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as Json).error).toMatchObject({
      code: "upstream_unavailable",
      type: "server_error",
    });
    expect(stack.fake.requests("responses").length).toBe(before);
    expect(await rowOf(g)).toMatchObject({ credential_state: "ok", secret_id: row?.secret_id });
  });

  it("refresh_token_reused never appeared in the issuer's answers during the run", async () => {
    expect((await siwcStats()).refreshTokenReused).toBe(reusedAtStart);
  });
});

// ---------------------------------------------------------------- Task 3: refusals and the path allow list (D-05)

/** A model-proxy JWT signed by the API's own key, bound as the test says (the claims a wrong mint would carry). */
async function sign(input: {
  use?: "session" | "catalog";
  subject: string;
  deviceId?: string;
  organizationId?: string;
  runtime?: "codex" | "claude-code";
}): Promise<string> {
  const { token } = await stack.built.core.identity.signModelProxyToken({
    use: input.use ?? "session",
    subject: input.subject,
    deviceId: input.deviceId ?? fresh.deviceId,
    organizationId: input.organizationId ?? orgA,
    runtime: input.runtime ?? "codex",
  });
  SEEN.push(token);
  return token;
}

/** Every request the fake upstream saw so far, of any kind. */
const upstreamCount = () => stack.fake.requests().length;

/** The answer is OpenAI's invalid_api_key error (what Codex reports as an auth error) and nothing reached upstream. */
async function expectAuthRefusal(res: Response, before: number): Promise<void> {
  expect(res.status).toBe(401);
  expect(res.headers.get("cache-control")).toContain("no-store");
  const json = (await res.json()) as Json;
  expect(json).toEqual({
    error: { code: "invalid_api_key", type: "invalid_request_error", message: expect.any(String) },
  });
  expect(upstreamCount()).toBe(before);
}

describe("refusals before any upstream call: 401 invalid_api_key in OpenAI's envelope (D-05, PROXY-04)", () => {
  it("no credential, a malformed bearer and a device JWT", async () => {
    const before = upstreamCount();
    await expectAuthRefusal(await responses(null), before);
    await expectAuthRefusal(await responses("Bearer not-a-jwt"), before);
    const deviceJwt = await FakeDevice.exchange(stack.baseUrl, fresh.deviceToken);
    const verified = await stack.built.core.identity.verifyDeviceAccessToken(deviceJwt);
    expect(verified?.deviceId === fresh.deviceId && "keyId" in verified && verified.generation === 1).toBe(
      true,
    );
    SEEN.push(deviceJwt, fresh.deviceToken);
    await expectAuthRefusal(await responses(`Bearer ${deviceJwt}`), before);
  });

  it("a valid JWT after its session was stopped", async () => {
    await signIn("G");
    const { id, jwt } = await startCodex();
    const live = await responses(`Bearer ${jwt}`);
    expect(live.status).toBe(200);
    await live.text();
    await ok(sam.request("POST", `/api/v1/work-sessions/${id}/archive`));
    await expectAuthRefusal(await responses(`Bearer ${jwt}`), upstreamCount());
  });

  it("a valid JWT after its device was revoked", async () => {
    await signIn("G");
    const doomed = await connectDevice("Doomed Mac", "doomed-repo");
    try {
      const { jwt } = await startCodex(doomed);
      await ok(victor.request("DELETE", `/api/v1/devices/${doomed.deviceId}`));
      await expectAuthRefusal(await responses(`Bearer ${jwt}`), upstreamCount());
    } finally {
      await doomed.device.close().catch(() => {});
    }
  });

  it("cross-tenant: a JWT of organization B naming organization A's session and device is refused (RLS hides both)", async () => {
    await signIn("G");
    const { id } = await startCodex();
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      orgB,
      `o-${orgB}`,
    ]);
    const crossed = await sign({ subject: id, organizationId: orgB });
    await expectAuthRefusal(await responses(`Bearer ${crossed}`), upstreamCount());
    expect((await su.query("select status from app.work_sessions where id = $1", [id])).rows[0].status).toBe(
      "idle",
    );
  });

  it("a catalog credential on /v1/responses (inference needs a session credential)", async () => {
    await signIn("G");
    const catalog = await sign({ use: "catalog", subject: fresh.deviceId });
    await expectAuthRefusal(await responses(`Bearer ${catalog}`), upstreamCount());
  });

  it("a Claude credential (rt claude-code) on /v1/responses, and a Codex session's JWT on the Anthropic routes", async () => {
    await signIn("G");
    const { id, jwt } = await startCodex();
    const claude = await sign({ subject: id, runtime: "claude-code" });
    const before = upstreamCount();
    await expectAuthRefusal(await responses(`Bearer ${claude}`), before);
    // The mirror: Anthropic's own auth error for a Codex credential, never upstream.
    const res = await fetch(`${stack.baseUrl}/api/v1/model-proxy/anthropic/v1/messages?beta=true`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt}`,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 8, messages: [] }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as Json).error.type).toBe("authentication_error");
    expect(upstreamCount()).toBe(before);
  });

  it("a session on a device's own sign-in slot (device_slot) never uses the proxy, and is never switched by it", async () => {
    await signIn("G");
    const { id, jwt } = await startCodex();
    const slot = randomUUID();
    await su.query(
      "insert into app.account_pool_accounts (id, organization_id, provider, kind, label, device_id, slot_id) values ($1, $2, 'chatgpt', 'device_slot', 'Slot', $3, $4)",
      [slot, orgA, fresh.deviceId, randomUUID()],
    );
    await su.query("update app.work_sessions set pool_account_id = $1 where id = $2", [slot, id]);
    await expectAuthRefusal(await responses(`Bearer ${jwt}`), upstreamCount());
    expect(await poolAccountOf(id)).toBe(slot);
    expect(await switchedEvents(id)).toEqual([]);
  });
});

describe("only /v1/responses and /v1/models are proxied for OpenAI (API coverage)", () => {
  it("the unauthenticated Compose check receives a provider refusal before route dispatch", async () => {
    const before = upstreamCount();
    await expectAuthRefusal(await fetch(proxyUrl("/v1/nope")), before);
  });

  it("other paths and methods answer 404 not_found in OpenAI's envelope and never reach upstream", async () => {
    await signIn("G");
    const { jwt } = await startCodex();
    const before = upstreamCount();
    const cases: Array<[string, string]> = [
      ["POST", "/v1/chat/completions"],
      ["POST", "/v1/files"],
      ["GET", "/v1/files"],
      ["GET", "/v1/realtime"],
      ["GET", "/v1/nope"],
      ["POST", "/v1/realtime"],
      ["GET", "/v1/responses"],
      ["DELETE", "/v1/models"],
      ["POST", "/responses"],
    ];
    for (const [method, path] of cases) {
      const res = await fetch(proxyUrl(path), {
        method,
        headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
        ...(method === "POST" ? { body: responsesBody() } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(((await res.json()) as Json).error, `${method} ${path}`).toMatchObject({ code: "not_found" });
    }
    expect(upstreamCount()).toBe(before);
  });
});

describe("usage: one work_zone row per proxied Codex generation (D-10, PROXY-06; plan 13)", () => {
  it("a Responses stream writes one pool_chatgpt row with response.completed's counts, for the session's owner", async () => {
    const g = await signIn("G");
    const { id, jwt } = await startCodex();
    const res = await responses(`Bearer ${jwt}`);
    expect(res.status).toBe(200);
    const completed = (await res.text())
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice("data: ".length)) as Json)
      .find((e) => e.type === "response.completed")!;
    const usage = completed.response.usage as Json;
    const samId = (await su.query("select created_by from app.work_sessions where id = $1", [id])).rows[0]
      .created_by as string;
    const rowsOf = async () =>
      (
        await su.query(
          "select * from app.ai_usage_records where kind = 'work_zone' and work_session_id = $1",
          [id],
        )
      ).rows;
    await eventually(async () => (await rowsOf()).length === 1, 5_000);
    const rows = await rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      backend: "pool_chatgpt",
      provider: "openai",
      model_id: completed.response.model,
      input_tokens: usage.input_tokens,
      cached_input_tokens: usage.input_tokens_details.cached_tokens,
      output_tokens: usage.output_tokens,
      reasoning_tokens: usage.output_tokens_details.reasoning_tokens,
      estimated: false,
      pool_account_id: g,
      requester_user_id: samId,
    });
    expect(JSON.stringify(rows)).not.toContain(MARKER);
  });
});

describe("no content in logs (D-10)", () => {
  it("no request body, proxy credential or ChatGPT token reached a log line", () => {
    const logs = stack.logs.join("\n");
    expect(logs).not.toContain(MARKER);
    for (const secret of SEEN) expect(logs).not.toContain(secret);
  });
});
