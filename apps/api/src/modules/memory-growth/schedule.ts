import { memoryGrowthRuns, memoryGrowthSettings, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobHandler } from "../../lib/jobs";
import { createPermissionService, type PermissionService } from "../organization";
import { ownedGrowthAgent } from "./policy";
import { dueReviewWindow } from "./windows";

const PAGE = 100;
type Due = { organization_id: string; owner_user_id: string; agent_id: string };

/** One tick for the tenant already selected by the scheduler. Its enrollment is locked
 * before calculating a window and stays locked until both the run and its job commit. */
export async function claimGrowthWindow(
  tx: Tx,
  core: Core,
  perms: PermissionService,
  agentId: string,
  now: Date,
  revision?: number,
) {
  const { organizationId, userId: ownerUserId } = tenantOf(tx);
  if (!ownerUserId) return null;

  const settings = memoryGrowthSettings;
  const key = and(eq(settings.agentId, agentId), eq(settings.ownerUserId, ownerUserId));
  const [pref] = await tx.select().from(settings).where(key).for("update");
  if (!pref?.enabled || !pref.enrolledAt || !pref.nextRun) return null;
  if (revision !== undefined && pref.revision !== revision) return null;
  const window = dueReviewWindow(new Date(pref.enrolledAt), new Date(pref.nextRun), now);
  if (!window) return null;
  if (!(await ownedGrowthAgent(tx, perms, ownerUserId, agentId))) {
    await tx
      .update(settings)
      .set({
        enabled: false,
        reason: "access_lost",
        revision: pref.revision + 1,
        nextRun: null,
        updatedAt: sql`now()`,
      })
      .where(key);
    await core.growthGuard?.invalidate(tx, agentId);
    await core.audit.record(tx, {
      actorKind: "system",
      actorId: null,
      userId: ownerUserId,
      agentId,
      resourceType: "agent",
      resourceId: agentId,
      action: "memory_growth.paused",
      result: "denied",
      metadata: { reason: "access_lost" },
    });
    return null;
  }
  const [run] = await tx
    .insert(memoryGrowthRuns)
    .values({
      organizationId,
      ownerUserId,
      agentId,
      trigger: "nightly",
      revision: pref.revision,
      windowStart: window.start.toISOString(),
      windowEnd: window.end.toISOString(),
      skippedWindows: window.skipped,
    })
    .onConflictDoNothing()
    .returning({ id: memoryGrowthRuns.id });
  await tx.update(settings).set({ nextRun: window.next.toISOString(), updatedAt: sql`now()` }).where(key);
  if (!run) return null;
  const id = await core.jobs.sendInTx(tx, "memory_growth.run", {
    organizationId,
    ownerUserId,
    agentId,
    runId: run.id,
  });
  if (!id) throw new Error("Review job could not be enqueued");
  await core.audit.record(tx, {
    actorKind: "system",
    actorId: null,
    userId: ownerUserId,
    agentId,
    resourceType: "memory_growth_run",
    resourceId: run.id,
    action: "memory_growth.queued",
    metadata: { skipped: window.skipped },
  });
  return run.id;
}

/** The definer returns only due ids. Lock and decide the owner's live record inside its own transaction. */
export async function claimGrowthWindows(core: Core, now: Date) {
  let count = 0;
  const perms = createPermissionService(core);
  // Re-reading the first page is safe because every committed claim advances its cursor.
  // Bound each sweep even when other instances keep enrolling people during this tick.
  for (let page = 0; page < 10; page++) {
    const { rows } = await core.db.pool.query<Due>("select * from app.memory_growth_due($1,$2)", [PAGE, now]);
    for (const { organization_id: organizationId, owner_user_id: ownerUserId, agent_id: agentId } of rows) {
      const sent = await core.db.withTenant({ organizationId, userId: ownerUserId }, (tx) =>
        claimGrowthWindow(tx, core, perms, agentId, now),
      );
      if (sent) count++;
    }
    if (rows.length < PAGE) break;
  }
  return count;
}

export function registerGrowthJobs(
  core: Core,
  handlers: {
    run: JobHandler<"memory_growth.run">;
    completed: JobHandler<"memory_growth.completed">;
    expire?: () => Promise<void>;
    now?: () => Date;
  },
) {
  core.jobs.work("memory_growth.tick", async () => {
    await handlers.expire?.();
    await claimGrowthWindows(core, handlers.now?.() ?? new Date());
  });
  core.jobs.schedule("memory_growth.tick", "*/15 * * * *");
  core.jobs.work("memory_growth.run", handlers.run);
  core.jobs.work("memory_growth.completed", handlers.completed);
}
