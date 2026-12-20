import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { TestClock } from "pg-boss";
import { expect, it } from "vitest";
import { createJobs } from "../../lib/jobs";
import { startTestStack } from "../../testing";
import { registerSearchEmbedJobs } from "./embed-jobs";

it("the embedding scheduler can drain one 100-item backfill page between sweeps without model latency", async () => {
  const stack = await startTestStack();
  // Only the worker uses the schema owner to attach pg-boss’s test clock.
  const clock = new TestClock();
  const jobs = createJobs({
    connectionString: stack.db.migratorUrl,
    workers: true,
    log: stack.built.app.log,
    clock,
  });
  try {
    const core = { ...stack.built.core, jobs };
    registerSearchEmbedJobs(core, null);
    // Enqueue with the application connection before TestClock installs its private table.
    const organizationId = randomUUID();
    await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      for (let i = 0; i < 100; i++) {
        await stack.built.core.jobs.sendInTx(tx, "search.embed", {
          organizationId,
          kind: "message",
          id: randomUUID(),
          sourceVersion: 1,
        });
      }
    });
    // Start after the real commit. The disabled model isolates scheduling from inference latency.
    await clock.setTime(Date.now() + 1000);
    await jobs.start();
    await clock.tick(59_000);
    const { rows } = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
      tx.execute(sql`
      select count(*)::int as done from pgboss.job where name='search.embed'
        and data->>'organizationId'=${organizationId} and state='completed'`),
    );
    expect(rows[0]?.done).toBe(100);
  } finally {
    try {
      await jobs.stop();
    } finally {
      await stack.stop();
    }
  }
});
