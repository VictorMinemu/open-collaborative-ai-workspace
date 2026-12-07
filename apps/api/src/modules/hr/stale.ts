import { hrMonths, type Tx } from "@ocw/db";
import { and, asc, eq } from "drizzle-orm";
import type { Core } from "../../core";

/**
 * 07.19 review CR-01 (D-27, PD-12; ADR-0054): a fact a month is built from changed while that month is `proposed`
 * (terms, inputs, adjustments, raise rules, groups, people, routes). Its card must not stay the thing a manager
 * confirms, so the month is queued for a rebuild: the job bumps `build_seq`, closes the old confirm as gone and posts
 * a new card.
 *
 * A burst of edits (a manager entering every invoice of the month) collapses into one rebuild a minute: the job starts
 * one minute after the first edit of a one-minute slot, and every later edit of that slot is already covered by it
 * (pg-boss throttling on `facts:<monthId>`). A month's Confirm re-checks the facts under its lock anyway
 * (`month-kind.ts`, `month_stale`), so nothing confirmed is ever older than the facts. Months not yet built (`draft`)
 * build from the facts as they are; months past `proposed` are frozen. Read under the caller's HR lens (or user-less).
 * Audited `hr.month_build_started { trigger: "facts_changed" }` per queued rebuild (ids only).
 */

export const FACTS_REBUILD_SECONDS = 60;

/** Queues the rebuild of the proposed month of `period` (every proposed month when null); returns how many. */
export async function rebuildProposedMonths(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  period: string | null,
): Promise<number> {
  const proposed = eq(hrMonths.status, "proposed");
  const months = await tx
    .select({ id: hrMonths.id, organizationId: hrMonths.organizationId, period: hrMonths.period })
    .from(hrMonths)
    .where(period === null ? proposed : and(proposed, eq(hrMonths.period, period)))
    .orderBy(asc(hrMonths.period));
  let queued = 0;
  for (const m of months) {
    const jobId = await core.jobs.sendInTx(
      tx,
      "hr.month_build",
      { organizationId: m.organizationId, monthId: m.id },
      {
        singletonKey: `facts:${m.id}`,
        singletonSeconds: FACTS_REBUILD_SECONDS,
        startAfter: new Date(Date.now() + FACTS_REBUILD_SECONDS * 1000),
      },
    );
    // Null: this slot's rebuild is already queued and starts after this edit.
    if (jobId === null) continue;
    queued += 1;
    await core.audit.record(tx, {
      action: "hr.month_build_started",
      resourceType: "hr_month",
      resourceId: m.id,
      metadata: { monthId: m.id, period: m.period, trigger: "facts_changed" },
    });
  }
  return queued;
}

/**
 * A Confirm refused as `month_stale` (`month-kind.ts`): the month, still `proposed`, is rebuilt now (no delay). Runs in
 * the decision's transaction, under the decider's HR lens, after the refused apply rolled back.
 */
export async function rebuildStaleMonth(
  core: Pick<Core, "audit" | "jobs">,
  tx: Tx,
  monthId: string,
): Promise<void> {
  const [m] = await tx
    .select({ id: hrMonths.id, organizationId: hrMonths.organizationId, period: hrMonths.period })
    .from(hrMonths)
    .where(and(eq(hrMonths.id, monthId), eq(hrMonths.status, "proposed")))
    .limit(1);
  if (!m) return;
  await core.jobs.sendInTx(tx, "hr.month_build", { organizationId: m.organizationId, monthId: m.id });
  await core.audit.record(tx, {
    action: "hr.month_build_started",
    resourceType: "hr_month",
    resourceId: m.id,
    metadata: { monthId: m.id, period: m.period, trigger: "facts_changed" },
  });
}
