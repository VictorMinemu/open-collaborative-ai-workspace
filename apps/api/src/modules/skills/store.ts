import {
  type PreparedSkillFile,
  type SkillFinding,
  type SkillFrontmatter,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import { type Tx, tenantOf, withSavepoint } from "@ocw/db";
import { sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import type { SkillsCtx } from "./index";
import { installSkillFor } from "./installs";
import { putSkillObject, SkillStorageUnavailableError, skillObjectKey } from "./objects";
import { assertSkillNotCatalog } from "./read-only";

/**
 * Phase 07.27 (D-02, D-04, D-08, D-33, D-35, D-51): writing the store. Every function runs in the caller's own tenant
 * transaction as the person (RLS shows and lets them write only what they own or maintain; never a personal-owner
 * override), under an advisory lock per owner or per skill so caps are read and kept by one writer at a time. Refusals
 * are `HttpError(409, code)` with a § 3.4 code; the caller maps them (the `skill.save` apply turns them into a failed
 * request). Audits carry ids, counts and closed words only, never a name or any text.
 */

/** One version to store: what `prepareSkillVersion` answered, plus who made it and how. */
export interface SkillVersionInput {
  /** Sorted by path (`prepareSkillVersion`'s order); text normalised to LF. */
  files: readonly PreparedSkillFile[];
  frontmatter: SkillFrontmatter;
  manifestSha256: string;
  findings: readonly SkillFinding[];
  semver: string;
  /** Null only for a skill's first version (the DB check). */
  changelog: string | null;
  origin: "editor" | "agent" | "import";
  authorUserId: string;
  authorAgentId: string | null;
  /** D-33: the version came from outside content (a tainted turn, an import). */
  outsideContent: boolean;
}

const refused = (code: string, message: string) => new HttpError(409, code, message);

/** D-28, D-35: the scan as codes and counts only (never a path, a line or a matched text). */
function scanSummary(findings: readonly SkillFinding[]): Record<string, unknown> {
  const codes: Record<string, number> = {};
  let block = 0;
  let warn = 0;
  for (const f of findings) {
    codes[f.code] = (codes[f.code] ?? 0) + f.count;
    if (f.severity === "block") block += 1;
    else warn += 1;
  }
  return { block, warn, codes };
}

async function lock(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** True for a unique violation of `constraint`, direct or wrapped by Drizzle. */
function uniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return (e?.code ?? e?.cause?.code) === "23505" && (e?.constraint ?? e?.cause?.constraint) === constraint;
}

/** A version's files: text into `skill_files`, binaries into object storage under their id-only key. */
async function insertVersionFiles(
  tx: Tx,
  ctx: SkillsCtx,
  p: { organizationId: string; skillId: string; versionId: string; files: readonly PreparedSkillFile[] },
): Promise<void> {
  for (const f of p.files) {
    let objectKey: string | null = null;
    if (f.kind === "binary") {
      if (!ctx.storage) throw new SkillStorageUnavailableError();
      objectKey = skillObjectKey(p.organizationId, p.skillId, f.sha256);
      await putSkillObject(ctx.storage, objectKey, f.bytes);
    }
    await tx.execute(sql`
      insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
      values (${p.organizationId}::uuid, ${p.versionId}::uuid, ${f.path}, ${f.kind},
              ${f.kind === "text" ? (f.text ?? "") : null}, ${objectKey}, ${f.bytes.byteLength}, ${f.sha256})`);
  }
}

/**
 * Stores one immutable version of a skill the caller maintains (RLS: `skill_row_allowed` with write) and answers its
 * id: `seq` = the skill's last + 1 under the skill's lock (`skill_version_cap` past `STORE_SKILL_LIMITS.versions`),
 * text files into `skill_files`, binaries into object storage under their id-only key. Moves no pointer. Audited
 * `skill.version_created` with ids and counts. Phase 07.45 (D-14): a built-in catalog skill is refused first (409
 * `skill_catalog_read_only`), the backstop for every person- or agent-authored path; only the catalog sync writes its
 * versions (`insertCatalogVersion`).
 */
export async function createSkillVersion(
  tx: Tx,
  ctx: SkillsCtx,
  p: SkillVersionInput & { skillId: string },
): Promise<{ versionId: string; seq: number }> {
  await assertSkillNotCatalog(tx, p.skillId);
  const { organizationId } = tenantOf(tx);
  await lock(tx, `skill_versions:${organizationId}:${p.skillId}`);
  const last = await tx.execute(sql`
    select coalesce(max(seq), 0)::int as n from app.skill_versions where skill_id = ${p.skillId}::uuid`);
  const seq = ((last.rows[0] as { n: number } | undefined)?.n ?? 0) + 1;
  if (seq > STORE_SKILL_LIMITS.versions) {
    throw refused("skill_version_cap", `A skill keeps at most ${STORE_SKILL_LIMITS.versions} versions`);
  }
  const bytes = p.files.reduce((n, f) => n + f.bytes.byteLength, 0);
  const inserted = await tx.execute(sql`
    insert into app.skill_versions
      (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id,
       author_agent_id, origin, outside_content, scan, file_count, bytes)
    values (${organizationId}::uuid, ${p.skillId}::uuid, ${seq}, ${p.semver}, ${p.changelog}, ${p.manifestSha256},
            ${JSON.stringify(p.frontmatter)}::jsonb, ${p.authorUserId}::uuid, ${p.authorAgentId}::uuid, ${p.origin},
            ${p.outsideContent}, ${JSON.stringify(scanSummary(p.findings))}::jsonb, ${p.files.length}, ${bytes})
    returning id`);
  const versionId = (inserted.rows[0] as { id: string } | undefined)?.id;
  if (!versionId) throw new Error("skill version insert returned no row");
  await insertVersionFiles(tx, ctx, { organizationId, skillId: p.skillId, versionId, files: p.files });

  await ctx.core.audit.record(tx, {
    action: "skill.version_created",
    resourceType: "skill",
    resourceId: p.skillId,
    actorKind: "user",
    actorId: p.authorUserId,
    userId: p.authorUserId,
    ...(p.authorAgentId ? { agentId: p.authorAgentId } : {}),
    metadata: {
      skillId: p.skillId,
      versionId,
      seq,
      origin: p.origin,
      fileCount: p.files.length,
      bytes,
      outsideContent: p.outsideContent,
      ...(p.authorAgentId ? { agentId: p.authorAgentId } : {}),
    },
  });
  return { versionId, seq };
}

/** One built-in catalog version to store (Phase 07.45): what `catalogSkills()` prepared for one skill. */
export interface CatalogVersionInput {
  skillId: string;
  seq: number;
  files: readonly PreparedSkillFile[];
  frontmatter: SkillFrontmatter;
  manifestSha256: string;
  findings: readonly SkillFinding[];
  semver: string;
  /** Null only for seq 1 (the DB check); later versions carry the generated "Updated with OCW ‹release›" line. */
  changelog: string | null;
}

/**
 * Phase 07.45 (D-06, D-11, D-37): the only writer of `origin = 'catalog'` versions, called by the catalog sync alone
 * (never through `createSkillVersion`, the person-authored path). One immutable version at the given `seq`, authored by
 * nobody (`author_user_id` and `author_agent_id` null), never outside content, with the scan summary and its text
 * files, under the same per-skill lock. Moves no pointer and audits nothing: the sync audits once per run.
 */
export async function insertCatalogVersion(
  tx: Tx,
  ctx: SkillsCtx,
  p: CatalogVersionInput,
): Promise<{ versionId: string }> {
  const { organizationId } = tenantOf(tx);
  await lock(tx, `skill_versions:${organizationId}:${p.skillId}`);
  const bytes = p.files.reduce((n, f) => n + f.bytes.byteLength, 0);
  const inserted = await tx.execute(sql`
    insert into app.skill_versions
      (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id,
       author_agent_id, origin, outside_content, scan, file_count, bytes)
    values (${organizationId}::uuid, ${p.skillId}::uuid, ${p.seq}, ${p.semver}, ${p.changelog}, ${p.manifestSha256},
            ${JSON.stringify(p.frontmatter)}::jsonb, null, null, 'catalog', false,
            ${JSON.stringify(scanSummary(p.findings))}::jsonb, ${p.files.length}, ${bytes})
    returning id`);
  const versionId = (inserted.rows[0] as { id: string } | undefined)?.id;
  if (!versionId) throw new Error("catalog version insert returned no row");
  await insertVersionFiles(tx, ctx, { organizationId, skillId: p.skillId, versionId, files: p.files });
  return { versionId };
}

/**
 * D-04, D-08: a person's new personal skill with its first version, stable at once (personal skills have no
 * candidates), installed for its owner. Under the owner's lock: an active personal skill count at
 * `STORE_SKILL_LIMITS.personalSkills` is `skill_cap_reached`; a name the owner already uses (archived included) is
 * `skill_name_taken` (the partial unique index is the backstop, mapped to the same code). Audited `skill.created`,
 * `skill.version_created` and (through `installSkillFor`) `skill.installed`, ids only.
 */
export async function createPersonalSkill(
  tx: Tx,
  ctx: SkillsCtx,
  p: {
    ownerUserId: string;
    name: string;
    title: string;
    description: string;
    version: Omit<SkillVersionInput, "semver" | "changelog">;
    actorUserId: string;
  },
): Promise<{ skillId: string; versionId: string }> {
  const { organizationId } = tenantOf(tx);
  await lock(tx, `skills_personal:${organizationId}:${p.ownerUserId}`);
  const taken = await tx.execute(sql`
    select 1 from app.skills
     where scope = 'personal' and owner_user_id = ${p.ownerUserId}::uuid and name = ${p.name} limit 1`);
  if (taken.rows.length > 0) throw refused("skill_name_taken", "You already have a skill with this name");
  const count = await tx.execute(sql`
    select count(*)::int as n from app.skills
     where scope = 'personal' and owner_user_id = ${p.ownerUserId}::uuid and state = 'active'`);
  if (((count.rows[0] as { n: number } | undefined)?.n ?? 0) >= STORE_SKILL_LIMITS.personalSkills) {
    throw refused("skill_cap_reached", `You can have ${STORE_SKILL_LIMITS.personalSkills} skills`);
  }

  let skillId: string;
  try {
    skillId = await withSavepoint(
      tx,
      async (sp) => {
        const res = await sp.execute(sql`
          insert into app.skills (organization_id, owner_user_id, scope, name, title, description, outside_content)
          values (${organizationId}::uuid, ${p.ownerUserId}::uuid, 'personal', ${p.name}, ${p.title},
                  ${p.description}, ${p.version.outsideContent})
          returning id`);
        const id = (res.rows[0] as { id: string } | undefined)?.id;
        if (!id) throw new Error("skill insert returned no row");
        return id;
      },
      () => true,
    );
  } catch (err) {
    if (uniqueViolation(err, "skills_personal_name_uq")) {
      throw refused("skill_name_taken", "You already have a skill with this name");
    }
    throw err;
  }

  const { versionId } = await createSkillVersion(tx, ctx, {
    ...p.version,
    skillId,
    semver: "1.0.0",
    changelog: null,
  });
  await tx.execute(sql`
    update app.skills set stable_version_id = ${versionId}::uuid, updated_at = now() where id = ${skillId}::uuid`);
  await ctx.core.audit.record(tx, {
    action: "skill.created",
    resourceType: "skill",
    resourceId: skillId,
    actorKind: "user",
    actorId: p.actorUserId,
    userId: p.actorUserId,
    ...(p.version.authorAgentId ? { agentId: p.version.authorAgentId } : {}),
    metadata: {
      skillId,
      versionId,
      scope: "personal",
      origin: p.version.origin,
      ...(p.version.authorAgentId ? { agentId: p.version.authorAgentId } : {}),
    },
  });
  await installSkillFor(tx, ctx.core, {
    skillId,
    subject: "user",
    subjectId: p.ownerUserId,
    actorUserId: p.actorUserId,
  });
  return { skillId, versionId };
}
