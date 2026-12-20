import { expect, it } from "vitest";
import { meetingCalendar } from "../../testing-meeting-calendar";
import { startMeetingWorld } from "../../testing-meetings";
import { refreshMeetingCalendar } from "./calendar-sync";

it("serializes calendar and event changes and fences every earlier worker generation after opt-out", async () => {
  const w = await startMeetingWorld();
  try {
    const a = await meetingCalendar(w);
    await Promise.all([a.settings({ prepare: true }), a.settings({ remind: true })]);
    const enrolled = await a.detail();
    expect(enrolled.effective).toEqual({ prepare: true, remind: true });
    const old = (
      await w.su.query("select generation from app.meeting_calendars where id=$1", [a.calendar.id])
    ).rows[0].generation;
    await Promise.all([a.override({ prepare: false }), a.settings({ remind: false })]);
    expect((await a.detail()).effective).toEqual({ prepare: false, remind: false });
    const before = await w.count();
    expect(await refreshMeetingCalendar(w.core, w.viewer, a.calendar.id, old)).toBe("stale");
    expect(
      await refreshMeetingCalendar(w.core, { organizationId: w.orgB, userId: w.eveId }, a.calendar.id, old),
    ).toBe("stale");
    expect(await w.count()).toBe(before);
    const fresh = await a.list();
    await w.control({ revision: 2, moveMinutes: 20 });
    const changed = await a.list();
    expect(changed.items[0]!.id).toBe(fresh.items[0]!.id);
    expect(changed.items[0]!.revision).not.toBe(fresh.items[0]!.revision);
    expect((await w.invoke("PATCH", a.path, { revision: a.event.revision, prepare: true })).status).toBe(409);
  } finally {
    await w.stop();
  }
}, 240000);
