import { z } from "zod";
import { ClientKind, Id, OrgRole } from "./common";

/**
 * ADR-0079. Only exact rules can grant these actions on a session. ADR-0176 adds one source: a person who
 * may prompt may also queue and steer, and cancel and reorder their own waiting messages.
 */
export const WORK_SESSION_EXPLICIT_GRAINS = [
  "work_session.comment",
  "work_session.steer",
  "work_session.queue",
  "work_session.reorder_queue",
  "work_session.cancel",
  "work_session.files_view",
  "work_session.files_request",
  "work_session.files_download",
  "work_session.files_share",
  "work_session.diff_view",
  "work_session.terminal_view",
  "work_session.full_control",
] as const;

/**
 * Permission vocabulary (ORG-03, PRD §7). One resolver in the API decides every route with these names;
 * the web only renders the decisions (`MyPermissions`, per-resource `viewerCan`). Plans 02-02 … 02-15
 * consume the names verbatim: never rename a value, only add.
 */
export const Permission = z.enum([
  "org.read",
  "member.read",
  "member.manage",
  "invitation.read",
  "invitation.create",
  "invitation.revoke",
  "unit.read",
  "unit.manage",
  "unit.members.manage",
  "rule.read",
  "rule.manage",
  "account.manage",
  "channel.create",
  "channel.read",
  "channel.post",
  "channel.members.add",
  "channel.members.remove",
  "channel.archive",
  "bot.read",
  "bot.manage",
  "provider.manage",
  "cell.manage",
  "cell.sync",
  "device.read",
  "device.pair",
  "device.use",
  "device.update",
  "device.revoke",
  "device.link",
  "work_session.read",
  "work_session.create",
  "work_session.prompt",
  "work_session.interrupt",
  "work_session.approve",
  "work_session.archive",
  // Phase 3.1 (D-02): personal bots and bot capabilities.
  "bot.create_personal",
  "bot.configure",
  "bot.internet",
  "bot.tool.use",
  "plugin.manage",
  "mcp.manage",
  // Phase 03.2 (P-06): Work Zone session controls, full access (ADR-0012) and the org policy.
  "work_session.configure",
  "device.full_access",
  "work_zone.manage",
  // Phase 4 (04-01): chat moderation, broadcast mentions, attachments and channel settings.
  "message.delete_any",
  "channel.mention_all",
  "attachment.upload",
  "channel.update",
  // Phase 5 (05-01): Direct AI Chat.
  "ai_chat.use",
  "ai_chat.web",
  "ai_chat.share",
  "ai_chat.share.read",
  // Phase 6 (06-01, P-04): multiplayer AI chat, unit-led bots and Agent Cards.
  "ai_chat.manage",
  "bot.manage_unit",
  "agent_card.approve",
  // Phase 07.3 (ADR-0024): module access.
  "ai_chat.read",
  "unit.modules.manage",
  // Phase 07.2 (07.2-01, D-04): scoped memory files and governed promotion.
  "memory.read",
  "memory.write",
  "memory.promote",
  // Phase 07.4 (07.4-01, D-01, D-04, D-05): member connections, the agent keychain and agent templates.
  "connector.connect",
  "vault.use",
  "vault.manage",
  "agent_template.manage",
  // Phase 07.5 (07.5-01, D-04, P-03): which bot actions need a person's approval.
  "tool_approval.manage",
  // Phase 07.8 (07.8-30, D-09, D-12): bot sandboxes and browsers (the `sandbox` and `browser` modules).
  "sandbox.use",
  "sandbox.files",
  "browser.use",
  "browser.watch",
  "browser.control",
  // Phase 07.9 (07.9-01, D-04, D-10, D-13): who can see a Work Zone session, and team project governance.
  "work_session.visibility",
  "work_project.manage",
  // Phase 07.11 (07.11-01, D-11): see a device's runtime versions, install method and update history, and press
  // "Update now". The device owner (relation) and admins (role) only; relation-only non-delegable.
  "device.maintain",
  // Phase 07.6 (07.6-01, D-07, P-05): automations run as their creator (agents gain nothing), webhooks for leads and
  // admins by default, everyone's automations for admins; watching an outside record from a board card.
  "automation.create",
  "automation.webhook",
  "automation.manage",
  "record.watch",
  // Phase 07.7 (07.7-01, ADR-0027): agent-to-agent consults. Every role holds it for the bots that work for them; agent
  // principals never hold it by default, so a consult needs an explicit allow rule (closed by default, D-04).
  "agent.message",
  // Phase 07.13.1.1.5 (D-04, ADR-0052): dictate into any composer; never an agent grain.
  "dictation.use",
  // Phase 07.19 (07.19-02, D-01, D-25, ADR-0054): every member sees their own HR record; `hr.manage` is the HR panel,
  // an admin default that an allow rule may delegate. Neither is a lead or an agent grain.
  "hr.read",
  "hr.manage",
  // Phase 07.22 (D-01, D-03, D-16, ADR-0058): project creation in your own units; sub-teams below the units you lead.
  "work_project.create",
  "unit.subunits.manage",
  // Phase 07.27 (D-15, D-18, D-27): skills. Every member makes and uses their own; publishing and requiring are decided
  // on the units a lead leads (or the project a creator made); governing every skill is the admin's alone.
  "skill.create",
  "skill.use",
  "skill.publish",
  "skill.enforce",
  "skill.manage",
  // ADR-0072: no role can confer local owner consent.
  "local_folder.manage",
  "local_folder.use",
  "local_folder.transfer",
  "messaging.manage",
  "messaging.assign",
  "messaging.read",
  "messaging.reply",
  "mini_app.use",
  "mini_app.draft",
  "mini_app.publish",
  "mini_app.share",
  // ADR-0074. Delegation requires an explicit rule in addition to these permissions.
  "bot.delegate_propose",
  "bot.delegate_create",
  "bot.delegate_configure",
  ...WORK_SESSION_EXPLICIT_GRAINS,
  // Phase 07.40 (07.40-05, ADR-0115, D-02, R-06): give a connector account to units; admins anywhere, leads on the
  // units they lead (LEAD_PERMISSIONS), decided only by `decideAccountAudience`.
  "connector.share",
  // Phase 34 (34-02, D-01): a member connects their own WhatsApp to their personal agent. Appended (positions are
  // stable); the Bots module takes it away, and the organization switch and the member's opt-in gate it too.
  "messaging.personal",
  // ADR-0203: open, see and type in a terminal on a device. Its owner only (relation), never delegable.
  "device.terminal",
]);
export type Permission = z.infer<typeof Permission>;

/** These limits are independent of organization roles and session audience. */
export const WorkSessionTemplate = z.enum(["owner", "collaborator", "reviewer", "viewer"]);
export type WorkSessionTemplate = z.infer<typeof WorkSessionTemplate>;
export const WORK_SESSION_GRAINS = {
  VIEW: "work_session.read",
  COMMENT: "work_session.comment",
  PROMPT: "work_session.prompt",
  STEER: "work_session.steer",
  QUEUE: "work_session.queue",
  REORDER_QUEUE: "work_session.reorder_queue",
  CANCEL: "work_session.cancel",
  APPROVE: "work_session.approve",
  FILES_VIEW: "work_session.files_view",
  FILES_REQUEST: "work_session.files_request",
  FILES_DOWNLOAD: "work_session.files_download",
  FILES_SHARE: "work_session.files_share",
  DIFF_VIEW: "work_session.diff_view",
  TERMINAL_VIEW: "work_session.terminal_view",
  FULL_CONTROL: "work_session.full_control",
} as const satisfies Record<string, Permission>;

/** Product surface a permission belongs to; roles unlock whole surfaces (PRD §7 role table). */
export const PermissionSurface = z.enum(["account", "chat", "bots", "workzone", "team", "admin", "runtime"]);
export type PermissionSurface = z.infer<typeof PermissionSurface>;

export const PERMISSION_SURFACE: Record<Permission, PermissionSurface> = {
  "org.read": "account",
  "member.read": "account",
  "member.manage": "admin",
  "invitation.read": "team",
  "invitation.create": "team",
  "invitation.revoke": "team",
  "unit.read": "account",
  "unit.manage": "admin",
  "unit.members.manage": "team",
  "rule.read": "admin",
  "rule.manage": "admin",
  "account.manage": "account",
  "channel.create": "chat",
  "channel.read": "chat",
  "channel.post": "chat",
  "channel.members.add": "chat",
  "channel.members.remove": "chat",
  "channel.archive": "chat",
  "bot.read": "bots",
  "bot.manage": "admin",
  "provider.manage": "admin",
  "cell.manage": "admin",
  "cell.sync": "runtime",
  "device.read": "workzone",
  "local_folder.manage": "account",
  "local_folder.use": "bots",
  "local_folder.transfer": "workzone",
  "device.pair": "workzone",
  "device.use": "workzone",
  "device.update": "workzone",
  "device.revoke": "workzone",
  "device.maintain": "workzone",
  "device.terminal": "workzone",
  "device.link": "runtime",
  "work_session.read": "workzone",
  "work_session.create": "workzone",
  "work_session.prompt": "workzone",
  "work_session.interrupt": "workzone",
  "work_session.approve": "workzone",
  "work_session.archive": "workzone",
  "bot.delegate_propose": "bots",
  "bot.delegate_create": "bots",
  "bot.delegate_configure": "bots",
  "bot.create_personal": "bots",
  "bot.configure": "bots",
  "bot.internet": "bots",
  "bot.tool.use": "bots",
  "plugin.manage": "admin",
  "mcp.manage": "admin",
  "work_session.configure": "workzone",
  "device.full_access": "workzone",
  "work_zone.manage": "admin",
  "message.delete_any": "admin",
  "channel.mention_all": "chat",
  "attachment.upload": "chat",
  "channel.update": "chat",
  "ai_chat.use": "chat",
  "ai_chat.web": "chat",
  "ai_chat.share": "chat",
  "ai_chat.share.read": "chat",
  "ai_chat.manage": "chat",
  "bot.manage_unit": "team",
  "agent_card.approve": "chat",
  "ai_chat.read": "chat",
  "unit.modules.manage": "team",
  "memory.read": "bots",
  "memory.write": "bots",
  "memory.promote": "team",
  "connector.connect": "bots",
  "vault.use": "bots",
  "vault.manage": "team",
  "agent_template.manage": "team",
  "tool_approval.manage": "team",
  "sandbox.use": "bots",
  "sandbox.files": "bots",
  "browser.use": "bots",
  "browser.watch": "bots",
  "browser.control": "bots",
  "work_session.visibility": "workzone",
  "work_project.manage": "team",
  "automation.create": "bots",
  "automation.webhook": "bots",
  "automation.manage": "admin",
  "record.watch": "chat",
  "agent.message": "bots",
  "dictation.use": "chat",
  "hr.read": "account",
  "hr.manage": "team",
  "work_project.create": "workzone",
  "unit.subunits.manage": "team",
  // Phase 07.27: create and use are module grains (the Skills switch, ADR-0024); publish and enforce reach a lead on
  // the led subtree (`leadConfers`); manage is admin surface, so no allow rule can grant it.
  "skill.create": "bots",
  "skill.use": "bots",
  "skill.publish": "team",
  "skill.enforce": "team",
  "skill.manage": "admin",
  "messaging.manage": "admin",
  "messaging.assign": "admin",
  "messaging.read": "chat",
  "messaging.reply": "chat",
  "mini_app.use": "bots",
  "mini_app.draft": "bots",
  "mini_app.publish": "admin",
  "mini_app.share": "admin",
  "work_session.comment": "workzone",
  "work_session.steer": "workzone",
  "work_session.queue": "workzone",
  "work_session.reorder_queue": "workzone",
  "work_session.cancel": "workzone",
  "work_session.files_view": "workzone",
  "work_session.files_request": "workzone",
  "work_session.files_download": "workzone",
  "work_session.files_share": "workzone",
  "work_session.diff_view": "workzone",
  "work_session.terminal_view": "workzone",
  "work_session.full_control": "workzone",
  "connector.share": "team",
  "messaging.personal": "bots",
};

export const ROLE_SURFACES: Record<OrgRole, PermissionSurface[]> = {
  standard: ["account", "chat", "bots", "workzone"],
  developer: ["account", "chat", "bots", "workzone"],
  lead: ["account", "chat", "bots", "workzone", "team"],
  admin: ["account", "chat", "bots", "workzone", "team", "admin"],
};

const STANDARD: readonly Permission[] = [
  "org.read",
  "member.read",
  "unit.read",
  "channel.create",
  "channel.read",
  "channel.post",
  "channel.members.add",
  "bot.read",
  "bot.create_personal",
  "bot.internet",
  "bot.tool.use",
  "channel.mention_all",
  "attachment.upload",
  "ai_chat.use",
  "ai_chat.web",
  "ai_chat.share",
  "ai_chat.share.read",
  "ai_chat.manage",
  "agent_card.approve",
  "ai_chat.read",
  "memory.read",
  "connector.connect",
  "vault.use",
  // Phase 07.8: like `bot.tool.use`; the resolver adds the relation preconditions (files: a bot you configure; watch:
  // a conversation you read; control: the context's requester) and the module rows can take them away.
  "sandbox.use",
  "sandbox.files",
  "browser.use",
  "browser.watch",
  "browser.control",
  // Phase 07.6 (D-07): your own automations, run as you; watching a record you can read from a board card.
  "automation.create",
  "record.watch",
  // Phase 07.7 (D-02, D-04): the human side of a consult; the agent side needs an allow rule (org switch or per bot).
  "agent.message",
  // Phase 07.13.1.1.5 (D-04): every member dictates; the Dictation module and the organization's engine gate it.
  "dictation.use",
  // Phase 07.19 (D-25): every member reads their own HR record; the HR module can take it away.
  "hr.read",
  // Phase 07.22 (D-02, ADR-0058): Work Zone is on for every member; admins switch it off per unit with module access
  // (ADR-0024), never a flag. Pairing a machine stays developer+.
  "device.read",
  "work_session.read",
  "work_session.create",
  "work_session.prompt",
  "work_session.interrupt",
  "work_session.configure",
  // Phase 07.22 (D-01, D-16): create projects in the units you belong to (the resolver binds it to direct memberships).
  "work_project.create",
  // Phase 07.27 (D-15): every member makes and uses skills; the Skills module can take both away (required skills
  // still apply, D-10).
  "skill.create",
  "skill.use",
  "mini_app.use",
  "mini_app.draft",
  // Phase 34 (D-01): your own WhatsApp for your personal agent; the Bots module can take it away.
  "messaging.personal",
];
const DEVELOPER: readonly Permission[] = [...STANDARD, "device.pair"];
// Phase 07.6 (D-07): webhook endpoints are a lead and admin default; an allow rule may grant them to others.
const LEAD: readonly Permission[] = [
  ...DEVELOPER,
  "invitation.read",
  "invitation.create",
  "automation.webhook",
];
const ADMIN: readonly Permission[] = [
  ...LEAD,
  "member.manage",
  "invitation.revoke",
  "unit.manage",
  "unit.members.manage",
  "rule.read",
  "rule.manage",
  "channel.archive",
  "channel.members.remove",
  "bot.manage",
  "provider.manage",
  "cell.manage",
  "device.revoke",
  "device.maintain",
  "work_session.approve",
  "work_session.archive",
  "bot.configure",
  "plugin.manage",
  "mcp.manage",
  "work_zone.manage",
  "message.delete_any",
  "channel.update",
  "bot.manage_unit",
  "unit.modules.manage",
  "memory.write",
  "memory.promote",
  "vault.manage",
  "agent_template.manage",
  "tool_approval.manage",
  "work_session.visibility",
  "work_project.manage",
  "automation.manage",
  // Phase 07.19 (D-25): the HR panel; an allow rule hands it to a non-admin (team surface, delegable).
  "hr.manage",
  // Phase 07.22 (D-03): sub-teams anywhere; leads hold it on the subtree they lead (LEAD_PERMISSIONS).
  "unit.subunits.manage",
  // Phase 07.27 (D-15, D-18): publish and require skills anywhere, and govern every skill (admin surface).
  "skill.publish",
  "skill.enforce",
  "skill.manage",
  "messaging.manage",
  "messaging.assign",
  "mini_app.publish",
  "mini_app.share",
  // Phase 07.40 (D-02, R-06): share connector accounts with any unit; leads only on the subtree they lead.
  "connector.share",
];

/**
 * Unconditional, organization-wide grants per role (cumulative). `account.manage`, `device.use`,
 * `device.update` and `device.full_access` come only from relations (self, device owner/shared/grantee);
 * `device.maintain` from the device owner relation or the admin role (Phase 07.11);
 * `cell.sync` and `device.link` only from non-human principals.
 */
export const ROLE_PERMISSIONS: Record<OrgRole, readonly Permission[]> = {
  standard: STANDARD,
  developer: DEVELOPER,
  lead: LEAD,
  admin: ADMIN,
};

/**
 * Granted to a unit lead on the lead's unit subtree (Phase 6, P-04: also the bots of that subtree; Phase 07.3,
 * ADR-0024: module access for the subtree and its people; Phase 07.2: the subtree's shared memory; Phase 07.4: the
 * subtree's keychain keys and agent templates; Phase 07.5: the subtree's approval policies; Phase 07.9: who sees a
 * session in the subtree's projects and the projects' settings; Phase 07.22: sub-teams; Phase 07.27: publishing and
 * requiring skills there).
 */
export const LEAD_PERMISSIONS: readonly Permission[] = [
  "unit.members.manage",
  "bot.manage_unit",
  "bot.configure",
  "unit.modules.manage",
  "memory.write",
  "memory.promote",
  "vault.manage",
  "agent_template.manage",
  "tool_approval.manage",
  "work_session.visibility",
  "work_project.manage",
  // Phase 07.22 (D-03): decided on the parent unit by the units routes, so a lead acts strictly below the unit they
  // lead (the led unit's own parent is not led), never on that unit itself or beside it.
  "unit.subunits.manage",
  // Phase 07.27 (D-18): decided on the led unit (and below) by `leadConfers`: a lead publishes a skill to, or requires
  // one for, the units they lead, never the whole organization.
  "skill.publish",
  "skill.enforce",
  // Phase 07.40 (D-02, R-06): give a connector account to the units they lead (and below), never above or beside them.
  "connector.share",
];
/**
 * Upper bound for an agent principal (intersected with the triggering human). Agents never hold `memory.promote`:
 * they propose into shared memory and a person approves (Phase 07.2). They use a keychain key only as `vault.use`
 * decided for the agent acting for the turn's human (Phase 07.4, D-04); they never manage keys or templates. They use
 * their sandbox and browser for the human (Phase 07.8) but never watch, take control of a browser or manage files.
 */
export const AGENT_PERMISSIONS: readonly Permission[] = [
  "channel.read",
  "channel.post",
  "bot.internet",
  "bot.tool.use",
  "memory.read",
  "memory.write",
  "vault.use",
  "sandbox.use",
  "browser.use",
  "mini_app.use",
  "mini_app.draft",
];
/** The OpenClaw cell principal. */
export const CELL_PERMISSIONS: readonly Permission[] = ["cell.sync"];
/** A paired device principal (Device Link). */
export const DEVICE_PERMISSIONS: readonly Permission[] = ["device.link"];

/**
 * Relation-only permissions that no allow rule may confer either: Full access on a device comes only from the
 * device owner's grant (cap) intersected with the device opt-in and the org policy, sharing a device
 * (`device.update`: grants, share max mode) belongs to its owner alone (ADR-0012), and updating a device's coding CLIs
 * (`device.maintain`) belongs to its owner and to admins by role (Phase 07.11, D-11).
 */
const RELATION_ONLY_NON_DELEGABLE: readonly Permission[] = [
  "local_folder.manage",
  "local_folder.use",
  "local_folder.transfer",
  "device.full_access",
  "device.update",
  "device.maintain",
  "device.terminal",
];

/** Admin- and runtime-surface permissions plus relation-only ones: explicit allow rules can never grant these. */
export const NON_DELEGABLE_PERMISSIONS: readonly Permission[] = Permission.options.filter(
  (p) =>
    PERMISSION_SURFACE[p] === "admin" ||
    PERMISSION_SURFACE[p] === "runtime" ||
    RELATION_ONLY_NON_DELEGABLE.includes(p),
);

/**
 * 07.19 code review WR-09: grains an allow rule confers only at organization scope. They are decided on the
 * organization itself and open data of the whole organization (`hr.manage` is the HR lens: every person's pay), so a
 * unit-scoped allow (which applies to the unit's members) would hand that to a unit. The resolver ignores such an allow
 * (a wildcard's included) and the rules writer refuses one; a unit-scoped deny still applies, as every deny does.
 */
export const ORG_SCOPE_ONLY_ALLOWS: readonly Permission[] = [
  "hr.manage",
  "messaging.read",
  "messaging.reply",
];

export const ROLE_RANK: Record<OrgRole, number> = { standard: 0, developer: 1, lead: 2, admin: 3 };

/** Role ceiling for invitations: an inviter never grants a role above their own; only admins grant lead/admin. */
export const INVITABLE_ROLES: Record<OrgRole, OrgRole[]> = {
  standard: [],
  developer: [],
  lead: ["standard", "developer"],
  admin: ["standard", "developer", "lead", "admin"],
};

// ---------------------------------------------------------------- hierarchy (D-07)

export const UnitKind = z.enum(["department", "team", "project"]);
export type UnitKind = z.infer<typeof UnitKind>;

/** Allowed parent kinds per unit kind; `null` = top level (child of the organization root). */
export const ALLOWED_PARENT_KINDS: Record<UnitKind, Array<UnitKind | null>> = {
  department: [null, "department"],
  team: ["department", "team"],
  project: ["team", "department"],
};

export const UnitRole = z.enum(["member", "lead"]);
export type UnitRole = z.infer<typeof UnitRole>;

// ---------------------------------------------------------------- explicit rules (D-02)

export const RuleEffect = z.enum(["allow", "deny"]);
export type RuleEffect = z.infer<typeof RuleEffect>;

export const RuleSubjectKind = z.enum(["everyone", "role", "user", "agent"]);
export type RuleSubjectKind = z.infer<typeof RuleSubjectKind>;

/** `pattern` is an exact permission or `prefix.*`, which matches every permission under `prefix.`. */
export function permissionMatches(pattern: string, permission: Permission): boolean {
  if (pattern === permission) return true;
  if (!pattern.endsWith(".*")) return false;
  const prefix = pattern.slice(0, -1); // keep the trailing dot
  return prefix.length > 1 && permission.startsWith(prefix);
}

export const PermissionPattern = z
  .string()
  .max(64)
  .refine(
    (p) =>
      (Permission.options as readonly string[]).includes(p) ||
      (p.endsWith(".*") && Permission.options.some((perm) => permissionMatches(p, perm))),
    { message: "must be a permission or a prefix.* matching at least one permission" },
  );
export type PermissionPattern = z.infer<typeof PermissionPattern>;

// ---------------------------------------------------------------- decisions

/** Layer that denied a permission. `role` = no grant from role, relation, lead or allow rule. */
export const DenyLayer = z.enum(["role", "org", "unit", "user", "agent", "tool", "device", "resource"]);
export type DenyLayer = z.infer<typeof DenyLayer>;

/** The `details` body of every authorization 403. */
export const AuthzDenial = z.object({
  permission: Permission,
  layer: DenyLayer,
  reason: z.string(),
  ruleId: Id.optional(),
  unitId: Id.optional(),
});
export type AuthzDenial = z.infer<typeof AuthzDenial>;

/** `GET /api/v1/me/permissions`: the caller's organization-scope effective set. */
export const MyPermissions = z.object({
  role: OrgRole,
  permissions: z.array(Permission),
  /** Explicitly projected only when both the membership floor and the permission apply. */
  externalMcpAdmin: z.literal(true).optional(),
  /** Direct policy administrators who can also confirm changes on their own account. */
  publicFileAdmin: z.literal(true).optional(),
});
export type MyPermissions = z.infer<typeof MyPermissions>;

/**
 * The same answer as a client reads it. An installed desktop app keeps the vocabulary it was built with, so a
 * permission added by a newer server is dropped: that app has no screen for it, and refusing the whole answer would
 * hide every screen it does have. The API keeps answering with the strict `MyPermissions`.
 */
export const MyPermissionsReply = MyPermissions.extend({
  permissions: z
    .array(z.string())
    .transform((names) => names.filter((name): name is Permission => Permission.safeParse(name).success)),
});

/** One short user-facing sentence per permission ("What can each role do?"). */
export const PERMISSION_DESCRIPTIONS: Record<Permission, string> = {
  "org.read": "See the organization and its settings",
  "member.read": "See who is in the organization",
  "member.manage": "Change roles, deactivate and reactivate members",
  "invitation.read": "See pending invitations",
  "invitation.create": "Invite people to the organization",
  "invitation.revoke": "Revoke any pending invitation",
  "unit.read": "See departments, teams and projects",
  "unit.manage": "Create, rename, move and delete departments, teams and projects",
  "unit.members.manage": "Add and remove people in departments, teams and projects",
  "rule.read": "See explicit allow and deny rules",
  "rule.manage": "Create and delete explicit allow and deny rules",
  "account.manage": "Edit your own profile, password and sessions",
  "channel.create": "Create channels",
  "channel.read": "Read channels you can see",
  "channel.post": "Post messages in channels you belong to",
  "channel.members.add": "Add people and bots to channels",
  "channel.members.remove": "Remove anyone from a channel",
  "channel.archive": "Archive any channel",
  "bot.read": "See and mention the organization's bots",
  "bot.manage": "Create, edit and delete bots",
  "provider.manage": "Connect and configure model providers",
  "cell.manage": "Manage the agent cell connection",
  "cell.sync": "Sync the agent cell with the workspace",
  "device.read": "See paired devices",
  "local_folder.manage": "Manage access to local folders on devices you own",
  "local_folder.use": "Use an explicitly granted folder with the named bot",
  "local_folder.transfer": "Send a private folder copy to an eligible Work Zone server",
  "device.pair": "Pair your own devices",
  "device.use": "Run work on a device you own or that is shared with you",
  "device.update": "Rename and share your own devices",
  "device.revoke": "Revoke any device",
  "device.maintain": "Update the coding CLIs on your devices, or on any device as an admin",
  "device.terminal": "Open a terminal on your own computer",
  "device.link": "Connect a paired device to the workspace",
  "work_session.read": "See Work Zone sessions",
  "work_session.create": "Start Work Zone sessions on a usable device",
  "work_session.prompt": "Send prompts to Work Zone sessions",
  "work_session.interrupt": "Interrupt running Work Zone sessions",
  "work_session.approve": "Approve or deny any Work Zone tool request",
  "work_session.archive": "Archive any Work Zone session",
  "bot.delegate_propose": "Propose a reviewed change on a member’s behalf",
  "bot.delegate_create": "Create a team bot with a one-time approval",
  "bot.delegate_configure": "Change a team bot’s name or description with a one-time approval",
  "bot.create_personal": "Create your own private personal bots",
  "bot.configure": "Configure a bot's instructions, model and capabilities",
  "bot.internet": "Let bots search and read the web when they answer you",
  "bot.tool.use": "Let bots use connected tools (MCP servers and plugins) when they answer you",
  "plugin.manage": "Review, install, update and remove OpenClaw Marketplace plugins",
  "mcp.manage": "Register and configure MCP servers for the organization's bots",
  "work_session.configure": "Change a Work Zone session's model, reasoning and permission mode",
  "device.full_access": "Run Work Zone sessions in Full access on a device that allows it",
  "work_zone.manage": "Set the organization's Work Zone policy (modes, models, full access, fast mode)",
  "message.delete_any": "Delete anyone's message in channels you can read (never in direct messages)",
  "channel.mention_all": "Notify a whole channel with @channel or @here",
  "attachment.upload": "Attach files and images to messages",
  "channel.update": "Change any channel's topic and the team it is grouped under",
  "ai_chat.use": "Create private AI chats and send messages in your own",
  "ai_chat.web": "Turn on web search in your AI chats",
  "ai_chat.share": "Share your AI chats with people, teams or the organization, and create read-only links",
  "ai_chat.share.read": "Open AI chat share links from your organization",
  "ai_chat.manage": "Rename, archive and change the settings of AI chats you own",
  "bot.manage_unit": "Create and manage the bots of the units you lead",
  "agent_card.approve": "Approve or deny what an agent asks for in a card",
  "ai_chat.read": "See and open AI chats you own or that are shared with you",
  "unit.modules.manage": "Turn modules on or off for the units you lead and their people",
  "memory.read": "Read the memory files you have access to",
  "memory.write": "Edit memory files directly",
  "memory.promote": "Approve agent proposals into shared memory",
  "connector.connect": "Connect your own accounts to connectors",
  "vault.use": "Let bots use keys from the keychain",
  "vault.manage": "Manage a unit's keychain keys",
  "agent_template.manage": "Manage a unit's agent templates",
  "tool_approval.manage": "Decide which bot actions need a person's approval (for the units you lead)",
  "sandbox.use": "Let bots run commands and keep files in their sandbox when they work for you",
  "sandbox.files": "Browse, upload and delete files in the sandboxes of bots you configure",
  "browser.use": "Let bots open web pages in their browser when they work for you",
  "browser.watch": "Watch a bot's browser in conversations you can read",
  "browser.control": "Take control of a bot's browser to sign in yourself",
  "work_session.visibility": "Change who can see a Work Zone session",
  "work_project.manage": "Create team projects, assign their teams, link repositories and set their default",
  "automation.create": "Create and run your own automations",
  "automation.webhook": "Create webhook endpoints that other apps can call",
  "automation.manage": "See, pause and delete everyone's automations",
  "record.watch": "Watch an external record from a board card",
  "agent.message": "Consult another bot, or let bots consult other bots for you",
  "dictation.use": "Dictate messages instead of typing them",
  "hr.read": "See your own HR record and payments",
  "hr.manage": "Manage people, pay terms and the monthly pay run",
  "work_project.create": "Create projects in the teams you belong to",
  "unit.subunits.manage": "Create, rename and delete teams inside the units you lead",
  "skill.create": "Create your own skills",
  "skill.use": "Use skills",
  "skill.publish": "Publish skills to a team or the company",
  "skill.enforce": "Require skills for a team or the company",
  "skill.manage": "Manage every skill in the organization",
  "messaging.manage": "Manage external messaging accounts",
  "messaging.assign": "Assign private inbox conversations",
  "messaging.read": "Read assigned external conversations",
  "messaging.reply": "Reply to assigned external conversations",
  "messaging.personal": "Connect your own WhatsApp to your personal agent",
  "mini_app.use": "Open mini apps with your own data access",
  "mini_app.draft": "Prepare private mini app drafts",
  "mini_app.publish": "Review and publish mini app releases",
  "mini_app.share": "Manage approved mini app audiences",
  "work_session.comment": "Comment on a Work Zone session",
  "work_session.steer": "Steer a running Work Zone turn",
  "work_session.queue": "Queue a Work Zone prompt",
  "work_session.reorder_queue": "Reorder queued Work Zone prompts",
  "work_session.cancel": "Cancel a queued Work Zone prompt",
  "work_session.files_view": "View files in a Work Zone session",
  "work_session.files_request": "Request a file from a Work Zone session",
  "work_session.files_download": "Download a permitted Work Zone file",
  "work_session.files_share": "Share a file from a Work Zone session",
  "work_session.diff_view": "View changes in a Work Zone session",
  "work_session.terminal_view": "View terminal output in a Work Zone session",
  "work_session.full_control": "Exercise full session control within the effective Work Zone policy",
  "connector.share": "Share connector accounts with the teams you lead",
};

// ---------------------------------------------------------------- tokens (AUTH-06)

export const DEVICE_TOKEN_AUDIENCE = "ocw:device-link";
/** WebSocket application subprotocol the server echoes. */
export const WS_PROTOCOL = "ocw.v1";
/** The browser offers its access JWT as a `Sec-WebSocket-Protocol` entry with this prefix (never echoed). */
export const WS_AUTH_PROTOCOL_PREFIX = "ocw.auth.";

/** Minimal user access-token claims (no e-mail, name or image). Strict: unexpected claims are visible. */
export const AccessTokenClaims = z.strictObject({
  sub: Id,
  sid: Id,
  org: Id,
  ck: ClientKind,
  iat: z.number().int(),
  exp: z.number().int(),
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
});
export type AccessTokenClaims = z.infer<typeof AccessTokenClaims>;

/** Transitional device credentials carry no key claims. Only a live unbound row accepts them. */
export const UnboundDeviceTokenClaims = z.strictObject({
  sub: Id,
  org: Id,
  typ: z.literal("device"),
  iat: z.number().int(),
  exp: z.number().int(),
  iss: z.string(),
  aud: z.literal(DEVICE_TOKEN_AUDIENCE),
});
/** The payload key ID is the lowercase SHA-256 fingerprint of the registered Ed25519 key.
 * It is separate from the protected header's issuer signing-key identifier. */
export const BoundDeviceTokenClaims = UnboundDeviceTokenClaims.extend({
  keyId: z
    .string()
    .length(64)
    .regex(/^[0-9a-f]{64}$/),
  generation: z.int().min(1).max(2_147_483_647),
});
export type BoundDeviceTokenClaims = z.infer<typeof BoundDeviceTokenClaims>;
export const DeviceTokenClaims = z.union([BoundDeviceTokenClaims, UnboundDeviceTokenClaims]);
export type DeviceTokenClaims = z.infer<typeof DeviceTokenClaims>;
