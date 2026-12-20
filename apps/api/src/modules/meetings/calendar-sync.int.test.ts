import { expect, it } from "vitest";
import { meetingCalendar } from "../../testing-meeting-calendar";
import { startMeetingWorld } from "../../testing-meetings";
import { refreshMeetingCalendar } from "./calendar-sync";

it("stages all pages before a full refresh, and tombstones missing or cancelled instances only after success", async () => {
  const w = await startMeetingWorld();
  try {
    const a = await meetingCalendar(w);
    await a.settings({ prepare: true, remind: true });
    const calendar = async () =>
      (await w.su.query("select generation,cursor from app.meeting_calendars where id=$1", [a.calendar.id]))
        .rows[0];
    const details = async () =>
      (
        await w.su.query(
          "select revision,starts_at,notify_at,prepare_at,cancelled from app.meeting_occurrences where id=$1",
          [a.event.id],
        )
      ).rows[0];
    const run = async () =>
      refreshMeetingCalendar(w.core, w.viewer, a.calendar.id, (await calendar()).generation);
    expect(await run()).toBe("updated");
    const before = await calendar(),
      previous = await details();
    await w.control({ revision: 2, moveMinutes: 60, breakPage: true });
    expect(await run()).toBe("deferred");
    expect(await details()).toEqual(previous);
    expect((await calendar()).cursor).toBe(before.cursor);
    await w.control({ breakPage: false });
    expect(await run()).toBe("updated");
    const moved = await details();
    expect(moved.starts_at.getTime() - previous.starts_at.getTime()).toBe(3600000);
    expect(moved.notify_at.getTime() - previous.notify_at.getTime()).toBe(3600000);
    expect(moved.revision).not.toBe(previous.revision);
    await w.control({ cancelled: true, revision: 3 });
    expect(await run()).toBe("updated");
    expect(await details()).toMatchObject({ cancelled: true, prepare_at: null, notify_at: null });
    expect((await w.control()).inferences).toBe(0);
  } finally {
    await w.stop();
  }
}, 240000);
