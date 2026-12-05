import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * Phase 07.13.1.1.5 (D-02, D-03, D-05; ADR-0052): dictation storage. A fresh database with every migration and
 * post-migrate applied: the three tables' shapes and checks as the migrator, then as `ocw_app` the tenant policy on all
 * three, the RESTRICTIVE `personal_owner_only` on the member's language, the append-only usage records and the TRUNCATE
 * revokes.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

type Q = pg.Client["query"];

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const X = randomUUID();
const Y = randomUUID();
const Z = randomUUID();

const TABLES = ["dictation_settings", "dictation_user_preferences", "dictation_usage_records"] as const;

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  for (const org of [ORG_A, ORG_B]) {
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const user of [X, Y, Z]) {
    await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [
      user,
      `${user}@dict.test`,
    ]);
  }
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

async function errorCode(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? "unknown";
  }
}

/** Runs `fn` as ocw_app in the tenant transaction withTenant() would open; always rolled back. */
async function asApp<T>(org: string, user: string | null, fn: (q: Q) => Promise<T>): Promise<T> {
  await app.query("begin");
  try {
    await app.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [org, user ?? ""],
    );
    return await fn(app.query.bind(app) as Q);
  } finally {
    await app.query("rollback");
  }
}

const columnsOf = async (table: string) =>
  (
    await db.query(
      `select column_name, data_type, is_nullable, column_default from information_schema.columns
        where table_schema = 'app' and table_name = $1 order by ordinal_position`,
      [table],
    )
  ).rows;

/** Inserts one row as the migrator inside a savepoint and expects the named check to refuse it. */
async function refused(sqlText: string, params: unknown[], constraint: string): Promise<void> {
  await db.query("savepoint s");
  try {
    await expect(db.query(sqlText, params), constraint).rejects.toMatchObject({ code: "23514", constraint });
  } finally {
    await db.query("rollback to savepoint s");
  }
}

describe("dictation_settings: shape (07.13.1.1.5 D-02)", () => {
  it("has the columns, types, nullability and defaults of D-02; never a plaintext key column", async () => {
    const text = (name: string, def: string | null = null, nullable = "YES") => ({
      column_name: name,
      data_type: "text",
      is_nullable: nullable,
      column_default: def,
    });
    expect(await columnsOf("dictation_settings")).toEqual([
      { column_name: "organization_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      text("engine"),
      text("model"),
      text("default_language", "'es'::text", "NO"),
      { column_name: "daily_minutes_cap", data_type: "integer", is_nullable: "NO", column_default: "60" },
      text("groq_key_source", "'own'::text", "NO"),
      text("openai_key_source", "'own'::text", "NO"),
      { column_name: "groq_secret_ref", data_type: "jsonb", is_nullable: "YES", column_default: null },
      { column_name: "openai_secret_ref", data_type: "jsonb", is_nullable: "YES", column_default: null },
      text("groq_key_hint"),
      text("openai_key_hint"),
      { column_name: "updated_by", data_type: "uuid", is_nullable: "YES", column_default: null },
      {
        column_name: "updated_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: "now()",
      },
    ]);
  });

  it("a row naming only the organization reads back the defaults; the checks refuse bad values", async () => {
    await db.query("begin");
    try {
      await db.query("insert into app.dictation_settings (organization_id) values ($1)", [ORG_A]);
      const row = await db.query(
        `select engine, model, default_language, daily_minutes_cap, groq_key_source, openai_key_source,
                groq_secret_ref, openai_secret_ref, groq_key_hint, openai_key_hint, updated_by
           from app.dictation_settings where organization_id = $1`,
        [ORG_A],
      );
      expect(row.rows).toEqual([
        {
          engine: null,
          model: null,
          default_language: "es",
          daily_minutes_cap: 60,
          groq_key_source: "own",
          openai_key_source: "own",
          groq_secret_ref: null,
          openai_secret_ref: null,
          groq_key_hint: null,
          openai_key_hint: null,
          updated_by: null,
        },
      ]);
      const insert = (column: string) =>
        `insert into app.dictation_settings (organization_id, ${column}) values ($1, $2)`;
      await refused(insert("engine"), [ORG_B, "whisper"], "dictation_settings_engine_ck");
      await refused(insert("default_language"), [ORG_B, "ES"], "dictation_settings_language_ck");
      await refused(insert("default_language"), [ORG_B, "auto"], "dictation_settings_language_ck");
      await refused(insert("daily_minutes_cap"), [ORG_B, 0], "dictation_settings_cap_ck");
      await refused(insert("daily_minutes_cap"), [ORG_B, 1441], "dictation_settings_cap_ck");
      await refused(insert("groq_key_source"), [ORG_B, "env"], "dictation_settings_groq_source_ck");
      await refused(insert("openai_key_source"), [ORG_B, "env"], "dictation_settings_openai_source_ck");
      // Every engine of the contract is accepted, and the cap's bounds are inclusive.
      for (const engine of ["groq", "openai", "self_hosted"]) {
        await db.query("savepoint ok");
        await db.query(insert("engine"), [ORG_B, engine]);
        await db.query("rollback to savepoint ok");
      }
      for (const cap of [1, 1440]) {
        await db.query("savepoint ok");
        await db.query(insert("daily_minutes_cap"), [ORG_B, cap]);
        await db.query("rollback to savepoint ok");
      }
    } finally {
      await db.query("rollback");
    }
  });
});

describe("dictation_user_preferences and dictation_usage_records: shape (D-03, D-05)", () => {
  it("preferences: (organization, member) key and a nullable language", async () => {
    expect(await columnsOf("dictation_user_preferences")).toEqual([
      { column_name: "organization_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "user_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "language", data_type: "text", is_nullable: "YES", column_default: null },
      {
        column_name: "updated_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: "now()",
      },
    ]);
    await db.query("begin");
    try {
      const insert =
        "insert into app.dictation_user_preferences (organization_id, user_id, language) values ($1, $2, $3)";
      await db.query(insert, [ORG_A, X, null]);
      await db.query(insert, [ORG_A, Y, "auto"]);
      await db.query(insert, [ORG_A, Z, "es"]);
      await db.query("savepoint s");
      await expect(db.query(insert, [ORG_A, X, "en"])).rejects.toMatchObject({
        code: "23505",
        constraint: "dictation_user_preferences_pkey",
      });
      await db.query("rollback to savepoint s");
      await refused(insert, [ORG_B, X, "ES"], "dictation_user_preferences_language_ck");
      await refused(insert, [ORG_B, X, "spa"], "dictation_user_preferences_language_ck");
    } finally {
      await db.query("rollback");
    }
  });

  it("usage: seconds of audio per transcription, never text; engine and positive duration checked; indexed per member", async () => {
    expect(await columnsOf("dictation_usage_records")).toEqual([
      { column_name: "id", data_type: "uuid", is_nullable: "NO", column_default: "uuidv7()" },
      { column_name: "organization_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "user_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "engine", data_type: "text", is_nullable: "NO", column_default: null },
      { column_name: "model", data_type: "text", is_nullable: "NO", column_default: null },
      { column_name: "audio_ms", data_type: "integer", is_nullable: "NO", column_default: null },
      { column_name: "metered", data_type: "boolean", is_nullable: "NO", column_default: null },
      {
        column_name: "created_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: "now()",
      },
    ]);
    const idx = await db.query(
      "select indexdef from pg_indexes where schemaname = 'app' and indexname = 'dictation_usage_records_user_time_idx'",
    );
    expect(idx.rows[0]?.indexdef).toMatch(/\(organization_id, user_id, created_at\)/);
    await db.query("begin");
    try {
      const insert =
        "insert into app.dictation_usage_records (organization_id, user_id, engine, model, audio_ms, metered) values ($1, $2, $3, 'm', $4, false)";
      await db.query(insert, [ORG_A, X, "self_hosted", 1]);
      await refused(insert, [ORG_A, X, "whisper", 1000], "dictation_usage_records_engine_ck");
      await refused(insert, [ORG_A, X, "groq", 0], "dictation_usage_records_audio_ms_ck");
      await refused(insert, [ORG_A, X, "groq", -5], "dictation_usage_records_audio_ms_ck");
    } finally {
      await db.query("rollback");
    }
  });
});

describe("dictation tables: isolation as ocw_app (D-02, D-03, D-05)", () => {
  beforeAll(async () => {
    await db.query(
      `insert into app.dictation_settings (organization_id, engine, model) values
         ($1, 'groq', 'whisper-large-v3-turbo'), ($2, 'self_hosted', null)`,
      [ORG_A, ORG_B],
    );
    await db.query(
      `insert into app.dictation_user_preferences (organization_id, user_id, language)
       values ($1, $2, 'es'), ($1, $3, 'en'), ($4, $5, 'auto')`,
      [ORG_A, X, Y, ORG_B, Z],
    );
    await db.query(
      `insert into app.dictation_usage_records (organization_id, user_id, engine, model, audio_ms, metered)
       values ($1, $2, 'groq', 'whisper-large-v3-turbo', 4200, true)`,
      [ORG_A, X],
    );
  });

  it("a member reads exactly their own language row", async () => {
    const rows = await asApp(
      ORG_A,
      X,
      async (q) => (await q("select user_id, language from app.dictation_user_preferences")).rows,
    );
    expect(rows).toEqual([{ user_id: X, language: "es" }]);
  });

  it("a member cannot update, delete or insert another member's language", async () => {
    expect(
      await asApp(
        ORG_A,
        X,
        async (q) =>
          (await q("update app.dictation_user_preferences set language = 'fr' where user_id = $1", [Y]))
            .rowCount,
      ),
    ).toBe(0);
    expect(
      await asApp(
        ORG_A,
        X,
        async (q) => (await q("delete from app.dictation_user_preferences where user_id = $1", [Y])).rowCount,
      ),
    ).toBe(0);
    await expect(
      asApp(ORG_A, X, (q) =>
        q(
          "insert into app.dictation_user_preferences (organization_id, user_id, language) values ($1, $2, 'es')",
          [ORG_A, Y],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    // Their own row is theirs to change.
    expect(
      await asApp(
        ORG_A,
        X,
        async (q) =>
          (await q("update app.dictation_user_preferences set language = 'ca' where user_id = $1", [X]))
            .rowCount,
      ),
    ).toBe(1);
  });

  it("a session without a user reads no language row; another organization reads none of this one's rows", async () => {
    expect(
      await asApp(
        ORG_A,
        null,
        async (q) => (await q("select count(*)::int as n from app.dictation_user_preferences")).rows[0].n,
      ),
    ).toBe(0);
    // The organization's settings and usage are tenant data, readable without a user (the API decides who sees them).
    expect(
      await asApp(ORG_A, null, async (q) => (await q("select engine from app.dictation_settings")).rows),
    ).toEqual([{ engine: "groq" }]);
    for (const table of TABLES) {
      const n = await asApp(
        ORG_B,
        X,
        async (q) =>
          (await q(`select count(*)::int as n from app.${table} where organization_id = $1`, [ORG_A])).rows[0]
            .n,
      );
      expect(n, table).toBe(0);
    }
    expect(
      await asApp(
        ORG_B,
        Z,
        async (q) => (await q("select organization_id, engine from app.dictation_settings")).rows,
      ),
    ).toEqual([{ organization_id: ORG_B, engine: "self_hosted" }]);
    // Organization B cannot write into organization A either.
    await expect(
      asApp(ORG_B, Z, (q) =>
        q(
          "insert into app.dictation_usage_records (organization_id, user_id, engine, model, audio_ms, metered) values ($1, $2, 'groq', 'm', 1000, true)",
          [ORG_A, Z],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("usage records are append-only for the app role; TRUNCATE is refused on all three", async () => {
    expect(
      await asApp(
        ORG_A,
        X,
        async (q) =>
          (
            await q(
              "insert into app.dictation_usage_records (organization_id, user_id, engine, model, audio_ms, metered) values ($1, $2, 'openai', 'gpt-4o-mini-transcribe', 1500, true)",
              [ORG_A, X],
            )
          ).rowCount,
      ),
    ).toBe(1);
    await expect(
      asApp(ORG_A, X, (q) => q("update app.dictation_usage_records set audio_ms = 1")),
    ).rejects.toThrow(/permission denied/);
    await expect(asApp(ORG_A, X, (q) => q("delete from app.dictation_usage_records"))).rejects.toThrow(
      /permission denied/,
    );
    for (const table of TABLES) {
      expect(await errorCode(() => asApp(ORG_A, X, (q) => q(`truncate app.${table}`))), table).toBe("42501");
      const priv = await db.query("select has_table_privilege('ocw_app', $1, 'TRUNCATE') as t", [
        `app.${table}`,
      ]);
      expect(priv.rows[0].t, table).toBe(false);
    }
  });

  it("carries tenant_isolation on all three, forced, and personal_owner_only only on the language", async () => {
    const policies = await db.query(
      `select tablename, policyname, permissive, cmd from pg_policies
        where schemaname = 'app' and tablename = any($1) order by tablename, policyname`,
      [[...TABLES]],
    );
    expect(policies.rows).toEqual([
      {
        tablename: "dictation_settings",
        policyname: "tenant_isolation",
        permissive: "PERMISSIVE",
        cmd: "ALL",
      },
      {
        tablename: "dictation_usage_records",
        policyname: "tenant_isolation",
        permissive: "PERMISSIVE",
        cmd: "ALL",
      },
      {
        tablename: "dictation_user_preferences",
        policyname: "personal_owner_only",
        permissive: "RESTRICTIVE",
        cmd: "ALL",
      },
      {
        tablename: "dictation_user_preferences",
        policyname: "tenant_isolation",
        permissive: "PERMISSIVE",
        cmd: "ALL",
      },
    ]);
    const rls = await db.query(
      `select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as force from pg_class c
         join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'app' and c.relname = any($1) order by c.relname`,
      [[...TABLES]],
    );
    expect(rls.rows).toEqual(
      TABLES.map((relname) => ({ relname, rls: true, force: true })).sort((a, b) =>
        a.relname.localeCompare(b.relname),
      ),
    );
  });
});
