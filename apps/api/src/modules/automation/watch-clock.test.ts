import type { AutomationWatch, CronSchedule } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { localWallTime, nextInstant } from "./schedule";
import { isSummaryRun, nextFire, nextFireLate, watchRunsPerDay } from "./watch-clock";

const zone = "Europe/Madrid";
const hourly: CronSchedule = { kind: "cron", cron: "0 * * * 1-5", timeZone: zone };
const watch = (w: Partial<AutomationWatch> = {}): AutomationWatch => ({
  quiet: { from: "20:00", to: "08:00" },
  alertsPerDay: 5,
  summaryAt: "08:30",
  ...w,
});
/** The local wall times of the next `n` runs. */
const runs = (s: CronSchedule, w: AutomationWatch | null, from: string, n: number) => {
  const out: string[] = [];
  let at = nextFire(s, w, new Date(from));
  while (at && out.length < n) {
    out.push(localWallTime(at, zone));
    at = nextFire(s, w, at);
  }
  return out;
};

describe("when a watch runs (ADR-0157)", () => {
  it("skips quiet hours, adds the summary, and keeps the schedule's days", () => {
    // Friday 15 January 2027, 18:30 in Madrid.
    expect(runs(hourly, watch(), "2027-01-15T17:30:00Z", 4)).toEqual([
      "2027-01-15T19:00",
      "2027-01-18T08:00",
      "2027-01-18T08:30",
      "2027-01-18T09:00",
    ]);
  });

  it("without alerts it runs for the summary only, quiet hours or not", () => {
    const only = watch({ alertsPerDay: 0, summaryAt: "07:00" });
    expect(runs(hourly, only, "2027-01-15T17:30:00Z", 2)).toEqual(["2027-01-18T07:00", "2027-01-19T07:00"]);
  });

  it("one run when a check and the summary fall together", () => {
    const s: CronSchedule = { ...hourly, cron: "0 8,9 * * *" };
    expect(runs(s, watch({ summaryAt: "08:00" }), "2027-01-15T00:00:00Z", 2)).toEqual([
      "2027-01-15T08:00",
      "2027-01-15T09:00",
    ]);
  });

  it("never runs when every check is quiet and there is no summary", () => {
    const s: CronSchedule = { ...hourly, cron: "0 3 * * *" };
    expect(nextFire(s, watch({ summaryAt: null }), new Date("2027-01-15T00:00:00Z"))).toBeNull();
  });

  it("stops at the end date, and an ordinary schedule is untouched", () => {
    const ending: CronSchedule = { ...hourly, endsOn: "2027-01-15" };
    expect(runs(ending, watch(), "2027-01-15T17:30:00Z", 5)).toEqual(["2027-01-15T19:00"]);
    const from = new Date("2027-01-15T17:30:00Z");
    expect(nextFire(hourly, null, from)).toEqual(nextInstant(hourly, from));
  });

  it("knows the summary run, also on the day the clocks change", () => {
    const s: CronSchedule = { ...hourly, cron: "0 * * * *" };
    const w = watch({ quiet: null, summaryAt: "02:30" });
    // 28 March 2027: 02:30 does not exist in Madrid.
    const summaries: string[] = [];
    let at = nextFire(s, w, new Date("2027-03-27T12:00:00Z"));
    for (let i = 0; i < 48 && at; i++) {
      if (isSummaryRun(s, w, at)) summaries.push(localWallTime(at, zone).slice(0, 10));
      at = nextFire(s, w, at);
    }
    expect(summaries).toEqual(["2027-03-28", "2027-03-29"]);
  });

  it("a late run never steps over a summary the server was down for", () => {
    const late = (w: AutomationWatch | null, due: string, now: string) => {
      const next = nextFireLate(hourly, w, new Date(due), new Date(now));
      return next && localWallTime(next, zone);
    };
    const w = watch({ quiet: null, summaryAt: "12:30" });
    // Friday 15 January 2027. Down from 11:59 to 12:35: the 12:00 check is running late, the summary comes next.
    expect(late(w, "2027-01-15T11:00:00Z", "2027-01-15T11:35:00Z")).toBe("2027-01-15T12:30");
    expect(late(w, "2027-01-15T11:30:00Z", "2027-01-15T11:35:00Z")).toBe("2027-01-15T13:00");
    expect(late(w, "2027-01-15T11:00:00Z", "2027-01-15T11:10:00Z")).toBe("2027-01-15T12:30");
    // Down since Tuesday: only the last summary, never one a day.
    expect(late(w, "2027-01-12T11:00:00Z", "2027-01-15T11:35:00Z")).toBe("2027-01-15T12:30");
    expect(late(null, "2027-01-15T11:00:00Z", "2027-01-15T12:35:00Z")).toBe("2027-01-15T14:00");
  });

  it("Run now checks, or writes the summary when that is all it does", () => {
    expect(isSummaryRun(hourly, watch(), null)).toBe(false);
    expect(isSummaryRun(hourly, watch({ alertsPerDay: 0 }), null)).toBe(true);
  });

  it("counts the busiest day", () => {
    expect(watchRunsPerDay(hourly, watch(), new Date("2027-01-15T17:30:00Z"))).toBe(13);
    expect(watchRunsPerDay(hourly, watch({ alertsPerDay: 0 }), new Date("2027-01-15T17:30:00Z"))).toBe(1);
  });
});
