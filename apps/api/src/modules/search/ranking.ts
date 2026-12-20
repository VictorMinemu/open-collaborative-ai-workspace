import type { RerankClient } from "../../lib/rerank";
import { rerankHits, type SearchOrder } from "./fusion";
import type { SearchHit } from "./hybrid";

/**
 * Run TEI outside every tenant transaction. A configured reranker sees only the resolver-filtered
 * shortlist. Its result is a hint for a fresh search, never a capability to return the earlier text.
 */
export async function prepareOrder(
  client: RerankClient | null,
  q: string,
  shortlist: () => Promise<SearchHit[]>,
): Promise<SearchOrder | undefined> {
  if (!client) return undefined;
  const original = await shortlist();
  if (original.length < 2) return undefined;
  const ranked = await rerankHits(client, q, original);
  return { original, ranked };
}
