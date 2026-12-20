import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { delgDatabase } from "./delg-fixture";
import { runMigrations } from "./migrate";

const setup = delgDatabase();
it("reapplies the private policies without changing incidents, retired attempts or reviewed folder identities", async () => {
  const { m, db, a, b } = setup();
  const load = async () => ({
    policies: (
      await m.query(
        "select tablename,policyname,permissive,roles,cmd,qual,with_check from pg_policies where schemaname='app' order by tablename,policyname",
      )
    ).rows,
    grants: (
      await m.query(
        "select table_name,privilege_type from information_schema.role_table_grants where table_schema='app' and grantee='ocw_app' order by table_name,privilege_type",
      )
    ).rows,
    history: (
      await m.query(
        "select h.id,h.organization_id,h.prediction_id,h.reason,h.epoch,c.id as claim,c.result from app.adaptive_holds h join app.adaptive_claims c on c.organization_id=h.organization_id and c.prediction_id=h.prediction_id order by h.organization_id,h.epoch,h.id",
      )
    ).rows,
    folders: (await m.query("select id,path,generation from app.saved_folders order by id")).rows,
    roles: (
      await m.query(
        "select rolname,rolsuper,rolbypassrls from pg_roles where rolname in ('ocw_app','ocw_auth') order by rolname",
      )
    ).rows,
  });
  const before = await load();
  // Reporting the original manual denial raises a second hold, even after the
  // first one was acknowledged. Neither incident may disappear on reapplication.
  expect(before.history).toHaveLength(4);
  for (const { org, prediction } of [a, b]) {
    const holds = before.history.filter((row) => row.organization_id === org);
    expect(holds).toMatchObject([
      { prediction_id: prediction, epoch: 1, reason: "denied", result: "timeout" },
      { prediction_id: prediction, epoch: 2, reason: "feedback", result: "timeout" },
    ]);
    expect(holds[0].id).not.toEqual(holds[1].id);
    expect(holds[0].claim).toEqual(holds[1].claim);
  }
  expect(before.folders).toHaveLength(2);
  expect(before.roles).toHaveLength(2);
  expect(before.roles.every((x) => !x.rolsuper && !x.rolbypassrls)).toBe(true);
  await runMigrations({ migratorUrl: db.migratorUrl, log: () => {} });
  expect(await load()).toEqual(before);
}, 120_000);
it("keeps the cleanup reader available when new producer claims are deliberately disabled", async () => {
  const { m, as, a } = setup();
  await m.query("revoke execute on function app.delg_claim_export(uuid,uuid) from ocw_app");
  await expect(
    as(null, (tx) => tx.execute(sql`select * from app.delg_claim_export(${a.job},${a.generation})`)),
  ).rejects.toThrow();
  expect(
    (await as(null, (tx) => tx.execute(sql`select * from app.delg_export_cleanup(${a.job})`))).rows,
  ).toMatchObject([{ part_id: a.part }]);
  expect(
    (
      await as(a.owner, (tx) =>
        tx.execute(sql`select result from app.delegated_actions where approval_id=${a.approval}`),
      )
    ).rows,
  ).toEqual([{ result: "declined" }]);
  expect(
    (await as(a.owner, (tx) => tx.execute(sql`select status from app.personal_exports where id=${a.job}`)))
      .rows,
  ).toEqual([{ status: "cancelled" }]);
  expect((await as(a.admin, (tx) => tx.execute(sql`select id from app.adaptive_predictions`))).rows).toEqual(
    [],
  );
});
