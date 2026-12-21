import { z } from "zod";
import { AUTOMATION_LIMITS, CronSchedule } from "./automations";
import { Id, IsoDateTime } from "./common";
import { GrowthModel } from "./growth-model";
import { AgentChannelSkillDraft } from "./skills";

export const GrowthDigest = z.string().regex(/^[0-9a-f]{64}$/u);
export const GrowthSignal = z.enum(["correction", "instruction", "edit", "down"]);
export type GrowthSignal = z.infer<typeof GrowthSignal>;
export const GrowthSources = z
  .array(z.string().regex(/^s[1-9]\d{0,2}$/u))
  .min(1)
  .max(100)
  .refine((values) => new Set(values).size === values.length);

export function growthText(maxBytes: number) {
  return z
    .string()
    .max(maxBytes)
    .refine(
      (s) => s.trim().length > 0 && !s.includes("\0") && new TextEncoder().encode(s).length <= maxBytes,
    );
}

export const GrowthPattern = z.strictObject({
  action: z.enum(["skill", "automation"]),
  pattern: growthText(256),
  sources: GrowthSources,
});
export type GrowthPattern = z.infer<typeof GrowthPattern>;

export const GrowthSkillProposal = z.strictObject({
  action: z.literal("improvement"),
  skill: z.string().regex(/^k[1-9]\d?$/u),
  sources: GrowthSources,
  body: growthText(16384),
  changelog: AgentChannelSkillDraft.shape.changelog.unwrap(),
});
export type GrowthSkillProposal = z.infer<typeof GrowthSkillProposal>;

export const GrowthSkillDraft = AgentChannelSkillDraft.omit({ eventId: true, skillId: true, files: true });
export const GrowthAutomationDraft = z.strictObject({
  name: z.string().trim().min(1).max(AUTOMATION_LIMITS.nameMax),
  instructions: z.string().trim().min(1).max(AUTOMATION_LIMITS.instructionsMax),
  schedule: z.strictObject(CronSchedule.shape),
  target: z.strictObject({ kind: z.literal("dm") }),
});
export const GrowthSuggestion = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("skill"),
    pattern: growthText(256),
    draft: GrowthSkillDraft,
  }),
  z.strictObject({
    action: z.literal("automation"),
    pattern: growthText(256),
    draft: GrowthAutomationDraft,
  }),
  GrowthSkillProposal,
]);
export type GrowthSuggestion = z.infer<typeof GrowthSuggestion>;

export function normalizeGrowthLiteral(text: string) {
  return text.normalize("NFC").toLowerCase().trim().replace(/\s+/gu, " ");
}
const literal = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) =>
      !/[\r\n\0]|^\/.+\/[dgimsuvy]*$|=>|\$[({]|\b(?:eval|Function|RegExp)\s*\(|<script\b/iu.test(value),
  );
export const GrowthExample = z
  .strictObject({
    id: Id,
    label: z.string().trim().min(1).max(100),
    prompt: growthText(2048),
    required: z.array(literal).max(8),
    forbidden: z.array(literal).max(8),
  })
  .refine((row) => {
    const required = row.required.map(normalizeGrowthLiteral);
    const forbidden = row.forbidden.map(normalizeGrowthLiteral);
    const all = [...required, ...forbidden];
    return (
      all.length >= 1 &&
      all.length <= 8 &&
      new Set(all).size === all.length &&
      !required.some((value) => forbidden.some((banned) => value.includes(banned)))
    );
  });
export type GrowthExample = z.infer<typeof GrowthExample>;
const examples = z
  .array(GrowthExample)
  .max(8)
  .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length);
export const GrowthExampleSet = z.strictObject({ revision: z.number().int().nonnegative(), examples });
export type GrowthExampleSet = z.infer<typeof GrowthExampleSet>;
export const GrowthExamplesUpdate = z.strictObject({
  expectedVersion: z.number().int().nonnegative(),
  examples,
});
export type GrowthExamplesUpdate = z.infer<typeof GrowthExamplesUpdate>;
export const GrowthEvaluationAnswers = z.strictObject({
  answers: z
    .array(
      z.strictObject({
        id: Id,
        answer: growthText(8192),
      }),
    )
    .min(1)
    .max(8),
});
export type GrowthEvaluationAnswers = z.infer<typeof GrowthEvaluationAnswers>;
export const GrowthEvaluation = z
  .strictObject({
    status: z.enum(["complete", "incomplete", "no_examples", "stale"]),
    revision: z.number().int().nonnegative(),
    cases: z
      .array(
        z.strictObject({ id: Id, label: z.string().max(100), baseline: z.boolean(), candidate: z.boolean() }),
      )
      .max(8),
    wins: z.number().int().min(0).max(8),
    regressions: z.number().int().min(0).max(8),
  })
  .refine((x) =>
    x.status === "complete"
      ? x.cases.length > 0 &&
        new Set(x.cases.map((c) => c.id)).size === x.cases.length &&
        x.wins === x.cases.filter((c) => !c.baseline && c.candidate).length &&
        x.regressions === x.cases.filter((c) => c.baseline && !c.candidate).length
      : x.cases.length === 0 && !x.wins && !x.regressions,
  );
export type GrowthEvaluation = z.infer<typeof GrowthEvaluation>;
export const GrowthDecision = z.strictObject({
  action: z.enum(["decline", "request_review"]),
  digest: GrowthDigest,
});
export type GrowthDecision = z.infer<typeof GrowthDecision>;
export const GrowthSuggestionState = z.enum([
  "pending",
  "declined",
  "expired",
  "applied",
  "stale",
  "incomplete",
]);
export type GrowthSuggestionState = z.infer<typeof GrowthSuggestionState>;
export const GrowthImprovementSummary = z.strictObject({
  id: Id,
  createdAt: IsoDateTime,
  trigger: z.enum(["nightly", "completion"]),
  state: GrowthSuggestionState,
});
export type GrowthImprovementSummary = z.infer<typeof GrowthImprovementSummary>;
export const GrowthImprovements = z.strictObject({ items: z.array(GrowthImprovementSummary).max(50) });
export type GrowthImprovements = z.infer<typeof GrowthImprovements>;
export const GrowthImprovement = GrowthImprovementSummary.extend({
  skillId: Id,
  baseVersionId: Id,
  digest: GrowthDigest,
  model: GrowthModel,
  base: z.string(),
  candidate: z.string(),
  diff: z.string(),
  baseHash: GrowthDigest,
  candidateHash: GrowthDigest,
  baseVersion: z.string(),
  candidateVersion: z.string(),
  changelog: GrowthSkillProposal.shape.changelog,
  reviewId: Id.nullable(),
  waiting: z.boolean(),
  canRequestReview: z.boolean(),
  canDecline: z.boolean(),
  shared: z.boolean(),
  evaluation: GrowthEvaluation,
  approvalId: Id.nullable(),
  conversationId: Id.nullable(),
  messageId: Id.nullable(),
});
export type GrowthImprovement = z.infer<typeof GrowthImprovement>;
