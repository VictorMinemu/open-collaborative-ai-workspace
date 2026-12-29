import { z } from "zod";
import { Id } from "./common";
import {
  WorkProjectCreationError,
  WorkProjectCreationRequest,
  WorkProjectCreationTarget,
} from "./work-projects";

export const AGENT_CHANNEL_WORK_PROJECT_PATHS = {
  targets: "/work-projects/targets",
  create: "/work-projects/create",
  update: "/work-projects/update",
} as const;
export const WORK_PROJECT_DAILY_LIMITS = { create: 10, update: 20 } as const;
export const WORK_PROJECT_TOOL_REFUSAL_CODES = [
  "not_in_turn",
  "not_owner_turn",
  "outside_content",
  "daily_limit",
  "cap_reached",
  "not_allowed",
  "parent_invalid",
  "unit_not_found",
  "name_taken",
  "device_not_found",
  "device_not_usable",
  "device_offline",
  "device_not_accepting",
  "clone_unsupported",
  "clone_url_invalid",
  "clone_host_not_allowed",
  "clone_address_refused",
  "too_many_pending",
  "invalid_prompt",
] as const;
const refusal = z.strictObject({ refused: z.enum(WORK_PROJECT_TOOL_REFUSAL_CODES) });
const identity = { agentId: Id, eventId: Id };
const named = z.strictObject({ id: Id, name: z.string().min(1).max(200) });
export const AgentChannelWorkProjectTargets = z.strictObject(identity);
export type AgentChannelWorkProjectTargets = z.infer<typeof AgentChannelWorkProjectTargets>;
/**
 * OCW-006: why a device the person may use (`device.use`, not revoked) is not a creation target, in a fixed code the
 * cell turns into one sentence. A device the person may not use is never named. `not_your_computer`: another person's
 * desktop (projects are created only on servers or the person's own computer); `offline`; `update_needed`: its runtime
 * does not announce project creation; `no_projects_folder`: no managed projects folder is set up on it;
 * `creation_off`: its owner switched project creation off.
 */
export const WORK_PROJECT_GAP_REASONS = [
  "not_your_computer",
  "offline",
  "update_needed",
  "no_projects_folder",
  "creation_off",
] as const;
export const WORK_PROJECT_GAPS_MAX = 20;
export const WorkProjectCreationGap = z.strictObject({
  name: WorkProjectCreationTarget.shape.name,
  hostKind: WorkProjectCreationTarget.shape.hostKind,
  reason: z.enum(WORK_PROJECT_GAP_REASONS),
});
export type WorkProjectCreationGap = z.infer<typeof WorkProjectCreationGap>;
/** An agent never chooses a folder that already exists (ADR-0128): what it reads and proposes says nothing of it. */
const AgentCreationTarget = WorkProjectCreationTarget.omit({ folders: true });
export const AgentChannelWorkProjectTargetsResponse = z.union([
  refusal,
  z.strictObject({
    teams: z.array(named),
    devices: z.array(AgentCreationTarget),
    unavailable: z.array(WorkProjectCreationGap).max(WORK_PROJECT_GAPS_MAX).optional(),
  }),
]);
export type AgentChannelWorkProjectTargetsResponse = z.infer<typeof AgentChannelWorkProjectTargetsResponse>;
export const AgentChannelWorkProjectCreate = z
  .strictObject({
    ...identity,
    name: WorkProjectCreationRequest.shape.name,
    teamUnitId: Id,
    deviceId: Id,
    gitUrl: z.string().max(2048).optional(),
    firstPrompt: z.string().trim().min(1).max(4000).optional(),
    extraTeamUnitIds: z.array(Id).max(5).optional(),
  })
  .refine((p) => {
    const all = [p.teamUnitId, ...(p.extraTeamUnitIds ?? [])];
    return new Set(all).size === all.length;
  });
export type AgentChannelWorkProjectCreate = z.infer<typeof AgentChannelWorkProjectCreate>;
export const AgentChannelWorkProjectUpdate = z.discriminatedUnion("action", [
  z.strictObject({ ...identity, projectUnitId: Id, action: z.literal("link_folder"), folderProjectId: Id }),
  z.strictObject({ ...identity, projectUnitId: Id, action: z.literal("assign_team"), teamUnitId: Id }),
]);
export type AgentChannelWorkProjectUpdate = z.infer<typeof AgentChannelWorkProjectUpdate>;
export const AgentChannelWorkProjectResponse = z.union([
  refusal,
  z.strictObject({ approvalId: Id, created: z.boolean() }),
]);
export type AgentChannelWorkProjectResponse = z.infer<typeof AgentChannelWorkProjectResponse>;

export const WorkProjectCreationPartial = z.strictObject({
  teamsNotAdded: z.array(named).max(5),
  sessionFailed: z.boolean(),
  /** Why the first session did not start, as a refusal code; absent when nothing recorded it. */
  sessionError: z.string().max(64).optional(),
});
export type WorkProjectCreationPartial = z.infer<typeof WorkProjectCreationPartial>;
export const WorkProjectCardView = z.strictObject({
  name: WorkProjectCreationRequest.shape.name,
  team: named,
  device: AgentCreationTarget,
  extraTeams: z.array(named).max(5),
  gitHost: z.string().max(253).nullable(),
  firstPrompt: z.string().max(4000).nullable(),
  state: z.enum(["pending", "creating", "created", "failed", "cancelled", "expired"]),
  creationId: Id.nullable(),
  unitId: Id.nullable(),
  folderId: Id.nullable(),
  firstSessionId: Id.nullable(),
  error: WorkProjectCreationError.nullable(),
  partial: WorkProjectCreationPartial.nullable(),
});
export type WorkProjectCardView = z.infer<typeof WorkProjectCardView>;
export const WorkProjectUpdateCardView = z.strictObject({
  project: named,
  target: named,
  action: z.enum(["link_folder", "assign_team"]),
  state: z.enum(["pending", "done", "failed", "cancelled", "expired"]),
});
export type WorkProjectUpdateCardView = z.infer<typeof WorkProjectUpdateCardView>;
