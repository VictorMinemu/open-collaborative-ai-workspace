import { EvidenceConversationKind } from "@ocw/contracts";
import { conversationMembers, conversations, messages as M, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { createConversationAccess } from "./access";

export type EvidenceReaders = {
  userIds: string[];
  unbounded: boolean;
  conversationId: string;
  agentId: string;
};
/** Authorization is evaluated for the destination's current audience as well
 * as the requester. For an open channel only the channel itself is safe. */
export async function evidenceConversation(tx: Tx, core: Core, readers: EvidenceReaders, id: string) {
  const { userId } = tenantOf(tx);
  if (!userId || (readers.unbounded && readers.conversationId !== id)) return false;
  const [member] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .innerJoin(conversationMembers, eq(conversationMembers.conversationId, conversations.id))
    .where(
      and(
        eq(conversations.id, id),
        isNull(conversations.archivedAt),
        eq(conversationMembers.memberKind, "agent"),
        eq(conversationMembers.memberId, readers.agentId),
      ),
    );
  if (!member) return false;
  const access = createConversationAccess(core);
  for (const reader of new Set([userId, ...readers.userIds]))
    if (!(await access.isReadable(tx, reader, id))) return false;
  return true;
}
export async function evidenceMessages(tx: Tx, core: Core, readers: EvidenceReaders, ids: string[]) {
  const out = new Map<
    string,
    {
      conversationId: string;
      version: string;
      threadRootId: string | null;
      conversationKind: typeof EvidenceConversationKind._output;
    }
  >();
  if (!ids.length || ids.length > 40) return out;
  const rows = await tx
    .select({
      id: M.id,
      conversationId: M.conversationId,
      threadRootId: M.threadId,
      conversationKind: conversations.kind,
      version: sql<string>`case when ${M.editedAt} is null then '1' else 'edit.'||(extract(epoch from ${M.editedAt})*1000000)::bigint::text end`,
    })
    .from(M)
    .innerJoin(conversations, eq(conversations.id, M.conversationId))
    .where(and(inArray(M.id, ids), isNull(M.deletedAt)))
    .for("share");
  const permitted = new Map<string, boolean>();
  for (const row of rows) {
    if (!permitted.has(row.conversationId))
      permitted.set(row.conversationId, await evidenceConversation(tx, core, readers, row.conversationId));
    const kind = EvidenceConversationKind.safeParse(row.conversationKind);
    if (kind.success && permitted.get(row.conversationId))
      out.set(row.id, {
        conversationId: row.conversationId,
        version: row.version,
        threadRootId: row.threadRootId,
        conversationKind: kind.data,
      });
  }
  return out;
}
