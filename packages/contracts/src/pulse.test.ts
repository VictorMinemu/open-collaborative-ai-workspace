import { expect, it } from "vitest";
import { DEFAULT_BOT_POLICY, UpdateBotPolicyRequest } from "./bot-capabilities";
import { PULSE_PLAN_DEFAULTS, PulsePlan, PulseState } from "./pulse";

const plan = { ...PULSE_PLAN_DEFAULTS, timeZone: "Europe/Madrid" };

it("a person's plan is five messages and eight wakes on working days, and may cross midnight (ADR-0198)", () => {
  expect(PulsePlan.parse(plan)).toEqual({
    days: [1, 2, 3, 4, 5],
    start: "09:00",
    end: "17:00",
    timeZone: "Europe/Madrid",
    messagesPerDay: 5,
    wakesPerDay: 8,
  });
  expect(PulsePlan.safeParse({ ...plan, start: "22:00", end: "02:00" }).success).toBe(true);
});

it.each([
  { messagesPerDay: 0 },
  { messagesPerDay: 11 },
  { wakesPerDay: 0 },
  { wakesPerDay: 13 },
  { days: [] },
  { days: [1, 1] },
  { end: "09:00" },
  { timeZone: "Somewhere/Invalid" },
  { dailyMicros: 0 },
])("refuses a plan with %j", (change) => {
  expect(PulsePlan.safeParse({ ...plan, ...change }).success).toBe(false);
});

it("somebody signed up is waiting for the introduction, on, or off by their own decision", () => {
  expect(PulseState.options).toEqual(["waiting", "on", "off"]);
});

it("the company's switch starts off and only a boolean changes it", () => {
  expect(DEFAULT_BOT_POLICY.pulseEnabled).toBe(false);
  expect(UpdateBotPolicyRequest.parse({ pulseEnabled: true })).toEqual({ pulseEnabled: true });
  expect(UpdateBotPolicyRequest.safeParse({ pulseEnabled: "on" }).success).toBe(false);
});
