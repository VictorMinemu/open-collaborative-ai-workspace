import { expect, it } from "vitest";
import { type AdaptiveObservation, adaptiveAccumulator, evaluateAdaptiveEvidence } from "./adaptive-evidence";
import { shadowDecision } from "./reliability";

const day = 86400000;
const now = Date.UTC(2026, 10, 28, 15);
const context = {
  now,
  enrolledAt: now - 20 * day,
  partition: "stock-1",
  requesterId: "sam",
  reviewers: ["remi", "kit"],
  lastIncidentAt: null,
};
function series(n = 120, range = 16 * day): AdaptiveObservation[] {
  return Array.from({ length: n }, (_, i) => {
    const at = now - range + Math.floor((range * i) / (n - 1));
    return {
      partition: context.partition,
      predictionId: `p${i}`,
      decisionId: `d${i}`,
      completionId: `c${i}`,
      predictedAt: at - 4000,
      decidedAt: at - 1000,
      at,
      approverId: i % 2 ? "remi" : "kit",
      mode: "manual",
      eligible: true,
      approved: true,
      edited: false,
      negative: false,
      undone: false,
      execution: "ok",
      external: false,
      decisionMs: 3000,
    };
  });
}
const evaluate = (
  rows: AdaptiveObservation[],
  changes: Partial<Parameters<typeof evaluateAdaptiveEvidence>[0]> = {},
) => evaluateAdaptiveEvidence({ ...context, ...changes }, rows);
it("counts independent, settled manual outcomes only and never grants an action", () => {
  const samples = series();
  const result = evaluate(samples);
  expect(result).toMatchObject({ reason: "eligible", dates: 17, cases: 120, reviewers: 2 });
  expect(result.lowerBound).toBeGreaterThanOrEqual(0.95);
  expect(result).not.toHaveProperty("active");
  expect(evaluate([...samples, ...samples]).cases).toBe(120);
  expect(evaluate(samples.map((s) => ({ ...s, mode: "automatic" }))).cases).toBe(0);
  expect(evaluate(samples.map((s) => ({ ...s, eligible: false }))).cases).toBe(0);
  for (const field of ["predictionId", "decisionId", "completionId"] as const)
    expect(evaluate(samples.map((s) => ({ ...s, [field]: "one" }))).reason).not.toBe("eligible");
});
it("needs both fourteen entire days and fourteen UTC dates during continuous enrollment", () => {
  expect(evaluate(series(120, 14 * day)).reason).toBe("eligible");
  expect(evaluate(series(120, 14 * day - 1)).reason).toBe("insufficient_period");
  const sparse = series().map((s, i) => ({
    ...s,
    at: now - (i % 2) * 16 * day,
    decidedAt: now - (i % 2) * 16 * day - 1000,
    predictedAt: now - (i % 2) * 16 * day - 4000,
  }));
  expect(evaluate(sparse).reason).toBe("insufficient_dates");
  expect(evaluate(series(), { enrolledAt: now - day }).reason).toBe("invalid");
  expect(evaluate(series(), { now: now - 1 }).reason).toBe("invalid");
  expect(evaluate(series(), { now: now + 3 * day + 1 }).reason).toBe("stale");
  expect(evaluate(series(), { now: now + 100 * day }).cases).toBe(0);
  expect(evaluate(series(), { lastIncidentAt: now - day }).reason).not.toBe("eligible");
  expect(evaluate(series(), { lastIncidentAt: now - 18 * day }).reason).toBe("eligible");
});
it("keeps the Wilson bound, timing penalty and current reviewer diversity", () => {
  expect(evaluate(series(30)).reason).toBe("insufficient_weight");
  expect(evaluate(series().map((s) => ({ ...s, approverId: "remi" }))).reason).toBe("insufficient_reviewers");
  expect(
    evaluate(series().map((s) => ({ ...s, predictedAt: s.decidedAt - 500, decisionMs: 500 }))).reason,
  ).toBe("insufficient_weight");
  for (const patch of [
    { partition: "stock-2" },
    { approverId: "sam" },
    { approverId: "ex-reviewer" },
    { decisionMs: 0 },
    { completionId: null },
    { decisionId: null },
    { execution: "unknown" as const },
  ])
    expect(evaluate(series().map((s, i) => (i ? s : { ...s, ...patch }))).reason).not.toBe("eligible");
});
it("does not lose the first adverse outcome behind a 20-action advisory limit", () => {
  for (const patch of [
    { approved: false },
    { edited: true },
    { undone: true },
    { negative: true },
    { execution: "error" as const },
  ]) {
    const rows = series()
      .map((s, i) => (i ? s : { ...s, ...patch }))
      .reverse();
    expect(shadowDecision({ since: now - 20 * day, now, blocked: false, recent: rows }).wouldApprove).toBe(
      true,
    );
    expect(evaluate(rows).reason).toBe("veto");
  }
});
it("streams the complete unique indexed window, including incidents beyond the first page", () => {
  const rows = series(825);
  const db = adaptiveAccumulator(context);
  for (const row of rows) db.observe(row);
  expect(db.result()).toEqual(evaluate(rows));
  const late = { ...series()[0]!, negative: true };
  db.observe(late);
  expect(db.result().reason).toBe("veto");
});
