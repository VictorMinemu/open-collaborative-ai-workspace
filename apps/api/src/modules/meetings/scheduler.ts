import { meetingCalendars as calendars } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import { prepareBrief } from "./briefs";
import { calendarRow, occurrenceRow } from "./calendar-state";
import { refreshMeetingCalendar } from "./calendar-sync";
import type { MeetingInference } from "./inference";
import { deliverReminder } from "./reminders";

type Due = {
  organization_id: string;
  owner_user_id: string;
  calendar_id: string;
  occurrence_id: string | null;
  operation: "refresh" | "prepare" | "notify";
};
const clock = () => new Date();
const viewer = (data: JobData<"meeting.refresh">) => ({
  organizationId: data.organizationId,
  userId: data.ownerUserId,
});

/** The global sweep can only discover IDs. Resolve them once in the
 * recipient's transaction at enqueue and again at every worker boundary. */
export async function scheduleMeetingWork(core: Core, at: Date) {
  const due = await core.db.pool.query<Due>("select * from app.due_meeting_work($1,$2)", [at, 100]);
  for (const item of due.rows) {
    const {
      organization_id: organizationId,
      owner_user_id: ownerUserId,
      calendar_id: calendarId,
      occurrence_id: occurrenceId,
    } = item;
    await core.db.withTenant({ organizationId, userId: ownerUserId }, async (tx) => {
      const calendar = await calendarRow(tx, calendarId, true);
      if (!calendar || calendar.ownerUserId !== ownerUserId) return;
      const data = { organizationId, ownerUserId, calendarId, generation: calendar.generation };
      if (item.operation === "refresh") {
        if (Date.parse(calendar.refreshAt) > at.getTime()) return;
        await tx
          .update(calendars)
          .set({ refreshAt: sql`${at.toISOString()}::timestamptz+interval '1 minute'` })
          .where(eq(calendars.id, calendarId));
        await core.jobs.sendInTx(tx, "meeting.refresh", data);
        return;
      }
      if (!occurrenceId) return;
      const row = await occurrenceRow(tx, occurrenceId, true);
      if (
        !row ||
        row.cancelled ||
        row.calendarId !== calendarId ||
        !row.startsAt ||
        Date.parse(row.startsAt) <= at.getTime()
      )
        return;
      const time = item.operation === "prepare" ? row.prepareAt : row.notifyAt;
      if (!time || Date.parse(time) > at.getTime()) return;
      const name = item.operation === "prepare" ? "meeting.prepare" : "meeting.notify";
      await core.jobs.sendInTx(
        tx,
        name,
        { ...data, occurrenceId, revision: row.revision },
        {
          singletonKey: [occurrenceId, row.revision, calendar.generation].join("/"),
          singletonSeconds: 30,
        },
      );
    });
  }
}
async function safeRun(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (err) {
    // Stale jobs are terminal. A new tick can retry a temporary provider
    // outage only when no dispatch claim was committed.
    if (err instanceof HttpError && err.statusCode < 500) return;
    throw new Error("Temporary meeting service failure");
  }
}
export function registerMeetingJobs(ctx: MeetingInference) {
  const { core } = ctx;
  core.jobs.schedule("meeting.due", "* * * * *");
  core.jobs.work("meeting.due", () => scheduleMeetingWork(core, clock()));
  core.jobs.work("meeting.refresh", (data) =>
    safeRun(() => refreshMeetingCalendar(core, viewer(data), data.calendarId, data.generation)),
  );
  core.jobs.work("meeting.prepare", (data) =>
    safeRun(() => prepareBrief(ctx, viewer(data), data.occurrenceId, { fence: data, now: clock })),
  );
  core.jobs.work("meeting.notify", (data) =>
    safeRun(() => deliverReminder(core, viewer(data), data.occurrenceId, clock, data)),
  );
}
