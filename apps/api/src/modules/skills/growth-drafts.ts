import { detectSensitive, type GrowthSuggestion } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { reservedSkillNames } from "./create";
import {
  checkSkillDraftLimits,
  currentVersionOf,
  liveBlockOf,
  loadSkillDraft,
  payloadOf,
  prepareSkillDraft,
  type SkillDraftRow,
  skillDraftHash,
  stageSkillDraft,
} from "./drafts";
import { growthVersionPair } from "./growth-manifests";
import type { SkillsCtx } from "./index";

type NewDraft = Extract<GrowthSuggestion, { action: "skill" }>["draft"];
interface Target {
  agentId: string;
  ownerUserId: string;
  conversationId: string;
  suggestionId: string;
}

/** The trusted review origin never manufactures a turn. Daily quotas and the
 * skill scanner are shared with ordinary drafts. Refused drafts create no card. */
export async function stageGrowthSkillDraft(tx: Tx, ctx: SkillsCtx, p: Target & { draft: NewDraft }) {
  const { ownerUserId, agentId, suggestionId, conversationId } = p;
  if (tenantOf(tx).userId !== ownerUserId || detectSensitive(JSON.stringify(p.draft)).findings.length)
    return null;
  const binding = await ctx.core.growthGuard?.binding(
    tx,
    { ownerUserId, suggestionId, conversationId, action: "skill", draft: p.draft },
    true,
  );
  if (!binding || binding.agentId !== agentId || binding.scopeId) return null;
  const draft = await prepareSkillDraft(p.draft);
  if (
    !draft ||
    draft.prepared.blocked ||
    (await reservedSkillNames()).has(draft.payload.name) ||
    (await checkSkillDraftLimits(tx, { eventId: null, askerUserId: ownerUserId })) ||
    (await liveBlockOf(tx, { ownerUserId, skillId: null, name: draft.payload.name }))
  )
    return null;
  const result = await stageSkillDraft(tx, ctx, {
    agentId,
    conversationId,
    askerUserId: ownerUserId,
    eventId: null,
    origin: { kind: "memory_review", suggestionId },
    inReplyToMessageId: null,
    tainted: false,
    skillId: null,
    draft,
  });
  const saved = await loadSkillDraft(tx, result.draftId);
  return saved?.approvalRequestId && result.state === "pending"
    ? { ...result, approvalId: saved.approvalRequestId }
    : null;
}

/** Evaluated updates are personal only. The stored draft holds the body and
 * base id. Reconstruct the full manifest from that same base at every save. */
export async function stageGrowthSkillUpdate(
  tx: Tx,
  ctx: SkillsCtx,
  p: Target & { skillId: string; baseVersionId: string; body: string; changelog: string },
) {
  const { ownerUserId, agentId, conversationId, suggestionId, skillId, baseVersionId, body, changelog } = p;
  if (tenantOf(tx).userId !== ownerUserId) return null;
  const proof = await ctx.core.growthGuard?.binding(
    tx,
    {
      action: "improvement",
      ownerUserId,
      conversationId,
      suggestionId,
      skill: { skillId, baseVersionId, body, changelog },
    },
    true,
  );
  if (
    !proof ||
    proof.scopeId ||
    proof.agentId !== agentId ||
    (await currentVersionOf(tx, skillId)) !== baseVersionId
  )
    return null;
  const pair = await growthVersionPair(tx, ctx, p);
  if (
    pair?.skill.scope !== "personal" ||
    pair.skill.ownerUserId !== ownerUserId ||
    (await checkSkillDraftLimits(tx, { eventId: null, askerUserId: ownerUserId }))
  )
    return null;
  const { name, title, description } = pair.skill;
  const draft = await prepareSkillDraft({ name, title, description, body, changelog });
  if (!draft || draft.prepared.blocked) return null;
  const result = await stageSkillDraft(tx, ctx, {
    agentId,
    conversationId,
    askerUserId: ownerUserId,
    eventId: null,
    origin: { kind: "memory_review", suggestionId },
    inReplyToMessageId: null,
    tainted: false,
    skillId,
    draft: { payload: draft.payload, prepared: pair.candidate },
  });
  const saved = await loadSkillDraft(tx, result.draftId);
  return saved?.approvalRequestId && saved.baseVersionId === baseVersionId && result.state === "pending"
    ? { ...result, approvalId: saved.approvalRequestId }
    : null;
}

/** During approval creation the draft has no request id yet. Subsequent
 * reads, edits and decisions must see that exact association. */
export async function growthDraftBinding(tx: Tx, ctx: SkillsCtx, d: SkillDraftRow, lock = false) {
  if (!d.growthSuggestionId || d.eventId || d.tainted || d.state !== "pending") return null;
  const payload = payloadOf(d);
  if (
    !payload ||
    skillDraftHash(payload) !== d.draftSha256 ||
    payload.files.length ||
    (d.skillId &&
      (!d.baseVersionId || !payload.changelog || (await currentVersionOf(tx, d.skillId)) !== d.baseVersionId))
  )
    return null;
  const proof = await ctx.core.growthGuard?.binding(
    tx,
    {
      action: d.skillId ? "improvement" : "skill",
      ...(d.skillId && d.baseVersionId && payload.changelog
        ? {
            skill: {
              skillId: d.skillId,
              baseVersionId: d.baseVersionId,
              body: payload.body,
              changelog: payload.changelog,
            },
          }
        : {}),
      ownerUserId: d.ownerUserId,
      suggestionId: d.growthSuggestionId,
      conversationId: d.conversationId,
      ...(d.approvalRequestId ? { approvalRequestId: d.approvalRequestId } : {}),
    },
    lock,
  );
  return proof && proof.agentId === d.agentId && !proof.scopeId ? proof : null;
}

export async function settleGrowthDraft(
  tx: Tx,
  ctx: SkillsCtx,
  d: SkillDraftRow,
  state: "applied" | "declined" | "stale",
) {
  if (d.growthSuggestionId && d.approvalRequestId)
    await ctx.core.growthGuard?.settle(tx, d.growthSuggestionId, d.approvalRequestId, state);
}
