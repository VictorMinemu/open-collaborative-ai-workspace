import { z } from "zod";
import { AutomationTimeZone, CronSchedule } from "./automations";
import { Id } from "./common";
import { GrowthModel } from "./growth-model";
import {
  GrowthPattern,
  GrowthSources,
  GrowthSuggestion,
  GrowthSuggestionState,
  growthText,
} from "./learning";
import { hasProfileControlCharacter, MemoryPath, PROFILE_SECTION_MAX } from "./memory";

export const GROWTH_LIMITS = {
  daily: 5,
  messages: 100,
  inputBytes: 49152,
  outputBytes: 24576,
  outputTokens: 4096,
  timeoutMs: 45000,
  operations: 12,
  retirements: 3,
  changedBytes: 16384,
  entryBytes: 2048,
  journalBytes: 1024,
  retentionDays: 30,
} as const;
const instant = z.iso.datetime();
const revision = z.number().int().nonnegative();
const model = GrowthModel;
export const GrowthWindow = z.strictObject({ start: instant, end: instant }).refine((w) => {
  const elapsed = Date.parse(w.end) - Date.parse(w.start);
  return elapsed > 0 && elapsed <= 86_400_000;
});
export type GrowthWindow = z.infer<typeof GrowthWindow>;
export const GrowthPurpose = z.enum(["private", "style", "shared", "completion", "baseline", "candidate"]);
export type GrowthPurpose = z.infer<typeof GrowthPurpose>;
export const GrowthReason = z.enum([
  "no_sources",
  "model_unavailable",
  "policy_changed",
  "quota",
  "consent_changed",
  "interrupted",
  "invalid_output",
  "source_changed",
  "access_lost",
  "limit",
  "expired",
  "no_examples",
  "conflict",
  "no_delivery",
  "unsafe",
  "deferred",
]);
export type GrowthReason = z.infer<typeof GrowthReason>;
export const GrowthState = z.enum([
  "disabled",
  "queued",
  "running",
  "completed",
  "skipped",
  "stale",
  "incomplete",
  "paused",
  "unavailable",
  "deferred",
  "refused",
]);
export type GrowthState = z.infer<typeof GrowthState>;
const policyId = z.string().regex(/^[a-f0-9]{64}$/u);
const switches = {
  enabled: z.boolean(),
  memory: z.boolean(),
  style: z.boolean(),
  patterns: z.boolean(),
  skills: z.boolean(),
  completions: z.boolean(),
  sharedScopeId: Id.nullable(),
  allowMetered: z.boolean(),
  timeZone: AutomationTimeZone,
};
export const GrowthSettingsUpdate = z
  .strictObject({
    ...switches,
    expectedVersion: revision,
    model: model.nullable(),
    policyId: policyId.optional(),
  })
  .refine(
    (x) =>
      !x.enabled ||
      (x.model !== null &&
        // Only an organization key is metered; the mock and the subscription pool (ADR-0115) need no consent to charges.
        (x.model.backend !== "org_key" || x.allowMetered) &&
        (x.memory || x.patterns || x.skills || x.style || x.sharedScopeId !== null) &&
        (!x.completions || x.skills)),
  );
export type GrowthSettingsUpdate = z.infer<typeof GrowthSettingsUpdate>;
export const GrowthRunSummary = z.strictObject({
  id: Id,
  trigger: z.enum(["nightly", "completion"]),
  state: GrowthState,
  reason: GrowthReason.nullable(),
  createdAt: instant,
  window: GrowthWindow.nullable(),
  calls: revision,
  skippedWindows: revision,
});
export type GrowthRunSummary = z.infer<typeof GrowthRunSummary>;
export const MemoryGrowthSettings = z.strictObject({
  ...switches,
  revision,
  agentId: Id,
  agentName: z.string(),
  model: model.nullable(),
  models: z.array(model),
  payer: z.string(),
  dailyLimit: revision.max(GROWTH_LIMITS.daily),
  costLimitMicros: revision.nullable(),
  policyId,
  teams: z.array(z.strictObject({ scopeId: Id, label: z.string() })),
  state: GrowthState,
  reason: GrowthReason.nullable(),
  enrolledAt: instant.nullable(),
  nextRun: instant.nullable(),
  latest: GrowthRunSummary.nullable(),
});
export type MemoryGrowthSettings = z.infer<typeof MemoryGrowthSettings>;
export const GrowthHistory = z.strictObject({
  runs: z.array(GrowthRunSummary).max(25),
  cursor: Id.nullable(),
});
export type GrowthHistory = z.infer<typeof GrowthHistory>;
export const GrowthChange = z.strictObject({
  fileId: Id,
  scopeId: Id,
  path: MemoryPath,
  version: revision.positive(),
  week: z
    .string()
    .regex(/^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/u)
    .optional(),
});
export type GrowthChange = z.infer<typeof GrowthChange>;
export const GrowthAction = z.enum(["memory", "style", "skill", "automation", "improvement"]);
export type GrowthAction = z.infer<typeof GrowthAction>;
export const GrowthRunDetail = GrowthRunSummary.extend({
  model: model.optional(),
  changes: z.array(GrowthChange),
  suggestions: z.array(
    z.strictObject({
      id: Id,
      action: GrowthAction,
      state: GrowthSuggestionState,
      observations: revision,
      name: growthText(1024).optional(),
      schedule: z.strictObject(CronSchedule.shape).optional(),
      approvalId: Id.nullable(),
      conversationId: Id.nullable(),
      messageId: Id.nullable(),
      skillId: Id.nullable(),
    }),
  ),
  steps: z.array(
    z.strictObject({ purpose: GrowthPurpose, state: GrowthState, reason: GrowthReason.nullable() }),
  ),
});
export type GrowthRunDetail = z.infer<typeof GrowthRunDetail>;

const target = z.string().regex(/^t[1-9]\d{0,2}$/u);
const entry = z.string().regex(/^e[1-9]\d{0,3}$/u);
const text = growthText(GROWTH_LIMITS.entryBytes);
export const GrowthPatch = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("add"), target, text, sources: GrowthSources }),
  z.strictObject({ op: z.literal("correct"), entry, text, sources: GrowthSources }),
  z.strictObject({ op: z.literal("retire"), entry, sources: GrowthSources }),
]);
export type GrowthPatch = z.infer<typeof GrowthPatch>;
export const GrowthJournal = growthText(GROWTH_LIMITS.journalBytes).refine((value) => !/[\r\n]/u.test(value));
export type GrowthJournal = z.infer<typeof GrowthJournal>;
export const GrowthStyle = z.strictObject({
  howToTalkToYou: growthText(2048).refine(
    (s) => s.length <= PROFILE_SECTION_MAX && !/^\s*#/mu.test(s) && !hasProfileControlCharacter(s),
  ),
  sources: GrowthSources,
});
export type GrowthStyle = z.infer<typeof GrowthStyle>;
export interface GrowthConsent {
  kind: "private" | "shared" | "completion";
  memory: boolean;
  patterns: boolean;
  skills: boolean;
}
/** Validate only fields enabled for this pass. Style uses its own input and output. */
export function GrowthReviewOutput(consent: GrowthConsent) {
  const personal = consent.kind === "private";
  const patterns = personal && consent.patterns;
  const memory = consent.kind !== "completion" && consent.memory;
  const omitted = z.never().optional();
  return z
    .strictObject({
      journal: personal && memory ? GrowthJournal : omitted,
      operations: memory ? z.array(GrowthPatch).max(GROWTH_LIMITS.operations) : omitted,
      patterns: patterns ? z.array(GrowthPattern).max(3) : omitted,
      suggestion: patterns || consent.skills ? GrowthSuggestion.optional() : omitted,
    })
    .refine((v) => !v.suggestion || (v.suggestion.action === "improvement" ? consent.skills : patterns));
}
export type GrowthReviewOutput = z.infer<ReturnType<typeof GrowthReviewOutput>>;
