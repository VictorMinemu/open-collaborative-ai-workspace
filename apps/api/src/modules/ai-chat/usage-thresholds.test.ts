import { expect, it } from "vitest";
import { budgetState } from "./usage-thresholds";

it("compares exact cross-products and separates quota states even at a huge denominator", () => {
  for (const [n, band] of [
    [79, null],
    [80, 80],
    [94, 80],
    [95, 95],
    [100, 95],
    [103, 95],
  ] as const)
    expect(budgetState(n, 100, true)).toEqual({ state: n >= 100 ? "exhausted" : "active", band });
  expect(budgetState(7_199_999_999_999_999, 9_000_000_000_000_000, true).band).toBeNull();
  expect(budgetState(7_200_000_000_000_000, 9_000_000_000_000_000, true).band).toBe(80);
  expect(budgetState(null, 10, true).state).toBe("unmeasured");
  expect(budgetState(0, 0, true)).toEqual({ state: "exhausted", band: null });
  expect(budgetState(0, null, true).state).toBe("no_budget");
  expect(budgetState(0, 10, false).state).toBe("disabled");
});
