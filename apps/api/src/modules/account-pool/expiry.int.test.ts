import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { addClaudeToken, runTokenExpiryPass } from "./index";

/**
 * 07.13.1.1.1-06 Task 3 (D-07): the daily Claude setup-token expiry pass on a real PostgreSQL + Redis. Admins hear
 * about a token a month and a week before it ends (once each), and it leaves the pool when it ends (audited and
 * announced); a second run the same day changes nothing; another organization's tokens are decided in their own
 * transaction and never announced to this organization's admins.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const DAY = 86_400_000;

let stack: TestStack;
let su: pg.Client;
let orgA = "";
let orgB = "";
let adminA = "";

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const setupToken = () => ["sk", "ant", "oat01", randomUUID().replaceAll("-", "").repeat(2)].join("-");

/** A Claude token added the admin's way, then dated by hand. */
async function token(
  org: string,
  label: string,
  s: { expiresAt?: Date | null; createdAt?: Date; warned?: 30 | 7 | null },
): Promise<string> {
  const { core } = stack.built;
  const added = await core.db.withTenant({ organizationId: org, userId: null }, (tx) =>
    addClaudeToken(
      tx,
      { audit: core.audit, secrets: core.secrets, realtime: core.realtime },
      {
        label,
        token: setupToken(),
      },
    ),
  );
  await su.query(
    "update app.account_pool_accounts set credential_expires_at = $2, created_at = $3, expiry_warned_days = $4 where id = $1",
    [
      added.id,
      s.expiresAt?.toISOString() ?? null,
      (s.createdAt ?? new Date()).toISOString(),
      s.warned ?? null,
    ],
  );
  return added.id;
}

const row = async (id: string) =>
  (await su.query("select * from app.account_pool_accounts where id = $1", [id])).rows[0] as Json;

const alertsFor = async (accountId: string) =>
  (
    await su.query(
      "select stream_id, payload from app.stream_events where type = 'account_pool.alert' and payload->>'accountId' = $1 order by seq",
      [accountId],
    )
  ).rows as Json[];

const auditsOf = async (accountId: string) =>
  (
    await su.query(
      "select organization_id, metadata from app.audit_events where resource_id = $1 and action = 'account_pool.account_updated' order by occurred_at, id",
      [accountId],
    )
  ).rows as Json[];

beforeAll(async () => {
  stack = await startTestStack();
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
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Org B', $2)", [
    orgB,
    `b-${orgB}`,
  ]);
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("the daily Claude token expiry pass (D-07)", () => {
  let soon = "";
  let weekWarned30 = "";
  let weekWarned7 = "";
  let far = "";
  let old = "";
  let foreign = "";

  it("warns once at 30 and once at 7 days, expires a token past its lifetime, and leaves the rest alone", async () => {
    const now = new Date();
    soon = await token(orgA, "soon@acme", { expiresAt: new Date(now.getTime() + 25 * DAY) });
    weekWarned30 = await token(orgA, "week30@acme", {
      expiresAt: new Date(now.getTime() + 6 * DAY),
      warned: 30,
    });
    weekWarned7 = await token(orgA, "week7@acme", {
      expiresAt: new Date(now.getTime() + 6 * DAY),
      warned: 7,
    });
    far = await token(orgA, "far@acme", { expiresAt: new Date(now.getTime() + 90 * DAY) });
    // No stored expiry: created 366 days ago, so its 365-day lifetime has passed.
    old = await token(orgA, "old@acme", { createdAt: new Date(now.getTime() - 366 * DAY) });
    foreign = await token(orgB, "b@b.test", { expiresAt: new Date(now.getTime() + 25 * DAY) });

    const res = await runTokenExpiryPass(stack.built.core, now);
    expect(res).toEqual({ expired: 1, warned: 3 });

    expect((await row(soon)).expiry_warned_days).toBe(30);
    expect((await alertsFor(soon)).map((a) => [a.stream_id, a.payload])).toEqual([
      [`user:${adminA}`, { accountId: soon, provider: "claude", reason: "expires_soon" }],
    ]);
    expect((await row(weekWarned30)).expiry_warned_days).toBe(7);
    expect((await alertsFor(weekWarned30)).map((a) => a.payload.reason)).toEqual(["expires_soon"]);
    expect((await row(weekWarned7)).expiry_warned_days).toBe(7);
    expect(await alertsFor(weekWarned7)).toEqual([]);
    expect((await row(far)).expiry_warned_days).toBeNull();
    expect(await alertsFor(far)).toEqual([]);

    expect(await row(old)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "expired",
    });
    const audits = await auditsOf(old);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organization_id: orgA,
      metadata: { credentialState: "needs_sign_in", reason: "expired", source: "expiry" },
    });
    expect((await alertsFor(old)).map((a) => a.payload)).toEqual([
      { accountId: old, provider: "claude", reason: "needs_sign_in" },
    ]);

    // Org B's token is decided in org B (no admin there to tell; none of A's admins hear of it).
    expect((await row(foreign)).expiry_warned_days).toBe(30);
    expect(await alertsFor(foreign)).toEqual([]);
  });

  // Review LO-01: the alert list hides disabled tokens, so their warnings and expiry would be alerts admins cannot see.
  it("a disabled token is neither warned nor expired", async () => {
    const now = new Date();
    const warnable = await token(orgA, "off-soon@acme", { expiresAt: new Date(now.getTime() + 20 * DAY) });
    const expirable = await token(orgA, "off-old@acme", { expiresAt: new Date(now.getTime() - DAY) });
    await su.query("update app.account_pool_accounts set enabled = false where id = any($1)", [
      [warnable, expirable],
    ]);
    await runTokenExpiryPass(stack.built.core, now);
    expect((await row(warnable)).expiry_warned_days).toBeNull();
    expect((await row(expirable)).credential_state).toBe("ok");
    expect(await alertsFor(warnable)).toEqual([]);
    expect(await alertsFor(expirable)).toEqual([]);
  });

  it("a second run the same day changes and announces nothing", async () => {
    const before = await su.query(
      "select count(*)::int as n from app.stream_events where type = 'account_pool.alert'",
    );
    const audits = await su.query(
      "select count(*)::int as n from app.audit_events where action = 'account_pool.account_updated'",
    );
    expect(await runTokenExpiryPass(stack.built.core)).toEqual({ expired: 0, warned: 0 });
    expect(
      (await su.query("select count(*)::int as n from app.stream_events where type = 'account_pool.alert'"))
        .rows[0].n,
    ).toBe(before.rows[0].n);
    expect(
      (
        await su.query(
          "select count(*)::int as n from app.audit_events where action = 'account_pool.account_updated'",
        )
      ).rows[0].n,
    ).toBe(audits.rows[0].n);
  });

  it("the account_pool.daily job runs the pass", async () => {
    const t = await token(orgA, "job@acme", { expiresAt: new Date(Date.now() + 20 * DAY) });
    await stack.built.core.db.withTenant({ organizationId: orgA, userId: null }, (tx) =>
      stack.built.core.jobs.sendInTx(tx, "account_pool.daily", {}),
    );
    expect(await stack.built.core.jobs.drain("account_pool.daily")).toBe(1);
    expect((await row(t)).expiry_warned_days).toBe(30);
  });
});
