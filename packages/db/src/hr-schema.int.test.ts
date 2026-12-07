import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.19 (D-24, D-26, D-27, D-28, D-39, D-40, PD-07 … PD-09, PD-13, PD-14; ADR-0054): HR storage. A fresh database
 * with every migration and post-migrate applied: the fifteen `app.hr_*` tables, their named checks and uniqueness, the
 * `hr` card kind, then as `ocw_app` the tenant policy, the RESTRICTIVE person / operator / lens policies, the
 * append-only revokes and the two SECURITY DEFINER functions. Every name and amount is fictional.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;

const ORG_A = randomUUID();
const ORG_B = randomUUID();
/** Member M (person P_M), member X (person P_X), the route's payer O and intermediary I, a manager G. */
const M = randomUUID();
const X = randomUUID();
const O = randomUUID();
const I = randomUUID();
const G = randomUUID();

const HR_TABLES = [
  "hr_settings",
  "hr_groups",
  "hr_pay_routes",
  "hr_people",
  "hr_person_groups",
  "hr_terms",
  "hr_raise_rules",
  "hr_monthly_inputs",
  "hr_months",
  "hr_ledger",
  "hr_fx_rates",
  "hr_fundings",
  "hr_payouts",
  "hr_questions",
  "hr_proposals",
] as const;

/** Org A's committed HR fixture (inserted as the migrator): one via-intermediary route R operated by O and I. */
const A_ = {
  route: randomUUID(),
  group: randomUUID(),
  pm: randomUUID(),
  px: randomUUID(),
  pn: randomUUID(),
  month: randomUUID(),
  funding: randomUUID(),
  payoutM: randomUUID(),
  payoutX: randomUUID(),
  rate: randomUUID(),
  agent: randomUUID(),
  conv: randomUUID(),
  msg: randomUUID(),
};
/** Org B's month (for the cross-tenant function call). */
const B_ = { route: randomUUID(), person: randomUUID(), month: randomUUID(), payout: randomUUID() };

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  for (const org of [ORG_A, ORG_B]) {
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const u of [M, X, O, I, G]) {
    await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@hr.test`]);
  }
  const q = (text: string, values: unknown[]) => db.query(text, values);
  await q(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id) values ($1, $2, 'HR', 'hr', 'x', 'mock', 'mock-1')",
    [A_.agent, ORG_A],
  );
  await q(
    "insert into app.conversations (id, organization_id, kind, name, slug, created_by) values ($1, $2, 'channel', 'pay', 'pay', $3)",
    [A_.conv, ORG_A, G],
  );
  await q(
    "insert into app.messages (id, organization_id, conversation_id, seq, author_kind, author_id, body) values ($1, $2, $3, 1, 'user', $4, 'Payouts')",
    [A_.msg, ORG_A, A_.conv, G],
  );
  await q(
    "insert into app.hr_settings (organization_id, agent_id, managers_conversation_id, next_run_at) values ($1, $2, $3, now() - interval '1 minute')",
    [ORG_A, A_.agent, A_.conv],
  );
  await q(
    "insert into app.hr_pay_routes (id, organization_id, name, kind, payer_user_id, intermediary_user_id, pay_currency, funding_currency, fx_source, commission_percent) values ($1, $2, 'Route R', 'via_intermediary', $3, $4, 'USD', 'EUR', 'airwallex', '0.5')",
    [A_.route, ORG_A, O, I],
  );
  await q(
    "insert into app.hr_groups (id, organization_id, name, default_route_id) values ($1, $2, 'Group G1', $3)",
    [A_.group, ORG_A, A_.route],
  );
  await q(
    "insert into app.hr_people (id, organization_id, user_id, display_name, start_date) values ($1, $2, $3, 'Person A1', '2026-01-01'), ($4, $2, $5, 'Person A2', '2026-01-01'), ($6, $2, null, 'Person A3', '2026-03-01')",
    [A_.pm, ORG_A, M, A_.px, X, A_.pn],
  );
  await q(
    "insert into app.hr_person_groups (organization_id, person_id, group_id) values ($1, $2, $4), ($1, $3, $4)",
    [ORG_A, A_.pm, A_.px, A_.group],
  );
  await q(
    "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency, route_id) values ($1, $2, '2026-01-01', 'monthly', 100000, 'USD', $4), ($1, $3, '2026-01-01', 'monthly', 120000, 'USD', $4)",
    [ORG_A, A_.pm, A_.px, A_.route],
  );
  await q(
    "insert into app.hr_raise_rules (organization_id, person_id, kind, months, delta_minor, currency) values ($1, $2, 'every_months', 12, 5000, 'USD')",
    [ORG_A, A_.pm],
  );
  await q(
    "insert into app.hr_raise_rules (organization_id, group_id, kind, months, amount_minor, currency) values ($1, $2, 'after_months', 6, 110000, 'USD')",
    [ORG_A, A_.group],
  );
  await q(
    "insert into app.hr_monthly_inputs (organization_id, person_id, period) values ($1, $2, '2026-11'), ($1, $3, '2026-11')",
    [ORG_A, A_.pm, A_.px],
  );
  await q(
    "insert into app.hr_months (id, organization_id, period, status, confirmation_seq) values ($1, $2, '2026-11', 'confirmed', 1)",
    [A_.month, ORG_A],
  );
  await q(
    `insert into app.hr_ledger (organization_id, month_id, period, person_id, route_id, kind, stage, amount_minor, currency, breakdown, source, confirmation_seq)
     values ($1, $2, '2026-11', $3, $5, 'base', 'confirmed', 100000, 'USD', '1,000.00 USD monthly', 'terms', 1),
            ($1, $2, '2026-11', $4, $5, 'base', 'confirmed', 120000, 'USD', '1,200.00 USD monthly', 'terms', 1),
            ($1, $2, '2026-11', null, $5, 'commission', 'confirmed', 1000, 'EUR', '0.5 % × 2,000.00 EUR = 10.00 EUR', 'commission', 1)`,
    [ORG_A, A_.month, A_.pm, A_.px, A_.route],
  );
  await q(
    "insert into app.hr_fx_rates (id, organization_id, base, quote, rate, source, rate_at) values ($1, $2, 'EUR', 'USD', '1.087015', 'airwallex', now())",
    [A_.rate, ORG_A],
  );
  await q(
    "insert into app.hr_fundings (id, organization_id, month_id, route_id, confirmation_seq, payer_user_id, intermediary_user_id, currency, counter_value_minor, commission_minor, total_minor, fx_rate_id) values ($1, $2, $3, $4, 1, $5, $6, 'EUR', 202389, 1012, 203401, $7)",
    [A_.funding, ORG_A, A_.month, A_.route, O, I, A_.rate],
  );
  await q(
    "insert into app.hr_payouts (id, organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, operator_user_id, amount_minor, currency) values ($1, $2, $3, $4, $5, 1, 'Person A1', $7, 100000, 'USD'), ($6, $2, $3, $4, $8, 1, 'Person A2', $7, 120000, 'USD')",
    [A_.payoutM, ORG_A, A_.month, A_.route, A_.pm, A_.payoutX, I, A_.px],
  );
  await q(
    "insert into app.hr_questions (organization_id, kind, person_id, target_user_id, text) values ($1, 'missing_info', $2, $3, 'How many days did you work?'), ($1, 'missing_info', $4, $5, 'How many days did you work?')",
    [ORG_A, A_.pm, M, A_.px, X],
  );
  await q(
    `insert into app.hr_proposals (organization_id, kind, payload, person_id, requested_by_agent_id, requested_for_user_id) values ($1, 'terms.add', '{"personId":"x"}', $2, $3, $4)`,
    [ORG_A, A_.pm, A_.agent, G],
  );
  // Org B: a confirmed month with one pending payout.
  await q(
    "insert into app.hr_pay_routes (id, organization_id, name, kind, payer_user_id, pay_currency) values ($1, $2, 'Route B', 'direct', $3, 'EUR')",
    [B_.route, ORG_B, O],
  );
  await q(
    "insert into app.hr_people (id, organization_id, display_name, start_date) values ($1, $2, 'Person B1', '2026-01-01')",
    [B_.person, ORG_B],
  );
  await q(
    "insert into app.hr_months (id, organization_id, period, status, confirmation_seq) values ($1, $2, '2026-11', 'confirmed', 1)",
    [B_.month, ORG_B],
  );
  await q(
    "insert into app.hr_payouts (id, organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, operator_user_id, amount_minor, currency) values ($1, $2, $3, $4, $5, 1, 'Person B1', $6, 50000, 'EUR')",
    [B_.payout, ORG_B, B_.month, B_.route, B_.person, O],
  );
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

/** Runs one statement as the migrator inside a savepoint and expects it to fail with `code` on `constraint`. */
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

describe("HR storage (07.19 D-24, D-26, D-39, PD-07)", () => {
  it("creates the fifteen app.hr_* tables, each org-scoped, forced and under the tenant policy", async () => {
    const res = await db.query(
      `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
              exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation') as tenant,
              exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'organization_id') as org
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relkind = 'r' and c.relname like 'hr\\_%' order by 1`,
    );
    expect(res.rows.map((r) => r.tbl)).toEqual([...HR_TABLES].sort());
    for (const r of res.rows)
      expect(r, r.tbl).toMatchObject({ rls: true, force: true, tenant: true, org: true });
  });

  it("a user-less tenant transaction writes settings, a route, an account-less person, terms, a month, a confirmed line and a payout and reads them back", async () => {
    const rows = await asApp(ORG_B, null, async (q) => {
      const person = randomUUID();
      const route = randomUUID();
      const month = randomUUID();
      await q("insert into app.hr_settings (organization_id) values ($1)", [ORG_B]);
      await q(
        "insert into app.hr_pay_routes (id, organization_id, name, kind, payer_user_id, pay_currency) values ($1, $2, 'Route B2', 'direct', $3, 'EUR')",
        [route, ORG_B, O],
      );
      await q(
        "insert into app.hr_people (id, organization_id, display_name, start_date) values ($1, $2, 'Person B2', '2026-02-01')",
        [person, ORG_B],
      );
      await q(
        "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency, route_id) values ($1, $2, '2026-02-01', 'monthly', 9007199254740991, 'EUR', $3)",
        [ORG_B, person, route],
      );
      await q(
        "insert into app.hr_months (id, organization_id, period, status, confirmation_seq) values ($1, $2, '2026-12', 'confirmed', 1)",
        [month, ORG_B],
      );
      await q(
        "insert into app.hr_ledger (organization_id, month_id, period, person_id, route_id, kind, stage, amount_minor, currency, breakdown, source, confirmation_seq) values ($1, $2, '2026-12', $3, $4, 'deduction', 'confirmed', -3226, 'EUR', '1 missed days × 1,000.00 EUR / 31 days', 'input', 1)",
        [ORG_B, month, person, route],
      );
      await q(
        "insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, operator_user_id, amount_minor, currency) values ($1, $2, $3, $4, 1, 'Person B2', $5, 96774, 'EUR')",
        [ORG_B, month, route, person, O],
      );
      const read = await q(
        `select s.time_zone, s.calc_day, s.calc_time, s.chase_day, s.chase_time, s.fx_deviation_percent, s.preset,
                p.user_id, p.status, t.amount_minor, l.amount_minor as line, l.stage, y.status as payout, m.build_seq
           from app.hr_settings s, app.hr_people p
           join app.hr_terms t on t.person_id = p.id
           join app.hr_ledger l on l.person_id = p.id
           join app.hr_payouts y on y.person_id = p.id
           join app.hr_months m on m.id = y.month_id
          where p.display_name = 'Person B2'`,
      );
      return read.rows;
    });
    expect(rows).toEqual([
      {
        time_zone: "UTC",
        calc_day: 24,
        calc_time: "09:00",
        chase_day: 29,
        chase_time: "09:00",
        fx_deviation_percent: "5",
        preset: null,
        user_id: null,
        status: "active",
        // bigint comes back as text from pg; drizzle maps it to a JS number (D-40).
        amount_minor: "9007199254740991",
        line: "-3226",
        stage: "confirmed",
        payout: "pending",
        build_seq: 0,
      },
    ]);
  });

  it("tenant B reads none of A's HR rows and cannot insert with A's organization id", async () => {
    for (const tbl of HR_TABLES) {
      const n = await asApp(ORG_B, null, (q) =>
        q(`select count(*)::int as n from app.${tbl} where organization_id = $1`, [ORG_A]),
      );
      expect(n.rows[0].n, tbl).toBe(0);
    }
    await expect(
      asApp(ORG_B, null, (q) =>
        q(
          "insert into app.hr_people (organization_id, display_name, start_date) values ($1, 'Person A9', '2026-01-01')",
          [ORG_A],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("the named checks refuse out-of-range days, missing amounts, malformed periods, statuses and rates", async () => {
    await refused(
      "insert into app.hr_settings (organization_id, calc_day) values ($1, 29)",
      [ORG_B],
      "hr_settings_calc_day_ck",
    );
    await refused(
      "insert into app.hr_settings (organization_id, calc_time) values ($1, '9:00')",
      [ORG_B],
      "hr_settings_calc_time_ck",
    );
    await refused(
      "insert into app.hr_settings (organization_id, preset) values ($1, 'B')",
      [ORG_B],
      "hr_settings_preset_ck",
    );
    await refused(
      "insert into app.hr_pay_routes (organization_id, name, kind, pay_currency, pay_by_day) values ($1, 'R', 'direct', 'EUR', 0)",
      [ORG_A],
      "hr_pay_routes_pay_by_day_ck",
    );
    await refused(
      "insert into app.hr_pay_routes (organization_id, name, kind, pay_currency, fx_source) values ($1, 'R', 'direct', 'EUR', 'ecb')",
      [ORG_A],
      "hr_pay_routes_fx_source_ck",
    );
    await refused(
      "insert into app.hr_pay_routes (organization_id, name, kind, pay_currency, commission_percent) values ($1, 'R', 'direct', 'EUR', '0.5000001')",
      [ORG_A],
      "hr_pay_routes_commission_percent_ck",
    );
    await refused(
      "insert into app.hr_terms (organization_id, person_id, effective_from, basis, currency) values ($1, $2, '2026-01-01', 'monthly', 'USD')",
      [ORG_A, A_.pm],
      "hr_terms_amount_minor_ck",
    );
    await refused(
      "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency) values ($1, $2, '2026-01-01', 'invoice', 100, 'USD')",
      [ORG_A, A_.pm],
      "hr_terms_amount_minor_ck",
    );
    await refused(
      "insert into app.hr_raise_rules (organization_id, person_id, group_id, kind, months, delta_minor, currency) values ($1, $2, $3, 'every_months', 12, 100, 'USD')",
      [ORG_A, A_.pm, A_.group],
      "hr_raise_rules_target_ck",
    );
    await refused(
      "insert into app.hr_raise_rules (organization_id, kind, months, delta_minor, currency) values ($1, 'every_months', 12, 100, 'USD')",
      [ORG_A],
      "hr_raise_rules_target_ck",
    );
    await refused(
      "insert into app.hr_raise_rules (organization_id, person_id, kind, months, currency) values ($1, $2, 'every_months', 12, 'USD')",
      [ORG_A, A_.pm],
      "hr_raise_rules_shape_ck",
    );
    await refused(
      "insert into app.hr_monthly_inputs (organization_id, person_id, period) values ($1, $2, '2026-13')",
      [ORG_A, A_.pn],
      "hr_monthly_inputs_period_ck",
    );
    await refused(
      "insert into app.hr_months (organization_id, period, status) values ($1, '2027-01', 'open')",
      [ORG_A],
      "hr_months_status_ck",
    );
    await refused(
      "insert into app.hr_ledger (organization_id, period, person_id, kind, stage, amount_minor, currency, breakdown, source) values ($1, '2026-12', $2, 'adjustment', 'paid', 100, 'USD', 'Adjustment', 'adjustment')",
      [ORG_A, A_.pm],
      "hr_ledger_stage_ck",
    );
    await refused(
      "insert into app.hr_ledger (organization_id, period, person_id, kind, stage, amount_minor, currency, breakdown, source) values ($1, '2026-12', $2, 'base', 'confirmed', 100, 'USD', 'Base', 'terms')",
      [ORG_A, A_.pm],
      "hr_ledger_confirmed_ck",
    );
    await refused(
      "insert into app.hr_fx_rates (organization_id, base, quote, rate, source, rate_at) values ($1, 'EUR', 'USD', '1e3', 'ecb', now())",
      [ORG_A],
      "hr_fx_rates_rate_ck",
    );
    await refused(
      "insert into app.hr_fx_rates (organization_id, base, quote, rate, source, rate_at) values ($1, 'EUR', 'USD', '0', 'ecb', now())",
      [ORG_A],
      "hr_fx_rates_rate_ck",
    );
    await refused(
      "insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, amount_minor, currency, status) values ($1, $2, $3, $4, 1, 'Person A3', 100, 'USD', 'sent')",
      [ORG_A, A_.month, A_.route, A_.pn],
      "hr_payouts_status_ck",
    );
  });

  it("one settings row per organization, one month per period, one person per account, one inputs row per person and month", async () => {
    await duplicate(
      "insert into app.hr_settings (organization_id) values ($1)",
      [ORG_A],
      "hr_settings_org_uq",
    );
    await duplicate(
      "insert into app.hr_months (organization_id, period) values ($1, '2026-11')",
      [ORG_A],
      "hr_months_period_uq",
    );
    await duplicate(
      "insert into app.hr_people (organization_id, user_id, display_name, start_date) values ($1, $2, 'Person A1 again', '2026-01-01')",
      [ORG_A, M],
      "hr_people_user_idx",
    );
    // Many people without an account (D-02).
    await db.query("begin");
    try {
      const r = await db.query(
        "insert into app.hr_people (organization_id, display_name, start_date) values ($1, 'Person A4', '2026-01-01'), ($1, 'Person A5', '2026-01-01')",
        [ORG_A],
      );
      expect(r.rowCount).toBe(2);
    } finally {
      await db.query("rollback");
    }
    await duplicate(
      "insert into app.hr_monthly_inputs (organization_id, person_id, period) values ($1, $2, '2026-11')",
      [ORG_A, A_.pm],
      "hr_monthly_inputs_period_uq",
    );
  });

  it("one live payout per (month, person, route) and one live funding per (month, route); a void row frees the key", async () => {
    const payout =
      "insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, amount_minor, currency) values ($1, $2, $3, $4, 2, 'Person A1', 100000, 'USD')";
    const funding =
      "insert into app.hr_fundings (organization_id, month_id, route_id, confirmation_seq, currency, status) values ($1, $2, $3, 2, 'EUR', 'awaiting_rate')";
    await duplicate(payout, [ORG_A, A_.month, A_.route, A_.pm], "hr_payouts_one_live_idx");
    await duplicate(funding, [ORG_A, A_.month, A_.route], "hr_fundings_one_live_idx");
    await db.query("begin");
    try {
      await db.query("update app.hr_payouts set status = 'void' where id = $1", [A_.payoutM]);
      await db.query("update app.hr_fundings set status = 'void' where id = $1", [A_.funding]);
      expect((await db.query(payout, [ORG_A, A_.month, A_.route, A_.pm])).rowCount).toBe(1);
      expect((await db.query(funding, [ORG_A, A_.month, A_.route])).rowCount).toBe(1);
    } finally {
      await db.query("rollback");
    }
  });

  it("a person, route or month of another organization cannot be referenced (composite foreign keys)", async () => {
    await refusedBy(
      "23503",
      "insert into app.hr_terms (organization_id, person_id, effective_from, basis, amount_minor, currency) values ($1, $2, '2026-01-01', 'monthly', 1, 'EUR')",
      [ORG_B, A_.pm],
      "hr_terms_person_fk",
    );
    await refusedBy(
      "23503",
      "insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, amount_minor, currency) values ($1, $2, $3, $4, 1, 'Person B1', 1, 'EUR')",
      [ORG_B, A_.month, B_.route, B_.person],
      "hr_payouts_month_fk",
    );
  });

  it("message_cards accepts the platform-owned hr kind", async () => {
    await db.query("begin");
    try {
      const r = await db.query(
        "insert into app.message_cards (message_id, organization_id, conversation_id, agent_id, kind, title, status, platform_owned) values ($1, $2, $3, $4, 'hr', 'Route R payouts', 'pending', true)",
        [A_.msg, ORG_A, A_.conv, A_.agent],
      );
      expect(r.rowCount).toBe(1);
    } finally {
      await db.query("rollback");
    }
  });

  it("a deleted bot or managers conversation clears only its own column of the settings", async () => {
    await db.query("begin");
    try {
      await db.query("delete from app.messages where id = $1", [A_.msg]);
      await db.query("delete from app.conversations where id = $1", [A_.conv]);
      await db.query("delete from app.agents where id = $1", [A_.agent]);
      const s = await db.query(
        "select organization_id, agent_id, managers_conversation_id from app.hr_settings where organization_id = $1",
        [ORG_A],
      );
      expect(s.rows).toEqual([{ organization_id: ORG_A, agent_id: null, managers_conversation_id: null }]);
    } finally {
      await db.query("rollback");
    }
  });
});
