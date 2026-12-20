import { createHash } from "node:crypto";
import {
  detectSensitive,
  normalizeSkillText,
  prepareSkillVersion,
  type SkillVersionInputFile,
} from "@ocw/contracts";
import { skills, skillVersions, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { KNOWN_OCW_TOOLS } from "./drafts";
import { loadSkillVersionFiles, type SkillVersionFile } from "./files";
import type { SkillsCtx } from "./index";

/** Derive both manifests from stored bytes. An unsupported file, a missing
 * object or stale version invalidates the whole comparison. A model can only
 * supply a new body, never frontmatter, files, counts, paths or hashes. */
export async function prepareGrowthVersions(files: SkillVersionFile[], expected: string, body: string) {
  if (!body.trim() || detectSensitive(body).findings.length) return null;
  const inputs: SkillVersionInputFile[] = [];
  for (const file of files) {
    if (
      file.bytes !== file.content.byteLength ||
      createHash("sha256").update(file.content).digest("hex") !== file.sha256
    )
      return null;
    if (file.kind === "binary") inputs.push({ path: file.path, kind: "binary", bytes: file.content });
    else inputs.push({ path: file.path, kind: "text", text: Buffer.from(file.content).toString("utf8") });
  }
  const baseline = await prepareSkillVersion(inputs, { knownOcwTools: KNOWN_OCW_TOOLS });
  if (!baseline.ok || baseline.blocked || baseline.manifestSha256 !== expected || !baseline.body.trim())
    return null;
  const main = inputs.find((f) => f.path === "SKILL.md");
  if (main?.kind !== "text" || !main.text.endsWith(baseline.body)) return null;
  main.text = main.text.slice(0, -baseline.body.length) + normalizeSkillText(body);
  const candidate = await prepareSkillVersion(inputs, { knownOcwTools: KNOWN_OCW_TOOLS });
  if (
    !candidate.ok ||
    candidate.blocked ||
    candidate.manifestSha256 === expected ||
    candidate.body !== normalizeSkillText(body)
  )
    return null;
  return { baseline, candidate };
}

export async function growthVersionPair(
  tx: Tx,
  ctx: SkillsCtx,
  p: { skillId: string; baseVersionId: string; body: string },
) {
  const [current] = await tx
    .select({ skill: skills, version: skillVersions })
    .from(skills)
    .innerJoin(
      skillVersions,
      and(eq(skillVersions.id, skills.stableVersionId), eq(skillVersions.skillId, skills.id)),
    )
    .where(
      and(
        eq(skills.id, p.skillId),
        eq(skillVersions.id, p.baseVersionId),
        eq(skills.state, "active"),
        eq(skills.outsideContent, false),
        eq(skillVersions.outsideContent, false),
        sql`${skillVersions.origin} <> 'import'`,
      ),
    );
  if (!current) return null;
  const files = await loadSkillVersionFiles(tx, ctx.storage, p.baseVersionId);
  const pair = await prepareGrowthVersions(files, current.version.manifestSha256, p.body);
  if (
    !pair ||
    pair.candidate.frontmatter.name !== current.skill.name ||
    pair.baseline.fileCount !== current.version.fileCount ||
    pair.baseline.bytes !== current.version.bytes
  )
    return null;
  return { ...pair, skill: current.skill, version: current.version };
}
