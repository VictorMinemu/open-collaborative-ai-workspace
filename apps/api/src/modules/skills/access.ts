import type { Tx } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";
import { orgResource, type PermissionService, type ResourceFacts, unitResource } from "../organization";

/**
 * Phase 07.27-06 (D-05, D-06, D-07, D-20, D-21, D-22, D-37; outline § 0 rec. 3): the ONE place the API asks who reads a
 * skill and which skills are effective for a person or a bot. Every helper takes the caller's own transaction (a
 * `withTenant` one with the person's `userId`, or a user-less one for a cell turn) and reads through raw SQL over the
 * 07.27-04 SECURITY DEFINER functions and the RLS-guarded tables: no Drizzle table object, no RLS bypass, no
 * personal-owner override. The functions answer only inside the transaction's organization, and the restrictive
 * policies hide every personal skill from anyone but its owner and the people it is shared with, so an admin, a
 * user-less transaction and another organization get none (the joins below drop what the caller may not read).
 */

/** How a user reaches a skill (`app.skill_access`): never by role for a personal skill, never by reviewing it. */
export const SKILL_ACCESS_KINDS = [
  "owner",
  "editor",
  "shared",
  "unit",
  "org",
  "project",
  "maintainer",
] as const;
export type SkillAccess = (typeof SKILL_ACCESS_KINDS)[number];

/** Why a skill is effective (D-07): a mandatory rule of the company, a unit or a project, or the subject's own install. */
export type SkillEffectiveReason = "mandatory_org" | "mandatory_unit" | "mandatory_project" | "installed";

/** One effective skill, with the version that applies (the pin, else the install's channel) and its listing facts. */
export interface EffectiveSkill {
  skillId: string;
  versionId: string;
  /** The version's frontmatter `name` (the skill's store name). */
  name: string;
  title: string;
  /** The version's frontmatter `description`. */
  description: string;
  reason: SkillEffectiveReason;
  mandatory: boolean;
  /** The unit whose rule requires it (`mandatory_unit`, `mandatory_project`), else null. */
  requiredUnitId: string | null;
  /** The skill that wins a same-name conflict over this one (D-20, "Hidden by"), else null. */
  hiddenBy: string | null;
  /** A built-in catalog skill (07.45 D-05, `catalog_key` set): it lists after own skills and loses to them (D-16, D-17). */
  catalog: boolean;
}

/** The target of a mandatory rule whose impact is counted (`app.skill_rule_impact`). */
export type SkillRuleTargetKind = "org" | "unit" | "project";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const REASONS: ReadonlySet<string> = new Set<SkillEffectiveReason>([
  "mandatory_org",
  "mandatory_unit",
  "mandatory_project",
  "installed",
]);
const ACCESS: ReadonlySet<string> = new Set<string>(SKILL_ACCESS_KINDS);

/** A `uuid[]` literal of ids; anything that is not a uuid is a programming error, never a query. */
function uuidArray(ids: readonly string[]): SQL {
  for (const id of ids) if (!UUID.test(id)) throw new Error("skills: not a uuid");
  return sql`${`{${ids.join(",")}}`}::uuid[]`;
}

type EffectiveRow = {
  skill_id: string;
  version_id: string;
  reason: string;
  mandatory: boolean;
  required_unit_id: string | null;
  hidden_by: string | null;
  name: string;
  title: string;
  description: string;
  catalog: boolean;
};

/**
 * The function's rows joined to the skill and its version in the caller's transaction: a row whose skill or version the
 * caller may not read (RLS) is dropped, so a DEFINER answer never reaches someone it was not meant for. Ordered
 * mandatory first, then by name, so every surface lists the same order.
 */
async function effective(tx: Tx, source: SQL): Promise<EffectiveSkill[]> {
  const res = await tx.execute(sql`
    select e.skill_id, e.version_id, e.reason, e.mandatory, e.required_unit_id, e.hidden_by,
           coalesce(v.frontmatter->>'name', s.name) as name,
           s.title,
           coalesce(v.frontmatter->>'description', s.description, '') as description,
           s.catalog_key is not null as catalog
      from ${source} e
      join app.skills s on s.id = e.skill_id
      join app.skill_versions v on v.id = e.version_id and v.skill_id = e.skill_id
     order by e.mandatory desc, s.name collate "C", e.skill_id`);
  return (res.rows as EffectiveRow[])
    .filter((r) => REASONS.has(r.reason))
    .map((r) => ({
      skillId: r.skill_id,
      versionId: r.version_id,
      name: r.name,
      title: r.title,
      description: r.description,
      reason: r.reason as SkillEffectiveReason,
      mandatory: r.mandatory,
      requiredUnitId: r.required_unit_id,
      hiddenBy: r.hidden_by,
      catalog: r.catalog === true,
    }));
}

/** How `userId` reaches `skillId` (D-06), or null: they may not read it (or it is not in this organization). */
export async function skillAccess(
  tx: Tx,
  p: { skillId: string; userId: string },
): Promise<SkillAccess | null> {
  const res = await tx.execute(sql`select app.skill_access(${p.skillId}::uuid, ${p.userId}::uuid) as access`);
  const access = (res.rows[0] as { access: string | null } | undefined)?.access ?? null;
  return access !== null && ACCESS.has(access) ? (access as SkillAccess) : null;
}

/**
 * Whether `userId` maintains `skillId` (D-05): `app.skill_maintainer` (the owner, an `edit` grantee, the leads of a team
 * skill's unit or an ancestor, a project's creator and leads, admins for shared skills) or, for a team, company or
 * project skill only, the resolver's `skill.manage` on the organization or `skill.publish` on the skill's scope (explicit
 * rules included). A personal skill is never maintained by role.
 */
export async function isSkillMaintainer(
  tx: Tx,
  perms: PermissionService,
  p: { skillId: string; userId: string },
): Promise<boolean> {
  const res = await tx.execute(sql`
    select app.skill_maintainer(${p.skillId}::uuid, ${p.userId}::uuid) as maintainer,
           s.scope, s.scope_unit_id, u.path, u.kind, u.created_by,
           exists (
             select 1 from app.unit_memberships m where m.unit_id = s.scope_unit_id and m.user_id = ${p.userId}::uuid
           ) as direct_member
      from app.skills s
      left join app.org_units u on u.id = s.scope_unit_id
     where s.id = ${p.skillId}::uuid`);
  const row = res.rows[0] as
    | {
        maintainer: boolean | null;
        scope: string;
        scope_unit_id: string | null;
        path: string[] | null;
        kind: "department" | "team" | "project" | null;
        created_by: string | null;
        direct_member: boolean;
      }
    | undefined;
  // Unknown, foreign or unreadable (RLS): nobody maintains what they cannot see.
  if (!row) return false;
  if (row.maintainer === true) return true;
  if (row.scope === "personal") return false;

  const principal = { kind: "user" as const, userId: p.userId };
  if ((await perms.decide(tx, principal, "skill.manage", orgResource())).allowed) return true;
  let target: ResourceFacts;
  if (row.scope === "org") target = orgResource();
  else if (row.scope_unit_id && row.path) {
    target = unitResource(
      {
        id: row.scope_unit_id,
        path: row.path,
        ...(row.kind ? { kind: row.kind } : {}),
        createdBy: row.created_by,
        viewerIsMember: row.direct_member,
      },
      p.userId,
    );
  } else return false;
  return (await perms.decide(tx, principal, "skill.publish", target)).allowed;
}

/**
 * A person's effective skills (D-07, D-20): the company's and their units' mandatory skills, the project's when
 * `projectUnitId` is given (a Work Zone session), and their own installs; same-name losers carry `hiddenBy`.
 */
export function effectiveSkillsForUser(
  tx: Tx,
  p: { userId: string; projectUnitId?: string | null },
): Promise<EffectiveSkill[]> {
  return effective(tx, sql`app.effective_skills(${p.userId}::uuid, ${p.projectUnitId ?? null}::uuid)`);
}

/** A team bot's effective skills (D-22): the company's and the bot's units' mandatory skills, and the bot's installs. */
export function effectiveSkillsForAgent(tx: Tx, agentId: string): Promise<EffectiveSkill[]> {
  return effective(tx, sql`app.agent_effective_skills(${agentId}::uuid)`);
}

/**
 * The skills among `skillIds` that every reader may read (D-21, `memory/access.ts` `audienceVerdict` semantics): for an
 * unbounded audience (a public channel, anyone may join) only company skills; otherwise the skills each of `userIds`
 * reads. An empty `skillIds` answers an empty set without a query.
 */
export async function skillsForAudience(
  tx: Tx,
  p: { skillIds: readonly string[]; userIds: readonly string[]; unbounded: boolean },
): Promise<Set<string>> {
  if (p.skillIds.length === 0) return new Set();
  const res = await tx.execute(sql`
    select a.skill_id
      from app.skills_for_audience(${uuidArray(p.skillIds)}, ${uuidArray(p.userIds)}, ${p.unbounded}) as a(skill_id)`);
  return new Set((res.rows as { skill_id: string }[]).map((r) => r.skill_id));
}

/**
 * 07.27-29 (D-21): the ids of the active skills named `name` that `userId` reads (`app.skill_access`, D-06), as the
 * caller's transaction may see them (RLS hides another person's personal skill first). A refused bot read says "too
 * wide" only for one of these, so a name the asker may not read never confirms that a skill exists.
 */
export async function readableSkillIdsNamed(tx: Tx, p: { name: string; userId: string }): Promise<string[]> {
  const res = await tx.execute(sql`
    select s.id from app.skills s
     where s.name = ${p.name} and s.state = 'active'
       and app.skill_access(s.id, ${p.userId}::uuid) is not null`);
  return (res.rows as { id: string }[]).map((r) => r.id);
}

/** How many members a new mandatory rule of `skillId` on the target would newly cover (D-19, the impact line). */
export async function skillRuleImpact(
  tx: Tx,
  p: { skillId: string; targetKind: SkillRuleTargetKind; unitId: string | null },
): Promise<number> {
  const res = await tx.execute(
    sql`select app.skill_rule_impact(${p.skillId}::uuid, ${p.targetKind}, ${p.unitId}::uuid) as n`,
  );
  return Number((res.rows[0] as { n: number | string | null } | undefined)?.n ?? 0);
}

/** A version's manifest hash and whether its text is trusted for `userId` (D-48). */
export interface SkillVersionTrust {
  manifestSha256: string;
  /**
   * True only when every version up to this one is `userId`'s own or the OCW catalog's (07.45 D-15), and none came from
   * outside content.
   */
  trusted: boolean;
}

/**
 * Phase 07.27-10 (D-48): the trust of a version's text for one person (a bot read answers `untrusted` and taints the
 * turn otherwise). Every version up to this one counts, so an edit by someone else keeps a later own version untrusted.
 * 07.45 (D-15; T-07.45-07-01): a catalog version is trusted for every reader, and only on a row that is still a
 * catalog row (origin and `catalog_key` together, never origin alone). A version without an author (a catalog one, or
 * one whose author's account is gone) is never trusted by the author test alone (`coalesce`, so `bool_and` never skips
 * it).
 * Null when the caller may not read the version (RLS) or it does not exist.
 */
export async function skillVersionTrust(
  tx: Tx,
  p: { versionId: string; userId: string },
): Promise<SkillVersionTrust | null> {
  const res = await tx.execute(sql`
    select h.manifest_sha256,
           bool_and(coalesce(
             ((v.origin = 'catalog' and s.catalog_key is not null) or v.author_user_id = ${p.userId}::uuid)
               and not v.outside_content,
             false)) as trusted
      from app.skill_versions h
      join app.skills s on s.id = h.skill_id
      join app.skill_versions v on v.skill_id = h.skill_id and v.seq <= h.seq
     where h.id = ${p.versionId}::uuid
     group by h.manifest_sha256`);
  const row = res.rows[0] as { manifest_sha256: string; trusted: boolean | null } | undefined;
  return row ? { manifestSha256: row.manifest_sha256, trusted: row.trusted === true } : null;
}

/**
 * Security review (D-48): which of `versionIds` may list their description as written on `userId`'s turn. A description
 * is listed only when `userId` wrote every version up to it with no outside content (`skillVersionTrust`'s rule), or a
 * reviewer let it through: the current stable of a team, company or project skill (reached only by review, D-27) or a
 * version a review approved, and in both cases not an outside-content version left unreviewed. 07.45 (D-15): any
 * version of a catalog row (origin and `catalog_key` together) is always listable. A version the caller cannot see is not returned (it
 * lists the fixed sentence).
 */
export async function listableSkillDescriptions(
  tx: Tx,
  p: { versionIds: readonly string[]; userId: string | null },
): Promise<ReadonlySet<string>> {
  if (p.versionIds.length === 0) return new Set();
  const res = await tx.execute(sql`
    select v.id
      from app.skill_versions v
      join app.skills s on s.id = v.skill_id
     where v.id = any(${uuidArray(p.versionIds)})
       and (
         not exists (
           select 1 from app.skill_versions w
            where w.skill_id = v.skill_id and w.seq <= v.seq
              and (w.author_user_id is distinct from ${p.userId}::uuid or w.outside_content))
         or (v.origin = 'catalog' and s.catalog_key is not null)
         or (
           (not v.outside_content or v.reviewed_at is not null)
           and (
             (s.scope <> 'personal' and v.id = s.stable_version_id)
             or exists (select 1 from app.skill_reviews r where r.version_id = v.id and r.status = 'approved')
           )
         )
         -- ADR-0160: their own copy keeps the description it was copied with, when that one was reviewed or built in.
         or exists (
           select 1 from app.skill_drafts d
             join app.skill_versions c on c.id = d.saved_version_id and c.skill_id = v.skill_id
             join app.skill_versions o on o.id = (d.payload->'keep'->>'versionId')::uuid
             join app.skills os on os.id = o.skill_id
            where d.owner_user_id = ${p.userId}::uuid and d.skill_id is null and s.owner_user_id = d.owner_user_id
              and o.frontmatter->>'description' = v.frontmatter->>'description'
              and (
                (o.origin = 'catalog' and os.catalog_key is not null)
                or ((not o.outside_content or o.reviewed_at is not null)
                  and ((os.scope <> 'personal' and o.id = os.stable_version_id)
                    or exists (select 1 from app.skill_reviews r where r.version_id = o.id and r.status = 'approved'))))
         )
       )`);
  return new Set((res.rows as { id: string }[]).map((r) => r.id));
}
