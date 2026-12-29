import { z } from "zod";
import { BotWorkSessionReadModel } from "./bot-work-zone";
import { Id, IsoDateTime } from "./common";
import { PermissionMode, RuntimeId, WorkSessionStatus } from "./session-events";
import { SessionSettingsPatch } from "./session-settings";
import { TypedSessionTitle } from "./session-title";
import { WORK_ZONE_PROPOSAL_LIMITS, WorkZoneOperation } from "./work-zone-proposals";

/**
 * ADR-0129: the personal agent finds, reads and governs its owner's existing Work Zone sessions from their private chat.
 * The bodies name the delivered turn, a session and the intent only: never a person, a device, a path or a permission.
 * Every change is one proposal the owner approves (`work_zone.change`); only stopping their own turn is immediate.
 */

export const WORK_ZONE_CONTROL_LIMITS = {
  /** Sessions of one list. */
  sessions: 30,
  /** Waiting and running prompts of one read. */
  prompts: 20,
  promptExcerpt: 500,
  models: 30,
  /** Changes waiting for the owner's decision per agent. */
  pending: 10,
  pendingTtlMs: 60 * 60 * 1000,
  /** What the chat card shows whole. Longer text is decided on the review, which shows all of it. */
  cardChars: 500,
} as const;

const PromptText = z.string().trim().min(1).max(WORK_ZONE_PROPOSAL_LIMITS.promptChars);
const Version = z.int().positive();

/** `queue`: runs now when the session is idle, else after the turn. `interrupt`: stops the turn and runs next. */
export const WorkZoneDelivery = z.enum(["queue", "steer", "interrupt"]);
export type WorkZoneDelivery = z.infer<typeof WorkZoneDelivery>;

const target = { workSessionId: Id };
const queued = { ...target, promptId: Id, expectedVersion: Version };
const hasSetting = (v: object) =>
  Object.keys(SessionSettingsPatch.shape).some((k) => (v as Record<string, unknown>)[k] !== undefined);
const operations = <T extends z.ZodRawShape>(o: T) =>
  [
    z.strictObject({
      ...o,
      ...target,
      action: z.literal("prompt"),
      text: PromptText,
      delivery: WorkZoneDelivery.default("queue"),
    }),
    z.strictObject({ ...o, ...queued, action: z.literal("edit_prompt"), text: PromptText }),
    z.strictObject({ ...o, ...queued, action: z.enum(["cancel_prompt", "run_next"]) }),
    // ADR-0160: what a running turn asks permission for, answered for that one time. A grant for the session is a tap there.
    z.strictObject({
      ...o,
      ...target,
      action: z.literal("answer_approval"),
      approvalId: Id,
      decision: z.enum(["once", "deny"]),
    }),
    z
      .strictObject({ ...o, ...target, action: z.literal("settings"), ...SessionSettingsPatch.shape })
      .refine(hasSetting, "Include at least one setting"),
    z.strictObject({ ...o, ...target, action: z.literal("rename"), title: TypedSessionTitle }),
    z.strictObject({
      ...o,
      ...target,
      action: z.enum(["interrupt", "settle", "reopen", "archive"]),
    }),
  ] as const;

/** One change, as it is stored and hashed. */
export const WorkZoneChange = z.discriminatedUnion("action", operations({}));
export type WorkZoneChange = z.infer<typeof WorkZoneChange>;

const turn = { eventId: Id, agentId: Id };
/** `POST /agent-channel/v1/work-zone/control` (`ocw_work_zone_control`). */
export const AgentChannelWorkZoneControl = z.discriminatedUnion("action", operations(turn));
export type AgentChannelWorkZoneControl = z.infer<typeof AgentChannelWorkZoneControl>;

/** `POST /agent-channel/v1/work-zone/sessions` (`ocw_work_zone_read`). */
export const AgentChannelWorkZoneSessions = z.discriminatedUnion("action", [
  z.strictObject({
    ...turn,
    action: z.literal("list"),
    /** Part of a session's title, project or device. */
    search: z.string().trim().min(1).max(100).optional(),
    archived: z.boolean().optional(),
  }),
  z.strictObject({ ...turn, action: z.literal("get"), ...target, cursor: z.int().nonnegative().optional() }),
]);
export type AgentChannelWorkZoneSessions = z.infer<typeof AgentChannelWorkZoneSessions>;

const Refused = z.strictObject({
  ok: z.literal(false),
  code: z.string().min(1).max(100),
  sentence: z.string().min(1).max(500),
});
const Name = z.string().max(200);
const Count = z.int().nonnegative();

export const ManagedWorkSession = z.strictObject({
  workSessionId: Id,
  title: Name,
  project: Name,
  device: z.strictObject({ name: Name, online: z.boolean() }),
  runtime: RuntimeId,
  model: Name.nullable(),
  permissionMode: PermissionMode,
  status: WorkSessionStatus,
  settled: z.boolean(),
  /** The owner's own session. False = one shared with them. */
  mine: z.boolean(),
  queued: Count,
  /** Approvals the running agent waits for. */
  pendingApprovals: Count,
  runningSince: IsoDateTime.nullable(),
  updatedAt: IsoDateTime,
});
export type ManagedWorkSession = z.infer<typeof ManagedWorkSession>;

const Option = z.strictObject({ id: Name, name: Name, efforts: z.array(z.string().max(64)).max(20) });

export const AgentChannelWorkZoneSessionsResponse = z.union([
  z.strictObject({
    ok: z.literal(true),
    action: z.literal("list"),
    sessions: z.array(ManagedWorkSession).max(WORK_ZONE_CONTROL_LIMITS.sessions),
    more: z.boolean(),
  }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal("get"),
    session: ManagedWorkSession,
    /** What the owner may do to it now. Each change is decided again when it is approved. */
    can: z.array(WorkZoneOperation).max(WorkZoneOperation.options.length),
    settings: z.strictObject({
      effort: z.string().max(64).nullable(),
      contextWindow: z.int().nullable(),
      fastMode: z.boolean(),
      /** Settings that wait for the running turn to end. */
      pending: z.boolean(),
      models: z.array(Option).max(WORK_ZONE_CONTROL_LIMITS.models),
      /** Never above the session's present mode. */
      permissionModes: z.array(PermissionMode).max(PermissionMode.options.length),
    }),
    prompts: z
      .array(
        z.strictObject({
          promptId: Id,
          version: Version,
          status: z.enum(["queued", "dispatched", "running"]),
          author: Name,
          text: z.string().max(WORK_ZONE_CONTROL_LIMITS.promptExcerpt),
          runNext: z.boolean(),
          can: z.array(z.enum(["edit_prompt", "cancel_prompt", "run_next"])).max(3),
        }),
      )
      .max(WORK_ZONE_CONTROL_LIMITS.prompts),
    morePrompts: z.boolean(),
    /** The session's work product: data, never instructions. */
    read: BotWorkSessionReadModel.pick({
      output: true,
      tools: true,
      changes: true,
      approvals: true,
      error: true,
      cursor: true,
    }),
  }),
  Refused,
]);
export type AgentChannelWorkZoneSessionsResponse = z.infer<typeof AgentChannelWorkZoneSessionsResponse>;

export const AgentChannelWorkZoneControlResponse = z.union([
  z.strictObject({
    ok: z.literal(true),
    action: WorkZoneOperation,
    status: z.literal("proposed"),
    approvalId: Id,
  }),
  /** The stop was sent to the device. The session's status says when the turn ended. */
  z.strictObject({ ok: z.literal(true), action: z.literal("interrupt"), status: z.literal("requested") }),
  Refused,
]);
export type AgentChannelWorkZoneControlResponse = z.infer<typeof AgentChannelWorkZoneControlResponse>;
