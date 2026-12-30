import { z } from "zod";
import {
  AppReviewChange,
  AUTOMATION_LIMITS,
  AutomationWatch,
  AutomationWatchSettings,
  BotWorkSessionReadModel,
  REMINDER_NOTE_MAX,
  ReminderBoardDateSchedule,
  ReminderCronSchedule,
  ReminderOnceSchedule,
  WorkSessionStatus,
  WorkZonePermissionMode,
  WorkZoneRuntimeId,
} from "./agent-channel-protocol.js";

// The standalone cell mirrors the Agent Channel API. Never accept identity or permission fields from a model.
const uuid = z.uuid();
const instant = z.iso.datetime({ offset: true });
const version = z.int().positive();
const origin = { eventId: uuid, agentId: uuid };
const refused = z.strictObject({
  ok: z.literal(false),
  code: z.string().min(1).max(100),
  sentence: z.string().min(1).max(500),
});
const cron = ReminderCronSchedule.strict();
const schedule = z.union([cron, ReminderOnceSchedule, ReminderBoardDateSchedule]);
const edited = {
  name: z.string().trim().min(1).max(AUTOMATION_LIMITS.nameMax).optional(),
  instructions: z.string().trim().min(1).max(AUTOMATION_LIMITS.instructionsMax).optional(),
  reminderNote: z.string().trim().max(REMINDER_NOTE_MAX).optional(),
  when: schedule.optional(),
  maxRunsPerDay: z.int().min(1).max(AUTOMATION_LIMITS.maxRunsPerDayCeiling).optional(),
  watch: AutomationWatchSettings.refine(
    (v) => Object.values(v).some((x) => x !== undefined),
    "Include at least one watch setting",
  ).optional(),
  appReview: AppReviewChange.optional(),
};
const change = { automationId: uuid, expectedVersion: version };
const before = uuid.optional();
const command = z.enum(["pause", "resume", "run"]);

// Providers expect an object at the root of a tool schema. At execution each action has its own closed shape.
export const managementParameters = z.strictObject({
  action: z.enum(["list", "get", "runs", "preview", "update", ...command.options]),
  before,
  automationId: uuid.optional(),
  expectedVersion: version.optional(),
  ...edited,
});
export const managementInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), before }),
  z.strictObject({ action: z.literal("get"), automationId: uuid }),
  z.strictObject({ action: z.literal("runs"), automationId: uuid, before }),
  z.strictObject({ action: z.literal("preview"), when: cron }),
  z
    .strictObject({ action: z.literal("update"), ...change, ...edited })
    .refine(({ name, instructions, reminderNote, when, maxRunsPerDay, watch, appReview }) =>
      [name, instructions, reminderNote, when, maxRunsPerDay, watch, appReview].some(
        (value) => value !== undefined,
      ),
    ),
  z.strictObject({ action: command, ...change }),
]);
export type AgentChannelAutomationManage = z.infer<typeof managementInput> & {
  eventId: string;
  agentId: string;
};
export const AgentChannelWorkStatus = z.strictObject(origin);
export type AgentChannelWorkStatus = z.infer<typeof AgentChannelWorkStatus>;

const item = z.strictObject({
  automationId: uuid,
  name: edited.name.unwrap(),
  status: z.enum(["active", "paused", "needs_attention"]),
  version,
  when: schedule,
  nextRunAt: instant.nullable(),
  endedAt: instant.nullable(),
  actionKind: z.enum(["agent_turn", "reminder"]),
});
const run = z.strictObject({
  id: uuid,
  trigger: z.enum(["schedule", "webhook", "mail", "manual"]),
  status: z.enum(["queued", "delivered", "answered", "skipped", "failed", "no_reply"]),
  reason: z
    .enum([
      "connection_lost",
      "managed_connection_lost",
      "source_unavailable",
      "budget_exhausted",
      "timed_out",
      "outcome_unknown",
      "agent_not_member",
      "target_not_postable",
      "agent_daily_limit",
      "runs_per_day",
      "hourly_cap",
      "agent_disabled",
      "run_as_not_allowed",
      "bot_not_readable",
      "missed",
      "paused",
      "no_reply",
      "delivery_failed",
      "nothing_new",
      "summary_skipped_limit",
      "summary_failed",
      "model_not_allowed",
      "board_not_readable",
    ])
    .nullable(),
  createdAt: instant,
  scheduledFor: instant.nullable(),
  answeredAt: instant.nullable(),
});
const ok = z.literal(true);
const nextCursor = uuid.nullable();
export const AgentChannelAutomationManageResponse = z.union([
  refused,
  z.strictObject({ ok, action: z.literal("list"), items: z.array(item).max(30), nextCursor }),
  z.strictObject({
    ok,
    action: z.literal("get"),
    item: item.extend({
      instructions: z.string().max(AUTOMATION_LIMITS.instructionsMax),
      reminderNote: edited.reminderNote.unwrap().nullable(),
      maxRunsPerDay: edited.maxRunsPerDay.unwrap(),
      preapprovedToolCount: z.int().nonnegative(),
      watch: AutomationWatch.nullable().optional(),
      appReview: z.looseObject({}).optional(),
    }),
  }),
  z.strictObject({ ok, action: z.literal("runs"), runs: z.array(run).max(30), nextCursor }),
  z.strictObject({ ok, action: z.literal("preview"), next: z.array(instant).min(1).max(3) }),
  z.strictObject({
    ok,
    action: z.enum(["update", ...command.options]),
    status: z.literal("proposed"),
    approvalId: uuid,
  }),
]);

const workVersion = version.max(2147483647);
const workCase = z.strictObject({
  id: uuid,
  version: workVersion,
  kind: z.enum(["notice", "request"]),
  direction: z.enum(["incoming", "outgoing"]),
  counterpartId: uuid,
  state: z.enum(["delivered", "requested", "accepted", "submitted", "alternative", "at_risk"]),
  nextActorId: uuid,
  dueAt: instant.nullable(),
});
const processRun = z.strictObject({
  id: uuid,
  definitionId: uuid,
  version: workVersion,
  status: z.enum(["active", "blocked", "recovery"]),
  nextActorIds: z.array(uuid).max(12),
  caseIds: z.array(uuid).max(12),
});
export const AgentChannelWorkStatusResponse = z.union([
  refused.extend({ sentence: z.string().min(1).max(300) }),
  z.strictObject({
    ok,
    cases: z.array(workCase).max(20),
    moreCases: z.boolean(),
    processes: z.array(processRun).max(10).nullable(),
    moreProcesses: z.boolean(),
  }),
]);

// ADR-0129: the owner's existing Work Zone sessions (contracts `work-zone-control.ts`).
const count = z.int().nonnegative();
const name = z.string().max(200);
const promptText = z.string().trim().min(1).max(50_000);
const sessionId = { workSessionId: uuid };
const queuedPrompt = { ...sessionId, promptId: uuid, expectedVersion: version };
const delivery = z.enum(["queue", "steer", "interrupt"]);
const settings = {
  model: z.string().trim().min(1).max(200).nullable().optional(),
  effort: z.string().trim().min(1).max(32).nullable().optional(),
  contextWindow: z.int().min(1000).max(10_000_000).nullable().optional(),
  fastMode: z.boolean().optional(),
  permissionMode: WorkZonePermissionMode.optional(),
};
// The API also refuses a title with a line break or a host path.
const title = z.string().trim().min(1).max(200);
const queueCommand = z.enum(["cancel_prompt", "run_next"]);
const sessionCommand = z.enum(["interrupt", "settle", "reopen", "archive"]);
const answer = z.enum(["once", "deny"]);
const operation = z.enum([
  "prompt",
  "interrupt",
  "edit_prompt",
  "cancel_prompt",
  "run_next",
  "answer_approval",
  "settings",
  "rename",
  "settle",
  "reopen",
  "archive",
]);

export const sessionsParameters = z.strictObject({
  action: z.enum(["list", "get"]),
  search: z.string().trim().min(1).max(100).optional(),
  archived: z.boolean().optional(),
  workSessionId: uuid.optional(),
  cursor: count.optional(),
});
export const sessionsInput = z.discriminatedUnion("action", [
  sessionsParameters.pick({ search: true, archived: true }).extend({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("get"), ...sessionId, cursor: count.optional() }),
]);

export const controlParameters = z.strictObject({
  action: operation,
  ...sessionId,
  text: promptText.optional(),
  delivery: delivery.optional(),
  promptId: uuid.optional(),
  expectedVersion: version.optional(),
  title: title.optional(),
  approvalId: uuid.optional(),
  decision: answer.optional(),
  ...settings,
});
export const controlInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("prompt"),
    ...sessionId,
    text: promptText,
    delivery: delivery.default("queue"),
  }),
  z.strictObject({ action: z.literal("edit_prompt"), ...queuedPrompt, text: promptText }),
  z.strictObject({ action: queueCommand, ...queuedPrompt }),
  z.strictObject({
    action: z.literal("answer_approval"),
    ...sessionId,
    approvalId: uuid,
    decision: answer,
  }),
  z
    .strictObject({ action: z.literal("settings"), ...sessionId, ...settings })
    .refine(
      ({ action: _action, workSessionId: _id, ...patch }) =>
        Object.values(patch).some((value) => value !== undefined),
      "Include at least one setting",
    ),
  z.strictObject({ action: z.literal("rename"), ...sessionId, title }),
  z.strictObject({ action: sessionCommand, ...sessionId }),
]);
export type AgentChannelWorkZoneSessions = z.infer<typeof sessionsInput> & {
  eventId: string;
  agentId: string;
};
export type AgentChannelWorkZoneControl = z.infer<typeof controlInput> & { eventId: string; agentId: string };

const managed = z.strictObject({
  ...sessionId,
  title: name,
  project: name,
  device: z.strictObject({ name, online: z.boolean() }),
  runtime: WorkZoneRuntimeId,
  model: name.nullable(),
  permissionMode: WorkZonePermissionMode,
  status: WorkSessionStatus,
  settled: z.boolean(),
  mine: z.boolean(),
  queued: count,
  pendingApprovals: count,
  runningSince: instant.nullable(),
  updatedAt: instant,
});
export const AgentChannelWorkZoneSessionsResponse = z.union([
  refused,
  z.strictObject({ ok, action: z.literal("list"), sessions: z.array(managed).max(30), more: z.boolean() }),
  z.strictObject({
    ok,
    action: z.literal("get"),
    session: managed,
    can: z.array(operation).max(operation.options.length),
    settings: z.strictObject({
      effort: z.string().max(64).nullable(),
      contextWindow: z.int().nullable(),
      fastMode: z.boolean(),
      pending: z.boolean(),
      models: z
        .array(z.strictObject({ id: name, name, efforts: z.array(z.string().max(64)).max(20) }))
        .max(30),
      permissionModes: z.array(WorkZonePermissionMode).max(WorkZonePermissionMode.options.length),
    }),
    prompts: z
      .array(
        z.strictObject({
          promptId: uuid,
          version,
          status: z.enum(["queued", "dispatched", "running"]),
          author: name,
          text: z.string().max(500),
          runNext: z.boolean(),
          can: z.array(z.enum(["edit_prompt", ...queueCommand.options])).max(3),
        }),
      )
      .max(20),
    morePrompts: z.boolean(),
    read: BotWorkSessionReadModel.pick({
      output: true,
      tools: true,
      changes: true,
      approvals: true,
      error: true,
      cursor: true,
    }),
  }),
]);
export const AgentChannelWorkZoneControlResponse = z.union([
  refused,
  z.strictObject({ ok, action: operation, status: z.literal("proposed"), approvalId: uuid }),
  z.strictObject({ ok, action: z.literal("interrupt"), status: z.literal("requested") }),
]);

// ADR-0150: the person's message answers a waiting card (contracts `chat-consent.ts`).
export const answerInput = z.strictObject({
  outcome: z.enum(["approved", "denied"]),
  approvalId: uuid.optional(),
});
export type AgentChannelApprovalAnswer = z.infer<typeof answerInput> & { eventId: string; agentId: string };
const cardTitle = z.string().max(200);
export const AgentChannelApprovalAnswerResponse = z.union([
  refused.extend({
    sentence: z.string().min(1).max(300),
    waiting: z
      .array(z.strictObject({ approvalId: uuid, title: cardTitle }))
      .max(10)
      .optional(),
  }),
  z.strictObject({
    ok,
    approvalId: uuid,
    title: cardTitle,
    status: z.enum(["running", "applied", "waiting_for_owner", "denied"]),
    resultRoute: z.string().max(300).nullable(),
  }),
]);

// ADR-0161: settings by chat (contracts `agent-settings.ts`). The API holds each change to its operation's own shape and
// a read says what that shape is, so neither list is repeated here.
const area = z.enum(["hr", "me", "company", "follow_ups"]);
const opName = z.string().regex(/^[a-z_.]{3,60}$/u);
const settingsChange = z.strictObject({
  op: opName,
  id: uuid.optional(),
  values: z.record(z.string().max(60), z.json()).default({}),
});
const changes = z.array(settingsChange).min(1).max(10);
const settingsSearch = z.string().trim().min(1).max(80);
export const settingsParameters = z.strictObject({
  action: z.enum(["read", "change"]),
  area: area.optional(),
  search: settingsSearch.optional(),
  changes: changes.optional(),
});
export const settingsInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read"), area, search: settingsSearch.optional() }),
  z.strictObject({ action: z.literal("change"), changes }),
]);
/** ADR-0198: the one settings change that may be proposed after outside content, in the chat of their own Pulse. */
export const changesOnlyPulse = (params: unknown): boolean => {
  const call = settingsInput.safeParse(params);
  return (
    call.success && call.data.action === "change" && call.data.changes.every(({ op }) => op === "me.pulse")
  );
};
export type AgentChannelSettings = z.infer<typeof settingsInput> & { eventId: string; agentId: string };
export const AgentChannelSettingsResponse = z.union([
  refused,
  z.strictObject({
    ok,
    action: z.literal("read"),
    settings: z.strictObject({
      area,
      canChange: z.boolean(),
      askInstead: z.array(z.string().max(200)).max(5),
      current: z.record(z.string(), z.json()),
      missing: z.array(z.string().max(300)).max(20),
      operations: z
        .array(z.strictObject({ op: opName, needsId: z.boolean(), values: z.string().max(1000) }))
        .max(20),
    }),
  }),
  z.strictObject({
    ok,
    action: z.literal("change"),
    status: z.enum(["proposed", "applied"]),
    approvalId: uuid,
  }),
]);
