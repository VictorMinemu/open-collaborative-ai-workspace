/**
 * Phase 07.19 (D-21, D-40, PD-01): property tests for the HR money primitives in `@ocw/contracts`. They live in
 * apps/api because fast-check is already a devDependency of @ocw/api; no package is installed for this phase.
 */
import { formatMinorPlain, HrCurrency, mulDivRound, parseAmountMinor } from "@ocw/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const BOUND = 1_000_000_000_000;
const amount = fc.integer({ min: -BOUND, max: BOUND });
const numerator = fc.bigInt({ min: 0n, max: 1_000_000_000n });
const denominator = fc.bigInt({ min: 1n, max: 1_000_000_000_000n });
const currency = fc.constantFrom(...HrCurrency.options);
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Skip draws whose exact result leaves the safe range (overflow is its own table case). */
function inRange(a: number, n: bigint, d: bigint): boolean {
  const p = BigInt(a) * n;
  return (p < 0n ? -p : p) <= SAFE * d;
}

describe("HR money properties", () => {
  it("mulDivRound is sign-symmetric", () => {
    fc.assert(
      fc.property(amount, numerator, denominator, (a, n, d) => {
        fc.pre(inRange(a, n, d));
        expect(mulDivRound(-a, n, d)).toBe(-mulDivRound(a, n, d) || 0);
      }),
    );
  });

  it("mulDivRound is within half a minor unit of the exact rational", () => {
    fc.assert(
      fc.property(amount, numerator, denominator, (a, n, d) => {
        fc.pre(inRange(a, n, d));
        const r = BigInt(mulDivRound(a, n, d));
        // |r - a·n/d| ≤ 1/2  ⇔  |2·r·d - 2·a·n| ≤ d
        const diff = 2n * r * d - 2n * BigInt(a) * n;
        expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(d);
      }),
    );
  });

  it("parseAmountMinor(formatMinorPlain(m)) round-trips every safe amount", () => {
    fc.assert(
      fc.property(fc.maxSafeInteger(), currency, (m, c) => {
        expect(parseAmountMinor(formatMinorPlain(m, c).replaceAll(",", ""), c)).toBe(m);
      }),
    );
  });
});
