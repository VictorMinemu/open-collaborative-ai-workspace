import { EventTypes, type NoticeUpdatedEvent } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";

/**
 * The `notice.unsnooze` worker (D-07, T-0724-22-T): a snoozed notice comes back at its time. The job carries ids only
 * (`{ organizationId, noticeId }`) and may run late, twice, or after the person re-snoozed, moved back or finished the
 * notice: the SQL function alone decides (still snoozed and `snoozed_until <= now()`, in this tenant), so any such
 * job changes nothing. The transaction is user-less, so the function (SECURITY DEFINER) is the only path to the row and
 * it answers the owner; only the owner's `user:` stream hears the notice is Open again. Nothing is audited (D-09).
 */
export async function runUnsnooze(
  core: Pick<Core, "db" | "realtime">,
  data: JobData<"notice.unsnooze">,
): Promise<void> {
  await core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    const res = await tx.execute<{ user_id: string }>(
      sql`select user_id from app.unsnooze_notice(${data.noticeId}::uuid)`,
    );
    const row = res.rows[0];
    if (!row) return;
    const ev: NoticeUpdatedEvent = { noticeId: data.noticeId, state: "open" };
    await core.realtime.appendEvent(tx, `user:${row.user_id}`, EventTypes.noticeUpdated, ev);
  });
}

/** Registers the notice module's workers; they run only where workers are on (`OCW_JOBS_WORKER`). */
export function registerNoticeJobs(core: Pick<Core, "db" | "realtime" | "jobs">): void {
  core.jobs.work("notice.unsnooze", (data) => runUnsnooze(core, data));
}
