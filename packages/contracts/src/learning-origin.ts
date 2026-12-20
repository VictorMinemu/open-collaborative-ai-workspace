import { z } from "zod";
import { Id } from "./common";

/**
 * A hint about the draft, never proof of origin. The API independently decides attribution
 * from the authenticated send, the persisted invocation and the receipt for its version.
 */
export const LearningFeedbackKind = z.enum(["correction", "instruction"]);
export type LearningFeedbackKind = z.infer<typeof LearningFeedbackKind>;
const excluded = z.strictObject({ kind: z.literal("excluded") });
export const LearningInput = z.discriminatedUnion("kind", [
  excluded,
  z.strictObject({
    kind: z.literal("typed"),
    feedback: z
      .strictObject({
        kind: LearningFeedbackKind,
        invocationMessageId: Id,
      })
      .optional(),
  }),
]);
export type LearningInput = z.infer<typeof LearningInput>;
export const WorkLearningInput = z.discriminatedUnion("kind", [
  excluded,
  z.strictObject({
    kind: z.literal("typed"),
    feedback: z
      .strictObject({
        kind: LearningFeedbackKind,
        skillVersionId: Id,
      })
      .optional(),
  }),
]);
export type WorkLearningInput = z.infer<typeof WorkLearningInput>;
