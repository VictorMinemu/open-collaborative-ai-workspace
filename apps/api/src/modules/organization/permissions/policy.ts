import {
  type AuthzDenial,
  WORK_SESSION_GRAINS as G,
  INVITABLE_ROLES,
  type OrgRole,
  type Permission,
  type PermissionMode,
  ROLE_RANK,
  type UnitKind,
  WORK_SESSION_EXPLICIT_GRAINS,
  WorkSessionTemplate,
} from "@ocw/contracts";
import type { PrincipalFacts, Relation, ResourceFacts, ResourceState, ResourceType } from "./resolve";

/**
 * Per-resource policy (PURE): which relations grant what, which resource states deny what, and the pure
 * builders that turn row data into ResourceFacts. Routes build a resource here and ask the service.
 */

/** Relation grants per resource type. For users they are filtered by the role's surfaces (resolve.ts). */
export const RELATION_PERMISSIONS: Record<ResourceType, Partial<Record<Relation, readonly Permission[]>>> = {
  organization: {},
  local_folder: {
    owner: ["local_folder.manage", "local_folder.transfer"],
    folder_grantee: ["local_folder.use"],
  },
  // Phase 07.22 (D-15): the creator of a team project who still belongs to it adds and removes its people, whatever
  // their role (the documented surface exception in resolve.ts `relationGrants`). Built only by `unitResource`.
  unit: { project_creator: ["unit.members.manage"] },
  user: { self: ["account.manage"] },
  member: {},
  // CHAT-02: the owner moves the channel between units and edits its topic (`channel.update`).
  channel: { owner: ["channel.archive", "channel.members.remove", "channel.update"] },
  channel_member: { owner: ["channel.members.remove"], self: ["channel.members.remove"] },
  // P-06: `device.full_access` is relation-only — the owner, or a member whose cap on the device is Full access.
  // Phase 07.11 (D-11): `device.maintain` (the device's coding CLI updates) goes to the owner only, never a grantee.
  device: {
    // ADR-0203: `device.terminal` goes to the owner alone, never to a grantee of any mode.
    owner: [
      "device.use",
      "device.update",
      "device.revoke",
      "device.full_access",
      "device.maintain",
      "device.terminal",
    ],
    grantee: ["device.use"],
    full_access_grantee: ["device.use", "device.full_access"],
  },
  // Phase 07.9 (D-04): the creator also chooses who sees the session; the device owner always sees it (D-11) but does
  // not choose its audience. `viewer` grants nothing: seeing comes from the role, the precondition only takes away.
  work_session: {
    creator: ["work_session.approve", "work_session.archive", "work_session.visibility"],
    device_owner: ["work_session.approve", "work_session.archive"],
  },
  invitation: { inviter: ["invitation.revoke"] },
  // D-01: the owner of a (personal) bot sees, uses and configures it; the surface filter keeps it to
  // members whose role has the `bots` surface (every role).
  agent: { owner: ["bot.read", "bot.configure"] },
  // Phase 07.2 (D-08): the owner of a personal scope, of a personal bot's notebook or of a shared bot reads, writes and
  // promotes its memory; the surface filter still applies (`memory.promote` sits on `team`).
  memory: { owner: ["memory.read", "memory.write", "memory.promote"] },
  agent_template: {},
  // 07.8-16: watching and controlling come from the role (`browser.watch`, `browser.control`); the browser-context
  // preconditions below decide who among the holders may (reader, owner, requester, member session).
  browser_context: {},
  // Phase 07.9: grants come from the role, unit leads and allow rules; `project_member` only feeds the precondition.
  // Phase 07.22 (D-15): the same creator relation as on the project's unit, built by `workProjectResource`.
  // Phase 07.27 (D-27): the creator also publishes skills to that one project (requiring one stays with its leads).
  work_project: { project_creator: ["unit.members.manage", "skill.publish"] },
};

/** Reason reported when a permission is simply not granted (default `missing_permission`). */
export const MISSING_REASON: Partial<Record<Permission, string>> = {
  "device.use": "device_not_shared",
};

type Denial = Omit<AuthzDenial, "permission">;

/** A resource-state precondition: an explicit deny evaluated before any rule. */
export interface Precondition {
  applies(permission: Permission): boolean;
  check(p: PrincipalFacts, r: ResourceFacts, permission: Permission): Denial | null;
}

/** The memory grains (Phase 07.2); preconditions judge them on memory resources only. */
const MEMORY_GRAINS = new Set<Permission>(["memory.read", "memory.write", "memory.promote"]);
/**
 * Permissions that use or configure one bot: owner-only on a personal bot (D-01). 07.7: `agent.message` too, so a bot
 * never consults a personal bot its human does not own (target visibility on the on-behalf-of pass, ADR-0027).
 */
const PERSONAL_BOT_GATED = new Set<Permission>([
  "bot.read",
  "bot.configure",
  "bot.internet",
  "bot.tool.use",
  "agent.message",
]);
/** 07.7: target visibility for the human the agent acts for, ADR-0027 — a unit persona is seen only by its audience. */
const UNIT_AGENT_GATED = new Set<Permission>(["bot.read", "agent.message"]);
/** Membership of a direct conversation is fixed at creation (D-03). */
const DM_FIXED = new Set<Permission>([
  "channel.members.add",
  "channel.members.remove",
  "channel.archive",
  // Direct conversations never belong to a unit (CHAT-02).
  "channel.update",
]);

/**
 * An AI chat (P-03) is private to its owner: nobody adds or removes members, archives, moves, moderates or
 * broadcasts through the channel permissions, and the generic chat routes never post into it (the ai-chat module
 * decides `ai_chat.use` instead).
 */
const AI_CHAT_FIXED = new Set<Permission>([
  "channel.members.add",
  "channel.members.remove",
  "channel.archive",
  "channel.update",
  "message.delete_any",
  "channel.mention_all",
  "channel.post",
]);
/**
 * Writing in one AI chat (P-04): the owner or a `chat` grantee (relation `member`); a `view` grantee (relation
 * `grantee`) is told `ai_chat_view_only`.
 */
const AI_CHAT_WRITE = new Set<Permission>(["ai_chat.use", "ai_chat.web"]);
/** Managing one AI chat (rename, archive, settings) and sharing it (grants, snapshot links): the owner only (P-04). */
const AI_CHAT_OWNER_ONLY = new Set<Permission>(["ai_chat.manage", "ai_chat.share"]);

const DEVICE_GATED = new Set<Permission>([
  ...WORK_SESSION_EXPLICIT_GRAINS,
  "work_session.create",
  "work_session.prompt",
  "work_session.approve",
  "work_session.configure",
]);
/** Channel preconditions only judge a concrete channel; organization-scope answers stay role-based. */
const isChannel = (r: ResourceFacts) => r.type === "channel" || r.type === "channel_member";
const notMember = (p: PrincipalFacts): Denial => ({
  layer: "resource",
  reason: p.kind === "agent" ? "agent_not_member" : "not_a_member",
});

/**
 * The audience of something that belongs to a unit (AGENT-01, P-04; Phase 07.2 D-08; Phase 07.4 N5): a member of the
 * unit or of any unit below it, or a lead of any unit on its path (root → unit). Unit personas, unit memory, unit keys
 * and unit templates use it, and this is its only copy: modules ask the resolver, never re-implement it.
 */
function inUnitAudience(p: PrincipalFacts, unitPath: readonly string[]): boolean {
  const unitId = unitPath[unitPath.length - 1];
  if (unitId !== undefined && p.memberUnitPaths.some((path) => path.includes(unitId))) return true;
  return unitPath.some((u) => p.leadOfUnitIds.has(u));
}

/**
 * Things a unit owns that only its audience may use or see (Phase 07.4, ADR-0025 §6, #191, N5), judged for people only
 * (an agent is judged as itself; the person it acts for by the on-behalf-of pass, so an agent never exceeds them):
 * - `vault.use` on a unit resource is using one of that unit's keychain keys. Organization keys are decided on the
 *   organization resource and stay with the role (every member);
 * - `unit.read` on a unit template is seeing it. Organization templates carry no unit and stay with the role.
 * The audience is the unit's (as for personas and unit memory) plus admins. Grants come from the role and allow rules;
 * this only takes away, and an explicit deny still removes the grant from anyone in the audience.
 */
const UNIT_OWNED: Partial<Record<Permission, { type: ResourceType; reason: string }>> = {
  "vault.use": { type: "unit", reason: "unit_key" },
  "unit.read": { type: "agent_template", reason: "unit_template" },
};

function unitOwnedPrecondition(p: PrincipalFacts, r: ResourceFacts, perm: Permission): Denial | null {
  const owned = UNIT_OWNED[perm];
  if (!owned || r.type !== owned.type || r.unitPath.length === 0 || p.kind !== "user") return null;
  if (p.orgRole === "admin" || inUnitAudience(p, r.unitPath)) return null;
  return { layer: "resource", reason: owned.reason };
}

/**
 * Memory (Phase 07.2, MEM-04, MEM-07, D-08), judged on a memory resource only:
 * - agents never promote (they propose); on a personal-like scope (`memory_personal`) only that scope's own bot
 *   (`scope_agent`) reads or writes, and the human it acts for is judged as the owner by the on-behalf-of pass; an agent
 *   writes nothing else (`agent_shared_write`);
 * - people: a personal-like scope is its owner's alone, admins included; a unit scope and a unit bot's notebook are
 *   open (every grain) only to the unit audience, admins and (for the notebook) the bot's owner. Grants come from the
 *   role, unit leads, the owner relation and allow rules; this only takes away.
 */
function memoryPrecondition(p: PrincipalFacts, r: ResourceFacts, perm: Permission): Denial | null {
  if (r.type !== "memory") return null;
  const personal = r.state.has("memory_personal");
  if (p.kind === "agent") {
    if (perm === "memory.promote") return { layer: "resource", reason: "agent_memory" };
    if (personal)
      return r.relations.has("scope_agent") ? null : { layer: "resource", reason: "agent_memory" };
    return perm === "memory.write" ? { layer: "resource", reason: "agent_shared_write" } : null;
  }
  if (p.kind !== "user") return null;
  if (personal) return r.relations.has("owner") ? null : { layer: "resource", reason: "personal_memory" };
  const unitBound = r.state.has("memory_unit") || (r.state.has("memory_agent") && r.state.has("unit_scoped"));
  if (!unitBound || p.orgRole === "admin" || r.relations.has("owner") || inUnitAudience(p, r.unitPath))
    return null;
  return { layer: "resource", reason: "unit_memory" };
}

/**
 * A bot's browser page (Phase 07.8-16; D-06, D-07, D-11 F-5, D-12 U-2; P-08), judged on a browser-context resource only;
 * at organization scope the role and the 07.3 module rules decide alone (the module gate):
 * - `browser.watch`: people only; a reader of the conversation where the bot acts (`reader`, decided by the resolver's
 *   own `channel.read`) or the bot's owner (`owner`). While a member's sealed session is loaded (`member_session`), only
 *   that member (`requester`) watches: everyone else is told `member_session` and the live view shows them "Private
 *   browsing for {member}" with no frame;
 * - `browser.control`: only the member the bot browses for (`requester`), and only while they may watch (the
 *   prerequisite below). The takeover lease itself (one controller at a time) is runtime state in `browser/takeover.ts`.
 * This is the only copy of the rule (07.4 N5): the live view asks the resolver, never re-implements it.
 */
function browserContextPrecondition(p: PrincipalFacts, r: ResourceFacts, perm: Permission): Denial | null {
  if (r.type !== "browser_context") return null;
  if (p.kind !== "user") return { layer: "resource", reason: "browser_people_only" };
  if (perm === "browser.control") {
    return r.relations.has("requester") ? null : { layer: "resource", reason: "not_browser_requester" };
  }
  if (!r.relations.has("reader") && !r.relations.has("owner")) {
    return { layer: "resource", reason: "not_conversation_reader" };
  }
  if (r.state.has("member_session") && !r.relations.has("requester")) {
    return { layer: "resource", reason: "member_session" };
  }
  return null;
}

/**
 * Opening a team project (Phase 07.9, D-02, P-04, P-11), judged on a `work_project` resource for people only: every
 * grain except `work_project.manage` needs project access (`project_member`: a direct member, a lead or a member of an
 * assigned team, decided by `app.work_project_access`) or the admin role, the explicit admin rule. Managing comes from
 * the role and the lead grants on the project's path (ADR-0024 as implemented), so a lead above the project manages it
 * without opening it. Grants still come from the role and rules and a deny still wins, admins included. This is the
 * only copy of the project-access gate: routes ask the resolver, never re-implement it.
 */
function workProjectPrecondition(p: PrincipalFacts, r: ResourceFacts): Denial | null {
  if (r.type !== "work_project" || p.kind !== "user") return null;
  if (p.orgRole === "admin" || r.relations.has("project_member")) return null;
  return { layer: "resource", reason: "not_in_project" };
}

/**
 * Creating a team project (Phase 07.22, D-01, D-16), judged on every resource: the grain only means something on a
 * `unit` (the project's future parent), so the organization root and any other resource are `not_in_unit`. On a unit:
 * direct memberships only (a member of team T creates in T, never in T's parent department); leads in the subtree they
 * lead (a lead of any unit on the path); admins anywhere. Deliberately NOT `inUnitAudience`: that rule also admits the
 * members of units below, which would let a member of T create in T's parent. Principals other than people never hold a
 * membership or a lead, so they fall through to `not_in_unit` whatever rule allows them. Grants still come from the
 * role and allow rules and an explicit deny still wins, admins included; this only takes away. This is the only copy
 * of the rule: routes ask the resolver, never re-implement it.
 */
function workProjectCreatePrecondition(p: PrincipalFacts, r: ResourceFacts): Denial | null {
  const notInUnit: Denial = { layer: "resource", reason: "not_in_unit" };
  const unitId = r.unitPath.at(-1);
  if (r.type !== "unit" || unitId === undefined) return notInUnit;
  if (p.kind === "user" && p.orgRole === "admin") return null;
  if (p.memberUnitPaths.some((path) => path.at(-1) === unitId)) return null;
  if (r.unitPath.some((u) => p.leadOfUnitIds.has(u))) return null;
  return notInUnit;
}

/** What a creator who left the team project still does with their session (D-12). */
const CREATOR_LEFT_KEEPS = new Set<Permission>(["work_session.read", "work_session.archive"]);

/**
 * The audience of a Work Zone session (Phase 07.9, D-04, D-05, D-11, D-12, D-13; P-03, P-04), judged on a
 * `work_session` resource for people, for every `work_session.*` grain except `work_session.create` (starting is decided
 * on the organization and the device). Who is in the audience is decided once, in SQL (`app.work_session_access`, the
 * only copy of the rule), and arrives here as facts (`sessionFacts`, the only builder):
 * - the audience (`viewer`), the creator and the device owner (D-11) pass;
 * - an admin passes by the explicit admin rule, never by a relation (an admin viewing only this way is audited by the
 *   routes, D-13); a unit deny rule or the Work Zone module off on the session's project path still wins (ADR-0024);
 * - a creator who left the team project (`creator_left`, with no other relation) keeps read and archive (`left_project`);
 * - everyone else is `not_in_audience`, which the routes serve as the 404 of a missing session.
 * Seeing is not controlling (D-05): grants still come from the role, the relations and the rules; this only takes away.
 * This is the only copy of the session-audience gate: readers ask the resolver, never re-implement it.
 */
function workSessionAudiencePrecondition(
  p: PrincipalFacts,
  r: ResourceFacts,
  perm: Permission,
): Denial | null {
  if (r.type !== "work_session") return null;
  if (r.state.has("session_missing") || r.state.has("mcp_blocked"))
    return { layer: "resource", reason: "not_in_audience" };
  if (p.kind !== "user") return null;
  if (r.relations.has("viewer") || r.relations.has("device_owner")) return null;
  const left = r.state.has("creator_left");
  if (r.relations.has("creator") && !left) return null;
  if (p.orgRole === "admin") return null;
  if (r.relations.has("creator") && left) {
    return CREATOR_LEFT_KEEPS.has(perm) ? null : { layer: "resource", reason: "left_project" };
  }
  return { layer: "resource", reason: "not_in_audience" };
}

/** The participant template can only remove authority already supplied by the resolver. */
const SESSION_CEILING: Record<WorkSessionTemplate, ReadonlySet<Permission>> = {
  owner: new Set([
    ...Object.values(G),
    "work_session.interrupt",
    "work_session.configure",
    "work_session.archive",
    "work_session.visibility",
  ]),
  collaborator: new Set([
    G.VIEW,
    G.COMMENT,
    G.PROMPT,
    G.STEER,
    G.QUEUE,
    G.FILES_VIEW,
    G.FILES_REQUEST,
    G.FILES_DOWNLOAD,
    G.DIFF_VIEW,
  ]),
  reviewer: new Set([G.VIEW, G.COMMENT, G.FILES_VIEW, G.DIFF_VIEW]),
  viewer: new Set([G.VIEW]),
};

function sessionActionPrecondition(p: PrincipalFacts, r: ResourceFacts, perm: Permission): Denial | null {
  if (perm === G.APPROVE && p.kind === "agent") return { layer: "agent", reason: "human_approval_required" };
  if (r.type !== "work_session") return null;
  // ADR-0176: taking back or moving one's own queued message is part of queueing, so a ceiling is asked for QUEUE.
  const asked = r.queuedPrompt === "own" && (perm === G.CANCEL || perm === G.REORDER_QUEUE) ? G.QUEUE : perm;
  if (r.sessionSourcePermissions && !r.sessionSourcePermissions.has(asked))
    return { layer: "resource", reason: "session_template" };
  if (r.sessionTemplate !== undefined && !SESSION_CEILING[r.sessionTemplate].has(asked))
    return { layer: "resource", reason: "session_template" };
  if (perm !== G.FILES_DOWNLOAD) return null;
  const file = r.sessionFile;
  if (
    !file ||
    !r.sessionId ||
    !r.fileId ||
    file.sessionId !== r.sessionId ||
    file.fileId !== r.fileId ||
    file.principalKind !== p.kind ||
    file.principalId !== p.id ||
    file.activeMember !== true ||
    (p.kind === "user" && p.orgRole === null) ||
    (file.access !== "owner" && file.access !== "share")
  )
    return { layer: "resource", reason: "file_unavailable" };
  return null;
}

export const PRECONDITIONS: readonly Precondition[] = [
  {
    applies: (perm) => perm.startsWith("bot.delegate_"),
    check: (p, r, perm) => {
      if (
        r.state.has("disabled") ||
        r.state.has("personal") ||
        r.state.has("archived") ||
        (perm === "bot.delegate_configure" && r.type !== "agent") ||
        (perm === "bot.delegate_create" && r.type !== "unit" && r.type !== "organization") ||
        !["organization", "unit", "agent"].includes(r.type)
      )
        return { layer: "resource", reason: "unsupported_delegation_target" };
      if (
        p.kind === "user" &&
        p.orgRole !== "admin" &&
        r.unitPath.length > 0 &&
        !inUnitAudience(p, r.unitPath)
      )
        return { layer: "resource", reason: "unit_agent" };
      return null;
    },
  },
  {
    // First, so a person outside a session's audience is told exactly that (the routes hide it as missing).
    applies: (perm) => perm.startsWith("work_session.") && perm !== "work_session.create",
    check: workSessionAudiencePrecondition,
  },
  {
    applies: (perm) => perm.startsWith("work_session."),
    check: sessionActionPrecondition,
  },
  {
    // Private channels (and, for agents, every channel) are readable by members only.
    applies: (perm) => perm === "channel.read",
    check: (p, r) => {
      if (!isChannel(r) || r.relations.has("member")) return null;
      // A `view` grant reads an AI chat without taking part in it (P-04).
      if (r.state.has("ai_chat") && r.relations.has("grantee")) return null;
      if (p.kind === "agent") return notMember(p);
      return r.state.has("private") ? { layer: "resource", reason: "private_channel" } : null;
    },
  },
  {
    applies: (perm) => AI_CHAT_FIXED.has(perm),
    check: (p, r, perm) => {
      if (!isChannel(r) || !r.state.has("ai_chat")) return null;
      // P-10: a persona the owner added (an agent principal with the `member` relation) posts its replies through the
      // Agent Channel API; humans keep writing only through the ai-chat routes (`ai_chat.use`).
      if (perm === "channel.post" && p.kind === "agent" && r.relations.has("member")) return null;
      return { layer: "resource", reason: "ai_chat_private" };
    },
  },
  {
    // On a concrete conversation, writing needs an AI chat the principal owns or holds a `chat` grant on; at
    // organization scope (a new chat) the role decides.
    applies: (perm) => AI_CHAT_WRITE.has(perm),
    check: (_p, r) => {
      if (!isChannel(r) || (r.state.has("ai_chat") && r.relations.has("member"))) return null;
      return r.state.has("ai_chat") && r.relations.has("grantee")
        ? { layer: "resource", reason: "ai_chat_view_only" }
        : { layer: "resource", reason: "not_ai_chat_owner" };
    },
  },
  {
    // Deciding an Agent Card is a write (P-11): in an AI chat it needs the owner or a `chat` grant, as sending does.
    // A `view` grantee reads and follows only. Channels, DMs and organization scope stay role-based.
    applies: (perm) => perm === "agent_card.approve",
    check: (_p, r) => {
      if (!isChannel(r) || !r.state.has("ai_chat") || r.relations.has("member")) return null;
      return r.relations.has("grantee")
        ? { layer: "resource", reason: "ai_chat_view_only" }
        : { layer: "resource", reason: "not_ai_chat_owner" };
    },
  },
  {
    // Managing and sharing a concrete AI chat stay with its owner, whatever grant anyone else holds.
    applies: (perm) => AI_CHAT_OWNER_ONLY.has(perm),
    check: (_p, r) =>
      isChannel(r) && !(r.state.has("ai_chat") && r.relations.has("owner"))
        ? { layer: "resource", reason: "not_ai_chat_owner" }
        : null,
  },
  {
    applies: (perm) => perm === "channel.post" || perm === "channel.members.add",
    check: (p, r) => {
      if (!isChannel(r)) return null;
      if (r.state.has("archived")) return { layer: "resource", reason: "archived" };
      return r.relations.has("member") ? null : notMember(p);
    },
  },
  {
    // Device layer: nothing runs on, or is changed through, a revoked device.
    applies: (perm) =>
      perm.startsWith("device.") || perm.startsWith("local_folder.") || DEVICE_GATED.has(perm),
    check: (_p, r) =>
      r.state.has("revoked") || r.state.has("device_revoked")
        ? { layer: "device", reason: "device_revoked" }
        : null,
  },
  {
    // Personal bots (D-01): nobody but the owner (admins included) sees, uses or configures one. Agent
    // principals are judged as themselves; the human they act for is judged by the on-behalf-of pass.
    applies: (perm) => PERSONAL_BOT_GATED.has(perm),
    check: (p, r) => {
      if (r.type !== "agent" || p.kind !== "user") return null;
      return r.state.has("personal") && !r.relations.has("owner")
        ? { layer: "resource", reason: "personal_bot" }
        : null;
    },
  },
  {
    // Unit personas (AGENT-01, P-04): seen and mentioned by the members of the persona's unit subtree, the leads of
    // any unit on its path, its owner and admins. Nobody else learns it exists, whatever rule allows `bot.read`, and
    // no bot acting for them consults it (`agent.message`, 07.7).
    applies: (perm) => UNIT_AGENT_GATED.has(perm),
    check: (p, r) => {
      if (r.type !== "agent" || p.kind !== "user" || !r.state.has("unit_scoped")) return null;
      if (r.relations.has("owner") || p.orgRole === "admin") return null;
      return inUnitAudience(p, r.unitPath) ? null : { layer: "resource", reason: "unit_agent" };
    },
  },
  {
    applies: (perm) => MEMORY_GRAINS.has(perm),
    check: memoryPrecondition,
  },
  {
    applies: (perm) => perm === "browser.watch" || perm === "browser.control",
    check: browserContextPrecondition,
  },
  {
    applies: (perm) => UNIT_OWNED[perm] !== undefined,
    check: unitOwnedPrecondition,
  },
  {
    applies: (perm) => perm !== "work_project.manage",
    check: workProjectPrecondition,
  },
  {
    applies: (perm) => perm === "work_project.create",
    check: workProjectCreatePrecondition,
  },
  {
    // Direct conversations (D-03): two fixed members; nobody adds, removes or archives.
    applies: (perm) => DM_FIXED.has(perm),
    check: (_p, r) =>
      isChannel(r) && r.state.has("dm") ? { layer: "resource", reason: "direct_conversation" } : null,
  },
  {
    // D-01: moderation never reaches a direct conversation (DMs and group DMs): no admin delete path there.
    applies: (perm) => perm === "message.delete_any",
    check: (_p, r) =>
      isChannel(r) && r.state.has("dm") ? { layer: "resource", reason: "direct_conversation" } : null,
  },
  {
    // Role ceiling: an inviter never grants a role above what their own role may invite.
    applies: (perm) => perm === "invitation.create",
    check: (p, r) => {
      if (r.invitedRole === undefined) return null;
      const allowed = p.orgRole ? INVITABLE_ROLES[p.orgRole] : [];
      return allowed.includes(r.invitedRole) ? null : { layer: "resource", reason: "role_ceiling" };
    },
  },
  {
    // Module access (ADR-0024, D-05 (1)): a rule never targets a person whose role outranks the actor's, so a lead
    // never turns modules off for an admin. Unit-wide rules (no target) are not judged here.
    applies: (perm) => perm === "unit.modules.manage",
    check: (p, r) => {
      if (r.targetRole === undefined) return null;
      return p.orgRole !== null && ROLE_RANK[r.targetRole] <= ROLE_RANK[p.orgRole]
        ? null
        : { layer: "resource", reason: "role_ceiling" };
    },
  },
];

/**
 * A grain that needs another grain on the same resource, judged after every grant, precondition and deny (Phase 07.8,
 * D-04, P-04): the required grain keeps all of its own semantics (roles, unit leads, relations, allow and deny rules,
 * the personal-bot precondition), so no module copies them.
 */
export interface Prerequisite {
  permission: Permission;
  requires: Permission;
  /** The resource type where the dependency holds; elsewhere the grain is decided on its own. */
  on: ResourceType;
  reason: string;
}

function sessionRequires(
  permissions: readonly Permission[],
  requires: Permission,
  reason: string,
): Prerequisite[] {
  return permissions.map((permission) => ({ permission, requires, on: "work_session", reason }));
}

export const PREREQUISITES: readonly Prerequisite[] = [
  ...sessionRequires(WORK_SESSION_EXPLICIT_GRAINS, G.VIEW, "not_session_viewer"),
  ...sessionRequires([G.STEER, G.QUEUE], G.PROMPT, "not_session_prompter"),
  ...sessionRequires([G.REORDER_QUEUE, G.CANCEL], G.QUEUE, "cannot_queue"),
  ...sessionRequires([G.FILES_REQUEST, G.FILES_DOWNLOAD, G.FILES_SHARE], G.FILES_VIEW, "cannot_view_files"),
  {
    permission: "messaging.reply",
    requires: "messaging.read",
    on: "organization",
    reason: "not_inbox_reader",
  },
  { permission: "bot.delegate_create", requires: "bot.manage_unit", on: "unit", reason: "not_unit_manager" },
  {
    permission: "bot.delegate_configure",
    requires: "bot.configure",
    on: "agent",
    reason: "not_bot_configurer",
  },
  // D-04 (07.8-11): a bot's sandbox files are for the people who may configure that bot. The organization-scope answer
  // stays the role's (the web's module gate reads it); agents never hold `bot.configure`, so they never get here.
  { permission: "sandbox.files", requires: "bot.configure", on: "agent", reason: "not_bot_configurer" },
  // 07.8-16 (D-07): taking control of a page needs watching it (reader or owner, the module, the member-session rule).
  {
    permission: "browser.control",
    requires: "browser.watch",
    on: "browser_context",
    reason: "not_browser_watcher",
  },
  // Phase 07.9 (D-04, P-04): choosing who sees a session needs seeing it (the audience, the module, deny rules).
  {
    permission: "work_session.visibility",
    requires: "work_session.read",
    on: "work_session",
    reason: "not_session_viewer",
  },
];

// Keep the dependency list ordered without scanning session-only edges on every unrelated action.
const requirements = new Map<Permission, Prerequisite[]>();
for (const pre of PREREQUISITES) {
  const existing = requirements.get(pre.permission);
  if (existing) existing.push(pre);
  else requirements.set(pre.permission, [pre]);
}

/** The first prerequisite of `permission` that `held` does not satisfy on `r`, or null. */
export function unmetPrerequisite(
  permission: Permission,
  r: ResourceFacts,
  held: ReadonlySet<Permission>,
): Denial | null {
  // A template also gates the existing controls on read. Unassigned sessions keep their legacy decisions.
  if (
    r.type === "work_session" &&
    r.sessionTemplate !== undefined &&
    permission.startsWith("work_session.") &&
    permission !== G.VIEW &&
    permission !== "work_session.create" &&
    !held.has(G.VIEW)
  )
    return { layer: "resource", reason: "not_session_viewer" };
  const parents = requirements.get(permission);
  if (!parents) return null;
  for (const pre of parents) {
    if (pre.on !== r.type) continue;
    if (!held.has(pre.requires)) return { layer: "resource", reason: pre.reason };
  }
  return null;
}

/** The first precondition that denies `permission`, or null. */
export function precondition(permission: Permission, p: PrincipalFacts, r: ResourceFacts): Denial | null {
  for (const pre of PRECONDITIONS) {
    if (!pre.applies(permission)) continue;
    const d = pre.check(p, r, permission);
    if (d) return d;
  }
  return null;
}

// ---------------------------------------------------------------- builders (pure, from row data)

function facts(
  type: ResourceType,
  relations: Iterable<Relation> = [],
  state: Iterable<ResourceState> = [],
  unitPath: readonly string[] = [],
): ResourceFacts {
  return { type, unitPath, relations: new Set(relations), state: new Set(state) };
}

const when = <T>(cond: boolean, value: T): T[] => (cond ? [value] : []);

export function orgResource(): ResourceFacts {
  return facts("organization");
}

/**
 * A unit as a resource: its path (root → self). Phase 07.22 (D-15): given the unit's `kind`, `createdBy` and whether
 * the principal holds a direct membership of it (`viewerIsMember`), a team project's creator who still belongs to it
 * gets `project_creator`; a team or department they created never does. Every field past `path` is optional, so
 * callers that only decide on the unit's place in the tree pass `{ id, path }` as before.
 */
export function unitResource(
  u: {
    id: string;
    path: readonly string[];
    kind?: UnitKind;
    createdBy?: string | null;
    viewerIsMember?: boolean;
  },
  principalUserId: string | null = null,
): ResourceFacts {
  const creator =
    u.kind === "project" &&
    principalUserId !== null &&
    u.createdBy === principalUserId &&
    u.viewerIsMember === true;
  return facts("unit", when(creator, "project_creator" as const), [], u.path);
}

/**
 * A team project as a resource (Phase 07.9, D-02): its unit path (so unit rules, module rows and lead grants reach it)
 * and the `project_member` relation when `access` (`app.work_project_access`) is a membership: lead, member or team.
 * `admin` is the role's explicit rule in the precondition, never a relation. Built by `projectFacts`.
 * Phase 07.22 (D-15): `project_creator` when the principal is the project's `createdBy` and still holds a direct
 * membership (`access` lead or member; reaching it only through an assigned team is not enough).
 */
export function workProjectResource(
  p: { id: string; path: readonly string[]; access: string | null; createdBy?: string | null },
  principalUserId: string | null,
): ResourceFacts {
  const me = principalUserId !== null;
  const member = me && (p.access === "lead" || p.access === "member" || p.access === "team");
  const creator = me && p.createdBy === principalUserId && (p.access === "lead" || p.access === "member");
  return facts(
    "work_project",
    [...when(member, "project_member" as const), ...when(creator, "project_creator" as const)],
    [],
    p.path,
  );
}

/**
 * An agent template as a resource (Phase 07.4, N5): its unit's path with state `unit_scoped`, or the organization when
 * `unit` is null. Who sees it is `unit.read` on this resource (the unit-template precondition).
 */
export function agentTemplateResource(unit: { id: string; path: readonly string[] } | null): ResourceFacts {
  return unit ? facts("agent_template", [], ["unit_scoped"], unit.path) : facts("agent_template");
}

/**
 * Module access (ADR-0024): `unit.modules.manage` is decided on the scope unit (or the organization when null), with
 * the target person's org role when the rule targets one person (the `role_ceiling` precondition).
 */
export function moduleTargetResource(
  unit: { id: string; path: readonly string[] } | null,
  targetRole?: OrgRole,
): ResourceFacts {
  const r = unit ? unitResource(unit) : orgResource();
  return targetRole === undefined ? r : { ...r, targetRole };
}

export function userResource(targetUserId: string, principalUserId: string | null): ResourceFacts {
  return facts("user", when(targetUserId === principalUserId, "self" as const));
}

export function memberResource(targetUserId: string, principalUserId: string | null): ResourceFacts {
  return facts("member", when(targetUserId === principalUserId, "self" as const));
}

export interface ChannelFacts {
  visibility: "public" | "private";
  archived: boolean;
  viewerRole: "owner" | "member" | null;
  /**
   * `dm` = a 1:1 direct conversation, `group` = a group DM (D-06); both carry state `dm` (fixed membership, no
   * moderation). `ai_chat` = a private AI chat (state `ai_chat`, P-03). Omitted = a channel.
   */
  kind?: "channel" | "dm" | "group" | "ai_chat";
  /**
   * AI chats and user principals only (P-03): the viewer's access from `ai_chats.owner_user_id` and active grants
   * (`aiAccessSql`). When set, it alone decides the relations: a human's `conversation_members` row never confers
   * access to an AI chat. Omitted (agents, other kinds, Phase 5 callers) = relations from `viewerRole`.
   */
  aiAccess?: "owner" | "chat" | "view" | null;
  /**
   * The unit the channel belongs to, root → self (CHAT-02): unit-scoped allow and deny rules apply to the channels of
   * that unit (principle 6). Omitted or [] = the organization (and every direct conversation).
   */
  unitPath?: readonly string[];
}

function channelRelations(c: ChannelFacts): Relation[] {
  if (c.kind === "ai_chat" && c.aiAccess !== undefined) {
    switch (c.aiAccess) {
      case "owner":
        return ["member", "owner"];
      case "chat":
        return ["member"];
      case "view":
        return ["grantee"];
      default:
        return [];
    }
  }
  return [
    ...when(c.viewerRole !== null, "member" as const),
    ...when(c.viewerRole === "owner", "owner" as const),
  ];
}

function channelState(c: ChannelFacts): ResourceState[] {
  return [
    ...when(c.visibility === "private", "private" as const),
    ...when(c.archived, "archived" as const),
    ...when(c.kind === "dm" || c.kind === "group", "dm" as const),
    // An AI chat is always private, whatever the row says.
    ...when(c.kind === "ai_chat", "ai_chat" as const),
    ...when(c.kind === "ai_chat" && c.visibility !== "private", "private" as const),
  ];
}

export function channelResource(c: ChannelFacts): ResourceFacts {
  return facts("channel", channelRelations(c), channelState(c), c.unitPath ?? []);
}

export function channelMemberResource(c: ChannelFacts, targetIsViewer: boolean): ResourceFacts {
  return facts(
    "channel_member",
    [...channelRelations(c), ...when(targetIsViewer, "self" as const)],
    channelState(c),
    c.unitPath ?? [],
  );
}

/**
 * A device as a resource. `cap` is the principal's highest mode on the device (device/access.ts, P-06): given, a
 * non-owner is a `grantee` when it is not null and a `full_access_grantee` when it is Full access; omitted, the
 * legacy rule applies (every member is a grantee of a shared device).
 */
export function deviceResource(
  d: { ownerUserId: string; shared: boolean; revoked: boolean; cap?: PermissionMode | null },
  principalUserId: string | null,
): ResourceFacts {
  const owner = principalUserId !== null && d.ownerUserId === principalUserId;
  const grantee = d.cap === undefined ? d.shared : !owner && d.cap !== null;
  return facts(
    "device",
    [
      ...when(owner, "owner" as const),
      ...when(grantee, "grantee" as const),
      ...when(!owner && d.cap === "fullAccess", "full_access_grantee" as const),
    ],
    when(d.revoked, "revoked" as const),
  );
}

/**
 * A Work Zone session as a resource (Phase 07.9, D-04, D-11, D-12), built only by `sessionFacts` (work-session/facts.ts)
 * from one row:
 * - relations `creator` (the session's `created_by`) and `device_owner` (the owner of the device it runs on), as before;
 *   `viewer` when `access` (`app.work_session_access` for this principal, the one SQL rule) holds it;
 * - states `device_revoked` and `creator_left` (from `access`: the creator lost the team project's access);
 * - `unitPath` = the team project's path (`[]` for a personal project), so unit deny rules, the module rows and the
 *   lead grants on that path reach the session. The SQL `admin` fact is never a relation (the admin rule is explicit).
 * `access` and `unitPath` are required, so no reader can build a session without the audience facts.
 */
export function workSessionResource(
  s: {
    createdBy: string | null;
    sessionMissing?: boolean;
    deviceOwnerUserId: string | null;
    deviceRevoked: boolean;
    access: readonly string[];
    unitPath: readonly string[];
    sessionTemplate?: WorkSessionTemplate;
    sessionId?: string;
    queuedPrompt?: ResourceFacts["queuedPrompt"];
    fileId?: string;
    sessionFile?: ResourceFacts["sessionFile"];
    tool?: string | null;
  },
  principalUserId: string | null,
): ResourceFacts {
  const me = principalUserId !== null;
  const r = facts(
    "work_session",
    [
      ...when(me && s.createdBy === principalUserId, "creator" as const),
      ...when(
        me && s.deviceOwnerUserId !== null && s.deviceOwnerUserId === principalUserId,
        "device_owner" as const,
      ),
      ...when(me && s.access.includes("viewer"), "viewer" as const),
    ],
    [
      ...when(s.deviceRevoked, "device_revoked" as const),
      // Nobody's session is nobody's to see, admins included: without a single fact the SQL rule hid it from this person
      // (a temporary folder, or a private one that is not shared with them, ADR-0106).
      ...when(
        s.sessionMissing === true || s.access.includes("launch_blocked") || (me && s.access.length === 0),
        "session_missing" as const,
      ),
      ...when(me && s.access.includes("creator_left"), "creator_left" as const),
      ...when(s.access.includes("mcp_blocked"), "mcp_blocked" as const),
    ],
    s.unitPath,
  );
  if (s.access.includes("launch_bound")) {
    const ceiling = new Set(s.access.filter((item) => item.startsWith("work_session.")));
    // Review snapshots contain Work Session grains. The creator's lifecycle actions
    // are independent, and still require the current owner relation and ordinary rules.
    if (s.access.includes("launch_owner") && r.relations.has("creator")) {
      for (const action of [
        "work_session.archive",
        "work_session.configure",
        "work_session.interrupt",
        "work_session.visibility",
      ])
        ceiling.add(action);
    }
    r.sessionSourcePermissions = ceiling;
  }
  if (s.sessionTemplate !== undefined) r.sessionTemplate = WorkSessionTemplate.parse(s.sessionTemplate);
  if (s.sessionId !== undefined) r.sessionId = s.sessionId;
  if (s.queuedPrompt !== undefined) r.queuedPrompt = s.queuedPrompt;
  if (s.fileId !== undefined) r.fileId = s.fileId;
  if (s.sessionFile !== undefined) r.sessionFile = Object.freeze({ ...s.sessionFile });
  return s.tool ? { ...r, tool: s.tool } : r;
}

export function invitationResource(
  i: { inviterId: string | null; role: OrgRole },
  principalUserId: string | null,
): ResourceFacts {
  return {
    ...facts(
      "invitation",
      when(
        principalUserId !== null && i.inviterId !== null && i.inviterId === principalUserId,
        "inviter" as const,
      ),
    ),
    invitedRole: i.role,
  };
}

/** D-01: what the resolver needs about a bot. */
export interface AgentFacts {
  scope: "team" | "personal";
  ownerUserId: string | null;
  disabled: boolean;
  /**
   * AGENT-01: the path (root → self) of the unit a shared persona belongs to; omitted or [] = the organization.
   * Unit-scoped rules and unit leads (`LEAD_PERMISSIONS`) then apply to the persona.
   */
  unitPath?: readonly string[];
}

/**
 * A bot as a resource: `owner` relation for its owner; states `personal`, `disabled` and `unit_scoped` (a
 * department, team or project persona, whose unit path the resource carries).
 */
export function agentResource(a: AgentFacts, principalUserId: string | null): ResourceFacts {
  const unitPath = a.unitPath ?? [];
  return facts(
    "agent",
    when(
      principalUserId !== null && a.ownerUserId !== null && a.ownerUserId === principalUserId,
      "owner" as const,
    ),
    [
      ...when(a.scope === "personal", "personal" as const),
      ...when(a.disabled, "disabled" as const),
      ...when(unitPath.length > 0, "unit_scoped" as const),
    ],
    unitPath,
  );
}

// ---------------------------------------------------------------- browser contexts (Phase 07.8-16)

/** What the resolver needs about one of a bot's browser pages, for one person. */
export interface BrowserContextFacts {
  /** The person reads the conversation where the bot acts: the resolver's `channel.read` (the readable set, P-03). */
  reader: boolean;
  /** The person owns the bot. */
  botOwner: boolean;
  /** The person is the member the bot browses for (`browser_contexts.requested_for_user_id`). */
  requester: boolean;
  /** A member's sealed session is loaded in the page (`browser_contexts.session_id`, D-12 U-2). */
  memberSession: boolean;
}

/** A bot's browser page as a resource: relations `reader`, `owner`, `requester`; state `member_session`. */
export function browserContextResource(c: BrowserContextFacts): ResourceFacts {
  return facts(
    "browser_context",
    [
      ...when(c.reader, "reader" as const),
      ...when(c.botOwner, "owner" as const),
      ...when(c.requester, "requester" as const),
    ],
    when(c.memberSession, "member_session" as const),
  );
}

// ---------------------------------------------------------------- memory (Phase 07.2)

/** What the resolver needs about one memory scope (D-08). Built from `memory_scopes` + the bot or unit row. */
export interface MemoryScopeFacts {
  kind: "personal" | "agent" | "unit" | "org";
  /** Personal scopes: the human the memory belongs to. */
  ownerUserId: string | null;
  /** Personal scopes: the bot the memory is kept with; notebooks (`agent`): the bot itself. */
  agent: (AgentFacts & { id: string }) | null;
  /** Unit scopes: the unit's path (root → self). Notebooks take the bot's own `unitPath`; personal and org: []. */
  unitPath: readonly string[];
}

/**
 * A memory scope, or one file of it when `path` is given (folder rules need the path), as seen by `principal`:
 * - personal scope, or a personal bot's notebook → `memory_personal`, no unit; `owner` for the owning human,
 *   `scope_agent` for the scope's own bot;
 * - a shared bot's notebook → `memory_agent` (+ `unit_scoped` with the bot's unit path); `owner` for the bot's owner;
 * - unit scope → `memory_unit` with the unit's path; organization scope → no state, no unit.
 */
export function memoryResource(
  scope: MemoryScopeFacts,
  path: string | undefined,
  principal: { kind: "user" | "agent"; id: string } | null,
): ResourceFacts {
  const isUser = (id: string | null | undefined) =>
    principal?.kind === "user" && id !== null && id !== undefined && principal.id === id;
  const isScopeAgent = principal?.kind === "agent" && scope.agent !== null && principal.id === scope.agent.id;
  let r: ResourceFacts;
  switch (scope.kind) {
    case "personal":
      r = facts(
        "memory",
        [...when(isUser(scope.ownerUserId), "owner" as const), ...when(isScopeAgent, "scope_agent" as const)],
        ["memory_personal"],
      );
      break;
    case "agent": {
      const bot = scope.agent;
      const ownerRel = when(isUser(bot?.ownerUserId), "owner" as const);
      const agentRel = when(isScopeAgent, "scope_agent" as const);
      if (bot === null || bot.scope === "personal") {
        // A personal bot's notebook is its owner's private memory; without a bot row nobody owns it.
        r = facts("memory", [...ownerRel, ...agentRel], ["memory_personal"]);
      } else {
        const unitPath = bot.unitPath ?? [];
        r = facts(
          "memory",
          [...ownerRel, ...agentRel],
          ["memory_agent", ...when(unitPath.length > 0, "unit_scoped" as const)],
          unitPath,
        );
      }
      break;
    }
    case "unit":
      r = facts("memory", [], ["memory_unit"], scope.unitPath);
      break;
    case "org":
      r = facts("memory");
      break;
  }
  return path === undefined ? r : { ...r, path };
}

// ---------------------------------------------------------------- data flow between audiences (Phase 07.8-25)

/** More people than this to check is "unsure", so `audienceCovers` refuses (fail closed). */
export const AUDIENCE_COVER_MAX = 1_000;

/**
 * What `audienceCovers` decides with (D-11 F-8): the people who read a bot's workspace and, of those, the ones who read
 * the conversation. Null = unknown. Loaded by `audienceCoverFacts` (`audience.ts`).
 */
export interface AudienceCoverFacts {
  workspace: readonly string[] | null;
  readers: ReadonlySet<string> | null;
}

/**
 * Whether a conversation's audience already covers a bot's workspace audience (Phase 07.8-25; D-11 F-8; ADR-0029):
 * every person who reads the workspace (its turns or its files) also reads the conversation, so copying one of its
 * attachments into the workspace shows it to nobody new. Data moves only from a broader audience to a narrower one.
 * Unknown facts, an empty audience or anyone left out → false (refuse when unsure). This is the only copy of the rule.
 */
export function audienceCovers(f: AudienceCoverFacts): boolean {
  if (!f.workspace || !f.readers || f.workspace.length === 0) return false;
  const readers = f.readers;
  return f.workspace.every((id) => readers.has(id));
}

/** ADR-0072. Sharing a device never creates a folder relation. */
export function localFolderResource(input: {
  owner: boolean;
  granted: boolean;
  revoked: boolean;
  unitPath?: readonly string[];
}): ResourceFacts {
  return {
    ...facts(
      "local_folder",
      [...when(input.owner, "owner" as const), ...when(input.granted, "folder_grantee" as const)],
      when(input.revoked, "revoked" as const),
      input.unitPath,
    ),
    tool: "ocw_local_folder",
  };
}
