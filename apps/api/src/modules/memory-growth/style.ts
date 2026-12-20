import { withSavepoint } from "@ocw/db";
import { type Refusal, refuse } from "./claims";
import { type GrowthRun, growthDigest, saveEvidence } from "./evidence";
import type { GrowthDeps } from "./index";
import { checkedReview, type ReviewReply, writeRefusal } from "./review-apply";
import { linkGrowthApproval, openGrowthSuggestion } from "./suggestions";

type Result = { ok: true; approvalId: string; cardMessageId: string } | Refusal;
export async function applyStyleReview(
  deps: GrowthDeps,
  identity: GrowthRun,
  reply: ReviewReply,
): Promise<Result> {
  const { core, memory } = deps;
  return core.db
    .withTenant({ organizationId: identity.organizationId, userId: identity.ownerUserId }, async (tx) => {
      const check = await checkedReview(tx, deps, identity, "style", reply);
      if (!check.ok) return check;
      const { data, answer, run } = check;
      if (data.input.stage !== "style" || !("howToTalkToYou" in answer)) return refuse("invalid_output");
      const { conversationId } = data;
      if (!conversationId) return refuse("no_delivery");
      const { ownerUserId, agentId } = run;
      return withSavepoint<Result>(
        tx,
        async (sp) => {
          const evidence = await saveEvidence(sp, run, "style", data.pack.sources);
          const item = await openGrowthSuggestion(sp, run, {
            action: "style",
            evidence,
            dedupeKey: growthDigest([ownerUserId, agentId, "howToTalkToYou"]),
            payload: { conversationId, output: growthDigest(answer) },
          });
          if (!item) return refuse("conflict");
          const { approvalId, cardMessageId } = await memory.profile.proposeProfile(sp, {
            agentId,
            ownerUserId,
            origin: { kind: "memory_review", suggestionId: item.id },
            eventId: null,
            conversationId,
            inReplyToMessageId: null,
            agentName: null,
            tainted: false,
            sections: { howToTalkToYou: answer.howToTalkToYou },
          });
          if (!cardMessageId || !(await linkGrowthApproval(sp, item, approvalId)))
            return refuse("no_delivery");
          await core.audit.record(sp, {
            action: "memory_growth.proposed",
            actorKind: "system",
            actorId: null,
            userId: ownerUserId,
            agentId,
            resourceType: "memory_growth_run",
            resourceId: run.id,
            result: "success",
            metadata: { approvalId, suggestionId: item.id, stepId: check.stepId },
          });
          return { ok: true, approvalId, cardMessageId };
        },
        (r) => r.ok,
      );
    })
    .catch(writeRefusal);
}
