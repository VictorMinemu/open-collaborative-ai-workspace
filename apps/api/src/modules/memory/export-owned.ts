import { MEMORY_LIMITS } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { bindExportSource, inlineDocument } from "../../lib/export-origin";
import { isFlagRootPath } from "./files";
import type { MemoryService } from "./index";

/** A reader can clear an imported file's flag. That never makes the earlier
 * revisions their work. Require an unbroken sequence starting at creation. */
export async function ownedMemoryExport(tx: Tx, memory: MemoryService, id: string, pin = false) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const [row] = (
    await tx.execute(sql`
  select f.scope_id,f.version,f.path,f.xmin::text as version_id,s.xmin::text as scope_version,s.agent_id
  from app.memory_files f join app.memory_scopes s on s.organization_id=f.organization_id and s.id=f.scope_id
  join app.agents a on a.organization_id=f.organization_id and a.id=s.agent_id and a.deleted_at is null
  where f.id=${id} and f.deleted_at is null and s.kind='personal' and s.origin='app'
   and f.personal_owner_user_id=${userId} and s.owner_user_id=${userId} and s.personal_owner_user_id=${userId}
   and not f.outside_content and f.updated_by_kind='user' and f.updated_by_id=${userId} and f.on_behalf_of_user_id is null
   and (select count(*)=f.version and min(r.version)=1 and max(r.version)=f.version
         and bool_and(r.author_kind='user' and r.author_id is not distinct from ${userId}::uuid and r.on_behalf_of_user_id is null
          and r.approval_request_id is null and not r.outside_content and (r.version<>1 or r.op='create')
          and (r.version<>f.version or (r.content=f.content and r.path=f.path)))
       from app.memory_file_revisions r where r.organization_id=f.organization_id and r.file_id=f.id and r.scope_id=f.scope_id)
    ${pin ? sql`for share of f,s,a` : sql``}`)
  ).rows;
  if (!row || typeof row.path !== "string" || isFlagRootPath(row.path)) return null;
  try {
    // readFile runs decideMemory for the exact live path including folder rules.
    const file = await memory.readFile(tx, { kind: "user", userId }, { fileId: id });
    if (
      file.version !== row.version ||
      file.scopeId !== row.scope_id ||
      file.path !== row.path ||
      file.outsideContent ||
      file.bytes > MEMORY_LIMITS.fileBytes
    )
      return null;
    const bytes = Buffer.from(file.content, "utf8");
    if (bytes.length !== file.bytes) return null;
    const name = file.path.slice(file.path.lastIndexOf("/") + 1);
    return bindExportSource(
      tx,
      {
        sourceId: id,
        sourceKind: "memory",
        revision: file.version,
        label: file.path,
        entries: [inlineDocument(name, "text/markdown", bytes)],
      },
      {
        origin: [userId, row.agent_id, file.scopeId],
        revision: row.version_id,
        rights: [row.scope_version, file.viewerCan],
      },
    );
  } catch (error) {
    if (error instanceof HttpError && [403, 404].includes(error.statusCode)) return null;
    throw error;
  }
}
