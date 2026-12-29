// ADR-0162: the release's mark for a required update, and when the app may restart for it.
import { describe, expect, it } from "vitest";
import {
  isRequiredUpdate,
  REQUIRED_GRACE_MS,
  REQUIRED_NOTICE_MS,
  REQUIRED_POSTPONE_MS,
  REQUIRED_POSTPONES,
  RequiredSchedule,
} from "./required-update";

describe("the release's mark", () => {
  const required = (mark: unknown, current = "0.7.7", offered = "0.8.0") =>
    isRequiredUpdate({ version: offered, ocwRequiredBelow: mark }, current);

  it("requires the update for every version older than the floor, whichever release carries it", () => {
    expect(required("0.8.0")).toBe(true);
    expect(required("0.7.8")).toBe(true);
    expect(required("0.7.8", "0.7.8")).toBe(false);
    expect(required("0.7.8", "0.7.9")).toBe(false);
    expect(required("0.7.8", "0.7.8-staging.3", "0.7.8")).toBe(true);
    expect(required("0.7.8-staging.4", "0.7.8-staging.3", "0.7.8-staging.5")).toBe(true);
  });

  it("no mark, or one it cannot read, is an ordinary update", () => {
    for (const mark of [undefined, null, "", true, 1, "0.8", "v0.8.0", "0.8.0-rc.1", "latest", ["0.8.0"], {}])
      expect(required(mark)).toBe(false);
    expect(isRequiredUpdate(null, "0.7.7")).toBe(false);
    expect(isRequiredUpdate("0.8.0", "0.7.7")).toBe(false);
  });

  it("ignores a floor above the offered version: the update would never satisfy it", () => {
    expect(required("0.9.0")).toBe(false);
  });
});

describe("RequiredSchedule", () => {
  const start = 1_000_000;

  it("gives notice first and is due only when the countdown ends with nothing running", () => {
    const s = new RequiredSchedule();
    expect(s.view()).toBeNull();
    expect(s.tick(start, 0)).toBe("notify");
    expect(s.view()).toEqual({
      kind: "countdown",
      at: start + REQUIRED_NOTICE_MS,
      canPostpone: true,
    });
    expect(s.tick(start + REQUIRED_NOTICE_MS - 1, 0)).toBeNull();
    expect(s.tick(start + REQUIRED_NOTICE_MS, 0)).toBe("due");
  });

  it("waits for running sessions, then gives a minute of notice again", () => {
    const s = new RequiredSchedule();
    s.tick(start, 2);
    const due = start + REQUIRED_NOTICE_MS;
    expect(s.tick(due, 2)).toBeNull();
    expect(s.view()).toEqual({ kind: "waiting", waitingFor: "sessions", running: 2, canPostpone: true });
    expect(s.tick(due + 10, 1)).toBeNull();
    expect(s.view()).toMatchObject({ running: 1 });
    expect(s.tick(due + 20, 0)).toBeNull();
    expect(s.view()).toMatchObject({ kind: "countdown", at: due + 20 + REQUIRED_GRACE_MS });
    expect(s.tick(due + 20 + REQUIRED_GRACE_MS, 0)).toBe("due");
  });

  it("asks again about anything else it waits for, and gives notice once that is over", () => {
    const s = new RequiredSchedule();
    s.tick(start, 0);
    const due = start + REQUIRED_NOTICE_MS;
    expect(s.tick(due, 0)).toBe("due");
    s.wait("unsent");
    expect(s.view()).toMatchObject({ kind: "waiting", waitingFor: "unsent" });
    expect(s.tick(due + 10, 0)).toBe("due");
    expect(s.clear(due + 10)).toBe(true);
    expect(s.view()).toMatchObject({ kind: "countdown", at: due + 10 + REQUIRED_GRACE_MS });
    expect(s.clear(due + 10)).toBe(false);
  });

  it("can be postponed a few times, each with its own notice, and then no more", () => {
    const s = new RequiredSchedule();
    let now = start;
    expect(s.postpone(now)).toBe(false);
    for (let i = 0; i < REQUIRED_POSTPONES; i++) {
      expect(s.tick(now, 0)).toBe("notify");
      expect(s.view()).toMatchObject({ canPostpone: true });
      expect(s.postpone(now)).toBe(true);
      expect(s.view()).toEqual({ kind: "postponed", at: now + REQUIRED_POSTPONE_MS });
      expect(s.postpone(now)).toBe(false);
      expect(s.tick(now + REQUIRED_POSTPONE_MS - REQUIRED_NOTICE_MS - 1, 0)).toBeNull();
      now += REQUIRED_POSTPONE_MS - REQUIRED_NOTICE_MS;
    }
    expect(s.tick(now, 0)).toBe("notify");
    expect(s.view()).toMatchObject({ kind: "countdown", canPostpone: false });
    expect(s.postpone(now)).toBe(false);
  });

  it("after a sleep the notice starts over, never a restart on wake; a postponement and its count stay", () => {
    const s = new RequiredSchedule();
    s.tick(start, 0);
    s.interrupt();
    expect(s.tick(start + 10 * REQUIRED_NOTICE_MS, 0)).toBe("notify");
    s.postpone(start);
    s.interrupt();
    expect(s.view()).toMatchObject({ kind: "postponed" });
    const wake = start + 5 * REQUIRED_POSTPONE_MS;
    expect(s.tick(wake, 0)).toBe("notify");
    expect(s.view()).toMatchObject({ kind: "countdown", at: wake + REQUIRED_NOTICE_MS });
  });
});
