import { z } from "zod";
import {
  AUTOMATION_LIMITS,
  REMINDER_NOTE_MAX,
  ReminderBoardDateSchedule,
  ReminderCronSchedule,
  ReminderOnceSchedule,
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
    .refine(({ name, instructions, reminderNote, when, maxRunsPerDay }) =>
      [name, instructions, reminderNote, when, maxRunsPerDay].some((value) => value !== undefined),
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
