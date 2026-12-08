/**
 * Phase 07.20 (D-20, PD-01, PD-03): property tests for the pure clock derivation in `@ocw/contracts`. Every device's
 * taps reduce to one state and total for the day, so the derivation must not depend on the order rows arrive in, must
 * never count more time than the day spans, and must never throw on any sequence (an invalid tap is ignored and
 * flagged). They live in apps/api because fast-check is already a devDependency of @ocw/api; no package is installed.
 */
import {
  addDays,
  allowedClockActions,
  deriveDay,
  type HrClockStatus,
  type HrTimeEventFact,
  HrTimeEventKind,
  isoWeekday,
  nextClockStatus,
} from "@ocw/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const DAY_START = Date.parse("2026-12-07T00:00:00Z");
const instant = (second: number) => new Date(DAY_START + second * 1000).toISOString();

/** Up to 30 events of any kind within one day; void markers name another event of the list or nothing. */
const eventsArb: fc.Arbitrary<HrTimeEventFact[]> = fc
  .array(
    fc.record({
      kind: fc.constantFrom(...HrTimeEventKind.options),
      second: fc.integer({ min: 0, max: 86_399 }),
      target: fc.option(fc.nat({ max: 29 }), { nil: null }),
    }),
    { maxLength: 30 },
  )
  .map((rows) =>
    rows.map((row, i) => ({
      id: uuid(i + 1),
      kind: row.kind,
      at: instant(row.second),
      breakType: row.kind === "break_start" ? "Break" : null,
      voids: row.kind === "void" && row.target !== null ? uuid((row.target % rows.length) + 1) : null,
    })),
  );

/** A valid walk of the state machine: each tap is one the current state allows, at increasing instants. */
const walkArb = fc
  .array(fc.record({ pick: fc.nat({ max: 1 }), gap: fc.integer({ min: 0, max: 3_600 }) }), { maxLength: 30 })
  .map((steps) => {
    let status: HrClockStatus = "off";
    let second = 0;
    const events: HrTimeEventFact[] = [];
    steps.forEach((step, i) => {
      const allowed = allowedClockActions(status);
      const action = allowed[step.pick % allowed.length]!;
      second = Math.min(86_399, second + step.gap);
      events.push({
        id: uuid(i + 1),
        kind: action,
        at: instant(second),
        breakType: action === "break_start" ? "Break" : null,
        voids: null,
      });
      status = nextClockStatus(status, action) ?? status;
    });
    return { events, status };
  });

function span(events: readonly HrTimeEventFact[]): number {
  const times = events.filter((e) => e.kind !== "void").map((e) => Date.parse(e.at));
  return times.length ? (Math.max(...times) - Math.min(...times)) / 1000 : 0;
}

describe("HR time derivation properties", () => {
  it("never throws on arbitrary event sequences", () => {
    fc.assert(
      fc.property(
        eventsArb,
        fc.option(fc.integer({ min: 0, max: 172_800 }), { nil: undefined }),
        (events, now) => {
          const out = deriveDay(events, now === undefined ? {} : { now: instant(now) });
          expect(out.workedSeconds).toBeGreaterThanOrEqual(0);
          expect(out.breakSeconds).toBeGreaterThanOrEqual(0);
          expect(out.longestBreakSeconds).toBeLessThanOrEqual(out.breakSeconds);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("gives the same result for any shuffle of the same events", () => {
    fc.assert(
      fc.property(
        eventsArb.chain((events) =>
          fc.tuple(fc.constant(events), fc.shuffledSubarray(events, { minLength: events.length })),
        ),
        ([events, shuffled]) => {
          expect(deriveDay(shuffled)).toEqual(deriveDay(events));
        },
      ),
      { numRuns: 300 },
    );
  });

  it("counts worked plus break time within the span from the first to the last event", () => {
    fc.assert(
      fc.property(eventsArb, (events) => {
        const out = deriveDay(events);
        expect(out.workedSeconds + out.breakSeconds).toBeLessThanOrEqual(span(events));
      }),
      { numRuns: 300 },
    );
  });

  it("is closed exactly when the last valid event is a clock-out", () => {
    fc.assert(
      fc.property(walkArb, ({ events, status }) => {
        const out = deriveDay(events);
        expect(out.invalid).toBe(false);
        expect(out.status).toBe(status);
        expect(out.closed).toBe(events.at(-1)?.kind === "clock_out");
        expect(out.sessions).toBe(events.filter((e) => e.kind === "clock_in").length);
      }),
      { numRuns: 300 },
    );
  });

  it("knows the ISO weekday of every date 1970-2100 as Date.UTC does (D-23)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 47_846 }), (offset) => {
        const date = addDays("1970-01-01", offset);
        const [y, m, d] = date.split("-").map(Number) as [number, number, number];
        const js = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
        expect(isoWeekday(date)).toBe(js === 0 ? 7 : js);
      }),
      { numRuns: 1000 },
    );
  });
});
