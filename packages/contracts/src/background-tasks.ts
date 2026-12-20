import { z } from "zod";
import {
  BackgroundHash,
  BackgroundVersion,
  BoundedAssessment,
  backgroundText,
  CheckedReference,
  CriterionView,
  distinctBackgroundItems,
  EvidenceConversationKind,
  EvidenceView,
} from "./background";
import { BotTaskOutcome, BotTaskStatus } from "./bot-tasks";
import { Id, IsoDateTime } from "./common";

/** An envelope contains no assignment or authority. The admitted cell obtains fresh facts once, in its lane. */
export const PrivateTurns = z
  .strictObject({ version: z.literal(1), connectionId: z.uuid(), helpers: z.boolean(), reviews: z.boolean() })
  .refine((c) => c.helpers || c.reviews);
export type PrivateTurns = z.infer<typeof PrivateTurns>;
const PrivateCall = { eventId: z.uuid(), agentId: z.uuid(), connectionId: z.uuid(), laneId: z.uuid() };
const Envelope = { ...PrivateCall, seq: z.int().positive(), organizationId: z.uuid(), cellId: z.uuid() };
export const AgentHelperEvent = z.strictObject({ ...Envelope, type: z.literal("agent.helper.v1") });
export type AgentHelperEvent = z.infer<typeof AgentHelperEvent>;
export const AgentBackgroundEvent = z.strictObject({ ...Envelope, type: z.literal("agent.background.v1") });
export type AgentBackgroundEvent = z.infer<typeof AgentBackgroundEvent>;
export const PrivateEvent = z.discriminatedUnion("type", [AgentHelperEvent, AgentBackgroundEvent]);
export type PrivateEvent = z.infer<typeof PrivateEvent>;
export const AgentChannelPrivateAdmit = z.strictObject(PrivateCall);
export type AgentChannelPrivateAdmit = z.infer<typeof AgentChannelPrivateAdmit>;

export const BACKGROUND_TOOLS = [
  "ocw_mission_propose",
  "ocw_mission_progress",
  "ocw_subagent_launch",
  "ocw_subagent_list",
  "ocw_subagent_send",
  "ocw_subagent_stop",
  "ocw_subagent_result",
] as const;
export type BackgroundTool = (typeof BACKGROUND_TOOLS)[number];
export const HelperName = backgroundText(40).refine(
  (s) => /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._'-]*$/u.test(s),
  "Use a short plain-text name.",
);
export const HelperStatus = z.enum([
  "queued",
  "running",
  "waiting",
  "approval",
  "complete",
  "unresolved",
  "interrupted",
  "expired",
  "stopped",
]);
export type HelperStatus = z.infer<typeof HelperStatus>;
export const HelperClaim = z.strictObject({
  text: backgroundText(500),
  references: z.array(CheckedReference).min(1).max(5),
});
export type HelperClaim = z.infer<typeof HelperClaim>;
export const HelperResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("complete"), claims: z.array(HelperClaim).min(1).max(8) }),
  z.strictObject({ status: z.literal("unresolved"), claims: z.array(HelperClaim).max(8) }),
]);
export type HelperResult = z.infer<typeof HelperResult>;
export const MissionPlan = z.strictObject({
  objective: backgroundText(200),
  criteria: z
    .array(z.strictObject({ id: Id, label: backgroundText(200) }))
    .min(3)
    .max(5)
    .refine(distinctBackgroundItems, "Each criterion needs a distinct label and ID."),
  steps: z.array(backgroundText(500)).min(1).max(12),
  assumptions: z.array(backgroundText(500)).max(8),
});
export type MissionPlan = z.infer<typeof MissionPlan>;
/** Only a controlling requester event may receive the agreed plan. */
export const TurnMission = z.strictObject({
  plan: MissionPlan,
  version: BackgroundVersion,
  step: z.int().min(1).max(12),
  met: z.array(Id).max(5),
});
export type TurnMission = z.infer<typeof TurnMission>;
const Origin = { agentId: Id, eventId: Id };
const Command = { ...Origin, requestId: Id };
export const AgentChannelMissionPropose = z.strictObject({ ...Command, plan: MissionPlan });
export type AgentChannelMissionPropose = z.infer<typeof AgentChannelMissionPropose>;
export const MissionProgress = z.strictObject({
  expectedVersion: BackgroundVersion,
  step: z.int().min(1).max(12),
  criterionId: Id,
  references: z.array(CheckedReference).min(1).max(5),
});
export type MissionProgress = z.infer<typeof MissionProgress>;
export const AgentChannelMissionProgress = MissionProgress.extend(Command);
export type AgentChannelMissionProgress = z.infer<typeof AgentChannelMissionProgress>;
export const AgentChannelSubagentLaunch = z.strictObject({
  ...Command,
  name: HelperName,
  assignment: backgroundText(500),
  references: z.array(CheckedReference).max(5).optional(),
});
export type AgentChannelSubagentLaunch = z.infer<typeof AgentChannelSubagentLaunch>;
export const AgentChannelSubagentList = z.strictObject(Origin);
export type AgentChannelSubagentList = z.infer<typeof AgentChannelSubagentList>;
export const AgentChannelSubagentSend = z.strictObject({
  ...Command,
  helperId: Id,
  text: backgroundText(500),
});
export type AgentChannelSubagentSend = z.infer<typeof AgentChannelSubagentSend>;
export const AgentChannelSubagentStop = z.strictObject({ ...Command, helperId: Id });
export type AgentChannelSubagentStop = z.infer<typeof AgentChannelSubagentStop>;
export const AgentChannelSubagentResult = z.discriminatedUnion("status", [
  HelperResult.options[0].extend(Origin),
  HelperResult.options[1].extend(Origin),
]);
export type AgentChannelSubagentResult = z.infer<typeof AgentChannelSubagentResult>;
export const BackgroundDenial = z.enum([
  "not_in_turn",
  "unsupported",
  "conflict",
  "busy",
  "limit",
  "name_conflict",
  "stopped",
  "invalid_evidence",
  "source_unavailable",
  "interrupted",
  "not_approved",
  "invalid_request",
]);
export type BackgroundDenial = z.infer<typeof BackgroundDenial>;
export const BACKGROUND_SENTENCES: Readonly<Record<BackgroundDenial, string>> = {
  not_in_turn: "This action is unavailable on this turn.",
  unsupported: "This cell does not support private work.",
  conflict: "This changed while you were reviewing it.",
  busy: "Another task is using this thread.",
  limit: "This task has reached its limit.",
  name_conflict: "This task already has a helper with that name.",
  stopped: "This task has stopped.",
  invalid_evidence: "The evidence could not be verified.",
  source_unavailable: "Source unavailable",
  interrupted: "This check was interrupted.",
  not_approved: "This action still needs approval.",
  invalid_request: "Check the request and try again.",
};
const denied = z.strictObject({ ok: z.literal(false), code: BackgroundDenial });
const reply = <S extends z.ZodRawShape>(s: S) =>
  z.discriminatedUnion("ok", [denied, z.strictObject({ ok: z.literal(true), ...s })]);
const replyHelper = { helperId: Id, status: HelperStatus };
export const AgentChannelMissionProposeResponse = reply({ missionId: Id, version: BackgroundVersion });
export const AgentChannelMissionProgressResponse = reply({
  version: BackgroundVersion,
  met: z.int().min(0).max(5),
});
export const AgentChannelSubagentLaunchResponse = reply(replyHelper);
export const AgentChannelSubagentListResponse = reply({
  items: z
    .array(z.strictObject({ ...replyHelper, name: HelperName, claims: z.array(HelperClaim).max(8) }))
    .max(5),
});
export const AgentChannelSubagentSendResponse = reply(replyHelper);
export const AgentChannelSubagentStopResponse = reply(replyHelper);
export const AgentChannelSubagentResultResponse = reply({ status: HelperStatus });
export const AgentChannelBackgroundResult = z.strictObject({ ...PrivateCall, assessment: BoundedAssessment });
export type AgentChannelBackgroundResult = z.infer<typeof AgentChannelBackgroundResult>;
export const AgentChannelBackgroundResultResponse = reply({});

export const MissionCreate = z.strictObject({
  requestId: Id,
  plan: MissionPlan,
  conversationId: Id,
  rootMessageId: Id.nullable(),
});
export type MissionCreate = z.infer<typeof MissionCreate>;
export const MissionEdit = z.strictObject({
  requestId: Id,
  plan: MissionPlan,
  expectedVersion: BackgroundVersion,
});
export type MissionEdit = z.infer<typeof MissionEdit>;
export const MissionDecision = z.strictObject({
  requestId: Id,
  expectedVersion: BackgroundVersion,
  actionHash: BackgroundHash,
  action: z.enum(["accept", "decline"]),
});
export type MissionDecision = z.infer<typeof MissionDecision>;
export const MissionRevision = z.strictObject({
  revision: BackgroundVersion,
  plan: MissionPlan,
  actionHash: BackgroundHash,
  maxTurns: z.int().positive(),
  maxHours: z.int().positive(),
});
export type MissionRevision = z.infer<typeof MissionRevision>;
export const MissionView = MissionRevision.extend({
  agentName: backgroundText(200),
  requester: z.boolean(),
  conversationKind: EvidenceConversationKind,
  occupied: z.boolean(),
  taskMessageId: Id.nullable(),
  finishedAt: IsoDateTime.nullable(),
  id: Id,
  agentId: Id,
  conversationId: Id,
  rootMessageId: Id.nullable(),
  audience: backgroundText(200),
  version: BackgroundVersion,
  status: z.enum(["draft", "declined", "accepted"]),
  canDecide: z.boolean(),
  step: z.int().min(1).max(12),
  taskId: Id.nullable(),
  taskStatus: BotTaskStatus.nullable(),
  outcome: BotTaskOutcome.nullable(),
  startedAt: IsoDateTime.nullable(),
  deadline: IsoDateTime.nullable(),
  remainingTurns: z.int().nonnegative(),
  criteria: z.array(CriterionView).min(3).max(5),
});
export type MissionView = z.infer<typeof MissionView>;
export const MissionList = z.strictObject({ items: z.array(MissionView).max(50), nextCursor: Id.nullable() });
export type MissionList = z.infer<typeof MissionList>;
export const HelperView = z.strictObject({
  id: Id,
  slot: z.int().min(1).max(5),
  name: HelperName,
  status: HelperStatus,
  assignment: backgroundText(500).nullable(),
  updatedAt: IsoDateTime,
  canStop: z.boolean(),
  approvalId: Id.nullable(),
  claims: z
    .array(z.strictObject({ text: backgroundText(500).nullable(), evidence: z.array(EvidenceView).max(5) }))
    .max(8),
});
export type HelperView = z.infer<typeof HelperView>;
export const BackgroundTaskView = z.strictObject({
  conversationId: Id,
  taskId: Id,
  mission: MissionView.nullable(),
  helpers: z.array(HelperView).max(5),
  unavailable: BackgroundDenial.nullable(),
});
export type BackgroundTaskView = z.infer<typeof BackgroundTaskView>;
export const HelperStopRequest = z.strictObject({ requestId: Id });
export type HelperStopRequest = z.infer<typeof HelperStopRequest>;
