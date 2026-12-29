import pg from "pg";
import { expect, it } from "vitest";
import { installJobSchema, JOB_QUEUE_NAMES } from "./jobs-schema";
import { startTestDatabase } from "./testing";

it("adds four standard queues only once under the migrator and keeps the application role without CREATE", async () => {
  const db = await startTestDatabase(),
    c = new pg.Client(db.appUrl);
  try {
    await c.connect();
    const names = async () =>
      (
        await c.query(
          `select name from pgboss.queue where name not like '\\_\\_pgboss%' order by name collate "C"`,
        )
      ).rows.map((row) => row.name);
    const initial = await names();
    expect(initial).toEqual([...JOB_QUEUE_NAMES].sort());
    expect(initial.filter((name) => /^(personal_export|file_share|adaptive_review)\./.test(name))).toEqual([
      "adaptive_review.sweep",
      "file_share.index",
      "personal_export.build",
      "personal_export.sweep",
    ]);
    await installJobSchema(db.migratorUrl, () => {});
    expect(await names()).toEqual(initial);
    const permissions = await c.query(
      "select has_schema_privilege('pgboss','CREATE') as allowed,has_schema_privilege('pgboss','USAGE') as usable",
    );
    expect(permissions.rows).toEqual([{ allowed: false, usable: true }]);
    const jobs = await c.query("select name from pgboss.job where name=any($1)", [initial]);
    expect(jobs.rows).toEqual([]);
  } finally {
    await c.end();
    await db.stop();
  }
}, 180_000);
