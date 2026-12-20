import { expect, it } from "vitest";
import { changedOriginalBytes, type RemovalBudget, spendRemoval } from "./removal-budget";

it("charges the changed original Unicode span, with no credit from added bytes", () => {
  expect(changedOriginalBytes("a🍇b", "a🍎b")).toBe(4);
  expect(changedOriginalBytes("aéçз", "açз")).toBe(2);
  expect(changedOriginalBytes("many many", "many")).toBe(5);
  expect(changedOriginalBytes("cat", "cats")).toBe(0);
  expect(changedOriginalBytes("🐇", "🐇")).toBe(0);
});
it("exactly ten percent is permitted and the original baseline survives later padded edits", () => {
  const first = spendRemoval(undefined, {
    file: "original",
    baseline: 1000,
    removed: 99,
    added: 600,
    retire: false,
  });
  expect(first).toBeTruthy();
  const full = spendRemoval(first!, {
    file: "original",
    baseline: 1600,
    removed: 1,
    added: 1,
    retire: false,
  });
  expect(full).toBeTruthy();
  expect(
    spendRemoval(full!, { file: "original", baseline: 1600, removed: 1, added: 10000, retire: false }),
  ).toBeNull();
  expect(spendRemoval(full!, { file: "small", baseline: 9, removed: 1, added: 0, retire: false })).toBeNull();
  expect(
    spendRemoval(full!, { file: "small", baseline: 10, removed: 1, added: 1, retire: false }),
  ).toBeTruthy();
});
it("limits retirements across files and accounts for the whole removed line", () => {
  let budget: RemovalBudget | undefined;
  for (let i = 0; i < 3; i++) {
    budget = spendRemoval(budget, { file: String(i), baseline: 100, removed: 9, added: 0, retire: true })!;
    expect(budget).toBeTruthy();
  }
  expect(
    spendRemoval(budget, { file: "another", baseline: 100, removed: 9, added: 0, retire: true }),
  ).toBeNull();
  expect(
    spendRemoval(budget, { file: "many", baseline: 1, removed: 0, added: 16384, retire: false }),
  ).toBeNull();
});
