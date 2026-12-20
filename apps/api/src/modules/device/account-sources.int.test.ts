import { randomUUID } from "node:crypto";
import { UPDATE_FOR_POOL_TEXT } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../app";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice, sleep } from "../../testing-device";
import { pairDevice } from "../../testing-workzone";
import {
  getPoolAccount,
  markLimited,
  markNeedsSignIn,
  type PoolAccountRow,
  setCredentialHealth,
} from "../account-pool";
import { poolTokenAad } from "../account-pool/tokens";

/**
 * Phase 07.18.1-11 (D-02, D-12, D-13; PROXY-08) on a real PostgreSQL + Redis and the full API: one server answer says,
 * per device and runtime, what a new session would run on (the pool, the device's login, nothing, or "update the app"),
 * and it never takes a Start away from a device that can start today.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("A");
const TE = setupToken("E");

let stack: TestStack;
const logs: string[] = [];
let su: pg.Client;
let victor: TestClient; // admin of org A
let sam: TestClient; // developer of org A, owner of the five baseline devices
let frameOwner: { client: TestClient; userId: string };
let eve: TestClient; // admin of org B
let orgA = "";
let orgB = "";

interface Dev {
  device: FakeDevice;
  deviceId: string;
  projectId: string;
}
let d1: Dev; // accountPool + modelProxy, neither CLI signed in (a fresh Mac on 07.18.1)
let d2: Dev; // accountPool only (a 07.18 daemon), neither signed in
let d2s: Dev; // accountPool only, both signed in
let d3: Dev; // neither capability (a pre-07.18 daemon), neither signed in
let d4: Dev; // neither capability, both signed in
let e1: Dev; // org B: accountPool + modelProxy, neither signed in

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

/** Pair a device for `owner`, connect it with `opts` and announce one project. */
async function connectDevice(
  owner: TestClient,
  name: string,
  project: string,
  opts: Parameters<typeof FakeDevice.connect>[3],
): Promise<Dev> {
  const paired = await pairDevice(stack, owner, name);
  const device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, opts);
  device.send({
    type: "projects.sync",
    projects: [{ localId: `lp_${project}`, name: project, gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  const projects = (await ok(owner.request("GET", "/api/v1/projects"))).projects as Json[];
  return { device, deviceId: paired.deviceId, projectId: projects.find((p) => p.name === project)!.id };
}

const addToken = async (client: TestClient, label: string, token: string) =>
  (await ok(client.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

const setPolicy = (provider: "claude" | "chatgpt", body: Json) =>
  ok(victor.request("PUT", `/api/v1/account-pool/${provider}/policy`, body));

/**
 * A server-held ChatGPT account (07.18.1 D-08) seeded for an organization: its secret sealed with the pool AAD through
 * the API's own secret service, the row as plan 05's migration shapes it.
 */
async function seedServerChatgpt(organizationId: string, label: string): Promise<string> {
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

/** `GET /devices` as `client`: the raw text (for the no-label scan) and the listed devices by id. */
async function listDevices(client: TestClient = sam) {
  const res = await fetch(`${stack.baseUrl}/api/v1/devices`, {
    headers: { origin: "http://localhost:3999", cookie: client.cookieHeader },
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const byId = new Map(((JSON.parse(text) as Json).devices as Json[]).map((d) => [d.id as string, d]));
  return { text, byId };
}

const sourcesOf = async (dev: Dev, client: TestClient = sam) =>
  (await listDevices(client)).byId.get(dev.deviceId)?.accountSources as Json | undefined;

const POOL_ONE = { source: "pool", strategy: "failover", ready: 1 };

beforeAll(async () => {
  stack = await startTestStack({
    env: { LOG_LEVEL: "info" },
    logStream: { write: (line: string) => void logs.push(line) },
  });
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
  const join = async (email: string, name: string, role: "developer" | "admin") => {
    const inv = await ok(victor.request("POST", "/api/v1/invitations", { email, role }));
    const client = new TestClient(stack.baseUrl);
    await ok(
      client.request("POST", `/api/v1/invitations/${inv.id as string}/accept`, {
        name,
        password: "yet-another-long-password",
      }),
    );
    const me = await ok(client.request("GET", "/api/v1/me"));
    return { client, userId: me.user.id as string };
  };
  ({ client: sam } = await join("sam@example.test", "Sam", "developer"));
  // Each real enrollment takes two decisions. Keep the two frame tests independent of
  // the five baseline enrollments and use the same developer role in the same organization.
  frameOwner = await join("frames@example.test", "Alex", "developer");
  const joined = await join("eve@example.test", "Eve", "admin");
  eve = joined.client;
  // Org B: Eve moves into her own organization as its admin.
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [joined.userId]);
  await su.query("delete from app.org_members where user_id = $1", [joined.userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    joined.userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [orgB, joined.userId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [
    orgB,
    joined.userId,
  ]);

  const notSignedIn = { claudeLoggedIn: false, codexLoggedIn: false };
  d1 = await connectDevice(sam, "Proxy Mac", "proxy-repo", { accountPool: 1, modelProxy: 1, ...notSignedIn });
  d2 = await connectDevice(sam, "Pool Mac", "pool-repo", { accountPool: 1, ...notSignedIn });
  d2s = await connectDevice(sam, "Signed Pool Mac", "signed-pool-repo", {
    accountPool: 1,
    claudeLoggedIn: true,
    codexLoggedIn: true,
  });
  d3 = await connectDevice(sam, "Old Mac", "old-repo", notSignedIn);
  d4 = await connectDevice(sam, "Signed Old Mac", "signed-old-repo", {
    claudeLoggedIn: true,
    codexLoggedIn: true,
  });
  e1 = await connectDevice(eve, "Eve Mac", "eve-repo", { accountPool: 1, modelProxy: 1, ...notSignedIn });
}, 240_000);

afterAll(async () => {
  for (const d of [d1, d2, d2s, d3, d4, e1]) await d?.device.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

/** Every test starts from an empty pool with the default policy (fallback on), in both organizations. */
beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.account_pool_policies");
});

/** The owner's case (D-13): a Claude token "A" (scope all) and a server ChatGPT account "G", both ready. */
async function seedOwnerCase() {
  const a = await addToken(victor, "Ana Claude", TA);
  const g = await seedServerChatgpt(orgA, "Gus ChatGPT");
  return { a, g };
}

describe("tracer: GET /devices says what serves each runtime (D-12, D-13)", () => {
  it("a not-signed-in proxy device: the pool for both runtimes, and modelProxy", async () => {
    await seedOwnerCase();
    const { byId } = await listDevices();
    expect(byId.get(d1.deviceId)!.accountSources).toEqual({ "claude-code": POOL_ONE, codex: POOL_ONE });
    expect(byId.get(d1.deviceId)!.modelProxy).toBe(true);
    for (const d of [d2, d2s, d3, d4]) expect(byId.get(d.deviceId)!.modelProxy).toBe(false);
  });

  it("a 07.18 app keeps the pool for its Claude token; Codex needs the update", async () => {
    await seedOwnerCase();
    expect(await sourcesOf(d2)).toEqual({ "claude-code": POOL_ONE, codex: { source: "update_needed" } });
  });

  it("a pre-07.18 app that is not signed in needs the update for both runtimes", async () => {
    await seedOwnerCase();
    expect(await sourcesOf(d3)).toEqual({
      "claude-code": { source: "update_needed" },
      codex: { source: "update_needed" },
    });
  });

  it("regression (D-02): a pre-07.18 app signed in keeps its own login for both runtimes", async () => {
    await seedOwnerCase();
    expect(await sourcesOf(d4)).toEqual({
      "claude-code": { source: "device_login" },
      codex: { source: "device_login" },
    });
  });

  it("regression (D-02): a 07.18 app with Codex signed in keeps its own login while fallback is on", async () => {
    await seedOwnerCase();
    expect(await sourcesOf(d2s)).toEqual({ "claude-code": POOL_ONE, codex: { source: "device_login" } });
    await setPolicy("chatgpt", { fallbackToDeviceLogin: false });
    expect((await sourcesOf(d2s))!.codex).toEqual({ source: "update_needed" });
  });

  it("regression: a pre-07.18 app not signed in with nothing the pool could serve keeps today's answer", async () => {
    await addToken(victor, "Ana Claude", TA);
    // Claude: the token would serve it after an update; Codex: no ChatGPT account at all.
    expect(await sourcesOf(d3)).toEqual({
      "claude-code": { source: "update_needed" },
      codex: { source: "device_login" },
    });
  });

  it("no ready account and fallback off: none with the earliest reset, as in 07.18", async () => {
    const a = await addToken(victor, "Ana Claude", TA);
    const soon = new Date(Date.now() + 3_600_000);
    await su.query(
      "update app.account_pool_accounts set cooldown_until = $2, limit_reason = 'five_hour' where id = $1",
      [a, soon.toISOString()],
    );
    await setPolicy("claude", { fallbackToDeviceLogin: false });
    expect((await sourcesOf(d1))!["claude-code"]).toEqual({ source: "none", resetsAt: soon.toISOString() });
    expect((await sourcesOf(d2))!["claude-code"]).toEqual({ source: "none", resetsAt: soon.toISOString() });
  });

  it("the answer carries no account label, id or token", async () => {
    const { a, g } = await seedOwnerCase();
    const { text } = await listDevices();
    for (const secret of [a, g, TA, "Ana Claude", "Gus ChatGPT"]) expect(text).not.toContain(secret);
  });

  it("GET /account-pool/preview answers the same as the device list", async () => {
    await seedOwnerCase();
    const { byId } = await listDevices();
    for (const d of [d1, d2, d2s, d3, d4]) {
      const preview = await ok(sam.request("GET", `/api/v1/account-pool/preview?deviceId=${d.deviceId}`));
      expect(preview).toEqual(byId.get(d.deviceId)!.accountSources);
    }
  });

  it("tenant isolation: org A's accounts never count toward org B's device, and org B's never toward org A's", async () => {
    await seedOwnerCase();
    expect(await sourcesOf(e1, eve)).toEqual({
      "claude-code": { source: "device_login" },
      codex: { source: "device_login" },
    });
    await addToken(eve, "Eve Claude", TE);
    expect(await sourcesOf(e1, eve)).toEqual({ "claude-code": POOL_ONE, codex: { source: "device_login" } });
    expect((await sourcesOf(d1))!["claude-code"]).toEqual(POOL_ONE);
    // Neither organization sees the other's device.
    expect((await listDevices(eve)).byId.has(d1.deviceId)).toBe(false);
    expect((await listDevices(sam)).byId.has(e1.deviceId)).toBe(false);
    expect(orgB).not.toBe(orgA);
  });
});

// ---------------------------------------------------------------------------------------------- Task 2: the frame

/** Every catalog credential a device received in this file (scanned against storage and logs). */
const SEEN_CATALOG: string[] = [];

type Frame = Record<string, unknown>;
const isSources = (f: Frame) => f.type === "account.sources";

/** Drop the `account.sources` frames a device holds so far. */
function drainSources(dev: Dev): void {
  for (let i = dev.device.frames.length - 1; i >= 0; i--) {
    if (isSources(dev.device.frames[i]!)) dev.device.frames.splice(i, 1);
  }
}

/** The catalog credential of a frame, verified by the identity service; remembered for the final scan. */
async function catalogClaims(frame: Json) {
  const token = frame.catalog?.token as string;
  expect(typeof token).toBe("string");
  SEEN_CATALOG.push(token);
  const claims = await stack.built.core.identity.verifyModelProxyToken(token);
  expect(claims).not.toBeNull();
  return claims!;
}

describe("account.sources: a proxy device knows what serves it (D-12, discretion item)", () => {
  it("after welcome: the device list's answer and a catalog credential bound to the device", async () => {
    await seedOwnerCase();
    const fresh = await connectDevice(frameOwner.client, "Fresh Proxy Mac", "fresh-proxy-repo", {
      accountPool: 1,
      modelProxy: 1,
      claudeLoggedIn: false,
      codexLoggedIn: false,
    });
    try {
      const frame = (await fresh.device.next(isSources)) as Json;
      expect(Object.keys(frame).sort()).toEqual(["catalog", "catalogs", "runtimes", "type"]);
      expect(frame.runtimes).toEqual({ "claude-code": POOL_ONE, codex: POOL_ONE });
      expect(frame.runtimes).toEqual(await sourcesOf(fresh, frameOwner.client));
      expect(Date.parse(frame.catalog.expiresAt as string)).toBeGreaterThan(Date.now() + 11 * 3_600_000);
      const claims = await catalogClaims(frame);
      expect(claims).toMatchObject({
        use: "catalog",
        sub: fresh.deviceId,
        dev: fresh.deviceId,
        org: orgA,
        typ: "model_proxy",
        rt: "claude-code",
      });
      // Review pool CR-01: one credential per runtime; `catalog` stays Claude Code's.
      expect(frame.catalogs["claude-code"]).toEqual(frame.catalog);
      SEEN_CATALOG.push(frame.catalogs.codex.token as string);
      expect(await stack.built.core.identity.verifyModelProxyToken(frame.catalogs.codex.token)).toMatchObject(
        {
          use: "catalog",
          sub: fresh.deviceId,
          dev: fresh.deviceId,
          org: orgA,
          rt: "codex",
        },
      );
      // No label, account id or token of the pool in the frame.
      for (const s of [TA, "Ana Claude", "Gus ChatGPT"]) expect(JSON.stringify(frame)).not.toContain(s);
    } finally {
      await fresh.device.close();
    }
  });

  it("an older app (07.18 or pre-07.18) never receives the frame", async () => {
    await seedOwnerCase();
    await addToken(victor, "Bo Claude", TE);
    await sleep(500);
    for (const d of [d2, d2s, d3, d4]) expect(d.device.frames.filter(isSources)).toEqual([]);
  });

  it("a pool change pushes a new frame to the organization's proxy devices only", async () => {
    drainSources(d1);
    drainSources(e1);
    const started = Date.now();
    await addToken(victor, "Ana Claude", TA);
    const frame = (await d1.device.next(isSources, 2_000)) as Json;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(frame.runtimes["claude-code"]).toEqual(POOL_ONE);
    await catalogClaims(frame);
    // A policy change pushes too.
    await setPolicy("claude", { strategy: "round_robin" });
    const next = (await d1.device.next(isSources, 2_000)) as Json;
    expect(next.runtimes["claude-code"]).toEqual({ source: "pool", strategy: "round_robin", ready: 1 });
    await catalogClaims(next);
    // Org B's proxy device heard nothing of org A's pool.
    await sleep(300);
    expect(e1.device.frames.filter(isSources)).toEqual([]);
    for (const d of [d2, d2s, d3, d4]) expect(d.device.frames.filter(isSources)).toEqual([]);
  });

  it("the refresh timer re-sends to every local proxy link with a fresh catalog jti, until closeAll", async () => {
    await seedOwnerCase();
    // Keep the timer local to a second API instance so shutting it down leaves the
    // baseline links alone. Use the same signed Device Link as the other frame tests.
    const peer = await buildApp(stack.env, {
      secretStore: stack.built.core.secretStore,
      logger: true,
      logStream: { write: (line: string) => void logs.push(line) },
      accountSourcesRefreshMs: 200,
    });
    let device: FakeDevice | undefined;
    try {
      const baseUrl = await peer.app.listen({ host: "127.0.0.1", port: 0 });
      const paired = await pairDevice({ ...stack, peer: { baseUrl } }, frameOwner.client, "Refresh Mac");
      device = await FakeDevice.connect(baseUrl, paired.token, undefined, {
        accountPool: 1,
        modelProxy: 1,
        claudeLoggedIn: false,
        codexLoggedIn: false,
      });
      expect((await listDevices(frameOwner.client)).byId.get(paired.deviceId)).toMatchObject({
        id: paired.deviceId,
        ownerUserId: frameOwner.userId,
      });
      const until = Date.now() + 5_000;
      while (device.frames.filter(isSources).length < 4 && Date.now() < until) await sleep(50);
      const frames = device.frames.filter(isSources);
      expect(frames.length).toBeGreaterThanOrEqual(4);
      const jtis = new Set<string>();
      for (const f of frames) {
        expect(f.runtimes).toEqual({ "claude-code": POOL_ONE, codex: POOL_ONE });
        const claims = await catalogClaims(f);
        expect(claims).toMatchObject({
          use: "catalog",
          sub: paired.deviceId,
          dev: paired.deviceId,
          org: orgA,
        });
        jtis.add(claims.jti);
      }
      expect(jtis.size).toBe(frames.length);
      await peer.deviceHub.closeAll();
      const count = device.frames.filter(isSources).length;
      await sleep(600);
      expect(device.closed).toBe(true);
      expect(device.frames.filter(isSources).length).toBe(count);
    } finally {
      try {
        await device?.close();
      } finally {
        await peer.close();
      }
    }
  });

  it("never queued in device_commands; no log line carries a catalog credential", async () => {
    expect(SEEN_CATALOG.length).toBeGreaterThan(0);
    const queued = await su.query(
      "select count(*)::int as n from app.device_commands where kind::text = 'account.sources' or payload::text like '%account.sources%'",
    );
    expect(queued.rows[0].n).toBe(0);
    const stored = await su.query("select payload::text as text from app.device_commands");
    expect(logs.length).toBeGreaterThan(0);
    for (const token of SEEN_CATALOG) {
      for (const row of stored.rows) expect(row.text).not.toContain(token);
      for (const line of logs) expect(line).not.toContain(token);
    }
  });
});

describe("account.sources follows the server's own health changes (review pool WR-01)", () => {
  /** Runs `fn` with org A's live row of `id`, in org A's tenant, with the API's own core as the health ports. */
  const withAccount = (id: string, fn: (tx: Tx, row: PoolAccountRow) => Promise<unknown>) =>
    stack.built.core.db.withTenant({ organizationId: orgA, userId: null }, async (tx) => {
      const row = await getPoolAccount(tx, id);
      if (!row) throw new Error("no account");
      await fn(tx, row);
    });

  /** The next `account.sources` frame of d1 whose Claude Code answer is `expected`. */
  async function nextClaudeAnswer(expected: Json, timeoutMs = 2_000): Promise<Json> {
    const frame = (await d1.device.next(
      (f) => isSources(f) && JSON.stringify((f as Json).runtimes["claude-code"]) === JSON.stringify(expected),
      timeoutMs,
    )) as Json;
    return frame;
  }

  it("a needs_sign_in set by the server (a dead refresh, a proxy auth failure) pushes `none` at once", async () => {
    const a = await addToken(victor, "Ana Claude", TA);
    await setPolicy("claude", { fallbackToDeviceLogin: false });
    await nextClaudeAnswer(POOL_ONE);
    drainSources(d1);
    await withAccount(a, (tx, row) =>
      markNeedsSignIn(tx, stack.built.core, {
        account: row,
        now: new Date(),
        deviceId: null,
        sessionId: null,
        credentialReason: "refresh_failed",
      }),
    );
    await nextClaudeAnswer({ source: "none", resetsAt: null });
  });

  it("a cooldown set by the server pushes `none`, and its end pushes the pool again", async () => {
    const a = await addToken(victor, "Ana Claude", TA);
    await setPolicy("claude", { fallbackToDeviceLogin: false });
    await nextClaudeAnswer(POOL_ONE);
    drainSources(d1);
    const resetsAt = new Date(Date.now() + 1_500);
    await withAccount(a, (tx, row) =>
      markLimited(tx, stack.built.core, {
        account: row,
        reason: "five_hour",
        resetsAt,
        now: new Date(),
        deviceId: d1.deviceId,
        sessionId: null,
      }),
    );
    await nextClaudeAnswer({ source: "none", resetsAt: resetsAt.toISOString() });
    // No admin edit and no 30-minute timer: the cooldown's own end brings the pool back.
    await nextClaudeAnswer(POOL_ONE, 5_000);
  });

  it("a credential state change by the server (expiry pass, keep-alive) pushes the new answer", async () => {
    const a = await addToken(victor, "Ana Claude", TA);
    await setPolicy("claude", { fallbackToDeviceLogin: false });
    await nextClaudeAnswer(POOL_ONE);
    drainSources(d1);
    await withAccount(a, (tx, row) =>
      setCredentialHealth(tx, stack.built.core, row, {
        state: "needs_sign_in",
        reason: "expired",
        source: "expiry",
      }),
    );
    await nextClaudeAnswer({ source: "none", resetsAt: null });
    await withAccount(a, (tx, row) =>
      setCredentialHealth(tx, stack.built.core, row, { state: "ok", source: "server" }),
    );
    await nextClaudeAnswer(POOL_ONE);
  });
});

// ---------------------------------------------------------------------------------------------- Task 3: starts

/** Sam starts a session of `runtime` on `dev` over HTTP; the raw answer. */
const startOn = (dev: Dev, runtime: "claude-code" | "codex") =>
  sam.request("POST", "/api/v1/work-sessions", { projectId: dev.projectId, runtime });

/** The start was refused because only an update would let the pool serve (D-13). */
async function expectUpdateRefusal(dev: Dev, runtime: "claude-code" | "codex") {
  const r = await startOn(dev, runtime);
  expect(r.status, JSON.stringify(r.body)).toBe(409);
  expect(r.body!.error).toMatchObject({ code: "runtime_unavailable", message: UPDATE_FOR_POOL_TEXT });
}

describe("starts say the same thing as the device list (D-13)", () => {
  it("a 07.18 app: Codex needs the update; Claude still starts on the token (07.18 path)", async () => {
    const { a } = await seedOwnerCase();
    await expectUpdateRefusal(d2, "codex");
    const claude = await ok(startOn(d2, "claude-code"));
    expect(claude.poolAccount).toMatchObject({ id: a, provider: "claude" });
    expect((await d2.device.command("session.start", claude.id as string)).payload.account).toMatchObject({
      kind: "token",
      accountId: a,
    });
  });

  it("a pre-07.18 app not signed in needs the update; signed in, it starts on its own login", async () => {
    await seedOwnerCase();
    await expectUpdateRefusal(d3, "claude-code");
    await expectUpdateRefusal(d3, "codex");
    for (const runtime of ["claude-code", "codex"] as const) {
      const s = await ok(startOn(d4, runtime));
      expect(s.poolAccount ?? null).toBeNull();
    }
  });

  it("regression (D-02): a 07.18 app with Codex signed in starts on its own login while fallback is on", async () => {
    await seedOwnerCase();
    const s = await ok(startOn(d2s, "codex"));
    expect(s.poolAccount ?? null).toBeNull();
    await setPolicy("chatgpt", { fallbackToDeviceLogin: false });
    await expectUpdateRefusal(d2s, "codex");
  });

  it("a proxy app runs both runtimes on the pool", async () => {
    const { a, g } = await seedOwnerCase();
    expect((await ok(startOn(d1, "claude-code"))).poolAccount).toMatchObject({ id: a });
    expect((await ok(startOn(d1, "codex"))).poolAccount).toMatchObject({ id: g });
  });

  it("regression: without anything the pool could serve, a signed-out start keeps today's sentence", async () => {
    const r = await startOn(d3, "codex");
    expect(r.status).toBe(409);
    expect(r.body!.error).toMatchObject({ code: "runtime_unavailable" });
    expect((r.body!.error as Json).message).not.toBe(UPDATE_FOR_POOL_TEXT);
  });
});
