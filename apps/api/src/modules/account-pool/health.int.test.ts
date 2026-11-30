import { randomUUID } from "node:crypto";
import { accountPoolAccounts, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { invite, pairDevice } from "../../testing-workzone";
import {
  addClaudeToken,
  listPoolAlerts,
  markNeedsSignIn,
  type PoolAccountRow,
  type PoolHealthPorts,
  poolAlertRecipients,
  recordTransientFailure,
  selectAccount,
  setCredentialHealth,
} from "./index";

/**
 * 07.13.1.1.1-05 (D-07, D-08): one writer for a pool account's credential health on a real PostgreSQL + Redis. A
 * refused or dead credential leaves the rotation, is audited, and every active admin of the organization (the holders
 * of `provider.manage`) is told once on their `user:` stream; nobody else, and never another organization. The
 * alerts route lists what admins must act on, computed from the accounts' state.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const DAY = 86_400_000;

let stack: TestStack;
let su: pg.Client;
let ports: PoolHealthPorts;
let ana: TestClient; // admin of org A (set up the workspace)
let leo: TestClient; // developer of org A
let orgA = "";
let orgB = "";
let anaId = "";
let beaId = ""; // admin of org A
let leoId = ""; // developer of org A
let maxId = ""; // deactivated admin of org A
let zedId = ""; // admin of org B
let deviceId = "";

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const inOrg = <T>(organizationId: string, fn: (tx: Tx) => Promise<T>) =>
  stack.built.core.db.withTenant({ organizationId, userId: null }, fn) as Promise<T>;

const rowIn = async (tx: Tx, id: string): Promise<PoolAccountRow> => {
  const [row] = await tx.select().from(accountPoolAccounts).where(eq(accountPoolAccounts.id, id));
  if (!row) throw new Error(`no pool account ${id}`);
  return row;
};

const dbRow = async (id: string) =>
  (await su.query("select * from app.account_pool_accounts where id = $1", [id])).rows[0] as Json;

interface Seed {
  org?: string;
  provider?: "claude" | "chatgpt";
  kind?: "token" | "device_slot" | "cell_profile";
  label?: string;
  enabled?: boolean;
  state?: "ok" | "needs_sign_in";
  reason?: string | null;
  expiresAt?: Date | null;
  createdAt?: Date;
  removed?: boolean;
  device?: string | null;
}

const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");

async function seed(s: Seed = {}): Promise<string> {
  const kind = s.kind ?? "device_slot";
  if (kind === "token") {
    // A token row needs its sealed secret: added the admin's way, then aged by hand.
    const { secrets, audit } = stack.built.core;
    const poolPorts = { audit, secrets, realtime: ports.realtime };
    const added = await inOrg(s.org ?? orgA, (tx) =>
      addClaudeToken(tx, poolPorts, {
        label: s.label ?? "token@acme",
        token: setupToken(String.fromCharCode(65 + Math.floor(Math.random() * 26))),
      }),
    );
    await su.query(
      `update app.account_pool_accounts set enabled = $2, credential_state = $3, needs_sign_in_reason = $4,
         credential_expires_at = $5, created_at = $6, removed_at = $7 where id = $1`,
      [
        added.id,
        s.enabled ?? true,
        s.state ?? "ok",
        s.reason ?? null,
        s.expiresAt?.toISOString() ?? null,
        (s.createdAt ?? new Date()).toISOString(),
        s.removed ? new Date().toISOString() : null,
      ],
    );
    return added.id;
  }
  const provider = s.provider ?? "chatgpt";
  const id = randomUUID();
  await su.query(
    `insert into app.account_pool_accounts
       (id, organization_id, provider, kind, label, enabled, credential_state, needs_sign_in_reason,
        credential_expires_at, created_at, removed_at, device_id, slot_id, cell_profile_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      id,
      s.org ?? orgA,
      provider,
      kind,
      s.label ?? `${kind}-${id.slice(0, 8)}`,
      s.enabled ?? true,
      s.state ?? "ok",
      s.reason ?? null,
      s.expiresAt?.toISOString() ?? null,
      (s.createdAt ?? new Date()).toISOString(),
      s.removed ? new Date().toISOString() : null,
      kind === "device_slot" ? (s.device === undefined ? deviceId : s.device) : null,
      kind === "device_slot" ? randomUUID() : null,
      kind === "cell_profile" ? `openai:pool-${id}` : null,
    ],
  );
  return id;
}

const alertsOn = async (userId: string) =>
  (
    await su.query("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `user:${userId}`,
      "account_pool.alert",
    ])
  ).rows.map((r: { payload: Json }) => r.payload);

const auditsOf = async (accountId: string, action: string) =>
  (
    await su.query(
      "select action, device_id, session_id, metadata from app.audit_events where resource_id = $1 and action = $2 order by occurred_at, id",
      [accountId, action],
    )
  ).rows as Json[];

const counts = async () => ({
  alerts: Number(
    (await su.query("select count(*) from app.stream_events where type = 'account_pool.alert'")).rows[0]
      .count,
  ),
  audits: Number(
    (
      await su.query(
        "select count(*) from app.audit_events where action in ('account_pool.account_updated', 'account_pool.limited')",
      )
    ).rows[0].count,
  ),
});

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ports = { audit: stack.built.core.audit, realtime: stack.built.core.realtime };
  ana = new TestClient(stack.baseUrl);
  const setup = await ok(
    ana.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Ana Ruiz",
      email: "ana@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgA = setup.organization.id;
  anaId = setup.user.id;
  ({ userId: beaId } = await invite(stack, ana, "bea@example.test", "Bea", "admin"));
  ({ client: leo, userId: leoId } = await invite(stack, ana, "leo@example.test", "Leo", "developer"));
  ({ userId: maxId } = await invite(stack, ana, "max@example.test", "Max", "admin"));
  await su.query("update app.org_members set deactivated_at = now() where user_id = $1", [maxId]);
  deviceId = (await pairDevice(stack, leo, "Build box")).deviceId;

  // Org B with its own admin: never a recipient of A's alerts, its accounts never in A's list.
  orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  zedId = (
    await su.query(
      "insert into auth.user (id, name, email) values (gen_random_uuid(), 'Zed', 'zed@example.test') returning id",
    )
  ).rows[0].id as string;
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Zed', 'admin')",
    [orgB, zedId],
  );
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

beforeEach(async () => {
  await su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
  await su.query("delete from app.stream_events where type = 'account_pool.alert'");
});

describe("recipients are the organization's active admins (T-07.13.1.1.1-05-01)", () => {
  it("lists Ana and Bea in ascending id order: not the developer, the deactivated admin or org B's admin", async () => {
    const recipients = await inOrg(orgA, (tx) => poolAlertRecipients(tx));
    expect(recipients).toEqual([anaId, beaId].sort());
    expect(await inOrg(orgB, (tx) => poolAlertRecipients(tx))).toEqual([zedId]);
  });
});

describe("a refused Work Zone account leaves the rotation and every admin is told (D-08)", () => {
  it("markNeedsSignIn: needs_sign_in / auth_failed, one limited audit, one alert per admin, skipped by selection", async () => {
    const slot = await seed({ label: "ops@acme" });
    const report = { now: new Date(), deviceId, sessionId: null };
    const result = await inOrg(orgA, async (tx) =>
      markNeedsSignIn(tx, ports, { ...report, account: await rowIn(tx, slot) }),
    );
    expect(result).toEqual({ until: null, changed: true });
    expect(await dbRow(slot)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "auth_failed",
    });
    const limited = await auditsOf(slot, "account_pool.limited");
    expect(limited).toHaveLength(1);
    expect(limited[0]!.metadata).toMatchObject({ reason: "auth_failed", accountId: slot, label: "ops@acme" });
    const alert = { accountId: slot, provider: "chatgpt", reason: "needs_sign_in" };
    expect(await alertsOn(anaId)).toEqual([alert]);
    expect(await alertsOn(beaId)).toEqual([alert]);
    expect(await alertsOn(leoId)).toEqual([]);
    expect(await alertsOn(maxId)).toEqual([]);
    expect(await alertsOn(zedId)).toEqual([]);
    const picked = await inOrg(orgA, (tx) =>
      selectAccount(tx, { provider: "chatgpt", deviceId, consumer: "work_zone", now: new Date() }),
    );
    expect("row" in picked).toBe(false);

    // The same report again writes, audits and announces nothing.
    const before = await counts();
    const again = await inOrg(orgA, async (tx) =>
      markNeedsSignIn(tx, ports, { ...report, account: await rowIn(tx, slot) }),
    );
    expect(again.changed).toBe(false);
    expect(await counts()).toEqual(before);
  });

  it("setCredentialHealth(ok): reason cleared, failures reset, one account_updated audit and a resolved alert", async () => {
    const slot = await seed({ state: "needs_sign_in", reason: "auth_failed" });
    await su.query("update app.account_pool_accounts set refresh_failures = 2 where id = $1", [slot]);
    const refreshedAt = new Date(Date.now() - 1000);
    const res = await inOrg(orgA, async (tx) =>
      setCredentialHealth(tx, ports, await rowIn(tx, slot), { state: "ok", source: "device", refreshedAt }),
    );
    expect(res).toEqual({ changed: true, stateChanged: true });
    const row = await dbRow(slot);
    expect(row).toMatchObject({ credential_state: "ok", needs_sign_in_reason: null, refresh_failures: 0 });
    expect(new Date(row.last_refresh_at).getTime()).toBe(refreshedAt.getTime());
    const audits = await auditsOf(slot, "account_pool.account_updated");
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toEqual({
      provider: "chatgpt",
      kind: "device_slot",
      label: row.label,
      changed: ["credentialState"],
      credentialState: "ok",
      reason: null,
      source: "device",
    });
    const resolved = { accountId: slot, provider: "chatgpt", reason: "resolved" };
    expect(await alertsOn(anaId)).toEqual([resolved]);
    expect(await alertsOn(beaId)).toEqual([resolved]);
    expect(await alertsOn(leoId)).toEqual([]);

    // Ok again with nothing new: nothing written.
    const before = await counts();
    const same = await inOrg(orgA, async (tx) =>
      setCredentialHealth(tx, ports, await rowIn(tx, slot), { state: "ok", source: "device" }),
    );
    expect(same).toEqual({ changed: false, stateChanged: false });
    expect(await counts()).toEqual(before);
  });

  it("only a new expiry or refresh time on an ok row: the columns, no audit, no alert", async () => {
    const profile = await seed({ kind: "cell_profile" });
    const before = await counts();
    const expiresAt = new Date(Date.now() + 10 * DAY);
    const refreshedAt = new Date();
    const res = await inOrg(orgA, async (tx) =>
      setCredentialHealth(tx, ports, await rowIn(tx, profile), {
        state: "ok",
        source: "openclaw_cell",
        expiresAt,
        refreshedAt,
      }),
    );
    expect(res).toEqual({ changed: true, stateChanged: false });
    const row = await dbRow(profile);
    expect(new Date(row.credential_expires_at).getTime()).toBe(expiresAt.getTime());
    expect(new Date(row.last_refresh_at).getTime()).toBe(refreshedAt.getTime());
    expect(await counts()).toEqual(before);
  });

  it("needs_sign_in through the writer: audited with reason and source, announced once", async () => {
    const profile = await seed({ kind: "cell_profile", label: "bots@acme" });
    const flip = () =>
      inOrg(orgA, async (tx) =>
        setCredentialHealth(tx, ports, await rowIn(tx, profile), {
          state: "needs_sign_in",
          reason: "signed_out",
          source: "openclaw_cell",
        }),
      );
    expect(await flip()).toEqual({ changed: true, stateChanged: true });
    expect(await flip()).toEqual({ changed: false, stateChanged: false });
    expect(await dbRow(profile)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "signed_out",
    });
    const audits = await auditsOf(profile, "account_pool.account_updated");
    expect(audits.map((a) => a.metadata)).toEqual([
      {
        provider: "chatgpt",
        kind: "cell_profile",
        label: "bots@acme",
        changed: ["credentialState"],
        credentialState: "needs_sign_in",
        reason: "signed_out",
        source: "openclaw_cell",
      },
    ]);
    expect(await alertsOn(anaId)).toEqual([
      { accountId: profile, provider: "chatgpt", reason: "needs_sign_in" },
    ]);
  });
});

describe("transient refresh failures (D-08, T-07.13.1.1.1-05-04)", () => {
  const fail = (id: string, reportedExpiresAt: Date | null) =>
    inOrg(orgA, async (tx) =>
      recordTransientFailure(tx, ports, await rowIn(tx, id), {
        reportedExpiresAt,
        now: new Date(),
        source: "openclaw_cell",
      }),
    );

  it("three in a row flip only once the reported expiry has passed; a future one keeps the account", async () => {
    const profile = await seed({ kind: "cell_profile" });
    const future = new Date(Date.now() + DAY);
    expect(await fail(profile, future)).toEqual({ failures: 1, flipped: false });
    expect(await fail(profile, future)).toEqual({ failures: 2, flipped: false });
    expect(await dbRow(profile)).toMatchObject({ credential_state: "ok", refresh_failures: 2 });
    expect(await fail(profile, future)).toEqual({ failures: 3, flipped: false });
    expect(await dbRow(profile)).toMatchObject({ credential_state: "ok", refresh_failures: 3 });
    expect(await alertsOn(anaId)).toEqual([]);

    const past = new Date(Date.now() - 60_000);
    expect(await fail(profile, past)).toEqual({ failures: 4, flipped: true });
    const row = await dbRow(profile);
    expect(row).toMatchObject({ credential_state: "needs_sign_in", needs_sign_in_reason: "refresh_failed" });
    expect(new Date(row.credential_expires_at).getTime()).toBe(past.getTime());
    expect((await auditsOf(profile, "account_pool.account_updated")).map((a) => a.metadata.reason)).toEqual([
      "refresh_failed",
    ]);
    expect(await alertsOn(anaId)).toEqual([
      { accountId: profile, provider: "chatgpt", reason: "needs_sign_in" },
    ]);
  });

  it("the third failure with a reported past expiry flips at once", async () => {
    const profile = await seed({ kind: "cell_profile" });
    const past = new Date(Date.now() - DAY);
    await fail(profile, past);
    await fail(profile, past);
    expect((await dbRow(profile)).credential_state).toBe("ok");
    expect(await fail(profile, past)).toEqual({ failures: 3, flipped: true });
    expect(await alertsOn(beaId)).toHaveLength(1);
  });

  it("without a reported expiry the stored one decides; an unknown expiry counts as passed", async () => {
    const keeps = await seed({ kind: "cell_profile", expiresAt: new Date(Date.now() + DAY) });
    const flips = await seed({ kind: "cell_profile", expiresAt: new Date(Date.now() - DAY) });
    const unknown = await seed({ kind: "cell_profile", expiresAt: null });
    for (let i = 0; i < 3; i++) {
      await fail(keeps, null);
      await fail(flips, null);
      await fail(unknown, null);
    }
    expect(await dbRow(keeps)).toMatchObject({ credential_state: "ok", refresh_failures: 3 });
    expect(await dbRow(flips)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "refresh_failed",
    });
    expect(await dbRow(unknown)).toMatchObject({
      credential_state: "needs_sign_in",
      needs_sign_in_reason: "refresh_failed",
    });
  });

  it("any success resets the count", async () => {
    const profile = await seed({ kind: "cell_profile" });
    await fail(profile, null);
    await fail(profile, null);
    await inOrg(orgA, async (tx) =>
      setCredentialHealth(tx, ports, await rowIn(tx, profile), { state: "ok", source: "openclaw_cell" }),
    );
    expect((await dbRow(profile)).refresh_failures).toBe(0);
    await fail(profile, null);
    await fail(profile, null);
    expect((await dbRow(profile)).credential_state).toBe("ok");
  });

  it("another organization's account is never written (RLS)", async () => {
    const theirs = await seed({ org: orgB, kind: "cell_profile" });
    await expect(inOrg(orgA, (tx) => rowIn(tx, theirs))).rejects.toThrow(/no pool account/);
    const row = await inOrg(orgB, (tx) => rowIn(tx, theirs));
    // A row read elsewhere, written from A's transaction: RLS hides it, nothing changes.
    const res = await inOrg(orgA, (tx) =>
      setCredentialHealth(
        tx,
        ports,
        { ...row },
        { state: "needs_sign_in", reason: "auth_failed", source: "device" },
      ),
    );
    expect(res.changed).toBe(false);
    expect((await dbRow(theirs)).credential_state).toBe("ok");
    expect(await alertsOn(anaId)).toEqual([]);
    expect(await alertsOn(zedId)).toEqual([]);
  });
});

describe("GET /account-pool/alerts (D-07, D-08)", () => {
  it("lists what admins must act on; a member gets 403; another organization's accounts never appear", async () => {
    const slot = await seed({ state: "needs_sign_in", reason: "auth_failed", label: "slot@acme" });
    const soon = await seed({
      kind: "token",
      label: "soon@acme",
      expiresAt: new Date(Date.now() + 20 * DAY),
    });
    const old = await seed({ kind: "token", label: "old@acme", createdAt: new Date(Date.now() - 370 * DAY) });
    await seed({ kind: "token", label: "later@acme", expiresAt: new Date(Date.now() + 60 * DAY) });
    await seed({ state: "needs_sign_in", reason: "auth_failed", enabled: false, label: "off@acme" });
    await seed({ state: "needs_sign_in", reason: "auth_failed", removed: true, label: "gone@acme" });
    await seed({
      org: orgB,
      kind: "cell_profile",
      state: "needs_sign_in",
      reason: "auth_failed",
      label: "b@evil",
    });
    await seed({ org: orgB, kind: "token", expiresAt: new Date(Date.now() + DAY), label: "b-token@evil" });

    const res = await fetch(`${stack.baseUrl}/api/v1/account-pool/alerts`, {
      headers: { origin: "http://localhost:3999", cookie: ana.cookieHeader },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Json;
    const byId = new Map((body.alerts as Json[]).map((a) => [a.accountId, a]));
    expect([...byId.keys()].sort()).toEqual([slot, soon, old].sort());
    expect(byId.get(slot)).toMatchObject({
      provider: "chatgpt",
      kind: "device_slot",
      label: "slot@acme",
      reason: "needs_sign_in",
      needsSignInReason: "auth_failed",
    });
    expect(byId.get(soon)).toMatchObject({ kind: "token", reason: "expires_soon", needsSignInReason: null });
    expect(byId.get(soon)!.since).toBe(byId.get(soon)!.expiresAt);
    const oldRow = await dbRow(old);
    expect(byId.get(old)).toMatchObject({
      reason: "expired",
      expiresAt: new Date(new Date(oldRow.created_at).getTime() + 365 * DAY).toISOString(),
    });
    expect(JSON.stringify(body)).not.toMatch(/sk-ant|secret/i);

    expect((await leo.request("GET", "/api/v1/account-pool/alerts")).status).toBe(403);
    // Org B's own admin sees only org B's (computed in its tenant transaction).
    const theirs = await inOrg(orgB, (tx) => listPoolAlerts(tx, new Date()));
    expect(theirs.alerts.map((a) => a.label).sort()).toEqual(["b-token@evil", "b@evil"]);
  });
});
