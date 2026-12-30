import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { PULSE_PLAN_DEFAULTS } from "./pulse";
import { ChangeMyPulse, MyPulseView } from "./pulse-page";
import { AgentChannelPulseReport } from "./pulse-wake";

const { wakesPerDay: _, ...hours } = { ...PULSE_PLAN_DEFAULTS, timeZone: "Europe/Madrid" };

it("takes one press at a time, over the version on the screen", () => {
  const ok = (change: object) => ChangeMyPulse.safeParse({ version: 1, change }).success;
  expect(ok({ kind: "on" })).toBe(true);
  expect(ok({ kind: "hours", ...hours })).toBe(true);
  expect(ok({ kind: "pause", until: "2027-01-06" })).toBe(true);
  expect(ok({ kind: "pause", until: null })).toBe(true);
  expect(ok({ kind: "close", matterId: randomUUID(), as: "dropped" })).toBe(true);
  // How often it thinks is the platform's, and half a form is no answer.
  expect(ok({ kind: "hours", ...hours, wakesPerDay: 12 })).toBe(false);
  expect(ok({ kind: "hours", days: [1] })).toBe(false);
  expect(ok({ kind: "on", until: null })).toBe(false);
  expect(ChangeMyPulse.safeParse({ change: { kind: "on" } }).success).toBe(false);
});

it("still opens on an older app when the API says more", () => {
  expect(MyPulseView.parse({ missing: "time_zone", pulse: null, later: true })).toEqual({
    missing: "time_zone",
    pulse: null,
  });
});

it("a report that somebody does not want to be written to carries no message", () => {
  const report = (more: object) =>
    AgentChannelPulseReport.safeParse({ eventId: randomUUID(), agentId: randomUUID(), ...more });
  expect(report({}).data?.unwanted).toBe(false);
  expect(report({ unwanted: true }).success).toBe(true);
  expect(report({ unwanted: true, message: "Hi", about: [{ key: "introduction" }] }).success).toBe(false);
});
