import { z } from "zod";
import { Id, IsoDateTime } from "./common";

/** ADR-0067. A duration never changes the identity of the approved call. */
export const ApprovalScope = z.enum(["once", "task", "hour", "always"]);
export type ApprovalScope = z.infer<typeof ApprovalScope>;
export const ReusableScope = ApprovalScope.exclude(["once"]);
export type ReusableScope = z.infer<typeof ReusableScope>;
export const ReusableScopes = z.array(ReusableScope).max(3).refine(distinct, "Choose each duration once");
export const APPROVAL_SCOPE_LABELS = {
  once: "Once",
  task: "This task",
  hour: "For 1 hour",
  always: "Always",
} as const satisfies Record<ApprovalScope, string>;

function distinct(values: readonly string[]): boolean {
  return values.length === new Set(values).size;
}

/** Trusted attribution on a platform card. Never taken from an agent tool's arguments. */
export const ApprovalSubagent = z.strictObject({
  id: Id,
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u),
});
export type ApprovalSubagent = z.infer<typeof ApprovalSubagent>;

/** Only exact logical connector tools. The server also checks the live catalog and policy. */
export const NamedApprovalTool = z
  .string()
  .max(128)
  .regex(/^m[0-9a-f]{8}__[a-zA-Z0-9_.:-]+$/);
export const PreapprovedTools = z.array(NamedApprovalTool).max(20).refine(distinct, "Choose each tool once");
export type PreapprovedTools = z.infer<typeof PreapprovedTools>;
export const ScheduledToolChoices = z.strictObject({
  tools: z.array(z.strictObject({ tool: NamedApprovalTool, connector: z.string().max(200) })).max(200),
});
export type ScheduledToolChoices = z.infer<typeof ScheduledToolChoices>;

export const ConnectorPreference = z.enum(["default", "ask", "allow"]);
export type ConnectorPreference = z.infer<typeof ConnectorPreference>;
export const ConnectorApprovalSetting = z.strictObject({
  tool: NamedApprovalTool,
  preference: ConnectorPreference,
  asksByDefault: z.boolean(),
  locked: z.boolean(),
  mayAllow: z.boolean(),
  version: z.number().int().nonnegative(),
});
export type ConnectorApprovalSetting = z.infer<typeof ConnectorApprovalSetting>;
export const SetConnectorApproval = ConnectorApprovalSetting.pick({
  tool: true,
  preference: true,
  version: true,
});
export type SetConnectorApproval = z.infer<typeof SetConnectorApproval>;

export const RememberedApproval = z.strictObject({
  id: Id,
  approvalId: Id,
  agentId: Id,
  tool: NamedApprovalTool,
  scope: ReusableScope,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime.nullable(),
});
export type RememberedApproval = z.infer<typeof RememberedApproval>;
export const RememberedApprovals = z.strictObject({ items: z.array(RememberedApproval) });

export const AgentReactionSignal = z.strictObject({
  messageId: Id,
  direction: z.enum(["up", "down"]),
  reactedAt: IsoDateTime,
});
export type AgentReactionSignal = z.infer<typeof AgentReactionSignal>;
export const AgentChannelReact = z.strictObject({
  eventId: Id,
  agentId: Id,
  emoji: z.enum(["👍", "👎", "✅", "🙏", "❤️", "👀", "🎉"]),
});
export type AgentChannelReact = z.infer<typeof AgentChannelReact>;
export const AgentChannelReactResponse = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(["not_in_turn", "not_allowed", "tainted", "cap_reached"]),
  }),
]);
export type AgentChannelReactResponse = z.infer<typeof AgentChannelReactResponse>;

export const ApprovalActionType = z.enum([
  "send",
  "delete",
  "share",
  "publish",
  "payment",
  "permission",
  "secret",
  "memory",
  "unrestricted",
  "work_zone",
  "read",
  "write",
  "other",
]);
export type ApprovalActionType = z.infer<typeof ApprovalActionType>;
export const APPROVAL_ACTION_LABELS = {
  send: "Send messages",
  delete: "Delete items",
  share: "Share files or records",
  publish: "Publish updates",
  payment: "Make payments",
  permission: "Change access",
  secret: "Use credentials",
  memory: "Update shared memory",
  unrestricted: "Use unrestricted access",
  work_zone: "Start Work Zone",
  read: "Look up information",
  write: "Update records",
  other: "Other actions",
} as const satisfies Record<ApprovalActionType, string>;

export const ShadowReason = z.enum(["excluded", "incidents", "external_feedback", "eligible"]);
export type ShadowReason = z.infer<typeof ShadowReason>;
export const ShadowPrediction = z.strictObject({ wouldApprove: z.boolean(), reason: ShadowReason });
export type ShadowPrediction = z.infer<typeof ShadowPrediction>;
export const ApprovalFeedback = z.strictObject({
  kind: z.enum(["edited", "undone"]),
  actionHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ApprovalFeedback = z.infer<typeof ApprovalFeedback>;

const count = z.number().int().nonnegative();
export const ApprovalCounts = z.strictObject({
  approved: count,
  rejected: count,
  edited: count,
  failed: count,
  undone: count,
  positive: count,
  negative: count,
  averageDecisionMs: count,
  predicted: count,
});
export type ApprovalCounts = z.infer<typeof ApprovalCounts>;
export const ApprovalReliability = z.strictObject({
  items: z.array(
    ApprovalCounts.extend({
      action: ApprovalActionType,
      cases: count,
      good: count,
      lowerBound: z.number().min(0).max(1),
      recommend: z.boolean(),
      /** A historical explanation for this owner, never a decision on a current action. */
      advisoryReason: ShadowReason.extract(["incidents", "external_feedback"]).optional(),
    }),
  ),
  daysLeft: count.max(14),
});
export type ApprovalReliability = z.infer<typeof ApprovalReliability>;
export const ApprovalGroup = z.enum(["action", "tool", "bot", "work_zone"]);
export type ApprovalGroup = z.infer<typeof ApprovalGroup>;
export const ApprovalStatistics = z.strictObject({
  daysLeft: count.max(14),
  items: z.array(
    ApprovalCounts.extend({
      group: ApprovalGroup,
      label: z.string().min(1).max(200),
      agentId: Id.optional(),
    }),
  ),
});
export type ApprovalStatistics = z.infer<typeof ApprovalStatistics>;

/** A PushSubscription is a device credential. The API never returns it after enrollment. */
const publicKey = z.string().regex(/^B[A-Za-z0-9_-]{86}$/);
export const ApprovalPushStatus = z.strictObject({ enabled: z.boolean(), publicKey });
export type ApprovalPushStatus = z.infer<typeof ApprovalPushStatus>;
export const ApprovalPushRegistration = z.strictObject({
  endpoint: z.string().max(2048).url(),
  keys: z.strictObject({ p256dh: publicKey, auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }),
});
export type ApprovalPushRegistration = z.infer<typeof ApprovalPushRegistration>;
export const ApprovalPushPayload = z.strictObject({ noticeId: Id, waiting: z.boolean() });
export type ApprovalPushPayload = z.infer<typeof ApprovalPushPayload>;
