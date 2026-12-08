import type { HrMyTime, HrTimeCorrection, HrTimeDayView, HrTimeEvent } from "@ocw/contracts";

/**
 * 07.20-11: shared fixtures of My time, the day sheet and the correction dialog (week of Mon 30 Nov 2026, today Fri 4
 * Dec, the person in Europe/Madrid). Sample names only.
 */

export const TID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const ZONE = "Europe/Madrid";

export const timeEvent = (e: Partial<HrTimeEvent>): HrTimeEvent => ({
  id: TID(100),
  kind: "clock_in",
  at: "2026-11-30T08:02:00.000Z",
  localDate: "2026-11-30",
  breakType: null,
  source: "sidebar",
  voids: null,
  voided: false,
  correctionId: null,
  ...e,
});

export const correction = (c: Partial<HrTimeCorrection>): HrTimeCorrection => ({
  id: TID(200),
  personId: TID(1),
  date: "2026-11-30",
  before: {
    state: "open",
    firstIn: "09:02",
    lastOut: null,
    workedMinutes: 0,
    breakMinutes: 0,
    events: [{ id: TID(101), kind: "clock_in", time: "09:02", nextDay: false }],
  },
  after: {
    state: "closed",
    firstIn: "09:02",
    lastOut: "18:00",
    workedMinutes: 538,
    breakMinutes: 0,
    events: [
      { id: TID(101), kind: "clock_in", time: "09:02", nextDay: false },
      { id: TID(102), kind: "clock_out", time: "18:00", nextDay: false },
    ],
  },
  change: { add: [{ kind: "clock_out", time: "18:00", nextDay: false }], voidIds: [] },
  reason: "Forgot to clock out",
  via: "panel",
  tainted: false,
  status: "applied",
  step: null,
  requestedBy: { userId: TID(2), agentId: null, label: "Ana Ruiz" },
  decidedBy: null,
  decidedAt: null,
  approvalId: null,
  createdAt: "2026-12-01T08:15:00.000Z",
  ...c,
});

export const myTime: HrMyTime = {
  personId: TID(1),
  timeZone: ZONE,
  today: {
    date: "2026-12-04",
    state: "open",
    firstIn: "09:02",
    lastOut: null,
    workedMinutes: 252,
    breakMinutes: 30,
    events: [{ id: TID(110), kind: "clock_in", time: "09:02", nextDay: false }],
  },
  week: {
    start: "2026-11-30",
    days: [
      {
        date: "2026-11-30",
        workedMinutes: 180,
        closed: false,
        open: true,
        scheduled: true,
        expectedMinutes: 480,
      },
      {
        date: "2026-12-01",
        workedMinutes: 480,
        closed: true,
        open: false,
        scheduled: true,
        expectedMinutes: 480,
      },
      {
        date: "2026-12-02",
        workedMinutes: 538,
        closed: true,
        open: false,
        scheduled: true,
        expectedMinutes: 480,
      },
      {
        date: "2026-12-03",
        workedMinutes: 480,
        closed: true,
        open: false,
        scheduled: true,
        expectedMinutes: 480,
      },
      {
        date: "2026-12-04",
        workedMinutes: 252,
        closed: false,
        open: true,
        scheduled: true,
        expectedMinutes: 480,
      },
      {
        date: "2026-12-05",
        workedMinutes: 0,
        closed: false,
        open: false,
        scheduled: false,
        expectedMinutes: 0,
      },
      {
        date: "2026-12-06",
        workedMinutes: 0,
        closed: false,
        open: false,
        scheduled: false,
        expectedMinutes: 0,
      },
    ],
    workedMinutes: 1930,
    expectedMinutes: 2400,
  },
  unclosed: ["2026-11-30"],
  recent: [
    timeEvent({ id: TID(110), at: "2026-12-04T08:02:00.000Z", localDate: "2026-12-04" }),
    timeEvent({
      id: TID(111),
      kind: "clock_out",
      at: "2026-12-01T17:00:00.000Z",
      localDate: "2026-12-01",
      source: "correction",
      correctionId: TID(201),
    }),
  ],
  pending: [
    correction({
      id: TID(202),
      date: "2026-12-02",
      status: "pending",
      step: "manager",
      approvalId: TID(300),
      change: { add: [{ kind: "clock_in", time: "08:30", nextDay: false }], voidIds: [TID(120)] },
      before: {
        state: "closed",
        firstIn: "08:50",
        lastOut: "18:00",
        workedMinutes: 538,
        breakMinutes: 0,
        events: [
          { id: TID(120), kind: "clock_in", time: "08:50", nextDay: false },
          { id: TID(121), kind: "clock_out", time: "18:00", nextDay: false },
        ],
      },
      reason: "Started earlier, the laptop was off",
    }),
  ],
};

/** Mon 30 Nov: a first tap replaced, the clock-in and a clock-out added by a correction. */
export const dayView: HrTimeDayView = {
  personId: TID(1),
  displayName: "Ana Ruiz",
  date: "2026-11-30",
  timeZone: ZONE,
  punches: [
    timeEvent({ id: TID(99), at: "2026-11-30T07:40:00.000Z", voided: true }),
    timeEvent({ id: TID(101), at: "2026-11-30T08:02:00.000Z" }),
    timeEvent({
      id: TID(102),
      kind: "clock_out",
      at: "2026-11-30T17:00:00.000Z",
      source: "correction",
      correctionId: TID(200),
    }),
  ],
  summary: {
    state: "closed",
    firstIn: "09:02",
    lastOut: "18:00",
    workedMinutes: 538,
    breakMinutes: 0,
    events: [
      { id: TID(101), kind: "clock_in", time: "09:02", nextDay: false },
      { id: TID(102), kind: "clock_out", time: "18:00", nextDay: false },
    ],
  },
  corrections: [correction({})],
  canCorrect: true,
  needsManager: false,
};
