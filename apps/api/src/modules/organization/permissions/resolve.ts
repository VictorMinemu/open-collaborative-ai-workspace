import {
  AGENT_PERMISSIONS,
  type AuthzDenial,
  CELL_PERMISSIONS,
  DEVICE_PERMISSIONS,
  WORK_SESSION_GRAINS as G,
  isUnderFolder,
  LEAD_PERMISSIONS,
  NON_DELEGABLE_PERMISSIONS,
  ORG_SCOPE_ONLY_ALLOWS,
  type OrgRole,
  PERMISSION_SURFACE,
  Permission,
  permissionMatches,
  ROLE_PERMISSIONS,
  ROLE_SURFACES,
  type RuleEffect,
  type RuleSubjectKind,
  WORK_SESSION_EXPLICIT_GRAINS,
  type WorkSessionTemplate,
} from "@ocw/contracts";
import { MISSING_REASON, precondition, RELATION_PERMISSIONS, unmetPrerequisite } from "./policy";

/**
 * The one authority for authorization (ORG-03, research §Pattern 1). PURE: no database, no Fastify. Facts
 * are loaded by facts.ts and composed per request by service.ts; this file only decides.
 */

export type Relation =
  | "self"
  | "owner"
  | "member"
  | "creator"
  | "device_owner"
  | "grantee"
  /** Devices: a member whose cap on the device is Full access (ADR-0012, P-06). */
  | "full_access_grantee"
  | "inviter"
  /** Memory (Phase 07.2): an agent principal deciding on a scope that belongs to that agent itself. */
  | "scope_agent"
  /**
   * Browser contexts (07.8-16, D-06): the principal reads the conversation where the bot acts, as the resolver's own
   * `channel.read` decided it (the readable set, P-03); never derived here.
   */
  | "reader"
  /** Browser contexts (07.8-16, D-07): the member the bot browses for (the turn's human). */
  | "requester"
  /**
   * Team projects (Phase 07.9, D-02): the principal has project access as a direct member, a lead or a member of an
   * assigned team. Decided by `app.work_project_access` (the one SQL rule, P-03) and never derived here.
   */
  | "project_member"
  /**
   * Work Zone sessions (Phase 07.9, D-04): the session's audience includes the principal within project access, as
   * `app.work_session_access` decided it (the one SQL rule, P-03); never derived here.
   */
  | "viewer"
  /**
   * Team projects (Phase 07.22, D-15): the principal created the project and still holds a direct membership (lead or
   * member); decided by the builders from the row (`unitResource`, `workProjectResource`), never derived here.
   */
  | "project_creator"
  | "folder_grantee";
export type ResourceState =
  | "private"
  | "archived"
  | "revoked"
  | "device_revoked"
  /** Agents: a personal bot (owner-only) / a disabled bot. */
  | "personal"
  | "disabled"
  /** Channel resources: a direct conversation (fixed membership). */
  | "dm"
  /** Channel resources: a private AI chat with one owner (Phase 5, P-03). */
  | "ai_chat"
  /** Agents: a persona that belongs to a department, team or project (AGENT-01); `unitPath` ends with it. */
  | "unit_scoped"
  /**
   * Memory (Phase 07.2, D-08): a personal scope or a personal bot's notebook (owner-only); a shared bot's notebook; a
   * department, team or project scope (`unitPath` ends with the unit).
   */
  | "memory_personal"
  | "memory_agent"
  | "memory_unit"
  /** Browser contexts (07.8-16, D-12 U-2): a member's sealed session is loaded in the page. */
  | "member_session"
  /**
   * Work Zone sessions (Phase 07.9, D-12): its creator no longer has access to the session's team project; they keep
   * reading and archiving it, nothing else (unless another relation or the admin rule holds).
   */
  | "creator_left"
  /** The current tenant has no session for this reference, even for an administrator. */
  | "session_missing"
  | "mcp_blocked";
export type ResourceType =
  | "organization"
  | "unit"
  | "user"
  | "member"
  | "channel"
  | "channel_member"
  | "device"
  | "work_session"
  | "invitation"
  | "agent"
  /** A memory scope or one file in it (Phase 07.2). */
  | "memory"
  /** An agent template (Phase 07.4): `unitPath` ends with its unit; organization templates carry none. */
  | "agent_template"
  /** A bot's open browser page (Phase 07.8-16): who may watch it live and who may take control. */
  | "browser_context"
  /** A team project (Phase 07.9, D-01): an org unit of kind `project`; `unitPath` ends with it. */
  | "work_project"
  | "local_folder";

export interface PrincipalFacts {
  kind: "user" | "agent" | "cell" | "device";
  id: string;
  /** Users only; null for agents, cells and devices (and for a user without a membership row). */
  orgRole: OrgRole | null;
  /** Users: deactivated or not a member; agents: disabled or deleted; devices: revoked. */
  deactivated: boolean;
  /** Ancestor path (root→self) of every unit the user belongs to. */
  memberUnitPaths: readonly (readonly string[])[];
  /** Units where the user's unit role is `lead`. */
  leadOfUnitIds: ReadonlySet<string>;
}

/** A fresh file decision for one actor, supplied by the owner of the file access policy. */
export interface WorkSessionFileFacts {
  sessionId: string;
  fileId: string;
  principalKind: "user" | "agent";
  principalId: string;
  activeMember: boolean;
  access: "owner" | "share" | null;
  /** ID of the live exact allow for this file, independent of its audience. */
  downloadRuleId: string | null;
}

export interface ResourceFacts {
  type: ResourceType;
  /** Ancestor units of the resource (root→self); [] = the organization root. */
  unitPath: readonly string[];
  relations: ReadonlySet<Relation>;
  state: ReadonlySet<ResourceState>;
  /** Work sessions only. Assigned by the server, independently of the viewer relation. */
  sessionTemplate?: WorkSessionTemplate;
  /** Original review ceiling, independent of mutable participant assignments. */
  sessionSourcePermissions?: ReadonlySet<string>;
  /**
   * Work sessions only (ADR-0170): the decision is about one queued message, written by this person or by someone else.
   * Assigned by the server from the message's own row; absent = the session as a whole or a new message.
   */
  queuedPrompt?: "own" | "other";
  /** Independent target and source facts prevent a grant for one file from authorizing another. */
  sessionId?: string;
  fileId?: string;
  sessionFile?: WorkSessionFileFacts;
  /** Tool layer input (e.g. the Work Zone tool of an approval). */
  tool?: string;
  /** Invitations: the role being granted (role ceiling). */
  invitedRole?: OrgRole;
  /** Module access: the org role of the person a rule targets; the ceiling precondition reads it. */
  targetRole?: OrgRole;
  /** Memory: the file path a decision is about; absent for a scope-level decision (folder rules never apply). */
  path?: string;
}

export interface RuleFact {
  id: string;
  scopeUnitId: string | null;
  subjectKind: RuleSubjectKind;
  subjectId: string | null;
  /** Exact permission or `prefix.*`. */
  permission: string;
  tool: string | null;
  /** Memory folder (`hr/`): the rule applies only to decisions on a path under it (D-04). null = everywhere. */
  pathPrefix: string | null;
  effect: RuleEffect;
}

/** An agent acting for a human: the agent never exceeds what the human could do (confused deputy). */
export interface OnBehalfOf {
  principal: PrincipalFacts;
  resource: ResourceFacts;
}

export interface Resolution {
  permissions: ReadonlySet<Permission>;
  /** The first denial (in layer order) of every permission that was granted and then removed. */
  denied: ReadonlyMap<Permission, AuthzDenial>;
  /** Set when the principal itself is disabled; `permission` is `org.read` (the base of every member). */
  principalDenied?: AuthzDenial;
}

type Denial = Omit<AuthzDenial, "permission">;

function principalDenial(p: PrincipalFacts): Denial {
  switch (p.kind) {
    case "user":
      return { layer: "user", reason: "deactivated" };
    case "agent":
      return { layer: "agent", reason: "agent_disabled" };
    case "device":
      return { layer: "device", reason: "device_revoked" };
    case "cell":
      return { layer: "agent", reason: "cell_disabled" };
  }
}

/** The principal's own, unconditional grants. */
function basePermissions(p: PrincipalFacts): readonly Permission[] {
  switch (p.kind) {
    case "user":
      return p.orgRole ? ROLE_PERMISSIONS[p.orgRole] : [];
    case "agent":
      return AGENT_PERMISSIONS;
    case "cell":
      return CELL_PERMISSIONS;
    case "device":
      return DEVICE_PERMISSIONS;
  }
}

/**
 * Relation grants (owner, creator, self, …). For users they only unlock permissions on a surface the role
 * already has, so a stale ownership never outlives a demotion; other principals never widen their own set.
 * One documented exception, the twin of `leadConfers`: `project_creator` (Phase 07.22, D-15) lets the creator manage the
 * people of the one project they created and still belong to, whatever their role's surfaces (`unit.members.manage`
 * sits on `team`, which standard and developer roles lack). The builders add the relation only while the creator holds
 * a direct membership, so leaving the project ends it; a deny rule still removes the grant.
 */
function relationGrants(p: PrincipalFacts, r: ResourceFacts, base: readonly Permission[]): Permission[] {
  const byRelation = RELATION_PERMISSIONS[r.type];
  const out: Permission[] = [];
  for (const relation of r.relations) {
    for (const perm of byRelation[relation] ?? []) {
      if (p.kind === "user") {
        if (!p.orgRole) continue;
        if (relation === "project_creator" || ROLE_SURFACES[p.orgRole].includes(PERMISSION_SURFACE[perm]))
          out.push(perm);
      } else if (
        p.kind === "agent" &&
        r.type === "local_folder" &&
        relation === "folder_grantee" &&
        perm === "local_folder.use"
      ) {
        // Only an explicit grant for this bot and this human can confer this relation.
        out.push(perm);
      } else if (base.includes(perm)) {
        out.push(perm);
      }
    }
  }
  return out;
}

/**
 * Leading a unit confers the `team` surface on the led subtree, whatever the role; a lead grain on another surface
 * still needs the role to unlock that surface (like relation grants). Since Phase 07.22 (D-02) every role has Work Zone,
 * so a standard lead decides `work_session.visibility` on the led subtree; a Work Zone module deny still removes it.
 */
function leadConfers(p: PrincipalFacts, perm: Permission): boolean {
  const surface = PERMISSION_SURFACE[perm];
  return surface === "team" || (p.orgRole !== null && ROLE_SURFACES[p.orgRole].includes(surface));
}

function subjectMatches(rule: RuleFact, p: PrincipalFacts): boolean {
  switch (rule.subjectKind) {
    case "everyone":
      return p.kind === "user" || p.kind === "agent";
    case "role":
      return p.kind === "user" && p.orgRole !== null && p.orgRole === rule.subjectId;
    case "user":
      return p.kind === "user" && p.id === rule.subjectId;
    case "agent":
      return p.kind === "agent" && p.id === rule.subjectId;
  }
}

/**
 * Depth at which a rule's scope applies: -1 for organization scope, else the shallowest index of the scope
 * unit on the resource path or on any of the principal's unit paths; null when the scope does not apply.
 */
function scopeDepth(rule: RuleFact, p: PrincipalFacts, r: ResourceFacts): number | null {
  if (rule.scopeUnitId === null) return -1;
  let best = r.unitPath.indexOf(rule.scopeUnitId);
  for (const path of p.memberUnitPaths) {
    const i = path.indexOf(rule.scopeUnitId);
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  return best < 0 ? null : best;
}

const toolMatches = (rule: RuleFact, r: ResourceFacts) => rule.tool === null || rule.tool === r.tool;
/**
 * A folder rule applies only to a decision on a file under that folder (case-insensitive, segment boundary), never to
 * a scope-level decision; a rule without a folder applies to every path (D-04, MEM-07).
 */
const pathMatches = (rule: RuleFact, r: ResourceFacts) =>
  rule.pathPrefix === null || (r.path !== undefined && isUnderFolder(r.path, rule.pathPrefix));

/** Rank of a deny in the PRD layer order Org → units (shallowest first) → User → Agent → Tool. */
const RANK_USER = 1_000_000;
const RANK_AGENT = RANK_USER + 1;
const RANK_TOOL = RANK_USER + 2;

interface ApplicableDeny {
  rule: RuleFact;
  rank: number;
  denial: Denial;
}

function denyOf(rule: RuleFact, depth: number): ApplicableDeny {
  const base = { reason: "denied_by_rule", ruleId: rule.id };
  const unit = rule.scopeUnitId === null ? {} : { unitId: rule.scopeUnitId };
  if (rule.tool !== null) return { rule, rank: RANK_TOOL, denial: { layer: "tool", ...base, ...unit } };
  if (rule.subjectKind === "user")
    return { rule, rank: RANK_USER, denial: { layer: "user", ...base, ...unit } };
  if (rule.subjectKind === "agent")
    return { rule, rank: RANK_AGENT, denial: { layer: "agent", ...base, ...unit } };
  if (depth < 0) return { rule, rank: 0, denial: { layer: "org", ...base } };
  return { rule, rank: 1 + depth, denial: { layer: "unit", ...base, ...unit } };
}

const EXACT_SESSION_ACTIONS: ReadonlySet<Permission> = new Set(WORK_SESSION_EXPLICIT_GRAINS);

/**
 * What the right to write in a session brings by itself (ADR-0170): a person who may prompt may also queue and steer,
 * and cancel or move the queued messages they wrote. Someone else's queued message takes a rule naming the person.
 * Added as an ordinary grant before preconditions, denies and prerequisites, so every one of them still removes it.
 * Agents never get it: their mandate stays the rules that name them.
 */
function promptCarries(p: PrincipalFacts, r: ResourceFacts): readonly Permission[] {
  if (p.kind !== "user" || r.type !== "work_session" || r.queuedPrompt === "other") return [];
  return r.queuedPrompt === "own" ? [G.QUEUE, G.STEER, G.CANCEL, G.REORDER_QUEUE] : [G.QUEUE, G.STEER];
}

function namedSessionGrant(
  rule: RuleFact,
  permission: Permission,
  p: PrincipalFacts,
  r: ResourceFacts,
): boolean {
  // A rule on one of the principal's other units cannot expand access on this project.
  return (
    r.type === "work_session" &&
    rule.permission === permission &&
    rule.subjectKind === p.kind &&
    rule.subjectId === p.id &&
    rule.pathPrefix === null &&
    (rule.scopeUnitId === null || r.unitPath.includes(rule.scopeUnitId))
  );
}

function eligibleSessionGrant(
  rule: RuleFact,
  permission: Permission,
  p: PrincipalFacts,
  r: ResourceFacts,
  human?: OnBehalfOf,
): boolean {
  if (!namedSessionGrant(rule, permission, p, r)) return false;
  if (permission !== G.FILES_DOWNLOAD) return true;
  if (!rule.id || rule.id !== r.sessionFile?.downloadRuleId) return false;
  return !human || human.resource.fileId === r.fileId;
}

const DELEGABLE = new Set(Permission.options.filter((perm) => !NON_DELEGABLE_PERMISSIONS.includes(perm)));
const ORG_SCOPE_ONLY: ReadonlySet<Permission> = new Set(ORG_SCOPE_ONLY_ALLOWS);

function applicableDepth(rule: RuleFact, p: PrincipalFacts, r: ResourceFacts) {
  return subjectMatches(rule, p) && toolMatches(rule, r) && pathMatches(rule, r)
    ? scopeDepth(rule, p, r)
    : null;
}

/** Freeze each eligible participant's maximum at human launch review, before any file exists.
 * This never supplies file facts or authorizes a download. The file authority
 * must still resolve an independent live grant for each exact publication. */
export function reviewLaunchDownload(p: PrincipalFacts, r: ResourceFacts, rules: readonly RuleFact[]) {
  if (
    p.kind !== "user" ||
    !p.orgRole ||
    !r.sessionId ||
    r.fileId ||
    r.sessionFile ||
    (r.sessionTemplate === "owner"
      ? !r.relations.has("creator")
      : r.sessionTemplate !== "collaborator" ||
        !(r.relations.has("viewer") || r.relations.has("device_owner"))) ||
    (r.sessionSourcePermissions && !r.sessionSourcePermissions.has(G.FILES_DOWNLOAD)) ||
    !decide(p, r, rules, G.FILES_VIEW).allowed
  )
    return false;
  let named = false;
  for (const rule of rules) {
    if (!permissionMatches(rule.permission, G.FILES_DOWNLOAD) || applicableDepth(rule, p, r) === null)
      continue;
    if (rule.effect === "deny") return false;
    if (rule.id && namedSessionGrant(rule, G.FILES_DOWNLOAD, p, r)) named = true;
  }
  return named;
}

/**
 * The PRD intersection Org ∩ Department ∩ Team ∩ Project ∩ User ∩ Agent ∩ Tool ∩ Device:
 * grants = role ∪ unit-lead ∪ relations ∪ allow rules (never non-delegable); every applicable deny and every
 * resource-state precondition removes a grant, whatever granted it (explicit deny precedence).
 */
export function resolveEffectivePermissions(
  p: PrincipalFacts,
  r: ResourceFacts,
  rules: readonly RuleFact[],
  onBehalfOf?: OnBehalfOf,
): Resolution {
  const denied = new Map<Permission, AuthzDenial>();
  if (p.deactivated) {
    return {
      permissions: new Set(),
      denied,
      principalDenied: { permission: "org.read", ...principalDenial(p) },
    };
  }

  const base = basePermissions(p);
  const grants = new Set<Permission>([...base, ...relationGrants(p, r, base)]);
  if (p.kind === "user" && r.unitPath.some((unitId) => p.leadOfUnitIds.has(unitId))) {
    for (const perm of LEAD_PERMISSIONS) if (leadConfers(p, perm)) grants.add(perm);
  }

  const denies: ApplicableDeny[] = [];
  for (const rule of rules) {
    const depth = applicableDepth(rule, p, r);
    if (depth === null) continue;
    if (rule.effect === "deny") {
      denies.push(denyOf(rule, depth));
    } else {
      for (const perm of DELEGABLE) {
        if (!permissionMatches(rule.permission, perm)) continue;
        // Old patterns and organization roles cannot confer any of the new session actions.
        if (EXACT_SESSION_ACTIONS.has(perm) && !eligibleSessionGrant(rule, perm, p, r, onBehalfOf)) continue;
        // Delegated actions require a named subject and an explicit rule for this exact scope.
        // Membership in an unrelated resource's unit must never enlarge the mandate.
        if (
          perm.startsWith("bot.delegate_") &&
          (rule.permission !== perm ||
            rule.subjectKind !== p.kind ||
            rule.subjectId !== p.id ||
            rule.scopeUnitId !== (r.unitPath.at(-1) ?? null) ||
            rule.tool !== null ||
            rule.pathPrefix !== null)
        )
          continue;
        // 07.19 WR-09: an organization-wide grain (the HR lens) is never granted by a unit-scoped allow.
        if (rule.scopeUnitId !== null && ORG_SCOPE_ONLY.has(perm)) continue;
        // Private inbox rights are explicit human grants. Wildcard denials still apply.
        if (perm.startsWith("messaging.") && (p.kind !== "user" || rule.permission !== perm)) continue;
        grants.add(perm);
      }
    }
  }
  if (grants.has(G.PROMPT)) for (const perm of promptCarries(p, r)) grants.add(perm);
  // A mini app is an organization resource. Agent turns require a current human in the service.
  if (r.type !== "organization" || (p.kind !== "user" && p.kind !== "agent")) {
    grants.delete("mini_app.use");
    grants.delete("mini_app.draft");
    grants.delete("mini_app.publish");
    grants.delete("mini_app.share");
  }
  // Deterministic explanation: upper layers first, then rule id (input order never matters).
  denies.sort((a, b) => a.rank - b.rank || (a.rule.id < b.rule.id ? -1 : a.rule.id > b.rule.id ? 1 : 0));

  for (const perm of grants) {
    const pre = precondition(perm, p, r);
    if (pre) {
      denied.set(perm, { permission: perm, ...pre });
      continue;
    }
    const hit = denies.find((d) => permissionMatches(d.rule.permission, perm));
    if (hit) denied.set(perm, { permission: perm, ...hit.denial });
  }

  const permissions = new Set([...grants].filter((perm) => !denied.has(perm)));
  if (onBehalfOf) {
    // Confused-deputy rule: an agent acting for a human never exceeds the human.
    const human = resolveEffectivePermissions(onBehalfOf.principal, onBehalfOf.resource, rules);
    // A decision for a different session or tool cannot satisfy this action's human check.
    const differentSessionTarget =
      r.type === "work_session" &&
      (onBehalfOf.principal.kind !== "user" ||
        onBehalfOf.resource.type !== "work_session" ||
        onBehalfOf.resource.sessionId !== r.sessionId ||
        onBehalfOf.resource.tool !== r.tool);
    for (const perm of permissions) {
      if (differentSessionTarget && perm.startsWith("work_session.")) {
        permissions.delete(perm);
        denied.set(perm, { permission: perm, layer: "resource", reason: "session_target_mismatch" });
        continue;
      }
      if (human.permissions.has(perm)) continue;
      permissions.delete(perm);
      denied.set(perm, explain(human, perm));
    }
  }

  // Evaluate each round against the same snapshot. A lost parent can remove its own children
  // on the next round, independently of the order of the allow rules. This only removes rights.
  while (true) {
    const removed: Permission[] = [];
    for (const perm of permissions) {
      const unmet = unmetPrerequisite(perm, r, permissions);
      if (!unmet) continue;
      removed.push(perm);
      denied.set(perm, { permission: perm, ...unmet });
    }
    if (removed.length === 0) break;
    for (const perm of removed) permissions.delete(perm);
  }
  return { permissions, denied };
}

/** Why `res` does not hold `permission`. */
function explain(res: Resolution, permission: Permission): AuthzDenial {
  if (res.principalDenied) return { ...res.principalDenied, permission };
  return (
    res.denied.get(permission) ?? {
      permission,
      layer: "role",
      reason: MISSING_REASON[permission] ?? "missing_permission",
    }
  );
}

/** One permission: allowed, or the denial that explains why not. */
export function decide(
  p: PrincipalFacts,
  r: ResourceFacts,
  rules: readonly RuleFact[],
  permission: Permission,
  onBehalfOf?: OnBehalfOf,
): { allowed: boolean; denial?: AuthzDenial } {
  const res = resolveEffectivePermissions(p, r, rules, onBehalfOf);
  if (res.permissions.has(permission)) return { allowed: true };
  return { allowed: false, denial: explain(res, permission) };
}
