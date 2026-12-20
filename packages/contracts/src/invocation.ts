import { z } from "zod";
import { Id } from "./common";

/** Version-independent numeric evidence. No client price, backend, model, actor, prompt or arbitrary metadata. */
const count = z.number().int().min(0).max(100_000_000);
export const InvocationEvidence = z.discriminatedUnion("coverage", [
  z
    .strictObject({
      coverage: z.enum(["measured", "estimated", "partial", "aggregate"]),
      inputTokens: count,
      outputTokens: count,
      cachedInputTokens: count.nullish(),
      reasoningTokens: count.nullish(),
    })
    .refine((v) => (v.cachedInputTokens ?? 0) <= v.inputTokens),
  z.strictObject({ coverage: z.literal("unavailable") }),
]);
export type InvocationEvidence = z.infer<typeof InvocationEvidence>;
export const AttemptKey = z.strictObject({ id: Id, grantId: Id });
export type AttemptKey = z.infer<typeof AttemptKey>;
