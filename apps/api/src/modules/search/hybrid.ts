import {
  type BotSearchKind,
  INTERNAL_SEARCH_LIMITS,
  type SearchQuery,
  type SharedFileRef,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { nextPage, pageOffset } from "./cursor";
import { applyOrder, fuseRrf, type SearchOrder } from "./fusion";
import { meaningCandidates, type QueryEmbedding } from "./meaning";
import type { ReadableSet } from "./readable";
import { HEADLINE_FRAGMENT, HEADLINE_WHOLE, pickSnippet, tsQuery, WHOLE_BODY_MAX } from "./service";
import { filterSharedHits, sharedScope } from "./shared-candidates";
import { readableSources } from "./sources";

export interface SearchInput {
  q: string;
  readable: ReadableSet;
  /** Additional external target selection. It can only narrow the resolver's readable set. */
  mcp?: { attachments: string[] | null; saved: string[] | null; alone: boolean };
  kinds: readonly BotSearchKind[];
  filters?: Pick<SearchQuery, "after" | "before" | "in" | "from">;
  cursor?: string;
  embedding?: QueryEmbedding | null | undefined;
  order?: SearchOrder | undefined;
  limit: number;
}
export interface SearchHit {
  kind: BotSearchKind;
  id: string;
  title: string;
  snippet: string;
  at: string;
  conversationId: string | null;
  messageId: string | null;
  scopeId: string | null;
  sourceVersion: number;
  details: {
    seq?: number;
    threadRootId?: string | null;
    authorKind?: "user" | "agent" | "system";
    authorId?: string | null;
    column?: string | null;
    contentType?: string;
    sharedRef?: SharedFileRef;
    outsideContent?: boolean;
  };
  markedTitle?: string;
  meaningOnly?: boolean;
}

/** Only caller-readable items excluded by the audience. Do not score, load snippets or reveal their kinds. */
export async function countWordMatches(tx: Tx, input: SearchInput) {
  if (!input.kinds.length) return 0;
  const result = await tx.execute(sql`select count(*)::int as n from (${readableSources(input)}) s
    where s.tsv @@ ${tsQuery(input.q)}`);
  return (result.rows[0] as { n: number }).n;
}

async function wordCandidates(
  tx: Tx,
  input: SearchInput,
  more?: { skip: readonly SearchHit[]; offset: number; take: number },
) {
  if (!input.kinds.length) return [];
  const result = await tx.execute(sql`
    with q as (select ${tsQuery(input.q)} as query),
    ranked as materialized (
      select s.id, s.kind, s.version as "sourceVersion", s.at, s.title, s.conversation_id as "conversationId",
        s.message_id as "messageId", s.scope_id as "scopeId", s.details, ts_rank(s.tsv,q.query) as rank,
        replace(replace(s.body, ${SNIPPET_MARK_START}, ''), ${SNIPPET_MARK_END}, '') as text
      from (${readableSources(input)}) s,q
      where s.tsv @@ q.query
        ${more ? sql`and ((case when s.details ? 'sharedRef' then 'shared' else s.kind end) || ':' || s.id::text) <> all(${`{${more.skip.map((h) => `${h.details.sharedRef ? "shared" : h.kind}:${h.id}`).join(",")}}`}::text[])` : sql``}
      order by rank desc,s.at desc,s.id,s.kind
      limit ${more?.take ?? INTERNAL_SEARCH_LIMITS.textCandidates} offset ${more?.offset ?? 0}
    )
    select r.id,r.kind,r."sourceVersion",r.at,r.title,r."conversationId",r."messageId",r."scopeId",r.details,
      case when r.kind='card' then ts_headline('app.ocw_simple',replace(replace(r.title,${SNIPPET_MARK_START},''),${SNIPPET_MARK_END},''),q.query,${HEADLINE_WHOLE})
        else r.title end as "markedTitle",
      ts_headline('app.ocw_simple',r.text,q.query,o.opts) as simple,
      ts_headline('app.ocw_es',r.text,q.query,o.opts) as es,
      ts_headline('app.ocw_en',r.text,q.query,o.opts) as en
    from ranked r,q,lateral (select case when char_length(r.text)<=${WHOLE_BODY_MAX}
      then ${HEADLINE_WHOLE}::text else ${HEADLINE_FRAGMENT}::text end as opts) o
    order by r.rank desc,r.at desc,r.id,r.kind`);
  const rows = result.rows as (Omit<SearchHit, "snippet"> & { simple: string; es: string; en: string })[];
  return rows.map(({ simple, es, en, ...r }) => ({
    ...r,
    at: new Date(r.at).toISOString(),
    snippet: pickSnippet([simple, es, en]),
  }));
}

export async function hybridSearch(tx: Tx, core: Core, input: SearchInput) {
  const scope = sharedScope(tx, input);
  const page = { ...input, section: input.kinds.join(",") + (scope ? `.${scope}` : "") };
  const offset = pageOffset(page);
  const words = await wordCandidates(tx, input);
  const meaning = await meaningCandidates(tx, core, {
    ...input,
    limit: INTERNAL_SEARCH_LIMITS.meaningCandidates,
  });
  const fused = applyOrder(fuseRrf(words, meaning), input.order);
  const window = fused.slice(offset, offset + input.limit + 1);
  // Keyword results can extend past the fusion window. Exclude all previously ranked sources, including
  // those promoted by semantic similarity, so the text tail never repeats them.
  if (window.length <= input.limit && words.length === INTERNAL_SEARCH_LIMITS.textCandidates) {
    window.push(
      ...(await wordCandidates(tx, input, {
        skip: fused,
        offset: Math.max(0, offset - fused.length),
        take: input.limit + 1 - window.length,
      })),
    );
  }
  return {
    hits: await filterSharedHits(tx, core, window.slice(0, input.limit)),
    meaning: meaning.length > 0,
    nextCursor: window.length > input.limit ? nextPage(page, offset + input.limit) : null,
  };
}
