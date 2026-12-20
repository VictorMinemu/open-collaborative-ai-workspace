import { z } from "zod";
import type { Env } from "../config/env";
import { readCapped } from "./egress";

/**
 * TEI is operator-controlled infrastructure, like Whisper. Bind a single endpoint from validated process
 * configuration. No request, admin setting, service redirect or model output can choose the destination.
 */
export function inferenceEndpoint(
  env: Pick<Env, "OCW_EMBEDDINGS_URL"> | Pick<Env, "OCW_RERANKER_URL">,
  endpoint: "embed" | "rerank" | "info",
) {
  const base = "OCW_EMBEDDINGS_URL" in env ? env.OCW_EMBEDDINGS_URL : env.OCW_RERANKER_URL;
  if (!base) return null;
  const url = `${base}/${endpoint}`;
  return async (body?: object, timeoutMs = 1500): Promise<unknown> => {
    try {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        ...(body
          ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const data = await readCapped(response, endpoint === "embed" ? 1024 * 1024 : 64 * 1024);
      return data.truncated ? null : JSON.parse(data.text);
    } catch {
      // This service is optional. Never log text, responses, URLs or provider exceptions.
      return null;
    }
  };
}

const ModelInfo = z.object({
  model_id: z
    .string()
    .max(256)
    .regex(/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?$/),
  model_sha: z
    .string()
    .regex(/^[0-9a-f]{12,64}$/i)
    .nullish(),
});
const VECTOR_DIMENSIONS = 1024;
// Half of binary16's smallest subnormal rounds to zero. Remove such components here, before
// checking for a valid cosine vector and before PostgreSQL parses the wire representation.
const HalfComponent = z
  .number()
  .min(-65504)
  .max(65504)
  .transform((x) => (Math.abs(x) <= 2 ** -25 ? 0 : x));
const Vector = z.array(HalfComponent).min(1).max(VECTOR_DIMENSIONS);

export async function inferenceModelInfo(info: NonNullable<ReturnType<typeof inferenceEndpoint>>) {
  const parsed = ModelInfo.safeParse(await info());
  if (!parsed.success) return null;
  const { model_id, model_sha } = parsed.data;
  const id = model_sha ? `${model_id}@${model_sha.slice(0, 12)}` : model_id;
  return id.length <= 256 ? id : null;
}

export interface EmbeddingsClient {
  modelInfo(): Promise<string | null>;
  embedTexts(texts: readonly string[], role: "query" | "passage"): Promise<number[][] | null>;
}

export function createEmbeddingsClient(
  env: Pick<Env, "OCW_EMBEDDINGS_URL"> & Partial<Pick<Env, "OCW_EMBEDDINGS_MODEL">>,
): EmbeddingsClient | null {
  const info = inferenceEndpoint(env, "info");
  const embed = inferenceEndpoint(env, "embed");
  if (!info || !embed) return null;
  let model = env.OCW_EMBEDDINGS_MODEL;
  return {
    async modelInfo() {
      const identity = await inferenceModelInfo(info);
      if (identity) model = identity.split("@")[0];
      return identity;
    },
    async embedTexts(texts, role) {
      if (!texts.length) return [];
      // E5 distinguishes a query from a passage with an input prefix. BGE-M3 takes the raw text.
      const inputs = model?.toLowerCase() === "baai/bge-m3" ? texts : texts.map((text) => `${role}: ${text}`);
      const parsed = z
        .array(Vector)
        .length(texts.length)
        .safeParse(await embed({ inputs }, role === "query" ? 1500 : 15000));
      if (!parsed.success) return null;
      const dimensions = parsed.data[0]?.length;
      for (const vector of parsed.data) {
        if (vector.length !== dimensions || !vector.some((x) => x !== 0)) return null;
        // Padding with zeros preserves cosine distances, even across differently sized deployments.
        while (vector.length < VECTOR_DIMENSIONS) vector.push(0);
      }
      return parsed.data;
    },
  };
}
