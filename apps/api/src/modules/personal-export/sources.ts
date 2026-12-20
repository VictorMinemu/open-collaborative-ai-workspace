import {
  Id,
  PERSONAL_EXPORT_LIMITS as limits,
  type PersonalExportCategory,
  type PersonalExportRequest,
} from "@ocw/contracts";
import { type personalExportItems, type Tx, tenantOf } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";
import type { ExportKind, OwnedSource } from "../../lib/export-origin";
import { ownedTaskExport } from "../agent-channel";
import { ownedUploadExport } from "../artifact";
import { ownedSavedExport } from "../files";
import { ownedMemoryExport } from "../memory";
import { ownedSkillExport } from "../skills";
import { changed, type ExportContext, tooLarge } from "./context";

export type SourceKey = Pick<OwnedSource, "sourceKind" | "sourceId">;
export type FrozenSource = Pick<
  typeof personalExportItems.$inferSelect,
  "sourceId" | "sourceKind" | "revisionDigest" | "permissionDigest" | "provenanceDigest"
>;
export const categoryOf = {
  saved: "files",
  attachment: "files",
  task: "tasks",
  skill: "skills",
  memory: "memory",
} as const satisfies Record<ExportKind, PersonalExportCategory>;
export const sourceProof = ({
  sourceId,
  sourceKind,
  revisionDigest,
  permissionDigest,
  provenanceDigest,
}: FrozenSource): FrozenSource => ({
  sourceId,
  sourceKind,
  revisionDigest,
  permissionDigest,
  provenanceDigest,
});
export async function readSource(
  ctx: ExportContext,
  tx: Tx,
  input: SourceKey,
  pin = false,
): Promise<OwnedSource | null> {
  const { sourceKind, sourceId } = input;
  switch (sourceKind) {
    case "memory":
      return ownedMemoryExport(tx, ctx.memory, sourceId, pin);
    case "saved":
      return ownedSavedExport(tx, sourceId, pin);
    case "attachment":
      return ownedUploadExport(tx, ctx.access, sourceId, pin);
    case "task":
      return ownedTaskExport(tx, ctx.access, sourceId, pin);
    case "skill":
      return ownedSkillExport(tx, sourceId, pin);
  }
}
export function sizeLimit(ctx: ExportContext, kind: ExportKind) {
  const { env } = ctx.core;
  return Math.min(
    limits.itemBytes,
    kind === "saved"
      ? (env.OCW_SAVED_FILES_MAX_BYTES ?? limits.itemBytes)
      : kind === "attachment"
        ? env.OCW_ATTACHMENT_MAX_BYTES
        : limits.itemBytes,
  );
}
export async function exactSource(ctx: ExportContext, tx: Tx, proof: FrozenSource): Promise<OwnedSource> {
  // A concurrent writer cannot replace an earlier item while the final check
  // walks the remaining inventory. Each owner pins only its selected rows in
  // this short transaction. Storage reads always happen after it has ended.
  const current = await readSource(ctx, tx, proof, true);
  if (
    !current ||
    current.revisionDigest !== proof.revisionDigest ||
    current.permissionDigest !== proof.permissionDigest ||
    current.provenanceDigest !== proof.provenanceDigest ||
    current.entries.some((e) => e.bytes > sizeLimit(ctx, current.sourceKind))
  )
    throw changed();
  return current;
}

/** The first query is an index of candidates, never a grant. It cannot count
 * or page over another person's items. Raw cursors stay internal unless that
 * exact item is subsequently authorized and inspected for this viewer. */
export async function* candidates(
  tx: Tx,
  request: Pick<PersonalExportRequest, "categories" | "selected">,
  cursor?: string,
) {
  const { userId } = tenantOf(tx);
  if (!userId) throw changed();
  const queries: Record<PersonalExportCategory, SQL> = {
    files: sql`select id,'saved' as kind from app.saved_files where owner_user_id=${userId}
    union all select id,'attachment' from app.attachments where uploader_id=${userId} and status='ready'
      and deleted_at is null and purged_at is null and message_id is not null and copied_from_kind is null`,
    tasks: sql`select id,'task' as kind from app.bot_tasks where requester_user_id=${userId}`,
    memory: sql`select id,'memory' as kind from app.memory_files where personal_owner_user_id=${userId} and deleted_at is null`,
    skills: sql`select id,'skill' as kind from app.skills where scope='personal' and owner_user_id=${userId} and state='active' and archived_at is null`,
  };
  const subset = request.selected ? new Map(request.selected.map((s) => [s.id, s.category])) : null;
  const pool = sql.join(
    request.categories.map((category) => queries[category]),
    sql` union all `,
  );
  const selected = subset ? sql`and id = any(${sql.param([...subset.keys()])}::uuid[])` : sql``;
  let after = cursor;
  for (;;) {
    const batch = (
      await tx.execute(sql`select id,kind from (${pool}) eligible
      where (${after ?? null}::uuid is null or id>${after ?? null}::uuid) ${selected}
      order by id,kind limit 65`)
    ).rows;
    // Inspect the next row before yielding. A bounded consumer can stop on
    // the first half of a collision, then resume strictly after that ID.
    let previous = after;
    for (const [index, row] of batch.slice(0, 64).entries()) {
      const sourceId = Id.parse(row.id);
      if (
        batch[index + 1]?.id === sourceId ||
        typeof row.kind !== "string" ||
        !Object.hasOwn(categoryOf, row.kind)
      )
        throw changed();
      const sourceKind = row.kind as ExportKind;
      if (subset) {
        if (subset.get(sourceId) !== categoryOf[sourceKind]) throw changed();
        subset.delete(sourceId);
      }
      previous = sourceId;
      yield { sourceId, sourceKind };
    }
    if (batch.length <= 64) break;
    if (!previous) throw changed();
    after = previous;
  }
  if (subset?.size) throw changed();
}

export function boundSize(items: number, bytes: number) {
  if (items > limits.items || bytes > limits.bytes) throw tooLarge();
}
