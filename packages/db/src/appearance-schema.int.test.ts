import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDatabase, type TestDatabase } from "./testing";

/**
 * ADR-0163: how the app looks. A person's values live in their `person_preferences` row (owner backstop), a company's in
 * `organization_appearance` (tenant isolation). Both refuse anything that is not one of the values the app paints.
 */

let tdb: TestDatabase;
let db: pg.Client;
let app: pg.Client;

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ANA = randomUUID();
const BEN = randomUUID();

type Q = pg.Client["query"];

beforeAll(async () => {
  tdb = await startTestDatabase();
  db = new pg.Client({ connectionString: tdb.migratorUrl });
  app = new pg.Client({ connectionString: tdb.appUrl });
  await db.connect();
  await app.connect();
  for (const org of [ORG_A, ORG_B]) {
    await db.query("insert into auth.organization (id, name, slug) values ($1, 'O', $2)", [org, `o-${org}`]);
  }
  for (const user of [ANA, BEN]) {
    await db.query("insert into auth.user (id, name, email) values ($1, 'U', $2)", [user, `${user}@a.test`]);
  }
});

afterAll(async () => {
  await app?.end();
  await db?.end();
  await tdb?.stop();
});

/** As ocw_app in the tenant transaction withTenant() opens; rolled back unless `keep`. */
async function asApp<T>(org: string, user: string, fn: (q: Q) => Promise<T>, keep = false): Promise<T> {
  await app.query("begin");
  let done = false;
  try {
    await app.query(
      "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
      [org, user],
    );
    const result = await fn(app.query.bind(app) as Q);
    done = keep;
    return result;
  } finally {
    await app.query(done ? "commit" : "rollback");
  }
}

const COMPANY = "insert into app.organization_appearance (organization_id, accent) values ($1, $2)";

describe("appearance (ADR-0163)", () => {
  it("nothing is chosen until someone chooses it", async () => {
    const row = await asApp(ORG_A, ANA, async (q) => {
      await q("insert into app.person_preferences (organization_id, user_id) values ($1, $2)", [ORG_A, ANA]);
      return q("select theme, accent, font, text_size, chat_style, clock from app.person_preferences");
    });
    expect(row.rows).toEqual([
      { theme: null, accent: null, font: null, text_size: null, chat_style: null, clock: null },
    ]);
  });

  it("a company's look is invisible and unwritable from another organization", async () => {
    await asApp(ORG_A, ANA, (q) => q(COMPANY, [ORG_A, "#0f766e"]), true);
    const own = await asApp(ORG_A, BEN, (q) => q("select accent from app.organization_appearance"));
    expect(own.rows).toEqual([{ accent: "#0f766e" }]);
    const other = await asApp(ORG_B, BEN, async (q) => ({
      read: (await q("select 1 from app.organization_appearance")).rowCount,
      updated: (await q("update app.organization_appearance set accent = null")).rowCount,
      deleted: (await q("delete from app.organization_appearance")).rowCount,
    }));
    expect(other).toEqual({ read: 0, updated: 0, deleted: 0 });
    await expect(asApp(ORG_B, BEN, (q) => q(COMPANY, [ORG_A, "#0f766e"]))).rejects.toMatchObject({
      code: "42501",
    });
    await expect(asApp(ORG_A, ANA, (q) => q("truncate app.organization_appearance"))).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("a person's look is theirs alone, also inside their company", async () => {
    const SET =
      "insert into app.person_preferences (organization_id, user_id, theme) values ($1, $2, 'dark')";
    await asApp(ORG_A, ANA, (q) => q(SET, [ORG_A, ANA]), true);
    const seen = await asApp(ORG_A, BEN, (q) => q("select theme from app.person_preferences"));
    expect(seen.rows).toEqual([]);
    await expect(asApp(ORG_A, BEN, (q) => q(SET, [ORG_A, ANA]))).rejects.toMatchObject({ code: "42501" });
  });

  it("only the values the app paints are stored; an accent is one #rrggbb and never other CSS", async () => {
    const refused: [string, string][] = [
      ["theme", "sepia"],
      ["accent", "red"],
      ["accent", "#0F766E"],
      ["accent", "#fff"],
      ["accent", "#0f766e;}body{display:none"],
      ["accent", "var(--primary)"],
      ["accent", "#0f766e\n"],
      ["font", "Comic Sans"],
      ["text_size", "huge"],
      ["chat_style", "zigzag"],
      ["clock", "24"],
    ];
    for (const [column, value] of refused) {
      for (const [table, keys, ids] of [
        ["organization_appearance", "organization_id", [ORG_B]],
        ["person_preferences", "organization_id, user_id", [ORG_B, BEN]],
      ] as const) {
        const marks = ids.map((_, i) => `$${i + 1}`).join(", ");
        await expect(
          asApp(ORG_B, BEN, (q) =>
            q(`insert into app.${table} (${keys}, ${column}) values (${marks}, $${ids.length + 1})`, [
              ...ids,
              value,
            ]),
          ),
          `${table}.${column} = ${value}`,
        ).rejects.toMatchObject({ code: "23514", constraint: `${table}_${column}_ck` });
      }
    }
  });
});
