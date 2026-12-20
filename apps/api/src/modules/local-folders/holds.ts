import { localFolderOperations as operations, localFolderReceipts as receipts, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";

/** Call only after locking the root. The exact selection may be acknowledged
 * even after its short mutation permit has closed. */
export async function hasLiveApply(tx: Tx, folderId: string) {
  const [held] = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.folderId, folderId),
        eq(receipts.kind, "applied"),
        sql`${receipts.outcomes}->>'kind'='intent'`,
        sql`(${receipts.outcomes}->'permit'->>'expiresAt')::timestamptz>clock_timestamp()`,
        sql`not exists (
      select 1 from app.local_folder_receipts done
       where done.organization_id=${receipts.organizationId}
         and done.preparation_id=${receipts.preparationId}
         and done.kind='applied' and done.outcomes->>'kind'='outcome'
         and done.outcomes->'receipt'->>'selectionId'=${receipts.outcomes}->'permit'->>'selectionId'
   )`,
      ),
    )
    .limit(1);
  return !!held;
}
export async function hasCommittingEdit(tx: Tx, folderId: string) {
  const [edit] = await tx
    .select({ id: operations.id })
    .from(operations)
    .where(
      and(
        eq(operations.folderId, folderId),
        eq(operations.kind, "write"),
        eq(operations.state, "committing"),
      ),
    )
    .limit(1);
  return !!edit;
}
