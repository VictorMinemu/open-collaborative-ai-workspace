import { INTERNAL_SEARCH_LIMITS, SNIPPET_MARK_END, SNIPPET_MARK_START } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { EmbeddingsClient } from "../../lib/embeddings";
import type { SearchHit, SearchInput } from "./hybrid";
import { pickSnippet, tsQuery, uuidArray } from "./service";
import { readableSources } from "./sources";

// Ranking alone will always return neighbors, even for an unrelated term. Keep nearly orthogonal
// vectors out of both the displayed results and the count that drives window expansion.
const MAX_MEANING_DISTANCE = 1 - 0.35;

export interface QueryEmbedding {
  model: string;
  vector: number[];
}

/** Capture one model identity for both passes of a reranked query. No network I/O in a tenant transaction. */
export async function prepareEmbedding(
  client: EmbeddingsClient | null,
  q: string,
): Promise<QueryEmbedding | null> {
  if (!client || !q) return null;
  const model = await client.modelInfo();
  if (!model) return null;
  const vector = (await client.embedTexts([q], "query"))?.[0];
  return vector && (await client.modelInfo()) === model ? { model, vector } : null;
}

export async function meaningCandidates(tx: Tx, _core: Core, input: SearchInput): Promise<SearchHit[]> {
  const { embedding, readable } = input;
  if (!embedding || !input.kinds.length || input.limit < 1) return [];
  await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
  await tx.execute(sql`set local hnsw.ef_search = 100`);
  const vector = sql`${JSON.stringify(embedding.vector)}::public.halfvec(1024)`;
  const limit = Math.min(input.limit, INTERNAL_SEARCH_LIMITS.meaningCandidates);
  // The index can reject callers' inaccessible scopes immediately. The source join also verifies current
  // membership, parent, revision and any date/author filters before LIMIT. Re-sort relaxed HNSW output.
  type Candidate = Omit<SearchHit, "snippet"> & { text: string; scanned: number };
  const nearest = (budget: number) =>
    tx.execute<Candidate>(sql`
    with nearest as materialized (
      select s.id,s.kind,s.version as "sourceVersion",s.at,s.title,s.conversation_id as "conversationId",
        s.message_id as "messageId",s.scope_id as "scopeId",s.details,c.text,c.chunk_no,
        not (s.tsv @@ ${tsQuery(input.q)}) as "meaningOnly",
        c.embedding operator(public.<=>) ${vector} as distance
      from app.search_chunks c
      join (${readableSources(input)}) s
        on c.source_kind=case s.kind when 'message' then 'message' when 'memory' then 'memory_file' else 'document' end
        and coalesce(c.message_id,c.document_id,c.memory_file_id)=coalesce(s.document_id,s.id)
        and c.source_version=s.version and c.conversation_id is not distinct from s.conversation_id
        and c.memory_scope_id is not distinct from s.scope_id and c.owner_user_id is not distinct from s.owner_id
      where c.model_id=${embedding.model}
        and (c.conversation_id=any(${uuidArray(readable.conversationIds)})
          or c.memory_file_id=any(${uuidArray(readable.memoryFileIds)})
          or (c.source_kind='document' and c.owner_user_id=${readable.ownerUserId}::uuid))
      order by c.embedding operator(public.<=>) ${vector}
      limit ${budget}
    ), best as (
      select distinct on(kind,id) * from nearest order by kind,id,distance,chunk_no
    )
    select id,kind,"sourceVersion",at,title,"conversationId","messageId","scopeId",details,text,"meaningOnly",
      (select count(*)::int from nearest where distance < ${MAX_MEANING_DISTANCE}) as scanned
    from best where distance < ${MAX_MEANING_DISTANCE} order by distance,at desc,id,kind limit ${limit}`);
  // HNSW ranks chunks, while the result limit counts sources. Expand only when a full window of
  // matching chunks still has too few distinct sources. Bound the work even for highly repetitive data.
  const maxScan = 16_384;
  let budget = 4 * limit;
  let { rows } = await nearest(budget);
  while (rows.length < limit && rows[0]?.scanned === budget && budget < maxScan) {
    budget = Math.min(budget * 4, maxScan);
    rows = (await nearest(budget)).rows;
  }
  return rows.map(({ text, scanned: _scanned, ...hit }) => ({
    ...hit,
    at: new Date(hit.at).toISOString(),
    snippet: pickSnippet([text.replaceAll(SNIPPET_MARK_START, "").replaceAll(SNIPPET_MARK_END, "")]),
  }));
}
