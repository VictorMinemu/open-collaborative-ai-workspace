import { type BoardFieldDef, cardMessageBody, INTERNAL_SEARCH_LIMITS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";
import {
  type AttachmentRow,
  AttachmentTooLargeError,
  attachmentKindOf,
  attachmentRowsForMessages,
  cutChars,
  decodeText,
  EXTRACT_LIMITS,
  type ObjectStorage,
  pdfText,
  readAttachmentBytes,
} from "../artifact";
import { liveAttachment, liveMessage } from "./sources";

type DocumentJob = JobData<"search.document">;
type Card = {
  kind: "card";
  title: string;
  conversationId: string;
  description: string;
  fields: Record<string, unknown>;
  defs: BoardFieldDef[];
};
type Saved = {
  kind: "saved_file";
  title: string;
  ownerId: string;
  version: number;
  sizeBytes: number;
  contentType: string;
  objectKey: string;
};
type Upload = { kind: "attachment"; title: string; row: AttachmentRow };
export type DocumentSource = Card | Saved | Upload;
const MAX_BYTES = INTERNAL_SEARCH_LIMITS.indexFileMaxBytes;
const MAX_CHARS = INTERNAL_SEARCH_LIMITS.documentBodyChars;
const clean = (text: string) => cutChars(text.replaceAll("\u0000", ""), MAX_CHARS).text;

/** Every candidate is joined to the current owner or live parent. Lock only in the short commit pass. */
export async function documentSource(
  tx: Tx,
  job: DocumentJob,
  lock = false,
): Promise<DocumentSource | undefined> {
  if (job.kind === "card") {
    const { rows } = await tx.execute(sql`
      select 'card' as kind,b.title,b.conversation_id as "conversationId",b.description,b.fields,board.fields as defs
      from app.board_cards b
      join app.boards board on board.conversation_id=b.conversation_id and board.organization_id=b.organization_id
      join app.messages m on m.id=b.message_id and m.organization_id=b.organization_id and m.conversation_id=b.conversation_id
      join app.conversations c on c.id=m.conversation_id and c.organization_id=m.organization_id
      where b.message_id=${job.id} and b.version=${job.sourceVersion} and ${liveMessage}
        and c.kind='channel' and c.layout='board'
      ${lock ? sql`for share of b,board,m,c` : sql``}`);
    return rows[0] as Card | undefined;
  }
  if (job.kind === "saved_file") {
    const { rows } = await tx.execute(sql`
      select 'saved_file' as kind,name as title,owner_user_id as "ownerId",version,size_bytes as "sizeBytes",
        content_type as "contentType",object_key as "objectKey"
      from app.saved_files where id=${job.id} and version=${job.sourceVersion}
      ${lock ? sql`for share` : sql``}`);
    return rows[0] as Saved | undefined;
  }
  if (job.sourceVersion !== 1) return undefined;
  const { rows } = await tx.execute(sql`
    select m.id,m.conversation_id from app.attachments a
    join app.messages m on m.id=a.message_id and m.organization_id=a.organization_id
    join app.conversations c on c.id=m.conversation_id and c.organization_id=m.organization_id
    where a.id=${job.id} and ${liveAttachment} and c.kind<>'work_session'
    ${lock ? sql`for share of a,m,c` : sql``}`);
  const parent = rows[0] as { id: string; conversation_id: string } | undefined;
  if (!parent) return undefined;
  const row = (await attachmentRowsForMessages(tx, [parent.id]))
    .get(parent.id)
    ?.find(
      (a) =>
        a.id === job.id &&
        a.conversationId === parent.conversation_id &&
        !a.workPromptId &&
        !a.purgedAt &&
        !a.deletedAt,
    );
  return row ? { kind: "attachment", title: row.filename, row } : undefined;
}

/** Resolve an immutable upload through Artifact, or Saved through the owner-only FileRef resolver. The object
 * read and the bounded PDF child run outside both tenant transactions. null means the source disappeared. */
export async function documentTextFor(
  core: Core,
  storage: ObjectStorage | null,
  job: DocumentJob,
  source: DocumentSource,
): Promise<string | null> {
  if (source.kind === "card") return clean(cardMessageBody(source));
  const row =
    source.kind === "attachment"
      ? source.row
      : {
          filename: source.title,
          declaredType: source.contentType,
          contentType: source.contentType,
          sizeBytes: source.sizeBytes,
        };
  const kind = attachmentKindOf(row);
  if (!storage || row.sizeBytes > MAX_BYTES || (kind !== "text" && kind !== "pdf")) return "";
  let bytes: Uint8Array;
  if (source.kind === "attachment") {
    try {
      bytes = await readAttachmentBytes(storage, source.row, "original", MAX_BYTES);
    } catch (error) {
      if (error instanceof AttachmentTooLargeError) return "";
      throw error;
    }
  } else {
    const result = await core.fileRefs?.readBytes(
      { organizationId: job.organizationId, userId: source.ownerId },
      { root: "saved", savedFileId: job.id },
      { maxBytes: MAX_BYTES },
    );
    if (!result) return null;
    if (result === "too_large") return "";
    if (result.description.version !== String(job.sourceVersion)) return null;
    bytes = result.bytes;
  }
  if (kind === "text") return clean(decodeText(bytes, { complete: true })?.text ?? "");
  const pdf = await pdfText(bytes, {
    pages: EXTRACT_LIMITS.pdfPages,
    ms: EXTRACT_LIMITS.pdfMs,
    heapMb: EXTRACT_LIMITS.pdfHeapMb,
    chars: MAX_CHARS,
  });
  if (!pdf.ok && pdf.code === "busy") throw new Error("Extractor busy");
  return pdf.ok ? clean(pdf.text) : "";
}

export function documentConversation(source: DocumentSource) {
  if (source.kind === "attachment") return source.row.conversationId;
  return source.kind === "card" ? source.conversationId : null;
}

export async function upsertSearchDocument(tx: Tx, job: DocumentJob, source: DocumentSource, body: string) {
  const key = { attachment: sql`attachment_id`, saved_file: sql`saved_file_id`, card: sql`card_message_id` }[
    source.kind
  ];
  const conversation = documentConversation(source);
  const owner = source.kind === "saved_file" ? source.ownerId : null;
  const { rows } = await tx.execute(sql`
    insert into app.search_documents as d
      (organization_id,source_kind,${key},conversation_id,owner_user_id,source_version,title,body)
    values (${job.organizationId},${source.kind},${job.id},${conversation},${owner},${job.sourceVersion},${source.title},${body})
    on conflict (${key}) do update set title=excluded.title,body=excluded.body,source_version=excluded.source_version,
      extracted_at=now(),conversation_id=excluded.conversation_id,owner_user_id=excluded.owner_user_id
    where d.organization_id=excluded.organization_id and d.source_version<=excluded.source_version returning id`);
  return (rows[0] as { id: string } | undefined)?.id;
}
