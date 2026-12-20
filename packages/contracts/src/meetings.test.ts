import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { MeetingAccount, MeetingCalendarPage, MeetingRecordingPage, RecordingSelection } from "./meetings";

const source = { serverId: randomUUID(), account: `account:${randomUUID()}`, version: "a".repeat(64) };
const recording = {
  id: "recording-1",
  revision: "rev-1",
  title: "Design review",
  status: "ready",
  recordedAt: "2026-12-14T09:00:00.000Z",
};
it("requires a named connection on a specific reviewed server and a stable source revision", () => {
  const request = { ...source, id: recording.id, revision: recording.revision };
  expect(RecordingSelection.parse(request)).toEqual(request);
  for (const unknown of [
    { account: "default" },
    { account: randomUUID() },
    { serverId: undefined },
    { version: "latest" },
    { id: "" },
    { revision: "" },
    { token: "fake" },
    { tool: "fetch" },
    { host: "https://example.test" },
    { href: "url" },
  ])
    expect(RecordingSelection.safeParse({ ...request, ...unknown }).success).toBe(false);
  const account = {
    ...source,
    serverName: "Notes",
    label: "Work",
    recordings: true,
    calendar: true,
    status: "connected",
  };
  expect(MeetingAccount.parse(account)).toEqual(account);
  expect(MeetingAccount.safeParse({ ...account, secret: true }).success).toBe(false);
});
it("duplicates titles without conflating sources or returning transcript content", () => {
  const list = { items: [recording, { ...recording, id: "recording-2" }], next: null };
  expect(MeetingRecordingPage.parse(list)).toEqual(list);
  for (const items of [
    [recording, recording],
    [{ ...recording, id: null }],
    [{ ...recording, transcript: "hidden" }],
    Array.from({ length: 51 }, (_, i) => ({ ...recording, id: "r" + i })),
  ])
    expect(MeetingRecordingPage.safeParse({ items, next: null }).success).toBe(false);
});
it("separates a date-only occurrence from the repeating instance's original and actual instant", () => {
  const occurrence = {
    id: "event-1",
    calendarId: "primary",
    revision: "v1",
    title: "Review",
    cancelled: false,
    startsAt: "2026-11-01T01:30:00-05:00",
    originalStart: "2026-11-01T01:30:00-04:00",
    zone: "America/New_York",
  };
  const parse = (event: unknown) => MeetingCalendarPage.safeParse({ items: [event], next: null }).success;
  expect(parse(occurrence)).toBe(true);
  expect(parse({ ...occurrence, date: "2026-11-01" })).toBe(false);
  expect(parse({ ...occurrence, zone: "unknown" })).toBe(false);
  expect(parse({ ...occurrence, originalStart: undefined })).toBe(false);
  expect(
    parse({
      id: "event-1",
      calendarId: "primary",
      revision: "v1",
      title: "Review",
      cancelled: false,
      date: "2026-11-01",
    }),
  ).toBe(true);
});

import {
  AudioIntakeRequest,
  AudioSegmentClaim,
  AudioSubmission,
  MeetingMinutes,
  minutesForRanges,
} from "./meetings";

it("accepts only confirmed, bounded audio, fresh keys and fully ordered ranges", () => {
  const start = { engine: "self_hosted", totalFrames: 115200000, confirm: true };
  expect(AudioIntakeRequest.parse(start)).toEqual(start);
  for (const bad of [
    { confirm: false },
    { engine: "default" },
    { url: "https://other.invalid" },
    { totalFrames: 115200001 },
    { totalFrames: 0 },
    { audio: "bytes" },
  ])
    expect(AudioIntakeRequest.safeParse({ ...start, ...bad }).success).toBe(false);
  const claim = { id: randomUUID(), requestKey: randomUUID(), part: "23" };
  expect(AudioSegmentClaim.parse(claim).part).toBe(23);
  for (const part of ["-1", "24", " 1", "1.5", "1e1", "01"])
    expect(AudioSegmentClaim.safeParse({ ...claim, part }).success).toBe(false);
  const fragment = { requestKey: randomUUID(), text: "A short answer." };
  const data = { id: claim.id, fragments: [fragment] };
  expect(AudioSubmission.parse(data)).toEqual(data);
  for (const fragments of [
    [],
    [fragment, fragment],
    [{ ...fragment, duration: 99 }],
    Array.from({ length: 25 }, () => ({ ...fragment, requestKey: randomUUID() })),
  ])
    expect(AudioSubmission.safeParse({ ...data, fragments }).success).toBe(false);
});
it("keeps names as suggestions and binds every claim to the selected evidence", () => {
  const line = { text: "Confirm date", citations: ["r1"] };
  const doc = {
    summary: [line],
    decisions: [],
    tasks: [{ ...line, owner: "Alex", due: "2026-12-18" }],
    followUps: [],
    uncertainties: [],
  };
  expect(minutesForRanges(1).parse(doc)).toEqual(doc);
  for (const bad of [
    { summary: [] },
    { organizer: "Riley" },
    { tasks: [{ ...doc.tasks[0], userId: randomUUID() }] },
    { tasks: [{ ...doc.tasks[0], due: "2026-02-30" }] },
    { summary: [{ ...line, citations: [] }] },
    { summary: [{ ...line, citations: ["r1", "r1"] }] },
    { summary: [{ ...line, text: "x".repeat(4097) }] },
  ])
    expect(MeetingMinutes.safeParse({ ...doc, ...bad }).success).toBe(false);
  const changed = { ...doc, summary: [{ ...line, citations: ["r2"] }] };
  expect(minutesForRanges(1).safeParse(changed).success).toBe(false);
  expect(minutesForRanges(2).safeParse(changed).success).toBe(true);
});
