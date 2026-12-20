import { z } from "zod";
import type { Env } from "../config/env";
import { inferenceEndpoint, inferenceModelInfo } from "./embeddings";

export interface RerankClient {
  modelInfo?(): Promise<string | null>;
  rank(query: string, texts: readonly string[]): Promise<unknown>;
}

export function createRerankClient(env: Pick<Env, "OCW_RERANKER_URL">): RerankClient | null {
  const operator = { OCW_RERANKER_URL: env.OCW_RERANKER_URL };
  const rerank = inferenceEndpoint(operator, "rerank");
  const info = inferenceEndpoint(operator, "info");
  return rerank && info
    ? { modelInfo: () => inferenceModelInfo(info), rank: (query, texts) => rerank({ query, texts }) }
    : null;
}

/** Shared by internal search and the reader. A partial or malformed ranking never drops or duplicates a hit. */
export async function rerankTexts(
  client: RerankClient | null,
  query: string,
  texts: readonly string[],
): Promise<number[]> {
  const order = texts.map((_, index) => index);
  if (!client || texts.length < 2) return order;
  const ranked = z
    .array(
      z.object({
        index: z.int().nonnegative().lt(texts.length),
        score: z.number(),
      }),
    )
    .length(texts.length)
    .safeParse(await client.rank(query, texts).catch(() => null));
  if (!ranked.success || new Set(ranked.data.map((row) => row.index)).size !== texts.length) return order;
  return ranked.data.sort((a, b) => b.score - a.score || a.index - b.index).map((row) => row.index);
}
