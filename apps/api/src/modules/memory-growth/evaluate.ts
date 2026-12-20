import type { GrowthEvaluation, GrowthReason } from "@ocw/contracts";
import { memoryGrowthSteps, memoryGrowthSuggestions, skillGrowthEvaluations, type Tx } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { GrowthBuildInput } from "../ai-chat";
import { type GrowthRecipe, prepareGrowthCall, type Refusal, refuse } from "./claims";
import { type Comparison, candidateById, comparisonFacts, comparisonResult } from "./comparison";
import { type DispatchOptions, dispatchGrowth } from "./dispatch";
import { type GrowthRun, growthDigest, liveGrowthRun } from "./evidence";
import { currentProof } from "./guard";
import type { GrowthDeps } from "./index";
import { writeRefusal } from "./review-apply";
import { recommendGrowth, scoreGrowthExamples, unscored } from "./score";

export { recordGrowthCandidate } from "./comparison";

type EvaluationResult = { ok: true; score: GrowthEvaluation; recommend: boolean } | Refusal;
const outcome = (score: GrowthEvaluation): EvaluationResult => ({
  ok: true,
  score,
  recommend: recommendGrowth(score),
});
async function liveComparison(tx: Tx, deps: GrowthDeps, run: GrowthRun, id: string, lock: boolean) {
  if (!(await liveGrowthRun(tx, deps, run, "baseline", lock))) return null;
  const item = await candidateById(tx, run, id, lock);
  if (!item || !(await currentProof(tx, deps, item, lock))) return null;
  return comparisonFacts(tx, deps, item, lock);
}

export function evaluationRecipe(id: string): GrowthRecipe<Comparison> {
  return {
    kind: "evaluation",
    async prepare(tx, deps, run, lock) {
      const facts = await liveComparison(tx, deps, run, id, lock);
      if (!facts?.set.examples.length || facts.item.approvalRequestId) return null;
      const { item, set, pair } = facts;
      const examples = set.examples.map(({ id, prompt }) => ({ id, prompt }));
      const inputs: GrowthBuildInput[] = [];
      for (const stage of ["baseline", "candidate"] as const) {
        const skill: { path: string; text: string }[] = [];
        for (const f of pair[stage].files) {
          // Never skip, stringify or truncate a sibling. Unsupported manifests
          // cannot be evaluated against a smaller set than the displayed files.
          if (f.kind !== "text" || f.text === undefined) return null;
          skill.push({ path: f.path, text: f.text });
        }
        inputs.push({ purpose: "skill_evaluation", stage, skill, examples });
      }
      return {
        digest: growthDigest([
          item.id,
          item.digest,
          set.revision,
          pair.baseline.manifestSha256,
          pair.candidate.manifestSha256,
        ]),
        data: facts,
        inputs,
      };
    },
  };
}

/** The arms are held in memory only until scored. Store one immutable score
 * receipt, never prompts, expectations, answers or model claims of success. */
async function recordScore(
  tx: Tx,
  deps: GrowthDeps,
  facts: Comparison,
  score: GrowthEvaluation,
  steps?: { baseline: string; candidate: string },
) {
  const { item, pair, set, model } = facts;
  const [stored] = await tx
    .insert(skillGrowthEvaluations)
    .values({
      organizationId: item.organizationId,
      ownerUserId: item.ownerUserId,
      agentId: item.agentId,
      runId: item.runId,
      suggestionId: item.id,
      skillId: pair.skill.id,
      baseVersionId: item.baseVersionId!,
      baseHash: pair.baseline.manifestSha256,
      candidateHash: pair.candidate.manifestSha256,
      exampleRevision: set.revision,
      exampleIds: set.examples.map((e) => e.id),
      model,
      scores: score,
      baselineStepId: steps?.baseline ?? null,
      candidateStepId: steps?.candidate ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: skillGrowthEvaluations.id });
  if (!stored) return;
  if (!recommendGrowth(score))
    await tx
      .update(memoryGrowthSuggestions)
      .set({ state: "incomplete", decidedAt: sql`now()` })
      .where(and(eq(memoryGrowthSuggestions.id, item.id), eq(memoryGrowthSuggestions.state, "pending")));
  await deps.core.audit.record(tx, {
    actorKind: "system",
    actorId: null,
    userId: item.ownerUserId,
    agentId: item.agentId,
    action: "memory_growth.evaluated",
    resourceType: "memory_growth_run",
    resourceId: item.runId,
    result: "success",
    metadata: {
      suggestionId: item.id,
      evaluationId: stored.id,
      status: score.status,
      cases: score.cases.length,
      wins: score.wins,
      regressions: score.regressions,
    },
  });
}

export async function evaluateGrowthCandidate(
  deps: GrowthDeps,
  run: GrowthRun,
  id: string,
  opts: DispatchOptions = {},
): Promise<EvaluationResult> {
  const context = { organizationId: run.organizationId, userId: run.ownerUserId };
  const db = deps.core.db;
  const recipe = evaluationRecipe(id);
  const existing = await db
    .withTenant(context, async (tx): Promise<EvaluationResult | null> => {
      const facts = await liveComparison(tx, deps, run, id, true);
      if (!facts) return refuse("source_changed");
      const prior = await comparisonResult(tx, facts);
      if (prior) return outcome(prior.score);
      if (!facts.set.examples.length) {
        const score = unscored(facts.set.revision, "no_examples");
        await recordScore(tx, deps, facts, score);
        return outcome(score);
      }
      return null;
    })
    .catch(writeRefusal);
  if (existing) return existing;
  const result = await dispatchGrowth(deps, run, recipe, opts).catch(writeRefusal);
  if (!result.ok) {
    const reason: GrowthReason = result.reason;
    if (!["deferred", "quota", "consent_changed", "source_changed", "access_lost"].includes(reason)) {
      await db.withTenant(context, async (tx) => {
        const facts = await liveComparison(tx, deps, run, id, true);
        if (!facts || (await comparisonResult(tx, facts))) return;
        // A losing concurrent worker never records a partial result for the winner.
        const t = memoryGrowthSteps;
        const active = await tx
          .select({ id: t.id })
          .from(t)
          .where(
            and(
              eq(t.runId, run.id),
              inArray(t.purpose, ["baseline", "candidate"]),
              inArray(t.state, ["reserved", "dispatching", "accounted", "completed"]),
            ),
          );
        if (!active.length) await recordScore(tx, deps, facts, unscored(facts.set.revision, "incomplete"));
      });
    }
    return result;
  }
  return db
    .withTenant(context, async (tx) => {
      const check = await prepareGrowthCall(tx, deps, run, recipe, true);
      if (
        !check.ok ||
        check.digest !== result.digest ||
        result.answers.length !== 2 ||
        result.steps.length !== 2
      )
        return refuse("source_changed");
      const facts = check.prepared.data;
      const score = scoreGrowthExamples(facts.set, result.answers[0]!, result.answers[1]!);
      await recordScore(tx, deps, facts, score, {
        baseline: result.steps[0]!.id,
        candidate: result.steps[1]!.id,
      });
      return outcome(score);
    })
    .catch(writeRefusal);
}
