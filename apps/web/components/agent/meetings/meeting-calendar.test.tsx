import { LiveOccurrence } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { noticeHref } from "@/lib/notice-queries";
import {
  BriefContent,
  CalendarPreferences,
  EventPreferences,
  meetingState,
  noticeStatus,
} from "./meeting-calendar";

const id = "00000000-0000-4000-8000-000000000002";
const calendar = { id, calendarId: "primary", sourceVersion: "1".repeat(64), prepare: false, remind: true };
const event = LiveOccurrence.parse({
  id,
  calendar,
  title: "Budget review",
  revision: "a".repeat(64),
  startsAt: "2030-11-03T05:05:00Z",
  zone: "America/New_York",
  date: null,
  prepare: true,
  remind: false,
  effective: { prepare: true, remind: false },
  cancelled: false,
  prepareAt: "2030-11-03T04:50:00Z",
  notifyAt: null,
  brief: { state: "empty" },
});
it("describes independent calendar defaults and both directions of each event override", () => {
  const common = { busy: false, onChange: vi.fn() };
  const outer = renderToStaticMarkup(
    <CalendarPreferences calendar={calendar} {...common} onRemove={vi.fn()} />,
  );
  const inner = renderToStaticMarkup(<EventPreferences item={event} {...common} />);
  for (const label of ["Prepare upcoming briefs", "Remind me 10 minutes before"])
    expect(outer).toContain(label);
  expect(inner).toContain("Use calendar setting (Off)");
  expect(inner).toContain("Use calendar setting (On)");
  expect(inner).toContain("This meeting");
  expect(inner).toContain("Prepare at");
  expect(inner).not.toContain("Remind at");
  const allDay = LiveOccurrence.parse({
    ...event,
    date: "2030-11-03",
    zone: null,
    startsAt: null,
    prepareAt: null,
    effective: { prepare: false, remind: false },
  });
  const manual = renderToStaticMarkup(<EventPreferences item={allDay} {...common} />);
  expect(manual).toContain("All-day");
  expect(manual).not.toContain("<select");
});
it("presents a fresh brief with literal citations and keeps prior or withdrawn detail out of the UI", () => {
  const ready = LiveOccurrence.parse({
    ...event,
    brief: {
      state: "available",
      expiresAt: "2030-11-04T05:05:00Z",
      document: {
        summary: [{ text: "Verify <budget>.", citations: ["r1"] }],
        questions: [],
        actions: [],
        uncertainties: [],
      },
      sources: [{ kind: "event", citation: "r1", revision: event.revision }],
    },
  });
  expect(meetingState(ready, false, false)).toBe("Ready");
  expect(meetingState(ready, true, false)).toBe("Preparing");
  expect(meetingState(ready, false, true)).toBe("Event moved");
  expect(meetingState({ ...event, cancelled: true }, false, false)).toBe("Canceled");
  expect(meetingState({ ...event, brief: { state: "unavailable" } }, false, false)).toBe("Brief unavailable");
  const rendered = renderToStaticMarkup(<BriefContent item={ready} />);
  expect(rendered).toContain("Verify &lt;budget&gt;.");
  expect(rendered).toContain("Source 1");
  const stale = renderToStaticMarkup(<BriefContent item={{ ...event, brief: { state: "unavailable" } }} />);
  expect(stale).not.toContain("Verify");
  expect(stale).toContain("Brief unavailable");
});
it("names digest, mute and snooze status and routes by server-returned IDs only", () => {
  const prefs = { digestEnabled: true, digestTime: "13:00", timeZone: null, mutedKinds: [] };
  expect(noticeStatus(prefs, null)).toContain("digest");
  expect(noticeStatus({ ...prefs, mutedKinds: ["meeting.due"] }, null)).toContain("muted");
  expect(noticeStatus(prefs, "2030-11-03T05:05:00Z")).toContain("snoozed");
  expect(noticeHref({ source: "system", link: { kind: "meeting", occurrenceId: id } })).toBe(
    "/agent/meetings/" + id,
  );
  const notice = {
    id: "00000000-0000-4000-8000-000000000003",
    source: "system",
    link: { kind: "meeting", occurrenceId: id },
  } as const;
  expect(noticeHref(notice)).toBe("/agent/meetings/" + id + "?notice=" + notice.id);
  expect(noticeHref({ source: "system", link: null })).toBeNull();
});
