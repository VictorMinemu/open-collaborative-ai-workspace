import { expect, it } from "vitest";
import { dueReviewWindow, firstReviewAt } from "./windows";

it("uses the next local two o'clock and advances by UTC days through DST", () => {
  const enrolled = new Date("2026-03-06T18:00:00Z");
  const anchor = firstReviewAt(enrolled, "America/New_York");
  expect(anchor.toISOString()).toBe("2026-03-07T07:00:00.000Z");
  expect(dueReviewWindow(enrolled, anchor, new Date(anchor.getTime() - 1))).toBeNull();
  const first = dueReviewWindow(enrolled, anchor, anchor);
  expect(first).toEqual({ start: enrolled, end: anchor, next: new Date("2026-03-08T07:00:00Z"), skipped: 0 });
  expect(firstReviewAt(new Date("2026-03-08T00:00:00Z"), "America/New_York").toISOString()).toBe(
    "2026-03-08T07:00:00.000Z",
  );
});
it("takes only the most recent elapsed interval and counts the skipped ones", () => {
  const enrolled = new Date("2026-10-30T12:00:00Z");
  const anchor = firstReviewAt(enrolled, "America/New_York");
  const latest = dueReviewWindow(enrolled, anchor, new Date("2026-11-04T06:01:00Z"));
  expect(latest).toEqual({
    start: new Date("2026-11-03T06:00:00Z"),
    end: new Date("2026-11-04T06:00:00Z"),
    next: new Date("2026-11-05T06:00:00Z"),
    skipped: 4,
  });
});
