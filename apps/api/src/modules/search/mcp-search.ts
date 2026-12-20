import {
  INTERNAL_SEARCH_LIMITS,
  isSafeWorkspaceText,
  type OcwMcpArgs,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import type { EmbeddingsClient } from "../../lib/embeddings";
import type { RerankClient } from "../../lib/rerank";
import type { MemoryService } from "../memory";
import type { McpPrincipal } from "../ocw-mcp";
import { nextPage } from "./cursor";
import { rerankHits, type SearchOrder } from "./fusion";
import { hybridSearch, type SearchHit } from "./hybrid";
import { prepareEmbedding, type QueryEmbedding } from "./meaning";

import { type ReadableSet, readableSet } from "./readable";

type Search = OcwMcpArgs<"search">;
export type McpSearchDeps = {
  memory: MemoryService;
  embeddings: EmbeddingsClient | null;
  reranker: RerankClient | null;
};
export type McpSearchPlan = { embedding: QueryEmbedding | null; order?: SearchOrder | undefined };

function intersect(
  sets: readonly ReadableSet[],
  field: "conversationIds" | "memoryScopeIds" | "memoryFileIds",
) {
  const [first, ...others] = sets.map((s) => new Set(s[field]));
  return [...(first ?? [])].filter((id) => others.every((values) => values.has(id)));
}
export function mcpExcerpt(text: string) {
  const raw = text.replaceAll(SNIPPET_MARK_END, "").replaceAll(SNIPPET_MARK_START, "").trim();
  if (!raw || !isSafeWorkspaceText(raw)) return null;
  let size = 0,
    excerpt = "";
  for (const ch of raw) {
    size += Buffer.byteLength(ch);
    if (size > 512) break;
    excerpt += ch;
  }
  return excerpt.trim() || null;
}

/** The resource and audience intersection travels into both SQL ranking branches.
 * A private file is considered only for a single verified viewer. */
export async function searchForMcp(
  tx: Tx,
  core: Core,
  memory: MemoryService,
  principal: McpPrincipal,
  args: Search,
  limit: number,
  offset: number,
  plan?: McpSearchPlan,
) {
  const sets: ReadableSet[] = [];
  for (const userId of principal.readers)
    sets.push(await readableSet(tx, core, { userId, memory, includeMemory: args.kind === "memory" }));
  const permitted = (kind: "conversation" | "scope", id: string) =>
    principal.resources === null || principal.resources.some((r) => r.kind === kind && r.id === id);
  const readable: ReadableSet = {
    conversationIds: intersect(sets, "conversationIds").filter((id) => permitted("conversation", id)),
    memoryScopeIds: intersect(sets, "memoryScopeIds").filter((id) => permitted("scope", id)),
    memoryFileIds: intersect(sets, "memoryFileIds"),
    ownerUserId: principal.readers.length === 1 ? principal.userId : null,
  };
  const allowed = (kind: "attachment" | "saved") =>
    principal.resources?.filter((r) => r.kind === kind).map((r) => r.id) ?? null;
  return hybridSearch(tx, core, {
    readable,
    q: args.query,
    kinds: [args.kind],
    limit,
    mcp: {
      attachments: allowed("attachment"),
      saved: allowed("saved"),
      alone: principal.readers.length === 1,
    },
    ...(offset ? { cursor: nextPage({ q: args.query, section: args.kind }, offset) } : {}),
    embedding: plan?.embedding,
    order: plan?.order,
  });
}

export async function prepareMcpSearch(
  deps: McpSearchDeps,
  args: Search,
  shortlist: (plan: McpSearchPlan, limit: number) => Promise<SearchHit[]>,
) {
  const embedding = await prepareEmbedding(deps.embeddings, args.query).catch(() => null);
  if (!deps.reranker) return { embedding };
  const original = await shortlist({ embedding }, INTERNAL_SEARCH_LIMITS.rerankTop);
  const safe = original.map((row, index) => ({
    kind: row.kind,
    id: row.id,
    sourceVersion: row.sourceVersion,
    index,
    title: "",
    snippet: mcpExcerpt(row.snippet) ?? "",
  }));
  // A projection that cannot be safely presented never enters the inference request.
  // Preserve the original comparison keys so applyOrder can discard stale rankings.
  if (safe.length < 2 || safe.some((row) => !row.snippet)) return { embedding };
  const sorted = await rerankHits(deps.reranker, args.query, safe);
  return { embedding, order: { original, ranked: sorted.map((row) => original[row.index]!) } };
}
