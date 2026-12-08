import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.20 (D-20 … D-23, D-28, D-30, D-35, D-42, PD-08, PD-09, PD-11 … PD-13, PD-17; ADR-0055): HR time and
 * absences storage. A fresh database with every migration and post-migrate applied: the seven new `app.hr_*` tables,
 * the new columns, their named checks and uniqueness, then as `ocw_app` the tenant policy, the RESTRICTIVE own-person
 * and HR-lens policies, the guard triggers, the revokes and the two functions. Every name is fictional.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;

const ORG_A = randomUUID();
const ORG_B = randomUUID();
/** Member M (person P_M, monitor group, monthly), X (P_X), D (P_D, deduct group), H (P_H, monitor, hourly), manager G. */
const M = randomUUID();
const X = randomUUID();
const D = randomUUID();
const H = randomUUID();
const G = randomUUID();

const DAY = "2026-12-01";

const TIME_TABLES = [
  "hr_time_events",
  "hr_time_corrections",
  "hr_absence_types",
  "hr_absence_policies",
  "hr_absences",
  "hr_calendars",
  "hr_holidays",
] as const;

/** Org A's committed fixture (inserted as the migrator). */
const A_ = {
  agent: randomUUID(),
  conv: randomUUID(),
  groupL: randomUUID(),
  groupD: randomUUID(),
  pm: randomUUID(),
  px: randomUUID(),
  pd: randomUUID(),
  ph: randomUUID(),
  /** P_X's clock-in on DAY. */
  ex: randomUUID(),
  /** P_M's clock-in on DAY. */
  em: randomUUID(),
  /** P_X's pending correction (step person). */
  cx: randomUUID(),
  /** P_M's correction waiting for a manager. */
  cmManager: randomUUID(),
  /** P_M's applied correction. */
  cmApplied: randomUUID(),
  /** P_X's requested absence. */
  ax: randomUUID(),
  calendar: randomUUID(),
  holiday: randomUUID(),
  type: randomUUID(),
  policy: randomUUID(),
};
const B_ = { person: randomUUID(), calendar: randomUUID() };

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  for (const org of [ORG_A, ORG_B]) {
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const u of [M, X, D, H, G]) {
    await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@hr.test`]);
  }
  const q = (text: string, values: unknown[]) => db.query(text, values);
  await q(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id) values ($1, $2, 'HR', 'hr', 'x', 'mock', 'mock-1')",
    [A_.agent, ORG_A],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'workers', 'workers', $3)",
    [A_.conv, ORG_A, G],
  );
  await q("insert into app.hr_calendars (id, organization_id, name) values ($1, $2, 'Calendar C1')", [
    A_.calendar,
    ORG_A,
  ]);
  await q(
    "insert into app.hr_holidays (id, organization_id, calendar_id, date, name) values ($1, $2, $3, '2026-12-25', 'Holiday H1')",
    [A_.holiday, ORG_A, A_.calendar],
  );
  await q(
    "insert into app.hr_settings (organization_id, agent_id, workers_conversation_id, calendar_id) values ($1, $2, $3, $4)",
    [ORG_A, A_.agent, A_.conv, A_.calendar],
  );
  await q(
    "insert into app.hr_groups (id, organization_id, name, time_policy, calendar_id) values ($1, $3, 'Group L', 'monitor', $4), ($2, $3, 'Group D', 'deduct', null)",
    [A_.groupL, A_.groupD, ORG_A, A_.calendar],
  );
  await q(
    "insert into app.hr_people (id, organization_id, user_id, display_name, start_date) values ($1, $5, $6, 'Person A1', '2026-01-01'), ($2, $5, $7, 'Person A2', '2026-01-01'), ($3, $5, $8, 'Person A3', '2026-01-01'), ($4, $5, $9, 'Person A4', '2026-01-01')",
    [A_.pm, A_.px, A_.pd, A_.ph, ORG_A, M, X, D, H],
  );
  await q(
    "insert into app.hr_person_groups (organization_id, person_id, group_id) values ($1, $2, $6), ($1, $3, $6), ($1, $4, $7), ($1, $5, $6)",
    [ORG_A, A_.pm, A_.px, A_.pd, A_.ph, A_.groupL, A_.groupD],
  );
  await q(
    `insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency)
     values ($1, $2, '2026-01-01', 'monthly', 100000, 'USD'), ($1, $3, '2026-01-01', 'monthly', 120000, 'USD'),
            ($1, $4, '2026-01-01', 'daily', 7000, 'EUR'), ($1, $5, '2026-01-01', 'hourly', 300, 'USD')`,
    [ORG_A, A_.pm, A_.px, A_.pd, A_.ph],
  );
  await q(
    "insert into app.hr_time_events (id, organization_id, person_id, kind, at, local_date, source) values ($1, $3, $4, 'clock_in', '2026-12-01T09:00:00Z', $6, 'sidebar'), ($2, $3, $5, 'clock_in', '2026-12-01T09:05:00Z', $6, 'sidebar')",
    [A_.ex, A_.em, ORG_A, A_.px, A_.pm, DAY],
  );
  await q(
    `insert into app.hr_time_corrections (id, organization_id, person_id, local_date, before, reason, requested_by_user_id, via, status, step)
     values ($1, $4, $5, $7, '{}', 'Forgot to clock out', $8, 'panel', 'pending', 'person'),
            ($2, $4, $6, $7, '{}', 'Forgot to clock out', $9, 'panel', 'pending', 'manager'),
            ($3, $4, $6, $7, '{}', 'Forgot to clock out', $9, 'panel', 'applied', null)`,
    [A_.cx, A_.cmManager, A_.cmApplied, ORG_A, A_.px, A_.pm, DAY, X, M],
  );
  await q(
    "insert into app.hr_absences (id, organization_id, person_id, type_key, from_date, to_date, status, via, requested_by_user_id) values ($1, $2, $3, 'vacation', '2026-12-14', '2026-12-18', 'requested', 'panel', $4)",
    [A_.ax, ORG_A, A_.px, X],
  );
  await q(
    "insert into app.hr_absence_types (id, organization_id, key, label, paid) values ($1, $2, 'study', 'Study leave', true)",
    [A_.type, ORG_A],
  );
  await q(
    "insert into app.hr_absence_policies (id, organization_id, type_key, days_per_year_halves) values ($1, $2, 'vacation', 44)",
    [A_.policy, ORG_A],
  );
  // Org B: settings without an HR agent, one person, one calendar.
  await q("insert into app.hr_settings (organization_id) values ($1)", [ORG_B]);
  await q(
    "insert into app.hr_people (id, organization_id, display_name, start_date) values ($1, $2, 'Person B1', '2026-01-01')",
    [B_.person, ORG_B],
  );
  await q("insert into app.hr_calendars (id, organization_id, name) values ($1, $2, 'Calendar B1')", [
    B_.calendar,
    ORG_B,
  ]);
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

/** Runs `fn` as ocw_app in the tenant transaction withTenant() would open (optionally with the HR lens); rolled back. */
async function asApp<T>(
  org: string,
  user: string | null,
  fn: (q: Q) => Promise<T>,
  opts: { lens?: boolean } = {},
): Promise<T> {
  await app.query("begin");
  try {
    await app.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [org, user ?? ""],
    );
    if (opts.lens) await app.query("select set_config('app.hr_lens', 'manage', true)");
    return await fn((text, values) => app.query(text, values));
  } finally {
    await app.query("rollback");
  }
}

/** Runs one statement as the migrator inside a rolled-back transaction and expects `code` on `constraint`. */
async function refusedBy(
  code: string,
  sqlText: string,
  params: unknown[],
  constraint: string,
): Promise<void> {
  await db.query("begin");
  try {
    await expect(db.query(sqlText, params), constraint).rejects.toMatchObject({ code, constraint });
  } finally {
    await db.query("rollback");
  }
}
const refused = (sqlText: string, params: unknown[], constraint: string) =>
  refusedBy("23514", sqlText, params, constraint);
const duplicate = (sqlText: string, params: unknown[], constraint: string) =>
  refusedBy("23505", sqlText, params, constraint);

/** Runs `fn` as the migrator in a transaction that is always rolled back. */
async function asMigrator<T>(fn: (q: Q) => Promise<T>): Promise<T> {
  await db.query("begin");
  try {
    return await fn((text, values) => db.query(text, values));
  } finally {
    await db.query("rollback");
  }
}

const EVENT =
  "insert into app.hr_time_events (organization_id, person_id, kind, local_date, source, break_type, client_key, voids, correction_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)";
const CORRECTION =
  "insert into app.hr_time_corrections (organization_id, person_id, local_date, before, reason, requested_by_user_id, via, status, step) values ($1, $2, $3, '{}', $4, $5, 'panel', $6, $7)";
const ABSENCE =
  "insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via, requested_by_user_id) values ($1, $2, $3, $4, $5, $6, 'panel', $7)";

describe("HR time and absences storage (07.20 D-20 … D-23, D-28, D-30, PD-11 … PD-13, PD-17)", () => {
  it("creates the seven tables, each org-scoped, forced and under the tenant policy", async () => {
    const res = await db.query(
      `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
              exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation') as tenant,
              exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'organization_id') as org
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relkind = 'r' and c.relname = any($1) order by 1`,
      [[...TIME_TABLES]],
    );
    expect(res.rows.map((r) => r.tbl)).toEqual([...TIME_TABLES].sort());
    for (const r of res.rows)
      expect(r, r.tbl).toMatchObject({ rls: true, force: true, tenant: true, org: true });
  });

  it("a user-less tenant transaction stores a clock event, a correction and its void, a type, a policy, an absence, a calendar and a holiday and reads them back", async () => {
    const rows = await asApp(ORG_A, null, async (q) => {
      const person = randomUUID();
      const event = randomUUID();
      const correction = randomUUID();
      const calendar = randomUUID();
      await q(
        "insert into app.hr_people (id, organization_id, display_name, start_date, time_zone) values ($1, $2, 'Person A5', '2026-01-01', 'America/Bogota')",
        [person, ORG_A],
      );
      await q(
        "insert into app.hr_time_events (id, organization_id, person_id, kind, local_date, source, client_key, client_at) values ($1, $2, $3, 'clock_in', $4, 'sidebar', 'tap-0001-abc', now())",
        [event, ORG_A, person, DAY],
      );
      await q(
        `insert into app.hr_time_corrections (id, organization_id, person_id, local_date, before, add, void_ids, reason, via, step)
         values ($1, $2, $3, $4, '{"state":"working"}', '[{"kind":"clock_in","at":"2026-12-01T08:55:00Z"}]', $5, 'Started earlier', 'job', 'person')`,
        [correction, ORG_A, person, DAY, [event]],
      );
      await q(
        "insert into app.hr_time_events (organization_id, person_id, kind, local_date, source, voids, correction_id) values ($1, $2, 'void', $3, 'correction', $4, $5)",
        [ORG_A, person, DAY, event, correction],
      );
      await q(
        "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source, correction_id) values ($1, $2, 'clock_in', '2026-12-01T08:55:00Z', $3, 'correction', $4)",
        [ORG_A, person, DAY, correction],
      );
      await q(
        "insert into app.hr_absence_types (organization_id, key, label, paid) values ($1, 'moving', 'Moving day', false)",
        [ORG_A],
      );
      await q(
        "insert into app.hr_absence_policies (organization_id, type_key, group_id, days_per_year_halves, accrual, carry_over_cap_halves, year_start_month) values ($1, 'vacation', $2, 30, 'monthly', 10, 4)",
        [ORG_A, A_.groupL],
      );
      await q(ABSENCE, [ORG_A, person, "moving", "2026-12-07", "2026-12-07", "requested", null]);
      await q("insert into app.hr_calendars (id, organization_id, name) values ($1, $2, 'Calendar C2')", [
        calendar,
        ORG_A,
      ]);
      await q(
        "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, '2026-12-08', 'Holiday H2')",
        [ORG_A, calendar],
      );
      const events = await q(
        "select kind, source, voids is not null as voids, correction_id is not null as corr, client_at is not null as client from app.hr_time_events where person_id = $1 order by source = 'correction', kind <> 'void'",
        [person],
      );
      const corr = await q(
        "select status, step, via, tainted, void_ids, add from app.hr_time_corrections where id = $1",
        [correction],
      );
      const abs = await q(
        "select type_key, status, half_start, half_end, tainted from app.hr_absences where person_id = $1",
        [person],
      );
      const policy = await q(
        "select accrual, reduces_monthly, year_start_month from app.hr_absence_policies where group_id = $1",
        [A_.groupL],
      );
      const hol = await q("select name from app.hr_holidays where calendar_id = $1", [calendar]);
      const zone = await q("select time_zone from app.hr_people where id = $1", [person]);
      return {
        events: events.rows,
        corr: corr.rows,
        abs: abs.rows,
        policy: policy.rows,
        hol: hol.rows,
        zone: zone.rows,
      };
    });
    expect(rows.events).toEqual([
      { kind: "clock_in", source: "sidebar", voids: false, corr: false, client: true },
      { kind: "void", source: "correction", voids: true, corr: true, client: false },
      { kind: "clock_in", source: "correction", voids: false, corr: true, client: false },
    ]);
    expect(rows.corr).toMatchObject([
      { status: "pending", step: "person", via: "job", tainted: false, add: [{ kind: "clock_in" }] },
    ]);
    expect(rows.corr[0].void_ids).toHaveLength(1);
    expect(rows.abs).toEqual([
      { type_key: "moving", status: "requested", half_start: false, half_end: false, tainted: false },
    ]);
    expect(rows.policy).toEqual([{ accrual: "monthly", reduces_monthly: true, year_start_month: 4 }]);
    expect(rows.hol).toEqual([{ name: "Holiday H2" }]);
    expect(rows.zone).toEqual([{ time_zone: "America/Bogota" }]);
  });

  it("tenant B reads none of A's time and absence rows and cannot insert with A's organization id", async () => {
    for (const tbl of TIME_TABLES) {
      for (const lens of [false, true]) {
        const n = await asApp(
          ORG_B,
          lens ? G : null,
          (q) => q(`select count(*)::int as n from app.${tbl} where organization_id = $1`, [ORG_A]),
          { lens },
        );
        expect(n.rows[0].n, `${tbl} lens=${lens}`).toBe(0);
      }
    }
    for (const lens of [false, true]) {
      await expect(
        asApp(
          ORG_B,
          lens ? G : null,
          (q) => q(EVENT, [ORG_A, A_.pm, "clock_in", DAY, "sidebar", null, null, null, null]),
          {
            lens,
          },
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        asApp(
          ORG_B,
          lens ? G : null,
          (q) => q("insert into app.hr_calendars (organization_id, name) values ($1, 'Calendar X')", [ORG_A]),
          {
            lens,
          },
        ),
      ).rejects.toThrow(/row-level security/);
    }
  });

  it("the named checks refuse a bad kind, break type, void, correction link, client key, reason, step, range, type key, schedule, weekly hours and settings", async () => {
    const ev = (
      kind: string,
      source: string,
      breakType: string | null,
      key: string | null,
      voids: string | null,
      corr: string | null,
    ) => [ORG_A, A_.px, kind, DAY, source, breakType, key, voids, corr];
    await refused(EVENT, ev("lunch", "sidebar", null, null, null, null), "hr_time_events_kind_ck");
    await refused(
      EVENT,
      ev("break_start", "sidebar", null, null, null, null),
      "hr_time_events_break_type_ck",
    );
    await refused(EVENT, ev("clock_in", "sidebar", "Meal", null, null, null), "hr_time_events_break_type_ck");
    await refused(EVENT, ev("void", "correction", null, null, null, A_.cx), "hr_time_events_voids_ck");
    await refused(
      EVENT,
      ev("clock_in", "correction", null, null, null, null),
      "hr_time_events_correction_ck",
    );
    await refused(EVENT, ev("clock_in", "sidebar", null, "x", null, null), "hr_time_events_client_key_ck");
    await refused(
      CORRECTION,
      [ORG_A, A_.px, DAY, "r".repeat(301), X, "pending", "person"],
      "hr_time_corrections_reason_ck",
    );
    await refused(
      CORRECTION,
      [ORG_A, A_.px, DAY, "", X, "pending", "person"],
      "hr_time_corrections_reason_ck",
    );
    await refused(
      CORRECTION,
      [ORG_A, A_.px, DAY, "Late", X, "applied", "person"],
      "hr_time_corrections_step_ck",
    );
    await refused(CORRECTION, [ORG_A, A_.px, DAY, "Late", X, "pending", null], "hr_time_corrections_step_ck");
    await refused(
      ABSENCE,
      [ORG_A, A_.px, "vacation", "2026-12-10", "2026-12-09", "requested", X],
      "hr_absences_dates_ck",
    );
    await refused(
      ABSENCE,
      [ORG_A, A_.px, "vacation", "2026-01-01", "2027-01-02", "requested", X],
      "hr_absences_dates_ck",
    );
    await refused(
      ABSENCE,
      [ORG_A, A_.px, "Vacation", "2026-12-09", "2026-12-09", "requested", X],
      "hr_absences_type_key_ck",
    );
    await refused(
      "insert into app.hr_absence_types (organization_id, key, label, paid) values ($1, 'vacation', 'Holidays', true)",
      [ORG_A],
      "hr_absence_types_key_ck",
    );
    for (const days of ["{0}", "{8}", "{}"]) {
      await refused(
        "insert into app.hr_groups (organization_id, name, work_days) values ($1, 'Group X', $2)",
        [ORG_A, days],
        "hr_groups_work_days_ck",
      );
    }
    await refused(
      "insert into app.hr_groups (organization_id, name, daily_minutes) values ($1, 'Group X', 0)",
      [ORG_A],
      "hr_groups_daily_minutes_ck",
    );
    await refused(
      "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency, weekly_minutes) values ($1, $2, '2026-12-01', 'monthly', 1, 'USD', 30)",
      [ORG_A, A_.px],
      "hr_terms_weekly_minutes_ck",
    );
    await refused(
      `update app.hr_settings set break_types = '["a","b","c","d","e","f","g"]' where organization_id = $1`,
      [ORG_A],
      "hr_settings_break_types_ck",
    );
    await refused(
      `update app.hr_settings set break_types = '[1]' where organization_id = $1`,
      [ORG_A],
      "hr_settings_break_types_ck",
    );
    await refused(
      `update app.hr_settings set break_types = '[]' where organization_id = $1`,
      [ORG_A],
      "hr_settings_break_types_ck",
    );
    await refused(
      "update app.hr_settings set weekly_deviation_percent = 0 where organization_id = $1",
      [ORG_A],
      "hr_settings_weekly_deviation_percent_ck",
    );
    await refused(
      "update app.hr_settings set time_check_time = '9:00' where organization_id = $1",
      [ORG_A],
      "hr_settings_time_check_time_ck",
    );
    await refused("update app.hr_people set time_zone = '' where id = $1", [A_.px], "hr_people_time_zone_ck");
  });

  it("one client key per person, one live holiday per calendar and date, one policy per type and group, one custom key, one unclosed-day question per day and one open policy question per ref", async () => {
    await asMigrator(async (q) => {
      await q(EVENT, [ORG_A, A_.px, "clock_out", DAY, "sidebar", null, "tap-0002-abc", null, null]);
      // The same key of another person is another tap.
      await q(EVENT, [ORG_A, A_.pm, "clock_out", DAY, "sidebar", null, "tap-0002-abc", null, null]);
    });
    await asMigrator(async (q) => {
      await q(EVENT, [ORG_A, A_.px, "clock_out", DAY, "sidebar", null, "tap-0002-abc", null, null]);
      await expect(
        q(EVENT, [ORG_A, A_.px, "clock_out", DAY, "sidebar", null, "tap-0002-abc", null, null]),
      ).rejects.toMatchObject({ code: "23505", constraint: "hr_time_events_client_key_uq" });
    });
    const holiday =
      "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, '2026-12-25', 'Holiday H1 again')";
    await duplicate(holiday, [ORG_A, A_.calendar], "hr_holidays_live_uq");
    await asMigrator(async (q) => {
      await q("update app.hr_holidays set removed_at = now() where id = $1", [A_.holiday]);
      expect((await q(holiday, [ORG_A, A_.calendar])).rowCount).toBe(1);
    });
    await duplicate(
      "insert into app.hr_absence_policies (organization_id, type_key) values ($1, 'vacation')",
      [ORG_A],
      "hr_absence_policies_type_org_uq",
    );
    await asMigrator(async (q) => {
      const policy =
        "insert into app.hr_absence_policies (organization_id, type_key, group_id) values ($1, 'sick', $2)";
      await q(policy, [ORG_A, A_.groupD]);
      await expect(q(policy, [ORG_A, A_.groupD])).rejects.toMatchObject({
        code: "23505",
        constraint: "hr_absence_policies_type_group_uq",
      });
    });
    await duplicate(
      "insert into app.hr_absence_types (organization_id, key, label, paid) values ($1, 'study', 'Study', false)",
      [ORG_A],
      "hr_absence_types_key_uq",
    );
    await asMigrator(async (q) => {
      const unclosed =
        "insert into app.hr_questions (organization_id, kind, person_id, target_user_id, text, day) values ($1, 'unclosed_day', $2, $3, 'Did you finish?', $4)";
      await q(unclosed, [ORG_A, A_.pm, M, DAY]);
      await expect(q(unclosed, [ORG_A, A_.pm, M, DAY])).rejects.toMatchObject({
        code: "23505",
        constraint: "hr_questions_unclosed_day_uq",
      });
    });
    await asMigrator(async (q) => {
      const policyQ =
        "insert into app.hr_questions (organization_id, kind, text, ref, status) values ($1, 'absence_policy', 'Set the vacation allowance', 'vacation:org', $2)";
      await q(policyQ, [ORG_A, "answered"]);
      await q(policyQ, [ORG_A, "open"]);
      await expect(q(policyQ, [ORG_A, "open"])).rejects.toMatchObject({
        code: "23505",
        constraint: "hr_questions_absence_policy_uq",
      });
    });
  });

  it("new columns default to the house schedule and settings, and a ledger line may come from time", async () => {
    await asMigrator(async (q) => {
      const g = await q(
        "insert into app.hr_groups (organization_id, name) values ($1, 'Group N') returning work_days, daily_minutes, calendar_id",
        [ORG_B],
      );
      expect(g.rows).toEqual([{ work_days: [1, 2, 3, 4, 5], daily_minutes: 480, calendar_id: null }]);
      const s = await q(
        `select time_check_time, break_types, min_worked_minutes, weekly_deviation_percent, long_day_minutes,
                long_break_minutes, calendar_id, workers_conversation_id, time_digest_on, clock_from
           from app.hr_settings where organization_id = $1`,
        [ORG_B],
      );
      expect(s.rows).toEqual([
        {
          time_check_time: "09:00",
          break_types: ["Break", "Meal", "Personal"],
          min_worked_minutes: 240,
          weekly_deviation_percent: 15,
          long_day_minutes: 720,
          long_break_minutes: 120,
          calendar_id: null,
          workers_conversation_id: null,
          time_digest_on: null,
          clock_from: null,
        },
      ]);
      const p = await q("select time_zone from app.hr_people where id = $1", [B_.person]);
      expect(p.rows).toEqual([{ time_zone: null }]);
      const l = await q(
        "insert into app.hr_ledger (organization_id, period, person_id, kind, stage, amount_minor, currency, breakdown, source) values ($1, '2027-01', $2, 'deduction', 'agreed', -7000, 'EUR', '1 day × 70.00 EUR not worked (12 Mar)', 'time') returning source",
        [ORG_A, A_.pd],
      );
      expect(l.rows).toEqual([{ source: "time" }]);
    });
  });

  it("a person, correction or calendar of another organization cannot be referenced (composite foreign keys)", async () => {
    await refusedBy(
      "23503",
      EVENT,
      [ORG_B, A_.pm, "clock_in", DAY, "sidebar", null, null, null, null],
      "hr_time_events_person_fk",
    );
    await refusedBy(
      "23503",
      "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, '2026-12-31', 'Holiday')",
      [ORG_B, A_.calendar],
      "hr_holidays_calendar_fk",
    );
    await refusedBy(
      "23503",
      "update app.hr_settings set calendar_id = $2 where organization_id = $1",
      [ORG_B, A_.calendar],
      "hr_settings_calendar_fk",
    );
  });

  it("a deleted workers conversation clears only its own column of the settings", async () => {
    await asMigrator(async (q) => {
      await q("delete from app.conversations where id = $1", [A_.conv]);
      const s = await q(
        "select organization_id, workers_conversation_id, calendar_id from app.hr_settings where organization_id = $1",
        [ORG_A],
      );
      expect(s.rows).toEqual([
        { organization_id: ORG_A, workers_conversation_id: null, calendar_id: A_.calendar },
      ]);
    });
  });
});
