import { INTERNAL_SEARCH_LIMITS } from "@ocw/contracts";
import type { SearchHit } from "./hybrid";

/** Keep “open the newest message” as the default action for a single-kind text search. */
export function bestMatches<
  T extends Pick<SearchHit, "kind" | "meaningOnly"> & Partial<Pick<SearchHit, "details">>,
>(hits: readonly T[]): T[] | undefined {
  const top = hits.slice(0, INTERNAL_SEARCH_LIMITS.bestMatches);
  return new Set(top.map((h) => (h.details?.sharedRef ? "shared" : h.kind))).size > 1 ||
    top.some((h) => h.meaningOnly)
    ? top
    : undefined;
}
