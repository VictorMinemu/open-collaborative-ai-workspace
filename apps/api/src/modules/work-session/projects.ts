import {
  AssignableTeams,
  AssignWorkProjectTeamRequest,
  CreateWorkProjectRequest,
  EventTypes,
  LinkableRepos,
  LinkWorkProjectRepoRequest,
  type Permission,
  RepoUnlinkImpact,
  UpdateWorkProjectRequest,
  WORK_PROJECT_LIMITS,
  type WorkProjectArchived,
  WorkProjectDetail,
  WorkProjectIndex,
  type WorkProjectLead,
  type WorkProjectMembership,
  WorkProjectParents,
  type WorkProjectPerson,
  type WorkProjectRepo,
  WorkProjectSearchQuery,
  type WorkProjectTeam,
  type WorkProjectUnitRef,
} from "@ocw/contracts";
import {
  devices,
  orgUnits,
  projects,
  type Tx,
  tenantOf,
  unitMemberships,
  workProjectRepos,
  workProjectSettings,
  workProjectTeams,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { deviceFacts, endFolderSharing, folderSharing, loadDeviceAccess } from "../device";
import {
  createUnit,
  orgResource,
  orgTopic,
  type PermissionService,
  type ResourceFacts,
  requireUnit,
  type UnitRow,
  unitResource,
  uuidArray,
  workProjectResource,
} from "../organization";
import { storedRule } from "./policy";
import type { WorkSessionService } from "./service";

/**
 * Team projects (Phase 07.9, D-01, D-02, D-03, D-10, D-13; ADR-0024): an org unit of kind `project` with direct
 * members (unit memberships), assigned teams, linked device repositories and one default audience for new sessions.
 * Who opens one is the resolver's `work_project` precondition over `app.work_project_access` (the one SQL rule, P-03);
 * who shapes one is `work_project.manage` on its parent (create, teams) or on the project (default, repositories).
 * Every change is audited with ids only and announced as `work_project.updated { unitId }` on `org:<id>`.
 */

const ProjectParams = z.object({ unitId: z.uuid() });
const TeamParams = z.object({ unitId: z.uuid(), teamId: z.uuid() });
const RepoParams = z.object({ unitId: z.uuid(), projectId: z.uuid() });

/** Rows the assignable-teams search returns. */
const ASSIGNABLE_MAX = 50;

/** The Postgres error behind a driver or Drizzle error (`code`, constraint name). */
function pgError(err: unknown): { code?: string; constraint?: string } {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return e?.cause?.code ? e.cause : { code: e?.code, constraint: e?.constraint };
}

const invalidTeamKind = () =>
  badRequest(
    "Only teams and departments, never a project, can be assigned to a project",
    "invalid_team_kind",
  );

/** The repository's link to this project (404 when it is linked elsewhere or not at all). */
async function requireLink(tx: Tx, unitId: string, projectId: string) {
  const [link] = await tx
    .select({ projectId: workProjectRepos.projectId, deviceId: workProjectRepos.deviceId })
    .from(workProjectRepos)
    .where(and(eq(workProjectRepos.projectId, projectId), eq(workProjectRepos.unitId, unitId)))
    .limit(1);
  if (!link) throw notFound("This repository is not linked to the project", "repo_not_linked");
  return link;
}

/**
 * Non-archived sessions on a repository, whatever the caller can see (UI-SPEC U-7): a definer count, a number only
 * (P-10).
 */
export async function repoSessionCount(tx: Tx, projectId: string): Promise<number> {
  const res = await tx.execute(sql`select app.work_project_repo_session_count(${projectId}::uuid) as n`);
  return Number((res.rows[0] as { n: number | string }).n);
}

/**
 * A team project as the routes decide on it. Phase 07.22 (D-15): `createdBy` and whether the caller is a direct member
 * (`viewerIsMember`) are the facts of the `project_creator` relation; the resolver decides what it grants.
 */
type ProjectUnit = Pick<UnitRow, "id" | "name" | "path" | "parentId" | "createdBy"> & {
  viewerIsMember: boolean;
};

/** A team project and the caller's access to it (one query); null when the id is not a project of the tenant. */
async function loadProject(
  tx: Tx,
  userId: string,
  unitId: string,
): Promise<{ unit: ProjectUnit; facts: ResourceFacts } | null> {
  const [row] = await tx
    .select({
      id: orgUnits.id,
      name: orgUnits.name,
      path: orgUnits.path,
      parentId: orgUnits.parentId,
      kind: orgUnits.kind,
      createdBy: orgUnits.createdBy,
      access: sql<string | null>`app.work_project_access(${orgUnits.id}, ${userId}::uuid)`,
      viewerIsMember: sql<boolean>`exists (select 1 from app.unit_memberships um
        where um.unit_id = ${orgUnits.id} and um.user_id = ${userId}::uuid)`,
    })
    .from(orgUnits)
    .where(eq(orgUnits.id, unitId))
    .limit(1);
  if (row?.kind !== "project") return null;
  const unit = {
    id: row.id,
    name: row.name,
    path: row.path,
    parentId: row.parentId,
    createdBy: row.createdBy,
    viewerIsMember: row.viewerIsMember === true,
  };
  return {
    unit,
    facts: workProjectResource(
      { id: row.id, path: row.path, access: row.access, createdBy: row.createdBy },
      userId,
    ),
  };
}

/**
 * The resolver facts of a team project for one person: its unit path and `project_member` from
 * `app.work_project_access(unit, user)` (definer, scoped to the tenant). The only way to build a `work_project`
 * resource from the database.
 */
export async function projectFacts(
  tx: Tx,
  userId: string,
  unit: { id: string; path: readonly string[] },
): Promise<ResourceFacts> {
  const res = await tx.execute(
    sql`select app.work_project_access(${unit.id}::uuid, ${userId}::uuid) as access`,
  );
  const access = (res.rows[0] as { access: string | null } | undefined)?.access ?? null;
  return workProjectResource({ id: unit.id, path: unit.path, access }, userId);
}

/** The parent unit of a project as a resource (create and team assignment are decided there). */
const parentResource = (unit: ProjectUnit) =>
  unitResource({ id: unit.parentId ?? unit.id, path: unit.path.slice(0, -1) });

/**
 * The project as a `unit` resource, where `unit.members.manage` is decided (the unit routes decide the same way). Phase
 * 07.22 (D-15): with the creator facts, so a creator who still belongs to it manages its people.
 */
const projectUnitResource = (unit: ProjectUnit, userId: string) =>
  unitResource(
    {
      id: unit.id,
      path: unit.path,
      kind: "project",
      createdBy: unit.createdBy,
      viewerIsMember: unit.viewerIsMember,
    },
    userId,
  );

type LoadedProject = { unit: ProjectUnit; facts: ResourceFacts };

/**
 * Refuses `permission` on `resource` for a project the caller was already refused: 404 when they cannot open the project
 * (its existence never leaks), else 403 with the resolver's denial.
 */
async function refuseOnProject(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  project: LoadedProject,
  permission: Permission,
  resource: ResourceFacts,
): Promise<void> {
  const opens = await perms.can(req, tx, "work_session.read", project.facts);
  await perms.assertCan(req, tx, permission, resource, opens ? {} : { hideAs404: true });
}

/**
 * The project for a write: 404 when it is not a team project of the tenant; a denied `permission` answers 404 too when
 * the caller cannot open the project (its existence never leaks), else 403 with the denial.
 */
export async function projectFor(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  unitId: string,
  permission: Permission,
  on: "project" | "parent",
) {
  const project = await loadProject(tx, authOf(req).userId, unitId);
  if (!project) throw notFound();
  const resource = on === "project" ? project.facts : parentResource(project.unit);
  if (!(await perms.can(req, tx, permission, resource))) {
    await refuseOnProject(req, tx, perms, project, permission, resource);
  }
  return project;
}

/**
 * Who may open a team project to more people (D-10, D-14; Phase 07.22, D-15): `parent` = `work_project.manage` on its
 * parent (admins, the leads of the parent's subtree); `creator` = the project's creator who still belongs to it and
 * whom the resolver grants its people (`unit.members.manage` through `project_creator`, a deny still wins).
 */
interface AssignRights {
  parent: boolean;
  creator: boolean;
}

async function assignRights(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  unit: ProjectUnit,
): Promise<AssignRights> {
  const userId = authOf(req).userId;
  const parent = await perms.can(req, tx, "work_project.manage", parentResource(unit));
  const creator =
    unit.createdBy === userId &&
    unit.viewerIsMember &&
    (await perms.can(req, tx, "unit.members.manage", projectUnitResource(unit, userId)));
  return { parent, creator };
}

/** Teams and departments not assigned to the project yet, optionally matching `q` (never a project, D-13). */
async function assignableCandidates(tx: Tx, projectUnitId: string, q: string) {
  return tx
    .select({ id: orgUnits.id, name: orgUnits.name, kind: orgUnits.kind, path: orgUnits.path })
    .from(orgUnits)
    .where(
      and(
        inArray(orgUnits.kind, ["team", "department"]),
        q === "" ? undefined : sql`position(${q} in lower(${orgUnits.name})) > 0`,
        sql`not exists (select 1 from app.work_project_teams t where t.project_unit_id = ${projectUnitId}::uuid and t.team_unit_id = ${orgUnits.id})`,
      ),
    )
    .orderBy(asc(sql`lower(${orgUnits.name})`), asc(orgUnits.id));
}

/**
 * The units the caller may assign, as the write decides each one: with `parent`, the units they manage
 * (`work_project.manage`: every team and department for admins, the subtree they lead for leads, D-14); with `creator`,
 * the units they may create projects in (`work_project.create`: the teams they belong to, D-15, D-16), never an
 * unrelated team (T-07.22-14-01). Order kept.
 */
async function assignableBy<T extends { id: string; path: string[] }>(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  rights: AssignRights,
  candidates: readonly T[],
): Promise<T[]> {
  const allowed = new Set<string>();
  if (rights.parent) {
    for (const u of await perms.filter(req, tx, candidates, "work_project.manage", (u) => unitResource(u))) {
      allowed.add(u.id);
    }
  }
  if (rights.creator) {
    const rest = candidates.filter((u) => !allowed.has(u.id));
    for (const u of await perms.filter(req, tx, rest, "work_project.create", (u) => unitResource(u))) {
      allowed.add(u.id);
    }
  }
  return candidates.filter((u) => allowed.has(u.id));
}

/** Durable `work_project.updated` on `org:<id>`, ids only (D-08, T-07.9-04-06). */
async function projectChanged(core: Core, tx: Tx, unitId: string): Promise<void> {
  await core.realtime.appendEvent(tx, orgTopic(tenantOf(tx).organizationId), EventTypes.workProjectUpdated, {
    unitId,
  });
}

// ---------------------------------------------------------------- read models

/** Ancestor names (root first, without the unit itself) from one read of the organization's units. */
function trailFrom(units: ReadonlyArray<{ id: string; name: string }>) {
  const names = new Map(units.map((u) => [u.id, u.name]));
  return (path: readonly string[]) =>
    path.slice(0, -1).flatMap((id) => {
      const name = names.get(id);
      return name === undefined ? [] : [name];
    });
}

/** Names of the units on `path` minus its last entry, root first ("Engineering › Web"). */
async function trailOf(tx: Tx, path: readonly string[]): Promise<string[]> {
  const ancestors = path.slice(0, -1);
  if (ancestors.length === 0) return [];
  const rows = await tx
    .select({ id: orgUnits.id, name: orgUnits.name })
    .from(orgUnits)
    .where(inArray(orgUnits.id, ancestors));
  const names = new Map(rows.map((r) => [r.id, r.name]));
  return ancestors.flatMap((id) => {
    const name = names.get(id);
    return name === undefined ? [] : [name];
  });
}

/**
 * A team or department as the index names it (07.10, R1); `undefined` for a missing id or a project (a project's
 * parent and top unit are never projects, D-13).
 */
function unitRefFrom(units: ReadonlyArray<{ id: string; name: string; kind: string }>) {
  const byId = new Map(units.map((u) => [u.id, u]));
  return (id: string | undefined): WorkProjectUnitRef | undefined => {
    const u = id === undefined ? undefined : byId.get(id);
    return u && (u.kind === "team" || u.kind === "department")
      ? { id: u.id, name: u.name, kind: u.kind }
      : undefined;
  };
}

/**
 * Every unit on the paths of the caller's unit memberships (root → self), read once per request: the chat sidebar's
 * member-unit rule (`memberUnitIdsOf`, semantics only), so `top.viewerIsMember` reads like a chat section's.
 */
async function memberUnitIds(tx: Tx, userId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ path: orgUnits.path })
    .from(unitMemberships)
    .innerJoin(orgUnits, eq(orgUnits.id, unitMemberships.unitId))
    .where(eq(unitMemberships.userId, userId));
  return new Set(rows.flatMap((r) => r.path));
}

/**
 * How the caller belongs to an index row (07.10, PD-06), from the `app.work_project_access` level the index already
 * read: `lead`, `member` and `team` as they are; `admin`, or no level on a row the `managed` filter kept (D-14), is
 * `manager`. A label only: the row was already decided by the resolver (C-01).
 */
function membershipOf(access: string | null): WorkProjectMembership {
  return access === "lead" || access === "member" || access === "team" ? access : "manager";
}

/** The units the caller is a direct member of (lead or member): D-16's "units they belong to", R7's own team. */
async function directUnitIds(tx: Tx, userId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ unitId: unitMemberships.unitId })
    .from(unitMemberships)
    .where(eq(unitMemberships.userId, userId));
  return new Set(rows.map((r) => r.unitId));
}

type UnitListRow = { id: string; name: string; kind: "department" | "team" | "project"; path: string[] };

/**
 * Phase 07.22 (D-01, D-16): the teams and departments where the caller may create a team project, decided by the
 * resolver as `work_project.create` on each unit (direct memberships, the subtree a lead leads, every unit for an
 * admin; Work Zone off on a unit takes it out). Never a project (D-13).
 */
async function creatableParents(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  units: readonly UnitListRow[],
): Promise<UnitListRow[]> {
  return perms.filter(
    req,
    tx,
    units.filter((u) => u.kind !== "project"),
    "work_project.create",
    (u) => unitResource(u),
  );
}

/** Active people with access to the project (`app.work_project_people`: members ∪ team members, never admins). */
async function projectPeople(tx: Tx, unitId: string): Promise<WorkProjectPerson[]> {
  const res = await tx.execute(sql`
    select p.user_id, m.display_name, m.avatar_url
      from app.work_project_people(${unitId}::uuid) p
      join app.org_members m on m.user_id = p.user_id
     order by lower(m.display_name), p.user_id`);
  return (res.rows as Array<{ user_id: string; display_name: string; avatar_url: string | null }>).map(
    (r) => ({
      userId: r.user_id,
      name: r.display_name,
      avatarUrl: r.avatar_url,
    }),
  );
}

/**
 * Active members of each unit's subtree, the people an assigned team brings (a department counts its teams' people
 * too). D-14: never through a membership of a project nested under it, as `app.work_project_access`'s team branch.
 */
export async function subtreeMemberCounts(tx: Tx, unitIds: readonly string[]): Promise<Map<string, number>> {
  if (unitIds.length === 0) return new Map();
  const res = await tx.execute(sql`
    select t.id, (
      select count(distinct um.user_id)::int
        from app.unit_memberships um
        join app.org_units ou on ou.id = um.unit_id and ou.kind <> 'project'
        join app.org_members m on m.user_id = um.user_id and m.deactivated_at is null
       where t.id = any (ou.path)
    ) as n
      from unnest(${uuidArray(unitIds)}) as t(id)`);
  return new Map((res.rows as Array<{ id: string; n: number }>).map((r) => [r.id, Number(r.n)]));
}

/** The teams and departments assigned to a team project, with their subtree member counts (never a project). */
export async function assignedTeams(tx: Tx, unitId: string): Promise<WorkProjectTeam[]> {
  const rows = await tx
    .select({ id: orgUnits.id, name: orgUnits.name, kind: orgUnits.kind })
    .from(workProjectTeams)
    .innerJoin(orgUnits, eq(orgUnits.id, workProjectTeams.teamUnitId))
    .where(eq(workProjectTeams.projectUnitId, unitId))
    .orderBy(asc(sql`lower(${orgUnits.name})`), asc(orgUnits.id));
  const counts = await subtreeMemberCounts(
    tx,
    rows.map((r) => r.id),
  );
  return rows.flatMap((r) =>
    r.kind === "project"
      ? []
      : [{ id: r.id, name: r.name, kind: r.kind, memberCount: counts.get(r.id) ?? 0 }],
  );
}

async function linkedRepos(tx: Tx, unitId: string): Promise<WorkProjectRepo[]> {
  const rows = await tx
    .select({ p: projects, d: devices })
    .from(workProjectRepos)
    .innerJoin(
      projects,
      and(isNull(projects.folderPreparationId), eq(projects.id, workProjectRepos.projectId)),
    )
    .innerJoin(devices, eq(devices.id, workProjectRepos.deviceId))
    .where(eq(workProjectRepos.unitId, unitId))
    .orderBy(asc(sql`lower(${projects.name})`), asc(projects.id));
  return rows.map(({ p, d }) => ({
    projectId: p.id,
    name: p.name,
    deviceId: d.id,
    deviceName: d.name,
    deviceOnline: d.status === "online" && d.revokedAt === null,
    branch: p.defaultBranch,
    available: p.removedAt === null && d.revokedAt === null,
  }));
}

/** `default_visibility`, or `project` when the project has no settings row (D-03: on by default). */
export async function defaultVisibilityOf(tx: Tx, unitId: string): Promise<"project" | "owner"> {
  const [row] = await tx
    .select({ v: workProjectSettings.defaultVisibility })
    .from(workProjectSettings)
    .where(eq(workProjectSettings.unitId, unitId))
    .limit(1);
  return row?.v ?? "project";
}

/**
 * Phase 07.22 (D-17): when and by whom the project was archived, or null while it is active (no settings row, or
 * restored). A person who has since left the organization is named "A former member".
 */
export async function projectArchiveOf(tx: Tx, unitId: string): Promise<WorkProjectArchived | null> {
  const res = await tx.execute(sql`
    select s.archived_at, s.archived_by, m.display_name
      from app.work_project_settings s
      left join app.org_members m on m.user_id = s.archived_by
     where s.unit_id = ${unitId}::uuid and s.archived_at is not null`);
  const row = res.rows[0] as
    | { archived_at: Date | string; archived_by: string | null; display_name: string | null }
    | undefined;
  if (!row || row.archived_by === null) return null;
  return {
    at: new Date(row.archived_at).toISOString(),
    byUserId: row.archived_by,
    byName: row.display_name ?? "A former member",
  };
}

/** Phase 07.22 (D-17): an archived project takes no new session and no new folder. */
export async function isProjectArchived(tx: Tx, unitId: string): Promise<boolean> {
  const [row] = await tx
    .select({ at: workProjectSettings.archivedAt })
    .from(workProjectSettings)
    .where(eq(workProjectSettings.unitId, unitId))
    .limit(1);
  return row?.at != null;
}

/** 409 `project_archived`: what a new session or a new folder on an archived project is told (D-17). */
export const PROJECT_ARCHIVED_MESSAGE = "This project is archived. Ask one of its leads to restore it.";

/**
 * 07.13.1.1 (D-08, PD-16): the project's naming rule for its sessions' titles, or null (no settings row, or none set).
 * Untrusted wording data: returned as plain text, never logged or audited.
 */
export async function projectNamingRuleOf(tx: Tx, unitId: string): Promise<string | null> {
  const [row] = await tx
    .select({ rule: workProjectSettings.namingRule })
    .from(workProjectSettings)
    .where(eq(workProjectSettings.unitId, unitId))
    .limit(1);
  return storedRule(row?.rule);
}

/**
 * Phase 07.22 (R12): the project's first active leads by name (case-insensitive, then id), so the page can say whom to
 * ask. Ids and display names only.
 */
async function projectLeads(tx: Tx, unitId: string): Promise<WorkProjectLead[]> {
  const res = await tx.execute(sql`
    select um.user_id, m.display_name
      from app.unit_memberships um
      join app.org_members m on m.user_id = um.user_id and m.deactivated_at is null
     where um.unit_id = ${unitId}::uuid and um.role = 'lead'
     order by lower(m.display_name), um.user_id
     limit ${WORK_PROJECT_LIMITS.leadsMax}`);
  return (res.rows as Array<{ user_id: string; display_name: string }>).map((r) => ({
    userId: r.user_id,
    displayName: r.display_name,
  }));
}

/** ADR-0205: who adds people to a team project (its leads by name) and whether the caller may, directly. */
export async function projectPeopleManagers(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  unitId: string,
): Promise<{ leads: string[]; canAdd: boolean }> {
  const { userId } = authOf(req);
  const project = await loadProject(tx, userId, unitId);
  const canAdd =
    project !== null &&
    (await perms.can(req, tx, "unit.members.manage", projectUnitResource(project.unit, userId)));
  return { leads: (await projectLeads(tx, unitId)).map((l) => l.displayName), canAdd };
}

/** The project page's model, decided for the request's principal (`viewerCan` gates the UI only). */
async function projectDetail(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  project: { unit: ProjectUnit; facts: ResourceFacts },
): Promise<WorkProjectDetail> {
  const { unit, facts } = project;
  if (unit.parentId === null) throw new Error("a team project always has a parent unit (D-13)");
  const people = await projectPeople(tx, unit.id);
  const manage = await perms.can(req, tx, "work_project.manage", facts);
  // Phase 07.22 (D-15): the creator who still belongs to the project manages its people and adds the teams they
  // belong to (offered only while one of them is left to add).
  const rights = await assignRights(req, tx, perms, unit);
  const assignTeams =
    rights.parent ||
    (rights.creator &&
      (
        await assignableBy(
          req,
          tx,
          perms,
          { parent: false, creator: true },
          await assignableCandidates(tx, unit.id, ""),
        )
      ).length > 0);
  const members = await perms.can(
    req,
    tx,
    "unit.members.manage",
    projectUnitResource(unit, authOf(req).userId),
  );
  // D-14: a manager may lack project access; the page then says why none of its sessions shows (07.9-13).
  const open = await perms.can(req, tx, "work_session.read", facts);
  return WorkProjectDetail.parse({
    id: unit.id,
    name: unit.name,
    parentId: unit.parentId,
    trail: await trailOf(tx, unit.path),
    defaultVisibility: await defaultVisibilityOf(tx, unit.id),
    // 07.13.1.1 (D-08): everyone who opens the page reads the rule (it reaches every session agent of the project).
    namingRule: await projectNamingRuleOf(tx, unit.id),
    access: { count: people.length, people: people.slice(0, WORK_PROJECT_LIMITS.accessPeople) },
    teams: await assignedTeams(tx, unit.id),
    repos: await linkedRepos(tx, unit.id),
    // D-17: archiving is `work_project.manage` on the project (its leads, leads above it, admins; not its creator).
    // ADR-0132: whoever may archive it may delete it.
    viewerCan: { manage, assignTeams, members, open, archive: manage, delete: manage },
    leads: await projectLeads(tx, unit.id),
    archived: await projectArchiveOf(tx, unit.id),
  });
}

/** ADR-0132: the archived projects the caller may restore or delete, the latest archived first. */
async function archivedProjects(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  userId: string,
  trail: (path: readonly string[]) => string[],
) {
  const rows = await tx
    .select({
      id: orgUnits.id,
      name: orgUnits.name,
      path: orgUnits.path,
      access: sql<string | null>`app.work_project_access(${orgUnits.id}, ${userId}::uuid)`,
      archivedAt: workProjectSettings.archivedAt,
    })
    .from(orgUnits)
    .innerJoin(workProjectSettings, eq(workProjectSettings.unitId, orgUnits.id))
    .where(and(eq(orgUnits.kind, "project"), isNotNull(workProjectSettings.archivedAt)))
    .orderBy(desc(workProjectSettings.archivedAt), asc(orgUnits.id));
  const mine = await perms.filter(req, tx, rows, "work_project.manage", (r) =>
    workProjectResource(r, userId),
  );
  return mine.map((r) => ({
    id: r.id,
    name: r.name,
    trail: trail(r.path),
    archivedAt: new Date(r.archivedAt!).toISOString(),
  }));
}

// ---------------------------------------------------------------- routes

export function registerProjectRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  service: AccessChecks,
): void {
  const tags = ["work-session"];
  const requireUser = core.identity.requireUser;
  const user = { config: { authz: "user" as const }, preHandler: requireUser };

  app.get(
    "/work-projects",
    {
      config: { authz: "user" },
      // The page gate: the Work Zone (a standard role, or the module off, gets 403 as on `GET /projects`).
      preHandler: [requireUser, perms.requirePermission("work_session.read")],
      schema: { tags, response: { 200: WorkProjectIndex } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        const units = await tx
          .select({ id: orgUnits.id, name: orgUnits.name, kind: orgUnits.kind, path: orgUnits.path })
          .from(orgUnits);
        const trail = trailFrom(units);
        const rows = await tx
          .select({
            id: orgUnits.id,
            name: orgUnits.name,
            path: orgUnits.path,
            access: sql<string | null>`app.work_project_access(${orgUnits.id}, ${userId}::uuid)`,
          })
          .from(orgUnits)
          // Phase 07.22 (D-17): an archived project leaves the lists (its page still opens by its id).
          .leftJoin(workProjectSettings, eq(workProjectSettings.unitId, orgUnits.id))
          .where(and(eq(orgUnits.kind, "project"), isNull(workProjectSettings.archivedAt)))
          .orderBy(asc(sql`lower(${orgUnits.name})`), asc(orgUnits.id));
        // Only the projects the caller can open (D-02) or manage (D-14: a lead of the parent opens its page): the
        // others are absent, never named (T-07.9-04-03).
        const readable = new Set(
          (await perms.filter(req, tx, rows, "work_session.read", (r) => workProjectResource(r, userId))).map(
            (r) => r.id,
          ),
        );
        const managed = new Set(
          (
            await perms.filter(
              req,
              tx,
              rows.filter((r) => !readable.has(r.id)),
              "work_project.manage",
              (r) => workProjectResource(r, userId),
            )
          ).map((r) => r.id),
        );
        const open = rows.filter((r) => readable.has(r.id) || managed.has(r.id));
        const ids = open.map((r) => r.id);
        // 07.10 (R1): where each listed project sits and how the caller belongs, from the units already read and one
        // read of the caller's membership paths (never one query per project, D-09).
        const unitRef = unitRefFrom(units);
        const mine = open.length > 0 ? await memberUnitIds(tx, userId) : new Set<string>();
        const placed = (r: (typeof open)[number]) => {
          const parent = unitRef(r.path.at(-2));
          const top = unitRef(r.path[0]);
          if (!parent || !top)
            throw new Error("a team project always sits under a team or department (D-13)");
          return {
            parent,
            top: { ...top, viewerIsMember: mine.has(top.id) },
            membership: membershipOf(r.access),
          };
        };
        const people = new Map<string, number>();
        const repoCounts = new Map<string, number>();
        if (ids.length > 0) {
          const res = await tx.execute(sql`
            select t.id, (select count(*)::int from app.work_project_people(t.id)) as n
              from unnest(${uuidArray(ids)}) as t(id)`);
          for (const r of res.rows as Array<{ id: string; n: number }>) people.set(r.id, Number(r.n));
          const repos = await tx
            .select({ unitId: workProjectRepos.unitId, n: sql<number>`count(*)::int` })
            .from(workProjectRepos)
            .where(inArray(workProjectRepos.unitId, ids))
            .groupBy(workProjectRepos.unitId);
          for (const r of repos) repoCounts.set(r.unitId, Number(r.n));
        }
        // Usable repositories linked to no team project (`GET /projects`'s `device.use` filter).
        const unlinked = await tx
          .select({ p: projects, d: devices })
          .from(projects)
          .innerJoin(devices, eq(devices.id, projects.deviceId))
          .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, projects.id))
          .where(
            and(
              isNull(devices.revokedAt),
              eq(projects.kind, "folder"),
              isNull(projects.folderPreparationId),
              isNull(projects.removedAt),
              isNull(workProjectRepos.projectId),
            ),
          )
          .orderBy(asc(sql`lower(${projects.name})`), asc(projects.id));
        const access = await loadDeviceAccess(tx, userId);
        const personal = await perms.filter(req, tx, unlinked, "device.use", ({ p, d }) =>
          deviceFacts(d, userId, access.onProject(p.id)),
        );
        const sharing = await folderSharing(tx, userId, personal);
        // Phase 07.22 (D-01, D-16): "New project" wherever the caller may create one (was `work_project.manage`).
        const parents = await creatableParents(req, tx, perms, units);
        // ADR-0106: or a personal project, on one of their own devices that creates projects.
        const personalCreate =
          parents.length === 0 &&
          (
            await tx
              .select({ id: devices.id })
              .from(devices)
              .where(
                and(
                  eq(devices.ownerUserId, userId),
                  isNull(devices.revokedAt),
                  isNotNull(devices.projectCreateVersion),
                  inArray(devices.hostKind, ["desktop", "service"]),
                ),
              )
              .limit(1)
          ).length > 0 &&
          (await perms.decide(tx, { kind: "user", userId }, "work_session.create", orgResource())).allowed;
        return {
          archivedProjects: await archivedProjects(req, tx, perms, userId, trail),
          teamProjects: open.map((r) => ({
            id: r.id,
            name: r.name,
            trail: trail(r.path),
            peopleCount: people.get(r.id) ?? 0,
            repoCount: repoCounts.get(r.id) ?? 0,
            ...placed(r),
          })),
          personalRepos: personal.map(({ p, d }) => ({
            ...sharing.get(p.id),
            projectId: p.id,
            name: p.name,
            deviceId: d.id,
            deviceName: d.name,
            deviceOnline: d.status === "online",
          })),
          viewerCan: { create: parents.length > 0 || personalCreate },
        };
      }),
  );

  app.get(
    "/work-projects/parents",
    { ...user, schema: { tags, response: { 200: WorkProjectParents } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const units = await tx
          .select({ id: orgUnits.id, name: orgUnits.name, kind: orgUnits.kind, path: orgUnits.path })
          .from(orgUnits);
        const trail = trailFrom(units);
        // D-13, Phase 07.22 (D-01, D-16): the teams and departments where the caller may create (admins: all); never
        // a project. R7: `viewerIsMember` from the caller's direct memberships (the dialog preselects their own team);
        // U-4: `viewerCanManage` where they may also create without a folder (`POST /work-projects`'s own rule).
        const parents = await creatableParents(req, tx, perms, units);
        const manageable = new Set(
          (await perms.filter(req, tx, parents, "work_project.manage", (u) => unitResource(u))).map(
            (u) => u.id,
          ),
        );
        const direct = await directUnitIds(tx, authOf(req).userId);
        // Sorted as the tree reads: by trail, then name (case-insensitive), then id.
        const label = (u: { name: string; trail: readonly string[] }) =>
          [...u.trail, u.name].join("\u0000").toLowerCase();
        const order = (a: { id: string; name: string; trail: string[] }, b: typeof a) => {
          const [la, lb] = [label(a), label(b)];
          if (la !== lb) return la < lb ? -1 : 1;
          return a.id < b.id ? -1 : 1;
        };
        return {
          parents: parents
            .flatMap((u) =>
              u.kind === "project"
                ? []
                : // 07.10 (R3): the section a parent belongs to is the top-level unit of its path.
                  [
                    {
                      id: u.id,
                      name: u.name,
                      kind: u.kind,
                      trail: trail(u.path),
                      topId: u.path[0] ?? u.id,
                      viewerIsMember: direct.has(u.id),
                      viewerCanManage: manageable.has(u.id),
                    },
                  ],
            )
            .sort(order),
        };
      }),
  );

  app.post(
    "/work-projects",
    { ...user, schema: { tags, body: CreateWorkProjectRequest, response: { 200: WorkProjectDetail } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        const { name, parentId } = req.body;
        // D-10, P-11: admins and the leads of the parent's subtree; the kind rule (team or department, D-13) is
        // checked by `createUnit` once the caller may act there.
        const parent = await requireUnit(tx, parentId);
        await perms.assertCan(req, tx, "work_project.manage", unitResource(parent));
        // D-13: `createUnit` makes the creator the project's lead (a member when their role cannot lead), audited.
        const unit = await createUnit(core, tx, { kind: "project", name, parentId, createdBy: userId });
        const project = await loadProject(tx, userId, unit.id);
        if (!project) throw new Error("created project not found");
        return projectDetail(req, tx, perms, project);
      }),
  );

  app.get(
    "/work-projects/:unitId",
    { ...user, schema: { tags, params: ProjectParams, response: { 200: WorkProjectDetail } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const project = await loadProject(tx, authOf(req).userId, req.params.unitId);
        // Unknown ids, other kinds and projects the caller can neither open nor manage answer the same 404
        // (T-07.9-04-03). D-14: whoever manages a project (its leads, leads above it, admins) opens its page; the
        // sessions it lists still come from each viewer's own audience (`GET /work-sessions`).
        if (!project) throw notFound();
        if (!(await perms.can(req, tx, "work_project.manage", project.facts))) {
          await perms.assertCan(req, tx, "work_session.read", project.facts, { hideAs404: true });
        }
        return projectDetail(req, tx, perms, project);
      }),
  );

  app.patch(
    "/work-projects/:unitId",
    {
      ...user,
      schema: {
        tags,
        params: ProjectParams,
        body: UpdateWorkProjectRequest,
        response: { 200: WorkProjectDetail },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        // D-03: the project's leads, leads above it and admins.
        const project = await projectFor(req, tx, perms, req.params.unitId, "work_project.manage", "project");
        const organizationId = tenantOf(tx).organizationId;
        let changed = false;
        const to = req.body.defaultVisibility;
        const from = await defaultVisibilityOf(tx, project.unit.id);
        if (to !== undefined && from !== to) {
          await tx
            .insert(workProjectSettings)
            .values({ organizationId, unitId: project.unit.id, defaultVisibility: to, updatedBy: userId })
            .onConflictDoUpdate({
              target: workProjectSettings.unitId,
              set: { defaultVisibility: to, updatedBy: userId, updatedAt: sql`now()` },
            });
          await core.audit.record(tx, {
            action: "work_project.default_changed",
            resourceType: "org_unit",
            resourceId: project.unit.id,
            metadata: { from, to },
          });
          changed = true;
        }
        // 07.13.1.1 (D-08, PD-16): the project's naming rule; blank = none. Audited by its length only (0 = cleared).
        if (req.body.namingRule !== undefined) {
          const rule = storedRule(req.body.namingRule);
          if (rule !== (await projectNamingRuleOf(tx, project.unit.id))) {
            await tx
              .insert(workProjectSettings)
              .values({ organizationId, unitId: project.unit.id, namingRule: rule, updatedBy: userId })
              .onConflictDoUpdate({
                target: workProjectSettings.unitId,
                set: { namingRule: rule, updatedBy: userId, updatedAt: sql`now()` },
              });
            await core.audit.record(tx, {
              action: "work_project.naming_rule_changed",
              resourceType: "org_unit",
              resourceId: project.unit.id,
              metadata: { length: rule?.length ?? 0 },
            });
            changed = true;
          }
        }
        if (changed) await projectChanged(core, tx, project.unit.id);
        return projectDetail(req, tx, perms, project);
      }),
  );

  // ---------------------------------------------------------------- archive (Phase 07.22, D-17)

  /**
   * D-17: archive or restore a team project. `work_project.manage` on the project (its leads, leads above it, admins;
   * never its creator alone, A7). Only `archived_at` / `archived_by` change: no unit, membership, team, folder link or
   * session is deleted or unlinked. A repeat changes nothing and records nothing; a change is audited and announced.
   */
  const setArchived = (archive: boolean) => async (req: FastifyRequest<{ Params: { unitId: string } }>) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const { userId } = authOf(req);
      const project = await projectFor(req, tx, perms, req.params.unitId, "work_project.manage", "project");
      if ((await isProjectArchived(tx, project.unit.id)) !== archive) {
        const set = archive
          ? { archivedAt: sql`now()`, archivedBy: userId }
          : { archivedAt: null, archivedBy: null };
        await tx
          .insert(workProjectSettings)
          .values({
            organizationId: tenantOf(tx).organizationId,
            unitId: project.unit.id,
            updatedBy: userId,
            ...set,
          })
          .onConflictDoUpdate({
            target: workProjectSettings.unitId,
            set: { ...set, updatedBy: userId, updatedAt: sql`now()` },
          });
        await core.audit.record(tx, {
          action: archive ? "work_project.archived" : "work_project.restored",
          resourceType: "org_unit",
          resourceId: project.unit.id,
          metadata: { unitId: project.unit.id },
        });
        await projectChanged(core, tx, project.unit.id);
      }
      return projectDetail(req, tx, perms, project);
    });

  app.post(
    "/work-projects/:unitId/archive",
    { ...user, schema: { tags, params: ProjectParams, response: { 200: WorkProjectDetail } } },
    setArchived(true),
  );

  app.post(
    "/work-projects/:unitId/restore",
    { ...user, schema: { tags, params: ProjectParams, response: { 200: WorkProjectDetail } } },
    setArchived(false),
  );

  // ---------------------------------------------------------------- assigned teams (D-01, D-10)

  app.get(
    "/work-projects/:unitId/assignable-teams",
    {
      ...user,
      schema: {
        tags,
        params: ProjectParams,
        querystring: WorkProjectSearchQuery,
        response: { 200: AssignableTeams },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const project = await loadProject(tx, authOf(req).userId, req.params.unitId);
        if (!project) throw notFound();
        const rights = await assignRights(req, tx, perms, project.unit);
        if (!rights.parent && !rights.creator) {
          await refuseOnProject(req, tx, perms, project, "work_project.manage", parentResource(project.unit));
        }
        const q = req.query.q?.toLowerCase() ?? "";
        const candidates = await assignableCandidates(tx, project.unit.id, q);
        // D-14, D-15: only the units the caller may assign, as the write decides them.
        const rows = (await assignableBy(req, tx, perms, rights, candidates)).slice(0, ASSIGNABLE_MAX);
        const counts = await subtreeMemberCounts(
          tx,
          rows.map((r) => r.id),
        );
        return {
          teams: rows.flatMap((r) =>
            r.kind === "project"
              ? []
              : [{ id: r.id, name: r.name, kind: r.kind, memberCount: counts.get(r.id) ?? 0 }],
          ),
        };
      }),
  );

  app.post(
    "/work-projects/:unitId/teams",
    {
      ...user,
      schema: {
        tags,
        params: ProjectParams,
        body: AssignWorkProjectTeamRequest,
        response: { 200: WorkProjectDetail },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        // D-10, P-11: admins and the leads of the parent's subtree, never a project lead alone; Phase 07.22 (D-15):
        // also the project's creator while they belong to it.
        const project = await loadProject(tx, userId, req.params.unitId);
        if (!project) throw notFound();
        const rights = await assignRights(req, tx, perms, project.unit);
        if (!rights.parent && !rights.creator) {
          await refuseOnProject(req, tx, perms, project, "work_project.manage", parentResource(project.unit));
        }
        // Loaded inside the tenant: a unit of another organization is simply not found (T-07.9-04-04).
        const team = await requireUnit(tx, req.body.unitId);
        if (team.kind === "project" || team.id === project.unit.id) throw invalidTeamKind();
        // D-14: assigning a unit opens the project to its people, so the caller must manage that unit too (admins:
        // any; leads: the subtree they lead). D-15 (T-07.22-14-01): a creator assigns only a unit they may create
        // projects in (one they belong to), never an unrelated team. The list above offers exactly these.
        const [may] = await assignableBy(req, tx, perms, rights, [team]);
        if (!may) {
          await perms.assertCan(
            req,
            tx,
            rights.parent ? "work_project.manage" : "work_project.create",
            unitResource(team),
          );
          throw new Error("assignableBy and the resolver disagree");
        }
        await assignProjectTeam(tx, core, userId, project, team);
        return projectDetail(req, tx, perms, project);
      }),
  );

  app.delete(
    "/work-projects/:unitId/teams/:teamId",
    { ...user, schema: { tags, params: TeamParams, response: { 200: WorkProjectDetail } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const project = await projectFor(req, tx, perms, req.params.unitId, "work_project.manage", "parent");
        const [removed] = await tx
          .delete(workProjectTeams)
          .where(
            and(
              eq(workProjectTeams.projectUnitId, project.unit.id),
              eq(workProjectTeams.teamUnitId, req.params.teamId),
            ),
          )
          .returning({ teamId: workProjectTeams.teamUnitId });
        if (!removed) throw notFound("This team is not assigned to the project", "team_not_assigned");
        await core.audit.record(tx, {
          action: "work_project.team_removed",
          resourceType: "org_unit",
          resourceId: project.unit.id,
          metadata: { teamId: removed.teamId },
        });
        await projectChanged(core, tx, project.unit.id);
        return projectDetail(req, tx, perms, project);
      }),
  );

  // ---------------------------------------------------------------- linked repositories (D-01, D-10)

  app.get(
    "/work-projects/:unitId/linkable-repos",
    { ...user, schema: { tags, params: ProjectParams, response: { 200: LinkableRepos } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        await projectFor(req, tx, perms, req.params.unitId, "work_project.manage", "project");
        const rows = await tx
          .select({
            p: projects,
            d: devices,
            linkedId: workProjectRepos.unitId,
            linkedName: orgUnits.name,
            linkedPath: orgUnits.path,
            linkedAccess: sql<string | null>`case when ${workProjectRepos.unitId} is null then null
              else app.work_project_access(${workProjectRepos.unitId}, ${userId}::uuid) end`,
          })
          .from(projects)
          .innerJoin(devices, eq(devices.id, projects.deviceId))
          .leftJoin(workProjectRepos, eq(workProjectRepos.projectId, projects.id))
          .leftJoin(orgUnits, eq(orgUnits.id, workProjectRepos.unitId))
          .where(
            and(
              isNull(devices.revokedAt),
              eq(projects.kind, "folder"),
              isNull(projects.folderPreparationId),
              isNull(projects.removedAt),
              // ADR-0106: only its creator brings a private folder to a team, never someone it is shared with.
              or(eq(projects.personal, false), eq(projects.createdBy, userId)),
            ),
          )
          .orderBy(
            asc(sql`lower(${devices.name})`),
            asc(devices.id),
            asc(sql`lower(${projects.name})`),
            asc(projects.id),
          );
        // Repositories on devices the caller may use, as `GET /projects` decides them (D-10).
        const access = await loadDeviceAccess(tx, userId);
        const usable = await perms.filter(req, tx, rows, "device.use", ({ d }) =>
          deviceFacts(d, userId, access),
        );
        // D-14: the team project a repository is in is named only to someone who can open it.
        const openable = new Set(
          (
            await perms.filter(
              req,
              tx,
              usable.filter((r) => r.linkedId !== null && r.linkedPath !== null),
              "work_session.read",
              (r) =>
                workProjectResource(
                  { id: r.linkedId ?? "", path: r.linkedPath ?? [], access: r.linkedAccess },
                  userId,
                ),
            )
          ).map((r) => r.p.id),
        );
        const byDevice = new Map<string, LinkableRepos["devices"][number]>();
        for (const { p, d, linkedId, linkedName } of usable) {
          let entry = byDevice.get(d.id);
          if (!entry) {
            entry = { deviceId: d.id, deviceName: d.name, deviceOnline: d.status === "online", repos: [] };
            byDevice.set(d.id, entry);
          }
          const hidden = linkedId !== null && !openable.has(p.id);
          entry.repos.push({
            projectId: p.id,
            name: p.name,
            linkedTo: linkedId && linkedName && !hidden ? { id: linkedId, name: linkedName } : null,
            ...(hidden ? { linkedToHidden: true } : {}),
          });
        }
        return { devices: [...byDevice.values()] };
      }),
  );

  app.post(
    "/work-projects/:unitId/repos",
    {
      ...user,
      schema: {
        tags,
        params: ProjectParams,
        body: LinkWorkProjectRepoRequest,
        response: { 200: WorkProjectDetail },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        const project = await projectFor(req, tx, perms, req.params.unitId, "work_project.manage", "project");
        // Phase 07.22 (D-17): an archived project takes no new folder until it is restored.
        if (await isProjectArchived(tx, project.unit.id)) {
          throw conflict(PROJECT_ARCHIVED_MESSAGE, "project_archived");
        }
        const [repo] = await tx
          .select({ p: projects, d: devices })
          .from(projects)
          .innerJoin(devices, eq(devices.id, projects.deviceId))
          .where(
            and(
              eq(projects.kind, "folder"),
              isNull(projects.folderPreparationId),
              eq(projects.id, req.body.projectId),
            ),
          )
          .limit(1);
        if (!repo || repo.p.kind === "scratch" || repo.p.removedAt || privateOf(repo.p, userId))
          throw notFound("Repository not found", "project_not_found");
        // D-10, T-07.9-04-02: linking someone's repository opens its sessions to the project; it needs using the device.
        await perms.assertCan(
          req,
          tx,
          "device.use",
          deviceFacts(repo.d, userId, await loadDeviceAccess(tx, userId)),
        );
        await linkProjectFolder(tx, core, service, userId, project, repo);
        return projectDetail(req, tx, perms, project);
      }),
  );

  app.get(
    "/work-projects/:unitId/repos/:projectId/impact",
    { ...user, schema: { tags, params: RepoParams, response: { 200: RepoUnlinkImpact } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const project = await projectFor(req, tx, perms, req.params.unitId, "work_project.manage", "project");
        const link = await requireLink(tx, project.unit.id, req.params.projectId);
        return { sessions: await repoSessionCount(tx, link.projectId) };
      }),
  );

  app.delete(
    "/work-projects/:unitId/repos/:projectId",
    { ...user, schema: { tags, params: RepoParams, response: { 200: WorkProjectDetail } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        // The project's managers (must_haves: linking, not unlinking, needs the device): unlinking only narrows who
        // sees the repository's sessions, and a repository on a device nobody may use any more must stay unlinkable.
        const project = await projectFor(req, tx, perms, req.params.unitId, "work_project.manage", "project");
        const link = await requireLink(tx, project.unit.id, req.params.projectId);
        await unlinkRepo(tx, core, project.unit.id, link);
        await projectChanged(core, tx, project.unit.id);
        return projectDetail(req, tx, perms, project);
      }),
  );
}

/** Takes a folder out of its team project (audited); the caller announces the project's change. */
export async function unlinkRepo(
  tx: Tx,
  core: Core,
  unitId: string,
  link: { projectId: string; deviceId: string },
): Promise<void> {
  const sessions = await repoSessionCount(tx, link.projectId);
  await tx.delete(workProjectRepos).where(eq(workProjectRepos.projectId, link.projectId));
  await core.audit.record(tx, {
    action: "work_project.repo_unlinked",
    resourceType: "org_unit",
    resourceId: unitId,
    deviceId: link.deviceId,
    metadata: { projectId: link.projectId, deviceId: link.deviceId, sessions },
  });
}

async function assignProjectTeam(
  tx: Tx,
  core: Core,
  userId: string,
  project: LoadedProject,
  team: { id: string },
) {
  try {
    await tx.insert(workProjectTeams).values({
      organizationId: tenantOf(tx).organizationId,
      projectUnitId: project.unit.id,
      teamUnitId: team.id,
      assignedBy: userId,
    });
  } catch (err) {
    const { code, constraint } = pgError(err);
    if (code === "23505") throw conflict("This team is already assigned", "team_already_assigned");
    if (constraint === "work_project_teams_not_self_ck") throw invalidTeamKind();
    if (code === "23503") throw notFound("Unit not found", "unit_not_found");
    throw err;
  }
  await core.audit.record(tx, {
    action: "work_project.team_assigned",
    resourceType: "org_unit",
    resourceId: project.unit.id,
    metadata: { teamId: team.id },
  });
  await projectChanged(core, tx, project.unit.id);
}

/** ADR-0106: a private folder of someone else, which only its creator may bring to a team (never a person it is shared with). */
const privateOf = (p: Pick<typeof projects.$inferSelect, "personal" | "createdBy">, userId: string) =>
  p.personal && p.createdBy !== userId;

/** What a changed audience needs: the device's live sessions checked again. */
type AccessChecks = Pick<WorkSessionService, "onAccessChanged">;

async function linkProjectFolder(
  tx: Tx,
  core: Core,
  service: AccessChecks,
  userId: string,
  project: LoadedProject,
  repo: { p: { id: string; personal: boolean }; d: { id: string } },
): Promise<void> {
  try {
    await tx.insert(workProjectRepos).values({
      organizationId: tenantOf(tx).organizationId,
      projectId: repo.p.id,
      deviceId: repo.d.id,
      unitId: project.unit.id,
      linkedBy: userId,
    });
  } catch (err) {
    const { code } = pgError(err);
    if (code === "23505") {
      throw conflict("This repository is already linked to a team project", "repo_already_linked");
    }
    if (code === "23503") throw notFound("Repository not found", "project_not_found");
    throw err;
  }
  // ADR-0106: a personal project its creator links to a team project becomes the team's: it is no longer private.
  if (repo.p.personal) await tx.update(projects).set({ personal: false }).where(eq(projects.id, repo.p.id));
  // ADR-0127: from here on the team project alone decides who works there. The audit trail keeps who had it.
  if (await endFolderSharing(tx, core, { projectId: repo.p.id, deviceId: repo.d.id }, "linked")) {
    const { organizationId, afterCommit } = tenantOf(tx);
    afterCommit(() => service.onAccessChanged({ deviceId: repo.d.id, organizationId }, "access_changed"));
  }
  await core.audit.record(tx, {
    action: "work_project.repo_linked",
    resourceType: "org_unit",
    resourceId: project.unit.id,
    deviceId: repo.d.id,
    metadata: { projectId: repo.p.id, deviceId: repo.d.id },
  });
  await projectChanged(core, tx, project.unit.id);
}

/** The same membership, device and unit facts as the two interactive routes. Approval apply checks
 * them again and uses the identical link / assign writers, including audit and subscription invalidation. */
export async function projectUpdateTarget(
  tx: Tx,
  core: Core,
  service: AccessChecks,
  perms: PermissionService,
  userId: string,
  input: { projectUnitId: string } & (
    | { action: "link_folder"; folderProjectId: string }
    | { action: "assign_team"; teamUnitId: string }
  ),
  write?: { kind: "update" | "creation"; projectName: string; targetName: string },
) {
  if (tenantOf(tx).userId !== userId) return null;
  const project = await loadProject(tx, userId, input.projectUnitId);
  if (!project || (await isProjectArchived(tx, project.unit.id))) return null;
  const principal = { kind: "user" as const, userId };
  const projectName = { id: project.unit.id, name: project.unit.name };
  if (write && write.projectName !== projectName.name) return null;
  if (input.action === "link_folder") {
    if (!(await perms.decide(tx, principal, "work_project.manage", project.facts)).allowed) return null;
    const [repo] = await tx
      .select({ p: projects, d: devices })
      .from(projects)
      .innerJoin(devices, eq(devices.id, projects.deviceId))
      .where(eq(projects.id, input.folderProjectId));
    if (
      !repo ||
      repo.p.kind === "scratch" ||
      repo.p.removedAt ||
      privateOf(repo.p, userId) ||
      !(
        await perms.decide(
          tx,
          principal,
          "device.use",
          deviceFacts(repo.d, userId, await loadDeviceAccess(tx, userId)),
        )
      ).allowed
    )
      return null;
    const [linked] = await tx
      .select({ id: workProjectRepos.unitId })
      .from(workProjectRepos)
      .where(eq(workProjectRepos.projectId, repo.p.id));
    if (linked) return null;
    if (write && (write.kind !== "update" || write.targetName !== repo.p.name)) return null;
    if (write) await linkProjectFolder(tx, core, service, userId, project, repo);
    return { project: projectName, target: { id: repo.p.id, name: repo.p.name } };
  }
  const [team] = await tx.select().from(orgUnits).where(eq(orgUnits.id, input.teamUnitId)).for("share");
  if (!team || team.kind === "project" || (write && write.targetName !== team.name)) return null;
  const parent = (await perms.decide(tx, principal, "work_project.manage", parentResource(project.unit)))
    .allowed;
  // The initial audience belongs to creation (07.22 D-15). An agent's later update
  // always requires management on both units, even if the person created the project.
  const creator =
    write?.kind === "creation" &&
    project.unit.createdBy === userId &&
    project.unit.viewerIsMember &&
    (await perms.decide(tx, principal, "unit.members.manage", projectUnitResource(project.unit, userId)))
      .allowed;
  if (
    !(parent && (await perms.decide(tx, principal, "work_project.manage", unitResource(team))).allowed) &&
    !(creator && (await perms.decide(tx, principal, "work_project.create", unitResource(team))).allowed)
  )
    return null;
  const [assigned] = await tx
    .select({ id: workProjectTeams.teamUnitId })
    .from(workProjectTeams)
    .where(
      and(eq(workProjectTeams.projectUnitId, project.unit.id), eq(workProjectTeams.teamUnitId, team.id)),
    );
  if (assigned) return null;
  if (write) await assignProjectTeam(tx, core, userId, project, team);
  return { project: projectName, target: { id: team.id, name: team.name } };
}
