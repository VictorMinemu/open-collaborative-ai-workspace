import {
  type AutomationModel,
  MOCK_MODEL,
  MODEL_PRICES,
  type ModelPrice,
  PRICE_TABLE_VERSION,
} from "@ocw/contracts";
import { z } from "zod";
import type { Env } from "../../config/env";
import { createEgress } from "../../lib/egress";

type Settings = Pick<
  Env,
  "NODE_ENV" | "OCW_MODEL_PROVIDER" | "OCW_AI_MOCK_BASE_URL" | "OCW_EGRESS_TEST_HOSTS"
>;
export interface PulseUnits {
  uncached: number;
  cached: number;
  output: number;
  reasoning: number;
}
export interface PulseBound {
  readonly modelRevision: string;
  readonly priceRevision: string;
  readonly price: Readonly<ModelPrice>;
  readonly maximum: Readonly<PulseUnits>;
  readonly expires: number;
  readonly retries: number;
  readonly auxiliaryCalls: number;
  receipt(generationId: string): Promise<PulseUnits | null>;
  invoke(generationId: string, input: string, now: Date, signal?: AbortSignal): Promise<PulseUnits>;
}
const receipts = new WeakMap<PulseUnits, { generationId: string; bound: PulseBound }>();
export function pulseReceipt(generationId: string, usage: PulseUnits) {
  const match = receipts.get(usage);
  return match?.generationId === generationId ? match.bound : null;
}
function proof(bound: PulseBound, generationId: string, uncached: number) {
  const usage = Object.freeze({ uncached, cached: 0, output: 1, reasoning: 0 });
  receipts.set(usage, { generationId, bound });
  return usage;
}
const issued = new WeakSet<PulseBound>();
export function isIssuedBound(bound: PulseBound) {
  return issued.has(bound);
}

const MAX_BYTES = 1024;
const Usage = z.strictObject({
  generationId: z.uuid(),
  // The synthetic adapter's one output token always requests human review.
  assessment: z.literal("review"),
  inputTokens: z.int().min(1).max(MAX_BYTES),
  outputTokens: z.literal(1),
  cachedTokens: z.literal(0),
  reasoningTokens: z.literal(0),
});

/** OpenClaw and ordinary AI SDK providers offer no end-to-end ceiling on context,
 * retries and auxiliary calls. Only the single-generation fixture proves this contract.
 * Its synthetic meter uses an existing versioned rate to exercise exact positive charges.
 * No provider instance, key or alternate model is selected for that simulation. */
export function resolvePulseBound(env: Settings, model: AutomationModel, now: Date): PulseBound | null {
  if (
    env.NODE_ENV === "production" ||
    env.OCW_MODEL_PROVIDER !== "mock" ||
    model.provider !== MOCK_MODEL.provider ||
    model.modelId !== MOCK_MODEL.modelId
  )
    return null;
  const endpoint = new URL(env.OCW_AI_MOCK_BASE_URL);
  const address = env.OCW_EGRESS_TEST_HOSTS.get(endpoint.hostname);
  if (
    !address ||
    !["127.0.0.1", "::1"].includes(address) ||
    endpoint.protocol !== "http:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !/^\/v1\/?$/.test(endpoint.pathname)
  )
    return null;
  endpoint.pathname = "/__fake/background/generate";
  const egress = createEgress({ platformHosts: [], testHosts: env.OCW_EGRESS_TEST_HOSTS });
  const referenceRate = "openai/gpt-5-mini";
  const price = MODEL_PRICES[referenceRate];
  if (!price) return null;
  const expires = now.getTime() + 60000;
  const bound: PulseBound = {
    modelRevision: "mock/mock-1/ocw-bounded-v1",
    priceRevision: `fixture:${PRICE_TABLE_VERSION}:${referenceRate}`,
    price: Object.freeze({ ...price }),
    expires,
    retries: 0,
    auxiliaryCalls: 0,
    maximum: Object.freeze({ uncached: MAX_BYTES, cached: 0, output: 1, reasoning: 0 }),
    async receipt(generationId) {
      if (!z.uuid().safeParse(generationId).success) return null;
      const url = new URL("/__fake/background/receipt", endpoint);
      url.searchParams.set("generationId", generationId);
      const response = await egress.fetch(url, { method: "GET" }, { maxBytes: 1024, timeoutMs: 10000 });
      if (!response.ok) return null;
      const result = Usage.safeParse(await response.json());
      if (!result.success || result.data.generationId !== generationId) return null;
      return proof(bound, generationId, result.data.inputTokens);
    },
    async invoke(generationId, input, at, signal) {
      const bytes = Buffer.byteLength(input);
      if (
        !z.uuid().safeParse(generationId).success ||
        bytes < 1 ||
        bytes > MAX_BYTES ||
        at.getTime() >= expires ||
        signal?.aborted
      )
        throw new Error("Invalid bounded request");
      const response = await egress.fetch(
        endpoint,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "ocw-bounded-v1",
            generationId,
            input,
            maxInputTokens: MAX_BYTES,
            maxOutputTokens: 1,
            maxCalls: 1,
          }),
          ...(signal ? { signal } : {}),
        },
        { maxBytes: 1024, timeoutMs: 10000 },
      );
      if (!response.ok) throw new Error("No confirmed generation");
      const result = Usage.parse(await response.json());
      if (result.generationId !== generationId || result.inputTokens !== bytes)
        throw new Error("Unconfirmed generation identity");
      return proof(bound, generationId, bytes);
    },
  };
  issued.add(bound);
  return Object.freeze(bound);
}
