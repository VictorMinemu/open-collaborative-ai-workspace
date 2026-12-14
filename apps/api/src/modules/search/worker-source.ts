import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobContext, JobData } from "../../lib/jobs";
import { withPersonalOwner } from "../memory";

type Source = JobData<"search.document"> | JobData<"search.embed">;

/** Only jobs may discover the owner. Never trust an owner from a request, a cursor or a job payload.
 * The lookup runs under a tenant without a user and the lens is scoped to this one source transaction. */
export async function withSearchSource<T>(core: Core, job: Source, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return core.db.withTenant({ organizationId: job.organizationId, userId: null }, async (tx) => {
    if (job.kind === "message" || job.kind === "card" || job.kind === "attachment") return fn(tx);
    const { rows } = await tx.execute(
      sql`select app.search_source_owner(${job.organizationId},${job.kind},${job.id}) as owner`,
    );
    const { owner } = rows[0] as { owner: string | null };
    return owner ? withPersonalOwner(tx, owner, () => fn(tx)) : fn(tx);
  });
}

/** A SQL driver error can include its bound source text. pg-boss records the thrown message on retry. */
export function searchWorker<T>(work: (data: T, ctx: JobContext) => Promise<void>) {
  return async (data: T, ctx: JobContext) => {
    try {
      await work(data, ctx);
    } catch {
      throw new Error("Search indexing failed");
    }
  };
}

/** Manual rebuilds have a fresh, server-minted singleton namespace. Normal jobs never carry it.
 * The payload schema remains identical and contains no client-controlled model or owner. */
export async function reindexRun(tx: Tx, organizationId: string, jobId?: string) {
  if (!jobId) return undefined;
  const { rows } = await tx.execute<{ run: string }>(sql`
    select split_part(singleton_key,':',2) as run from pgboss.job
     where id=${jobId}::uuid and name in ('search.backfill','search.document')
       and data->>'organizationId'=${organizationId} and singleton_key like 'search.reindex:%'`);
  const id = rows[0]?.run;
  return id ? `search.reindex:${id}` : undefined;
}
