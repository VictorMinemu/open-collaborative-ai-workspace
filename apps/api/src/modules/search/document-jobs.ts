import { isDeepStrictEqual } from "node:util";
import type { Core } from "../../core";
import type { EmbeddingsClient } from "../../lib/embeddings";
import type { JobData } from "../../lib/jobs";
import type { ObjectStorage } from "../artifact";
import { documentConversation, documentSource, documentTextFor, upsertSearchDocument } from "./documents";
import { enqueueSearchEmbed } from "./embed-jobs";
import { handleSearchBackfill, handleSearchSweep } from "./sweep";
import {
  INDEX_WORKERS,
  lockSearchConversation,
  reindexRun,
  searchWorker,
  withSearchSource,
} from "./worker-source";

export async function handleSearchDocument(
  core: Core,
  storage: ObjectStorage | null,
  job: JobData<"search.document">,
  jobId?: string,
) {
  const source = await withSearchSource(core, job, (tx) => documentSource(tx, job));
  if (!source) return;
  const body = await documentTextFor(core, storage, job, source);
  if (body === null) return;
  await withSearchSource(core, job, async (tx) => {
    if (!(await lockSearchConversation(tx, job.organizationId, documentConversation(source)))) return;
    const current = await documentSource(tx, job, true);
    if (!current || !isDeepStrictEqual(current, source)) return;
    const id = await upsertSearchDocument(tx, job, current, body);
    if (id)
      await enqueueSearchEmbed(
        tx,
        core,
        { organizationId: job.organizationId, id, kind: "document", sourceVersion: job.sourceVersion },
        await reindexRun(tx, job.organizationId, jobId),
      );
  });
}

export function registerSearchDocumentJobs(
  core: Core,
  storage: ObjectStorage | null,
  embeddings: EmbeddingsClient | null,
): void {
  core.jobs.work(
    "search.document",
    searchWorker<JobData<"search.document">>((data, ctx) =>
      handleSearchDocument(core, storage, data, ctx.jobId),
    ),
    INDEX_WORKERS,
  );
  core.jobs.work(
    "search.backfill",
    searchWorker<JobData<"search.backfill">>((data, ctx) => handleSearchBackfill(core, data, ctx.jobId)),
  );
  core.jobs.work(
    "search.sweep",
    searchWorker(() => handleSearchSweep(core, embeddings)),
  );
  core.jobs.schedule("search.sweep", "* * * * *");
}
