import { GrowthEvaluation, type GrowthExampleSet, type GrowthReviewOutput } from "@ocw/contracts";
import {
  memoryGrowthRuns,
  memoryGrowthSteps,
  memoryGrowthSuggestions,
  skillGrowthEvaluations,
  type Tx,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { growthExamples, growthVersionPair } from "../skills";
import { type GrowthRun, growthDigest, liveGrowthRun, saveEvidence } from "./evidence";
import type { GrowthDeps } from "./index";
import type { ReviewData } from "./review-request";
import { recommendGrowth } from "./score";
import { openGrowthSuggestion, type SuggestionRow } from "./suggestions";

type Pair = NonNullable<Awaited<ReturnType<typeof growthVersionPair>>>;
export interface Comparison {
  item: SuggestionRow;
  pair: Pair;
  set: GrowthExampleSet;
  model: typeof memoryGrowthSteps.$inferSelect.model;
  run: GrowthRun;
  body: string;
  changelog: string;
}

/** Invoked inside the transaction that has already verified the paid review
 * response. The model supplies only a body and the handles presented to it. */
export async function recordGrowthCandidate(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  data: ReviewData,
  answer: GrowthReviewOutput,
) {
  const proposal = answer.suggestion;
  if (proposal?.action !== "improvement" || data.input.stage === "style") return null;
  const signal = data.signals.find((k) => k.id === proposal.skill);
  if (!signal || !proposal.sources.length || proposal.sources.some((id) => !signal.sources.includes(id)))
    return null;
  const { skillId, versionId: baseVersionId } = signal;
  const { pack, conversationId } = data;
  const scopeId = pack.audience.scopeId;
  if (!scopeId && !conversationId) return null;
  const [step] = await tx
    .select()
    .from(memoryGrowthSteps)
    .where(
      and(
        eq(memoryGrowthSteps.runId, run.id),
        eq(memoryGrowthSteps.purpose, pack.purpose),
        eq(memoryGrowthSteps.state, "completed"),
      ),
    );
  if (!step?.usage) return null;
  const examples = await growthExamples(tx, deps.perms, skillId, true);
  if (!examples) return null;
  const { body, changelog } = proposal;
  const pair = await growthVersionPair(tx, deps, { skillId, baseVersionId, body });
  if (
    !pair ||
    pair.baseline.manifestSha256 !== signal.manifestSha256 ||
    pair.skill.candidateVersionId ||
    (scopeId
      ? pair.skill.scope !== "unit" || pair.skill.scopeUnitId !== pack.audience.unitId
      : pair.skill.scope !== "personal" || pair.skill.ownerUserId !== run.ownerUserId)
  )
    return null;
  const all = await saveEvidence(tx, run, pack.purpose, pack.sources);
  if (all.length !== pack.sources.length) return null;
  const chosen = pack.sources.filter((s) => signal.sources.includes(s.id));
  const primary = all.filter((e) => chosen.some((s) => s.sourceDigest === e.sourceDigest));
  if (!primary.length) return null;
  // A durable receipt for the same version and observation cannot be spent again
  // through the other trigger (or a redelivery after dismissal).
  const key = growthDigest(["improvement", skillId, baseVersionId]);
  const identifiers = primary.map((e) => e.messageId ?? e.workPromptId!);
  const seen = await tx.execute(sql`select 1 from app.memory_growth_suggestions g
   join app.memory_growth_evidence e on e.id=any(g.evidence_ids)
   where g.agent_id=${run.agentId} and g.owner_user_id=${run.ownerUserId} and g.action='improvement'
    and g.dedupe_key=${key} and coalesce(e.message_id,e.work_prompt_id)=any(${`{${identifiers.join(",")}}`}::uuid[])
    and e.skill_id=${skillId} and e.skill_version_id=${baseVersionId} limit 1`);
  if (seen.rows.length) return null;
  const relevant = [...new Set([...primary, ...signal.prior].map((e) => e.id))].sort();
  return openGrowthSuggestion(tx, run, {
    action: "improvement",
    scopeId,
    skillId,
    baseVersionId,
    dedupeKey: key,
    evidence: [...all, ...signal.prior],
    payload: {
      body,
      changelog,
      signalIds: relevant,
      stepId: step.id,
      sourceDigest: step.sourceDigest,
      model: step.model,
      baseHash: pair.baseline.manifestSha256,
      candidateHash: pair.candidate.manifestSha256,
      exampleRevision: examples.set.revision,
      exampleIds: examples.set.examples.map((e) => e.id),
      exampleDigest: growthDigest(examples.set),
      ...(scopeId ? {} : { conversationId }),
    },
  });
}

/** Rebuild both canonical manifests and the private example set from their
 * owning modules. No replay of text supplied by a client or an editor. */
export async function comparisonFacts(
  tx: Tx,
  deps: GrowthDeps,
  item: SuggestionRow,
  lock: boolean,
): Promise<Comparison | null> {
  const { skillId, baseVersionId, payload } = item;
  if (
    item.action !== "improvement" ||
    !skillId ||
    !baseVersionId ||
    !payload ||
    typeof payload.stepId !== "string" ||
    typeof payload.body !== "string" ||
    typeof payload.changelog !== "string" ||
    !payload.model ||
    !Array.isArray(payload.exampleIds)
  )
    return null;
  const { body, changelog } = payload;
  const t = memoryGrowthSteps;
  const [r] = await tx
    .select({ run: memoryGrowthRuns, step: t })
    .from(memoryGrowthRuns)
    .innerJoin(t, eq(t.runId, memoryGrowthRuns.id))
    .where(and(eq(memoryGrowthRuns.id, item.runId), eq(t.id, payload.stepId), eq(t.state, "completed")));
  if (
    !r?.step.usage ||
    r.step.purpose !==
      (item.scopeId ? "shared" : r.run.trigger === "completion" ? "completion" : "private") ||
    r.step.sourceDigest !== payload.sourceDigest ||
    growthDigest(r.step.model) !== growthDigest(payload.model)
  )
    return null;
  const live = await liveGrowthRun(tx, deps, r.run, "baseline");
  if (!live || growthDigest(live.settings.model) !== growthDigest(r.step.model)) return null;
  const examples = await growthExamples(tx, deps.perms, skillId, lock, item.ownerUserId);
  if (
    !examples ||
    examples.set.revision !== payload.exampleRevision ||
    growthDigest(examples.set) !== payload.exampleDigest ||
    growthDigest(examples.set.examples.map((e) => e.id)) !== growthDigest(payload.exampleIds)
  )
    return null;
  const pair = await growthVersionPair(tx, deps, { skillId, baseVersionId, body });
  if (
    !pair ||
    pair.baseline.manifestSha256 !== payload.baseHash ||
    pair.candidate.manifestSha256 !== payload.candidateHash
  )
    return null;
  if (item.scopeId && (pair.skill.candidateVersionId || item.approvalRequestId)) {
    const linked = await tx.execute(sql`select 1 from app.skill_reviews r
      join app.skill_versions v on v.id=r.version_id and v.skill_id=r.skill_id
      where r.growth_suggestion_id=${item.id} and r.skill_id=${skillId} and r.kind='promote'
       and r.version_id=${pair.skill.candidateVersionId} and r.status='pending' and r.expires_at>now()
       and r.manifest_sha256=${pair.candidate.manifestSha256} and v.manifest_sha256=r.manifest_sha256
       and v.author_agent_id=${item.agentId} and not v.outside_content
       and r.approval_request_id is not distinct from ${item.approvalRequestId}::uuid`);
    if (!linked.rows.length) return null;
  } else if (pair.skill.candidateVersionId) return null;
  return { item, pair, set: examples.set, model: r.step.model, run: r.run, body, changelog };
}

export async function candidateById(tx: Tx, run: GrowthRun, id: string, lock: boolean) {
  const g = memoryGrowthSuggestions;
  const q = tx
    .select()
    .from(g)
    .where(
      and(
        eq(g.id, id),
        eq(g.runId, run.id),
        eq(g.agentId, run.agentId),
        eq(g.ownerUserId, run.ownerUserId),
        eq(g.action, "improvement"),
        eq(g.state, "pending"),
        sql`${g.expiresAt}>now()`,
      ),
    );
  const [item] = await (lock ? q.for("update") : q);
  return item ?? null;
}

export async function comparisonResult(tx: Tx, comparison: Comparison) {
  const { item, pair, set, model } = comparison;
  const e = skillGrowthEvaluations;
  const [stored] = await tx
    .select()
    .from(e)
    .where(and(eq(e.suggestionId, item.id), eq(e.runId, item.runId)));
  if (
    !stored ||
    stored.baseHash !== pair.baseline.manifestSha256 ||
    stored.candidateHash !== pair.candidate.manifestSha256 ||
    stored.baseVersionId !== item.baseVersionId ||
    stored.skillId !== item.skillId ||
    stored.exampleRevision !== set.revision ||
    growthDigest(stored.exampleIds) !== growthDigest(set.examples.map((x) => x.id)) ||
    growthDigest(stored.model) !== growthDigest(model)
  )
    return null;
  const parsed = GrowthEvaluation.safeParse(stored.scores);
  if (!parsed.success || parsed.data.revision !== set.revision) return null;
  const score = parsed.data;
  if (score.status === "complete") {
    if (
      !stored.baselineStepId ||
      !stored.candidateStepId ||
      score.cases.length !== set.examples.length ||
      score.cases.some((c, i) => c.id !== set.examples[i]?.id || c.label !== set.examples[i]?.label)
    )
      return null;
    const t = memoryGrowthSteps;
    const steps = await tx
      .select()
      .from(t)
      .where(
        and(
          eq(t.runId, item.runId),
          inArray(t.id, [stored.baselineStepId, stored.candidateStepId]),
          eq(t.state, "completed"),
        ),
      )
      .orderBy(t.purpose);
    if (
      steps.length !== 2 ||
      steps[0]!.id !== stored.baselineStepId ||
      steps[0]!.purpose !== "baseline" ||
      steps[1]!.purpose !== "candidate" ||
      steps[1]!.id !== stored.candidateStepId ||
      steps.some(
        (s) =>
          !s.usage ||
          growthDigest(s.model) !== growthDigest(model) ||
          s.sourceDigest !== steps[0]!.sourceDigest,
      )
    )
      return null;
  }
  return {
    score,
    recommend: recommendGrowth(score),
    evaluationDigest: growthDigest([
      item.digest,
      stored.id,
      stored.baselineStepId,
      stored.candidateStepId,
      score,
    ]),
  };
}
