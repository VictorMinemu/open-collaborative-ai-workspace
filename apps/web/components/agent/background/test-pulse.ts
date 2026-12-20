import { PULSE_DEFAULTS, PulsePreview, PulseView } from "@ocw/contracts";
export const settings = {
  ...PULSE_DEFAULTS,
  days: [1, 3, 5],
  timeZone: "America/Bogota",
  start: "22:15",
  end: "06:30",
  dailyMicros: 1000000,
};
export const pulse = PulseView.parse({
  enabled: false,
  version: 0,
  limitVersion: 2,
  settings: null,
  next: [],
  model: { provider: "mock", modelId: "mock-1" },
  balance: {
    dailyMicros: 0,
    reservedMicros: 0,
    spentMicros: 0,
    uncertain: false,
    resetAt: "2026-12-14T00:00:00.000Z",
  },
  lastResult: null,
  lastCheckedAt: null,
  maximumMicros: null,
  otherPulses: 2,
});
export const preview = PulsePreview.parse({
  settings,
  expectedVersion: 0,
  expectedLimitVersion: 2,
  actionHash: "a".repeat(64),
  balance: pulse.balance,
  next: ["2026-12-15T03:15:00.000Z", "2026-12-15T04:15:00.000Z"],
  otherPulses: 2,
  maximumMicros: 4567,
  model: pulse.model,
});
