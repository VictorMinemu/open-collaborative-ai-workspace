import { sql } from "drizzle-orm";
import type { MiniApps } from "./context";
import { appObjectKeys } from "./objects";

type Claim = { id: string; appId: string; sourceHash: string };

/** The claim commits before Garage IO, so a failed removal can safely retry after a restart. */
export async function sweepMiniAppStaging(ctx: MiniApps, organizationId: string) {
  if (!ctx.storage) return 0;
  const { db } = ctx.core;
  const system = { organizationId, userId: null };
  const claims = await db.withTenant(
    system,
    async (tx) =>
      (
        await tx.execute<Claim>(
          sql`select id,app_id as "appId",source_hash as "sourceHash" from app.claim_mini_app_stages()`,
        )
      ).rows,
  );
  let removed = 0;
  for (const claim of claims) {
    const { stage, version } = appObjectKeys({ organizationId, ...claim });
    try {
      await ctx.storage.remove([stage, version]);
    } catch {
      throw new Error("Mini app staging cleanup unavailable");
    }
    const cleared = await db.withTenant(
      system,
      async (tx) =>
        (
          await tx.execute<{ removed: boolean }>(
            sql`select app.finish_mini_app_stage(${claim.id}::uuid) removed`,
          )
        ).rows[0]?.removed,
    );
    if (cleared) removed++;
  }
  return removed;
}

export function registerAppCleanup(ctx: MiniApps) {
  const { core } = ctx;
  core.jobs.work("mini_app.sweep", async () => {
    const orgs = await core.db.pool.query<{ organization_id: string }>(
      "select organization_id from app.due_mini_app_sweep_orgs()",
    );
    let failed = false;
    for (const row of orgs.rows) {
      try {
        await core.db.withTenant({ organizationId: row.organization_id, userId: null }, async (tx) => {
          await tx.execute(sql`select app.sweep_mini_app_metadata()`);
        });
        await sweepMiniAppStaging(ctx, row.organization_id);
      } catch {
        failed = true;
      }
    }
    if (failed) throw new Error("Mini app cleanup unavailable");
  });
  core.jobs.schedule("mini_app.sweep", "*/5 * * * *");
}
