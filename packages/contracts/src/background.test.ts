import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PulseConfirmation,
  PulseSettings,
  parsePulseUsd,
  ROUTINE_TEMPLATES,
  RoutineEnrollment,
} from "./background";

const settings = {
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "17:00",
  intervalMinutes: 60,
  timeZone: "America/Bogota",
  dailyMicros: 0,
};
const confirm = {
  action: "enable",
  requestId: randomUUID(),
  settings,
  expectedVersion: 0,
  expectedLimitVersion: 2,
  actionHash: "a".repeat(64),
};
describe("Pulse confirmation", () => {
  it("requires both revisions, explicit consent and an exact ceiling", () => {
    expect(PulseConfirmation.parse(confirm)).toEqual(confirm);
    expect(PulseConfirmation.safeParse({ ...confirm, expectedLimitVersion: undefined }).success).toBe(false);
    expect(PulseConfirmation.safeParse({ ...confirm, ownerId: randomUUID() }).success).toBe(false);
    expect(PulseConfirmation.safeParse({ ...confirm, action: "preview" }).success).toBe(false);
    expect(
      PulseConfirmation.safeParse({ action: "disable", requestId: randomUUID(), expectedVersion: 1 }).success,
    ).toBe(true);
    expect(PulseSettings.safeParse({ ...settings, start: "22:30", end: "02:30" }).success).toBe(true);
  });
  it.each([
    { days: [] },
    { days: [2, 2] },
    { days: [-1] },
    { intervalMinutes: 0 },
    { intervalMinutes: 4.5 },
    { end: "09:00" },
    { timeZone: "invalid/zone" },
    { timeZone: undefined },
    { dailyMicros: -1 },
    { dailyMicros: Number.MAX_SAFE_INTEGER + 1 },
    { dailyMicros: 0.5 },
  ])("refuses invalid settings %o", (patch) => {
    expect(PulseSettings.safeParse({ ...settings, ...patch }).success).toBe(false);
  });
  it("preserves exact decimal USD without floating point rounding", () => {
    expect(parsePulseUsd("0.000001")).toBe(1);
    expect(parsePulseUsd("1.202004")).toBe(1202004);
    for (const value of ["", "0.0000001", "Infinity", "1e4", "-1", "1,20", "9999999999999999"])
      expect(parsePulseUsd(value)).toBeNull();
  });
});
it("each of three reviewable routines has a private destination and cannot assign rights", () => {
  expect(ROUTINE_TEMPLATES.map((t) => t.id)).toEqual(["morning", "monday", "ideas"]);
  for (const template of ROUTINE_TEMPLATES) {
    const draft = {
      instructions: template.instructions,
      cron: template.cron,
      timeZone: "Europe/Madrid",
      model: null,
      requestId: randomUUID(),
    };
    expect(RoutineEnrollment.parse(draft)).toEqual(draft);
    expect(
      RoutineEnrollment.safeParse({ ...draft, delivery: "same", sourceScope: "memory", notifyDone: true })
        .success,
    ).toBe(true);
    expect(
      RoutineEnrollment.safeParse({
        ...draft,
        delivery: "same",
        model: { provider: "mock", modelId: "mock-1" },
      }).success,
    ).toBe(false);
    expect(RoutineEnrollment.safeParse({ ...draft, sourceScope: "mailbox" }).success).toBe(false);
    for (const name of ["preapprovedTools", "target", "userId", "autoApprove", "webhookSecret", "templateId"])
      expect(RoutineEnrollment.safeParse({ ...draft, [name]: ["tool"] }).success).toBe(false);
  }
});
