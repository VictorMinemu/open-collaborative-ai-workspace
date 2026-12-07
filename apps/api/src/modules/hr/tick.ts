import { hrMonths, hrSettings } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { nextHrRunAt, periodOfRun } from "./schedule";

/**
 * Phase 07.19 (D-08, D-28, PD-11, HRC-06; ADR-0054): the HR minute tick, after `automation/runner.ts`.
 *
 * `hr.tick` (every minute, once across replicas) reads the due organizations' ids through `app.due_hr_orgs` (SECURITY
 * DEFINER, ids only) and handles each in its own user-less tenant transaction: the period comes from the scheduled
 * instant in the organization's zone; the month is created when absent; `next_run_at` advances from the scheduled
 * instant (a late tick jumps past now once, never a catch-up burst); and ONE ids-only `hr.month_build` is queued in the
 * same transaction, only for a `draft` month (a month a manager already built, or confirmed, is never rebuilt here).
 * The job is the only builder (PD-11); it audits a missing HR agent (`hr.month_unposted`). One organization's failure
 * is logged with the error name only and never stops the others.
 *
 * Lock order: the month, then the settings row — the same order as the build job (request → month → settings), so a
 * tick never deadlocks with a build of the same organization.
 */

/** How many due organizations one tick handles (the rest wait for the next minute). */
const TICK_BATCH = 500;

export interface HrTickResult {
  /** Organizations `app.due_hr_orgs` listed. */
  due: number;
  /** Builds queued. */
  queued: number;
  /** Organizations whose tick threw (logged, retried next minute). */
  failed: number;
}

/** Another tick (or a settings change) moved the schedule while this one waited for the month: roll back, do nothing. */
class StaleTick extends Error {
  override name = "StaleTick";
}

/**
 * One due organization. Returns `queued` (a build was queued), `skipped` (the month is past draft; the schedule still
 * advanced) or null (not due, or already handled by another tick).
 */
export async function tickHrOrg(
  core: Pick<Core, "db" | "jobs" | "audit">,
  organizationId: string,
  now: Date,
): Promise<"queued" | "skipped" | null> {
  try {
    return await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const [peek] = await tx.select().from(hrSettings).limit(1);
      if (!peek?.nextRunAt) return null;
      const scheduledFor = new Date(peek.nextRunAt);
      if (scheduledFor.getTime() > now.getTime()) return null;
      const period = periodOfRun(peek, scheduledFor);

      await tx
        .insert(hrMonths)
        .values({ organizationId, period })
        .onConflictDoNothing({ target: [hrMonths.organizationId, hrMonths.period] });
      const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.period, period)).for("update");
      if (!month) throw new Error("hr month insert-or-get found no row");

      // Re-checked under the settings row lock: still due at the same instant, in the same zone.
      const [s] = await tx.select().from(hrSettings).where(eq(hrSettings.id, peek.id)).for("update");
      if (
        !s?.nextRunAt ||
        new Date(s.nextRunAt).getTime() !== scheduledFor.getTime() ||
        s.timeZone !== peek.timeZone
      ) {
        throw new StaleTick();
      }
      // The grid is kept (next from the scheduled instant, never from now); a late tick jumps past now once.
      let next = nextHrRunAt(s, scheduledFor);
      if (next.getTime() <= now.getTime()) next = nextHrRunAt(s, now);
      await tx
        .update(hrSettings)
        .set({ nextRunAt: next.toISOString(), updatedAt: sql`now()` })
        .where(eq(hrSettings.id, s.id));

      if (month.status !== "draft") return "skipped";
      // Ids only; the job exists only if this transaction commits.
      await core.jobs.sendInTx(tx, "hr.month_build", { organizationId, monthId: month.id });
      await core.audit.record(tx, {
        action: "hr.month_build_started",
        resourceType: "hr_month",
        resourceId: month.id,
        actorKind: "system",
        metadata: {
          monthId: month.id,
          period,
          trigger: "schedule",
          scheduledFor: scheduledFor.toISOString(),
        },
      });
      return "queued";
    });
  } catch (err) {
    if (err instanceof StaleTick) return null;
    throw err;
  }
}

/**
 * One minute of the HR schedule: every due organization (ids only, `app.due_hr_orgs`). Safe on several replicas and
 * twice in the same minute: the row locks and the re-check leave one build per scheduled instant.
 */
export async function tickHr(
  core: Pick<Core, "db" | "jobs" | "audit" | "log">,
  now: Date = new Date(),
): Promise<HrTickResult> {
  const due = await core.db.pool.query<{ organization_id: string }>(
    "select organization_id from app.due_hr_orgs($1, $2)",
    [TICK_BATCH, now.toISOString()],
  );
  const out: HrTickResult = { due: due.rows.length, queued: 0, failed: 0 };
  for (const row of due.rows) {
    try {
      if ((await tickHrOrg(core, row.organization_id, now)) === "queued") out.queued++;
    } catch (err) {
      out.failed++;
      core.log.warn(
        { organizationId: row.organization_id, err: { name: (err as Error)?.name } },
        "hr tick failed",
      );
    }
  }
  return out;
}
