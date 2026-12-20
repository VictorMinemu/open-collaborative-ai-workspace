import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { EmbeddingsClient } from "../../lib/embeddings";
import type { JobData } from "../../lib/jobs";
import { enqueueSharedVersion, sharedIndexKey } from "../../lib/shared-index-events";
import { enqueueSearchEmbed } from "./embed-jobs";
import { pendingSharedIndex } from "./shared-index";
import { reindexRun, searchJobKey } from "./worker-source";

type Backfill = JobData<"search.backfill">;
type Pending = {
  kind: JobData<"search.embed">["kind"] | JobData<"search.document">["kind"];
  id: string;
  source_version: number;
  cursor: string;
};
const BATCH = 100;

/** Hold the organization lock through commit. A minute tick and an administrator cannot start two walks. */
export async function enqueueBackfill(tx: Tx, core: Core, job: Backfill, run?: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`search.backfill:${job.organizationId}`},0))`,
  );
  const active =
    await tx.execute(sql`select 1 from pgboss.job where (name='search.backfill' or (name in ('search.embed','search.document') and singleton_key like 'search.reindex:%'))
     and state in ('created','retry','active') and data->>'organizationId'=${job.organizationId} limit 1`);
  if (active.rows.length) return null;
  return core.jobs.sendInTx(tx, "search.backfill", job, {
    singletonKey: run ?? `search.backfill:${job.organizationId}`,
  });
}

/** A time bucket can expire while the job is still waiting. A later sweep must
 * repair terminal failures, but leave created, running and retrying jobs alone. */
async function outstandingIndexJobs(tx: Tx, keys: string[]) {
  const { organizationId } = tenantOf(tx);
  const active = await tx.execute<{ singleton_key: string }>(sql`
    select singleton_key from pgboss.job
    where name in ('search.document','search.embed','file_share.index')
      and state in ('created','retry','active') and data->>'organizationId'=${organizationId}
      and singleton_key in (${sql.join(
        keys.map((key) => sql`${key}`),
        sql`,`,
      )})`);
  return new Set(active.rows.map((job) => job.singleton_key));
}

export async function handleSearchSweep(core: Core, embeddings: EmbeddingsClient | null) {
  // Word extraction must keep working through a model outage. A later tick will catch up on embeddings.
  const model = (await embeddings?.modelInfo()) ?? "";
  const shared = await pendingSharedIndex(core, model);
  for (const [organizationId, jobs] of Map.groupBy(shared, (job) => job.organizationId)) {
    await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const outstanding = await outstandingIndexJobs(tx, jobs.map(sharedIndexKey));
      for (const job of jobs) {
        if (!outstanding.has(sharedIndexKey(job))) await enqueueSharedVersion(core, tx, job);
      }
    });
  }
  const { rows } = await core.db.pool.query<{ organization_id: string }>(
    "select organization_id from app.search_pending_orgs($1,$2)",
    [model, 1000],
  );
  for (const { organization_id: organizationId } of rows) {
    await core.db.withTenant({ organizationId, userId: null }, (tx) =>
      enqueueBackfill(tx, core, { organizationId, model }),
    );
  }
}

export async function handleSearchBackfill(core: Core, job: Backfill, jobId?: string) {
  const { organizationId, model } = job;
  await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const run = await reindexRun(tx, organizationId, jobId);
    // The definer excludes sources for which the supplied model already has a chunk. A rebuild compares
    // against its unique run id (":" is not legal in a model id), so current chunks stay readable until replaced.
    const { rows } = await tx.execute(sql`select * from app.search_backfill_batch(
      ${organizationId},${run ?? model},${job.after ?? null},${BATCH})`);
    const pending = rows as Pending[];
    if (!pending.length) return;
    // Advance the original cursor even if every item on this page is already queued.
    const page = pending.map(({ kind, id, source_version: sourceVersion }) => ({
      kind,
      data: { organizationId, id, sourceVersion },
      key: searchJobKey({ kind, id, sourceVersion }, run),
    }));
    const outstanding = await outstandingIndexJobs(
      tx,
      page.map(({ key }) => key),
    );
    for (const { kind, data, key } of page) {
      if (outstanding.has(key)) continue;
      if (kind === "attachment" || kind === "card" || kind === "saved_file") {
        await core.jobs.sendInTx(
          tx,
          "search.document",
          { ...data, kind },
          {
            singletonKey: key,
            singletonSeconds: 60,
          },
        );
      } else if (model) {
        await enqueueSearchEmbed(tx, core, { ...data, kind }, run);
      }
    }
    const last = pending.at(-1);
    if (last && pending.length === BATCH)
      await core.jobs.sendInTx(
        tx,
        "search.backfill",
        { organizationId, model, after: last.cursor },
        {
          singletonKey: `${run ?? "search"}:backfill:${organizationId}:${last.cursor}`,
          singletonSeconds: 60,
        },
      );
  });
}
