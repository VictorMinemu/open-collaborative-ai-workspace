import { z } from "zod";
import { Id } from "./common";
import { InvocationEvidence } from "./invocation";
import { RuntimeId, type Usage } from "./session-events";

/** Only the two verified adapter boundaries are available in this protocol release.
 * Codex reports tokenUsage.last. A Claude result may cover many API calls.
 */
export const RuntimeUsageCapability = z.strictObject({
  version: z.literal(1),
  "claude-code": z.literal("aggregate"),
  codex: z.literal("partial"),
});
export type RuntimeUsageCapability = z.infer<typeof RuntimeUsageCapability>;
const alias = z
  .string()
  .max(200)
  .regex(/^[a-z0-9][a-z0-9_.:@+~-]*$/iu);
export const RuntimeUsageGrant = z.strictObject({ id: Id, model: alias });
export type RuntimeUsageGrant = z.infer<typeof RuntimeUsageGrant>;
export const RuntimeUsageReceipt = z.strictObject({
  version: z.literal(1),
  id: Id,
  sessionId: Id,
  promptId: Id,
  grantId: Id,
  ordinal: z.int().min(1).max(512),
  runtime: RuntimeId,
  model: alias,
  result: z.enum(["completed", "interrupted", "failed"]),
  evidence: InvocationEvidence.refine((e) => e.coverage !== "estimated"),
});
export type RuntimeUsageReceipt = z.infer<typeof RuntimeUsageReceipt>;

/** The existing adapter usage input excludes reads. Claude reports separate cache creation,
 * while the Codex adapter's uncached input already includes it. Reasoning is part of output.
 */
export function normalizeRuntimeTotals(runtime: RuntimeId, usage: Usage): InvocationEvidence {
  const n = z.int().min(0).max(100_000_000);
  const parsed = z
    .object({
      inputTokens: n,
      outputTokens: n,
      cacheReadInputTokens: n.optional(),
      cacheCreationInputTokens: n.optional(),
    })
    .safeParse(usage);
  if (!parsed.success) return { coverage: "unavailable" };
  const { inputTokens, outputTokens, cacheReadInputTokens = 0, cacheCreationInputTokens = 0 } = parsed.data;
  const total =
    inputTokens + cacheReadInputTokens + (runtime === "claude-code" ? cacheCreationInputTokens : 0);
  if (total + outputTokens === 0 || total > 100_000_000) return { coverage: "unavailable" };
  return {
    coverage: runtime === "codex" ? "partial" : "aggregate",
    inputTokens: total,
    outputTokens,
    cachedInputTokens: cacheReadInputTokens,
  };
}
