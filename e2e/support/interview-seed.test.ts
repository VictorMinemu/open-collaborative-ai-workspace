import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 35-16 (D-16, the fixtures rule): the shared interview seed helper, its SQL and its idempotence. `asSuperuser` (the
 * guarded e2e database path) is mocked: each call is recorded and answered from a tiny in-memory row.
 */

type Call = { sql: string; params: unknown[] };
const calls: Call[] = [];
let row: { status: "running" | "done" | "skipped" } | null = null;
let queueTable = "job_common";

vi.mock("./superuser", () => ({
  asSuperuser: vi.fn(async (sql: string, params: unknown[]) => {
    calls.push({ sql, params });
    if (/^\s*update app\.agent_onboarding/i.test(sql)) {
      if (row?.status === "running" && /status = 'running'/.test(sql)) {
        if (/set started_at/.test(sql)) return { rows: [], rowCount: 1 };
        if (/set status = \$2/.test(sql)) row = { status: params[1] as "done" | "skipped" };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^\s*select status from app\.agent_onboarding/i.test(sql)) {
      return { rows: row ? [{ status: row.status }] : [], rowCount: row ? 1 : 0 };
    }
    if (/^\s*select table_name from pgboss\.queue/i.test(sql)) {
      return { rows: [{ table_name: queueTable }], rowCount: 1 };
    }
    if (/^\s*insert into pgboss\./i.test(sql)) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }),
}));

const { endInterview, expireInterview } = await import("./interview-seed");
const { ONBOARDING_LIMITS } = await import("../../packages/contracts/src/onboarding");

const AGENT = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";

beforeEach(() => {
  calls.length = 0;
  row = null;
  queueTable = "job_common";
});

/** The owner's API: `GET /agents/<id>/onboarding` answers each status of `seq` in turn, then the last one. */
function ownerApi(seq: string[]) {
  const gets: string[] = [];
  let i = 0;
  const api = {
    get: vi.fn(async (url: string) => {
      gets.push(url);
      const status = seq[Math.min(i++, seq.length - 1)];
      return { ok: () => true, status: () => 200, json: async () => ({ status }) };
    }),
  };
  return { api: api as never, gets };
}

describe("endInterview", () => {
  it("turns a running row skipped by default through one conditional, parameterised update, then reads it", async () => {
    row = { status: "running" };
    expect(await endInterview(AGENT)).toBe("skipped");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.sql).toMatch(
      /^update app\.agent_onboarding set status = \$2, updated_at = now\(\) where agent_id = \$1 and status = 'running'$/,
    );
    expect(calls[0]!.sql).not.toContain("completed_at");
    expect(calls[0]!.params).toEqual([AGENT, "skipped"]);
    expect(calls[1]!.sql).toMatch(/^select status from app\.agent_onboarding where agent_id = \$1/);
    expect(calls[1]!.params).toEqual([AGENT]);
    for (const c of calls) expect(c.sql).not.toContain(AGENT);
  });

  it("`done` also stamps completed_at", async () => {
    row = { status: "running" };
    expect(await endInterview(AGENT, "done")).toBe("done");
    expect(calls[0]!.sql).toMatch(/set status = \$2, updated_at = now\(\), completed_at = now\(\) where/);
    expect(calls[0]!.params).toEqual([AGENT, "done"]);
  });

  it("leaves an ended row as it is and answers its stored status", async () => {
    row = { status: "done" };
    expect(await endInterview(AGENT)).toBe("done");
    expect(row).toEqual({ status: "done" });
    row = { status: "skipped" };
    expect(await endInterview(AGENT, "done")).toBe("skipped");
    expect(row).toEqual({ status: "skipped" });
  });

  it("answers null when the agent has no onboarding row", async () => {
    expect(await endInterview(AGENT)).toBeNull();
  });

  it("refuses any status but skipped or done before a query", async () => {
    for (const bad of ["running", "declined", "", "skipped'; drop table x; --"]) {
      await expect(endInterview(AGENT, bad as never)).rejects.toThrow(/status/);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("expireInterview", () => {
  it("ages only the agent's running row past the idle days, enqueues one empty onboarding.sweep, then waits for skipped", async () => {
    row = { status: "running" };
    const { api, gets } = ownerApi(["running", "running", "skipped"]);
    await expireInterview(api, AGENT, { intervalMs: 1 });
    expect(calls).toHaveLength(3);
    expect(calls[0]!.sql).toMatch(
      /^update app\.agent_onboarding set started_at = now\(\) - make_interval\(days => \$2::int\)/,
    );
    expect(calls[0]!.sql).toMatch(
      /last_turn_at = case when last_turn_at is null then null else now\(\) - make_interval\(days => \$2::int\) end/,
    );
    expect(calls[0]!.sql).toMatch(/where agent_id = \$1 and status = 'running'$/);
    expect(calls[0]!.params).toEqual([AGENT, ONBOARDING_LIMITS.idleDays + 1]);
    expect(calls[1]).toEqual({
      sql: "select table_name from pgboss.queue where name = $1",
      params: ["onboarding.sweep"],
    });
    expect(calls[2]).toEqual({
      sql: "insert into pgboss.job_common (name, data) values ($1, '{}'::jsonb)",
      params: ["onboarding.sweep"],
    });
    for (const c of calls) expect(c.sql).not.toContain(AGENT);
    expect(gets).toEqual(Array(3).fill(`/api/v1/agents/${AGENT}/onboarding`));
  });

  it("refuses a queue table name outside ^[a-z_][a-z0-9_]*$ and inserts nothing", async () => {
    row = { status: "running" };
    for (const bad of ["job; drop table app.agents", "Job", "1job", ""]) {
      calls.length = 0;
      queueTable = bad;
      await expect(expireInterview(ownerApi(["skipped"]).api, AGENT, { intervalMs: 1 })).rejects.toThrow(
        /queue table/,
      );
      expect(calls.some((c) => /insert/.test(c.sql))).toBe(false);
    }
  });

  it("refuses when the agent has no running interview, before any job", async () => {
    row = { status: "done" };
    await expect(expireInterview(ownerApi(["done"]).api, AGENT, { intervalMs: 1 })).rejects.toThrow(
      /running/,
    );
    expect(calls).toHaveLength(1);
  });

  it("gives up when the owner never reads skipped", async () => {
    row = { status: "running" };
    await expect(
      expireInterview(ownerApi(["running"]).api, AGENT, { intervalMs: 1, timeoutMs: 20 }),
    ).rejects.toThrow(/skipped/);
  });
});

const CREATED = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
vi.mock("./actors", () => ({
  BASE_URL: "http://127.0.0.1:3290",
  apiAs: vi.fn(async () => ({
    get: vi.fn(async () => ({ ok: () => true, status: () => 200, json: async () => ({ agents: [] }) })),
    delete: vi.fn(),
    post: vi.fn(async () => ({
      ok: () => true,
      status: () => 201,
      json: async () => ({ agent: { id: CREATED }, dmId: "dm-1" }),
    })),
    dispose: vi.fn(async () => undefined),
  })),
}));

describe("freshPersonalBot", () => {
  const ends = () =>
    calls.filter((c) => /^update app\.agent_onboarding set status = \$2/.test(c.sql)).map((c) => c.params[0]);
  const user = { email: "sam@example.test", password: "x" } as never;

  it("ends the created agent's interview by default (a normal agent, D-17)", async () => {
    row = { status: "running" };
    const { freshPersonalBot } = await import("./bot-tools");
    expect(await freshPersonalBot(user, "u-1")).toEqual({ id: CREATED, dmId: "dm-1" });
    expect(ends()).toEqual([CREATED]);
    expect(row).toEqual({ status: "skipped" });
  });

  it('keeps the interview running with { interview: "running" }', async () => {
    row = { status: "running" };
    const { freshPersonalBot } = await import("./bot-tools");
    expect(await freshPersonalBot(user, "u-1", { interview: "running" })).toEqual({
      id: CREATED,
      dmId: "dm-1",
    });
    expect(ends()).toEqual([]);
    expect(row).toEqual({ status: "running" });
  });
});
