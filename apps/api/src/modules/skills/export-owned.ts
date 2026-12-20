import { skillFiles, skills, skillVersions, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { bindExportSource, inlineDocument } from "../../lib/export-origin";
import { loadSkillVersionFiles } from "./files";
import { readableSkill } from "./skill-detail";

/** Only a complete, stable, owner-authored private skill. Exclude any
 * imported or agent-produced ancestor, even after editing and review.
 * Binary files never enter loadSkillVersionFiles here. This transaction
 * cannot do network I/O or mistake an extract for a full inspection. */
export async function ownedSkillExport(tx: Tx, id: string, pin = false) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  try {
    const current = await readableSkill(tx, userId, id);
    if (current.scope !== "personal" || current.ownerUserId !== userId) return null;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 404) return null;
    throw error;
  }
  const query = tx
    .select({ skill: skills, version: skillVersions, stamp: sql<string>`${skills}.xmin::text` })
    .from(skills)
    .innerJoin(
      skillVersions,
      and(eq(skillVersions.id, skills.stableVersionId), eq(skillVersions.skillId, skills.id)),
    )
    .where(
      and(
        eq(skills.id, id),
        eq(skills.ownerUserId, userId),
        eq(skills.scope, "personal"),
        eq(skills.state, "active"),
        isNull(skills.archivedAt),
        isNull(skills.source),
        eq(skills.outsideContent, false),
        eq(skillVersions.origin, "editor"),
        eq(skillVersions.authorUserId, userId),
        isNull(skillVersions.authorAgentId),
        eq(skillVersions.outsideContent, false),
        sql`not exists(select from app.skill_versions old where old.skill_id=${id} and old.seq<=${skillVersions.seq} and
        (old.author_user_id<>${userId} or old.author_agent_id is not null or old.origin<>'editor' or old.outside_content))`,
        sql`not exists(select from ${skillFiles} where ${skillFiles.versionId}=${skillVersions.id} and ${skillFiles.kind}<>'text')`,
      ),
    );
  const [row] = await (pin ? query.for("share", { of: skills }) : query);
  if (!row) return null;
  const { version, skill, stamp } = row;
  const files = await loadSkillVersionFiles(tx, null, version.id);
  const entries = files.map((file) => {
    const entry = inlineDocument(file.path, "text/plain", file.content);
    if (file.kind !== "text" || entry.bytes !== file.bytes || entry.digest !== file.sha256)
      throw new Error("Inconsistent private skill version");
    return entry;
  });
  if (
    !entries.length ||
    entries.length !== version.fileCount ||
    entries.reduce((n, e) => n + e.bytes, 0) !== version.bytes ||
    !entries.some((e) => e.name === "SKILL.md")
  )
    return null;
  return bindExportSource(
    tx,
    { sourceId: id, sourceKind: "skill", revision: version.seq, label: skill.title, entries },
    {
      revision: [version.id, version.manifestSha256],
      origin: [version.authorUserId, version.origin],
      rights: [stamp, skill.scope],
    },
  );
}
