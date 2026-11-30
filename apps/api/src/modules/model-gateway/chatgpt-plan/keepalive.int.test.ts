import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../../testing";
import { type AiStack, startAiStack } from "../../../testing-ai";
import { invite } from "../../../testing-workzone";
import { chatgptKeepAliveKey, chatgptKeepAliveTick, keepAliveCredential } from "./credentials";

/**
 * 07.13.1.1.1-06 Task 3 (D-09, ADR-0017): the members' own ChatGPT sign-ins never lapse from disuse. A daily tick
 * enqueues one job per due credential, spread over an hour; each job renews its credential through the serialized
 * refresh (one refresher across instances), forced only while the row is still due under its lock. A dead grant needs
 * a reconnect (the existing audit); an outage leaves it for the next day. Real PostgreSQL + Redis and the in-process
 * fake SIWC server; no real OpenAI endpoint, and no token in any log line.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const LONG_LIVED = { expires_in: 10 * 86_400 };

let stack: AiStack;
let su: pg.Client;
let sam: TestClient;
let samId = "";
let orgId = "";
let orgB = "";

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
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

async function signIn(as: TestClient): Promise<Json> {
  const start = await ok(as.request("POST", "/api/v1/me/model-credentials/chatgpt/start", {}));
  const res = await fetch(start.authorizeUrl, { redirect: "manual" });
  return ok(
    as.request("POST", "/api/v1/me/model-credentials/chatgpt/complete", {
      flowId: start.flowId,
      redirectUrl: res.headers.get("location") ?? "",
    }),
  );
}

const credential = async (userId: string) =>
  (await su.query("select * from app.user_model_credentials where user_id = $1", [userId])).rows[0] as Json;

async function bundleOf(userId: string): Promise<Json | null> {
  const cred = await credential(userId);
  if (!cred?.secret_id) return null;
  const { core } = stack.built;
  return core.db.withTenant({ organizationId: orgId }, async (tx) =>
    JSON.parse(await core.secrets.revealSealed(tx, cred.secret_id, `${orgId}:${userId}:chatgpt_plan`)),
  );
}

/** Makes the member's credential look untouched for `days` (due for a keep-alive). */
const age = (userId: string, days: number) =>
  su.query(
    "update app.user_model_credentials set updated_at = now() - make_interval(days => $2) where user_id = $1",
    [userId, days],
  );

const refreshFailedAudits = async () =>
  (await su.query("select metadata from app.audit_events where action = 'ai_credential.refresh_failed'"))
    .rows;

const target = async (userId: string) => {
  const cred = await credential(userId);
  return { organizationId: cred.organization_id as string, userId, credentialId: cred.id as string };
};

beforeAll(async () => {
  stack = await startAiStack();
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
  orgId = setup.organization.id;
  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam Rivera", "standard"));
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

describe("the daily tick spreads one job per due credential over an hour (D-09)", () => {
  it("60 due credentials across two organizations: two chunks, 60 single jobs; a second tick adds none", async () => {
    // Rows only (the tick reads ids): 40 in this organization, 20 in org B, all untouched for 4 days; plus one fresh
    // and one needing a reconnect, which are not due.
    const seeded: Array<{ id: string; org: string }> = [];
    const seed = async (org: string, over: { status?: string; updatedDaysAgo?: number } = {}) => {
      const secretId = randomUUID();
      await su.query(
        "insert into app.secrets (id, organization_id, name, kind, provider, ciphertext, iv, tag) values ($1, $2, 'ChatGPT plan sign-in', 'user_model_credential', 'chatgpt_plan', 'c', 'i', 't')",
        [secretId, org],
      );
      const id = randomUUID();
      await su.query(
        `insert into app.user_model_credentials (id, organization_id, user_id, provider, secret_id, status, access_expires_at, updated_at)
         values ($1, $2, $3, 'chatgpt_plan', $4, $5, now() + interval '9 days', now() - make_interval(days => $6))`,
        [id, org, randomUUID(), secretId, over.status ?? "connected", over.updatedDaysAgo ?? 4],
      );
      return id;
    };
    for (let i = 0; i < 40; i++) seeded.push({ id: await seed(orgId), org: orgId });
    for (let i = 0; i < 20; i++) seeded.push({ id: await seed(orgB), org: orgB });
    const freshOne = await seed(orgId, { updatedDaysAgo: 0 });
    const deadOne = await seed(orgId, { status: "needs_reconnect" });

    const now = new Date();
    expect(await chatgptKeepAliveTick(stack.built.core, now)).toEqual({ listed: 60, queued: 60, chunks: 2 });
    const jobs = (
      await su.query(
        "select data, start_after, singleton_key from pgboss.job where name = 'chatgpt_plan.keepalive' and state = 'created'",
      )
    ).rows as Json[];
    expect(jobs).toHaveLength(60);
    const byId = new Map(seeded.map((s) => [s.id, s.org]));
    for (const job of jobs) {
      expect(byId.get(job.data.credentialId)).toBe(job.data.organizationId);
      expect(Object.keys(job.data).sort()).toEqual(["credentialId", "organizationId", "userId"]);
      expect(job.singleton_key).toBe(chatgptKeepAliveKey(job.data.credentialId));
      const at = new Date(job.start_after).getTime();
      expect(at).toBeGreaterThanOrEqual(now.getTime() - 1000);
      expect(at).toBeLessThan(now.getTime() + HOUR);
    }
    expect(jobs.map((j) => j.data.credentialId)).not.toContain(freshOne);
    expect(jobs.map((j) => j.data.credentialId)).not.toContain(deadOne);
    // The day's renewals spread: not all at the same instant.
    expect(new Set(jobs.map((j) => new Date(j.start_after).getTime())).size).toBeGreaterThan(30);

    // A repeated tick before they ran adds no duplicate.
    expect((await chatgptKeepAliveTick(stack.built.core, now)).queued).toBe(0);
    expect(
      (await su.query("select count(*)::int as n from pgboss.job where name = 'chatgpt_plan.keepalive'"))
        .rows[0].n,
    ).toBe(60);

    await su.query("delete from pgboss.job where name = 'chatgpt_plan.keepalive'");
    await su.query("delete from app.user_model_credentials where user_id <> $1", [samId]);
  });
});

describe("each job renews its member's sign-in through the serialized refresh (D-09)", () => {
  it("a due credential with a fresh access token is refreshed once: the refresh token rotates, the bundle is replaced", async () => {
    // Access tokens of ten days (as ChatGPT issues), so a renewed one is not due again the same day.
    await scenario(LONG_LIVED);
    await signIn(sam);
    await age(samId, 4);
    const before = { cred: await credential(samId), bundle: await bundleOf(samId), stats: await stats() };
    expect(Date.parse(before.bundle?.expiresAt) - Date.now()).toBeGreaterThan(9 * DAY);

    expect(await keepAliveCredential(stack.built.core, await target(samId))).toBe("refreshed");
    const after = { cred: await credential(samId), bundle: await bundleOf(samId), stats: await stats() };
    expect(after.stats.refresh - before.stats.refresh).toBe(1);
    expect(after.bundle?.refreshToken).not.toBe(before.bundle?.refreshToken);
    expect(after.cred.secret_id).not.toBe(before.cred.secret_id);
    expect(after.cred.status).toBe("connected");
    expect(new Date(after.cred.updated_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const gone = await su.query("select 1 from app.secrets where id = $1", [before.cred.secret_id]);
    expect(gone.rowCount).toBe(0);

    // Not due any more: nothing is refreshed.
    expect(await keepAliveCredential(stack.built.core, await target(samId))).toBe("fresh");
    expect((await stats()).refresh).toBe(after.stats.refresh);
  });

  it("two concurrent keep-alives make exactly one endpoint call", async () => {
    await age(samId, 4);
    const t = await target(samId);
    const before = (await stats()).refresh;
    const outcomes = await Promise.all([
      keepAliveCredential(stack.built.core, t),
      keepAliveCredential(stack.built.core, t),
    ]);
    expect(outcomes.sort()).toEqual(["fresh", "refreshed"]);
    expect((await stats()).refresh - before).toBe(1);
    expect((await credential(samId)).status).toBe("connected");
  });

  it("a payload naming another organization or another member finds nothing and refreshes nothing", async () => {
    await age(samId, 4);
    const t = await target(samId);
    const before = (await stats()).refresh;
    expect(await keepAliveCredential(stack.built.core, { ...t, organizationId: orgB })).toBe("skipped");
    expect(await keepAliveCredential(stack.built.core, { ...t, userId: randomUUID() })).toBe("skipped");
    expect((await stats()).refresh).toBe(before);
  });

  it("the chatgpt_plan.keepalive job runs the keep-alive", async () => {
    await age(samId, 4);
    const t = await target(samId);
    const before = (await stats()).refresh;
    await stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, (tx) =>
      stack.built.core.jobs.sendInTx(tx, "chatgpt_plan.keepalive", t),
    );
    expect(await stack.built.core.jobs.drain("chatgpt_plan.keepalive")).toBe(1);
    expect((await stats()).refresh - before).toBe(1);
  });

  it("an outage (503) leaves it unchanged for the next day: no audit, logged with the credential id and code only", async () => {
    await age(samId, 4);
    const t = await target(samId);
    const before = await credential(samId);
    const audits = (await refreshFailedAudits()).length;
    await scenario({ ...LONG_LIVED, token_unavailable: true });
    try {
      expect(await keepAliveCredential(stack.built.core, t)).toBe("transient");
    } finally {
      await scenario(LONG_LIVED);
    }
    const now = await credential(samId);
    expect(now.status).toBe("connected");
    expect(now.secret_id).toBe(before.secret_id);
    expect((await refreshFailedAudits()).length).toBe(audits);
    const line = stack.logs.find((l) => l.includes("chatgpt plan keep-alive refresh failed"));
    expect(line).toBeDefined();
    expect(line).toContain(t.credentialId);
  });

  it("a dead grant (invalid_grant) needs a reconnect: secret deleted, one ai_credential.refresh_failed audit", async () => {
    await age(samId, 4);
    const t = await target(samId);
    const cred = await credential(samId);
    const bundle = await bundleOf(samId);
    // The auth server no longer honours the refresh token (revoked elsewhere).
    await fetch(`${siwc()}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: bundle?.refreshToken, client_id: bundle?.clientId }),
    });
    const audits = (await refreshFailedAudits()).length;
    expect(await keepAliveCredential(stack.built.core, t)).toBe("needs_reconnect");
    expect(await credential(samId)).toMatchObject({
      status: "needs_reconnect",
      secret_id: null,
      last_error: "invalid_grant",
    });
    expect((await su.query("select 1 from app.secrets where id = $1", [cred.secret_id])).rowCount).toBe(0);
    const added = (await refreshFailedAudits()).slice(audits);
    expect(added).toEqual([{ metadata: { provider: "chatgpt_plan", reason: "invalid_grant" } }]);

    // Already needing a reconnect: the next keep-alive does nothing.
    expect(await keepAliveCredential(stack.built.core, t)).toBe("skipped");
  });

  it("no log line carries a token (sentinel)", () => {
    expect(stack.logs.length).toBeGreaterThan(0);
    const all = stack.logs.join("\n");
    expect(all).not.toContain("fake-plan-");
    expect(all).not.toContain("fake-refresh-");
  });
});
