import { randomUUID } from "node:crypto";
import { SEARCH_CORPORA, type SearchSettingsView } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { enqueueBackfill } from "./sweep";

export async function startReindex(
  tx: Tx,
  core: Core,
  auth: { organizationId: string; sessionId: string },
  model: string,
) {
  const { organizationId, sessionId } = auth;
  const jobId = await enqueueBackfill(tx, core, { organizationId, model }, `search.reindex:${randomUUID()}`);
  if (!jobId) throw conflict("A reindex is already running.", "reindex_running");
  await core.audit.record(tx, {
    action: "search.reindex",
    resourceType: "search",
    resourceId: organizationId,
    sessionId,
    metadata: { jobId },
  });
}

type Count = {
  corpus: (typeof SEARCH_CORPORA)[number];
  words: number;
  meaning_indexed: number;
  total: number;
};

/** The limited definer returns just four aggregates. No administrator ever enters a personal owner lens. */
export async function indexProgress(
  tx: Tx,
  organizationId: string,
  model: string,
  state: SearchSettingsView["meaning"]["state"],
) {
  const { rows } = await tx.execute<Count>(
    sql`select * from app.search_index_counts(${organizationId},${model})`,
  );
  const corpora = SEARCH_CORPORA.map((id) => {
    const row = rows.find((r) => r.corpus === id);
    if (!row) throw new Error("Missing search index counts");
    return {
      id,
      words: row.words,
      meaning: state === "not_set_up" ? null : { indexed: row.meaning_indexed, total: row.total },
    };
  });
  if (state === "not_set_up") return { corpora, backfill: null };
  const total = rows.reduce((sum, c) => sum + c.total, 0);
  const indexed = rows.reduce((sum, c) => sum + c.meaning_indexed, 0);
  // An explicit rebuild retains prior vectors. Track its own handoffs, not the count of readable old rows.
  const active = await tx.execute<{ manual: string | null }>(sql`
    select max(split_part(singleton_key,':',2)) filter(where singleton_key like 'search.reindex:%') as manual
    from pgboss.job where name in ('search.backfill','search.embed','search.document')
      and data->>'organizationId'=${organizationId} and state in ('created','retry','active')
    having count(*)>0`);
  const run = active.rows[0]?.manual;
  if (!run && !active.rows.length) return { corpora, backfill: null };
  let done = indexed;
  if (run) {
    const complete = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from pgboss.job where name='search.embed' and state='completed'
        and data->>'organizationId'=${organizationId} and singleton_key like ${`search.reindex:${run}:%`}`);
    done = Math.min(total, complete.rows[0]?.n ?? 0);
  }
  return { corpora, backfill: { done, total, paused: state === "unreachable" } };
}
