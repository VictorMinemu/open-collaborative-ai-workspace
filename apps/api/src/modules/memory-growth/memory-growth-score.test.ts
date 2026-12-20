import { randomUUID } from "node:crypto";
import type { GrowthExampleSet } from "@ocw/contracts";
import { expect, it } from "vitest";
import { recommendGrowth, scoreGrowthExamples } from "./score";

const a = randomUUID(),
  b = randomUUID();
const set: GrowthExampleSet = {
  revision: 9,
  examples: [
    {
      id: a,
      label: "First",
      prompt: "Write a plan",
      required: ["CAFÉ", "next    step"],
      forbidden: ["later"],
    },
    { id: b, label: "Second", prompt: "Now?", required: [], forbidden: ["postpone"] },
  ],
};
const arm = (one: string, two: string) =>
  JSON.stringify({
    answers: [
      { id: a, answer: one },
      { id: b, answer: two },
    ],
  });
const before = arm("write it", "today"),
  after = arm("CAFE\u0301\n Next\t Step", "go");
it("scores NFC, lower case and collapsed spaces, all required and no forbidden, in ordered cases only", () => {
  const score = scoreGrowthExamples(set, before, after);
  expect(score).toEqual({
    revision: 9,
    cases: [
      { id: a, label: "First", baseline: false, candidate: true },
      { id: b, label: "Second", baseline: true, candidate: true },
    ],
    status: "complete",
    wins: 1,
    regressions: 0,
  });
  expect(recommendGrowth(score)).toBe(true);
  expect(recommendGrowth(scoreGrowthExamples(set, before, arm("Café next step LaTer", "go")))).toBe(false);
  expect(recommendGrowth(scoreGrowthExamples(set, before, before))).toBe(false);
  const mixed = scoreGrowthExamples(set, before, arm("café next step", "postpone"));
  expect(mixed).toMatchObject({ wins: 1, regressions: 1 });
  expect(recommendGrowth(mixed)).toBe(false);
  expect(JSON.stringify(score)).not.toMatch(/café|postpone|Write a plan|today/iu);
});
it("refuses partial, invented, repeated, reordered, mislabeled and self-scored responses", () => {
  const { answers } = JSON.parse(after);
  for (const candidate of [
    "{",
    "",
    JSON.stringify({ answers: [] }),
    JSON.stringify({ answers: [answers[0]] }),
    JSON.stringify({ answers: [answers[1], answers[1]] }),
    JSON.stringify({ answers: [answers[1], answers[0]] }),
    JSON.stringify({ answers: [answers[0], { id: randomUUID(), answer: "go" }] }),
    JSON.stringify({ answers, wins: 7 }),
    JSON.stringify({ answers: [{ ...answers[0], passed: true }, answers[1]] }),
  ]) {
    const score = scoreGrowthExamples(set, before, candidate);
    expect(score).toMatchObject({ status: "incomplete", cases: [], wins: 0, regressions: 0 });
    expect(recommendGrowth(score)).toBe(false);
    expect(scoreGrowthExamples(set, candidate, after).status).toBe("incomplete");
  }
  expect(scoreGrowthExamples({ revision: 4, examples: [] }, before, after)).toEqual({
    revision: 4,
    status: "no_examples",
    cases: [],
    wins: 0,
    regressions: 0,
  });
});
