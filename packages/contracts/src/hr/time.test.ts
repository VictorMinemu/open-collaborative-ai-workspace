import { describe, expect, it } from "vitest";
import {
  allowedClockActions,
  deriveDay,
  formatMinutes,
  HR_OPEN_SESSION_MAX_HOURS,
  HR_TIME_DEFAULTS,
  HrClockRequest,
  HrClockView,
  type HrTimeEventFact,
  nextClockStatus,
  toTimeDay,
} from "./time";

/**
 * 07.20 (D-20, PD-03, PD-04, PD-06): one day of clock taps reduces to one server-derived state and total. Instants are
 * UTC; ids are fixed so equal instants order deterministically.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (time: string, day = "2026-12-07") => `${day}T${time}:00Z`;

const ev = (
  n: number,
  kind: HrTimeEventFact["kind"],
  time: string,
  over: Partial<HrTimeEventFact> = {},
): HrTimeEventFact => ({
  id: id(n),
  kind,
  at: at(time),
  breakType: kind === "break_start" ? "Break" : null,
  voids: null,
  ...over,
});

const DAY: HrTimeEventFact[] = [
  ev(1, "clock_in", "09:02"),
  ev(2, "break_start", "12:00"),
  ev(3, "break_end", "12:30"),
  ev(4, "clock_out", "18:00"),
];

describe("HR time · deriveDay", () => {
  it("derives a closed day with one break, in any input order", () => {
    for (const events of [DAY, [...DAY].reverse(), [DAY[2]!, DAY[0]!, DAY[3]!, DAY[1]!]]) {
      expect(deriveDay(events)).toEqual({
        status: "off",
        since: at("18:00"),
        sessions: 1,
        workedSeconds: 30_480,
        breakSeconds: 1_800,
        longestBreakSeconds: 1_800,
        firstIn: at("09:02"),
        lastOut: at("18:00"),
        closed: true,
        invalid: false,
        openSince: null,
      });
    }
  });

  it("counts an open session to now, else to its last event", () => {
    const open = DAY.slice(0, 3);
    const live = deriveDay(open, { now: at("15:00") });
    expect(live.status).toBe("working");
    expect(live.since).toBe(at("12:30"));
    expect(live.openSince).toBe(at("09:02"));
    expect(live.closed).toBe(false);
    expect(live.lastOut).toBeNull();
    // 09:02 → 12:00 and 12:30 → 15:00
    expect(live.workedSeconds).toBe(2 * 3600 + 58 * 60 + 2 * 3600 + 30 * 60);
    const still = deriveDay(open);
    expect(still.workedSeconds).toBe(2 * 3600 + 58 * 60);
    expect(still.breakSeconds).toBe(1_800);
  });

  it("closes a running break at the clock-out instant", () => {
    const out = deriveDay([
      ev(1, "clock_in", "09:00"),
      ev(2, "break_start", "17:00"),
      ev(3, "clock_out", "17:20"),
    ]);
    expect(out).toMatchObject({
      status: "off",
      closed: true,
      workedSeconds: 8 * 3600,
      breakSeconds: 20 * 60,
      longestBreakSeconds: 20 * 60,
      invalid: false,
    });
  });

  it("ignores an event the state does not allow and flags the day invalid", () => {
    const out = deriveDay([...DAY.slice(0, 1), ev(9, "clock_in", "10:00"), ...DAY.slice(1)]);
    expect(out.invalid).toBe(true);
    expect(out.workedSeconds).toBe(30_480);
    expect(out.sessions).toBe(1);
    expect(deriveDay([ev(1, "break_end", "09:00")])).toMatchObject({
      status: "off",
      invalid: true,
      sessions: 0,
    });
  });

  it("removes a voided event before walking the day", () => {
    const wrongOut = ev(5, "clock_out", "17:00");
    const out = deriveDay([
      ...DAY.slice(0, 3),
      wrongOut,
      ev(6, "void", "19:00", { voids: wrongOut.id }),
      DAY[3]!,
    ]);
    expect(out.invalid).toBe(false);
    expect(out.lastOut).toBe(at("18:00"));
    expect(out.workedSeconds).toBe(30_480);
    // Voiding the only clock_out reopens the day.
    const reopened = deriveDay([...DAY, ev(7, "void", "19:00", { voids: DAY[3]!.id })], { now: at("18:00") });
    expect(reopened).toMatchObject({ status: "working", closed: false, workedSeconds: 30_480 });
  });

  it("orders equal instants by id", () => {
    const a = deriveDay([ev(2, "clock_out", "09:00"), ev(1, "clock_in", "09:00")]);
    expect(a).toMatchObject({ status: "off", closed: true, invalid: false, workedSeconds: 0 });
    const b = deriveDay([ev(1, "clock_out", "09:00"), ev(2, "clock_in", "09:00")]);
    expect(b).toMatchObject({ status: "working", closed: false, invalid: true });
  });

  it("counts two sessions and floors minutes once per day", () => {
    const two = deriveDay([
      ev(1, "clock_in", "09:00"),
      ev(2, "clock_out", "13:00"),
      ev(3, "clock_in", "14:00"),
      ev(4, "clock_out", "18:00"),
    ]);
    expect(two).toMatchObject({ sessions: 2, workedSeconds: 8 * 3600, closed: true, firstIn: at("09:00") });
    const day = deriveDay([
      ev(1, "clock_in", "09:00"),
      { ...ev(2, "clock_out", "17:00"), at: "2026-12-07T17:00:59Z" },
    ]);
    expect(toTimeDay("2026-12-07", day)).toEqual({
      date: "2026-12-07",
      workedMinutes: 480,
      breakMinutes: 0,
      longestBreakMinutes: 0,
      closed: true,
      invalid: false,
    });
  });

  it("answers an empty day without throwing", () => {
    expect(deriveDay([])).toEqual({
      status: "off",
      since: null,
      sessions: 0,
      workedSeconds: 0,
      breakSeconds: 0,
      longestBreakSeconds: 0,
      firstIn: null,
      lastOut: null,
      closed: false,
      invalid: false,
      openSince: null,
    });
  });
});

describe("HR time · transitions and DTOs", () => {
  it("allows only the taps the state permits", () => {
    expect(allowedClockActions("off")).toEqual(["clock_in"]);
    expect(allowedClockActions("working")).toEqual(["break_start", "clock_out"]);
    expect(allowedClockActions("on_break")).toEqual(["break_end", "clock_out"]);
    expect(nextClockStatus("off", "clock_in")).toBe("working");
    expect(nextClockStatus("working", "break_start")).toBe("on_break");
    expect(nextClockStatus("on_break", "break_end")).toBe("working");
    expect(nextClockStatus("on_break", "clock_out")).toBe("off");
    expect(nextClockStatus("off", "break_start")).toBeNull();
    expect(nextClockStatus("working", "clock_in")).toBeNull();
  });

  it("keeps the hub's constants", () => {
    expect(HR_OPEN_SESSION_MAX_HOURS).toBe(16);
    expect(HR_TIME_DEFAULTS).toEqual({
      timeCheckTime: "09:00",
      breakTypes: ["Break", "Meal", "Personal"],
      minWorkedMinutes: 240,
      weeklyDeviationPercent: 15,
      longDayMinutes: 720,
      longBreakMinutes: 120,
    });
  });

  it("formats minutes in words", () => {
    expect(formatMinutes(485)).toBe("8 h 05 min");
    expect(formatMinutes(508)).toBe("8 h 28 min");
    expect(formatMinutes(45)).toBe("45 min");
    expect(formatMinutes(480)).toBe("8 h");
    expect(formatMinutes(0)).toBe("0 min");
  });

  it("parses a tap and refuses anything else", () => {
    const key = "tap_0123456789";
    expect(HrClockRequest.parse({ action: "clock_in", clientKey: key })).toEqual({
      action: "clock_in",
      clientKey: key,
    });
    expect(
      HrClockRequest.safeParse({ action: "break_start", breakType: "Meal", clientKey: key, source: "panel" })
        .success,
    ).toBe(true);
    expect(
      HrClockRequest.safeParse({ action: "clock_in", clientKey: key, clientAt: "2026-12-07T09:00:00Z" })
        .success,
    ).toBe(true);
    expect(HrClockRequest.safeParse({ action: "clock_in", breakType: "Meal", clientKey: key }).success).toBe(
      false,
    );
    expect(HrClockRequest.safeParse({ action: "clock_in", clientKey: "abc" }).success).toBe(false);
    expect(
      HrClockRequest.safeParse({ action: "clock_in", clientKey: key, durationSeconds: 60 }).success,
    ).toBe(false);
    expect(HrClockRequest.safeParse({ action: "clock_in", clientKey: key, source: "agent" }).success).toBe(
      false,
    );
    expect(HrClockRequest.safeParse({ action: "void", clientKey: key }).success).toBe(false);
  });

  it("round-trips an unavailable and an available clock view", () => {
    const off = { available: false, reason: "no_record" };
    expect(HrClockView.parse(off)).toEqual(off);
    const on = {
      available: true,
      reason: null,
      status: "working",
      since: at("09:02"),
      day: {
        date: "2026-12-07",
        workedSeconds: 3600,
        breakSeconds: 0,
        firstIn: at("09:02"),
        lastOut: null,
      },
      serverNow: at("10:02"),
      breakTypes: ["Break"],
      unclosed: { date: "2026-12-04" },
    };
    expect(HrClockView.parse(on)).toEqual(on);
    expect(HrClockView.safeParse({ ...on, extra: 1 }).success).toBe(false);
    expect(HrClockView.safeParse({ available: false, reason: "busy" }).success).toBe(false);
  });
});
