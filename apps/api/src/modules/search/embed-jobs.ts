import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { EmbeddingsClient } from "../../lib/embeddings";
import type { JobData } from "../../lib/jobs";
import { chunkText } from "./chunks";
import { documentSource } from "./documents";
import { liveMessage, messageVersion } from "./sources";
import { searchWorker, withSearchSource } from "./worker-source";

type EmbedJob = JobData<"search.embed">;
type Source = { text: string; conversationId: string | null; ownerId: string | null; scopeId: string | null };

export async function enqueueSearchEmbed(tx: Tx, core: Core, data: EmbedJob, run?: string) {
  if (!core.env.OCW_EMBEDDINGS_URL) return null;
  return core.jobs.sendInTx(tx, "search.embed", data, {
    singletonKey: `${run ?? "search"}:embed:${data.kind}:${data.id}:${data.sourceVersion}`,
    singletonSeconds: 30,
  });
}

/** Read the revision in a new statement after acquiring the lock. An edit waiting on that row
 * writes its message_versions row in the very same transaction as the new body. */
async function sourceFor(tx: Tx, job: EmbedJob, lock: boolean): Promise<Source | undefined> {
  if (job.kind === "memory_file") {
    const { rows } = await tx.execute(sql`
      select concat_ws(chr(10), f.path, f.content) as text,null::uuid as "conversationId",
        f.personal_owner_user_id as "ownerId", f.scope_id as "scopeId"
      from app.memory_files f join app.memory_scopes s on s.organization_id=f.organization_id
        and s.id=f.scope_id and s.personal_owner_user_id is not distinct from f.personal_owner_user_id
      where f.id=${job.id} and f.deleted_at is null and f.version=${job.sourceVersion}
      ${lock ? sql`for update of f for share of s` : sql``}`);
    return rows[0] as Source | undefined;
  }
  if (job.kind === "document") {
    const d = (
      await tx.execute(sql`select source_kind as kind,coalesce(attachment_id,saved_file_id,card_message_id) as id
      from app.search_documents where id=${job.id} and source_version=${job.sourceVersion}`)
    ).rows[0] as Pick<JobData<"search.document">, "id" | "kind"> | undefined;
    if (!d) return undefined;
    const parent = await documentSource(tx, { ...job, ...d }, lock);
    if (!parent) return undefined;
    const conversation =
      parent.kind === "attachment"
        ? parent.row.conversationId
        : parent.kind === "card"
          ? parent.conversationId
          : null;
    const owner = parent.kind === "saved_file" ? parent.ownerId : null;
    const { rows } = await tx.execute(sql`
      select case when starts_with(body,title) then body else concat_ws(chr(10),title,nullif(body,'')) end as text,
        conversation_id as "conversationId",owner_user_id as "ownerId",null::uuid as "scopeId"
      from app.search_documents where id=${job.id} and source_version=${job.sourceVersion}
        and source_kind=${d.kind} and coalesce(attachment_id,saved_file_id,card_message_id)=${d.id}::uuid
        and conversation_id is not distinct from ${conversation}::uuid
        and owner_user_id is not distinct from ${owner}::uuid and title=${parent.title}
      ${lock ? sql`for update` : sql``}`);
    return rows[0] as Source | undefined;
  }
  if (lock) await tx.execute(sql`select id from app.messages where id=${job.id} for update`);
  const result = await tx.execute(sql`
    select m.body as text,m.conversation_id as "conversationId",null::uuid as "ownerId",null::uuid as "scopeId"
    from app.messages m join app.conversations c on c.id=m.conversation_id and c.organization_id=m.organization_id
    where m.id=${job.id} and ${liveMessage} and m.body<>'' and c.kind<>'work_session'
      and ${messageVersion}=${job.sourceVersion}`);
  return result.rows[0] as Source | undefined;
}

export async function handleSearchEmbed(core: Core, embeddings: EmbeddingsClient | null, job: EmbedJob) {
  if (!embeddings) return;
  const model = await embeddings.modelInfo();
  if (!model) throw new Error("Search model unavailable");
  const read = () => withSearchSource(core, job, (tx) => sourceFor(tx, job, false));
  const source = await read();
  if (!source) return;
  const chunks = chunkText(source.text);
  if (!chunks.length) return;
  const unchanged = (fresh: Source | undefined) =>
    fresh &&
    fresh.text === source.text &&
    fresh.ownerId === source.ownerId &&
    fresh.conversationId === source.conversationId &&
    fresh.scopeId === source.scopeId;
  const vectors: number[][] = [];
  for (let start = 0; start < chunks.length; start += 32) {
    const batch = await embeddings.embedTexts(chunks.slice(start, start + 32), "passage");
    if (!batch) throw new Error("Search embedding unavailable");
    // Recheck after each provider call before transmitting more text or committing any result.
    if (!unchanged(await read())) return;
    vectors.push(...batch);
  }
  if ((await embeddings.modelInfo()) !== model) throw new Error("Search model changed");
  await withSearchSource(core, job, async (tx) => {
    const fresh = await sourceFor(tx, job, true);
    if (!fresh || !unchanged(fresh)) return;
    await tx.execute(sql`delete from app.search_chunks where source_kind=${job.kind}
      and coalesce(message_id,document_id,memory_file_id)=${job.id}::uuid`);
    const rows = chunks.map(
      (text, i) => sql`(${job.organizationId},${job.kind},
      ${job.kind === "message" ? job.id : null},${job.kind === "document" ? job.id : null},
      ${job.kind === "memory_file" ? job.id : null},${fresh.conversationId},${fresh.ownerId},
      ${fresh.scopeId},${job.sourceVersion},${i},${model},${JSON.stringify(vectors[i])}::public.halfvec(1024),${text})`,
    );
    await tx.execute(sql`insert into app.search_chunks
      (organization_id,source_kind,message_id,document_id,memory_file_id,conversation_id,owner_user_id,
       memory_scope_id,source_version,chunk_no,model_id,embedding,text) values ${sql.join(rows, sql`,`)}`);
  });
}

export function registerSearchEmbedJobs(core: Core, embeddings: EmbeddingsClient | null): void {
  core.jobs.work(
    "search.embed",
    searchWorker<EmbedJob>((data) => handleSearchEmbed(core, embeddings, data)),
    { localConcurrency: 2 },
  );
  if (!embeddings) return;
  // Both observers run inside the original chat write, so rollback also removes the job. No chat → search cycle.
  core.chatEvents.onMessagePosted(async (tx, { conv, message }) => {
    if (message.body)
      await enqueueSearchEmbed(tx, core, {
        organizationId: conv.organizationId,
        kind: "message",
        id: message.id,
        sourceVersion: 1,
      });
  });
  core.chatEvents.onMessageEdited(async (tx, { conv, message }) => {
    if (!message.body) return;
    const revision = await tx.execute(
      sql`select ${messageVersion} as v from app.messages m where m.id=${message.id}`,
    );
    const current = revision.rows[0] as { v: number } | undefined;
    if (current)
      await enqueueSearchEmbed(tx, core, {
        organizationId: conv.organizationId,
        kind: "message",
        id: message.id,
        sourceVersion: current.v,
      });
  });
}
