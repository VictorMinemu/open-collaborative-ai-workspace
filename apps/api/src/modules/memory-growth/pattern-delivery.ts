import type { GrowthReviewOutput } from "@ocw/contracts";
import { type Tx, withSavepoint } from "@ocw/db";
import { createConversationAccess, privateReviewChat } from "../chat";
import { stageGrowthSkillDraft } from "../skills";
import type { GrowthRun } from "./evidence";
import type { GrowthDeps } from "./index";
import { reserveGrowthPattern } from "./patterns";
import type { ReviewData } from "./review-request";
import { linkGrowthApproval } from "./suggestions";

type Delivery = {
  action: "skill" | "automation";
  draftId: string;
  messageId: string;
  approvalId: string;
  suggestionId: string;
};

/** Receipt, approval, delivery and audit commit together. One or two observed
 * runs can store a frequency without issuing any approval. */
export async function stageGrowthPattern(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  data: ReviewData,
  answer: GrowthReviewOutput,
): Promise<Delivery | null> {
  const { conversationId, pack, input } = data;
  if (!conversationId || input.stage !== "private" || !input.patterns || !answer.patterns?.length)
    return null;
  const { agentId, ownerUserId } = run;
  if (
    !(await privateReviewChat(
      tx,
      createConversationAccess(deps.core),
      { ownerUserId, agentId, conversationId },
      true,
    ))
  )
    return null;
  const { patterns } = answer;
  const suggestion = answer.suggestion;
  if (suggestion?.action === "automation") {
    // Repeating schedules have one canonical form, including across edits.
    const { cron, timeZone, endsOn } = suggestion.draft.schedule;
    suggestion.draft.schedule = { cron, timeZone, ...(endsOn ? { endsOn } : {}) };
  }
  const outcome = await withSavepoint<Delivery | "observed" | null>(
    tx,
    async (sp) => {
      const item = await reserveGrowthPattern(sp, deps, run, pack, patterns, suggestion, conversationId);
      if (!item) return "observed";
      if (!suggestion || suggestion.action === "improvement") return null;
      const origin = { ownerUserId, agentId, conversationId, suggestionId: item.id };
      const staged =
        suggestion.action === "skill"
          ? await stageGrowthSkillDraft(sp, deps, { ...origin, draft: suggestion.draft })
          : await deps.automations.proposeReview(sp, { ...origin, draft: suggestion.draft });
      if (!staged || !(await linkGrowthApproval(sp, item, staged.approvalId))) return null;
      const { approvalId, draftId, messageId } = staged;
      await deps.core.audit.record(sp, {
        action: "memory_growth.proposed",
        actorKind: "system",
        actorId: null,
        userId: ownerUserId,
        agentId,
        resourceType: "memory_growth_run",
        resourceId: run.id,
        result: "success",
        metadata: { approvalId, suggestionId: item.id },
      });
      return { action: suggestion.action, draftId, messageId, approvalId, suggestionId: item.id };
    },
    (r) => r !== null,
  );
  return outcome === "observed" ? null : outcome;
}
