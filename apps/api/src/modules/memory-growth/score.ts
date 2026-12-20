import {
  type GrowthEvaluation,
  GrowthEvaluationAnswers,
  type GrowthExample,
  type GrowthExampleSet,
  normalizeGrowthLiteral,
} from "@ocw/contracts";

export function unscored(
  revision: number,
  status: Exclude<GrowthEvaluation["status"], "complete">,
): GrowthEvaluation {
  return { revision, status, cases: [], wins: 0, regressions: 0 };
}

function passes(example: GrowthExample, answer: string) {
  const text = normalizeGrowthLiteral(answer);
  const contains = (needle: string) => text.includes(normalizeGrowthLiteral(needle));
  return example.required.every(contains) && !example.forbidden.some(contains);
}

export function answersFor(ids: readonly string[], response: string) {
  try {
    const { answers } = GrowthEvaluationAnswers.parse(JSON.parse(response));
    if (answers.length !== ids.length || answers.some((answer, i) => answer.id !== ids[i])) return null;
    return answers.map((a) => a.answer);
  } catch {
    return null;
  }
}

/** Raw responses are transient. Each boolean is computed here from private
 * checks on the same example, even when the model reports a claimed result. */
export function scoreGrowthExamples(
  set: GrowthExampleSet,
  baseline: string,
  candidate: string,
): GrowthEvaluation {
  const { revision, examples } = set;
  if (!examples.length) return unscored(revision, "no_examples");
  const ids = examples.map((e) => e.id);
  const before = answersFor(ids, baseline),
    after = answersFor(ids, candidate);
  if (!before || !after) return unscored(revision, "incomplete");
  const cases = examples.map((row, i) => ({
    id: row.id,
    label: row.label,
    baseline: passes(row, before[i]!),
    candidate: passes(row, after[i]!),
  }));
  return {
    revision,
    status: "complete",
    cases,
    wins: cases.filter((c) => !c.baseline && c.candidate).length,
    regressions: cases.filter((c) => c.baseline && !c.candidate).length,
  };
}
export function recommendGrowth(score: GrowthEvaluation) {
  return score.status === "complete" && score.wins > 0 && score.regressions === 0;
}
