import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { invite, pairDevice } from "../../testing-workzone";
import { poolTokenAad } from "../account-pool/tokens";

/**
 * Phase 07.18.1-07 (D-02, D-04, D-05, D-08, D-09, D-11; ADR-0057) on a real PostgreSQL + Redis and the full API: a
 * device that announced the model proxy starts pool sessions holding only a per-session model-proxy JWT, minted for the
 * frame actually sent and never stored; every device without the announcement keeps the exact 07.18 frames.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("A");
const TB = setupToken("B");
const TOKENS = [TA, TB];
/** Every proxy credential a device received in this file (scanned against storage and logs at the end). */
const SEEN_JWTS: string[] = [];

let stack: TestStack;
const logs: string[] = [];
let su: pg.Client;
let victor: TestClient; // admin
let sam: TestClient; // developer, owner of the devices

interface Dev {
  device: FakeDevice;
  deviceId: string;
  projectId: string;
}
let proxy: Dev; // accountPool + modelProxy, neither CLI signed in (a fresh Mac on 07.18.1)
let proxySigned: Dev; // accountPool + modelProxy, Claude signed in on the device (the fallback)
let poolOnly: Dev; // accountPool only (a 07.18 daemon), Claude signed in, Codex not
let old: Dev; // neither capability (a pre-07.18 daemon)

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

/** Pair a device for Sam, connect it with `opts` and announce one project. */
async function connectDevice(
  name: string,
  project: string,
  opts: Parameters<typeof FakeDevice.connect>[3],
): Promise<Dev> {
  const paired = await pairDevice(stack, sam, name);
  const device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, opts);
  device.send({
    type: "projects.sync",
    projects: [{ localId: `lp_${project}`, name: project, gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  const projects = (await ok(sam.request("GET", "/api/v1/projects"))).projects as Json[];
  return { device, deviceId: paired.deviceId, projectId: projects.find((p) => p.name === project)!.id };
}

const addToken = async (label: string, token: string) =>
  (await ok(victor.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

/** Sam starts a session on `dev` over HTTP; the raw answer (status and body). */
const startOn = (dev: Dev, body: Json = {}) =>
  sam.request("POST", "/api/v1/work-sessions", { projectId: dev.projectId, runtime: "claude-code", ...body });

const sessionOf = async (id: string) =>
  (await ok(sam.request("GET", `/api/v1/work-sessions/${id}`))).session as Json;

const storedCommands = async (sessionId: string, kind: string) =>
  (
    await su.query(
      "select payload, payload::text as text from app.device_commands where work_session_id = $1 and kind = $2 order by created_at",
      [sessionId, kind],
    )
  ).rows as Array<{ payload: Json; text: string }>;

/** The proxy credential of a received frame, checked against the identity service; remembered for the final scan. */
async function proxyClaims(account: Json) {
  expect(typeof account.token).toBe("string");
  SEEN_JWTS.push(account.token as string);
  const claims = await stack.built.core.identity.verifyModelProxyToken(account.token as string);
  expect(claims).not.toBeNull();
  return claims!;
}

beforeAll(async () => {
  stack = await startTestStack({
    env: { LOG_LEVEL: "info" },
    logStream: { write: (line: string) => void logs.push(line) },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  ({ client: sam } = await invite(stack, victor, "sam@example.test", "Sam", "developer"));
  proxy = await connectDevice("Proxy Mac", "proxy-repo", {
    accountPool: 1,
    modelProxy: 1,
    claudeLoggedIn: false,
    codexLoggedIn: false,
  });
  proxySigned = await connectDevice("Signed Mac", "signed-repo", {
    accountPool: 1,
    modelProxy: 1,
    claudeLoggedIn: true,
  });
  poolOnly = await connectDevice("Pool Mac", "pool-repo", { accountPool: 1, codexLoggedIn: false });
  old = await connectDevice("Old Mac", "old-repo", {});
}, 180_000);

afterAll(async () => {
  for (const d of [proxy, proxySigned, poolOnly, old]) await d?.device.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

/** Every test starts from an empty pool with the default policy. */
beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.account_pool_policies");
});

describe("tracer: a not-signed-in proxy device starts Claude on the pool (D-02, D-04)", () => {
  it("stores devices.model_proxy_version from the hello", async () => {
    const r = await su.query("select model_proxy_version from app.devices where id = $1", [proxy.deviceId]);
    expect(r.rows[0].model_proxy_version).toBe(1);
  });

  it("the start frame carries a proxy credential for that session; never the setup-token, never stored", async () => {
    const a = await addToken("A", TA);
    const before = Date.now();
    const session = await ok(startOn(proxy));
    const id = session.id as string;
    const frame = await proxy.device.command("session.start", id);
    const account = frame.payload.account as Json;
    expect(account).toEqual({
      kind: "proxy",
      accountId: a,
      label: "A",
      provider: "claude",
      token: expect.any(String),
      expiresAt: expect.any(String),
    });
    expect(JSON.stringify(frame)).not.toContain(TA);

    const claims = await proxyClaims(account);
    expect(claims).toMatchObject({
      use: "session",
      sub: id,
      dev: proxy.deviceId,
      rt: "claude-code",
      typ: "model_proxy",
    });
    const orgRow = await su.query("select organization_id from app.devices where id = $1", [proxy.deviceId]);
    expect(claims.org).toBe(orgRow.rows[0].organization_id);
    // 12 h from now (D-04), within the test's own time window.
    const expires = new Date(account.expiresAt as string).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + 43_200_000 - 2_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 43_200_000 + 2_000);
    expect(claims.exp * 1000).toBe(expires);

    const [stored] = await storedCommands(id, "session.start");
    expect(stored!.payload.account).toEqual({ kind: "proxy", accountId: a, label: "A", provider: "claude" });
    expect(stored!.text).not.toContain(TA);
    expect(stored!.text).not.toContain(account.token as string);

    expect(session.poolAccount).toEqual({ id: a, label: "A", provider: "claude" });
    expect((await sessionOf(id)).poolAccount).toEqual({ id: a, label: "A", provider: "claude" });

    const orgId = claims.org;
    const commands = await su.query(
      "select payload::text as text from app.device_commands where organization_id = $1",
      [orgId],
    );
    const audit = await su.query(
      "select metadata::text as text from app.audit_events where organization_id = $1",
      [orgId],
    );
    for (const row of [...commands.rows, ...audit.rows]) {
      expect(row.text).not.toContain(TA);
      expect(row.text).not.toContain(account.token as string);
    }
    // Every API log line of the stack so far: neither the setup-token nor the proxy credential.
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).not.toContain(TA);
      expect(line).not.toContain(account.token as string);
    }
    proxy.device.ack(frame.id);
    proxy.device.event(id, { type: "session.state", status: "idle" });
    await eventually(async () => (await sessionOf(id)).status === "idle");
  });
});

const setPolicy = (provider: "claude" | "chatgpt", body: Json) =>
  ok(victor.request("PUT", `/api/v1/account-pool/${provider}/policy`, body));

const prompt = async (id: string, body = "Fix the rounding error") =>
  (await ok(sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body }))).id as string;

const promptStatus = async (id: string) =>
  (await su.query("select status from app.work_prompts where id = $1", [id])).rows[0]?.status as string;

const disable = (id: string) =>
  ok(victor.request("PATCH", `/api/v1/account-pool/accounts/${id}`, { enabled: false }));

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

/** Start on `dev`, take its `session.start` frame, and bring the session to idle as the daemon does. */
async function startIdle(dev: Dev, body: Json = {}) {
  const session = await ok(startOn(dev, body));
  const id = session.id as string;
  const frame = await dev.device.command("session.start", id);
  dev.device.ack(frame.id);
  dev.device.event(id, {
    type: "session.started",
    runtime: (body.runtime as string | undefined) ?? "claude-code",
    runtimeSessionId: `rt-${id}`,
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  dev.device.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => (await sessionOf(id)).status === "idle");
  return { id, session, frame };
}

/** Answer the prompt's turn as the daemon does, so the session is idle again. */
async function finishTurn(dev: Dev, id: string, frame: { id: string; payload: Json }) {
  dev.device.ack(frame.id);
  dev.device.event(id, { type: "prompt.started", promptId: frame.payload.promptId });
  dev.device.event(id, {
    type: "prompt.completed",
    promptId: frame.payload.promptId,
    usage: { inputTokens: 1, outputTokens: 1 },
  });
  await eventually(async () => (await promptStatus(frame.payload.promptId as string)) === "completed");
}

const orgId = async () =>
  (await su.query("select organization_id from app.devices where id = $1", [proxy.deviceId])).rows[0]
    .organization_id as string;

/**
 * A server-held ChatGPT account (07.18.1 D-08) seeded for the organization: its secret sealed with the pool AAD through
 * the API's own secret service, the row as plan 05's migration shapes it. The sign-in flow that adds one is plan 09's.
 */
async function seedServerChatgpt(label: string): Promise<string> {
  const organizationId = await orgId();
  const id = randomUUID();
  const secretId = await stack.built.core.db.withTenant({ organizationId, userId: null }, (tx) =>
    stack.built.core.secrets.putSealed(tx, {
      name: `account_pool:${id}`,
      kind: "pool_token",
      provider: "openai",
      value: JSON.stringify({ accessToken: `chatgpt-${randomUUID()}`, refreshToken: randomUUID() }),
      aad: poolTokenAad(organizationId, id),
    }),
  );
  await su.query(
    "insert into app.account_pool_accounts (id, organization_id, provider, kind, label, secret_id) values ($1, $2, 'chatgpt', 'server_chatgpt', $3, $4)",
    [id, organizationId, label, secretId],
  );
  return id;
}

describe("every command of a proxied session carries a fresh credential (D-04)", () => {
  it("two prompts: two different credentials in the frames, none in the stored commands", async () => {
    const a = await addToken("A", TA);
    const { id, frame: start } = await startIdle(proxy);
    const startClaims = await proxyClaims(start.payload.account as Json);
    const jtis = [startClaims.jti];
    for (const body of ["First turn", "Second turn"]) {
      await prompt(id, body);
      const frame = await proxy.device.command("prompt", id);
      const account = frame.payload.account as Json;
      expect(account).toMatchObject({ kind: "proxy", accountId: a, label: "A", provider: "claude" });
      expect(JSON.stringify(frame)).not.toContain(TA);
      const claims = await proxyClaims(account);
      expect(claims).toMatchObject({ use: "session", sub: id, dev: proxy.deviceId, rt: "claude-code" });
      jtis.push(claims.jti);
      await finishTurn(proxy, id, frame);
    }
    expect(new Set(jtis).size).toBe(3);
    const stored = await storedCommands(id, "prompt");
    expect(stored).toHaveLength(2);
    for (const row of stored) {
      expect(row.payload.account).toEqual({ kind: "proxy", accountId: a, label: "A", provider: "claude" });
      expect(row.text).not.toContain("token");
    }
  });
});

describe("switches and fallback keep working for proxied sessions (D-09, D-11)", () => {
  it("a disabled account: the next prompt names B in proxy form, with the switch line and its audit", async () => {
    const a = await addToken("A", TA);
    const b = await addToken("B", TB);
    const { id } = await startIdle(proxy);
    await disable(a);
    await prompt(id);
    const frame = await proxy.device.command("prompt", id);
    expect(frame.payload.account).toMatchObject({
      kind: "proxy",
      accountId: b,
      label: "B",
      provider: "claude",
    });
    expect(JSON.stringify(frame)).not.toContain(TB);
    await proxyClaims(frame.payload.account as Json);
    expect(await switchedEvents(id)).toEqual([
      { type: "account.switched", fromLabel: "A", toLabel: "B", reason: "unavailable", until: null },
    ]);
    const [audit, ...more] = await auditOf("account_pool.switched", id);
    expect(more).toHaveLength(0);
    expect(audit!.metadata).toMatchObject({
      fromAccountId: a,
      toAccountId: b,
      fromLabel: "A",
      toLabel: "B",
      reason: "unavailable",
    });
    expect((await sessionOf(id)).poolAccount).toEqual({ id: b, label: "B", provider: "claude" });
    await finishTurn(proxy, id, frame);
  });

  it("no usable account, fallback on and Claude signed in on the device: the device's own login", async () => {
    const a = await addToken("A", TA);
    const { id } = await startIdle(proxySigned);
    await disable(a);
    await prompt(id);
    const frame = await proxySigned.device.command("prompt", id);
    expect(frame.payload.account).toBeNull();
    expect(await switchedEvents(id)).toEqual([
      { type: "account.switched", fromLabel: "A", toLabel: null, reason: "unavailable", until: null },
    ]);
    expect((await sessionOf(id)).poolAccount).toBeNull();
    await finishTurn(proxySigned, id, frame);
  });

  it("no usable account and fallback off: the prompt is refused with the no_account sentence", async () => {
    const a = await addToken("A", TA);
    const { id } = await startIdle(proxySigned);
    await disable(a);
    await setPolicy("claude", { fallbackToDeviceLogin: false });
    // ADR-0178: it would wait for an account, but here Sam may not leave a prompt in the queue: refused, nothing kept.
    const { rows } = await su.query("select created_by from app.work_sessions where id = $1", [id]);
    const deny = await ok(
      victor.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: rows[0].created_by,
        permission: "work_session.queue",
        effect: "deny",
      }),
    );
    let refused: Awaited<ReturnType<typeof sam.request>>;
    try {
      refused = await sam.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "Fix it" });
    } finally {
      await victor.request("DELETE", `/api/v1/permission-rules/${deny.id}`);
    }
    expect(refused.status).toBe(409);
    expect(refused.body!.error).toEqual({
      code: "no_account",
      message: "No account in the pool is ready. Add one in Settings › Account pool.",
    });
    expect((await sessionOf(id)).lastError).toBeNull();
    expect(proxySigned.device.pending("prompt").filter((f) => f.sessionId === id)).toHaveLength(0);
  });
});

describe("Codex on a server-held ChatGPT account (D-08)", () => {
  it("a not-signed-in proxy device starts Codex on it with a codex credential", async () => {
    const c = await seedServerChatgpt("Team ChatGPT");
    const session = await ok(startOn(proxy, { runtime: "codex" }));
    const id = session.id as string;
    const frame = await proxy.device.command("session.start", id);
    const account = frame.payload.account as Json;
    expect(account).toEqual({
      kind: "proxy",
      accountId: c,
      label: "Team ChatGPT",
      provider: "chatgpt",
      token: expect.any(String),
      expiresAt: expect.any(String),
    });
    const claims = await proxyClaims(account);
    expect(claims).toMatchObject({ use: "session", sub: id, dev: proxy.deviceId, rt: "codex" });
    const [stored] = await storedCommands(id, "session.start");
    expect(stored!.payload.account).toEqual({
      kind: "proxy",
      accountId: c,
      label: "Team ChatGPT",
      provider: "chatgpt",
    });
    expect(session.poolAccount).toEqual({ id: c, label: "Team ChatGPT", provider: "chatgpt" });
    proxy.device.ack(frame.id);
  });

  it("the session keeps its server-held account on every turn (sticky, no switch)", async () => {
    const c = await seedServerChatgpt("Team ChatGPT");
    const { id } = await startIdle(proxy, { runtime: "codex" });
    await prompt(id);
    const frame = await proxy.device.command("prompt", id);
    expect(frame.payload.account).toMatchObject({ kind: "proxy", accountId: c, provider: "chatgpt" });
    expect((await proxyClaims(frame.payload.account as Json)).rt).toBe("codex");
    expect(await switchedEvents(id)).toEqual([]);
    await finishTurn(proxy, id, frame);
  });
});

describe("regression: devices without modelProxy keep the 07.18 frames (D-02)", () => {
  it("an accountPool-only device is never given a server_chatgpt account: Codex not signed in is refused", async () => {
    await seedServerChatgpt("Team ChatGPT");
    const r = await startOn(poolOnly, { runtime: "codex" });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    // 07.18.1-11 (D-13): still refused, now saying that an app update is what would let the pool serve it.
    expect(r.body?.error).toMatchObject({
      code: "runtime_unavailable",
      message: "Update Tandem on this device to use the account pool",
    });
    expect(poolOnly.device.pending("session.start")).toHaveLength(0);
  });

  it("an accountPool-only device gets the setup-token exactly as in 07.18", async () => {
    await seedServerChatgpt("Team ChatGPT");
    const a = await addToken("A", TA);
    const session = await ok(startOn(poolOnly));
    const id = session.id as string;
    const frame = await poolOnly.device.command("session.start", id);
    expect(frame.payload.account).toEqual({ kind: "token", accountId: a, label: "A", oauthToken: TA });
    const [stored] = await storedCommands(id, "session.start");
    expect(stored!.payload.account).toEqual({ kind: "token", accountId: a, label: "A" });
    poolOnly.device.ack(frame.id);
  });

  it("a device with neither capability: no account key in the start payload", async () => {
    await addToken("A", TA);
    const session = await ok(startOn(old));
    const id = session.id as string;
    const frame = await old.device.command("session.start", id);
    expect("account" in frame.payload).toBe(false);
    expect(session.poolAccount).toBeNull();
    old.device.ack(frame.id);
  });
});

// Kept last: every scenario above has run, so the scan covers them all.
describe("no credential is stored or logged (D-02, D-10)", () => {
  it("no device command, audit row, stream event or log line contains a setup-token or a proxy credential", async () => {
    expect(SEEN_JWTS.length).toBeGreaterThan(0);
    for (const secret of [...TOKENS, ...SEEN_JWTS]) {
      const like = `%${secret}%`;
      const commands = await su.query(
        "select count(*)::int as n from app.device_commands where payload::text like $1",
        [like],
      );
      const audit = await su.query(
        "select count(*)::int as n from app.audit_events where metadata::text like $1",
        [like],
      );
      const events = await su.query(
        "select count(*)::int as n from app.stream_events where payload::text like $1",
        [like],
      );
      expect([commands.rows[0].n, audit.rows[0].n, events.rows[0].n]).toEqual([0, 0, 0]);
      expect(logs.filter((l) => l.includes(secret))).toEqual([]);
    }
  });
});
