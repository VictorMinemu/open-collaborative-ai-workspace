import { withSavepoint } from "@ocw/db";
import { prepareGrowthReview, stageGrowthSkillUpdate } from "../skills";
import { refuse } from "./claims";
import { candidateById, comparisonFacts, comparisonResult } from "./comparison";
import type { DispatchOptions } from "./dispatch";
import { evaluateGrowthCandidate } from "./evaluate";
import { type GrowthRun, liveGrowthRun } from "./evidence";
import { currentProof } from "./guard";
import type { GrowthDeps } from "./index";
import { writeRefusal } from "./review-apply";
import { linkGrowthApproval } from "./suggestions";

/** Generating the proposal and comparing its two manifests never mutates the
 * skill. Only the existing human save action can move a personal pointer. */
export async function improveGrowthSkill(
  deps: GrowthDeps,
  run: GrowthRun,
  id: string,
  opts: DispatchOptions = {},
) {
  const result = await evaluateGrowthCandidate(deps, run, id, opts);
  if (!result.ok || !result.recommend) return result;
  if (opts.signal?.aborted) return refuse("interrupted");
  const { organizationId, ownerUserId, agentId } = run;
  return deps.core.db
    .withTenant({ organizationId, userId: ownerUserId }, async (tx) => {
      if (!(await liveGrowthRun(tx, deps, run, "baseline", true))) return refuse("consent_changed");
      const item = await candidateById(tx, run, id, true);
      if (!item || !(await currentProof(tx, deps, item, true))) return refuse("source_changed");
      const facts = await comparisonFacts(tx, deps, item, true);
      if (!facts || !(await comparisonResult(tx, facts))?.recommend || !prepareGrowthReview(facts.pair))
        return refuse("source_changed");
      if (item.scopeId || item.approvalRequestId) return result;
      const conversationId = item.payload?.conversationId;
      if (typeof conversationId !== "string") return refuse("no_delivery");
      const staged = await withSavepoint(
        tx,
        async (sp) => {
          const card = await stageGrowthSkillUpdate(sp, deps, {
            ownerUserId,
            agentId,
            suggestionId: id,
            conversationId,
            skillId: facts.pair.skill.id,
            baseVersionId: facts.pair.version.id,
            body: facts.body,
            changelog: facts.changelog,
          });
          if (!card || !(await linkGrowthApproval(sp, item, card.approvalId))) return false;
          await deps.core.audit.record(sp, {
            actorKind: "system",
            actorId: null,
            agentId,
            userId: ownerUserId,
            action: "memory_growth.proposed",
            resourceType: "memory_growth_run",
            resourceId: run.id,
            metadata: { suggestionId: id, approvalId: card.approvalId, draftId: card.draftId },
          });
          return true;
        },
        (ok) => ok,
      );
      return staged ? result : refuse("no_delivery");
    })
    .catch(writeRefusal);
}
