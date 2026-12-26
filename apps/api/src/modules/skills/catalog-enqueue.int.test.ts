import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import {
  catalogVariant,
  fails,
  ok,
  type Res,
  type SkillsStack,
  startSkillsStack,
} from "../../testing-skills";
import { catalogSkills } from "./catalog";
import { enqueueCatalogSync, enqueueCatalogSyncForAll } from "./catalog-sync";

/**
 * Phase 07.45-03 (D-10, D-37; RESEARCH Pitfall 1): every organization gets one `skills.catalog_sync` job per build at API
 * start (`enqueueCatalogSyncForAll`, which onReady starts with the worker on) and a new organization gets one right
 * after `POST /api/v1/setup`. The job is keyed by organization and build and throttled for an hour, so repeated starts
 * with the same build queue nothing more while a new build queues at once. A failing enqueue never fails the setup.
 * `POST /test/skills/catalog-sync` syncs the caller's organization on demand, only with test routes on.
 */

const SINGLETON = (org: string, buildHash: string) => `skills.catalog_sync:${org}:${buildHash.slice(0, 12)}`;

async function queued(su: pg.Client, org: string): Promise<number> {
  const res = await su.query(
    `select count(*)::int as n from pgboss.job
      where name = 'skills.catalog_sync' and data->>'organizationId' = $1 and state = 'created'`,
    [org],
  );
  return (res.rows[0] as { n: number }).n;
}

async function withKey(su: pg.Client, key: string): Promise<number> {
  const res = await su.query(
    "select count(*)::int as n from pgboss.job where name = 'skills.catalog_sync' and singleton_key = $1",
    [key],
  );
  return (res.rows[0] as { n: number }).n;
}

async function catalogRowCount(su: pg.Client, org: string): Promise<number> {
  const res = await su.query(
    "select count(*)::int as n from app.skills where organization_id = $1 and catalog_key is not null",
    [org],
  );
  return (res.rows[0] as { n: number }).n;
}

describe("catalog sync enqueue and the test route (skills stack)", () => {
  let s: SkillsStack;

  beforeAll(async () => {
    s = await startSkillsStack();
  }, 240_000);

  afterAll(async () => {
    await s?.stop();
  });

  it("POST /test/skills/catalog-sync syncs the caller's own organization and answers whether anything changed", async () => {
    const catalog = await catalogSkills();
    expect(await catalogRowCount(s.su, s.orgB)).toBe(0);
    expect(await ok(s.leo.request("POST", "/api/v1/test/skills/catalog-sync", {}) as Promise<Res>)).toEqual({
      changed: true,
    });
    expect(await catalogRowCount(s.su, s.orgB)).toBe(catalog.skills.size);
    expect(await ok(s.leo.request("POST", "/api/v1/test/skills/catalog-sync", {}) as Promise<Res>)).toEqual({
      changed: false,
    });
    // Only the caller's organization: Leo's call never touched organization A.
    expect(await catalogRowCount(s.su, s.orgA)).toBe(0);
    await fails(
      new TestClient(s.stack.baseUrl).request("POST", "/api/v1/test/skills/catalog-sync", {}) as Promise<Res>,
      401,
    );
  });

  it("two boot enqueues leave exactly one queued job per organization; draining materializes each catalog", async () => {
    const { core } = s.stack.built;
    const catalog = await catalogSkills();
    // The setup that made the fixture already queued organization A's job (the same build): start from none.
    await s.su.query("delete from pgboss.job where name = 'skills.catalog_sync'");
    const orgs = (await s.su.query("select id from auth.organization order by id")).rows.map(
      (r) => r.id as string,
    );
    expect(orgs).toEqual(expect.arrayContaining([s.orgA, s.orgB]));

    expect(await enqueueCatalogSyncForAll(core)).toBe(orgs.length);
    expect(await enqueueCatalogSyncForAll(core)).toBe(orgs.length);
    for (const org of orgs) {
      expect(await queued(s.su, org), org).toBe(1);
      expect(await withKey(s.su, SINGLETON(org, catalog.buildHash)), org).toBe(1);
    }

    expect(await core.jobs.drain("skills.catalog_sync")).toBe(orgs.length);
    for (const org of orgs) expect(await catalogRowCount(s.su, org), org).toBe(catalog.skills.size);
    // A start again within the hour with the same build: the throttle covers the finished job too.
    await enqueueCatalogSyncForAll(core);
    for (const org of orgs) expect(await queued(s.su, org), org).toBe(0);
  });

  it("a different build queues a new job for the organization at once", async () => {
    const { core } = s.stack.built;
    const real = await catalogSkills();
    const next = await catalogVariant(real, { drop: ["weekly-planning"] });
    expect(next.buildHash).not.toBe(real.buildHash);

    await enqueueCatalogSync(core, s.orgA, next);
    await enqueueCatalogSync(core, s.orgA, next);
    expect(await queued(s.su, s.orgA)).toBe(1);
    expect(await withKey(s.su, SINGLETON(s.orgA, next.buildHash))).toBe(1);
    expect(await withKey(s.su, SINGLETON(s.orgA, real.buildHash))).toBe(1);
    await s.su.query("delete from pgboss.job where name = 'skills.catalog_sync' and state = 'created'");
  });
});

async function freshStack(env: Record<string, string>): Promise<{
  stack: TestStack;
  su: pg.Client;
  logs: string[];
}> {
  const logs: string[] = [];
  const stack = await startTestStack({
    env: { OCW_MODEL_PROVIDER: "mock", LOG_LEVEL: "info", ...env },
    logStream: { write: (line: string) => void logs.push(line) },
  });
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  return { stack, su, logs };
}

function setupBody(email: string) {
  return {
    token: TEST_SETUP_TOKEN,
    name: "Sam Admin",
    email,
    password: "correct-horse-battery",
    orgName: "Fresh Co",
  };
}

describe("setup queues the new organization's catalog sync (fresh instance, test routes off)", () => {
  let f: Awaited<ReturnType<typeof freshStack>>;

  beforeAll(async () => {
    f = await freshStack({ OCW_TEST_ROUTES: "off" });
  }, 240_000);

  afterAll(async () => {
    await f?.su.end().catch(() => {});
    await f?.stack.stop();
  });

  it("POST /api/v1/setup answers as before and leaves one queued job for the new organization", async () => {
    const admin = new TestClient(f.stack.baseUrl, f.stack.env.OCW_PUBLIC_WEB_URL);
    const me = await ok(
      admin.request("POST", "/api/v1/setup", setupBody("sam-fresh@example.test")) as Promise<Res>,
    );
    const org = me.organization.id as string;
    expect(me.user.email).toBe("sam-fresh@example.test");
    expect(await queued(f.su, org)).toBe(1);
    const catalog = await catalogSkills();
    expect(await withKey(f.su, SINGLETON(org, catalog.buildHash))).toBe(1);
  });

  it("the test route does not exist with test routes off", async () => {
    const admin = new TestClient(f.stack.baseUrl, f.stack.env.OCW_PUBLIC_WEB_URL);
    await ok(
      admin.request("POST", "/api/auth/sign-in/email", {
        email: "sam-fresh@example.test",
        password: "correct-horse-battery",
      }) as Promise<Res>,
    );
    const res = (await admin.request("POST", "/api/v1/test/skills/catalog-sync", {})) as Res;
    expect(res.status).toBe(404);
  });
});

describe("a failing enqueue never fails the setup (fresh instance)", () => {
  let f: Awaited<ReturnType<typeof freshStack>>;

  beforeAll(async () => {
    f = await freshStack({});
  }, 240_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await f?.su.end().catch(() => {});
    await f?.stack.stop();
  });

  it("the setup succeeds, no job is queued and the failure is logged by code only", async () => {
    const { jobs } = f.stack.built.core;
    const original = jobs.sendInTx.bind(jobs);
    vi.spyOn(jobs, "sendInTx").mockImplementation(((tx, queue, data, opts) =>
      queue === "skills.catalog_sync"
        ? Promise.reject(Object.assign(new Error("queue down: secret detail"), { code: "ETESTQUEUE" }))
        : original(tx, queue, data, opts)) as typeof jobs.sendInTx);

    const admin = new TestClient(f.stack.baseUrl, f.stack.env.OCW_PUBLIC_WEB_URL);
    const me = await ok(
      admin.request("POST", "/api/v1/setup", setupBody("sam-fails@example.test")) as Promise<Res>,
    );
    const org = me.organization.id as string;
    expect(await queued(f.su, org)).toBe(0);
    const line = f.logs.find((l) => l.includes("organization created hook failed"));
    expect(line).toBeDefined();
    expect(line).toContain("ETESTQUEUE");
    expect(line).toContain(org);
    expect(line).not.toContain("secret detail");
  });
});
