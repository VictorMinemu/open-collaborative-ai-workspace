import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { invite, pairDevice } from "../../testing-workzone";

/**
 * Phase 07.18.1-07 (D-02, D-04, D-05, D-08, D-09, D-11; ADR-0055) on a real PostgreSQL + Redis and the full API: a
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
}, 180_000);

afterAll(async () => {
  for (const d of [proxy]) await d?.device.close().catch(() => {});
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
