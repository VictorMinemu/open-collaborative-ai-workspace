import { EventTypes, type NoticeUpdatedEvent } from "@ocw/contracts";
import { type Tx, withSavepoint } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";
import { createPermissionService } from "../organization";
import { runDigestSweep, runPurge } from "./digest";
import { canDeliverNotice } from "./service";

/**
 * The `notice.unsnooze` worker (D-07, T-0724-22-T): a snoozed notice comes back at its time. The job carries ids only
 * (`{ organizationId, noticeId }`) and may run late, twice, or after the person re-snoozed, moved back or finished the
 * notice: the SQL function alone decides (still snoozed and `snoozed_until <= now()`, in this tenant), so any such
 * job changes nothing. The initial lookup is user-less, so the function (SECURITY DEFINER) is the only path to the row and
 * it answers the owner; only the owner's `user:` stream hears the notice is Open again (`returned`). Nothing is audited
 * (D-09).
 */
export async function runUnsnooze(
  core: Pick<Core, "db" | "audit" | "realtime">,
  data: JobData<"notice.unsnooze">,
): Promise<void> {
  const due = async (tx: Tx) =>
    (
      await tx.execute<{ user_id: string }>(
        sql`select user_id from app.unsnooze_notice(${data.noticeId}::uuid)`,
      )
    ).rows[0]?.user_id;
  // Discover the owner without consuming the job. Recheck under their RLS
  // policy, then commit the due transition and the private event together.
  const { organizationId, noticeId } = data;
  const userId = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
    withSavepoint(tx, due, () => false),
  );
  if (!userId) return;
  await core.db.withTenant({ organizationId, userId }, async (tx) => {
    if (!(await canDeliverNotice(tx, createPermissionService(core), userId, noticeId))) return;
    if ((await due(tx)) !== userId) return;
    // `returned`: it came back at its time (not a person's move back), so the web announces it again (07.24-36).
    const ev: NoticeUpdatedEvent = { noticeId: data.noticeId, state: "open", returned: true };
    await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticeUpdated, ev);
  });
}

/**
 * Registers the notice module's workers and crons; they run only where workers are on (`OCW_JOBS_WORKER`). Every
 * payload is ids only: the crons carry none at all (D-33).
 * - `notice.digest` every 15 minutes: the daily summaries now due in each person's own zone (digest.ts).
 * - `notice.purge` daily at 03:17 UTC: done notices older than 30 days (D-07).
 */
export function registerNoticeJobs(
  core: Pick<Core, "db" | "audit" | "log" | "realtime" | "jobs" | "notices">,
): void {
  core.jobs.work("notice.unsnooze", (data) => runUnsnooze(core, data));
  core.jobs.schedule("notice.digest", "*/15 * * * *");
  core.jobs.work("notice.digest", async () => {
    await runDigestSweep(core);
  });
  core.jobs.schedule("notice.purge", "17 3 * * *");
  core.jobs.work("notice.purge", async () => {
    await runPurge(core);
  });
}
