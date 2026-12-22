import { z } from "zod";
import { ModelRef } from "./ai-generation";

/**
 * The model memory growth runs on (ADR-0065, ADR-0115): an organization key or the local mock (a `ModelRef`), or the
 * organization's ChatGPT subscription account pool (`GROWTH_POOL_MODEL`, ADR-0115). The pool choice names no model:
 * the pool picks its own small model per call (`resolvePoolUtility`, ADR-0114) and the step records the one that ran.
 * Never a member's own ChatGPT plan.
 */
export const GROWTH_POOL_MODEL = {
  backend: "pool",
  provider: "openai",
  modelId: "chatgpt-subscription",
} as const;
export const GrowthPoolModel = z.strictObject({
  backend: z.literal(GROWTH_POOL_MODEL.backend),
  provider: z.literal(GROWTH_POOL_MODEL.provider),
  modelId: z.literal(GROWTH_POOL_MODEL.modelId),
});
export type GrowthPoolModel = z.infer<typeof GrowthPoolModel>;
const keyed = ModelRef.strict().refine((m) => m.backend !== "chatgpt_plan");
export const GrowthModel = z.union([GrowthPoolModel, keyed]);
export type GrowthModel = z.infer<typeof GrowthModel>;
export const isGrowthPool = (m: { backend: string } | null | undefined): m is GrowthPoolModel =>
  m?.backend === GROWTH_POOL_MODEL.backend;
