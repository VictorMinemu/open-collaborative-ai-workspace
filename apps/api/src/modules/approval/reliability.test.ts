import { describe, expect, it } from "vitest";
import {
  eligibleForSuggestion,
  evaluateReliability,
  type ReliabilityCase,
  shadowDecision,
} from "./reliability";

const day = 86_400_000;
const now = Date.UTC(2026, 11, 13, 12);
const example: ReliabilityCase = {
  at: now,
  approverId: "a",
  decisionMs: 2000,
  approved: true,
  edited: false,
  execution: "ok",
  negative: false,
  undone: false,
  external: false,
};
const series = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    ...example,
    at: now - (i % 11) * day,
    approverId: i % 2 ? "a" : "b",
  }));
describe("reported reliability", () => {
  it("uses the lower Wilson bound and discounts old or rushed decisions", () => {
    const current = evaluateReliability([example], now);
    expect(current.weight).toBe(1);
    expect(current.lowerBound).toBeCloseTo(0.20655, 4);
    expect(
      evaluateReliability([{ ...example, decisionMs: 1999, at: now - 30 * day }], now).weight,
    ).toBeCloseTo(0.25);
    expect(evaluateReliability([], now).lowerBound).toBe(0);
  });
  it("needs unchanged approval, execution, and no negative feedback or undo", () => {
    const rows = [
      example,
      { ...example, approved: false },
      { ...example, edited: true },
      { ...example, execution: "error" as const },
      { ...example, execution: "unknown" as const },
      { ...example, negative: true },
      { ...example, undone: true },
    ];
    expect(evaluateReliability(rows, now)).toMatchObject({ good: 1, cases: 7, recommend: false });
  });
  it("requires every volume, time, diversity and confidence threshold", () => {
    expect(evaluateReliability(series(120), now).recommend).toBe(true);
    expect(
      evaluateReliability(
        series(120).map((a) => ({ ...a, approverId: "a" })),
        now,
      ).recommend,
    ).toBe(false);
    expect(
      evaluateReliability(
        series(120).map((a) => ({ ...a, at: now })),
        now,
      ).recommend,
    ).toBe(false);
    expect(evaluateReliability(series(29), now).recommend).toBe(false);
    expect(evaluateReliability(series(30), now).recommend).toBe(false);
  });
  it("never suggests relaxing a held action, even under a large high-confidence cohort", () => {
    const good = { ...example, predicted: true, held: false, source: "agent/tool" };
    const group = Array.from({ length: 1000 }, (_, i) => ({
      ...good,
      at: now - (i % 11) * day,
      approverId: i % 2 ? "a" : "b",
    }));
    const error = { ...good, execution: "error" as const, source: "other/tool" };
    expect(evaluateReliability([error, error, ...group], now).recommend).toBe(true);
    expect(eligibleForSuggestion(group)).toBe(true);
    expect(eligibleForSuggestion([error, ...group, error])).toBe(false);
    expect(eligibleForSuggestion([{ ...good, external: true, negative: true }, ...group])).toBe(false);
    expect(eligibleForSuggestion([{ ...good, held: true }, ...group])).toBe(false);
    expect(eligibleForSuggestion(group.map((r) => ({ ...r, predicted: false })))).toBe(false);
  });
  it("models 14 days without an auto-enable and returns to asking after incidents", () => {
    const t = now - 14 * day;
    expect(shadowDecision({ since: t + 1, now, blocked: false, recent: [] })).toMatchObject({
      wouldApprove: true,
      daysLeft: 1,
    });
    expect(shadowDecision({ since: t, now, blocked: false, recent: [] })).toEqual({
      wouldApprove: true,
      daysLeft: 0,
      reason: "eligible",
    });
    const failed = { ...example, execution: "error" as const };
    const predict = (recent: ReliabilityCase[]) =>
      shadowDecision({ since: t, now, blocked: false, recent }).wouldApprove;
    expect(predict([failed, ...series(18), failed])).toBe(false);
    expect(predict([failed, ...series(19), failed])).toBe(true);
    expect(predict([{ ...example, external: true, negative: true }])).toBe(false);
    expect(predict([{ ...example, external: true, undone: true }])).toBe(false);
    expect(predict([...series(20), { ...example, external: true, negative: true }])).toBe(false);
    expect(shadowDecision({ since: t, now, blocked: true, recent: [] }).wouldApprove).toBe(false);
  });
});
