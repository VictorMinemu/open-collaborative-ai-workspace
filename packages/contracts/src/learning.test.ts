import { expect, it } from "vitest";
import { GrowthDecision, GrowthEvaluation, GrowthExampleSet, GrowthPattern } from "./index";

it("requires bounded unambiguous user examples", () => {
  const row = {
    id: crypto.randomUUID(),
    label: "Short",
    prompt: "Give a status",
    required: ["Done"],
    forbidden: [],
  };
  const ok = (rows: unknown[]) => GrowthExampleSet.safeParse({ revision: 1, examples: rows }).success;
  expect(ok([row])).toBe(true);
  expect(ok([])).toBe(true);
  for (const x of [
    { label: " " },
    { required: [] },
    { prompt: "é".repeat(1025) },
    { required: [" "] },
    { required: ["/^ok.*/i"] },
    { required: ["()=>true"] },
    { required: ["$(echo test)"] },
    { required: ["eval(input)"] },
    { forbidden: [" DONE  "] },
    { script: "echo ok" },
    { required: Array(9).fill("x") },
  ])
    expect(ok([{ ...row, ...x }])).toBe(false);
  expect(ok([row, row])).toBe(false);
  expect(ok(Array.from({ length: 9 }, () => ({ ...row, id: crypto.randomUUID() })))).toBe(false);
});
it("rejects model-claimed frequencies and non-human decision verbs", () => {
  const p = { action: "skill", pattern: "Use dates", sources: ["s1", "s2"] };
  expect(GrowthPattern.parse(p)).toEqual(p);
  expect(GrowthPattern.safeParse({ ...p, count: 3 }).success).toBe(false);
  expect(GrowthDecision.safeParse({ action: "publish", digest: "a".repeat(64) }).success).toBe(false);
  expect(GrowthDecision.safeParse({ action: "request_review", digest: "a".repeat(64) }).success).toBe(true);
  expect(
    GrowthEvaluation.safeParse({ status: "incomplete", revision: 2, cases: [], wins: 0, regressions: 0 })
      .success,
  ).toBe(true);
});
