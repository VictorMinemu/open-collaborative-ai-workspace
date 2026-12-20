import {
  detectSensitive,
  GrowthExampleSet,
  type GrowthExamplesUpdate,
  normalizeGrowthLiteral,
  scanSkillVersion,
} from "@ocw/contracts";
import { skillGrowthExamples, skills, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { orgResource, type PermissionService } from "../organization";
import { KNOWN_OCW_TOOLS } from "./drafts";
import type { SkillsCtx } from "./index";
import { maintains } from "./lists";
import { readableSkill } from "./skill-detail";

/** Per-skill test cases are stricter than the editor. A grant to use or edit a
 * person's skill never carries that person's examples. The DB repeats this rule. */
export async function growthExamples(
  tx: Tx,
  perms: PermissionService,
  skillId: string,
  lock = false,
  userId = tenantOf(tx).userId,
) {
  if (
    !userId ||
    (tenantOf(tx).userId !== userId &&
      !(await tx.execute(sql`select 1 where current_setting('app.user_id',true)=${userId}`)).rows.length)
  )
    return null;
  if (lock) {
    // The skill row exists even for revision zero. Serialize it with version changes.
    await tx.select({ id: skills.id }).from(skills).where(eq(skills.id, skillId)).for("update");
  }
  const skill = await readableSkill(tx, userId, skillId);
  if (
    skill.state !== "active" ||
    (skill.access !== "owner" && skill.access !== "maintainer") ||
    (skill.scope === "personal" && skill.ownerUserId !== userId) ||
    !(await maintains(tx, perms, userId, skill)) ||
    !(await perms.decide(tx, { kind: "user", userId }, "skill.use", orgResource())).allowed
  )
    return null;
  const [set] = await tx
    .select({ revision: skillGrowthExamples.revision, examples: skillGrowthExamples.examples })
    .from(skillGrowthExamples)
    .where(eq(skillGrowthExamples.skillId, skillId));
  return { skill, set: GrowthExampleSet.parse(set ?? { revision: 0, examples: [] }) };
}

export async function saveGrowthExamples(
  tx: Tx,
  ctx: SkillsCtx,
  skillId: string,
  input: GrowthExamplesUpdate,
) {
  const { organizationId, userId } = tenantOf(tx);
  const live = await growthExamples(tx, ctx.perms, skillId, true);
  if (!live || !userId) throw notFound();
  if (live.set.revision !== input.expectedVersion)
    throw conflict("These examples changed. Review the latest set.", "growth_examples_changed");
  const examples = input.examples.map((row) => {
    const texts = [row.label, row.prompt, ...row.required, ...row.forbidden];
    if (
      texts.some((value) => detectSensitive(value).findings.length) ||
      scanSkillVersion([{ path: "references/example.md", kind: "text", text: texts.join("\n") }], {
        knownOcwTools: KNOWN_OCW_TOOLS,
      }).some((f) => f.severity === "block")
    )
      throw badRequest("Remove sensitive or executable text before saving.", "unsafe_growth_example");
    return {
      ...row,
      required: row.required.map(normalizeGrowthLiteral),
      forbidden: row.forbidden.map(normalizeGrowthLiteral),
    };
  });
  const set = GrowthExampleSet.parse({ revision: input.expectedVersion + 1, examples });
  const values = { revision: set.revision, examples: set.examples, authorUserId: userId };
  await tx
    .insert(skillGrowthExamples)
    .values({ organizationId, skillId, ...values })
    .onConflictDoUpdate({
      target: [skillGrowthExamples.organizationId, skillGrowthExamples.skillId],
      set: { ...values, updatedAt: sql`now()` },
    });
  await ctx.core.audit.record(tx, {
    actorKind: "user",
    actorId: userId,
    userId,
    resourceType: "skill",
    resourceId: skillId,
    action: "skill.growth_examples_updated",
    result: "success",
    metadata: { revision: set.revision, count: set.examples.length },
  });
  return set;
}
