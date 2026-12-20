import type { Message } from "@ocw/contracts";
import { type Tx, transferOrigins } from "@ocw/db";
import { inArray, sql } from "drizzle-orm";

/** Only a presentation hint goes on a message. Source coordinates, reference
 * handles and even the number of links stay off the conversation stream. */
export async function plainTransfers(tx: Tx, list: Message[]) {
  const live = list.filter((m) => m.authorKind === "user" && !m.deletedAt).map((m) => m.id);
  if (!live.length) return list;
  const rows = await tx
    .select({ messageId: transferOrigins.messageId })
    .from(transferOrigins)
    .where(inArray(transferOrigins.messageId, live));
  const ids = new Set(rows.map((row) => row.messageId));
  return list.map((m) => (ids.has(m.id) ? { ...m, plainText: true as const } : m));
}
export async function transferMessage(tx: Tx, row: { id: string; conversationId: string }) {
  const result = await tx.execute(
    sql`select app.transfer_untrusted(${row.conversationId},${row.id}) as untrusted`,
  );
  return result.rows[0]?.untrusted === true;
}
