import {
  type AgentChannelRecall,
  INTERNAL_SEARCH_LIMITS,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
  splitSnippet,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import {
  HEADLINE_FRAGMENT,
  HEADLINE_WHOLE,
  pickSnippet,
  tsQuery,
  utcDay,
  uuidArray,
  WHOLE_BODY_MAX,
} from "./service";
import { liveMessage, messageOutside } from "./sources";

type HistoryRow = {
  id: string;
  conversation_id: string;
  created_at: string;
  outside_content: boolean;
  simple: string;
  es: string | null;
  en: string | null;
};

/** Group first so a very long thread cannot consume the whole conversation budget. The second
 * branch is an aggregate over the asker's withheld conversations, never their text or names. */
export async function conversationSnippets(
  tx: Tx,
  input: Pick<AgentChannelRecall, "query" | "from" | "to">,
  readable: readonly string[],
  withheld: readonly string[],
) {
  const q = input.query ? tsQuery(input.query) : null;
  const filters = sql`${liveMessage} and m.body<>''
    ${q ? sql`and m.search_tsv @@ ${q}` : sql``}
    ${input.from ? sql`and m.created_at>=${utcDay(input.from)}::timestamptz` : sql``}
    ${input.to ? sql`and m.created_at<${utcDay(input.to, 1)}::timestamptz` : sql``}`;
  const hidden = withheld.length
    ? ((
        await tx.execute<{ n: number }>(sql`
    select count(distinct m.conversation_id)::int as n from app.messages m
    where m.conversation_id=any(${uuidArray(withheld)}) and ${filters}`)
      ).rows[0]?.n ?? 0)
    : 0;
  const { rows } = await tx.execute<HistoryRow>(sql`
    with latest as materialized (
      select m.conversation_id,max(m.created_at) as at from app.messages m
      where m.conversation_id=any(${uuidArray(readable)}) and ${filters}
      group by m.conversation_id order by at desc,m.conversation_id limit ${INTERNAL_SEARCH_LIMITS.botLimit}
    )
    select m.id,l.conversation_id,m.created_at,m.outside_content,
      ${
        q
          ? sql`
        ts_headline('app.ocw_simple',m.text,${q},o.opts) as simple,
        ts_headline('app.ocw_es',m.text,${q},o.opts) as es,
        ts_headline('app.ocw_en',m.text,${q},o.opts) as en`
          : sql`left(m.text,401) as simple,null::text as es,null::text as en`
      }
    from latest l cross join lateral (
      select m.id,m.created_at,${messageOutside} as outside_content,
        replace(replace(m.body,${SNIPPET_MARK_START},''),${SNIPPET_MARK_END},'') as text
      from app.messages m where m.conversation_id=l.conversation_id and ${filters}
      order by m.created_at desc,m.id desc limit ${INTERNAL_SEARCH_LIMITS.recallSnippets}
    ) m cross join lateral (select case when char_length(m.text)<=${WHOLE_BODY_MAX}
      then ${HEADLINE_WHOLE}::text else ${HEADLINE_FRAGMENT}::text end as opts) o
    order by l.at desc,l.conversation_id,m.created_at desc,m.id desc`);
  return {
    hidden,
    hits: rows.map((row) => ({
      kind: "message" as const,
      id: row.id,
      conversationId: row.conversation_id,
      details: { outsideContent: row.outside_content },
      at: new Date(row.created_at).toISOString(),
      snippet: splitSnippet(pickSnippet([row.simple, row.es, row.en]))
        .map((r) => r.text)
        .join(""),
    })),
  };
}
