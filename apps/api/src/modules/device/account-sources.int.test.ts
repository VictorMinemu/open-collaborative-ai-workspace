import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { pairDevice } from "../../testing-workzone";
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
let sam: TestClient; // developer of org A, owner of the devices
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
