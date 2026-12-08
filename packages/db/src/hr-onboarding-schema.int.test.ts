import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.21 (D-02, D-20, D-21, D-24, D-25, D-40, D-41, D-45, PD-07 … PD-12; ADR-0056): HR onboarding and agenda
 * storage. A fresh database with every migration and post-migrate applied: the four new `app.hr_*` tables, the new
 * columns on existing HR tables, their named checks and uniqueness, then as `ocw_app` the tenant policy, the
 * RESTRICTIVE own-person, recipient and lens-only policies, the guard triggers and the revokes. Every name is fictional.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;

const ORG_A = randomUUID();
const ORG_B = randomUUID();
/**
 * Member M (person P_M, the recipient of a paid and a pending payout), member X (person P_X), operator O (no person),
 * W (person P_W, who operates their own payout on route R2), manager G (no person).
 */
const M = randomUUID();
const X = randomUUID();
const O = randomUUID();
const W = randomUUID();
const G = randomUUID();

const NEW_TABLES = ["hr_person_profile", "hr_imports", "hr_import_templates", "hr_agenda_runs"] as const;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

/** Org A's committed fixture (inserted as the migrator). */
const A_ = {
  agent: randomUUID(),
  route: randomUUID(),
  route2: randomUUID(),
  pm: randomUUID(),
  px: randomUUID(),
  pw: randomUUID(),
  month: randomUUID(),
  /** P_M's paid payout on R (operator O). */
  paid: randomUUID(),
  /** P_M's pending payout on R2 (operator O). */
  pending: randomUUID(),
  /** P_X's paid payout on R (operator O). */
  paidX: randomUUID(),
  /** P_W's pending payout on R2, operated by W themselves. */
  own: randomUUID(),
  /** P_X's proposed agent version and confirmed panel version. */
  pxProposed: randomUUID(),
  pxConfirmed: randomUUID(),
  /** P_M's confirmed panel version. */
  pmConfirmed: randomUUID(),
  invitation: randomUUID(),
  import: randomUUID(),
  template: randomUUID(),
  run: randomUUID(),
};
const B_ = { person: randomUUID(), profile: randomUUID(), import: randomUUID() };

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  for (const org of [ORG_A, ORG_B]) {
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const u of [M, X, O, W, G]) {
    await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [u, `${u}@hr.test`]);
  }
  const q = (text: string, values: unknown[]) => db.query(text, values);
  await q(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id) values ($1, $2, 'HR', 'hr', 'x', 'mock', 'mock-1')",
    [A_.agent, ORG_A],
  );
  await q("insert into app.hr_settings (organization_id, agent_id) values ($1, $2)", [ORG_A, A_.agent]);
  await q(
    "insert into app.hr_pay_routes (id, organization_id, name, kind, payer_user_id, pay_currency) values ($1, $3, 'Route R', 'direct', $4, 'USD'), ($2, $3, 'Route R2', 'direct', $4, 'USD')",
    [A_.route, A_.route2, ORG_A, O],
  );
  await q(
    "insert into app.hr_people (id, organization_id, user_id, display_name, start_date, invitation_id, invited_at, invite_expires_at) values ($1, $4, $5, 'Person A1', '2026-01-01', null, null, null), ($2, $4, $6, 'Person A2', '2026-01-01', null, null, null), ($3, $4, $7, 'Person A3', '2026-01-01', $8, now(), now() + interval '7 days')",
    [A_.pm, A_.px, A_.pw, ORG_A, M, X, W, A_.invitation],
  );
  await q(
    "insert into app.hr_months (id, organization_id, period, status, confirmation_seq) values ($1, $2, '2026-11', 'confirmed', 1)",
    [A_.month, ORG_A],
  );
  await q(
    `insert into app.hr_payouts (id, organization_id, month_id, route_id, person_id, confirmation_seq, payee_label, operator_user_id, amount_minor, currency, status, paid_at, paid_by)
     values ($1, $5, $6, $7, $9, 1, 'Person A1', $11, 100000, 'USD', 'paid', now(), $11),
            ($2, $5, $6, $8, $9, 1, 'Person A1', $11, 5000, 'USD', 'pending', null, null),
            ($3, $5, $6, $7, $10, 1, 'Person A2', $11, 120000, 'USD', 'paid', now(), $11),
            ($4, $5, $6, $8, $12, 1, 'Person A3', $13, 90000, 'USD', 'pending', null, null)`,
    [A_.paid, A_.pending, A_.paidX, A_.own, ORG_A, A_.month, A_.route, A_.route2, A_.pm, A_.px, O, A_.pw, W],
  );
  await q(
    `insert into app.hr_person_profile (id, organization_id, person_id, values, state, via, confirms, created_by, created_by_agent_id)
     values ($1, $4, $5, '{"phone":"+34 600 000 001"}', 'proposed', 'agent', null, $7, $8),
            ($2, $4, $5, '{"phone":"+34 600 000 002"}', 'confirmed', 'panel', null, $7, null),
            ($3, $4, $6, '{"legal_name":"Person A1"}', 'confirmed', 'panel', null, $9, null)`,
    [A_.pxProposed, A_.pxConfirmed, A_.pmConfirmed, ORG_A, A_.px, A_.pm, X, A_.agent, M],
  );
  await q(
    "insert into app.hr_imports (id, organization_id, created_by, source, file_sha256, status, applied_at) values ($1, $2, $3, 'direct', $4, 'applied', now())",
    [A_.import, ORG_A, G, SHA_A],
  );
  await q(
    `insert into app.hr_import_templates (id, organization_id, name, mapping, created_by) values ($1, $2, 'Template T1', '{"people":null}', $3)`,
    [A_.template, ORG_A, G],
  );
  await q(
    "insert into app.hr_agenda_runs (id, organization_id, kind, ref, period, user_id, route_id) values ($1, $2, 'chase', $3, '2026-11', $4, $5)",
    [A_.run, ORG_A, `chase:2026-11:${A_.route}:${O}`, O, A_.route],
  );
  await q(
    "insert into app.hr_questions (organization_id, kind, person_id, target_user_id, route_id, text, ref) values ($1, 'receipt_problem', $2, $3, $4, 'Payment not received', $5)",
    [ORG_A, A_.pm, O, A_.route, A_.paid],
  );
  // Org B: settings, one person with a profile version, one import.
  await q("insert into app.hr_settings (organization_id) values ($1)", [ORG_B]);
  await q(
    "insert into app.hr_people (id, organization_id, display_name, start_date) values ($1, $2, 'Person B1', '2026-01-01')",
    [B_.person, ORG_B],
  );
  await q(
    `insert into app.hr_person_profile (id, organization_id, person_id, values, state, via) values ($1, $2, $3, '{"country":"ES"}', 'confirmed', 'import')`,
    [B_.profile, ORG_B, B_.person],
  );
  await q(
    "insert into app.hr_imports (id, organization_id, source, file_sha256) values ($1, $2, 'direct', $3)",
    [B_.import, ORG_B, SHA_B],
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

const PROFILE =
  "insert into app.hr_person_profile (organization_id, person_id, values, state, via, confirms, created_by, created_by_agent_id) values ($1, $2, $3::jsonb, $4, $5, $6, $7, $8)";
const IMPORT =
  "insert into app.hr_imports (organization_id, created_by, source, file_sha256, status, preview, applied_at, discarded_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)";
const TEMPLATE =
  "insert into app.hr_import_templates (organization_id, name, mapping, created_by) values ($1, $2, $3::jsonb, $4)";
const RUN = "insert into app.hr_agenda_runs (organization_id, kind, ref, period) values ($1, $2, $3, $4)";

describe("HR onboarding and agenda storage (07.21 D-20, D-21, D-24, D-25, D-40, D-41, D-45)", () => {
  it("creates the four tables, each org-scoped, forced and under the tenant policy", async () => {
    const res = await db.query(
      `select c.relname as tbl, c.relrowsecurity as rls, c.relforcerowsecurity as force,
              exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation') as tenant,
              exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'organization_id') as org
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relkind = 'r' and c.relname = any($1) order by 1`,
      [[...NEW_TABLES]],
    );
    expect(res.rows.map((r) => r.tbl)).toEqual([...NEW_TABLES].sort());
    for (const r of res.rows)
      expect(r, r.tbl).toMatchObject({ rls: true, force: true, tenant: true, org: true });
  });

  it("a user-less tenant transaction stores a person, a confirmed profile version, an import, a template, an agenda run and a closed imported month with an import line, and reads them back", async () => {
    const rows = await asApp(ORG_A, null, async (q) => {
      const person = randomUUID();
      const imp = randomUUID();
      const month = randomUUID();
      const invitation = randomUUID();
      await q(
        "insert into app.hr_people (id, organization_id, display_name, start_date, invitation_id, invited_at, invite_expires_at, invite_issue) values ($1, $2, 'Person A5', '2027-02-01', $3, now(), now() + interval '7 days', null)",
        [person, ORG_A, invitation],
      );
      await q(PROFILE, [
        ORG_A,
        person,
        '{"legal_name":"Person A5","country":"ES"}',
        "confirmed",
        "manager",
        null,
        G,
        null,
      ]);
      await q(
        "insert into app.hr_imports (id, organization_id, created_by, source, file_sha256, mapping, resolutions, preview, preview_hash, counts) values ($1, $2, $3, 'attachment', $4, '{}', '{}', '{}', $5, '{}')",
        [imp, ORG_A, G, "c".repeat(64), "d".repeat(64)],
      );
      await q(TEMPLATE, [ORG_A, "Template T2", '{"monthly":null}', G]);
      await q(
        "insert into app.hr_agenda_runs (organization_id, kind, ref, period, person_id, effective_on) values ($1, 'raise_due', $2, '2026-12', $3, '2026-12-01')",
        [ORG_A, `raise_due:${person}:rule:2026-12-01`, person],
      );
      await q(
        "insert into app.hr_months (id, organization_id, period, status, confirmation_seq, confirmed_at, closed_at, imported_at, import_id) values ($1, $2, '2025-01', 'closed', 1, now(), now(), now(), $3)",
        [month, ORG_A, imp],
      );
      await q(
        "insert into app.hr_ledger (organization_id, month_id, period, person_id, kind, stage, amount_minor, currency, breakdown, source, confirmation_seq) values ($1, $2, '2025-01', $3, 'base', 'confirmed', 100000, 'USD', 'Imported: Salary', 'import', 1)",
        [ORG_A, month, person],
      );
      const person_ = await q(
        "select invitation_id = $2 as inv, invited_at is not null as invited, invite_issue from app.hr_people where id = $1",
        [person, invitation],
      );
      const profile = await q("select values, state, via from app.hr_person_profile where person_id = $1", [
        person,
      ]);
      const import_ = await q("select source, status from app.hr_imports where id = $1", [imp]);
      const template = await q("select name from app.hr_import_templates where name = 'Template T2'");
      const run = await q("select kind, period from app.hr_agenda_runs where person_id = $1", [person]);
      const month_ = await q(
        "select status, snapshot, imported_at is not null as imported, import_id = $2 as linked from app.hr_months where id = $1",
        [month, imp],
      );
      const line = await q("select source, breakdown from app.hr_ledger where month_id = $1", [month]);
      return {
        person: person_.rows,
        profile: profile.rows,
        import_: import_.rows,
        template: template.rows,
        run: run.rows,
        month: month_.rows,
        line: line.rows,
      };
    });
    expect(rows.person).toEqual([{ inv: true, invited: true, invite_issue: null }]);
    expect(rows.profile).toEqual([
      { values: { legal_name: "Person A5", country: "ES" }, state: "confirmed", via: "manager" },
    ]);
    expect(rows.import_).toEqual([{ source: "attachment", status: "parsed" }]);
    expect(rows.template).toEqual([{ name: "Template T2" }]);
    expect(rows.run).toEqual([{ kind: "raise_due", period: "2026-12" }]);
    expect(rows.month).toEqual([{ status: "closed", snapshot: null, imported: true, linked: true }]);
    expect(rows.line).toEqual([{ source: "import", breakdown: "Imported: Salary" }]);
  });

  it("tenant B reads none of A's new rows and cannot insert with A's organization id", async () => {
    for (const tbl of NEW_TABLES) {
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
    const inserts: Array<[string, unknown[]]> = [
      [PROFILE, [ORG_A, A_.pm, "{}", "confirmed", "manager", null, G, null]],
      [IMPORT, [ORG_A, G, "direct", "e".repeat(64), "parsed", null, null, null]],
      [TEMPLATE, [ORG_A, "Template X", "{}", G]],
      [RUN, [ORG_A, "chase", "chase:x", "2026-11"]],
    ];
    for (const lens of [false, true]) {
      for (const [stmt, params] of inserts) {
        await expect(
          asApp(ORG_B, lens ? G : null, (q) => q(stmt, params), { lens }),
          `${stmt} lens=${lens}`,
        ).rejects.toThrow(/row-level security|violates foreign key/);
      }
    }
  });

  it("the named checks refuse bad profile, import, template, agenda, settings, route, payout, month and person values", async () => {
    const profile = (values: string, state: string, via: string, confirms: string | null = null) => [
      ORG_A,
      A_.pm,
      values,
      state,
      via,
      confirms,
      M,
      null,
    ];
    await refused(PROFILE, profile("{}", "draft", "panel"), "hr_person_profile_state_ck");
    await refused(PROFILE, profile("{}", "confirmed", "email"), "hr_person_profile_via_ck");
    await refused(PROFILE, profile('["x"]', "confirmed", "panel"), "hr_person_profile_values_ck");
    await refused(
      PROFILE,
      profile(JSON.stringify({ address: "x".repeat(8200) }), "confirmed", "panel"),
      "hr_person_profile_values_ck",
    );
    // Only an agent's confirmation names a proposal (P_X's own proposal, so the guard lets it reach the check).
    await refused(
      PROFILE,
      [ORG_A, A_.px, "{}", "confirmed", "panel", A_.pxProposed, X, null],
      "hr_person_profile_confirms_ck",
    );
    await refused(
      PROFILE,
      [ORG_A, A_.px, "{}", "proposed", "agent", A_.pxProposed, X, null],
      "hr_person_profile_confirms_ck",
    );
    const imp = (status: string, sha: string, preview: string | null = null) => [
      ORG_A,
      G,
      "direct",
      sha,
      status,
      preview,
      null,
      null,
    ];
    await refused(IMPORT, imp("done", "f".repeat(64)), "hr_imports_status_ck");
    await refused(IMPORT, imp("parsed", "abc"), "hr_imports_file_sha256_ck");
    await refused(IMPORT, imp("parsed", "F".repeat(64)), "hr_imports_file_sha256_ck");
    await refused(
      IMPORT,
      imp("previewed", "f".repeat(64), JSON.stringify({ rows: "x".repeat(1024 * 1024) })),
      "hr_imports_preview_ck",
    );
    await refused(
      "insert into app.hr_imports (organization_id, source, file_sha256) values ($1, 'email', $2)",
      [ORG_A, "f".repeat(64)],
      "hr_imports_source_ck",
    );
    await refused(
      "insert into app.hr_imports (organization_id, source, file_sha256, preview_hash) values ($1, 'direct', $2, 'x')",
      [ORG_A, "f".repeat(64)],
      "hr_imports_preview_hash_ck",
    );
    // An applied import says when; a discarded one too.
    await refused(IMPORT, imp("applied", "f".repeat(64)), "hr_imports_applied_ck");
    await refused(IMPORT, imp("discarded", "f".repeat(64)), "hr_imports_discarded_ck");
    await refused(TEMPLATE, [ORG_A, "t".repeat(61), "{}", G], "hr_import_templates_name_ck");
    await refused(TEMPLATE, [ORG_A, "", "{}", G], "hr_import_templates_name_ck");
    await refused(TEMPLATE, [ORG_A, "Template T3", "[]", G], "hr_import_templates_mapping_ck");
    await refused(RUN, [ORG_A, "remind", "remind:x", "2026-11"], "hr_agenda_runs_kind_ck");
    await refused(RUN, [ORG_A, "chase", "", "2026-11"], "hr_agenda_runs_ref_ck");
    await refused(RUN, [ORG_A, "chase", "r".repeat(161), "2026-11"], "hr_agenda_runs_ref_ck");
    await refused(RUN, [ORG_A, "chase", "chase:y", "2026-13"], "hr_agenda_runs_period_ck");
    await refused(
      "update app.hr_settings set raise_lead_days = 28 where organization_id = $1",
      [ORG_A],
      "hr_settings_raise_lead_days_ck",
    );
    await refused(
      "update app.hr_settings set raise_lead_days = -1 where organization_id = $1",
      [ORG_A],
      "hr_settings_raise_lead_days_ck",
    );
    await refused(
      "update app.hr_settings set profile_fields = $2::jsonb where organization_id = $1",
      [ORG_A, '{"key":"phone"}'],
      "hr_settings_profile_fields_ck",
    );
    await refused(
      "update app.hr_settings set profile_fields = $2::jsonb where organization_id = $1",
      [ORG_A, JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ key: `f${i}` })))],
      "hr_settings_profile_fields_ck",
    );
    await refused(
      "update app.hr_settings set profile_fields = $2::jsonb where organization_id = $1",
      [ORG_A, '["phone"]'],
      "hr_settings_profile_fields_ck",
    );
    for (const day of [0, 32]) {
      await refused(
        "update app.hr_pay_routes set chase_day = $2 where id = $1",
        [A_.route, day],
        "hr_pay_routes_chase_day_ck",
      );
    }
    await refused(
      "update app.hr_payouts set receipt_status = 'ok', received_at = now() where id = $1",
      [A_.paid],
      "hr_payouts_receipt_status_ck",
    );
    await refused(
      "update app.hr_payouts set receipt_status = 'problem', received_note = $2 where id = $1",
      [A_.paid, "n".repeat(501)],
      "hr_payouts_received_note_ck",
    );
    // No receipt detail without an answer.
    await refused(
      "update app.hr_payouts set received_note = 'Arrived late' where id = $1",
      [A_.paid],
      "hr_payouts_receipt_ck",
    );
    await refused(
      "insert into app.hr_months (organization_id, period, status, imported_at) values ($1, '2025-02', 'draft', now())",
      [ORG_A],
      "hr_months_imported_ck",
    );
    await refused(
      "insert into app.hr_months (organization_id, period, status, imported_at, snapshot) values ($1, '2025-02', 'closed', now(), '{}')",
      [ORG_A],
      "hr_months_imported_ck",
    );
    await refused(
      "update app.hr_people set invite_issue = 'nope' where id = $1",
      [A_.pm],
      "hr_people_invite_issue_ck",
    );
  });

  it("one invitation per organization, one applied import per file, one template name, one agenda ref and one open receipt problem per payout", async () => {
    await duplicate(
      "insert into app.hr_people (organization_id, display_name, start_date, invitation_id) values ($1, 'Person A6', '2027-02-01', $2)",
      [ORG_A, A_.invitation],
      "hr_people_invitation_uq",
    );
    await duplicate(
      IMPORT,
      [ORG_A, G, "direct", SHA_A, "applied", null, new Date().toISOString(), null],
      "hr_imports_applied_uq",
    );
    await duplicate(TEMPLATE, [ORG_A, "Template T1", "{}", G], "hr_import_templates_name_uq");
    await duplicate(
      RUN,
      [ORG_A, "chase", `chase:2026-11:${A_.route}:${O}`, "2026-11"],
      "hr_agenda_runs_ref_uq",
    );
    await duplicate(
      "insert into app.hr_questions (organization_id, kind, target_user_id, text, ref) values ($1, 'receipt_problem', $2, 'Payment not received', $3)",
      [ORG_A, O, A_.paid],
      "hr_questions_receipt_problem_uq",
    );
    await asMigrator(async (q) => {
      // The same file parsed, previewed or discarded again is not blocked; another organization's applied file neither.
      for (const status of ["parsed", "previewed"]) {
        await q(IMPORT, [ORG_A, G, "direct", SHA_A, status, null, null, null]);
      }
      await q(IMPORT, [ORG_A, G, "direct", SHA_A, "discarded", null, null, new Date().toISOString()]);
      await q(IMPORT, [ORG_B, null, "direct", SHA_A, "applied", null, new Date().toISOString(), null]);
      // The same invitation id elsewhere, and people without one.
      await q(
        "insert into app.hr_people (organization_id, display_name, start_date, invitation_id) values ($1, 'Person B2', '2027-02-01', $2)",
        [ORG_B, A_.invitation],
      );
      await q(
        "insert into app.hr_people (organization_id, display_name, start_date) values ($1, 'Person A7', '2027-02-01'), ($1, 'Person A8', '2027-02-01')",
        [ORG_A],
      );
      // A closed receipt problem frees its payout for a new one.
      await q("update app.hr_questions set status = 'closed' where kind = 'receipt_problem' and ref = $1", [
        A_.paid,
      ]);
      await q(
        "insert into app.hr_questions (organization_id, kind, target_user_id, text, ref) values ($1, 'receipt_problem', $2, 'Payment not received', $3)",
        [ORG_A, O, A_.paid],
      );
    });
  });

  it("defaults: no profile fields, three raise lead days, no route chase day, no receipt; import lines and receipt problems fit", async () => {
    const r = await db.query(
      `select s.profile_fields, s.raise_lead_days, r.chase_day,
              p.receipt_status, p.received_at, p.received_note, p.receipt_attachment_id, p.receipt_request_id,
              pp.invitation_id, pp.invited_at, pp.invite_expires_at, pp.invite_issue,
              m.imported_at, m.import_id
         from app.hr_settings s, app.hr_pay_routes r, app.hr_payouts p, app.hr_people pp, app.hr_months m
        where s.organization_id = $1 and r.id = $2 and p.id = $3 and pp.id = $4 and m.id = $5`,
      [ORG_A, A_.route, A_.paid, A_.pm, A_.month],
    );
    expect(r.rows).toEqual([
      {
        profile_fields: [],
        raise_lead_days: 3,
        chase_day: null,
        receipt_status: null,
        received_at: null,
        received_note: null,
        receipt_attachment_id: null,
        receipt_request_id: null,
        invitation_id: null,
        invited_at: null,
        invite_expires_at: null,
        invite_issue: null,
        imported_at: null,
        import_id: null,
      },
    ]);
    const kinds = await db.query(
      "select kind, ref = $2 as ref from app.hr_questions where organization_id = $1 and kind = 'receipt_problem'",
      [ORG_A, A_.paid],
    );
    expect(kinds.rows).toEqual([{ kind: "receipt_problem", ref: true }]);
  });

  it("the migration gives organizations on preset A the seven preset A profile fields, and leaves the others alone", async () => {
    const drizzleDir = join(dirname(fileURLToPath(import.meta.url)), "../drizzle");
    const folder = readdirSync(drizzleDir).find((n) => n.endsWith("_hr_onboarding"));
    expect(folder, "the hr_onboarding migration").toBeDefined();
    const sqlText = readFileSync(join(drizzleDir, folder ?? "", "migration.sql"), "utf8");
    const statements = sqlText
      .split("--> statement-breakpoint")
      .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
      .filter((s) => /^UPDATE\s+"?app"?\."?hr_settings"?/i.test(s));
    expect(statements).toHaveLength(1);
    const custom = [{ key: "nickname", label: "Nickname", kind: "text", required: false }];
    const out = await asMigrator(async (q) => {
      const [preset, presetCustom, plain] = [randomUUID(), randomUUID(), randomUUID()];
      for (const org of [preset, presetCustom, plain]) {
        await q("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
      }
      await q(
        "insert into app.hr_settings (organization_id, preset, profile_fields) values ($1, 'A', '[]'), ($2, 'A', $4::jsonb), ($3, null, '[]')",
        [preset, presetCustom, plain, JSON.stringify(custom)],
      );
      await q(statements[0] ?? "");
      const read = async (org: string) =>
        (await q("select profile_fields from app.hr_settings where organization_id = $1", [org])).rows[0]
          .profile_fields;
      return { preset: await read(preset), presetCustom: await read(presetCustom), plain: await read(plain) };
    });
    expect(out.preset).toEqual([
      { key: "legal_name", label: "Full legal name", kind: "text", required: true },
      { key: "id_number", label: "ID document number", kind: "text", required: true },
      { key: "address", label: "Address", kind: "textarea", required: true },
      { key: "country", label: "Country", kind: "country", required: true },
      { key: "phone", label: "Phone", kind: "phone", required: true },
      { key: "birth_date", label: "Birth date", kind: "date", required: true },
      {
        key: "emergency_contact",
        label: "Emergency contact (name and phone)",
        kind: "textarea",
        required: false,
      },
    ]);
    expect(out.presetCustom).toEqual(custom);
    expect(out.plain).toEqual([]);
  });
});

/** Sorted ids a query returns. */
async function ids(q: Q, sqlText: string, values: unknown[] = []): Promise<string[]> {
  return (await q(sqlText, values)).rows.map((r) => r.id as string).sort();
}
async function count(q: Q, tbl: string): Promise<number> {
  return (await q(`select count(*)::int as n from app.${tbl}`)).rows[0].n as number;
}
/** Expects `stmt` (as `user`, optionally with the lens) to fail with `pattern`, in its own rolled-back transaction. */
async function refusedAs(
  user: string | null,
  stmt: string,
  params: unknown[],
  pattern: RegExp,
  opts: { lens?: boolean } = {},
): Promise<void> {
  await expect(
    asApp(ORG_A, user, (q) => q(stmt, params), opts),
    `${user ?? "user-less"}${opts.lens ? " (lens)" : ""}: ${stmt} ${JSON.stringify(params)}`,
  ).rejects.toThrow(pattern);
}

const PROFILE_APPROVAL =
  "insert into app.hr_person_profile (organization_id, person_id, values, state, via, created_by, approval_request_id) values ($1, $2, '{}', $3, $4, $5, $6)";
const RLS = /row-level security/;
const DENIED = /permission denied/;

describe("HR profile versions belong to their person and the managers (07.21 D-21, PD-07, PD-08)", () => {
  it("a member reads only their own person's versions and adds their own panel save, never one for someone else", async () => {
    await asApp(ORG_A, M, async (q) => {
      expect(await ids(q, "select id from app.hr_person_profile")).toEqual([A_.pmConfirmed]);
      const r = await q(PROFILE, [
        ORG_A,
        A_.pm,
        '{"phone":"+34 600 000 003"}',
        "confirmed",
        "panel",
        null,
        M,
        null,
      ]);
      expect(r.rowCount).toBe(1);
      expect(
        (await q("select count(*)::int as n from app.hr_person_profile where person_id = $1", [A_.px]))
          .rows[0].n,
      ).toBe(0);
    });
    await refusedAs(M, PROFILE, [ORG_A, A_.px, "{}", "confirmed", "panel", null, M, null], RLS);
    // Another member reads only their own; an operator (no person) and a manager without the lens read none.
    await asApp(ORG_A, X, async (q) => {
      expect(await ids(q, "select id from app.hr_person_profile")).toEqual(
        [A_.pxProposed, A_.pxConfirmed].sort(),
      );
    });
    for (const user of [O, G]) {
      await asApp(ORG_A, user, async (q) => expect(await count(q, "hr_person_profile"), user).toBe(0));
    }
  });

  it("a person's own insert never writes a field reserved for someone else (author, agent, approval, a manager's edit, an import)", async () => {
    const own = (state: string, via: string, createdBy: string | null, agent: string | null = null) => [
      ORG_A,
      A_.pm,
      "{}",
      state,
      via,
      null,
      createdBy,
      agent,
    ];
    // Someone else as the author, or no author.
    await refusedAs(M, PROFILE, own("confirmed", "panel", X), RLS);
    await refusedAs(M, PROFILE, own("confirmed", "panel", null), RLS);
    // A panel save is confirmed at once, by no agent, through no approval.
    await refusedAs(M, PROFILE, own("proposed", "panel", M), RLS);
    await refusedAs(M, PROFILE, own("confirmed", "panel", M, A_.agent), RLS);
    await refusedAs(M, PROFILE_APPROVAL, [ORG_A, A_.pm, "confirmed", "panel", M, randomUUID()], RLS);
    // An agent version is confirmed only by naming the proposal it confirms.
    await refusedAs(M, PROFILE, own("confirmed", "agent", M, A_.agent), RLS);
    // A manager's edit and an import are the lens's or a job's.
    await refusedAs(M, PROFILE, own("confirmed", "manager", M), /hr: a manager writes this profile version/);
    await refusedAs(M, PROFILE, own("confirmed", "import", M), /hr: a manager writes this profile version/);
    // Nobody else writes P_M's versions: another member, the operator, a manager without the lens.
    for (const user of [X, O, G]) {
      await refusedAs(user, PROFILE, [ORG_A, A_.pm, "{}", "confirmed", "panel", null, user, null], RLS);
      await refusedAs(user, PROFILE, [ORG_A, A_.pm, "{}", "proposed", "agent", null, user, A_.agent], RLS);
    }
  });

  it("an agent's proposal is confirmed by its person with a new version naming it, once; never another person's proposal or a confirmed version", async () => {
    await asApp(ORG_A, M, async (q) => {
      const proposed = await q(`${PROFILE} returning id`, [
        ORG_A,
        A_.pm,
        '{"phone":"+34 600 000 004"}',
        "proposed",
        "agent",
        null,
        M,
        A_.agent,
      ]);
      const proposal = proposed.rows[0].id as string;
      const confirmed = await q(PROFILE, [
        ORG_A,
        A_.pm,
        '{"phone":"+34 600 000 004"}',
        "confirmed",
        "agent",
        proposal,
        M,
        A_.agent,
      ]);
      expect(confirmed.rowCount).toBe(1);
      await expect(
        q(PROFILE, [ORG_A, A_.pm, "{}", "confirmed", "agent", proposal, M, A_.agent]),
      ).rejects.toThrow(/hr: this proposal is already confirmed/);
    });
    const naming = /hr: a confirmation names a proposed version of the same person/;
    // Another person's proposal (unseen under M's policies), on M's person or on theirs.
    await refusedAs(
      M,
      PROFILE,
      [ORG_A, A_.pm, "{}", "confirmed", "agent", A_.pxProposed, M, A_.agent],
      naming,
    );
    await refusedAs(
      M,
      PROFILE,
      [ORG_A, A_.px, "{}", "confirmed", "agent", A_.pxProposed, M, A_.agent],
      naming,
    );
    // A confirmed version is not a proposal.
    await refusedAs(
      M,
      PROFILE,
      [ORG_A, A_.pm, "{}", "confirmed", "agent", A_.pmConfirmed, M, A_.agent],
      naming,
    );
    // The lens too names only a proposal of the same person; a manager who asked about P_X confirms P_X's proposal.
    await refusedAs(
      G,
      PROFILE,
      [ORG_A, A_.pm, "{}", "confirmed", "agent", A_.pxProposed, G, A_.agent],
      naming,
      { lens: true },
    );
    const ok = await asApp(
      ORG_A,
      G,
      (q) => q(PROFILE, [ORG_A, A_.px, "{}", "confirmed", "agent", A_.pxProposed, G, A_.agent]),
      { lens: true },
    );
    expect(ok.rowCount).toBe(1);
  });

  it("with the lens a member reads every version of the tenant and adds a manager's edit for anyone; user-less reads and imports", async () => {
    await asApp(
      ORG_A,
      M,
      async (q) => {
        expect(await ids(q, "select id from app.hr_person_profile")).toEqual(
          [A_.pxProposed, A_.pxConfirmed, A_.pmConfirmed].sort(),
        );
        const r = await q(PROFILE, [ORG_A, A_.px, '{"country":"PT"}', "confirmed", "manager", null, M, null]);
        expect(r.rowCount).toBe(1);
      },
      { lens: true },
    );
    await asApp(ORG_A, null, async (q) => {
      expect(await count(q, "hr_person_profile")).toBe(3);
      const r = await q(PROFILE, [ORG_A, A_.pw, '{"country":"FR"}', "confirmed", "import", null, null, null]);
      expect(r.rowCount).toBe(1);
    });
  });

  it("profile versions are never updated, deleted or truncated by the app role, lens or not", async () => {
    for (const [user, lens] of [
      [M, false],
      [M, true],
      [null, false],
    ] as const) {
      await refusedAs(
        user,
        "update app.hr_person_profile set values = '{}' where id = $1",
        [A_.pmConfirmed],
        DENIED,
        { lens },
      );
      await refusedAs(user, "delete from app.hr_person_profile where id = $1", [A_.pmConfirmed], DENIED, {
        lens,
      });
      await refusedAs(user, "truncate app.hr_person_profile", [], DENIED, { lens });
    }
  });
});

describe("HR receipts are the recipient's alone (07.21 D-24, PD-10; 07.19 WR-08 extended)", () => {
  const RECEIVED = "update app.hr_payouts set receipt_status = 'received', received_at = now() where id = $1";

  it("the recipient answers the receipt of their paid payout; received is final, a problem may become received", async () => {
    await asApp(ORG_A, M, async (q) => {
      expect((await q(RECEIVED, [A_.paid])).rowCount).toBe(1);
      expect((await q("select receipt_status from app.hr_payouts where id = $1", [A_.paid])).rows).toEqual([
        { receipt_status: "received" },
      ]);
      await expect(
        q("update app.hr_payouts set receipt_status = 'problem' where id = $1", [A_.paid]),
      ).rejects.toThrow(/hr: a received payout is final/);
    });
    await asApp(ORG_A, M, async (q) => {
      const problem = await q(
        "update app.hr_payouts set receipt_status = 'problem', received_note = 'Not arrived yet', receipt_attachment_id = $2, receipt_request_id = $3 where id = $1",
        [A_.paid, randomUUID(), randomUUID()],
      );
      expect(problem.rowCount).toBe(1);
      expect((await q(RECEIVED, [A_.paid])).rowCount).toBe(1);
    });
    // A problem never goes back to no answer.
    await asApp(ORG_A, M, async (q) => {
      await q("update app.hr_payouts set receipt_status = 'problem' where id = $1", [A_.paid]);
      await expect(
        q("update app.hr_payouts set receipt_status = null where id = $1", [A_.paid]),
      ).rejects.toThrow(/hr: a receipt is received or a problem/);
    });
  });

  it("the recipient writes no money, routing or mark column, and nothing on a payout not yet paid", async () => {
    // Not paid yet: the row is not theirs to update at all.
    await asApp(ORG_A, M, async (q) => {
      expect((await q(RECEIVED, [A_.pending])).rowCount).toBe(0);
      expect(
        (await q("update app.hr_payouts set status = 'paid', paid_at = now() where id = $1", [A_.pending]))
          .rowCount,
      ).toBe(0);
      expect(
        (await q("select receipt_status, status from app.hr_payouts where id = $1", [A_.pending])).rows,
      ).toEqual([{ receipt_status: null, status: "pending" }]);
    });
    const money = /hr: operators only mark status/;
    const mark = /hr: only the operator marks a payout/;
    for (const [stmt, params, pattern] of [
      ["update app.hr_payouts set amount_minor = 1 where id = $1", [A_.paid], money],
      ["update app.hr_payouts set currency = 'EUR' where id = $1", [A_.paid], money],
      ["update app.hr_payouts set operator_user_id = $2 where id = $1", [A_.paid, M], money],
      ["update app.hr_payouts set payee_label = 'Someone' where id = $1", [A_.paid], money],
      // Review IN-03: the row's id is frozen too.
      ["update app.hr_payouts set id = $2 where id = $1", [A_.paid, randomUUID()], money],
      ["update app.hr_payouts set status = 'pending' where id = $1", [A_.paid], mark],
      ["update app.hr_payouts set status = 'problem', problem_note = 'x' where id = $1", [A_.paid], mark],
      ["update app.hr_payouts set paid_by = $2 where id = $1", [A_.paid, M], mark],
      ["update app.hr_payouts set paid_at = now() - interval '1 day' where id = $1", [A_.paid], mark],
      ["update app.hr_payouts set request_id = $2 where id = $1", [A_.paid, randomUUID()], mark],
      ["update app.hr_payouts set card_message_id = $2 where id = $1", [A_.paid, randomUUID()], mark],
      // A receipt together with a mark is still a mark.
      [
        "update app.hr_payouts set receipt_status = 'received', received_at = now(), status = 'void' where id = $1",
        [A_.paid],
        mark,
      ],
    ] as const) {
      await refusedAs(M, stmt, [...params], pattern);
    }
  });

  it("an operator never writes a receipt column, and still marks the payouts they operate", async () => {
    const recipientOnly = /hr: only the recipient answers a receipt/;
    for (const [stmt, params] of [
      [RECEIVED, [A_.paid]],
      ["update app.hr_payouts set receipt_status = 'problem', received_note = 'x' where id = $1", [A_.paid]],
      ["update app.hr_payouts set receipt_request_id = $2 where id = $1", [A_.paid, randomUUID()]],
      [
        "update app.hr_payouts set receipt_attachment_id = $2, receipt_status = 'problem' where id = $1",
        [A_.paid, randomUUID()],
      ],
      [RECEIVED, [A_.paidX]],
    ] as const) {
      await refusedAs(O, stmt, [...params], recipientOnly);
    }
    await asApp(ORG_A, O, async (q) => {
      const r = await q(
        "update app.hr_payouts set status = 'paid', paid_at = now(), paid_by = $1 where id = $2",
        [O, A_.pending],
      );
      expect(r.rowCount).toBe(1);
    });
  });

  it("another member, or a manager without the lens, updates no one else's payout", async () => {
    await asApp(ORG_A, X, async (q) => {
      expect((await q(RECEIVED, [A_.paid])).rowCount).toBe(0);
      expect((await q(RECEIVED, [A_.pending])).rowCount).toBe(0);
      expect((await q("update app.hr_payouts set amount_minor = 1 where id = $1", [A_.paid])).rowCount).toBe(
        0,
      );
      // Their own paid payout is theirs to answer.
      expect((await q(RECEIVED, [A_.paidX])).rowCount).toBe(1);
    });
    await asApp(ORG_A, G, async (q) => {
      expect(
        (await q("update app.hr_payouts set receipt_status = 'received', received_at = now()")).rowCount,
      ).toBe(0);
    });
  });

  it("the lens and a user-less transaction may correct anything, receipts included", async () => {
    for (const [user, opts] of [
      [G, { lens: true }],
      [null, {}],
    ] as const) {
      await asApp(
        ORG_A,
        user,
        async (q) => {
          expect((await q(RECEIVED, [A_.paid])).rowCount).toBe(1);
          expect(
            (
              await q(
                "update app.hr_payouts set receipt_status = 'problem', amount_minor = 1 where id = $1",
                [A_.paid],
              )
            ).rowCount,
          ).toBe(1);
          expect((await q(RECEIVED, [A_.pending])).rowCount).toBe(1);
        },
        opts,
      );
    }
  });

  it("a user who operates their own payout marks it and answers its receipt, and still changes no money", async () => {
    await refusedAs(W, RECEIVED, [A_.own], /hr: a receipt answers a paid payout/);
    await refusedAs(
      W,
      "update app.hr_payouts set status = 'paid', paid_at = now(), receipt_status = 'received', received_at = now() where id = $1",
      [A_.own],
      /hr: a receipt answers a paid payout/,
    );
    await asApp(ORG_A, W, async (q) => {
      expect(
        (
          await q("update app.hr_payouts set status = 'paid', paid_at = now(), paid_by = $1 where id = $2", [
            W,
            A_.own,
          ])
        ).rowCount,
      ).toBe(1);
      expect((await q(RECEIVED, [A_.own])).rowCount).toBe(1);
      await expect(q("update app.hr_payouts set amount_minor = 1 where id = $1", [A_.own])).rejects.toThrow(
        /hr: operators only mark status/,
      );
    });
  });
});

describe("HR imports, templates and agenda runs are the managers' (07.21 D-25, D-40, PD-11, PD-12)", () => {
  const MANAGED = ["hr_imports", "hr_import_templates", "hr_agenda_runs"] as const;
  const inserts: Array<[string, unknown[]]> = [
    [IMPORT, [ORG_A, G, "direct", "9".repeat(64), "parsed", null, null, null]],
    [TEMPLATE, [ORG_A, "Template T9", "{}", G]],
    [RUN, [ORG_A, "no_agent", "no_agent:2026-12", "2026-12"]],
  ];

  it("a member (the person, another member, an operator) reads and writes none of them", async () => {
    for (const user of [M, X, O, W]) {
      await asApp(ORG_A, user, async (q) => {
        for (const tbl of MANAGED) expect(await count(q, tbl), `${user} ${tbl}`).toBe(0);
        expect((await q("update app.hr_imports set status = 'previewed'")).rowCount).toBe(0);
        expect((await q("update app.hr_import_templates set name = 'Template X'")).rowCount).toBe(0);
        expect((await q("delete from app.hr_import_templates")).rowCount).toBe(0);
      });
      for (const [stmt, params] of inserts) await refusedAs(user, stmt, params, RLS);
    }
  });

  it("the lens and user-less transactions read and write them", async () => {
    for (const [user, opts] of [
      [M, { lens: true }],
      [null, {}],
    ] as const) {
      await asApp(
        ORG_A,
        user,
        async (q) => {
          for (const tbl of MANAGED) expect(await count(q, tbl), tbl).toBe(1);
          for (const [stmt, params] of inserts) expect((await q(stmt, params)).rowCount, stmt).toBe(1);
          expect(
            (await q("update app.hr_imports set updated_at = now() where id = $1", [A_.import])).rowCount,
          ).toBe(1);
          expect((await q("delete from app.hr_import_templates where id = $1", [A_.template])).rowCount).toBe(
            1,
          );
        },
        opts,
      );
    }
  });

  it("agenda runs are append-only, imports are never deleted, and none of the four is truncated", async () => {
    for (const [user, lens] of [
      [M, true],
      [null, false],
    ] as const) {
      await refusedAs(user, "update app.hr_agenda_runs set ref = 'x' where id = $1", [A_.run], DENIED, {
        lens,
      });
      await refusedAs(user, "delete from app.hr_agenda_runs where id = $1", [A_.run], DENIED, { lens });
      await refusedAs(user, "delete from app.hr_imports where id = $1", [A_.import], DENIED, { lens });
      for (const tbl of NEW_TABLES) await refusedAs(user, `truncate app.${tbl}`, [], DENIED, { lens });
    }
  });
});
