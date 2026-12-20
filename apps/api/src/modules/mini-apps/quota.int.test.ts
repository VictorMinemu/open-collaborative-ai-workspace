import { randomUUID } from "node:crypto";
import { miniAppLimits as limits, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SkillsStack } from "../../testing-skills";
import { fixtureContext, grantedRelease, miniAppStack } from "./fixtures";
import { mutateMiniApp } from "./write";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("measures multibyte rows in PostgreSQL and only admits one final writer with an atomic receipt", async () => {
  const ctx = fixtureContext(s);
  const { scope, manifest } = await grantedRelease(s);
  const values = { ...sampleVisit, site: "Inspection 🏢" };
  const bytes = Buffer.byteLength(JSON.stringify(values));
  const user = { organizationId: s.orgA, userId: s.anaId };
  const save = (rollback = false) =>
    ctx.core.db.withTenant(user, async (tx) => {
      const receipt = await mutateMiniApp(
        tx,
        ctx,
        user,
        scope,
        { op: "ocw.db.create", alias: "visits", values },
        { id: randomUUID(), issuedAt: new Date().toISOString() },
      );
      if (rollback) throw new Error("rollback");
      return receipt;
    });
  const usage = async () =>
    (await s.su.query("select live_rows,live_bytes from app.mini_app_usage where app_id=$1", [scope.appId]))
      .rows[0];
  await expect(save(true)).rejects.toThrow("rollback");
  expect(await usage()).toEqual({ live_rows: 0, live_bytes: 0 });
  await s.su.query(
    "insert into app.mini_app_documents(organization_id,app_id,collection_id,author_id,body,bytes) select $1,$2,$3,$4,$5::jsonb,$6 from generate_series(1,$7::int)",
    [
      s.orgA,
      scope.appId,
      manifest.collections[0]!.id,
      s.anaId,
      JSON.stringify(values),
      bytes,
      limits.rows - 1,
    ],
  );
  const race = await Promise.allSettled([save(), save()]);
  expect(race.map((v) => v.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await usage()).toEqual({ live_rows: limits.rows, live_bytes: bytes * limits.rows });
  expect(
    (await s.su.query("select request_id from app.mini_app_receipts where app_id=$1", [scope.appId])).rows,
  ).toHaveLength(1);
});
