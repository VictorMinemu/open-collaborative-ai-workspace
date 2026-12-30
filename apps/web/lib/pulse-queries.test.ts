import { expect, it } from "vitest";
import { preview, pulse, settings } from "@/components/agent/background/test-pulse";
import {
  disablePulse,
  pulseConfirm,
  pulseDraft,
  pulseInput,
  pulseProblem,
  usualPulse,
} from "./pulse-queries";

it("uses exact USD and binds retry identity to the reviewed settings and two versions", () => {
  expect(pulseInput(1)).toBe("0.000001");
  expect(pulseInput(999999999)).toBe("999.999999");
  expect(pulseInput(Number.MAX_SAFE_INTEGER)).toBe("9007199254.740991");
  expect(pulseDraft(settings, "0.000001", pulse, true)?.settings.dailyMicros).toBe(1);
  for (const invalid of ["1.0000001", "1e2", "$1", "-0.01", "3,000", ""])
    expect(pulseDraft(settings, invalid, pulse, true)).toBeNull();
  expect(pulseDraft(settings, "1", pulse, false)).toBeNull();
  expect(pulseDraft({ ...settings, end: settings.start }, "1", pulse, true)).toBeNull();
  const draft = pulseDraft(settings, "1", pulse, true)!;
  const input = pulseConfirm(preview, draft);
  expect(input).toMatchObject({
    action: "enable",
    expectedVersion: 0,
    expectedLimitVersion: 2,
    actionHash: preview.actionHash,
  });
  expect(pulseConfirm(preview, draft, input)).toEqual(input);
  expect(() => pulseConfirm(preview, { ...draft, expectedLimitVersion: 3 })).toThrow();
  expect(() =>
    pulseConfirm(preview, { ...draft, settings: { ...draft.settings, start: "21:00" } }),
  ).toThrow();
  expect(pulseProblem(409)).toContain("changed");
  const off = disablePulse({ ...pulse, enabled: true, version: 3 });
  expect(off).toMatchObject({ action: "disable", expectedVersion: 3 });
  expect(disablePulse({ ...pulse, enabled: true, version: 3 }, off)).toEqual(off);
});

it("turns on in one tap with the last hours or the usual ones, never once money can be spent", () => {
  expect(usualPulse(pulse, "Europe/Madrid")).toEqual({
    expectedVersion: 0,
    expectedLimitVersion: 2,
    settings: {
      days: [1, 2, 3, 4, 5],
      start: "09:00",
      end: "17:00",
      intervalMinutes: 60,
      dailyMicros: 0,
      timeZone: "Europe/Madrid",
    },
  });
  const before = { ...settings, dailyMicros: 0 };
  expect(usualPulse({ ...pulse, settings: before }, "Europe/Madrid")?.settings).toEqual(before);
  expect(usualPulse({ ...pulse, balance: { ...pulse.balance, dailyMicros: 1 } }, "Europe/Madrid")).toBeNull();
  expect(usualPulse(pulse, "Mars/Olympus")).toBeNull();
});
