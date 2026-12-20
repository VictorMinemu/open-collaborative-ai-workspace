import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { DELG_TABLES, type DelgTable, delgDatabase, PRIVATE_WRITES } from "./delg-fixture";
import type { Tx } from "./tenant";

const setup = delgDatabase();
async function visible(tx: Tx, table: DelgTable, org: string) {
  const rows = await tx.execute(
    sql`select count(*)::int n from app.${sql.identifier(table)} where organization_id=${org}`,
  );
  return Number(rows.rows[0]?.n);
}

it("has populated controls in two organizations and a restrictive policy on every relation", async () => {
  const { m, a, b, as, app } = setup();
  const { rows } = await app.pool.query(
    "select rolsuper,rolbypassrls from pg_roles where rolname=current_user",
  );
  expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  for (const table of DELG_TABLES) {
    const policies = await m.query(
      "select policyname from pg_policies where schemaname='app' and tablename=$1 and permissive='RESTRICTIVE'",
      [table],
    );
    expect(policies.rowCount, table).toBeGreaterThan(0);
    const seeded = await m.query(`select distinct organization_id from app.${table}`);
    expect(new Set(seeded.rows.map((r) => r.organization_id))).toEqual(new Set([a.org, b.org]));
    expect((await app.pool.query(`select * from app.${table}`)).rowCount, table).toBe(0);
    for (const id of [null, b.owner, b.admin, a.owner])
      expect(await as(id, (tx) => visible(tx, table, a.org), b), table).toBe(0);
    expect(await as(null, (tx) => visible(tx, table, a.org)), table).toBe(0);
    expect(await as(a.peer, (tx) => visible(tx, table, a.org)), table).toBe(0);
    expect(await as(randomUUID(), (tx) => visible(tx, table, a.org)), table).toBe(0);
    if (PRIVATE_WRITES.includes(table))
      expect(
        (
          await app.pool.query("select has_table_privilege(current_user,$1,'INSERT') as allowed", [
            `app.${table}`,
          ])
        ).rows[0].allowed,
        table,
      ).toBe(false);
  }
}, 90_000);

it("keeps raw history, owner sources and archives out of the administrator and recipient lenses", async () => {
  const { a, b, as } = setup();
  for (const f of [a, b]) {
    for (const name of [
      "personal_exports",
      "personal_export_items",
      "saved_file_provenance",
      "saved_folders",
      "adaptive_predictions",
      "adaptive_decisions",
      "adaptive_feedback",
      "file_share_grants",
      "file_share_items",
      "transfer_receipts",
    ] as const) {
      expect(await as(f.owner, (tx) => visible(tx, name, f.org), f, f.session), name).toBeGreaterThan(0);
      for (const id of [f.admin, f.reader, f.peer, null])
        expect(await as(id, (tx) => visible(tx, name, f.org), f, f.session), name).toBe(0);
    }
    for (const id of [f.owner, f.admin, f.reader, null])
      for (const table of [
        "personal_export_parts",
        "personal_export_tombstones",
        "public_file_links",
        "public_file_items",
        "public_file_streams",
      ] as const)
        expect(await as(id, (tx) => visible(tx, table, f.org), f, f.session), table).toBe(0);
    expect(await as(f.owner, (tx) => visible(tx, "transfer_receipts", f.org), f, randomUUID())).toBe(0);
  }
}, 90_000);
it("rejects mismatched composite identities and private projection publication", async () => {
  const { a, b, as, m } = setup();
  await expect(
    m.query("insert into app.adaptive_families(organization_id,requester_id,agent_id) values($1,$2,$3)", [
      a.org,
      a.owner,
      b.actor,
    ]),
  ).rejects.toMatchObject({ code: "23503" });
  await expect(
    as(a.owner, (tx) =>
      tx.execute(
        sql`insert into app.file_share_edges(organization_id,grant_id,reader_id,item_id) values (${a.org},${a.grant},${a.peer},${a.item})`,
      ),
    ),
  ).rejects.toThrow(/denied|row.level|Failed query/i);
  const result = await as(a.reader, (tx) =>
    tx.execute(sql`update app.personal_exports set status='queued' where id=${a.job} returning id`),
  );
  expect(result.rowCount).toBe(0);
});
