import { expect, it } from "vitest";
import { advanceFollowUpClocks, followUpClocks } from "./follow-up-clock";

const terms = { timeZone: "Europe/Madrid", reviewDays: 1, reminderDays: 7 };
it("advances local calendar intervals across DST, independent of the task lifetime", () => {
  const clocks = followUpClocks(terms, new Date("2026-03-27T08:05Z"));
  expect(clocks).toEqual({
    nextReviewAt: "2026-03-28T08:05:00.000Z",
    nextReminderAt: "2026-04-03T07:05:00.000Z",
  });
  expect(advanceFollowUpClocks(terms, clocks, new Date("2026-03-27T12:00Z"))).toEqual(clocks);
  expect(advanceFollowUpClocks(terms, clocks, new Date("2026-03-28T08:05Z"))).toEqual({
    ...clocks,
    nextReviewAt: "2026-03-29T07:05:00.000Z",
  });
  expect(advanceFollowUpClocks(terms, clocks, new Date("2026-04-24T07:15Z"))).toEqual({
    nextReviewAt: "2026-04-25T07:05:00.000Z",
    nextReminderAt: "2026-05-01T07:05:00.000Z",
  });
  const resumed = followUpClocks({ ...terms, reminderDays: null }, new Date("2031-01-01T07:30Z"));
  expect(resumed).toEqual({ nextReviewAt: "2031-01-02T07:30:00.000Z", nextReminderAt: null });
});
