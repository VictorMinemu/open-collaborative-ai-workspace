import { canonicalJson, Id, type SharedFile, SharedFileRef } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import type { SearchHit, SearchInput } from "./hybrid";
import type { ReadableSet } from "./readable";

/** The projection resolver runs before SQL scoring. Item IDs, unlike Saved IDs, name
 * a particular approved path. The two namespaces are never interchangeable. */
export async function readableShared(
  tx: Tx,
  core: Core,
  viewerId: string,
  options?: { authoredOnly: boolean },
) {
  const { organizationId, userId } = tenantOf(tx);
  const items: SharedFile[] = [];
  if (userId !== viewerId || !core.fileRefs?.resolveSharedItem) return items;
  let after: string | null = null;
  for (;;) {
    const { rows } = await tx.execute(
      sql`select item_id,version,generation,root from app.shared_file_candidates(null,${after},100)`,
    );
    for (const row of rows) {
      after = Id.parse(row.item_id);
      if (
        options?.authoredOnly &&
        (row.root !== "saved" ||
          !(await tx.execute(sql`select 1 from app.shared_upload_parent(${after}) where parent_id is null`))
            .rows.length)
      )
        continue;
      const ref = SharedFileRef.parse({
        root: "shared",
        itemId: after,
        version: row.version,
        generation: row.generation,
      });
      const item = await core.fileRefs.resolveSharedItem({ organizationId, userId }, ref, tx);
      if (item) items.push(item.file);
    }
    if (rows.length < 100) break;
  }
  return items;
}
export function projectReadable(sharedFiles: readonly SharedFile[]) {
  return { sharedFiles, sharedItemIds: sharedFiles.map((file) => file.ref.itemId) };
}
/** MCP grants address Saved files and conversation attachments. A Shared
 * projection is a separate capability even when its item UUID is selected. */
export function canSearchShared(input: SearchInput): boolean {
  return (
    !input.mcp &&
    !!input.readable.sharedItemIds?.length &&
    input.kinds.includes("file") &&
    !input.filters?.in &&
    !input.filters?.from
  );
}

export function sharedScope(tx: Tx, input: SearchInput) {
  if (input.mcp || !input.kinds.includes("file") || input.readable.sharedFiles === undefined) return "";
  const { userId, organizationId } = tenantOf(tx);
  return sha256Hex(
    canonicalJson([
      "ocw.shared-search.v1",
      organizationId,
      userId ?? null,
      input.readable.sharedFiles.map((f) => [f.ref, f.role]),
    ]),
  );
}
export function selectedShared(readable: ReadableSet) {
  const live = new Set(readable.sharedItemIds);
  return JSON.stringify(
    (readable.sharedFiles ?? [])
      .filter((f) => live.has(f.ref.itemId))
      .map(({ ref, name, type, updatedAt }) => ({
        id: ref.itemId,
        generation: ref.generation,
        version: ref.version,
        title: name,
        mime: type,
        updated: updatedAt,
      })),
  );
}
export function sharedSources(readable: ReadableSet) {
  const input = selectedShared(readable);
  return sql`select 'file'::text as kind,d.item_id as id,null::uuid as conversation_id,null::uuid as message_id,
   null::uuid as scope_id,d.version,x.updated as at,x.title,d.body,
   (to_tsvector('app.ocw_simple',d.body)||to_tsvector('app.ocw_en',d.body)||to_tsvector('app.ocw_es',d.body)) as tsv,
   d.document_id,null::uuid as author_id,null::uuid as owner_id,
   jsonb_build_object('contentType',x.mime,'outsideContent',true,'sharedRef',
     jsonb_build_object('root','shared','itemId',d.item_id,'version',d.version,'generation',d.generation)) as details
 from app.shared_search_documents(${input}::jsonb) d join jsonb_to_recordset(${input}::jsonb)
   x(id uuid,generation int,version int,title text,mime text,updated timestamptz)
   on x.id=d.item_id and x.generation=d.generation and x.version=d.version`;
}

/** Recheck just before the authorized shortlist leaves the transaction, including to a local reranker. */
export async function filterSharedHits(tx: Tx, core: Core, hits: SearchHit[]) {
  const { organizationId, userId } = tenantOf(tx);
  const out: SearchHit[] = [];
  for (const hit of hits) {
    const ref = hit.details.sharedRef;
    if (ref) {
      if (
        !userId ||
        hit.id !== ref.itemId ||
        !(await core.fileRefs?.resolveSharedItem?.({ organizationId, userId }, ref, tx))
      )
        continue;
    }
    out.push(hit);
  }
  return out;
}
