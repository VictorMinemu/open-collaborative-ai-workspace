import { EventTypes } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { badRequest, conflict, forbidden } from "../../lib/errors";
import type { SkillsCtx } from "./index";
import { maintains, type SkillBase } from "./lists";
import { assertNotCatalog } from "./read-only";
import { notFound, readableSkill } from "./skill-detail";

/**
 * Phase 07.27-27 (D-04, D-05, D-09, D-12, D-26, D-33, D-36; UI-SPEC § 2.6–§ 2.8, U-11): a skill's lifecycle acts. Each
 * runs in the actor's own tenant transaction and starts from the readable set (`app.skill_access`, else the one 404
 * `skill_not_found`), then the maintainer check (else 403 `skill_not_maintainer`). Every act writes one audit row with
 * ids only and one `skill.updated { skillId }` frame on the actor's and the maintainers' `user:` streams.
 *
 * - Roll back (and its Undo) moves the stable pointer to another existing version and writes no version. In a team,
 *   company or project scope it reaches only a version an approved review made stable (the publish or a promote), so
 *   Undo can never promote a candidate nobody reviewed (D-26). Rules keep their pinned version.
 * - Archive and Restore flip what loads: an archived skill leaves every effective set (`app.skill_effective_rows` keeps
 *   active skills only) and Explore, and only its owner, maintainers and editors still read it. Installs stay.
 * - Delete is for a personal skill nobody else has (no share, no install by anyone else, no rule); team, company and
 *   project skills are archived, never deleted. Its objects leave through `skill_object.sweep` (ids only), sent in the
 *   deleting transaction, so the sweep runs only if the delete committed.
 * - Mark as reviewed clears the outside-content flag of one version (the immutability trigger allows exactly that
 *   change, with who and when).
 */

const invalid = (message: string) => badRequest(message, "skill_invalid");
const notMaintainer = () =>
  forbidden("Only the people who maintain this skill can do that", "skill_not_maintainer");
const archived = () => conflict("This skill is archived", "skill_archived");

/**
 * The readable skill the actor maintains: 404 when she cannot read it, 403 when she reads it without maintaining it.
 * `content`: the act changes the skill's content or existence (mark reviewed, delete), refused first for a built-in
 * catalog skill (07.45, D-14: 409 `skill_catalog_read_only`); rollback, archive and restore stay open to it.
 */
async function maintainedSkill(
  ctx: SkillsCtx,
  tx: Tx,
  actorUserId: string,
  skillId: string,
  opts: { content?: boolean } = {},
): Promise<SkillBase> {
  const base = await readableSkill(tx, actorUserId, skillId);
  if (opts.content) assertNotCatalog(base);
  if (!(await maintains(tx, ctx.perms, actorUserId, base))) throw notMaintainer();
  return base;
}

/** At most this many maintainers get a frame per act (a company skill is maintained by every admin). */
const MAX_FRAMED_MAINTAINERS = 500;

/**
 * Who maintains the skill (D-05), besides the actor: its owner, `edit` grantees (people, and members of a granted
 * unit), the leads of its unit or an ancestor, the creator of its project and the admins, each confirmed by
 * `app.skill_maintainer`. Ids only, bounded.
 */
async function maintainerIds(tx: Tx, skillId: string): Promise<string[]> {
  const res = await tx.execute(sql`
    with s as (
      select k.id, k.owner_user_id, k.scope, u.path, u.kind, u.created_by
        from app.skills k left join app.org_units u on u.id = k.scope_unit_id
       where k.id = ${skillId}::uuid),
    candidates as (
      select s.owner_user_id as user_id from s
      union
      select sh.grantee_user_id from app.skill_shares sh
       where sh.skill_id = ${skillId}::uuid and sh.access = 'edit' and sh.grantee_user_id is not null
      union
      select um.user_id from app.skill_shares sh
        join app.org_units ou on ou.organization_id = sh.organization_id
         and ((ou.kind <> 'project' and sh.grantee_unit_id = any(ou.path))
              or (ou.kind = 'project' and ou.id = sh.grantee_unit_id))
        join app.unit_memberships um on um.organization_id = ou.organization_id and um.unit_id = ou.id
       where sh.skill_id = ${skillId}::uuid and sh.access = 'edit' and sh.grantee_unit_id is not null
      union
      select um.user_id from s
        join app.unit_memberships um on um.role = 'lead' and um.unit_id = any(s.path)
       where s.scope <> 'personal'
      union
      select s.created_by from s where s.scope = 'project'
      union
      select om.user_id from s
        join app.org_members om on om.role = 'admin' and om.deactivated_at is null
       where s.scope <> 'personal')
    select c.user_id from candidates c
     where c.user_id is not null and app.skill_maintainer(${skillId}::uuid, c.user_id)
     order by c.user_id
     limit ${MAX_FRAMED_MAINTAINERS}`);
  return (res.rows as { user_id: string }[]).map((r) => r.user_id);
}

/** One `skill.updated { skillId }` frame on each of these `user:` streams, locked in ascending order first. */
async function frameUsers(
  ctx: SkillsCtx,
  tx: Tx,
  skillId: string,
  userIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(userIds)].sort();
  await ctx.core.realtime.lockStreams(
    tx,
    ids.map((id) => `user:${id}`),
  );
  for (const id of ids) {
    await ctx.core.realtime.appendEvent(tx, `user:${id}`, EventTypes.skillUpdated, { skillId });
  }
}

async function frameMaintainers(ctx: SkillsCtx, tx: Tx, skillId: string, actorUserId: string): Promise<void> {
  await frameUsers(ctx, tx, skillId, [actorUserId, ...(await maintainerIds(tx, skillId))]);
}

async function audit(
  ctx: SkillsCtx,
  tx: Tx,
  action: string,
  skillId: string,
  actorUserId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await ctx.core.audit.record(tx, {
    action,
    resourceType: "skill",
    resourceId: skillId,
    actorKind: "user",
    actorId: actorUserId,
    userId: actorUserId,
    metadata,
  });
}

type VersionRow = { id: string; seq: number; outside_content: boolean };

/** The skill's version `seq` (RLS: only what the actor reads), or null. */
async function versionBySeq(tx: Tx, skillId: string, seq: number): Promise<VersionRow | null> {
  const res = await tx.execute(sql`
    select id, seq, outside_content from app.skill_versions
     where skill_id = ${skillId}::uuid and seq = ${seq}`);
  return (res.rows[0] as VersionRow | undefined) ?? null;
}

/**
 * `POST /skills/:id/rollback { seq }` (D-04, U-11): makes version `seq` stable again, without a new version. Refusals:
 * 404, 403, 409 `skill_archived`, 400 `skill_invalid` (no such version, already stable, or, in a team, company or
 * project scope, a version no approved review made stable). 07.45 (D-15): any version of a catalog row (origin
 * `catalog` on a skill whose `catalog_key` is set) is a valid target. Audited `skill.rolled_back { skillId,
 * fromVersionId, toVersionId }`.
 */
export async function rollbackSkill(
  tx: Tx,
  ctx: SkillsCtx,
  p: { actorUserId: string; skillId: string; seq: number },
): Promise<void> {
  const base = await maintainedSkill(ctx, tx, p.actorUserId, p.skillId);
  if (base.state !== "active") throw archived();
  // Under the skill's version lock, so a concurrent save or promote never interleaves with the pointer move.
  const { organizationId } = tenantOf(tx);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`skill_versions:${organizationId}:${base.id}`}, 0))`,
  );
  const current = await tx.execute(sql`
    select stable_version_id from app.skills where id = ${base.id}::uuid for update`);
  const fromVersionId = (current.rows[0] as { stable_version_id: string | null } | undefined)
    ?.stable_version_id;
  const version = await versionBySeq(tx, base.id, p.seq);
  if (!version) throw invalid("That version does not exist");
  if (version.id === fromVersionId) throw invalid("That version is already stable");
  if (base.scope !== "personal") {
    const approved = await tx.execute(sql`
      select 1 from app.skill_reviews
       where skill_id = ${base.id}::uuid and version_id = ${version.id}::uuid and status = 'approved'
      union all
      select 1 from app.skill_versions v
        join app.skills s on s.id = v.skill_id
       where v.id = ${version.id}::uuid and v.origin = 'catalog' and s.catalog_key is not null
       limit 1`);
    if (approved.rows.length === 0) throw invalid("Only a version a review approved can be stable");
  }
  await tx.execute(sql`
    update app.skills set stable_version_id = ${version.id}::uuid, updated_at = now() where id = ${base.id}::uuid`);
  await audit(ctx, tx, "skill.rolled_back", base.id, p.actorUserId, {
    skillId: base.id,
    fromVersionId: fromVersionId ?? null,
    toVersionId: version.id,
  });
  await frameMaintainers(ctx, tx, base.id, p.actorUserId);
}

/**
 * `POST /skills/:id/archive` (D-09): the skill stops loading everywhere and leaves Explore; installs and rules stay, so
 * Restore brings everything back. 409 `skill_archived` when it already is. Audited `skill.archived { skillId }`.
 */
export async function archiveSkill(
  tx: Tx,
  ctx: SkillsCtx,
  p: { actorUserId: string; skillId: string },
): Promise<void> {
  const base = await maintainedSkill(ctx, tx, p.actorUserId, p.skillId);
  if (base.state !== "active") throw archived();
  await tx.execute(sql`
    update app.skills set state = 'archived', archived_at = now(), archived_by = ${p.actorUserId}::uuid,
                          updated_at = now()
     where id = ${base.id}::uuid`);
  await audit(ctx, tx, "skill.archived", base.id, p.actorUserId, { skillId: base.id });
  await frameMaintainers(ctx, tx, base.id, p.actorUserId);
}

/** `POST /skills/:id/restore` (D-09): undoes Archive. 400 `skill_invalid` when it is not archived. Audited. */
export async function restoreSkill(
  tx: Tx,
  ctx: SkillsCtx,
  p: { actorUserId: string; skillId: string },
): Promise<void> {
  const base = await maintainedSkill(ctx, tx, p.actorUserId, p.skillId);
  if (base.state !== "archived") throw invalid("This skill is not archived");
  await tx.execute(sql`
    update app.skills set state = 'active', archived_at = null, archived_by = null, updated_at = now()
     where id = ${base.id}::uuid`);
  await audit(ctx, tx, "skill.restored", base.id, p.actorUserId, { skillId: base.id });
  await frameMaintainers(ctx, tx, base.id, p.actorUserId);
}

/**
 * Whether anyone but the owner has the personal skill: a share (to a person or a unit), an install by another person or
 * by a bot, or a rule. What `DELETE` refuses with `skill_shared_with_others` and the page's Delete act is disabled by.
 */
export async function skillHeldByOthers(tx: Tx, skillId: string, ownerUserId: string): Promise<boolean> {
  const res = await tx.execute(sql`
    select exists (select 1 from app.skill_shares where skill_id = ${skillId}::uuid)
        or exists (select 1 from app.skill_installs
                    where skill_id = ${skillId}::uuid
                      and not (subject = 'user' and subject_id = ${ownerUserId}::uuid)) as held`);
  return (res.rows[0] as { held: boolean } | undefined)?.held === true;
}

/**
 * `DELETE /skills/:id` (D-09, D-36): removes a personal skill its owner alone has, with every version, file, install,
 * working copy, draft, review and use (the foreign keys cascade). A team, company or project skill is archived, never
 * deleted (400 `skill_invalid`); only the owner deletes (an editor gets 403); a skill anyone else has is 409
 * `skill_shared_with_others`. `skill.deleted { skillId }` is written before the row goes, and `skill_object.sweep`
 * `{ organizationId, skillId }` is sent in the same transaction, so the objects go only once the delete committed.
 */
export async function deleteSkill(
  tx: Tx,
  ctx: SkillsCtx,
  p: { actorUserId: string; skillId: string },
): Promise<void> {
  const base = await maintainedSkill(ctx, tx, p.actorUserId, p.skillId, { content: true });
  if (base.scope !== "personal") throw invalid("Team, company and project skills are archived, not deleted");
  if (base.access !== "owner") throw notMaintainer();
  await tx.execute(sql`select 1 from app.skills where id = ${base.id}::uuid for update`);
  // A personal skill always has an owner, and only its owner gets here (`access === "owner"`).
  if (await skillHeldByOthers(tx, base.id, base.ownerUserId ?? p.actorUserId)) {
    throw conflict("Someone else has this skill", "skill_shared_with_others");
  }
  const { organizationId } = tenantOf(tx);
  await audit(ctx, tx, "skill.deleted", base.id, p.actorUserId, { skillId: base.id });
  await frameUsers(ctx, tx, base.id, [p.actorUserId]);
  const removed = await tx.execute(sql`delete from app.skills where id = ${base.id}::uuid returning id`);
  if (removed.rows.length === 0) throw notFound();
  await ctx.core.jobs.sendInTx(tx, "skill_object.sweep", { organizationId, skillId: base.id });
}

/**
 * `POST /skills/:id/versions/:seq/reviewed` (D-12, D-33): a maintainer confirms she read version `seq` that came from
 * outside content; its flag clears (and the skill's mirror when it is the stable version). Other versions keep theirs.
 * 404 for a version she cannot see, 400 `skill_invalid` for a version without the flag. Audited `skill.marked_reviewed
 * { skillId, versionId }`.
 */
export async function markVersionReviewed(
  tx: Tx,
  ctx: SkillsCtx,
  p: { actorUserId: string; skillId: string; seq: number },
): Promise<void> {
  const base = await maintainedSkill(ctx, tx, p.actorUserId, p.skillId, { content: true });
  const version = await versionBySeq(tx, base.id, p.seq);
  if (!version) throw notFound();
  if (!version.outside_content) throw invalid("This version is not marked as outside content");
  await tx.execute(sql`
    update app.skill_versions
       set outside_content = false, reviewed_at = now(), reviewed_by = ${p.actorUserId}::uuid
     where id = ${version.id}::uuid`);
  await tx.execute(sql`
    update app.skills set outside_content = false, updated_at = now()
     where id = ${base.id}::uuid and stable_version_id = ${version.id}::uuid`);
  await audit(ctx, tx, "skill.marked_reviewed", base.id, p.actorUserId, {
    skillId: base.id,
    versionId: version.id,
  });
  await frameMaintainers(ctx, tx, base.id, p.actorUserId);
}
