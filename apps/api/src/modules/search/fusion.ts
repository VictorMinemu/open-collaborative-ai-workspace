import { INTERNAL_SEARCH_LIMITS } from "@ocw/contracts";
import { type RerankClient, rerankTexts } from "../../lib/rerank";
import type { SearchHit } from "./hybrid";

type Ranked = Pick<SearchHit, "kind" | "id" | "snippet" | "title" | "sourceVersion"> &
  Partial<Pick<SearchHit, "details">>;
export const hitKey = (h: Ranked) =>
  h.details?.sharedRef
    ? `shared:${h.id}:${h.details.sharedRef.generation}:${h.sourceVersion}`
    : `${h.kind}:${h.id}:${h.sourceVersion}`;

/** First appearance breaks ties, so exact snippets win and a words-only result keeps its existing order. */
export function fuseRrf<T extends Ranked>(words: readonly T[], meaning: readonly T[]): T[] {
  const scored = new Map<string, { hit: T; score: number }>();
  for (const list of [words, meaning]) {
    const seen = new Set<string>();
    for (const [i, hit] of list.entries()) {
      const key = hitKey(hit);
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = scored.get(key) ?? { hit, score: 0 };
      entry.score += 1 / (INTERNAL_SEARCH_LIMITS.rrfK + i + 1);
      scored.set(key, entry);
    }
  }
  return [...scored.values()].sort((a, b) => b.score - a.score).map((r) => r.hit);
}

export async function rerankHits<T extends Ranked>(
  client: RerankClient | null,
  q: string,
  hits: readonly T[],
): Promise<T[]> {
  const top = hits.slice(0, INTERNAL_SEARCH_LIMITS.rerankTop);
  const order = await rerankTexts(
    client,
    q,
    top.map((hit) => [hit.title, hit.snippet].filter(Boolean).join("\n")),
  );
  return [...order.map((i) => top[i]!), ...hits.slice(top.length)];
}

/**
 * Re-run the resolver and live joins after inference. Only reuse the ordering if every selected
 * source, revision and snippet still matches. A revoked or edited item cannot influence the new order.
 */
export interface SearchOrder {
  original: readonly Ranked[];
  ranked: readonly Ranked[];
}

export function applyOrder<T extends Ranked>(hits: readonly T[], order?: SearchOrder): T[] {
  if (!order) return [...hits];
  const top = hits.slice(0, INTERNAL_SEARCH_LIMITS.rerankTop);
  if (
    order.original.length !== top.length ||
    top.some((h, i) => {
      const prev = order.original[i];
      return !prev || hitKey(h) !== hitKey(prev) || h.title !== prev.title || h.snippet !== prev.snippet;
    })
  )
    return [...hits];
  const lookup = new Map(top.map((h) => [hitKey(h), h]));
  return [...order.ranked.map((h) => lookup.get(hitKey(h))!), ...hits.slice(top.length)];
}
