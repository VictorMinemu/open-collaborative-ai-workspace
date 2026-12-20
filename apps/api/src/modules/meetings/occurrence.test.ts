import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { normalizedOccurrence } from "./occurrence";

const source = {
  serverId: randomUUID(),
  account: "account:" + randomUUID(),
  calendarId: "primary",
  version: "a".repeat(64),
};
const event = {
  id: "instance-7",
  calendarId: "primary",
  title: "Planning",
  revision: "rev1",
  cancelled: false,
  startsAt: "2026-11-01T01:05:00-05:00",
  originalStart: "2026-11-01T01:05:00-04:00",
  zone: "America/New_York",
};
it("uses the actual UTC instant across the fall fold, independent of display labels and the original start", () => {
  const normalized = normalizedOccurrence(source, event);
  expect(normalized.startsAt).toBe("2026-11-01T06:05:00.000Z");
  expect(normalized.prepareAt).toBe("2026-11-01T05:50:00.000Z");
  expect(normalized.notifyAt).toBe("2026-11-01T05:55:00.000Z");
  expect(normalized.zone).toBe("America/New_York");
  const moved = normalizedOccurrence(source, {
    ...event,
    revision: "rev2",
    title: "Moved",
    startsAt: "2026-11-02T01:35:00-05:00",
  });
  expect(moved.instanceKey).toBe(normalized.instanceKey);
  expect(moved.revision).not.toBe(normalized.revision);
  expect(moved.notifyAt).toBe("2026-11-02T06:25:00.000Z");
  expect(normalizedOccurrence(source, { ...event, id: "instance-8" }).instanceKey).not.toBe(
    normalized.instanceKey,
  );
  expect(normalizedOccurrence({ ...source, account: "account:" + randomUUID() }, event).instanceKey).not.toBe(
    normalized.instanceKey,
  );
  expect(normalizedOccurrence(source, { ...event, cancelled: true })).toMatchObject({
    prepareAt: null,
    notifyAt: null,
  });
});
it("preserves a manual date without an invented midnight and refuses ambiguous or unrelated instances", () => {
  const date = {
    id: "all-day",
    calendarId: "primary",
    title: "Planning",
    revision: "rev1",
    cancelled: false,
    date: "2026-02-28",
  };
  expect(normalizedOccurrence(source, date)).toMatchObject({
    startsAt: null,
    prepareAt: null,
    notifyAt: null,
  });
  for (const invalid of [
    { ...date, date: "2026-02-30" },
    { ...event, startsAt: "2026-11-01T01:05:00" },
    { ...event, calendarId: "another" },
    { ...event, zone: "Nonsense/Zone" },
    { ...event, originalStart: undefined },
    { ...event, startsAt: "2026-03-08T02:10:00-06:00", zone: "America/Chicago" },
  ]) {
    expect(() => normalizedOccurrence(source, invalid)).toThrow();
  }
});

it("fences a brief at the supplied event end and uses one day only if no end exists", async () => {
  const { briefDeadline } = await import("./occurrence");
  const start = Date.parse("2026-11-01T06:05:00.000Z");
  const end = "2026-11-01T01:25:00-05:00";
  expect(briefDeadline({ ...event, endsAt: end })).toBe(Date.parse(end));
  expect(briefDeadline(event)).toBe(start + 86400000);
  expect(briefDeadline({ ...event, endsAt: "2026-11-03T01:25:00-05:00" })).toBe(
    Date.parse("2026-11-03T06:25:00Z"),
  );
  expect(
    briefDeadline({
      id: "all-day",
      calendarId: "primary",
      title: "Planning",
      revision: "rev",
      cancelled: false,
      date: "2026-12-21",
    }),
  ).toBe(Date.parse("2026-12-22T00:00:00Z"));
});
