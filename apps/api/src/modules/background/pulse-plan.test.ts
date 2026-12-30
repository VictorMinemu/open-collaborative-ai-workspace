import { PULSE_PLAN_DEFAULTS, type PulsePlan } from "@ocw/contracts";
import { expect, it } from "vitest";
import { introduceAt, isLess, nextOpening, nextPlanned } from "./pulse-plan";

const plan: PulsePlan = { ...PULSE_PLAN_DEFAULTS, timeZone: "Europe/Madrid" };
const at = (iso: string) => new Date(iso);

it("plans the opening of the day and its middle, and nothing outside working days", () => {
  // Monday 2026-03-23, Madrid is UTC+1: 09:00-17:00 local is 08:00-16:00Z.
  expect(nextPlanned(plan, at("2026-03-23T06:00Z")).toISOString()).toBe("2026-03-23T08:00:00.000Z");
  expect(nextPlanned(plan, at("2026-03-23T08:00Z")).toISOString()).toBe("2026-03-23T12:00:00.000Z");
  expect(nextPlanned(plan, at("2026-03-23T12:00Z")).toISOString()).toBe("2026-03-24T08:00:00.000Z");
  expect(nextPlanned(plan, at("2026-03-27T12:00Z")).toISOString()).toBe("2026-03-30T07:00:00.000Z");
});

it("keeps the local hour when the clocks change", () => {
  // Europe moves its clocks on Sunday 2026-03-29.
  const everyDay = { ...plan, days: [0, 1, 2, 3, 4, 5, 6] };
  expect(nextOpening(everyDay, at("2026-03-28T10:00Z")).toISOString()).toBe("2026-03-29T07:00:00.000Z");
  expect(nextOpening(everyDay, at("2026-03-27T17:00Z")).toISOString()).toBe("2026-03-28T08:00:00.000Z");
});

it("a very short window has one planned moment", () => {
  const short = { ...plan, start: "09:00", end: "09:04" };
  expect(nextPlanned(short, at("2026-03-23T08:00Z")).toISOString()).toBe("2026-03-24T08:00:00.000Z");
});

it("introduces itself the same day when there is time left, spread over at most two hours", () => {
  const now = at("2026-03-23T09:00Z"); // 10:00 in Madrid
  expect(introduceAt(plan, now, 0)).toEqual(now);
  expect(introduceAt(plan, now, 1).toISOString()).toBe("2026-03-23T11:00:00.000Z");
  // One hour left: still today, and never in the last half hour.
  expect(introduceAt(plan, at("2026-03-23T15:00Z"), 1).toISOString()).toBe("2026-03-23T15:30:00.000Z");
});

it("waits for the next working day when there is not", () => {
  expect(introduceAt(plan, at("2026-03-23T15:01Z"), 0).toISOString()).toBe("2026-03-24T08:00:00.000Z");
  expect(introduceAt(plan, at("2026-03-23T05:00Z"), 0).toISOString()).toBe("2026-03-23T08:00:00.000Z");
  // Friday evening: Monday, spread over the first hour.
  expect(introduceAt(plan, at("2026-03-27T20:00Z"), 1).toISOString()).toBe("2026-03-30T08:00:00.000Z");
});

it("a window that crosses midnight is one window", () => {
  const night = { ...plan, days: [1], start: "22:00", end: "02:00" };
  // Tuesday 00:30 local belongs to Monday's window and has an hour and a half left.
  expect(introduceAt(night, at("2026-03-23T23:30Z"), 0).toISOString()).toBe("2026-03-23T23:30:00.000Z");
  expect(introduceAt(night, at("2026-03-24T00:30Z"), 0).toISOString()).toBe("2026-03-30T20:00:00.000Z");
});

it("less is fewer days, hours or messages inside the ones they had, in the same zone", () => {
  const less = (next: Partial<PulsePlan>) => isLess(plan, { ...plan, ...next });
  for (const next of [
    {},
    { days: [1, 3] },
    { messagesPerDay: 1 },
    { start: "10:00" },
    { end: "12:00" },
    { start: "11:00", end: "13:00" },
  ])
    expect(less(next), JSON.stringify(next)).toBe(true);
  for (const next of [
    { days: [1, 6] },
    { messagesPerDay: plan.messagesPerDay + 1 },
    { wakesPerDay: plan.wakesPerDay + 1 },
    { start: "08:00" },
    { end: "18:00" },
    // As long as before, at other hours.
    { start: "10:00", end: "18:00" },
    { start: "18:00", end: "19:00" },
    { start: "16:00", end: "09:00" },
    { timeZone: "America/Bogota" },
    // One thing less does not pay for another that is more.
    { messagesPerDay: 1, end: "18:00" },
  ])
    expect(less(next), JSON.stringify(next)).toBe(false);
});

it("less inside a night stays in the evening it belongs to", () => {
  const night = { ...plan, days: [1], start: "22:00", end: "02:00" };
  expect(isLess(night, { ...night, start: "23:00" })).toBe(true);
  expect(isLess(night, { ...night, end: "23:30" })).toBe(true);
  // After midnight the same hours would be Monday's early morning, not its night.
  expect(isLess(night, { ...night, start: "00:30" })).toBe(false);
});
