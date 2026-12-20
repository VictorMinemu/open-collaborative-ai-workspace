import { PULSE_DEFAULTS } from "@ocw/contracts";
import { expect, it } from "vitest";
import { advancePulse, inPulseWindow, nextPulse, pulseAdmission, pulseInstants } from "./pulse-window";

const day = { ...PULSE_DEFAULTS, timeZone: "Europe/Madrid" };
it("uses a half-open local day, including overnight spill into an unselected weekday", () => {
  const overnight = { ...day, start: "22:30", end: "02:30", days: [5] };
  expect(inPulseWindow(day, new Date("2026-03-23T08:00:00Z"))).toBe(true);
  expect(inPulseWindow(day, new Date("2026-03-23T16:00:00Z"))).toBe(false);
  expect(inPulseWindow(overnight, new Date("2026-03-20T21:30Z"))).toBe(true);
  expect(inPulseWindow(overnight, new Date("2026-03-21T00:00Z"))).toBe(true);
  expect(inPulseWindow(overnight, new Date("2026-03-21T01:30Z"))).toBe(false);
  expect(nextPulse(overnight, new Date("2026-03-20T23:31Z")).toISOString()).toBe("2026-03-21T00:30:00.000Z");
  expect(() => nextPulse({ ...day, timeZone: "Somewhere/Invalid" }, new Date())).toThrow();
});
it("never leaves the approved window to compensate for a gap, and does not repeat a wall slot", () => {
  const sundays = { ...day, start: "02:30", end: "03:00", days: [0] };
  expect(nextPulse(sundays, new Date("2026-03-28T00:00Z")).toISOString()).toBe("2026-04-05T00:30:00.000Z");
  expect(nextPulse({ ...sundays, end: "03:30" }, new Date("2026-03-28T00:00Z")).toISOString()).toBe(
    "2026-03-29T01:00:00.000Z",
  );
  expect(pulseInstants(sundays, new Date("2026-10-24T00:00Z"))).toEqual([
    "2026-10-25T00:30:00.000Z",
    "2026-11-01T01:30:00.000Z",
  ]);
  expect(pulseAdmission(sundays, new Date("2026-10-25T01:30Z"), new Date("2026-10-25T01:31Z"))).toBe(false);
});
it("advances from the scheduled slot but skips a stale backlog and rechecks actual hours", () => {
  const s = { ...day, timeZone: "America/Bogota", intervalMinutes: 45 };
  const at = new Date("2026-03-23T14:00:00Z");
  expect(pulseInstants(s, new Date("2026-03-23T13:00Z"))).toEqual([
    at.toISOString(),
    "2026-03-23T14:45:00.000Z",
  ]);
  expect(pulseAdmission(s, at, new Date("2026-03-23T14:43Z"))).toBe(true);
  expect(pulseAdmission(s, at, new Date("2026-03-23T22:00Z"))).toBe(false);
  expect(advancePulse({ settings: s }, at, new Date("2026-03-30T14:05Z"))).toEqual({
    slot: "2026-03-23T09:00",
    next: new Date("2026-03-30T14:45Z"),
    skip: "outside_hours",
  });
  expect(nextPulse(s, new Date("2026-03-27T21:59Z")).toISOString()).toBe("2026-03-30T14:00:00.000Z");
});
