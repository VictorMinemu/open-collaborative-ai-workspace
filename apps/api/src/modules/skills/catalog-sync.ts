import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";
import { type Catalog, type CatalogSkill, catalogSkills } from "./catalog";
import type { SkillsCtx } from "./index";
import { insertCatalogVersion } from "./store";

/**
 * Phase 07.45 (D-05, D-06, D-10, D-11, D-12, D-13, D-31, D-37): the one seam that materializes the build's skill catalog
 * (`catalog.ts`) into one organization, as the `skills.catalog_sync` job (ids only: `{ organizationId }`).
 *
 * One user-less tenant transaction of the organization (`withTenant({ organizationId, userId: null })`): the skills
 * policies admit company-scope rows without a person, so no SECURITY DEFINER writes anything. Under a per-organization
 * advisory lock it reads the organization's catalog rows `for update`, then per catalog skill:
 * - no row yet: a company row owned by nobody (`scope = 'org'`, `owner_user_id` null, `catalog_key` = the name,
 *   `catalog_sha256` = the build's manifest hash) and its seq-1 `catalog` version (`insertCatalogVersion`, the only
 *   writer of that origin) as its stable;
 * - a row an admin archived (`archived_by` set): never touched, neither its state nor its versions (D-12);
 * - a row whose `catalog_sha256` equals the build's hash: left alone (D-13, D-31: the comparison is with the hash sync
 *   last applied, never with stable, so an unchanged build never moves stable and a maintainer's rollback survives);
 * - otherwise, a version of the skill with the build's hash already exists (a revert): stable moves to it and nothing is
 *   inserted; else the next version (`seq + 1`, changelog `Updated with OCW <version>`) is inserted and made stable.
 * A row the build no longer ships is archived by sync (`archived_by` stays null) and stops loading; when it returns,
 * sync restores it (only the rows it archived itself) and then applies the content rule. Installs are never touched:
 * pins stay on their version, the others follow stable. Sync never installs a catalog skill for anyone. When something
 * changed it records one `skill.catalog_synced` (system actor, the organization as resource, counts and the build hash
 * only; never a skill name or text).
 */

/** What one run changed (each count is a number of catalog rows). */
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

const NO_COUNTS = (): CatalogSyncCounts => ({
  created: 0,
  updated: 0,
  reverted: 0,
  archived: 0,
  restored: 0,
});

/** The skill's versions are written under this lock (`store.ts` takes it too); reentrant within the transaction. */
async function lockVersions(tx: Tx, organizationId: string, skillId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`skill_versions:${organizationId}:${skillId}`}, 0))`,
  );
}

/**
 * D-11, D-31: the row's recorded hash differs from the build's. A version with the build's hash already exists (the
 * build went back to earlier content): stable moves to it, nothing is inserted. Else the next version is inserted and
 * made stable. Either way `catalog_sha256` records what this run applied.
 */
async function applyCatalogContent(
  tx: Tx,
  ctx: SkillsCtx,
  organizationId: string,
  row: CatalogRow,
  skill: CatalogSkill,
): Promise<"updated" | "reverted"> {
  await lockVersions(tx, organizationId, row.id);
  const existing = await tx.execute(sql`
    select id from app.skill_versions
     where skill_id = ${row.id}::uuid and manifest_sha256 = ${skill.manifestSha256}`);
  let versionId = (existing.rows[0] as { id: string } | undefined)?.id;
  const outcome = versionId ? "reverted" : "updated";
  if (!versionId) {
    const last = await tx.execute(sql`
      select coalesce(max(seq), 0)::int as seq from app.skill_versions where skill_id = ${row.id}::uuid`);
    const seq = ((last.rows[0] as { seq: number } | undefined)?.seq ?? 0) + 1;
    ({ versionId } = await insertCatalogVersion(tx, ctx, {
      skillId: row.id,
      seq,
      files: skill.files,
      frontmatter: skill.frontmatter,
      manifestSha256: skill.manifestSha256,
      findings: skill.findings,
      semver: skill.semver,
      changelog: `Updated with Tandem ${skill.semver}`,
    }));
  }
  await tx.execute(sql`
    update app.skills
       set stable_version_id = ${versionId}::uuid, catalog_sha256 = ${skill.manifestSha256}, title = ${skill.title},
           description = ${skill.description}, updated_at = now()
     where id = ${row.id}::uuid`);
  return outcome;
}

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
    // Lock order (Pitfall 2): a rollback takes a skill's version lock, then its row. Sync takes the version locks of the
    // rows whose content it will change first, in id order, and only then the rows, so the two never wait on each other
    // in a cycle.
    const pre = await tx.execute(sql`
      select id, catalog_key, catalog_sha256, archived_by from app.skills
       where organization_id = ${organizationId}::uuid and catalog_key is not null
       order by id`);
    for (const r of pre.rows as unknown as CatalogRow[]) {
      const skill = built.skills.get(r.catalog_key);
      if (skill && r.archived_by === null && r.catalog_sha256 !== skill.manifestSha256) {
        await lockVersions(tx, organizationId, r.id);
      }
    }
    const res = await tx.execute(sql`
      select id, catalog_key, catalog_sha256, state, archived_by from app.skills
       where organization_id = ${organizationId}::uuid and catalog_key is not null
       order by catalog_key
       for update`);
    const rows = new Map((res.rows as unknown as CatalogRow[]).map((r) => [r.catalog_key, r]));

    const counts = NO_COUNTS();
    for (const skill of built.skills.values()) {
      const row = rows.get(skill.name);
      if (!row) {
        await createCatalogSkill(tx, ctx, organizationId, skill);
        counts.created += 1;
        continue;
      }
      // D-12: an admin's archive is final for sync; it never restores the row nor changes its versions.
      if (row.archived_by !== null) continue;
      if (row.state === "archived") {
        // Archived by sync (archived_by null) and back in the build: restore it (RESEARCH Open Question 6).
        await tx.execute(sql`
          update app.skills set state = 'active', archived_at = null, updated_at = now()
           where id = ${row.id}::uuid and archived_by is null`);
        counts.restored += 1;
      }
      if (row.catalog_sha256 === skill.manifestSha256) continue;
      counts[await applyCatalogContent(tx, ctx, organizationId, row, skill)] += 1;
    }
    for (const row of rows.values()) {
      if (built.skills.has(row.catalog_key)) continue;
      if (row.state !== "active" || row.archived_by !== null) continue;
      // D-12: no longer shipped. Archived by sync (archived_by stays null), so it stops loading and a return restores it.
      await tx.execute(sql`
        update app.skills set state = 'archived', archived_at = now(), updated_at = now()
         where id = ${row.id}::uuid and archived_by is null`);
      counts.archived += 1;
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

/** The window in which the same organization and build queue at most one job (D-37; RESEARCH Pitfall 1). */
export const CATALOG_SYNC_SINGLETON_SECONDS = 3600;
const ORGANIZATIONS_PAGE = 500;

/** A failure's code or class name, never its message (which may carry SQL or values). */
function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return err instanceof Error ? err.name : "Error";
}

/**
 * D-10, D-37: queues one `skills.catalog_sync` for `organizationId` in a user-less tenant transaction. The job is keyed
 * by organization and build (`singletonKey`) and throttled for an hour (`singletonSeconds`: a `standard` queue does not
 * dedupe on the key alone), so a rolling restart with the same build queues nothing more, while a new build queues at
 * once. `catalog` defaults to the shipped one (a test passes another build).
 */
export async function enqueueCatalogSync(
  core: Pick<Core, "db" | "jobs">,
  organizationId: string,
  catalog?: Catalog,
): Promise<void> {
  const built = catalog ?? (await catalogSkills());
  await core.db.withTenant({ organizationId, userId: null }, (tx) =>
    core.jobs.sendInTx(
      tx,
      "skills.catalog_sync",
      { organizationId },
      {
        singletonKey: `skills.catalog_sync:${organizationId}:${built.buildHash.slice(0, 12)}`,
        singletonSeconds: CATALOG_SYNC_SINGLETON_SECONDS,
      },
    ),
  );
}

/**
 * D-10: at API start, one `skills.catalog_sync` per organization, paged through the ids-only lister
 * `app.skill_catalog_orgs` (keyset on the last id). One organization's failure is logged (its id and the error code)
 * and the rest still queue. Answers how many were queued (sent; a deduped send counts too).
 */
export async function enqueueCatalogSyncForAll(
  core: Pick<Core, "db" | "jobs" | "log">,
  catalog?: Catalog,
): Promise<number> {
  const built = catalog ?? (await catalogSkills());
  let after: string | null = null;
  let sent = 0;
  for (;;) {
    const page: { rows: Array<{ organization_id: string }> } = await core.db.pool.query<{
      organization_id: string;
    }>("select organization_id from app.skill_catalog_orgs($1, $2)", [after, ORGANIZATIONS_PAGE]);
    for (const { organization_id: organizationId } of page.rows) {
      try {
        await enqueueCatalogSync(core, organizationId, built);
        sent += 1;
      } catch (err) {
        core.log.warn({ organizationId, code: codeOf(err) }, "catalog sync enqueue failed");
      }
    }
    const last: { organization_id: string } | undefined = page.rows.at(-1);
    if (page.rows.length < ORGANIZATIONS_PAGE || !last) return sent;
    after = last.organization_id;
  }
}
