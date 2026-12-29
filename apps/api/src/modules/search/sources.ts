import { ConversationKind } from "@ocw/contracts";
import { type SQL, sql } from "drizzle-orm";
import type { SearchInput } from "./hybrid";
import { utcDay, uuidArray } from "./service";
import { canSearchShared, sharedSources } from "./shared-candidates";

/** Prior bodies are retained only in message_versions. The currently visible revision follows the last one. */
export const messageVersion = sql`1 + coalesce((select max(v.version) from app.message_versions v
  where v.organization_id = m.organization_id and v.message_id = m.id), 0)`;

export const liveMessage = sql`m.deleted_at is null and m.status in ('sent','completed')`;
/** Messages that are always other people's or services' words, whoever's chat they are in (ADR-0151: a colleague's). */
export const outsideOrigin = sql`coalesce(m.origin_kind in ('automation_item','import','person_request'),false)`;
/** Preserve the origin of the exact body selected, even if the source changes before the answer is sent. */
export const messageOutside = sql`(${outsideOrigin} or
  app.transfer_untrusted(m.conversation_id,coalesce(m.thread_id,m.id)) or
  exists(select 1 from app.agent_turns t where t.organization_id=m.organization_id
    and t.event_id=m.turn_event_id and t.tainted))`;
export const liveAttachment = sql`a.status = 'ready' and a.deleted_at is null and a.purged_at is null
  and a.work_prompt_id is null and m.id = a.message_id and m.conversation_id = a.conversation_id
  and m.organization_id = a.organization_id and ${liveMessage}`;

/**
 * The same live-source join for keywords, nearest neighbours and the aggregate-only audience difference.
 * A stored document or chunk is never authority for its own visibility, current version or parent.
 */
export function readableSources(input: SearchInput): SQL {
  const { readable, kinds, filters, mcp } = input;
  // Neither a deleted parent nor protected attachment, file question or private card data
  // may influence the workspace rank, the result count or the local reranking pass.
  const liveParent = mcp
    ? sql`and (m.thread_id is null or exists (
    select 1 from app.messages p where p.organization_id=m.organization_id and p.conversation_id=m.conversation_id
    and p.id=m.thread_id and p.deleted_at is null and p.thread_id is null and p.status in ('sent','completed')))
    and exists(select 1 from app.conversations c where c.id=m.conversation_id and c.organization_id=m.organization_id and c.kind<>${ConversationKind.enum.ai_chat})`
    : sql``;
  const bodyOnly = mcp
    ? sql`and m.author_kind<>'system'
    and not exists (select 1 from app.message_cards c where c.message_id=m.id)
    and not exists (select 1 from app.message_file_refs r where r.message_id=m.id)`
    : sql``;
  const conversations = uuidArray(readable.conversationIds);
  const branches: SQL[] = [];
  if (kinds.includes("message"))
    branches.push(sql`
    select 'message'::text as kind, m.id, m.conversation_id, m.id as message_id, null::uuid as scope_id,
      ${messageVersion} as version, m.created_at as at, ''::text as title, m.body, m.search_tsv as tsv,
      null::uuid as document_id, m.author_id, null::uuid as owner_id,
      jsonb_build_object('seq',m.seq,'threadRootId',m.thread_id,'authorKind',m.author_kind,'authorId',m.author_id,
        'outsideContent',${messageOutside}) as details
    from app.messages m where m.conversation_id = any(${conversations}) and ${liveMessage} ${liveParent} ${bodyOnly}`);
  if (kinds.includes("card"))
    branches.push(sql`
    select 'card'::text as kind, b.message_id as id, b.conversation_id, b.message_id, null::uuid as scope_id,
      b.version, b.created_at as at, b.title, d.body, d.search_tsv as tsv, d.id as document_id, m.author_id, null::uuid as owner_id,
      jsonb_build_object('column',col.name) as details
    from app.search_documents d
    join app.board_cards b on b.organization_id=d.organization_id and b.message_id=d.card_message_id
      and b.conversation_id=d.conversation_id and b.version=d.source_version
    join app.messages m on m.organization_id=b.organization_id and m.id=b.message_id
      and m.conversation_id=b.conversation_id
    join app.conversations c on c.id=b.conversation_id and c.organization_id=b.organization_id and c.layout='board'
    left join app.board_columns col on col.organization_id=b.organization_id and col.conversation_id=b.conversation_id and col.id=b.column_id
    where b.conversation_id=any(${conversations}) and ${liveMessage} ${liveParent}`);
  if (kinds.includes("file")) {
    if (canSearchShared(input)) branches.push(sharedSources(readable));
    branches.push(sql`
      select 'file'::text as kind, a.id, a.conversation_id, a.message_id, null::uuid as scope_id,
        1 as version, a.created_at as at, a.filename as title, d.body, d.search_tsv as tsv, d.id as document_id,
        a.uploader_id as author_id, null::uuid as owner_id,
        jsonb_build_object('threadRootId',m.thread_id,'contentType',coalesce(a.content_type,a.declared_type)) as details
      from app.search_documents d
      join app.attachments a on a.id=d.attachment_id and a.organization_id=d.organization_id
        and a.conversation_id=d.conversation_id and d.source_version=1
      join app.messages m on m.id=a.message_id
      where a.conversation_id=any(${conversations}) and ${liveAttachment} ${liveParent}
      ${mcp ? sql`and a.sha256 is not null` : sql``}
      ${mcp?.attachments ? sql`and a.id=any(${uuidArray(mcp.attachments)})` : sql``}`);
    if (readable.ownerUserId)
      branches.push(sql`
      select 'file'::text as kind, f.id, null::uuid as conversation_id, null::uuid as message_id,
        null::uuid as scope_id, f.version, f.created_at as at, f.name as title, d.body, d.search_tsv as tsv,
        d.id as document_id, f.owner_user_id as author_id, f.owner_user_id as owner_id,
        jsonb_build_object('contentType',f.content_type) as details
      from app.search_documents d
      join app.saved_files f on f.id=d.saved_file_id and f.organization_id=d.organization_id
        and f.owner_user_id=d.owner_user_id and f.version=d.source_version
      where f.owner_user_id=${readable.ownerUserId}::uuid
      ${mcp?.saved ? sql`and f.id=any(${uuidArray(mcp.saved)})` : sql``}`);
  }
  if (kinds.includes("memory"))
    branches.push(sql`
    select 'memory'::text as kind, f.id, null::uuid as conversation_id, null::uuid as message_id, f.scope_id,
      f.version, f.updated_at as at, f.path as title, f.content as body, f.search_tsv as tsv,
      null::uuid as document_id, f.updated_by_id as author_id, f.personal_owner_user_id as owner_id,
      jsonb_build_object('outsideContent',f.outside_content) as details
    from app.memory_files f
    join app.memory_scopes ms on ms.id=f.scope_id and ms.organization_id=f.organization_id
      and ms.personal_owner_user_id is not distinct from f.personal_owner_user_id
    where f.id=any(${uuidArray(readable.memoryFileIds)}) and f.scope_id=any(${uuidArray(readable.memoryScopeIds)})
      and f.deleted_at is null ${mcp ? sql`and lower(f.path) not in ('profile.md','person_context.md')` : sql``} ${mcp && !mcp.alone ? sql`and f.personal_owner_user_id is null` : sql``}`);
  return sql`select * from (${sql.join(branches, sql` union all `)}) sources where true
    ${filters?.in ? sql`and conversation_id=${filters.in}::uuid` : sql``}
    ${filters?.from ? sql`and author_id=${filters.from}::uuid` : sql``}
    ${filters?.after ? sql`and at>=${utcDay(filters.after)}::timestamptz` : sql``}
    ${filters?.before ? sql`and at<${utcDay(filters.before, 1)}::timestamptz` : sql``}`;
}
