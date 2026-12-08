/**
 * Phase 07.20 (D-29, PD-01, PD-14, PD-15): property tests for the pure absence arithmetic in `@ocw/contracts`. The
 * API, the engine, the agent and the panel all count days and balances with these functions, so the identities must
 * hold for every policy, year and range: the balance adds up, monthly accrual never goes backwards, carry never passes
 * its cap and every count is a whole number of half days. They live in apps/api because fast-check is already a
 * devDependency of @ocw/api (PD-01: no package is installed). Bounded: years 2020-2040, allowances 0-730 halves.
 */
import {
  absenceBalance,
  absenceUnits,
  absenceWorkingDays,
  addDays,
  entitlementHalves,
  HR_ABSENCE_MAX_SPAN_DAYS,
  HrBalance,
  spanDays,
} from "@ocw/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const EPOCH = "2020-01-01";
/** 2020-01-01 … 2040-12-31. */
const dateArb = fc.integer({ min: 0, max: 7670 }).map((n) => addDays(EPOCH, n));
const halvesArb = fc.integer({ min: 0, max: 730 });
const capArb = fc.option(halvesArb, { nil: null });
const monthArb = fc.integer({ min: 1, max: 12 });
const yearArb = fc.integer({ min: 2020, max: 2039 });
const employmentArb = fc.record({
  startDate: fc.option(dateArb, { nil: null }),
  endDate: fc.option(dateArb, { nil: null }),
});
const workDaysArb = fc
  .subarray([1, 2, 3, 4, 5, 6, 7], { minLength: 1 })
  .map((days) => [...days].sort((a, b) => a - b));

const policyArb = fc.record({
  daysPerYearHalves: halvesArb,
  accrual: fc.constantFrom("upfront" as const, "monthly" as const),
  carryOverCapHalves: capArb,
  yearStartMonth: monthArb,
});

describe("absenceBalance properties (PD-14)", () => {
  it("remaining = entitlement + carry − approved and after = remaining − requested; carry ≤ cap; whole halves", () => {
    fc.assert(
      fc.property(
        policyArb,
        yearArb,
        dateArb,
        employmentArb,
        halvesArb,
        halvesArb,
        halvesArb,
        (policy, year, asOf, employment, approved, requested, previous) => {
          const balance = absenceBalance({
            typeKey: "vacation",
            year,
            asOf,
            policy,
            employment,
            approvedHalves: approved,
            requestedHalves: requested,
            previousApprovedHalves: previous,
          });
          expect(HrBalance.parse(balance)).toEqual(balance);
          if (!balance.set) throw new Error("a set policy must give a set balance");
          expect(balance.remainingHalves).toBe(balance.entitlementHalves + balance.carryHalves - approved);
          expect(balance.afterRequestedHalves).toBe(balance.remainingHalves - requested);
          if (policy.carryOverCapHalves !== null) {
            expect(balance.carryHalves).toBeLessThanOrEqual(policy.carryOverCapHalves);
          }
          expect(balance.carryHalves).toBeGreaterThanOrEqual(0);
          expect(balance.entitlementHalves).toBeLessThanOrEqual(policy.daysPerYearHalves);
          for (const value of [balance.entitlementHalves, balance.carryHalves, balance.remainingHalves]) {
            expect(Number.isInteger(value)).toBe(true);
          }
        },
      ),
    );
  });

  it("an unset allowance stays unset whatever else is given (D-41)", () => {
    fc.assert(
      fc.property(
        policyArb,
        yearArb,
        dateArb,
        halvesArb,
        halvesArb,
        (policy, year, asOf, approved, requested) => {
          const balance = absenceBalance({
            typeKey: "vacation",
            year,
            asOf,
            policy: { ...policy, daysPerYearHalves: null },
            employment: { startDate: null, endDate: null },
            approvedHalves: approved,
            requestedHalves: requested,
            previousApprovedHalves: 0,
          });
          expect(balance).toMatchObject({ set: false, entitlementHalves: null, remainingHalves: null });
        },
      ),
    );
  });
});

describe("entitlementHalves properties (PD-14)", () => {
  it("monthly accrual is monotone in asOf and never passes the upfront amount", () => {
    fc.assert(
      fc.property(
        halvesArb,
        monthArb,
        yearArb,
        employmentArb,
        dateArb,
        dateArb,
        (perYear, startMonth, year, employment, a, b) => {
          const [early, late] = a <= b ? [a, b] : [b, a];
          const common = { daysPerYearHalves: perYear, yearStartMonth: startMonth, year, employment };
          const atEarly = entitlementHalves({ ...common, accrual: "monthly", asOf: early });
          const atLate = entitlementHalves({ ...common, accrual: "monthly", asOf: late });
          const upfront = entitlementHalves({ ...common, accrual: "upfront", asOf: early });
          expect(atEarly).toBeLessThanOrEqual(atLate);
          expect(atLate).toBeLessThanOrEqual(upfront);
          expect(upfront).toBeLessThanOrEqual(perYear);
          expect(Number.isInteger(atEarly) && Number.isInteger(upfront)).toBe(true);
        },
      ),
    );
  });
});

describe("absenceUnits properties (PD-15)", () => {
  it("every day takes one or two halves and the total is at most 2 × the range's calendar days", () => {
    fc.assert(
      fc.property(
        dateArb,
        fc.integer({ min: 0, max: HR_ABSENCE_MAX_SPAN_DAYS - 1 }),
        fc.boolean(),
        fc.boolean(),
        workDaysArb,
        fc.array(fc.integer({ min: 0, max: 400 }), { maxLength: 20 }),
        (from, length, halfStart, halfEnd, workDays, holidayOffsets) => {
          const to = addDays(from, length);
          const range = {
            from,
            to,
            halfStart,
            halfEnd,
            schedule: { workDays },
            holidays: new Set(holidayOffsets.map((offset) => addDays(from, offset))),
          };
          const days = absenceWorkingDays(range);
          for (const day of days) expect([1, 2]).toContain(day.halves);
          const units = absenceUnits(range);
          expect(Number.isInteger(units)).toBe(true);
          expect(units).toBeLessThanOrEqual(2 * spanDays(from, to));
          expect(units).toBe(days.reduce((sum, day) => sum + day.halves, 0));
        },
      ),
    );
  });
});
