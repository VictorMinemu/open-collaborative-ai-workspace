import type { Tx } from "@ocw/db";
import { tenantOf } from "@ocw/db";
import { createTwoFilesPatch } from "diff";
import { sql } from "drizzle-orm";
import { conflict, notFound } from "../../lib/errors";
import { orgResource } from "../organization";
import { isSkillMaintainer, skillAccess } from "./access";
import { latestVersionOf, nextSemver } from "./drafts";
import { growthExamples } from "./growth-examples";
import type { growthVersionPair } from "./growth-manifests";
import type { SkillsCtx } from "./index";
import { assertNotCatalog } from "./read-only";
import { mayDecideReview, readReview, requestPromote, type SkillReviewRow } from "./review";
import { createSkillVersion } from "./store";

type Pair = NonNullable<Awaited<ReturnType<typeof growthVersionPair>>>;
export type GrowthPublication = Pick<
  SkillReviewRow,
  | "id"
  | "skillId"
  | "versionId"
  | "manifestSha256"
  | "growthSuggestionId"
  | "requestedBy"
  | "approvalRequestId"
>;
export interface GrowthTargetRef {
  id: string;
  ownerUserId: string;
  maintainer: boolean;
}

/** Return only a server-derived owner binding. A publish reviewer who is not a
 * maintainer can read the one submitted version, never the rest of the queue. */
export async function growthReviewTargets(tx: Tx, ctx: SkillsCtx, skillId: string) {
  const viewer = tenantOf(tx).userId;
  if (
    !viewer ||
    !(await skillAccess(tx, { userId: viewer, skillId })) ||
    !(await ctx.perms.decide(tx, { kind: "user", userId: viewer }, "skill.use", orgResource())).allowed
  )
    throw notFound();
  const live = await growthExamples(tx, ctx.perms, skillId);
  const refs: GrowthTargetRef[] = [];
  if (live) {
    const { rows } = await tx.execute<{ id: string; owner_user_id: string }>(
      sql`select id,owner_user_id from app.growth_skill_candidates(${skillId})`,
    );
    for (const row of rows) refs.push({ id: row.id, ownerUserId: row.owner_user_id, maintainer: true });
  }
  const { rows } = await tx.execute<{ id: string; owner: string }>(sql`
  select r.id,a.owner_user_id as owner from app.skill_reviews r
   join app.skills k on k.id=r.skill_id and k.scope='unit' and k.scope_unit_id=r.target_unit_id
   join app.skill_versions v on v.id=r.version_id and v.skill_id=r.skill_id and v.manifest_sha256=r.manifest_sha256
   join app.agents a on a.id=v.author_agent_id and a.scope='personal'
   where r.skill_id=${skillId} and r.growth_suggestion_id is not null and r.status='pending'
   and r.kind='promote' and r.expires_at>now() limit 1`);
  const link = rows[0];
  if (link) {
    const review = await readReview(tx, link.id);
    if (
      review?.growthSuggestionId &&
      !refs.some((x) => x.id === review.growthSuggestionId) &&
      (live || (await mayDecideReview(tx, ctx.perms, review, viewer)))
    )
      refs.unshift({ id: review.growthSuggestionId, ownerUserId: link.owner, maintainer: !!live });
  }
  if (!live && !refs.length) throw notFound();
  return refs.slice(0, 50);
}

/** The only model-controlled change is the body. The displayed patch comes
 * directly from the same two complete manifests used by the evaluator. */
export function prepareGrowthReview(pair: Pair) {
  const base = pair.baseline.files.find((f) => f.path === "SKILL.md")?.text;
  const candidate = pair.candidate.files.find((f) => f.path === "SKILL.md")?.text;
  if (
    !base ||
    !candidate ||
    base === candidate ||
    pair.baseline.files.length !== pair.candidate.files.length ||
    pair.baseline.files.some((file, i) => {
      const changed = pair.candidate.files[i];
      return file.path !== changed?.path || (file.path !== "SKILL.md" && file.sha256 !== changed.sha256);
    })
  )
    return null;
  const baseVersion = pair.version.semver,
    candidateVersion = nextSemver({ seq: pair.version.seq, version: baseVersion });
  const diff = createTwoFilesPatch(
    "a/SKILL.md",
    "b/SKILL.md",
    base,
    candidate,
    baseVersion,
    candidateVersion,
    { maxEditLength: 4096, timeout: 150 },
  );
  if (!diff) return null;
  return {
    base,
    candidate,
    baseVersion,
    candidateVersion,
    diff,
    baseHash: pair.baseline.manifestSha256,
    candidateHash: pair.candidate.manifestSha256,
  };
}

export async function stageGrowthPublication(
  tx: Tx,
  ctx: SkillsCtx,
  input: { pair: Pair; suggestionId: string; agentId: string; changelog: string },
) {
  const { pair, suggestionId, agentId, changelog } = input;
  const { skill, version, candidate } = pair;
  // 07.45 (D-14): a built-in catalog skill is never improved by a growth review; refused before anything is staged.
  assertNotCatalog(skill);
  const actorUserId = tenantOf(tx).userId;
  if (
    !actorUserId ||
    skill.scope !== "unit" ||
    !skill.scopeUnitId ||
    !(await isSkillMaintainer(tx, ctx.perms, { skillId: skill.id, userId: actorUserId }))
  )
    throw notFound();
  const check = await growthExamples(tx, ctx.perms, skill.id, true);
  if (
    !check ||
    check.skill.candidateVersionId ||
    check.skill.stableVersionId !== version.id ||
    (await latestVersionOf(tx, skill.id)) !== version.id
  )
    throw conflict("This skill has changed.");
  const changes = prepareGrowthReview(pair);
  if (!changes) throw conflict("This comparison is out of date.");
  // No working copy, install or pin is updated. The normal promotion code
  // owns the only move to stable, including its live reviewer decision.
  const saved = await createSkillVersion(tx, ctx, {
    skillId: skill.id,
    files: candidate.files,
    frontmatter: candidate.frontmatter,
    findings: candidate.findings,
    manifestSha256: changes.candidateHash,
    semver: changes.candidateVersion,
    changelog,
    authorUserId: actorUserId,
    authorAgentId: agentId,
    origin: "agent",
    outsideContent: false,
  });
  const moved =
    await tx.execute(sql`update app.skills set candidate_version_id=${saved.versionId},updated_at=now()
  where id=${skill.id} and stable_version_id=${version.id} and candidate_version_id is null
   and state='active' and scope='unit' and scope_unit_id=${skill.scopeUnitId} returning id`);
  if (!moved.rows.length) throw conflict("Another candidate is being reviewed.");
  const { reviewId } = await requestPromote(tx, ctx, {
    actorUserId,
    skillId: skill.id,
    seq: saved.seq,
    growthSuggestionId: suggestionId,
  });
  const review = await readReview(tx, reviewId);
  if (!review?.approvalRequestId || review.growthSuggestionId !== suggestionId)
    throw conflict("The review could not be opened.");
  return { reviewId, approvalId: review.approvalRequestId, versionId: saved.versionId };
}
