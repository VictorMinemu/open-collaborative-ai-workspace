import { composeNoticeTitle } from "@ocw/contracts";
import { meetingClaims as claims, notices, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { type MeetingFence, refreshEvent } from "./calendar";
import { type CurrentEvent, effective, instant, lockCurrentEvent } from "./calendar-state";
import type { Owner } from "./inference";

function keyOf(id: string, due: string) {
  return "meeting.due:" + id + ":" + instant(due);
}
function inReminderWindow(row: CurrentEvent["row"], now: Date) {
  const { startsAt, notifyAt } = row;
  return (
    !!startsAt &&
    !!notifyAt &&
    Date.parse(notifyAt) === Date.parse(startsAt) - 600000 &&
    Date.parse(notifyAt) <= now.getTime() &&
    now.getTime() < Date.parse(startsAt)
  );
}
export async function deliverReminder(
  core: Core,
  owner: Owner,
  id: string,
  at: Date | (() => Date),
  fence?: MeetingFence,
) {
  try {
    const writer = core.notices;
    if (!writer) throw new Error("Meeting notices are unavailable");
    const snapshot = await refreshEvent(core, owner, id, fence);
    if (snapshot.row.cancelled) return false;
    return await core.db.withTenant(owner, async (tx) => {
      const { calendar, row } = await lockCurrentEvent(core, tx, owner, snapshot);
      const now = typeof at === "function" ? at() : at;
      const due = row.notifyAt;
      if (!due || !effective(calendar, row).remind || !inReminderWindow(row, now)) return false;
      const [claim] = await tx
        .insert(claims)
        .values({
          organizationId: owner.organizationId,
          ownerUserId: owner.userId,
          occurrenceId: id,
          revision: row.revision,
          operation: "notify",
          dueAt: due,
        })
        .onConflictDoNothing()
        .returning({ id: claims.id });
      if (!claim) return false;
      // A muted decision consumes this instant too. Turning reminders back on
      // must never recover a delivery suppressed by the owner's preferences.
      const notice = await writer.write(tx, {
        userId: owner.userId,
        kind: "meeting.due",
        title: composeNoticeTitle("meeting.due", {}),
        body: "Open Meetings to check the current time and brief.",
        sourceRef: { type: "meeting_occurrence", id },
        link: { kind: "meeting", occurrenceId: id },
        dedupeKey: keyOf(id, due),
      });
      await core.audit.record(tx, {
        action: notice ? "meeting.reminder_delivered" : "meeting.reminder_suppressed",
        resourceType: "meeting_claim",
        resourceId: claim.id,
      });
      return Boolean(notice);
    });
  } catch (e) {
    if (e instanceof HttpError && e.statusCode < 500) return false;
    throw e;
  }
}

/** An old notice grants no access to a moved occurrence, even when its
 * provider kept the same opaque instance ID. */
export async function meetingLinkCurrent(core: Core, owner: Owner, noticeId: string, id: string) {
  try {
    const snapshot = await refreshEvent(core, owner, id, undefined, AbortSignal.timeout(4500));
    if (snapshot.row.cancelled) return false;
    return await core.db.withTenant(owner, async (tx) => {
      const { calendar, row } = await lockCurrentEvent(core, tx, owner, snapshot);
      return reminderMatches(tx, owner, noticeId, { calendar, row });
    });
  } catch {
    return false;
  }
}

/** Refresh the account outside the installation transaction. Re-authorize
 * after the worker has locked its installation, even if that took a while.
 * Skip a busy occurrence instead of waiting behind a concurrent notice writer. */
export async function prepareMeetingAlert(core: Core, owner: Owner, noticeId: string, id: string) {
  try {
    const snapshot = await refreshEvent(core, owner, id, undefined, AbortSignal.timeout(4500));
    if (snapshot.row.cancelled || !inReminderWindow(snapshot.row, new Date())) return null;
    return {
      occurrenceId: id,
      async eligible(tx: Tx) {
        try {
          const current = await lockCurrentEvent(core, tx, owner, snapshot, "skip-busy");
          return (
            (await reminderMatches(tx, owner, noticeId, current)) && inReminderWindow(current.row, new Date())
          );
        } catch (error) {
          if (error instanceof HttpError && error.statusCode < 500) return false;
          throw error;
        }
      },
    };
  } catch {
    return null;
  }
}

/** Recheck the emitting instant under the occurrence lock, including when
 * an earlier page retained the link after a move. */
export async function reminderMatches(
  tx: Tx,
  owner: Owner,
  noticeId: string,
  { calendar, row }: Pick<CurrentEvent, "calendar" | "row">,
) {
  const id = row.id;
  if (!row.notifyAt || !effective(calendar, row).remind) return false;
  const [match] = await tx
    .select({ id: notices.id })
    .from(notices)
    .where(
      and(
        eq(notices.id, noticeId),
        eq(notices.userId, owner.userId),
        eq(notices.kind, "meeting.due"),
        eq(notices.linkRefId, id),
        eq(notices.dedupeKey, keyOf(id, row.notifyAt)),
      ),
    );
  return Boolean(match);
}
