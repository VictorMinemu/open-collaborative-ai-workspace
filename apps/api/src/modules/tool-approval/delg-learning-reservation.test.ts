import { expect, it } from "vitest";
import { adaptiveDeadline, canReserveRead } from "./adaptive-reservation";

const now = 1700010000000;
const state = {
  now,
  mode: "active" as const,
  eligible: true,
  expires: now + 1000000,
  activeSigner: true,
  remaining: 1,
  unresolved: false,
  matching: true,
  inTurn: true,
  offered: true,
};
it("makes all authority facts a conjunction, including the action's existing turn offer", () => {
  expect(canReserveRead(state)).toBe(true);
  for (const edit of [
    { mode: "learning" as const },
    { mode: "held" as const },
    { eligible: false },
    { inTurn: false },
    { remaining: 0 },
    { offered: false },
    { activeSigner: false },
    { matching: false },
    { expires: now },
    { unresolved: true },
    { expires: NaN },
  ]) {
    expect(canReserveRead({ ...state, ...edit })).toBe(false);
  }
});
it("expires by the earlier of the operator decision, adapter budget and the sixty second limit", () => {
  expect(adaptiveDeadline(now, now + 40000, 30000)).toBe(now + 30000);
  expect(adaptiveDeadline(now, now + 500, 30000)).toBe(now + 500);
  expect(adaptiveDeadline(now, now + 300000, 90000)).toBe(now + 60000);
  for (const n of [0, -1, NaN, Infinity]) expect(adaptiveDeadline(now, now + 30000, n)).toBeNull();
});
