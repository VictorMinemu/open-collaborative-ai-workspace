import { z } from "zod";
import { AGENT_TOOL_PATTERN } from "./agent-chains";
import { Id, IsoDateTime, OrgRole } from "./common";
import { MemoryFolder } from "./memory";
import {
  NON_DELEGABLE_PERMISSIONS,
  ORG_SCOPE_ONLY_ALLOWS,
  Permission,
  PermissionPattern,
  permissionMatches,
  RuleEffect,
  RuleSubjectKind,
  UnitKind,
  UnitRole,
} from "./permissions";

export const MemberStatus = z.enum(["active", "deactivated"]);
export type MemberStatus = z.infer<typeof MemberStatus>;

/** Projection of an org member (maintained by identity in `app.org_members`). */
export const Member = z.object({
  userId: Id,
  displayName: z.string(),
  email: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  role: OrgRole,
  /** `deactivated` members cannot sign in and every permission is denied to them. */
  status: MemberStatus,
  statusEmoji: z.string().nullable(),
  statusText: z.string().nullable(),
  joinedAt: IsoDateTime,
});
export type Member = z.infer<typeof Member>;

export const MemberList = z.object({ members: z.array(Member) });
export type MemberList = z.infer<typeof MemberList>;

export const UserIdParams = z.object({ userId: Id });
export type UserIdParams = z.infer<typeof UserIdParams>;

export const UpdateMemberRoleRequest = z.object({ role: OrgRole });
export type UpdateMemberRoleRequest = z.infer<typeof UpdateMemberRoleRequest>;

// ---------------------------------------------------------------- hierarchy (ORG-01, ORG-02)

/** A unit chip on a member row. */
export const MemberUnitRef = z.object({ unitId: Id, name: z.string(), kind: UnitKind, role: UnitRole });
export type MemberUnitRef = z.infer<typeof MemberUnitRef>;

export const MemberDetail = Member.extend({ units: z.array(MemberUnitRef) });
export type MemberDetail = z.infer<typeof MemberDetail>;

export const MemberDetailList = z.object({ members: z.array(MemberDetail) });
export type MemberDetailList = z.infer<typeof MemberDetailList>;

export const UnitName = z.string().trim().min(1).max(80);
export type UnitName = z.infer<typeof UnitName>;

/** 07.22 (R13): a person shown on a Teams row: id, name and avatar only (never an email). */
export const UnitPersonPreview = z.object({
  userId: Id,
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
});
export type UnitPersonPreview = z.infer<typeof UnitPersonPreview>;

/** 07.22 (R13): at most this many leads and members are previewed per unit. */
export const UNIT_LEAD_PREVIEW_MAX = 2;
export const UNIT_MEMBER_PREVIEW_MAX = 3;

/** A department, team or project (hierarchy projects; not `app.projects`, Pitfall 12). */
export const OrgUnit = z.object({
  id: Id,
  /** null = top level. */
  parentId: Id.nullable(),
  kind: UnitKind,
  name: z.string(),
  /** Ancestor ids root → self (self last). */
  path: z.array(Id),
  memberCount: z.number().int().nonnegative(),
  leadCount: z.number().int().nonnegative(),
  /** What the viewer may do on this unit (resolver output; the web never re-implements policy). */
  viewerCan: z.array(Permission),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** 07.17 (D-14): the unit's stored `@handle` (present from 07.17 servers). */
  handle: z.string().max(48).optional(),
  /** 07.17 (D-07): distinct active members of the unit's subtree, who a team mention reaches (present from 07.17). */
  reach: z.number().int().nonnegative().optional(),
  /** 07.17 (D-07): the viewer is among them (present from 07.17). */
  viewerInReach: z.boolean().optional(),
  /** 07.22 (R7/R13): from the same `GET /units` query; direct membership, never the subtree. The viewer is a member. */
  viewerIsMember: z.boolean().optional(),
  /** 07.22 (R7/R13): from the same `GET /units` query; direct membership, never the subtree. The viewer leads it. */
  viewerIsLead: z.boolean().optional(),
  /** 07.22 (R7/R13): from the same `GET /units` query; direct membership, never the subtree. Up to 2 leads. */
  leadPreview: z.array(UnitPersonPreview).max(UNIT_LEAD_PREVIEW_MAX).optional(),
  /** 07.22 (R7/R13): from the same `GET /units` query; direct membership, never the subtree. Up to 3 members. */
  memberPreview: z.array(UnitPersonPreview).max(UNIT_MEMBER_PREVIEW_MAX).optional(),
});
export type OrgUnit = z.infer<typeof OrgUnit>;

export const OrgUnitList = z.object({ units: z.array(OrgUnit), lastSeq: z.number().int().nonnegative() });
export type OrgUnitList = z.infer<typeof OrgUnitList>;

export const CreateUnitRequest = z.object({ kind: UnitKind, name: UnitName, parentId: Id.nullable() });
export type CreateUnitRequest = z.infer<typeof CreateUnitRequest>;

export const RenameUnitRequest = z.object({ name: UnitName });
export type RenameUnitRequest = z.infer<typeof RenameUnitRequest>;

/** `parentId: null` moves the unit to the top level. */
export const MoveUnitRequest = z.object({ parentId: Id.nullable() });
export type MoveUnitRequest = z.infer<typeof MoveUnitRequest>;

export const UnitMember = z.object({
  userId: Id,
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  orgRole: OrgRole,
  role: UnitRole,
  status: MemberStatus,
  addedAt: IsoDateTime,
});
export type UnitMember = z.infer<typeof UnitMember>;

export const UnitMemberList = z.object({ members: z.array(UnitMember) });
export type UnitMemberList = z.infer<typeof UnitMemberList>;

export const AddUnitMemberRequest = z.object({ userId: Id, role: UnitRole.default("member") });
export type AddUnitMemberRequest = z.infer<typeof AddUnitMemberRequest>;

/** 07.22 (R10): at most this many people are added in one `POST /units/:id/members`. */
export const ADD_UNIT_MEMBERS_MAX = 50;

/** 07.22 (R10): several people in one request; each is decided on its own (one result per person). */
export const AddUnitMembersRequest = z
  .strictObject({ members: z.array(AddUnitMemberRequest).min(1).max(ADD_UNIT_MEMBERS_MAX) })
  .refine((body) => new Set(body.members.map((m) => m.userId)).size === body.members.length, {
    message: "Each person may appear only once",
    path: ["members"],
  });
export type AddUnitMembersRequest = z.infer<typeof AddUnitMembersRequest>;

/** 07.22 (R10): the body `POST /units/:id/members` takes: one person (unchanged) or a batch. */
export const AddUnitMembersBody = z.union([AddUnitMemberRequest, AddUnitMembersRequest]);
export type AddUnitMembersBody = z.infer<typeof AddUnitMembersBody>;

/** 07.22 (R10): one outcome per requested person, so a partial failure can be shown. */
export const AddUnitMemberOutcome = z.object({
  userId: Id,
  ok: z.boolean(),
  /** Short machine code when `ok` is false (`already_member`, `forbidden`, …). */
  code: z.string().max(40).optional(),
});
export type AddUnitMemberOutcome = z.infer<typeof AddUnitMemberOutcome>;

export const AddUnitMembersResult = z.object({ results: z.array(AddUnitMemberOutcome) });
export type AddUnitMembersResult = z.infer<typeof AddUnitMembersResult>;

export const UpdateUnitMemberRequest = z.object({ role: UnitRole });
export type UpdateUnitMemberRequest = z.infer<typeof UpdateUnitMemberRequest>;

export const UnitMemberParams = z.object({ id: Id, userId: Id });
export type UnitMemberParams = z.infer<typeof UnitMemberParams>;

// ---------------------------------------------------------------- explicit rules (ORG-03, D-02)

export const PermissionRule = z.object({
  id: Id,
  /** null = the whole organization; otherwise the unit subtree. */
  scopeUnitId: Id.nullable(),
  subjectKind: RuleSubjectKind,
  /** Role name, user id or agent id; null for `everyone`. */
  subjectId: z.string().nullable(),
  /** Exact permission or `prefix.*`. */
  permission: z.string(),
  tool: z.string().nullable(),
  /** Memory rules only: the folder (`hr/`) the rule is limited to; null = the whole scope (Phase 07.2, D-04). */
  pathPrefix: z.string().nullable().default(null),
  effect: RuleEffect,
  createdBy: Id.nullable(),
  createdAt: IsoDateTime,
});
export type PermissionRule = z.infer<typeof PermissionRule>;

export const PermissionRuleList = z.object({ rules: z.array(PermissionRule) });
export type PermissionRuleList = z.infer<typeof PermissionRuleList>;

/**
 * Tool-layer name: a Work Zone tool such as `Bash` or `mcp__github:create_pr`, or a bot tool (an MCP tool
 * `<safeServerName>__<tool>` or a plugin tool) for `bot.tool.use`.
 */
export const RuleTool = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.:-]+$/);

/**
 * The permissions a tool-layer rule refines: Work Zone approvals and bot tool use (Phase 3.1, so an admin can
 * deny one MCP or plugin tool to a role, unit or user), and agent-to-agent consults (Phase 07.7, ADR-0027: the tool is
 * the target bot, `agent:<uuid>`, so a rule allows or denies consulting one bot).
 */
const TOOL_PERMISSIONS: readonly Permission[] = ["work_session.approve", "bot.tool.use", "agent.message"];

/** The permissions a folder rule refines: memory files (Phase 07.2, D-04). */
const PATH_PERMISSIONS: readonly Permission[] = ["memory.read", "memory.write", "memory.promote"];

export const CreatePermissionRuleRequest = z
  .object({
    scopeUnitId: Id.nullable().default(null),
    subjectKind: RuleSubjectKind,
    subjectId: z.string().max(64).nullable().default(null),
    permission: PermissionPattern,
    tool: RuleTool.nullable().default(null),
    /** A folder (`hr/`, case-insensitive, segment boundary) for memory permissions; null = the whole scope. */
    pathPrefix: MemoryFolder.nullable().default(null),
    effect: RuleEffect,
  })
  .superRefine((r, ctx) => {
    const subjectOk =
      r.subjectKind === "everyone"
        ? r.subjectId === null
        : r.subjectKind === "role"
          ? OrgRole.safeParse(r.subjectId).success
          : Id.safeParse(r.subjectId).success;
    if (!subjectOk) {
      const expected = { everyone: "null", role: "a role", user: "a user id", agent: "an agent id" };
      ctx.addIssue({
        code: "custom",
        path: ["subjectId"],
        message: `must be ${expected[r.subjectKind]} for subject kind ${r.subjectKind}`,
      });
    }
    // Admin- and runtime-surface permissions are never granted by an allow rule (deny is always fine).
    if (r.effect === "allow" && NON_DELEGABLE_PERMISSIONS.some((p) => permissionMatches(r.permission, p))) {
      ctx.addIssue({
        code: "custom",
        path: ["permission"],
        message: "this permission cannot be granted by an allow rule",
      });
    }
    // 07.19 WR-09: an organization-wide grain is never allowed for a unit (the resolver would ignore it anyway).
    if (
      r.effect === "allow" &&
      r.scopeUnitId !== null &&
      ORG_SCOPE_ONLY_ALLOWS.some((p) => p === r.permission)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["scopeUnitId"],
        message: "this permission can only be granted for the whole organization",
      });
    }
    if (r.tool !== null && !TOOL_PERMISSIONS.some((p) => permissionMatches(r.permission, p))) {
      ctx.addIssue({
        code: "custom",
        path: ["tool"],
        message: `a tool applies only to ${TOOL_PERMISSIONS.join(", ")}`,
      });
    }
    // Phase 07.7 (D-04, P-04): per-target consult rules. An `agent.message` tool names exactly one bot as
    // `agent:<lowercase uuid>`, and an `agent:` tool never refines another permission.
    const onAgentMessage = permissionMatches(r.permission, "agent.message");
    if (r.tool !== null && onAgentMessage && !AGENT_TOOL_PATTERN.test(r.tool)) {
      ctx.addIssue({
        code: "custom",
        path: ["tool"],
        message: "an agent.message tool must be agent:<agent id>",
      });
    }
    if (r.tool !== null && !onAgentMessage && r.tool.toLowerCase().startsWith("agent:")) {
      ctx.addIssue({
        code: "custom",
        path: ["tool"],
        message: "an agent: tool applies only to agent.message",
      });
    }
    // Mirrors the tool refinement: a folder only ever narrows a memory rule.
    if (r.pathPrefix !== null && !PATH_PERMISSIONS.some((p) => permissionMatches(r.permission, p))) {
      ctx.addIssue({
        code: "custom",
        path: ["pathPrefix"],
        message: `a folder applies only to ${PATH_PERMISSIONS.join(", ")}`,
      });
    }
  });
export type CreatePermissionRuleRequest = z.infer<typeof CreatePermissionRuleRequest>;
