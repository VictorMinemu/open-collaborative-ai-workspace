import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { JobData } from "../../lib/jobs";
import { type Catalog, type CatalogSkill, catalogSkills } from "./catalog";
import type { SkillsCtx } from "./index";
import { insertCatalogVersion } from "./store";

/**
 * Phase 07.45 (D-05, D-06, D-10, D-11, D-13, D-37): the one seam that materializes the build's skill catalog
 * (`catalog.ts`) into one organization, as the `skills.catalog_sync` job (ids only: `{ organizationId }`).
 *
 * One user-less tenant transaction of the organization (`withTenant({ organizationId, userId: null })`): the skills
 * policies admit company-scope rows without a person, so no SECURITY DEFINER writes anything. Under a per-organization
 * advisory lock it reads the organization's catalog rows `for update`, then per catalog skill:
 * - no row yet: a company row owned by nobody (`scope = 'org'`, `owner_user_id` null, `catalog_key` = the name,
 *   `catalog_sha256` = the build's manifest hash) and its seq-1 `catalog` version (`insertCatalogVersion`, the only
 *   writer of that origin) as its stable;
 * - a row whose `catalog_sha256` equals the build's hash: left alone (D-13, D-31: an unchanged build never moves
 *   stable, so a second run changes nothing and audits nothing).
 * Sync never installs a catalog skill for anyone. When something changed it records one `skill.catalog_synced`
 * (system actor, the organization as resource, counts and the build hash only; never a skill name or text).
 */

/** What one run changed; every count but `created` is filled by the update, revert and archive branch (07.45-03). */
export interface CatalogSyncCounts {
  created: number;
  updated: number;
  reverted: number;
  archived: number;
  restored: number;
}

interface CatalogRow {
  id: string;
  catalog_key: string;
  catalog_sha256: string;
  state: "active" | "archived";
  archived_by: string | null;
}

/** A new catalog row and its first version, stable at once (D-05, D-06). */
async function createCatalogSkill(tx: Tx, ctx: SkillsCtx, organizationId: string, skill: CatalogSkill) {
  const inserted = await tx.execute(sql`
    insert into app.skills
      (organization_id, owner_user_id, scope, scope_unit_id, name, title, description, state, catalog_key,
       catalog_sha256)
    values (${organizationId}::uuid, null, 'org', null, ${skill.name}, ${skill.title}, ${skill.description}, 'active',
            ${skill.name}, ${skill.manifestSha256})
    returning id`);
  const skillId = (inserted.rows[0] as { id: string } | undefined)?.id;
  if (!skillId) throw new Error("catalog skill insert returned no row");
  const { versionId } = await insertCatalogVersion(tx, ctx, {
    skillId,
    seq: 1,
    files: skill.files,
    frontmatter: skill.frontmatter,
    manifestSha256: skill.manifestSha256,
    findings: skill.findings,
    semver: skill.semver,
    changelog: null,
  });
  await tx.execute(
    sql`update app.skills set stable_version_id = ${versionId}::uuid where id = ${skillId}::uuid`,
  );
}

/**
 * A row whose recorded hash differs from the build's (a forward update or a revert, D-11, D-31) and rows the build no
 * longer ships (D-12) are the next plan's (07.45-03). Until then this branch refuses nothing and changes nothing, so a
 * build change leaves the rows as they are and the run stays a no-op for them.
 */
function pendingCatalogChange(_row: CatalogRow, _skill: CatalogSkill | undefined): void {}

export async function handleCatalogSync(
  ctx: SkillsCtx,
  data: JobData<"skills.catalog_sync">,
  catalog?: Catalog,
): Promise<CatalogSyncCounts> {
  const built = catalog ?? (await catalogSkills());
  const { organizationId } = data;
  return ctx.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`skills.catalog_sync:${organizationId}`}, 0))`,
    );
    const res = await tx.execute(sql`
      select id, catalog_key, catalog_sha256, state, archived_by from app.skills
       where organization_id = ${organizationId}::uuid and catalog_key is not null
       order by catalog_key
       for update`);
    const rows = new Map((res.rows as unknown as CatalogRow[]).map((r) => [r.catalog_key, r]));

    const counts: CatalogSyncCounts = { created: 0, updated: 0, reverted: 0, archived: 0, restored: 0 };
    for (const skill of built.skills.values()) {
      const row = rows.get(skill.name);
      if (!row) {
        await createCatalogSkill(tx, ctx, organizationId, skill);
        counts.created += 1;
        continue;
      }
      if (row.catalog_sha256 === skill.manifestSha256) continue;
      pendingCatalogChange(row, skill);
    }
    for (const row of rows.values()) {
      if (!built.skills.has(row.catalog_key)) pendingCatalogChange(row, undefined);
    }

    const changed = Object.values(counts).some((n) => n > 0);
    if (changed) {
      await ctx.core.audit.record(tx, {
        action: "skill.catalog_synced",
        actorKind: "system",
        actorId: null,
        userId: null,
        resourceType: "organization",
        resourceId: organizationId,
        metadata: { buildHash: built.buildHash, ...counts },
      });
    }
    return counts;
  });
}
