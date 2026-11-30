import { randomUUID } from "node:crypto";
import { POOL_KEEPALIVE } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeCellPlugin } from "../../../../../e2e/support/fake-cell-plugin";
import { sha256Hex } from "../../lib/crypto";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { keepAliveSingletonKey, keepAliveTick, runOrgKeepAlive } from "./index";

/**
 * 07.13.1.1.1-06 Task 1 (D-05, D-06, D-08): every 6 hours the bots' ChatGPT pool profiles that are due are renewed by
 * their cell, and what the cell answers on `POST /pool-health` lands in the pool through the one health writer. Real
 * PostgreSQL + Redis and the full API; two organizations prove that a job, a command and a report stay in their own.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CELL_TOKEN = "ocw-test-cell-token-pool-keepalive-0123456789abcdef";

let stack: TestStack;
let su: pg.Client;
let cellA: FakeCellPlugin;
let orgA = "";
let orgB = "";
let orgC = "";
let adminA = "";

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

interface Seed {
  org?: string;
  enabled?: boolean;
  state?: "ok" | "needs_sign_in";
  expiresAt?: Date | null;
  lastRefreshAt?: Date | null;
  removed?: boolean;
  priority?: number;
}

/** A ChatGPT pool profile as the cell holds it (`openai:pool-<id>`). */
async function profile(s: Seed = {}): Promise<{ id: string; profileId: string }> {
  const id = randomUUID();
  const profileId = `openai:pool-${id}`;
  await su.query(
    `insert into app.account_pool_accounts
       (id, organization_id, provider, kind, label, enabled, priority, credential_state, needs_sign_in_reason,
        credential_expires_at, last_refresh_at, removed_at, cell_profile_id)
     values ($1, $2, 'chatgpt', 'cell_profile', $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      id,
      s.org ?? orgA,
      `bots-${id.slice(0, 8)}@acme`,
      s.enabled ?? true,
      s.priority ?? 0,
      s.state ?? "ok",
      s.state === "needs_sign_in" ? "refresh_failed" : null,
      s.expiresAt?.toISOString() ?? null,
      s.lastRefreshAt?.toISOString() ?? null,
      s.removed ? new Date().toISOString() : null,
      profileId,
    ],
  );
  return { id, profileId };
}

const row = async (id: string) =>
  (await su.query("select * from app.account_pool_accounts where id = $1", [id])).rows[0] as Json;

const keepAliveJobs = async (): Promise<Json[]> =>
  (
    await su.query(
      "select data, start_after, singleton_key from pgboss.job where name = 'account_pool.keepalive' order by data->>'organizationId'",
    )
  ).rows as Json[];

const cellCommands = async (org: string): Promise<Json[]> =>
  (
    await su.query("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `cell:${org}`,
      "account_pool.keepalive.v1",
    ])
  ).rows.map((r: { payload: Json }) => r.payload);

const alertsOf = async (userId: string, accountId: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'account_pool.alert' and payload->>'accountId' = $2 order by seq",
      [`user:${userId}`, accountId],
    )
  ).rows.map((r: { payload: Json }) => r.payload);

const updatedAudits = async (accountId: string) =>
  (
    await su.query(
      "select metadata from app.audit_events where resource_id = $1 and action = 'account_pool.account_updated' order by occurred_at, id",
      [accountId],
    )
  ).rows.map((r: { metadata: Json }) => r.metadata);

const health = (chatgpt: Json[] | undefined, cell = cellA) =>
  cell.request<Json>("POST", "/pool-health", { claude: [], ...(chatgpt ? { chatgpt } : {}) });

async function newOrg(name: string): Promise<string> {
  const id = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, $2, $3)", [id, name, `o-${id}`]);
  return id;
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgA = setup.organization.id;
  adminA = (await su.query("select user_id from app.org_members where organization_id = $1", [orgA])).rows[0]
    .user_id;
  cellA = new FakeCellPlugin({ apiUrl: stack.baseUrl, token: CELL_TOKEN });
  orgB = await newOrg("Org B");
  orgC = await newOrg("Org C");
}, 240_000);

afterAll(async () => {
  await cellA?.stop();
  await su?.end();
  await stack?.stop();
});

beforeEach(async () => {
  await su.query("delete from app.account_pool_accounts");
  await su.query("delete from pgboss.job where name = 'account_pool.keepalive'");
});

describe("the 6-hourly tick enqueues one keep-alive per organization (D-06)", () => {
  it("two organizations with bot accounts get one jittered, single job each; a token-only one gets none", async () => {
    await profile({ org: orgA });
    await profile({ org: orgA, priority: 1 });
    await profile({ org: orgB });
    // Org C has only a Claude token: nothing for its cell to refresh.
    const secretId = randomUUID();
    await su.query(
      "insert into app.secrets (id, organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, $2, 'pool token', 'pool_token', 'claude', 'c', 'i', 't')",
      [secretId, orgC],
    );
    await su.query(
      `insert into app.account_pool_accounts (id, organization_id, provider, kind, label, secret_id)
       values ($1, $2, 'claude', 'token', 'c@c.test', $3)`,
      [randomUUID(), orgC, secretId],
    );

    const now = new Date();
    expect(await keepAliveTick(stack.built.core, now)).toBe(2);
    const jobs = await keepAliveJobs();
    expect(jobs.map((j) => j.data).sort((a, b) => a.organizationId.localeCompare(b.organizationId))).toEqual(
      [{ organizationId: orgA }, { organizationId: orgB }].sort((a, b) =>
        a.organizationId.localeCompare(b.organizationId),
      ),
    );
    for (const job of jobs) {
      expect(job.singleton_key).toBe(keepAliveSingletonKey(job.data.organizationId));
      const at = new Date(job.start_after).getTime();
      expect(at).toBeGreaterThanOrEqual(now.getTime() - 1000);
      expect(at).toBeLessThan(now.getTime() + POOL_KEEPALIVE.jitterMs);
    }

    // A second tick in the same window adds nothing (per-organization singleton).
    await keepAliveTick(stack.built.core, now);
    expect(await keepAliveJobs()).toHaveLength(2);
  });

  it("an organization whose only bot account is disabled or removed is not listed", async () => {
    await profile({ org: orgA, enabled: false });
    await profile({ org: orgB, removed: true });
    expect(await keepAliveTick(stack.built.core)).toBe(0);
    expect(await keepAliveJobs()).toEqual([]);
  });
});

describe("the organization's job asks its cell to refresh the due profiles only (D-06)", () => {
  it("never refreshed and expiring soon are due; recently refreshed, needing sign-in, removed or disabled are not", async () => {
    const now = new Date();
    const p1 = await profile({ priority: 0 }); // never refreshed, expiry unknown
    await profile({
      priority: 1,
      lastRefreshAt: new Date(now.getTime() - DAY),
      expiresAt: new Date(now.getTime() + 5 * DAY),
    });
    const p3 = await profile({
      priority: 2,
      lastRefreshAt: new Date(now.getTime() - DAY),
      expiresAt: new Date(now.getTime() + 3 * HOUR),
    });
    await profile({ priority: 3, state: "needs_sign_in" });
    await profile({ priority: 4, removed: true });
    await profile({ priority: 5, enabled: false });
    // Idle: refreshed 4 days ago with a far expiry.
    const p7 = await profile({
      priority: 6,
      lastRefreshAt: new Date(now.getTime() - 4 * DAY),
      expiresAt: new Date(now.getTime() + 8 * DAY),
    });
    // Refreshed an hour ago, expiry unknown: not due (never refresh more often than needed).
    await profile({ priority: 7, lastRefreshAt: new Date(now.getTime() - HOUR) });
    const b = await profile({ org: orgB });

    const before = (await cellCommands(orgA)).length;
    const res = await runOrgKeepAlive(stack.built.core, { organizationId: orgA }, now);
    expect(res.profileIds).toEqual([p1.profileId, p3.profileId, p7.profileId]);
    const commands = (await cellCommands(orgA)).slice(before);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toEqual({
      type: "account_pool.keepalive.v1",
      organizationId: orgA,
      cellId: orgA,
      requestId: res.requestId,
      startBefore: new Date(now.getTime() + POOL_KEEPALIVE.intervalMs).toISOString(),
      profileIds: [p1.profileId, p3.profileId, p7.profileId],
    });
    // Org B's profile is never named on A's stream, and nothing reached B's stream.
    expect(JSON.stringify(commands)).not.toContain(b.profileId);
    expect(await cellCommands(orgB)).toEqual([]);
  });

  it("nothing due, no command", async () => {
    const now = new Date();
    await profile({
      lastRefreshAt: new Date(now.getTime() - HOUR),
      expiresAt: new Date(now.getTime() + 9 * DAY),
    });
    const before = (await cellCommands(orgA)).length;
    const res = await runOrgKeepAlive(stack.built.core, { organizationId: orgA }, now);
    expect(res).toEqual({ requestId: null, profileIds: [] });
    expect(await cellCommands(orgA)).toHaveLength(before);
  });

  it("the queued job runs the organization's keep-alive", async () => {
    const p = await profile();
    await stack.built.core.db.withTenant({ organizationId: orgA, userId: null }, (tx) =>
      stack.built.core.jobs.sendInTx(tx, "account_pool.keepalive", { organizationId: orgA }),
    );
    const before = (await cellCommands(orgA)).length;
    expect(await stack.built.core.jobs.drain("account_pool.keepalive")).toBe(1);
    const added = (await cellCommands(orgA)).slice(before);
    expect(added.map((c) => c.profileIds)).toEqual([[p.profileId]]);
  });
});

describe("the cell's ChatGPT answers land in the pool (D-05, D-06, D-08)", () => {
  it("ok stores the expiry and the refresh; needs_sign_in takes the profile out, audited and announced once", async () => {
    const p1 = await profile();
    const p3 = await profile({ priority: 1 });
    const expires = new Date(Date.now() + 9 * DAY);
    const before = Date.now();
    const res = await health([
      { profileId: p1.profileId, state: "ok", expiresAt: expires.toISOString(), code: null },
      { profileId: p3.profileId, state: "needs_sign_in", expiresAt: null, code: "refresh_token_reused" },
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const r1 = await row(p1.id);
    expect(r1.credential_state).toBe("ok");
    expect(new Date(r1.credential_expires_at).getTime()).toBe(expires.getTime());
    expect(new Date(r1.last_refresh_at).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(r1.refresh_failures).toBe(0);
    expect(await updatedAudits(p1.id)).toEqual([]);

    const r3 = await row(p3.id);
    expect(r3).toMatchObject({ credential_state: "needs_sign_in", needs_sign_in_reason: "refresh_failed" });
    const audits = await updatedAudits(p3.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      changed: ["credentialState"],
      credentialState: "needs_sign_in",
      reason: "refresh_failed",
      source: "openclaw_cell",
    });
    expect(await alertsOf(adminA, p3.id)).toEqual([
      { accountId: p3.id, provider: "chatgpt", reason: "needs_sign_in" },
    ]);

    // The same report again changes and announces nothing more.
    await health([
      { profileId: p3.profileId, state: "needs_sign_in", expiresAt: null, code: "refresh_token_reused" },
    ]);
    expect(await updatedAudits(p3.id)).toHaveLength(1);
    expect(await alertsOf(adminA, p3.id)).toHaveLength(1);
  });

  it("an ok without a later expiry is not counted as a refresh", async () => {
    const expires = new Date(Date.now() + 5 * DAY);
    const refreshed = new Date(Date.now() - 2 * DAY);
    const p = await profile({ expiresAt: expires, lastRefreshAt: refreshed });
    await ok(health([{ profileId: p.profileId, state: "ok", expiresAt: expires.toISOString(), code: null }]));
    expect(new Date((await row(p.id)).last_refresh_at).getTime()).toBe(refreshed.getTime());
  });

  it("another organization's profile id in A's report changes nothing anywhere", async () => {
    const b = await profile({ org: orgB });
    const removed = await profile({ removed: true });
    const res = await health([
      { profileId: b.profileId, state: "needs_sign_in", expiresAt: null, code: "invalid_grant" },
      { profileId: removed.profileId, state: "needs_sign_in", expiresAt: null, code: "invalid_grant" },
      { profileId: "openai:pool-unknown", state: "needs_sign_in", expiresAt: null, code: "invalid_grant" },
    ]);
    expect(res.status).toBe(200);
    expect((await row(b.id)).credential_state).toBe("ok");
    expect((await row(removed.id)).credential_state).toBe("ok");
    expect(await updatedAudits(b.id)).toEqual([]);
  });

  // Review HI-05: transient (an outage, an unreachable host, a profile the cell's circuit breaker left untouched) is
  // counted, never turned into needs_sign_in, whatever the expiry; only a terminal verdict takes a profile out.
  it("transient never takes a profile out, whatever the expiry; it is counted and an ok resets the count", async () => {
    const past = new Date(Date.now() - HOUR).toISOString();
    const p = await profile();
    for (let i = 0; i < 4; i++)
      await ok(health([{ profileId: p.profileId, state: "transient", expiresAt: past, code: "network" }]));
    expect(await row(p.id)).toMatchObject({ credential_state: "ok", refresh_failures: 4 });

    const q = await profile({ priority: 1 });
    for (let i = 0; i < 4; i++)
      await ok(health([{ profileId: q.profileId, state: "transient", expiresAt: null, code: "unknown" }]));
    expect(await row(q.id)).toMatchObject({ credential_state: "ok", refresh_failures: 4 });
    expect(await updatedAudits(p.id)).toEqual([]);
    expect(await alertsOf(adminA, q.id)).toEqual([]);

    // An ok resets the count.
    const future = new Date(Date.now() + 2 * DAY).toISOString();
    await ok(health([{ profileId: q.profileId, state: "ok", expiresAt: future, code: null }]));
    expect((await row(q.id)).refresh_failures).toBe(0);
  });

  // Review MD-01: the keep-alive's ok can arrive after a turn reported the same profile refused again (auth_failed).
  // That verdict is lifted only by a new sign-in; any other needs-sign-in reason is revived by a refresh that worked.
  it("ok never lifts a confirmed auth_failed; it revives any other needs-sign-in reason", async () => {
    const a = await profile();
    const r = await profile({ priority: 1 });
    const future = new Date(Date.now() + 2 * DAY).toISOString();
    await ok(
      health([
        { profileId: a.profileId, state: "needs_sign_in", expiresAt: null, code: "auth_failed" },
        { profileId: r.profileId, state: "needs_sign_in", expiresAt: null, code: "fenced" },
      ]),
    );
    await ok(
      health([
        { profileId: a.profileId, state: "ok", expiresAt: future, code: null },
        { profileId: r.profileId, state: "ok", expiresAt: future, code: null },
      ]),
    );
    expect(await row(a.id)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "auth_failed",
    });
    expect(await alertsOf(adminA, a.id)).toEqual([
      { accountId: a.id, provider: "chatgpt", reason: "needs_sign_in" },
    ]);
    expect(await row(r.id)).toMatchObject({ credential_state: "ok", needs_sign_in_reason: null });
  });

  it("the code names the reason: auth_failed, refresh_token_expired → expired, missing → signed_out", async () => {
    const a = await profile();
    const e = await profile({ priority: 1 });
    const m = await profile({ priority: 2 });
    await ok(
      health([
        { profileId: a.profileId, state: "needs_sign_in", expiresAt: null, code: "auth_failed" },
        { profileId: e.profileId, state: "needs_sign_in", expiresAt: null, code: "refresh_token_expired" },
        { profileId: m.profileId, state: "needs_sign_in", expiresAt: null, code: "missing" },
      ]),
    );
    expect((await row(a.id)).needs_sign_in_reason).toBe("auth_failed");
    expect((await row(e.id)).needs_sign_in_reason).toBe("expired");
    expect((await row(m.id)).needs_sign_in_reason).toBe("signed_out");
  });

  it("an older cell's report without chatgpt changes nothing", async () => {
    const p = await profile();
    const before = await row(p.id);
    expect((await health(undefined)).status).toBe(200);
    expect(await row(p.id)).toEqual(before);
  });

  it("a cell of org B reports only on org B's profiles", async () => {
    const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await su.query(
      "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
      [orgB, sha256Hex(tokenB)],
    );
    const cellB = new FakeCellPlugin({ apiUrl: stack.baseUrl, token: tokenB });
    try {
      const a = await profile();
      const b = await profile({ org: orgB });
      await ok(
        health(
          [
            { profileId: a.profileId, state: "needs_sign_in", expiresAt: null, code: "invalid_grant" },
            { profileId: b.profileId, state: "needs_sign_in", expiresAt: null, code: "invalid_grant" },
          ],
          cellB,
        ),
      );
      expect((await row(a.id)).credential_state).toBe("ok");
      expect((await row(b.id)).credential_state).toBe("needs_sign_in");
    } finally {
      await cellB.stop();
    }
  });
});
