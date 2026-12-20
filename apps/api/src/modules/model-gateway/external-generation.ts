import { generateText } from "ai";
import { z } from "zod";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { egressFor } from "../../lib/egress";
import { buildModelMessages, type ExternalSource } from "../ai-chat";
import type { ExternalQuote, ExternalUsage } from "./external-pricing";
import { createModelGateway, type ResolvedModel } from "./index";

const Wire = z.strictObject({
  model: z.string(),
  max_tokens: z.int().positive(),
  messages: z.tuple([
    z.strictObject({ role: z.literal("system"), content: z.string() }),
    z.strictObject({ role: z.literal("user"), content: z.string() }),
  ]),
});
export function checkExternalWire(body: string, quote: ExternalQuote) {
  const t = quote.tariff;
  if (Buffer.byteLength(body, "utf8") + 128 > t.maxInput || t.maxReasoning !== 0) return false;
  try {
    const parsed = Wire.safeParse(JSON.parse(body));
    return parsed.success && parsed.data.model === t.model.modelId && parsed.data.max_tokens === t.maxOutput;
  } catch {
    return false;
  }
}
const Meter = z.object({
  model: z.string(),
  usage: z.object({
    prompt_tokens: z.int32().nonnegative(),
    completion_tokens: z.int32().nonnegative(),
    total_tokens: z.int32().nonnegative(),
    completion_tokens_details: z.object({ reasoning_tokens: z.int32().nonnegative().optional() }).nullish(),
  }),
  choices: z
    .array(
      z.object({
        finish_reason: z.string(),
        message: z.object({
          role: z.literal("assistant"),
          content: z.string().nullable(),
          tool_calls: z.unknown().optional(),
          function_call: z.unknown().optional(),
          reasoning: z.unknown().optional(),
          reasoning_content: z.unknown().optional(),
        }),
      }),
    )
    .length(1),
});
type Result = { attempted: boolean; usage: ExternalUsage | null; text: string | null };
export interface ExternalGeneration {
  organizationId: string;
  quote: ExternalQuote;
  input: ExternalSource;
  consume: () => Promise<boolean>;
}
/** A single tool-free, non-streamed call. Consume the reservation after serialization, at the fetch boundary.
 * No SDK exception, body or URL is returned to a cell, log or trace. A failure after consume holds the full price. */
export async function generateExternal(core: Core, request: ExternalGeneration): Promise<Result> {
  const { quote, input, organizationId } = request;
  const t = quote.tariff;
  const result: Result = { attempted: false, usage: null, text: null };
  const deadline = AbortSignal.timeout(25000);
  let transportAccepted = false;
  const guarded: typeof fetch = async (url, init) => {
    if (
      result.attempted ||
      (t.model.backend === "org_key" &&
        quote.targetDigest !==
          sha256Hex(new URL(typeof url === "string" || url instanceof URL ? url : url.url).href)) ||
      deadline.aborted ||
      init?.method !== "POST" ||
      typeof init.body !== "string" ||
      !checkExternalWire(init.body, quote)
    )
      throw new Error("Unverified generation");
    if (!(await request.consume())) throw new Error("Expired operation");
    result.attempted = true;
    const headers = new Headers(init.headers);
    headers.set("x-ocw-model-revision", t.providerRevision);
    headers.set("x-ocw-max-billable-input", String(t.maxInput));
    headers.set("x-ocw-max-billable-reasoning", "0");
    const response = await egressFor(core.env).fetch(
      url,
      { ...init, headers, signal: deadline },
      { maxBytes: 262144, timeoutMs: 25000 },
    );
    if (!response.ok) throw new Error("Generation uncertain");
    const parsed = Meter.safeParse(await response.clone().json());
    if (
      !parsed.success ||
      parsed.data.model !== t.model.modelId ||
      (t.model.backend === "org_key" && response.headers.get("x-ocw-model-revision") !== t.providerRevision)
    )
      throw new Error("Unverified receipt");
    const { usage, choices } = parsed.data;
    const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;
    if (
      usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens ||
      reasoning > usage.completion_tokens
    )
      throw new Error("Incomplete receipt");
    result.usage = { input: usage.prompt_tokens, output: usage.completion_tokens - reasoning, reasoning };
    const choice = choices[0],
      m = choice?.message;
    transportAccepted =
      !!m &&
      choice?.finish_reason === "stop" &&
      !m.tool_calls &&
      !m.function_call &&
      !m.reasoning &&
      !m.reasoning_content &&
      reasoning === 0;
    return response;
  };
  try {
    const gateway = createModelGateway(core, { fetch: guarded });
    const model: ResolvedModel = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
      gateway.resolveExternal(tx, t.model),
    );
    if (
      typeof model.model === "string" ||
      !model.allowsMaxOutputTokens ||
      Object.keys(model.hostedTools).length
    )
      return result;
    const prompt = buildModelMessages(input);
    const response = await generateText({
      model: model.model,
      instructions: prompt.instructions,
      messages: prompt.messages,
      maxRetries: 0,
      maxOutputTokens: t.maxOutput,
      abortSignal: deadline,
      telemetry: { isEnabled: false, recordInputs: false, recordOutputs: false },
    });
    if (
      transportAccepted &&
      response.finishReason === "stop" &&
      response.content.every((c) => c.type === "text")
    )
      result.text = response.text.trim();
  } catch {
    /* All failure information is represented by attempted and the independently validated receipt. */
  }
  return result;
}
