import {
  type CreateSkillRuleRequest,
  EventTypes,
  type SkillRuleImpactView,
  type SkillRuleTarget,
  type SkillRuleView,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import {
  orgResource,
  type PermissionService,
  type ResourceFacts,
  requireUnit,
  type UnitRow,
  unitResource,
} from "../organization";
import { isSkillMaintainer, skillAccess, skillRuleImpact } from "./access";

/**
 * Phase 07.27-12 (D-07, D-08, D-19, D-20, D-35, D-36, D-45, D-58; UI-SPEC § 5): Required skills. A rule is ONE
 * `skill_installs` row with subject `org`, `unit` or `project` and `mandatory = true` (the effective set computes who
 * it covers, `app.effective_skills`); never one row per person. Its `id` is the rule's id.
 *
 * Every act runs in the actor's own tenant transaction: the skill must be readable (else `skill_not_found`, one answer
 * for unknown, foreign and unreadable), then `skill.enforce` is decided by the resolver on the rule's target (the
 * company: `orgResource()`; a unit or project: `unitResource(unit)`), never by a role check here: admins hold it through
 * their role, leads only on the units they lead and below (`leadConfers`). Audits carry ids and the closed target kind
 * only (`skill.enforced`, `skill.unenforced`); the notices go out through `skill_required.fanout` (ids only).
 */

export interface RuleDeps {
  core: Core;
  perms: PermissionService;
}

type Subject = "org" | "unit" | "project";

/** A rule's target, resolved: the company, or a unit (a project unit makes subject `project`). */
type ResolvedTarget =
  | { subject: "org"; unit: null; resource: ResourceFacts }
  | { subject: "unit" | "project"; unit: UnitRow; resource: ResourceFacts };

interface RuleSkill {
  id: string;
  scope: string;
  scopeUnitId: string | null;
  state: string;
  stableVersionId: string | null;
}

interface RuleRow {
  id: string;
  subject: Subject;
  subjectId: string | null;
  pinnedVersionId: string | null;
  installedBy: string;
  createdAt: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const notFound = () => new HttpError(404, "skill_not_found", "Skill not found");
const invalid = (message: string) => new HttpError(400, "skill_invalid", message);
const tooWide = () =>
  new HttpError(409, "skill_audience_too_wide", "Not everyone this rule covers can read this skill");
const flaggedVersion = () =>
  new HttpError(409, "skill_outside_content", "Mark this version as reviewed before requiring it");

/** Characters (code points) of `s`, at most `max`. */
const clip = (s: string, max: number) => [...s].slice(0, max).join("");

/** The skill as the actor reads it (`app.skill_access`, then RLS), else `skill_not_found`. */
async function readableSkill(tx: Tx, skillId: string, actorUserId: string): Promise<RuleSkill> {
  if (!UUID.test(skillId)) throw notFound();
  if (!(await skillAccess(tx, { skillId, userId: actorUserId }))) throw notFound();
  const res = await tx.execute(sql`
    select id, scope, scope_unit_id, state, stable_version_id from app.skills where id = ${skillId}::uuid`);
  const r = res.rows[0] as
    | {
        id: string;
        scope: string;
        scope_unit_id: string | null;
        state: string;
        stable_version_id: string | null;
      }
    | undefined;
  if (!r) throw notFound();
  return {
    id: r.id,
    scope: r.scope,
    scopeUnitId: r.scope_unit_id,
    state: r.state,
    stableVersionId: r.stable_version_id,
  };
}

const assertActive = (skill: RuleSkill) => {
  if (skill.state !== "active") throw new HttpError(409, "skill_archived", "This skill is archived");
};

/** Resolves a requested target (a unit of another organization or none: `unit_not_found`). */
async function resolveTarget(tx: Tx, target: SkillRuleTarget): Promise<ResolvedTarget> {
  if (target.kind === "org") return { subject: "org", unit: null, resource: orgResource() };
  const unit = await requireUnit(tx, target.unitId);
  return { subject: unit.kind === "project" ? "project" : "unit", unit, resource: unitResource(unit) };
}

/** A stored rule's target, resolved the same way. */
async function targetOfRule(tx: Tx, rule: RuleRow): Promise<ResolvedTarget> {
  if (rule.subject === "org" || rule.subjectId === null) {
    return { subject: "org", unit: null, resource: orgResource() };
  }
  const unit = await requireUnit(tx, rule.subjectId);
  return { subject: rule.subject, unit, resource: unitResource(unit) };
}

/**
 * Whether every person the target covers reads the skill (D-19, D-21): a company rule needs a company skill; a unit
 * rule a company skill or a team skill of that unit or one above it; a project rule a company skill or the project's
 * own skill. A personal skill is never required.
 */
function audienceCovers(skill: RuleSkill, target: ResolvedTarget): boolean {
  if (skill.scope === "org") return true;
  if (target.subject === "org") return false;
  if (skill.scope === "unit") {
    return (
      target.subject === "unit" && skill.scopeUnitId !== null && target.unit.path.includes(skill.scopeUnitId)
    );
  }
  if (skill.scope === "project") return target.subject === "project" && target.unit.id === skill.scopeUnitId;
  return false;
}

/** Who a rule covers: its subject and, for a unit or a project, that unit. */
export interface RuleCoverage {
  subject: Subject;
  unitId: string | null;
}

const coverageOf = (target: ResolvedTarget): RuleCoverage => ({
  subject: target.subject,
  unitId: target.unit?.id ?? null,
});

/** The active members a rule covers, as `app.skill_rule_covers` decides it (a `user_id` column). */
function coveredMembers(c: RuleCoverage): SQL {
  if (c.subject === "org" || c.unitId === null) {
    return sql`select om.user_id from app.org_members om where om.deactivated_at is null`;
  }
  if (c.subject === "unit") {
    return sql`
      select distinct um.user_id
        from app.unit_memberships um
        join app.org_units ou on ou.id = um.unit_id and ou.kind <> 'project'
        join app.org_members om on om.user_id = um.user_id and om.deactivated_at is null
       where ${c.unitId}::uuid = any (ou.path)`;
  }
  return sql`
    select om.user_id from app.org_members om
     where om.deactivated_at is null
       and coalesce(app.work_project_access(${c.unitId}::uuid, om.user_id) in ('lead', 'member', 'team'), false)`;
}

/** The effective set of `user` that a rule reaches (a project's rule only inside that project's session). */
const effectiveFor = (c: RuleCoverage, user: SQL): SQL =>
  c.subject === "project" && c.unitId !== null
    ? sql`app.effective_skills(${user}, ${c.unitId}::uuid)`
    : sql`app.effective_skills(${user})`;

/**
 * How many covered members already hold `mandatoryEffective` required skills other than this one (D-08). Only rows that
 * take one of the places count, as the resolver gives them (07.45 WR-01, ADR-0131 § 6): a hidden Required catalog row
 * (replaced by a same-name skill the organization published) takes none; a hidden non-catalog Required row still takes
 * its place, as under the 07.27 rule.
 */
async function membersAtCap(tx: Tx, skillId: string, c: RuleCoverage): Promise<number> {
  const res = await tx.execute(sql`
    select count(*)::int as n
      from (${coveredMembers(c)}) c
     where (select count(*) from ${effectiveFor(c, sql`c.user_id`)} e
             where e.mandatory and e.skill_id <> ${skillId}::uuid
               and (e.hidden_by is null
                    or not exists (select 1 from app.skills k
                                    where k.id = e.skill_id and k.catalog_key is not null)))
           >= ${STORE_SKILL_LIMITS.mandatoryEffective}`);
  return (res.rows[0] as { n: number }).n;
}

/**
 * The covered members whose effective set holds the skill right now (`mandatoryOnly`: as a required skill), sorted.
 * Used by `stopRequiringSkill` and by the `skill_required.fanout` job.
 */
export async function ruleHolders(
  tx: Tx,
  p: { skillId: string; coverage: RuleCoverage; mandatoryOnly?: boolean },
): Promise<string[]> {
  const res = await tx.execute(sql`
    select c.user_id
      from (${coveredMembers(p.coverage)}) c
     where exists (select 1 from ${effectiveFor(p.coverage, sql`c.user_id`)} e
                    where e.skill_id = ${p.skillId}::uuid and (e.mandatory or not ${p.mandatoryOnly ?? false}))
     order by c.user_id`);
  return (res.rows as { user_id: string }[]).map((r) => r.user_id);
}

/** The version a rule keeps: `stable` (no pin) or a seq of this skill (a pin); a flagged one is refused (D-29). */
async function versionFor(
  tx: Tx,
  skill: RuleSkill,
  version: CreateSkillRuleRequest["version"],
): Promise<string | null> {
  const res =
    version === "stable"
      ? await tx.execute(sql`
          select id, outside_content and reviewed_at is null as flagged from app.skill_versions
           where id = ${skill.stableVersionId}::uuid and skill_id = ${skill.id}::uuid`)
      : await tx.execute(sql`
          select id, outside_content and reviewed_at is null as flagged from app.skill_versions
           where skill_id = ${skill.id}::uuid and seq = ${version}`);
  const row = res.rows[0] as { id: string; flagged: boolean } | undefined;
  if (!row) throw invalid(version === "stable" ? "This skill has no stable version" : "No such version");
  if (row.flagged) throw flaggedVersion();
  return version === "stable" ? null : row.id;
}

/** Serialises rule writes of one organization, so two new rules never pass the cap together. */
async function lockRules(tx: Tx): Promise<void> {
  const { organizationId } = tenantOf(tx);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`skill_rules:${organizationId}`}, 0))`,
  );
}

type DbRule = {
  id: string;
  subject: string;
  subject_id: string | null;
  pinned_version_id: string | null;
  installed_by: string;
  created_at: string | Date;
};

const ruleOf = (r: DbRule): RuleRow => ({
  id: r.id,
  subject: r.subject === "project" ? "project" : r.subject === "unit" ? "unit" : "org",
  subjectId: r.subject_id,
  pinnedVersionId: r.pinned_version_id,
  installedBy: r.installed_by,
  createdAt: new Date(r.created_at).toISOString(),
});

async function loadRules(tx: Tx, skillId: string, ruleId?: string): Promise<RuleRow[]> {
  const res = await tx.execute(sql`
    select id, subject, subject_id, pinned_version_id, installed_by, created_at from app.skill_installs
     where skill_id = ${skillId}::uuid and mandatory and subject in ('org', 'unit', 'project')
       and (${ruleId ?? null}::uuid is null or id = ${ruleId ?? null}::uuid)
     order by created_at, id`);
  return (res.rows as DbRule[]).map(ruleOf);
}

async function loadRule(tx: Tx, skillId: string, ruleId: string): Promise<RuleRow> {
  if (!UUID.test(ruleId)) throw notFound();
  const [rule] = await loadRules(tx, skillId, ruleId);
  if (!rule) throw notFound();
  return rule;
}

/** The views of `rules`; `canChange` = the viewer holds `skill.enforce` on the rule's target. */
async function ruleViews(
  deps: RuleDeps,
  req: FastifyRequest,
  tx: Tx,
  rules: readonly RuleRow[],
): Promise<SkillRuleView[]> {
  if (rules.length === 0) return [];
  const unitIds = rules.map((r) => r.subjectId).filter((id): id is string => id !== null);
  const versionIds = rules.map((r) => r.pinnedVersionId).filter((id): id is string => id !== null);
  const people = [...new Set(rules.map((r) => r.installedBy))];
  const idList = (ids: readonly string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;
  const units = new Map(
    (
      (
        await tx.execute(
          sql`select id, name, kind, path from app.org_units where id = any(${idList(unitIds)})`,
        )
      ).rows as { id: string; name: string; kind: "department" | "team" | "project"; path: string[] }[]
    ).map((u) => [u.id, u]),
  );
  const versions = new Map(
    (
      (
        await tx.execute(
          sql`select id, seq, semver from app.skill_versions where id = any(${idList(versionIds)})`,
        )
      ).rows as { id: string; seq: number; semver: string }[]
    ).map((v) => [v.id, v]),
  );
  const names = new Map(
    (
      (
        await tx.execute(
          sql`select user_id, display_name from app.org_members where user_id = any(${idList(people)})`,
        )
      ).rows as { user_id: string; display_name: string }[]
    ).map((m) => [m.user_id, clip(m.display_name, 200)]),
  );

  const out: SkillRuleView[] = [];
  for (const r of rules) {
    const unit = r.subjectId ? units.get(r.subjectId) : undefined;
    if (r.subject !== "org" && !unit) continue;
    const resource = unit ? unitResource(unit) : orgResource();
    const pin = r.pinnedVersionId ? versions.get(r.pinnedVersionId) : undefined;
    out.push({
      id: r.id,
      target: unit
        ? { kind: "unit", unitId: unit.id, unitName: clip(unit.name, 200), unitKind: unit.kind }
        : { kind: "org" },
      pinned: pin ? { seq: pin.seq, version: pin.semver } : null,
      createdAt: r.createdAt,
      createdBy: { id: r.installedBy, name: names.get(r.installedBy) || "Someone" },
      canChange: await deps.perms.can(req, tx, "skill.enforce", resource),
    });
  }
  return out;
}

const auditTarget = (target: ResolvedTarget) =>
  target.subject === "org" ? { targetKind: "org" } : { targetKind: target.subject, unitId: target.unit.id };

/**
 * `GET /skills/:id/rules` (R9): the skill's rules, for its maintainers and for people who may enforce on one of its
 * rules' targets; anyone else (a reader, another organization) gets `skill_not_found`.
 */
export async function listSkillRules(
  deps: RuleDeps,
  req: FastifyRequest,
  tx: Tx,
  p: { skillId: string; actorUserId: string },
): Promise<SkillRuleView[]> {
  await readableSkill(tx, p.skillId, p.actorUserId);
  const views = await ruleViews(deps, req, tx, await loadRules(tx, p.skillId));
  if (views.some((v) => v.canChange)) return views;
  if (await isSkillMaintainer(tx, deps.perms, { skillId: p.skillId, userId: p.actorUserId })) return views;
  throw notFound();
}

/**
 * Requires a skill (D-19): readable (`skill_not_found`), active (`skill_archived`), `skill.enforce` on the target
 * (403 from the resolver), every covered person reads it (`skill_audience_too_wide`), the version is not flagged
 * (`skill_outside_content`), and nobody it covers already holds `mandatoryEffective` required skills
 * (`skill_mandatory_cap`). Writes ONE mandatory row, audits `skill.enforced` and sends `skill_required.fanout`. A rule
 * that already exists on the target is answered as it is (change its version with `updateSkillRule`).
 */
export async function requireSkill(
  deps: RuleDeps,
  req: FastifyRequest,
  tx: Tx,
  p: { skillId: string; actorUserId: string; body: CreateSkillRuleRequest },
): Promise<SkillRuleView> {
  const { core, perms } = deps;
  const skill = await readableSkill(tx, p.skillId, p.actorUserId);
  assertActive(skill);
  const target = await resolveTarget(tx, p.body.target);
  await perms.assertCan(req, tx, "skill.enforce", target.resource);
  if (!audienceCovers(skill, target)) throw tooWide();
  const pinnedVersionId = await versionFor(tx, skill, p.body.version);
  await lockRules(tx);

  const subjectId = target.unit?.id ?? null;
  const existing = await tx.execute(sql`
    select id from app.skill_installs
     where skill_id = ${skill.id}::uuid and subject = ${target.subject}
       and subject_id is not distinct from ${subjectId}::uuid`);
  const existingId = (existing.rows[0] as { id: string } | undefined)?.id;
  if (existingId) {
    const [view] = await ruleViews(deps, req, tx, await loadRules(tx, skill.id, existingId));
    if (!view) throw notFound();
    return view;
  }

  if ((await membersAtCap(tx, skill.id, coverageOf(target))) > 0) {
    throw new HttpError(
      409,
      "skill_mandatory_cap",
      `Some people it covers already have ${STORE_SKILL_LIMITS.mandatoryEffective} required skills`,
    );
  }
  const { organizationId } = tenantOf(tx);
  const res = await tx.execute(sql`
    insert into app.skill_installs
      (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by)
    values (${organizationId}::uuid, ${skill.id}::uuid, ${target.subject}, ${subjectId}::uuid, 'stable',
            ${pinnedVersionId}::uuid, true, ${p.actorUserId}::uuid)
    returning id, subject, subject_id, pinned_version_id, installed_by, created_at`);
  const rule = ruleOf(res.rows[0] as DbRule);
  await core.audit.record(tx, {
    action: "skill.enforced",
    resourceType: "skill",
    resourceId: skill.id,
    actorKind: "user",
    actorId: p.actorUserId,
    userId: p.actorUserId,
    metadata: {
      skillId: skill.id,
      ruleId: rule.id,
      ...auditTarget(target),
      ...(pinnedVersionId ? { versionId: pinnedVersionId } : {}),
    },
  });
  await core.jobs.sendInTx(tx, "skill_required.fanout", { organizationId, installId: rule.id });
  const [view] = await ruleViews(deps, req, tx, [rule]);
  if (!view) throw new Error("a new skill rule has no view");
  return view;
}

/**
 * Changes the version a rule keeps (`stable`, or a seq of the skill), re-deciding `skill.enforce` on the rule's own
 * target. Audited `skill.enforced` again (with the pinned version id) when it changes.
 */
export async function updateSkillRule(
  deps: RuleDeps,
  req: FastifyRequest,
  tx: Tx,
  p: { skillId: string; ruleId: string; actorUserId: string; version: CreateSkillRuleRequest["version"] },
): Promise<SkillRuleView> {
  const { core, perms } = deps;
  const skill = await readableSkill(tx, p.skillId, p.actorUserId);
  const rule = await loadRule(tx, skill.id, p.ruleId);
  const target = await targetOfRule(tx, rule);
  await perms.assertCan(req, tx, "skill.enforce", target.resource);
  assertActive(skill);
  const pinnedVersionId = await versionFor(tx, skill, p.version);
  if (pinnedVersionId !== rule.pinnedVersionId) {
    await tx.execute(sql`
      update app.skill_installs set pinned_version_id = ${pinnedVersionId}::uuid, updated_at = now()
       where id = ${rule.id}::uuid`);
    await core.audit.record(tx, {
      action: "skill.enforced",
      resourceType: "skill",
      resourceId: skill.id,
      actorKind: "user",
      actorId: p.actorUserId,
      userId: p.actorUserId,
      metadata: {
        skillId: skill.id,
        ruleId: rule.id,
        ...auditTarget(target),
        ...(pinnedVersionId ? { versionId: pinnedVersionId } : {}),
      },
    });
  }
  const [view] = await ruleViews(deps, req, tx, await loadRules(tx, skill.id, rule.id));
  if (!view) throw notFound();
  return view;
}

/**
 * Stops requiring a skill (D-19): re-decides `skill.enforce` on the rule's target, deletes the row, audits
 * `skill.unenforced`, and sends `skill.updated` to each covered person whose effective set lost the skill (people who
 * installed it themselves keep it, so they get nothing).
 */
export async function stopRequiringSkill(
  deps: RuleDeps,
  req: FastifyRequest,
  tx: Tx,
  p: { skillId: string; ruleId: string; actorUserId: string },
): Promise<void> {
  const { core, perms } = deps;
  const skill = await readableSkill(tx, p.skillId, p.actorUserId);
  const rule = await loadRule(tx, skill.id, p.ruleId);
  const target = await targetOfRule(tx, rule);
  await perms.assertCan(req, tx, "skill.enforce", target.resource);
  await lockRules(tx);
  const coverage = coverageOf(target);
  const before = await ruleHolders(tx, { skillId: skill.id, coverage });
  await tx.execute(sql`delete from app.skill_installs where id = ${rule.id}::uuid`);
  await core.audit.record(tx, {
    action: "skill.unenforced",
    resourceType: "skill",
    resourceId: skill.id,
    actorKind: "user",
    actorId: p.actorUserId,
    userId: p.actorUserId,
    metadata: { skillId: skill.id, ruleId: rule.id },
  });
  const after = new Set(await ruleHolders(tx, { skillId: skill.id, coverage }));
  for (const userId of before) {
    if (after.has(userId)) continue;
    await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.skillUpdated, { skillId: skill.id });
  }
}

/** Parses the impact route's `target` (`org` | `unit:<uuid>`); anything else is `skill_invalid`. */
export function parseRuleTarget(raw: string | undefined): SkillRuleTarget {
  if (raw === "org") return { kind: "org" };
  const m = /^unit:([0-9a-f-]{36})$/iu.exec(raw ?? "");
  if (m?.[1] && UUID.test(m[1])) return { kind: "unit", unitId: m[1].toLowerCase() };
  throw invalid("target is org or unit:<id>");
}

/**
 * `GET /skills/:id/rules/impact?target=` (UI-SPEC § 5.1): for a readable skill and a target the viewer may enforce on,
 * how many people a new rule would newly cover (`app.skill_rule_impact`), whether every covered person reads the
 * skill, and how many of them already hold the maximum of required skills.
 */
export async function ruleImpact(
  deps: RuleDeps,
  req: FastifyRequest,
  tx: Tx,
  p: { skillId: string; actorUserId: string; target: SkillRuleTarget },
): Promise<SkillRuleImpactView> {
  const skill = await readableSkill(tx, p.skillId, p.actorUserId);
  const target = await resolveTarget(tx, p.target);
  await deps.perms.assertCan(req, tx, "skill.enforce", target.resource);
  const people = await skillRuleImpact(tx, {
    skillId: skill.id,
    targetKind: target.subject,
    unitId: target.unit?.id ?? null,
  });
  return {
    target: p.target,
    people,
    readable: audienceCovers(skill, target),
    atCap: await membersAtCap(tx, skill.id, coverageOf(target)),
  };
}
