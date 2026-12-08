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
/** The server's UTC date: a member's own sidebar or panel tap belongs to today (within the zone margin). */
const TODAY = new Date().toISOString().slice(0, 10);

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
      // 07.20 LO-02: only one OPEN question per day; once answered, the day may be asked about again.
      const unclosed =
        "insert into app.hr_questions (organization_id, kind, person_id, target_user_id, text, day) values ($1, 'unclosed_day', $2, $3, 'Did you finish?', $4)";
      await q(unclosed, [ORG_A, A_.pm, M, DAY]);
      await q(
        "update app.hr_questions set status = 'answered', closed_at = now() where kind = 'unclosed_day' and person_id = $1 and day = $2",
        [A_.pm, DAY],
      );
      await q(unclosed, [ORG_A, A_.pm, M, DAY]);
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

const ids = async (q: Q, sqlText: string, values?: unknown[]) =>
  (await q(sqlText, values)).rows.map((r) => r.id as string).sort();
const count = async (q: Q, tbl: string) =>
  (await q(`select count(*)::int as n from app.${tbl}`)).rows[0].n as number;
/** Org A's row count of `tbl` as the migrator (no RLS): what the lens and a user-less transaction must see. */
async function seeded(tbl: string): Promise<number> {
  return (await db.query(`select count(*)::int as n from app.${tbl} where organization_id = $1`, [ORG_A]))
    .rows[0].n;
}

/** Inserts a correction as `q` and returns its id. */
async function newCorrection(
  q: Q,
  person: string,
  by: string | null,
  step: "person" | "manager" = "person",
  change: { add: Record<string, unknown>[]; voidIds: string[] } = { add: [], voidIds: [] },
): Promise<string> {
  const r = await q(
    "insert into app.hr_time_corrections (organization_id, person_id, local_date, before, reason, requested_by_user_id, via, status, step, add, void_ids) values ($1, $2, $3, '{}', $4, $5, 'panel', $6, $7, $8::jsonb, $9::uuid[]) returning id",
    [
      ORG_A,
      person,
      DAY,
      "Forgot to clock out",
      by,
      "pending",
      step,
      JSON.stringify(change.add),
      change.voidIds,
    ],
  );
  return r.rows[0].id;
}
/** Inserts a correction under the lens inside `q`'s transaction (a manager's or a job's), then drops the lens. */
async function asLensInsert(
  q: Q,
  person: string,
  by: string | null,
  step: "person" | "manager",
): Promise<string> {
  await q("select set_config('app.hr_lens', 'manage', true)");
  const id = await newCorrection(q, person, by, step);
  await q("select set_config('app.hr_lens', '', true)");
  return id;
}
/** Inserts an absence as `q` and returns its id. */
async function newAbsence(q: Q, person: string, by: string | null, status: string): Promise<string> {
  const r = await q(`${ABSENCE} returning id`, [
    ORG_A,
    person,
    "vacation",
    "2026-12-21",
    "2026-12-22",
    status,
    by,
  ]);
  return r.rows[0].id;
}

describe("HR time row policies as ocw_app (07.20 D-21, D-35, D-42, PD-08, PD-09, PD-11)", () => {
  it("a member clocks and reads only their own events, corrections and absences; the lens and user-less read all", async () => {
    await asApp(ORG_A, M, async (q) => {
      const mine = await q(`${EVENT} returning id`, [
        ORG_A,
        A_.pm,
        "clock_out",
        TODAY,
        "sidebar",
        null,
        null,
        null,
        null,
      ]);
      expect(await ids(q, "select id from app.hr_time_events")).toEqual([A_.em, mine.rows[0].id].sort());
      expect(await count(q, "hr_time_corrections")).toBe(2);
      expect(await ids(q, "select distinct person_id as id from app.hr_time_corrections")).toEqual([A_.pm]);
      expect(await count(q, "hr_absences")).toBe(0);
    });
    await expect(
      asApp(ORG_A, M, (q) => q(EVENT, [ORG_A, A_.px, "clock_in", TODAY, "sidebar", null, null, null, null])),
    ).rejects.toThrow(/row-level security/);
    // The agent never taps for a person: its clock facts are corrections.
    await expect(
      asApp(ORG_A, M, (q) => q(EVENT, [ORG_A, A_.pm, "clock_in", TODAY, "agent", null, null, null, null])),
    ).rejects.toThrow(/row-level security/);
    for (const tbl of ["hr_time_events", "hr_time_corrections", "hr_absences"]) {
      const want = await seeded(tbl);
      expect(await asApp(ORG_A, M, (q) => count(q, tbl), { lens: true }), `${tbl} lens`).toBe(want);
      expect(await asApp(ORG_A, null, (q) => count(q, tbl)), `${tbl} user-less`).toBe(want);
    }
    // The lens and a user-less transaction write anyone's events (an agent fact, a manager's record).
    for (const [user, lens] of [
      [G, true],
      [null, false],
    ] as const) {
      const r = await asApp(
        ORG_A,
        user,
        (q) => q(EVENT, [ORG_A, A_.px, "clock_in", "2026-12-02", "agent", null, null, null, null]),
        { lens },
      );
      expect(r.rowCount).toBe(1);
    }
  });

  it("a tap's time is measured against the statement's clock, not the transaction start (review LO-06)", async () => {
    // The API stamps `at = clock_timestamp()` after waiting for the person's clock lock; a tap that waited behind a
    // slow correction for over a minute is still on time. (A real 60-second wait is too slow for the suite; the
    // guard's source pins the clock it reads.)
    const src = (
      await db.query(
        "select prosrc from pg_proc where proname = 'hr_time_event_guard' and pronamespace = 'app'::regnamespace",
      )
    ).rows[0].prosrc as string;
    expect(src).toContain("NEW.at < clock_timestamp() - interval '1 minute'");
    expect(src).toContain("NEW.at > clock_timestamp() + interval '1 minute'");
    expect(src).not.toMatch(/NEW\.at [<>] now\(\)/);
    // Behaviour: a tap stamped with the statement's clock after a pause inside the transaction goes in.
    const ok = await asApp(ORG_A, M, async (q) => {
      await q("select pg_sleep(1.1)");
      return q(
        "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, 'clock_in', clock_timestamp(), $3, 'panel')",
        [ORG_A, A_.pm, TODAY],
      );
    });
    expect(ok.rowCount).toBe(1);
  });

  it("a member's own tap is a plain tap of today at the server's time, never a void or a correction fact in disguise", async () => {
    const tap = (q: Q, values: unknown[]) => q(EVENT, values);
    // The plain tap of today goes in.
    expect(
      (
        await asApp(ORG_A, M, (q) =>
          tap(q, [ORG_A, A_.pm, "clock_in", TODAY, "panel", null, null, null, null]),
        )
      ).rowCount,
    ).toBe(1);
    const disguised: [string, (q: Q) => Promise<unknown>][] = [
      ["a sidebar void", (q) => tap(q, [ORG_A, A_.pm, "void", DAY, "sidebar", null, null, A_.em, null])],
      [
        "a panel tap naming the person's own pending correction",
        async (q) => {
          const c = await newCorrection(q, A_.pm, M);
          await tap(q, [ORG_A, A_.pm, "clock_out", DAY, "panel", null, null, null, c]);
        },
      ],
      [
        "a correction fact without its correction",
        (q) => tap(q, [ORG_A, A_.pm, "clock_out", DAY, "correction", null, null, null, null]),
      ],
      [
        "a tap of another day",
        (q) => tap(q, [ORG_A, A_.pm, "clock_in", DAY, "sidebar", null, null, null, null]),
      ],
      [
        "a backdated tap",
        (q) =>
          q(
            "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, 'clock_in', now() - interval '3 hours', $3, 'sidebar')",
            [ORG_A, A_.pm, TODAY],
          ),
      ],
    ];
    for (const [label, fn] of disguised) {
      await expect(asApp(ORG_A, M, fn), label).rejects.toThrow();
    }
    await expect(
      asApp(ORG_A, M, (q) => tap(q, [ORG_A, A_.pm, "clock_in", DAY, "sidebar", null, null, null, null])),
    ).rejects.toThrow("hr: a tap belongs to today");
    await expect(
      asApp(ORG_A, M, (q) =>
        q(
          "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, 'clock_in', now() - interval '3 hours', $3, 'sidebar')",
          [ORG_A, A_.pm, TODAY],
        ),
      ),
    ).rejects.toThrow("hr: a tap is recorded at the server's time");
    // A manager (the lens) and a job record any day and instant.
    for (const [user, lens] of [
      [G, true],
      [null, false],
    ] as const) {
      const r = await asApp(
        ORG_A,
        user,
        (q) =>
          q(
            "insert into app.hr_time_events (organization_id, person_id, kind, at, local_date, source) values ($1, $2, 'clock_out', '2026-12-01T17:00:00Z', $3, 'panel')",
            [ORG_A, A_.pm, DAY],
          ),
        { lens },
      );
      expect(r.rowCount).toBe(1);
    }
  });

  it("a member requests only their own correction (pending, undecided) and absence (proposed or requested)", async () => {
    await asApp(ORG_A, M, async (q) => {
      await newCorrection(q, A_.pm, M);
      await newAbsence(q, A_.pm, M, "requested");
      await newAbsence(q, A_.pm, M, "proposed");
      expect(await count(q, "hr_absences")).toBe(2);
    });
    const refusals: [string, (q: Q) => Promise<unknown>][] = [
      ["another person's correction", (q) => newCorrection(q, A_.px, M)],
      ["a correction requested as someone else", (q) => newCorrection(q, A_.pm, X)],
      ["an applied correction", (q) => q(CORRECTION, [ORG_A, A_.pm, DAY, "Late", M, "applied", null])],
      [
        "a decided correction",
        (q) =>
          q(
            "insert into app.hr_time_corrections (organization_id, person_id, local_date, before, reason, requested_by_user_id, via, step, decided_by_user_id) values ($1, $2, $3, '{}', 'Late', $4, 'panel', 'person', $4)",
            [ORG_A, A_.pm, DAY, M],
          ),
      ],
      ["an approved absence", (q) => newAbsence(q, A_.pm, M, "approved")],
      ["another person's absence", (q) => newAbsence(q, A_.px, M, "requested")],
      [
        "a decided absence",
        (q) =>
          q(
            "insert into app.hr_absences (organization_id, person_id, type_key, from_date, to_date, status, via, requested_by_user_id, decided_by_user_id) values ($1, $2, 'vacation', '2026-12-21', '2026-12-21', 'requested', 'panel', $3, $3)",
            [ORG_A, A_.pm, M],
          ),
      ],
    ];
    for (const [label, fn] of refusals) {
      await expect(asApp(ORG_A, M, fn), label).rejects.toThrow(/row-level security/);
    }
    // A manager records an approved absence for anyone.
    expect(await asApp(ORG_A, G, (q) => newAbsence(q, A_.px, G, "approved"), { lens: true })).toBeTruthy();
  });

  it("a person writes only the facts their own correction states: its voids and its additions, once (review LO-03)", async () => {
    const stated = (q: Q) =>
      newCorrection(q, A_.pm, M, "person", {
        add: [
          { kind: "clock_out", time: "17:00", nextDay: false },
          { kind: "break_start", time: "13:00", nextDay: false, breakType: "Meal" },
        ],
        voidIds: [A_.em],
      });
    const refusedFact = (label: string, fact: (q: Q, c: string) => Promise<unknown>) =>
      expect(
        asApp(ORG_A, M, async (q) => fact(q, await stated(q))),
        label,
      ).rejects.toThrow("hr: a correction fact is one its correction states");
    await refusedFact("an addition it does not state", (q, c) =>
      q(EVENT, [ORG_A, A_.pm, "clock_in", DAY, "correction", null, null, null, c]),
    );
    await refusedFact("another break type", (q, c) =>
      q(EVENT, [ORG_A, A_.pm, "break_start", DAY, "correction", "Break", null, null, c]),
    );
    await refusedFact("an addition twice", async (q, c) => {
      await q(EVENT, [ORG_A, A_.pm, "clock_out", DAY, "correction", null, null, null, c]);
      await q(EVENT, [ORG_A, A_.pm, "clock_out", DAY, "correction", null, null, null, c]);
    });
    // A void of the right event, named by another correction of the day, is not this correction's.
    await refusedFact("a void it does not state", async (q, c) => {
      const other = await newCorrection(q, A_.pm, M);
      await q(EVENT, [ORG_A, A_.pm, "void", DAY, "correction", null, null, A_.em, other]);
      return c;
    });
    // Exactly what it states goes in.
    await asApp(ORG_A, M, async (q) => {
      const c = await stated(q);
      await q(EVENT, [ORG_A, A_.pm, "void", DAY, "correction", null, null, A_.em, c]);
      await q(EVENT, [ORG_A, A_.pm, "clock_out", DAY, "correction", null, null, null, c]);
      await q(EVENT, [ORG_A, A_.pm, "break_start", DAY, "correction", "Meal", null, null, c]);
    });
  });

  it("a monitor person applies their own correction; on a deduct or hourly day a manager must (hr_needs_manager)", async () => {
    await asApp(ORG_A, M, async (q) => {
      const c = await newCorrection(q, A_.pm, M, "person", {
        add: [
          { kind: "clock_in", time: "09:00", nextDay: false },
          { kind: "clock_out", time: "17:00", nextDay: false },
        ],
        voidIds: [A_.em],
      });
      await q(EVENT, [ORG_A, A_.pm, "void", DAY, "correction", null, null, A_.em, c]);
      await q(EVENT, [ORG_A, A_.pm, "clock_in", DAY, "correction", null, null, null, c]);
      await q(EVENT, [ORG_A, A_.pm, "clock_out", DAY, "correction", null, null, null, c]);
      const done = await q(
        "update app.hr_time_corrections set status = 'applied', step = null, decided_by_user_id = $2, decided_at = now() where id = $1",
        [c, M],
      );
      expect(done.rowCount).toBe(1);
    });
    const needs = await asApp(ORG_A, M, async (q) => {
      const r = await q(
        "select app.hr_needs_manager($1, $4) as m, app.hr_needs_manager($2, $4) as d, app.hr_needs_manager($3, $4) as h",
        [A_.pm, A_.pd, A_.ph, DAY],
      );
      return r.rows[0];
    });
    expect(needs).toEqual({ m: false, d: true, h: true });
    for (const [user, person] of [
      [D, A_.pd],
      [H, A_.ph],
    ] as const) {
      await expect(
        asApp(ORG_A, user, async (q) => {
          const c = await newCorrection(q, person, user);
          await q(EVENT, [ORG_A, person, "clock_out", DAY, "correction", null, null, null, c]);
        }),
        person,
      ).rejects.toThrow("hr: a manager applies this correction");
      // Confirming moves it to a manager; applying it themselves is refused.
      await asApp(ORG_A, user, async (q) => {
        const c = await newCorrection(q, person, user);
        await expect(
          q("update app.hr_time_corrections set status = 'applied', step = null where id = $1", [c]),
        ).rejects.toThrow("hr: a manager applies this correction");
      });
      await asApp(ORG_A, user, async (q) => {
        const c = await newCorrection(q, person, user);
        const moved = await q(
          "update app.hr_time_corrections set step = 'manager', person_confirmed_at = now() where id = $1",
          [c],
        );
        expect(moved.rowCount).toBe(1);
      });
      // With the lens the correction's events go in.
      await asApp(
        ORG_A,
        G,
        async (q) => {
          const c = await newCorrection(q, person, user, "manager");
          await q(EVENT, [ORG_A, person, "clock_out", DAY, "correction", null, null, null, c]);
          await q("update app.hr_time_corrections set status = 'applied', step = null where id = $1", [c]);
        },
        { lens: true },
      );
    }
    // A monitor person cannot send their own correction to a manager.
    await expect(
      asApp(ORG_A, M, async (q) => {
        const c = await newCorrection(q, A_.pm, M);
        await q(
          "update app.hr_time_corrections set step = 'manager', person_confirmed_at = now() where id = $1",
          [c],
        );
      }),
    ).rejects.toThrow(/^hr: /);
  });

  it("the deduct policy of the terms in force wins over the group's; with neither it is monitor", async () => {
    await asMigrator(async (q) => {
      await q("select set_config('app.organization_id', $1, true)", [ORG_A]);
      await q(
        "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency, time_policy) values ($1, $2, '2026-12-15', 'monthly', 100000, 'USD', 'deduct')",
        [ORG_A, A_.pm],
      );
      const r = await q(
        "select app.hr_needs_manager($1, '2026-12-14') as before, app.hr_needs_manager($1, '2026-12-15') as after, app.hr_needs_manager($2, '2026-12-15') as none",
        [A_.pm, randomUUID()],
      );
      expect(r.rows[0]).toEqual({ before: false, after: true, none: false });
    });
    // Another tenant's person is unknown here: monitor.
    const other = await asApp(ORG_B, null, (q) =>
      q("select app.hr_needs_manager($1, $2) as m", [A_.pd, DAY]).then((r) => r.rows[0].m),
    );
    expect(other).toBe(false);
  });

  it("a terms row another row corrects is never in force, like in the engine (review ME-04)", async () => {
    await asMigrator(async (q) => {
      await q("select set_config('app.organization_id', $1, true)", [ORG_A]);
      // H is hourly from January; a monitor monthly row from the 5th is voided by a row that starts on the 20th.
      const voided = await q(
        "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency, time_policy) values ($1, $2, '2026-12-05', 'monthly', 100000, 'USD', 'monitor') returning id",
        [ORG_A, A_.ph],
      );
      await q(
        "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency, time_policy, corrects) values ($1, $2, '2026-12-20', 'monthly', 100000, 'USD', 'monitor', $3)",
        [ORG_A, A_.ph, voided.rows[0].id],
      );
      const r = await q(
        "select app.hr_needs_manager($1, '2026-12-10') as voided_span, app.hr_needs_manager($1, '2026-12-20') as correction",
        [A_.ph],
      );
      // The 10th is still under the hourly row (pay depends on the clock); from the 20th the monitor correction.
      expect(r.rows[0]).toEqual({ voided_span: true, correction: false });
    });
  });

  it("a void names an event of the same person and a correction fact names a pending correction of the same person, even with the lens", async () => {
    for (const lens of [false, true]) {
      // Voiding P_X's event under P_M's own correction.
      await expect(
        asApp(
          ORG_A,
          M,
          async (q) => {
            const c = await newCorrection(q, A_.pm, M);
            await q(EVENT, [ORG_A, A_.pm, "void", DAY, "correction", null, null, A_.ex, c]);
          },
          { lens },
        ),
        `void lens=${lens}`,
      ).rejects.toThrow(/^hr: /);
      // P_M's fact under P_X's correction.
      await expect(
        asApp(
          ORG_A,
          M,
          (q) => q(EVENT, [ORG_A, A_.pm, "clock_out", DAY, "correction", null, null, null, A_.cx]),
          {
            lens,
          },
        ),
        `foreign correction lens=${lens}`,
      ).rejects.toThrow(/^hr: /);
    }
    // A decided correction takes no more facts, and a void never voids a void.
    await expect(
      asApp(ORG_A, null, (q) =>
        q(EVENT, [ORG_A, A_.pm, "clock_out", DAY, "correction", null, null, null, A_.cmApplied]),
      ),
    ).rejects.toThrow(/^hr: /);
    await expect(
      asApp(ORG_A, null, async (q) => {
        const c = await newCorrection(q, A_.pm, M);
        const v = await q(`${EVENT} returning id`, [
          ORG_A,
          A_.pm,
          "void",
          DAY,
          "correction",
          null,
          null,
          A_.em,
          c,
        ]);
        await q(EVENT, [ORG_A, A_.pm, "void", DAY, "correction", null, null, v.rows[0].id, c]);
      }),
    ).rejects.toThrow(/^hr: /);
    // A correction fact belongs to the corrected day.
    await expect(
      asApp(ORG_A, null, async (q) => {
        const c = await newCorrection(q, A_.pm, M);
        await q(EVENT, [ORG_A, A_.pm, "clock_out", "2026-12-02", "correction", null, null, null, c]);
      }),
    ).rejects.toThrow(/^hr: /);
  });

  it("a correction's content never changes, a decided one never moves, a person cancels their own and only a manager applies a manager step", async () => {
    for (const [col, value] of [
      ["reason", "Changed"],
      ["add", '[{"kind":"clock_out"}]'],
      ["local_date", "2026-12-02"],
    ] as const) {
      for (const [user, lens] of [
        [M, false],
        [G, true],
        [null, false],
      ] as const) {
        await expect(
          asApp(
            ORG_A,
            user,
            (q) => q(`update app.hr_time_corrections set ${col} = $2 where id = $1`, [A_.cmManager, value]),
            {
              lens,
            },
          ),
          `${col} ${user} ${lens}`,
        ).rejects.toThrow("hr: a correction's content never changes");
      }
    }
    await expect(
      asApp(ORG_A, M, (q) =>
        q("update app.hr_time_corrections set status = 'applied', step = null where id = $1", [A_.cmManager]),
      ),
    ).rejects.toThrow("hr: a manager applies this correction");
    const cancelled = await asApp(ORG_A, M, (q) =>
      q("update app.hr_time_corrections set status = 'cancelled', step = null where id = $1", [A_.cmManager]),
    );
    expect(cancelled.rowCount).toBe(1);
    for (const [user, lens] of [
      [M, false],
      [G, true],
      [null, false],
    ] as const) {
      await expect(
        asApp(
          ORG_A,
          user,
          (q) =>
            q("update app.hr_time_corrections set status = 'pending', step = 'person' where id = $1", [
              A_.cmApplied,
            ]),
          { lens },
        ),
      ).rejects.toThrow("hr: a decided correction never changes");
    }
    // A member cannot update another person's correction (RLS: zero rows).
    const other = await asApp(ORG_A, M, (q) =>
      q("update app.hr_time_corrections set status = 'cancelled', step = null where id = $1", [A_.cx]),
    );
    expect(other.rowCount).toBe(0);
    // Nobody but a manager or the person records themselves as the decider.
    await expect(
      asApp(ORG_A, M, async (q) => {
        const c = await newCorrection(q, A_.pm, M);
        await q(
          "update app.hr_time_corrections set status = 'rejected', step = null, decided_by_user_id = $2 where id = $1",
          [c, G],
        );
      }),
    ).rejects.toThrow(/^hr: /);
  });

  it("a person never withdraws a correction a manager asked for, at either step (review ME-01)", async () => {
    for (const step of ["manager", "person"] as const) {
      await expect(
        asApp(ORG_A, M, async (q) => {
          // A manager's correction of M's day (through the HR agent it waits at the manager's step).
          const c = await asLensInsert(q, A_.pm, G, step);
          await q("update app.hr_time_corrections set status = 'cancelled', step = null where id = $1", [c]);
        }),
        step,
      ).rejects.toThrow("hr: only the person who asked withdraws this correction");
    }
    // Their own request and a job's proposal (no requester) stay theirs to withdraw.
    for (const by of [M, null]) {
      const done = await asApp(ORG_A, M, async (q) => {
        const c = await asLensInsert(q, A_.pm, by, "person");
        return q("update app.hr_time_corrections set status = 'cancelled', step = null where id = $1", [c]);
      });
      expect(done.rowCount, String(by)).toBe(1);
    }
  });

  it("an absence moves proposed → requested → approved | rejected | cancelled; a person never approves and its content never changes", async () => {
    await asApp(ORG_A, M, async (q) => {
      const a = await newAbsence(q, A_.pm, M, "proposed");
      expect((await q("update app.hr_absences set status = 'requested' where id = $1", [a])).rowCount).toBe(
        1,
      );
      expect((await q("update app.hr_absences set status = 'cancelled' where id = $1", [a])).rowCount).toBe(
        1,
      );
      await expect(q("update app.hr_absences set status = 'requested' where id = $1", [a])).rejects.toThrow(
        "hr: a decided absence never changes",
      );
    });
    await expect(
      asApp(ORG_A, M, async (q) => {
        const a = await newAbsence(q, A_.pm, M, "requested");
        await q("update app.hr_absences set status = 'approved' where id = $1", [a]);
      }),
    ).rejects.toThrow("hr: a manager decides this absence");
    await asApp(
      ORG_A,
      G,
      async (q) => {
        const decided = await q(
          "update app.hr_absences set status = 'approved', decided_by_user_id = $2, decided_at = now() where id = $1",
          [A_.ax, G],
        );
        expect(decided.rowCount).toBe(1);
        expect(
          (await q("update app.hr_absences set status = 'cancelled' where id = $1", [A_.ax])).rowCount,
        ).toBe(1);
      },
      { lens: true },
    );
    // A person cancels nothing approved, and an approved absence never goes back to requested.
    await expect(
      asApp(ORG_A, M, async (q) => {
        await q("select set_config('app.hr_lens', 'manage', true)");
        const a = await newAbsence(q, A_.pm, G, "approved");
        await q("select set_config('app.hr_lens', '', true)");
        await q("update app.hr_absences set status = 'cancelled' where id = $1", [a]);
      }),
    ).rejects.toThrow("hr: a manager decides this absence");
    await expect(
      asApp(
        ORG_A,
        G,
        async (q) => {
          const a = await newAbsence(q, A_.pm, G, "approved");
          await q("update app.hr_absences set status = 'requested' where id = $1", [a]);
        },
        { lens: true },
      ),
    ).rejects.toThrow("hr: this absence cannot move there");
    for (const [user, lens] of [
      [X, false],
      [G, true],
      [null, false],
    ] as const) {
      await expect(
        asApp(
          ORG_A,
          user,
          (q) => q("update app.hr_absences set to_date = '2026-12-19' where id = $1", [A_.ax]),
          {
            lens,
          },
        ),
        `${user} ${lens}`,
      ).rejects.toThrow("hr: an absence's content never changes");
    }
  });

  it("clock events are never updated or deleted; corrections, absences and holidays never deleted; no time table truncated", async () => {
    const stmts = [
      "update app.hr_time_events set local_date = local_date",
      "delete from app.hr_time_events",
      "delete from app.hr_time_corrections",
      "delete from app.hr_absences",
      "delete from app.hr_holidays",
    ];
    for (const stmt of stmts) {
      for (const [user, lens] of [
        [M, false],
        [G, true],
        [null, false],
      ] as const) {
        await expect(
          asApp(ORG_A, user, (q) => q(stmt), { lens }),
          `${stmt} ${lens}`,
        ).rejects.toThrow(/permission denied/);
      }
    }
    for (const tbl of TIME_TABLES) {
      await expect(
        asApp(ORG_A, null, (q) => q(`truncate app.${tbl}`)),
        tbl,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("absence types, policies, calendars and holidays: every member reads them; only the lens or user-less writes them", async () => {
    const config = ["hr_absence_types", "hr_absence_policies", "hr_calendars", "hr_holidays"];
    for (const tbl of config) {
      expect(await asApp(ORG_A, M, (q) => count(q, tbl)), tbl).toBe(await seeded(tbl));
    }
    const writes: [string, unknown[]][] = [
      [
        "insert into app.hr_absence_types (organization_id, key, label, paid) values ($1, 'moving', 'Moving day', false)",
        [ORG_A],
      ],
      ["insert into app.hr_absence_policies (organization_id, type_key) values ($1, 'sick')", [ORG_A]],
      ["insert into app.hr_calendars (organization_id, name) values ($1, 'Calendar C3')", [ORG_A]],
      [
        "insert into app.hr_holidays (organization_id, calendar_id, date, name) values ($1, $2, '2026-12-31', 'Holiday H3')",
        [ORG_A, A_.calendar],
      ],
    ];
    for (const [stmt, values] of writes) {
      await expect(
        asApp(ORG_A, M, (q) => q(stmt, values)),
        stmt,
      ).rejects.toThrow(/row-level security/);
      expect((await asApp(ORG_A, G, (q) => q(stmt, values), { lens: true })).rowCount, stmt).toBe(1);
      expect((await asApp(ORG_A, null, (q) => q(stmt, values))).rowCount, stmt).toBe(1);
    }
    const updates = [
      "update app.hr_absence_types set label = 'Study days'",
      "update app.hr_absence_policies set days_per_year_halves = 46",
      "update app.hr_calendars set name = 'Calendar C1b'",
      "update app.hr_holidays set removed_at = now()",
    ];
    for (const stmt of updates) {
      expect((await asApp(ORG_A, M, (q) => q(stmt))).rowCount, `${stmt} member`).toBe(0);
      expect(
        (await asApp(ORG_A, G, (q) => q(stmt), { lens: true })).rowCount,
        `${stmt} lens`,
      ).toBeGreaterThan(0);
    }
  });

  it("every 07.20 policy is RESTRICTIVE and ANDs with the tenant policy", async () => {
    const res = await db.query(
      `select tablename, policyname, permissive from pg_policies
        where schemaname = 'app' and tablename = any($1) and policyname <> 'tenant_isolation' order by 1, 2`,
      [[...TIME_TABLES]],
    );
    expect(new Set(res.rows.map((r) => r.tablename))).toEqual(new Set(TIME_TABLES));
    for (const r of res.rows) expect(r.permissive, `${r.tablename}.${r.policyname}`).toBe("RESTRICTIVE");
  });
});

describe("HR time functions (07.20 D-26, D-42, PD-09, PD-21)", () => {
  it("app.due_hr_time_orgs lists every organization with HR settings, agent or not, ids only (review CR-01)", async () => {
    const due = await asApp(ORG_B, null, (q) =>
      q("select * from app.due_hr_time_orgs(10)").then((r) => r.rows),
    );
    expect(due).toEqual([ORG_A, ORG_B].sort().map((organization_id) => ({ organization_id })));
    const one = await asApp(ORG_B, null, (q) =>
      q("select * from app.due_hr_time_orgs(0)").then((r) => r.rows),
    );
    expect(one).toHaveLength(1);
  });

  it("app.due_hr_time_orgs lists the least recently ticked first, so a full batch never starves the rest (review ME-05)", async () => {
    const first = (setup: string, params: unknown[]) =>
      asMigrator(async (q) => {
        await q(setup, params);
        return (await q("select * from app.due_hr_time_orgs(1)")).rows;
      });
    const tick = "update app.hr_settings set time_ticked_at = $2 where organization_id = $1";
    expect(await first(tick, [ORG_A, "2031-01-01T00:00:00Z"])).toEqual([{ organization_id: ORG_B }]);
    expect(await first(tick, [ORG_B, "2031-01-01T00:00:00Z"])).toEqual([{ organization_id: ORG_A }]);
    const both = await asMigrator(async (q) => {
      await q(tick, [ORG_A, "2031-01-01T00:15:00Z"]);
      await q(tick, [ORG_B, "2031-01-01T00:00:00Z"]);
      return (await q("select * from app.due_hr_time_orgs(1)")).rows;
    });
    expect(both).toEqual([{ organization_id: ORG_B }]);
  });

  it("both functions are SECURITY DEFINER as the migrator with a fixed search_path, executable by the app role only", async () => {
    const fns = await db.query(
      `select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig,
              has_function_privilege('ocw_app', p.oid, 'EXECUTE') as app,
              has_function_privilege('ocw_auth', p.oid, 'EXECUTE') as auth
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname in ('due_hr_time_orgs', 'hr_needs_manager') order by 1`,
    );
    expect(fns.rows).toEqual(
      ["due_hr_time_orgs", "hr_needs_manager"].map((proname) => ({
        proname,
        prosecdef: true,
        owner: "ocw_migrator",
        proconfig: ["search_path=pg_catalog, pg_temp"],
        app: true,
        auth: false,
      })),
    );
  });
});
