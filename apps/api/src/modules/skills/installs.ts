import { STORE_SKILL_LIMITS } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { skillAccess } from "./access";

/**
 * Phase 07.27-06 (D-08, D-17, D-35): a person's or a bot's own installs of skills (`app.skill_installs` rows with
 * subject `user` / `agent`, never mandatory; the unit, company and project rules are the mandatory rows other plans
 * write). Every act runs in the caller's transaction under a per-subject advisory lock, so two concurrent installs never
 * pass the cap together, and is audited with ids, the closed subject and the channel only (never a name).
 *
 * These helpers decide what holds for every caller (the skill must be readable by the actor and, for a person, by that
 * person; the cap; a mandatory skill is not uninstalled); whether the actor may manage the subject at all (a bot's
 * sponsor, the person themself) is the calling route's decision.
 */

export type InstallSubject = "user" | "agent";

export interface SkillInstallRow {
  id: string;
  skillId: string;
  subject: InstallSubject;
  subjectId: string;
  channel: "stable" | "candidate";
  pinnedVersionId: string | null;
  mandatory: boolean;
}

type InstallTarget = { skillId: string; subject: InstallSubject; subjectId: string; actorUserId: string };

const notFound = () => new HttpError(404, "skill_not_found", "Skill not found");

type DbInstall = {
  id: string;
  skill_id: string;
  subject: string;
  subject_id: string;
  channel: string;
  pinned_version_id: string | null;
  mandatory: boolean;
};

const rowOf = (r: DbInstall): SkillInstallRow => ({
  id: r.id,
  skillId: r.skill_id,
  subject: r.subject === "agent" ? "agent" : "user",
  subjectId: r.subject_id,
  channel: r.channel === "candidate" ? "candidate" : "stable",
  pinnedVersionId: r.pinned_version_id,
  mandatory: r.mandatory,
});

/** Serialises every install act of one subject (its cap and its rows) for the rest of the transaction. */
async function lockSubject(tx: Tx, subject: InstallSubject, subjectId: string): Promise<void> {
  const { organizationId } = tenantOf(tx);
  const key = `skill_installs:${organizationId}:${subject}:${subjectId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** The skill as the actor (and a person subject) may read it, or `skill_not_found` (one answer, no existence leak). */
async function readableSkill(tx: Tx, t: InstallTarget): Promise<{ state: string }> {
  if (!(await skillAccess(tx, { skillId: t.skillId, userId: t.actorUserId }))) throw notFound();
  if (t.subject === "user" && t.subjectId !== t.actorUserId) {
    if (!(await skillAccess(tx, { skillId: t.skillId, userId: t.subjectId }))) throw notFound();
  }
  const res = await tx.execute(sql`select state from app.skills where id = ${t.skillId}::uuid`);
  const row = res.rows[0] as { state: string } | undefined;
  if (!row) throw notFound();
  return row;
}

/**
 * A pin names one of the skill's released versions (D-04, D-27): any version of a personal skill (each became stable
 * when saved), else the current stable, the current candidate unless a review rejected it, or a version a review
 * approved. Only a maintainer (`app.skill_maintainer`) may pin an unreleased, pending or rejected version, so a reader
 * never runs text no reviewer let through. 07.45 (D-15): any version of a catalog row is released, so any reader may
 * pin it (origin and `catalog_key` together, never origin alone). Anything else answers the same 404 `skill_not_found`
 * as an unknown version.
 */
async function assertPinnableVersion(
  tx: Tx,
  p: { skillId: string; versionId: string; actorUserId: string },
): Promise<void> {
  const res = await tx.execute(sql`
    select 1
      from app.skill_versions v
      join app.skills s on s.id = v.skill_id
     where v.id = ${p.versionId}::uuid and v.skill_id = ${p.skillId}::uuid
       and (
         s.scope = 'personal'
         or (v.origin = 'catalog' and s.catalog_key is not null)
         or v.id = s.stable_version_id
         or (v.id = s.candidate_version_id and not exists (
               select 1 from app.skill_reviews r where r.version_id = v.id and r.status = 'rejected'))
         or exists (select 1 from app.skill_reviews r where r.version_id = v.id and r.status = 'approved')
         or app.skill_maintainer(s.id, ${p.actorUserId}::uuid)
       )`);
  if (res.rows.length === 0) throw new HttpError(404, "skill_not_found", "Skill version not found");
}

async function existingInstall(tx: Tx, t: InstallTarget): Promise<DbInstall | null> {
  const res = await tx.execute(sql`
    select id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory from app.skill_installs
     where skill_id = ${t.skillId}::uuid and subject = ${t.subject} and subject_id = ${t.subjectId}::uuid`);
  return (res.rows[0] as DbInstall | undefined) ?? null;
}

/**
 * The subject's install rows that take one of the `STORE_SKILL_LIMITS.installs` places (D-08). 07.45 CR-01: an install
 * of an archived skill takes none (it loads nowhere, and its reader may no longer see it to remove it); a restore brings
 * it back even past the cap, which then refuses only new installs until the subject is under it again.
 */
export async function countedInstalls(tx: Tx, subject: InstallSubject, subjectId: string): Promise<number> {
  return (await installPlaces(tx, subject, subjectId)).counted;
}

/**
 * The subject's install rows: `counted` (those that take a place, above) and `rows` (every row, archived included).
 * `STORE_SKILL_LIMITS.installRows` bounds `rows`, so archiving and installing again can never grow them without end.
 */
export async function installPlaces(
  tx: Tx,
  subject: InstallSubject,
  subjectId: string,
): Promise<{ counted: number; rows: number }> {
  const res = await tx.execute(sql`
    select count(*)::int as n,
           count(*) filter (where not exists (
             select 1 from app.skills s where s.id = i.skill_id and s.state = 'archived'))::int as counted
      from app.skill_installs i
     where i.subject = ${subject} and i.subject_id = ${subjectId}::uuid`);
  const row = res.rows[0] as { n: number; counted: number } | undefined;
  return { counted: row?.counted ?? 0, rows: row?.n ?? 0 };
}

/** New installs the subject may still add: under both the places cap and the absolute row bound. */
export const freeInstallSlots = (p: { counted: number; rows: number }): number =>
  Math.max(0, Math.min(STORE_SKILL_LIMITS.installs - p.counted, STORE_SKILL_LIMITS.installRows - p.rows));

/** True when the skill is mandatory for the subject (a company, unit or project rule reaches them). */
async function mandatoryFor(tx: Tx, t: InstallTarget): Promise<boolean> {
  const source =
    t.subject === "user"
      ? sql`app.effective_skills(${t.subjectId}::uuid)`
      : sql`app.agent_effective_skills(${t.subjectId}::uuid)`;
  const res = await tx.execute(
    sql`select 1 from ${source} e where e.skill_id = ${t.skillId}::uuid and e.mandatory`,
  );
  return res.rows.length > 0;
}

async function updateInstall(
  tx: Tx,
  core: Core,
  t: InstallTarget,
  row: DbInstall,
  channel: "stable" | "candidate",
  pinnedVersionId: string | null,
): Promise<SkillInstallRow> {
  if (row.channel === channel && row.pinned_version_id === pinnedVersionId) return rowOf(row);
  const res = await tx.execute(sql`
    update app.skill_installs set channel = ${channel}, pinned_version_id = ${pinnedVersionId}::uuid, updated_at = now()
     where id = ${row.id}::uuid
     returning id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory`);
  await core.audit.record(tx, {
    action: "skill.pinned",
    resourceType: "skill",
    resourceId: t.skillId,
    actorKind: "user",
    actorId: t.actorUserId,
    userId: t.actorUserId,
    metadata: {
      skillId: t.skillId,
      subject: t.subject,
      subjectId: t.subjectId,
      channel,
      versionId: pinnedVersionId,
    },
  });
  return rowOf(res.rows[0] as DbInstall);
}

/**
 * Installs a readable, active skill for a person or a bot (D-08, D-17): channel `stable` unless asked, an optional pin
 * to one of the skill's versions. Installing what is already installed updates its channel or pin (audited
 * `skill.pinned` when it changes). A new row past `STORE_SKILL_LIMITS.installs` answers 409 `skill_install_cap`; an
 * unreadable, foreign or unknown skill 404 `skill_not_found`; an archived one 409 `skill_archived`. Audited
 * `skill.installed` with `{ skillId, subject, subjectId, channel, versionId }`.
 */
export async function installSkillFor(
  tx: Tx,
  core: Core,
  p: InstallTarget & { channel?: "stable" | "candidate"; pinnedVersionId?: string | null },
): Promise<SkillInstallRow> {
  await lockSubject(tx, p.subject, p.subjectId);
  const skill = await readableSkill(tx, p);
  if (skill.state === "archived") throw new HttpError(409, "skill_archived", "This skill is archived");
  const channel = p.channel ?? "stable";
  const pin = p.pinnedVersionId ?? null;
  if (pin)
    await assertPinnableVersion(tx, { skillId: p.skillId, versionId: pin, actorUserId: p.actorUserId });

  const existing = await existingInstall(tx, p);
  if (existing) return updateInstall(tx, core, p, existing, channel, pin);

  if (freeInstallSlots(await installPlaces(tx, p.subject, p.subjectId)) < 1) {
    throw new HttpError(409, "skill_install_cap", `At most ${STORE_SKILL_LIMITS.installs} installed skills`);
  }
  const { organizationId } = tenantOf(tx);
  const res = await tx.execute(sql`
    insert into app.skill_installs
      (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by)
    values (${organizationId}::uuid, ${p.skillId}::uuid, ${p.subject}, ${p.subjectId}::uuid, ${channel},
            ${pin}::uuid, false, ${p.actorUserId}::uuid)
    returning id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory`);
  await core.audit.record(tx, {
    action: "skill.installed",
    resourceType: "skill",
    resourceId: p.skillId,
    actorKind: "user",
    actorId: p.actorUserId,
    userId: p.actorUserId,
    metadata: { skillId: p.skillId, subject: p.subject, subjectId: p.subjectId, channel, versionId: pin },
  });
  return rowOf(res.rows[0] as DbInstall);
}

/**
 * Changes an existing own install's channel or pin (`pinnedVersionId: null` unpins). 404 `skill_not_found` when the
 * skill is unreadable or the subject has no own install of it. Audited `skill.pinned` when anything changes.
 */
export async function patchSkillInstall(
  tx: Tx,
  core: Core,
  p: InstallTarget & { channel?: "stable" | "candidate"; pinnedVersionId?: string | null },
): Promise<SkillInstallRow> {
  await lockSubject(tx, p.subject, p.subjectId);
  await readableSkill(tx, p);
  const existing = await existingInstall(tx, p);
  if (!existing) throw notFound();
  const channel = p.channel ?? (existing.channel === "candidate" ? "candidate" : "stable");
  const pin = p.pinnedVersionId === undefined ? existing.pinned_version_id : p.pinnedVersionId;
  if (pin && pin !== existing.pinned_version_id) {
    await assertPinnableVersion(tx, { skillId: p.skillId, versionId: pin, actorUserId: p.actorUserId });
  }
  return updateInstall(tx, core, p, existing, channel, pin);
}

/**
 * Removes the subject's own install (D-08). A skill a company, unit or project rule makes mandatory for the subject
 * answers 409 `skill_mandatory` (the rule, not the row, keeps it); no own install answers 404 `skill_not_found`.
 * Audited `skill.uninstalled` with `{ skillId, subject, subjectId }`.
 */
export async function uninstallSkillFor(tx: Tx, core: Core, p: InstallTarget): Promise<void> {
  await lockSubject(tx, p.subject, p.subjectId);
  if (await mandatoryFor(tx, p)) throw new HttpError(409, "skill_mandatory", "This skill is required");
  const res = await tx.execute(sql`
    delete from app.skill_installs
     where skill_id = ${p.skillId}::uuid and subject = ${p.subject} and subject_id = ${p.subjectId}::uuid
     returning id`);
  if (res.rows.length === 0) throw notFound();
  await core.audit.record(tx, {
    action: "skill.uninstalled",
    resourceType: "skill",
    resourceId: p.skillId,
    actorKind: "user",
    actorId: p.actorUserId,
    userId: p.actorUserId,
    metadata: { skillId: p.skillId, subject: p.subject, subjectId: p.subjectId },
  });
}
