import {
  detectSensitive,
  hasBlockingFinding,
  Id,
  INTERNAL_SEARCH_LIMITS,
  ReviewRevision,
  type SharedFileRef,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { EmbeddingsClient } from "../../lib/embeddings";
import { HttpError } from "../../lib/errors";
import type { FileViewer, SharedItem } from "../../lib/file-refs";
import type { JobData } from "../../lib/jobs";
import {
  attachmentKindOf,
  cutChars,
  decodeText,
  EXTRACT_LIMITS,
  type ObjectStorage,
  pdfText,
} from "../artifact";
import { sharedBytes } from "../files";
import { chunkText } from "./chunks";
import { searchWorker } from "./worker-source";

type Job = JobData<"file_share.index">;
type Chunk = { text: string; embedding: number[] };
const limit = INTERNAL_SEARCH_LIMITS.documentBodyChars;
const maxBytes = INTERNAL_SEARCH_LIMITS.indexFileMaxBytes;
export async function pendingSharedIndex(core: Core, model: string): Promise<Job[]> {
  const { rows } = await core.db.pool.query("select * from app.pending_shared_index($1)", [model]);
  return rows.map((r) => ({
    organizationId: Id.parse(r.organization_id),
    itemId: Id.parse(r.item_id),
    generation: ReviewRevision.parse(r.generation),
    version: ReviewRevision.parse(r.version),
  }));
}

async function currentReader(core: Core, job: Job, ref: SharedFileRef) {
  const { organizationId, itemId, version, generation } = job;
  const rows = await core.db.withTenant(
    { organizationId, userId: null },
    async (tx) =>
      (await tx.execute(sql`select * from app.shared_index_readers(${itemId},${generation},${version})`))
        .rows,
  );
  for (const row of rows) {
    const viewer = { organizationId, userId: Id.parse(row.reader_id) };
    const item = await core.fileRefs?.resolveSharedItem?.(viewer, ref);
    if (item) return { viewer, item, previous: typeof row.index_model === "string" ? row.index_model : null };
  }
  return null;
}

async function extract(core: Core, storage: ObjectStorage | null, viewer: FileViewer, item: SharedItem) {
  const { name, type, bytes: sizeBytes } = item.file;
  const kind = attachmentKindOf({ filename: name, contentType: type, declaredType: type });
  if (!core.fileRefs || sizeBytes > maxBytes || !["text", "pdf"].includes(kind)) return null;
  const bytes = await sharedBytes({ core, fileRefs: core.fileRefs, storage }, viewer, item, maxBytes);
  let text = "";
  if (kind === "text") {
    const decoded = decodeText(bytes, { complete: true });
    if (!decoded) return null;
    text = decoded.text;
  } else {
    const pdf = await pdfText(bytes, {
      pages: EXTRACT_LIMITS.pdfPages,
      ms: EXTRACT_LIMITS.pdfMs,
      heapMb: EXTRACT_LIMITS.pdfHeapMb,
      chars: limit,
    });
    if (!pdf.ok) {
      if (pdf.code === "busy") throw new Error("Extractor busy");
      return null;
    }
    text = pdf.text;
  }
  const body = cutChars(`${name}\n${text}`.replaceAll("\u0000", ""), limit).text;
  return hasBlockingFinding(detectSensitive(body).findings) ? null : body;
}

/** Index a readable copy, never an owner's private source. Recheck before text leaves
 * the process, after external waits and in the final compare-and-publish transaction. */
export async function handleSharedIndex(
  core: Core,
  storage: ObjectStorage | null,
  client: EmbeddingsClient | null,
  job: Job,
) {
  const { itemId, version, generation } = job;
  const ref: SharedFileRef = { root: "shared", itemId, version, generation };
  const access = await currentReader(core, job, ref);
  if (!access) return;
  const { viewer, item, previous } = access;
  const current = async () => (await core.fileRefs?.resolveSharedItem?.(viewer, ref))?.digest === item.digest;
  let body: string | null;
  try {
    body = await extract(core, storage, viewer, item);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 404) return;
    throw error;
  }
  if (!(await current())) return;
  let model = body === null ? ":excluded" : ":words";
  const chunks: Chunk[] = [];
  const identity = body && client ? await client.modelInfo() : null;
  if (client && identity && body) {
    const passages = chunkText(body);
    for (let start = 0; start < passages.length; start += 32) {
      if (!(await current())) return;
      const batch = passages.slice(start, start + 32);
      const results = await client.embedTexts(batch, "passage");
      if (!(await current())) return;
      if (!results || results.length !== batch.length) {
        chunks.length = 0;
        break;
      }
      for (const [n, embedding] of results.entries()) chunks.push({ text: batch[n]!, embedding });
    }
    if ((await client.modelInfo()) !== identity) return;
    if (chunks.length === passages.length && chunks.length) model = identity;
  }
  // A temporary outage cannot evict an exact, usable index. The repair tick compares the live model again.
  if (model === ":words" && previous && previous !== ":excluded") return;
  await core.db.withTenant(viewer, async (tx) => {
    await tx.execute(sql`select app.share_epoch(true)`);
    if ((await core.fileRefs?.resolveSharedItem?.(viewer, ref, tx))?.digest !== item.digest) return;
    await tx.execute(sql`select app.store_shared_index(${itemId},${generation},${version},${item.digest},${previous},
     ${model},${body},${JSON.stringify(chunks)}::jsonb)`);
  });
}
export function registerSharedIndex(
  core: Core,
  storage: ObjectStorage | null,
  embeddings: EmbeddingsClient | null,
) {
  core.jobs.work(
    "file_share.index",
    searchWorker<Job>((data) => handleSharedIndex(core, storage, embeddings, data)),
    { localConcurrency: 1 },
  );
}
