import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";

/**
 * Phase 07.45 (D-09, D-14; SKP-05): a built-in catalog skill (a row with a `catalog_key`) is read-only in content. Every
 * content write (working copy, new version, share, publish or promote, review decision, mark reviewed, delete, an
 * update draft's Save, a memory-growth update, an import update, an agent's update draft) refuses it with 409
 * `skill_catalog_read_only`, first, before any staging work; the person-authored version insert refuses it again as the
 * backstop for any path added later. The refusal lives in the API, never in `app.skill_access` or a policy (D-09):
 * reading, installing, pinning, the channel, Required, archive, restore and rollback keep working. Only the catalog
 * sync writes catalog versions (`insertCatalogVersion`).
 */

export const SKILL_CATALOG_READ_ONLY = "skill_catalog_read_only" as const;

/** The one refusal for a content write on a catalog skill. */
export const catalogReadOnly = (): HttpError =>
  new HttpError(409, SKILL_CATALOG_READ_ONLY, "Built-in Tandem skills cannot be changed");

/** Whether `base` is a built-in catalog skill. */
export function isCatalogSkill(base: { catalogKey: string | null }): boolean {
  return base.catalogKey !== null;
}

/** Refuses a content write on a skill row already read (with its `catalogKey`). */
export function assertNotCatalog(base: { catalogKey: string | null }): void {
  if (isCatalogSkill(base)) throw catalogReadOnly();
}

/**
 * Refuses a content write on `skillId` when it is a catalog skill: one read of its `catalog_key` as the caller (RLS
 * applies; a row the caller cannot see is no catalog row for her, and catalog rows are company rows every member reads).
 */
export async function assertSkillNotCatalog(tx: Tx, skillId: string): Promise<void> {
  const res = await tx.execute(sql`
    select catalog_key from app.skills where id = ${skillId}::uuid`);
  const row = res.rows[0] as { catalog_key: string | null } | undefined;
  if (row) assertNotCatalog({ catalogKey: row.catalog_key });
}
