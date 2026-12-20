import { CalendarMeetingList, LiveOccurrence } from "@ocw/contracts";
import { ok } from "./testing-connectors";
import type { MeetingWorld } from "./testing-meetings";

export async function meetingCalendar(w: MeetingWorld, which = w.atlas) {
  const binding = await w.source(which);
  const choice = { ...binding, calendarId: "primary" };
  const list = async (cursor?: string) =>
    CalendarMeetingList.parse(
      await ok(w.invoke("POST", "/calendar", { ...choice, ...(cursor ? { cursor } : {}) })),
    );
  const first = await list();
  const calendar = first.calendar;
  const event = first.items[0]!;
  const path = "/occurrences/" + event.id;
  const root = "/calendars/" + calendar.id;
  const detail = async () => LiveOccurrence.parse(await ok(w.invoke("GET", path)));
  const settings = (edit: { prepare?: boolean; remind?: boolean }) =>
    ok(w.invoke("PATCH", root, { sourceVersion: binding.version, ...edit }));
  const override = (edit: { prepare?: boolean | null; remind?: boolean | null }) =>
    ok(w.invoke("PATCH", path, { revision: event.revision, ...edit }));
  return { binding, choice, first, calendar, event, root, path, list, detail, settings, override };
}
