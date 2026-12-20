import { type ModelRef, modelRefKey } from "@ocw/contracts";
import { modelProviders, type Tx } from "@ocw/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type { Env } from "../../config/env";
import { costOf, ExternalTariff } from "../../config/messaging-tariffs";
import { sha256Hex } from "../../lib/crypto";

export { costOf, type ExternalUsage } from "../../config/messaging-tariffs";
export const ExternalQuote = z.strictObject({
  tariff: ExternalTariff,
  targetDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  maximum: z.int().nonnegative(),
});
export type ExternalQuote = z.infer<typeof ExternalQuote>;
export function quoteExternalGeneration(
  env: Pick<Env, "OCW_MESSAGING_TARIFFS" | "OCW_MODEL_PROVIDER">,
  model: ModelRef,
  now = new Date(),
): ExternalQuote | null {
  if (model.backend === "mock" && env.OCW_MODEL_PROVIDER !== "mock") return null;
  const t = env.OCW_MESSAGING_TARIFFS.find(
    (t) =>
      modelRefKey(t.model) === modelRefKey(model) &&
      Date.parse(t.from) <= now.getTime() &&
      now.getTime() < Date.parse(t.until),
  );
  // The only supported external transport requires a zero reasoning ceiling.
  if (t?.maxReasoning !== 0) return null;
  return {
    tariff: t,
    maximum: costOf(t, { input: t.maxInput, output: t.maxOutput, reasoning: t.maxReasoning }),
  };
}

// Never store the URL or a secret handle in the admission record. Bind the exact POST target
// and recheck it both during authorization and against the final request built by the SDK.
export async function boundExternalQuote(
  tx: Tx,
  env: Pick<Env, "OCW_MESSAGING_TARIFFS" | "OCW_MODEL_PROVIDER">,
  model: ModelRef,
  now: Date,
): Promise<ExternalQuote | null> {
  const quote = quoteExternalGeneration(env, model, now);
  if (!quote || model.backend === "mock") return quote;
  if (model.backend !== "org_key" || model.provider !== "openai-compatible") return null;
  const [row] = await tx
    .select({ baseUrl: modelProviders.baseUrl })
    .from(modelProviders)
    .where(
      and(
        eq(modelProviders.provider, model.provider),
        eq(modelProviders.enabled, true),
        isNotNull(modelProviders.secretRef),
      ),
    )
    .limit(1);
  if (!row?.baseUrl) return null;
  try {
    const base = new URL(row.baseUrl);
    if (
      base.search ||
      base.hash ||
      base.username ||
      base.password ||
      !["https:", "http:"].includes(base.protocol)
    )
      return null;
    const target = new URL(base.href.replace(/\/+$/, "") + "/chat/completions");
    return { ...quote, targetDigest: sha256Hex(target.href) };
  } catch {
    return null;
  }
}
