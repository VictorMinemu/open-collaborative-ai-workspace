import { z } from "zod";
import {
  Automation,
  AutomationDmDelivery,
  AutomationModel,
  AutomationTimeZone,
  ClockTime,
  CronSchedule,
} from "./automations";
import { hasForbiddenTaskChar } from "./bot-tasks";
import { Id, IsoDateTime } from "./common";
import { CoordinationKind, CoordinationState } from "./coordination";
import { redactSecrets } from "./sensitive-data";
import { SourceId } from "./web-research";

/** ADR-0068. Names and instructions are inert text. Evidence travels by reference only. */
export const backgroundText = (max: number, multiline = false) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (v) =>
        !hasForbiddenTaskChar(v, multiline) &&
        !/[\p{Cf}]/u.test(v) &&
        redactSecrets(v) === v &&
        !/(?:https?|file|data|javascript):|(?:^|\s)www\./iu.test(v),
      "Remove credentials, links and invisible characters.",
    );
/** Recovery labels never carry account addresses, URLs or technical identifiers. */
export const recoveryName = backgroundText(120).refine((v) => !/[@\\/]|[a-z0-9]+\.[a-z]{2,}\b/iu.test(v));
export function distinctBackgroundItems(rows: readonly { id: string; label: string }[]) {
  return (
    new Set(rows.map((r) => r.id)).size === rows.length &&
    new Set(rows.map((r) => r.label.normalize("NFKC").toLowerCase().replace(/\s+/g, " "))).size ===
      rows.length
  );
}
export const BackgroundHash = z.string().regex(/^[a-f0-9]{64}$/);
export const BackgroundVersion = z.int().min(1).max(2147483647);
const ExpectedVersion = z.int().min(0).max(2147483647);
const Change = { expectedVersion: BackgroundVersion, requestId: Id };
const unique = (items: readonly unknown[]) => new Set(items).size === items.length;
export const PulseMicros = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
export function parsePulseUsd(value: string): number | null {
  if (!/^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,6})?$/.test(value)) return null;
  const [whole, part = ""] = value.split(".");
  const amount = Number(whole + part.padEnd(6, "0"));
  return Number.isSafeInteger(amount) ? amount : null;
}
export const PulseSettings = z
  .strictObject({
    days: z.array(z.int().min(0).max(6)).min(1).max(7).refine(unique),
    start: ClockTime,
    end: ClockTime,
    timeZone: AutomationTimeZone,
    intervalMinutes: z.int().min(5).max(1440),
    dailyMicros: PulseMicros,
  })
  .refine((s) => s.start !== s.end, { path: ["end"], message: "Choose different start and end times." });
export type PulseSettings = z.infer<typeof PulseSettings>;
export const PULSE_DEFAULTS = {
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "17:00",
  intervalMinutes: 60,
  dailyMicros: 0,
};
const PULSE_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The days of a week in words, Monday first. */
export const PULSE_DAYS_ES = [
  "domingo",
  "lunes",
  "martes",
  "miércoles",
  "jueves",
  "viernes",
  "sábado",
] as const;
export function pulseDays(days: readonly number[]): string {
  const week = [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  if (week.length === 7) return "Every day";
  return week.join() === "1,2,3,4,5" ? "Monday to Friday" : week.map((day) => PULSE_DAYS[day]).join(", ");
}
/** When Pulse looks, in one line, for the screen and for the receipt in the chat. */
export function pulseWhen(s: Omit<PulseSettings, "dailyMicros">): string {
  const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
  const length = (minutes(s.end) - minutes(s.start) + 1440) % 1440;
  const hours = s.intervalMinutes / 60;
  const every =
    hours === 1 ? "hour" : Number.isInteger(hours) ? `${hours} hours` : `${s.intervalMinutes} minutes`;
  const when =
    s.intervalMinutes >= length
      ? `once a day at ${s.start}`
      : `${s.start}–${s.end}${s.end < s.start ? " the next day" : ""}, every ${every}`;
  return `${pulseDays(s.days)}, ${when} (${s.timeZone})`;
}
export const PulseOutcome = z.enum([
  "checked",
  "no_change",
  "outside_hours",
  "unknown_cost",
  "limit",
  "held",
  "busy",
  "source_unavailable",
  "interrupted",
  "needs_review",
  "model_unavailable",
]);
export type PulseOutcome = z.infer<typeof PulseOutcome>;
export const PulseBalance = z.strictObject({
  dailyMicros: PulseMicros,
  reservedMicros: PulseMicros,
  spentMicros: PulseMicros,
  resetAt: IsoDateTime,
  uncertain: z.boolean(),
});
export const PulseReview = z.strictObject({
  settings: PulseSettings,
  expectedVersion: ExpectedVersion,
  expectedLimitVersion: ExpectedVersion,
});
export type PulseReview = z.infer<typeof PulseReview>;
const PulseFacts = {
  next: z.array(IsoDateTime).max(2),
  model: AutomationModel.nullable(),
  balance: PulseBalance,
  otherPulses: z.int().nonnegative(),
  maximumMicros: PulseMicros.nullable(),
};
export const PulsePreview = PulseReview.extend({ ...PulseFacts, actionHash: BackgroundHash });
export type PulsePreview = z.infer<typeof PulsePreview>;
export const PulseConfirmation = z.discriminatedUnion("action", [
  PulseReview.extend({ action: z.literal("enable"), requestId: Id, actionHash: BackgroundHash }),
  z.strictObject({ ...Change, action: z.literal("disable") }),
]);
export type PulseConfirmation = z.infer<typeof PulseConfirmation>;
export const PulseView = z.strictObject({
  ...PulseFacts,
  enabled: z.boolean(),
  settings: PulseSettings.nullable(),
  version: ExpectedVersion,
  limitVersion: ExpectedVersion,
  lastResult: PulseOutcome.nullable(),
  lastCheckedAt: IsoDateTime.nullable(),
});
export type PulseView = z.infer<typeof PulseView>;

export const RoutineTemplate = z.enum(["morning", "monday", "ideas"]);
export type RoutineTemplate = z.infer<typeof RoutineTemplate>;
export const ROUTINE_TEMPLATES = [
  {
    id: "morning",
    name: "Morning briefing",
    cron: "0 9 * * 1-5",
    instructions:
      "Summarize my due work and unresolved items from sources I can read. Include only checked references.",
  },
  {
    id: "monday",
    name: "Monday check-in",
    cron: "30 9 * * 1",
    instructions: "Ask about my priorities and blockers this week. Suggest one next step.",
  },
  {
    id: "ideas",
    name: "Ideas for automations",
    cron: "0 15 * * 5",
    instructions:
      "List work I repeat and explain which steps would be worth automating. Only suggest ideas. Do not create schedules.",
  },
] as const satisfies readonly { id: RoutineTemplate; name: string; cron: string; instructions: string }[];
const RoutineSourceScope = z.enum(["workspace", "memory"]);
export const RoutineTerms = z
  .strictObject({
    delivery: AutomationDmDelivery.optional(),
    sourceScope: RoutineSourceScope.optional(),
    notifyDone: z.boolean().optional(),
    instructions: backgroundText(4000, true),
    cron: CronSchedule.shape.cron,
    timeZone: AutomationTimeZone,
    model: AutomationModel.nullable(),
  })
  .refine((v) => !v.model || v.delivery !== "same", "Choose a new private chat for a specific model.");
export const RoutineEnrollment = RoutineTerms.safeExtend({ requestId: Id });
export type RoutineEnrollment = z.infer<typeof RoutineEnrollment>;
export const RoutineView = z.strictObject({
  templateId: RoutineTemplate,
  sourceScope: RoutineSourceScope.optional(),
  notifyDone: z.boolean().optional(),
  automation: Automation.nullable(),
  pendingApprovalId: Id.nullable(),
});
export type RoutineView = z.infer<typeof RoutineView>;
export const RoutineList = z.strictObject({
  items: z.array(RoutineView).max(3),
  model: AutomationModel.nullable(),
  models: z.array(AutomationModel),
  modelPerAutomation: z.boolean(),
});
export type RoutineList = z.infer<typeof RoutineList>;

export const FeedKind = z.enum(["mail", "webhook", "board"]);
export const FollowUpSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("date"), date: z.iso.date() }),
  z.strictObject({ kind: FeedKind, id: Id }),
]);
export type FollowUpSource = z.infer<typeof FollowUpSource>;
export const SourceOption = z.strictObject({ kind: FeedKind, id: Id, label: backgroundText(200) });
export type SourceOption = z.infer<typeof SourceOption>;
export const BackgroundListQuery = z.strictObject({
  cursor: Id.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type BackgroundListQuery = z.infer<typeof BackgroundListQuery>;
export const FollowUpSourceQuery = z.strictObject({
  cursor: Id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type FollowUpSourceQuery = z.infer<typeof FollowUpSourceQuery>;
export const FollowUpSources = z.strictObject({
  nextCursor: Id.nullable(),
  items: z.array(SourceOption).max(100),
  canSetUpFeed: z.boolean(),
  privateReviewAvailable: z.boolean().optional(),
});
export type FollowUpSources = z.infer<typeof FollowUpSources>;
export const FollowUpCriterion = z.strictObject({
  id: Id,
  label: backgroundText(200),
  test: z.enum(["date_reached", "event_received", "card_done", "review"]),
});
const FollowUpShape = z.strictObject({
  objective: backgroundText(200),
  source: FollowUpSource,
  timeZone: AutomationTimeZone,
  reviewDays: z.int().min(1).max(365),
  reminderDays: z.int().min(1).max(365).nullable(),
  criteria: z.array(FollowUpCriterion).min(1).max(8).refine(distinctBackgroundItems),
  actions: z
    .array(z.enum(["read", "compare", "record", "remind"]))
    .min(3)
    .max(4)
    .refine(unique),
  requiresApproval: z
    .array(z.enum(["close", "external_action"]))
    .max(2)
    .refine(unique),
  assessment: z.enum(["deterministic", "private"]),
});
export const FollowUpTerms = FollowUpShape.superRefine((s, ctx) => {
  const test =
    s.source.kind === "date" ? "date_reached" : s.source.kind === "board" ? "card_done" : "event_received";
  if (s.criteria.some((c) => c.test !== test && c.test !== "review"))
    ctx.addIssue({ code: "custom", path: ["criteria"], message: "Check does not match this source." });
  if (!s.actions.includes("read") || !s.actions.includes("compare") || !s.actions.includes("record"))
    ctx.addIssue({
      code: "custom",
      path: ["actions"],
      message: "A check must read the source, compare it and record the result.",
    });
  if (s.actions.includes("remind") !== (s.reminderDays !== null))
    ctx.addIssue({
      code: "custom",
      path: ["reminderDays"],
      message: "Choose a reminder interval or turn reminders off.",
    });
});
export type FollowUpTerms = z.infer<typeof FollowUpTerms>;
export const FollowUpCreate = z.strictObject({ terms: FollowUpTerms, requestId: Id });
export type FollowUpCreate = z.infer<typeof FollowUpCreate>;
export const FollowUpEdit = FollowUpCreate.extend(Change);
export type FollowUpEdit = z.infer<typeof FollowUpEdit>;
export const FollowUpDecision = z.discriminatedUnion("action", [
  z.strictObject({ ...Change, action: z.literal("confirm"), actionHash: BackgroundHash }),
  z.strictObject({ ...Change, action: z.enum(["pause", "resume", "stop", "review", "close"]) }),
  z.strictObject({
    ...Change,
    action: z.literal("criterion"),
    criterionId: Id,
    sourceVersion: backgroundText(128),
    met: z.boolean(),
  }),
]);
export type FollowUpDecision = z.infer<typeof FollowUpDecision>;

/** Issued by an owning service. A reference always has to be resolved again before use. */
const Revision = z.string().regex(/^[A-Za-z0-9_.:+-]{1,128}$/);
export const CheckedReference = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["date", "board", "message", "file"]), id: Id, version: Revision }),
  z.strictObject({ kind: z.enum(["mail", "webhook"]), id: Id, version: Id }),
  z.strictObject({ kind: z.literal("web"), id: Id, version: SourceId, quote: backgroundText(500) }),
]);
export type CheckedReference = z.infer<typeof CheckedReference>;
export const EvidenceConversationKind = z.enum(["channel", "dm", "group", "agent_chat"]);
export const EvidenceLink = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("message"),
    conversationId: Id,
    messageId: Id,
    conversationKind: EvidenceConversationKind,
    threadRootId: Id.nullable(),
  }),
  z.strictObject({ kind: z.literal("follow_up"), agentId: Id, id: Id }),
  z.strictObject({ kind: z.literal("automation"), id: Id }),
  z.strictObject({ kind: z.literal("file"), id: Id, root: z.enum(["attachment", "saved"]) }),
  z.strictObject({ kind: z.literal("web"), id: Id, sourceId: SourceId, quote: backgroundText(500) }),
]);
export type EvidenceLink = z.infer<typeof EvidenceLink>;
export const EvidenceView = z.strictObject({ label: backgroundText(200), link: EvidenceLink });
export type EvidenceView = z.infer<typeof EvidenceView>;
export const AssessmentItem = z
  .strictObject({
    criterionId: Id,
    outcome: z.enum(["met", "pending", "review"]),
    references: z.array(CheckedReference).max(5),
  })
  .refine((i) => i.outcome !== "met" || i.references.length > 0);
export const BoundedAssessment = z.strictObject({
  items: z
    .array(AssessmentItem)
    .min(1)
    .max(8)
    .refine((items) => unique(items.map((i) => i.criterionId))),
});
export type BoundedAssessment = z.infer<typeof BoundedAssessment>;
export const BackgroundCause = z.enum(["calendar", "event", "reminder", "manual", "pulse"]);
export type BackgroundCause = z.infer<typeof BackgroundCause>;
export const FollowUpStatus = z.enum(["draft", "active", "paused", "ready", "closed", "stopped"]);
export type FollowUpStatus = z.infer<typeof FollowUpStatus>;
export const CriterionView = z.strictObject({
  id: Id,
  label: backgroundText(200),
  outcome: z.enum(["pending", "met", "review", "changed"]),
  checkedAt: IsoDateTime.nullable(),
  evidence: z.array(EvidenceView).max(5),
});
export type CriterionView = z.infer<typeof CriterionView>;
export const FollowUpView = z.strictObject({
  id: Id,
  agentId: Id,
  version: BackgroundVersion,
  revision: BackgroundVersion,
  actionHash: BackgroundHash,
  status: FollowUpStatus,
  model: AutomationModel.nullable(),
  terms: FollowUpShape.omit({ source: true }),
  source: FollowUpSource.nullable(),
  sourceLabel: backgroundText(200).nullable(),
  sourceLink: EvidenceLink.nullable(),
  sourceVersion: Revision.nullable(),
  nextReviewAt: IsoDateTime.nullable(),
  nextReminderAt: IsoDateTime.nullable(),
  criteria: z.array(CriterionView).max(8),
  lastResult: PulseOutcome.nullable(),
  history: z
    .array(z.strictObject({ cause: BackgroundCause, outcome: PulseOutcome, at: IsoDateTime }))
    .max(20),
});
export type FollowUpView = z.infer<typeof FollowUpView>;
export const FollowUpList = z.strictObject({
  items: z.array(FollowUpView).max(50),
  nextCursor: Id.nullable(),
});
export type FollowUpList = z.infer<typeof FollowUpList>;

/** Only platform metadata crosses into a tool-enabled turn. Human-authored
 * subjects, notes, receipts and process steps stay in their original surfaces. */
export const AgentChannelWorkStatus = z.strictObject({ eventId: Id, agentId: Id });
export type AgentChannelWorkStatus = z.infer<typeof AgentChannelWorkStatus>;
export const PendingCoordinationState = CoordinationState.extract([
  "delivered",
  "requested",
  "accepted",
  "submitted",
  "alternative",
  "at_risk",
]);
export const WORK_STATUS_LIMITS = { cases: 20, processes: 10 } as const;
const pendingCase = z.strictObject({
  id: Id,
  version: BackgroundVersion,
  kind: CoordinationKind,
  direction: z.enum(["incoming", "outgoing"]),
  counterpartId: Id,
  state: PendingCoordinationState,
  nextActorId: Id,
  dueAt: IsoDateTime.nullable(),
});
const pendingProcess = z.strictObject({
  id: Id,
  definitionId: Id,
  version: BackgroundVersion,
  status: z.enum(["active", "blocked", "recovery"]),
  nextActorIds: z.array(Id).max(12),
  caseIds: z.array(Id).max(12),
});
export const AgentChannelWorkStatusResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    cases: z.array(pendingCase).max(WORK_STATUS_LIMITS.cases),
    moreCases: z.boolean(),
    /** Null means the process desk is unavailable, never that it is empty. */
    processes: z.array(pendingProcess).max(WORK_STATUS_LIMITS.processes).nullable(),
    moreProcesses: z.boolean(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.string().min(1).max(100),
    sentence: z.string().min(1).max(300),
  }),
]);
export type AgentChannelWorkStatusResponse = z.infer<typeof AgentChannelWorkStatusResponse>;
