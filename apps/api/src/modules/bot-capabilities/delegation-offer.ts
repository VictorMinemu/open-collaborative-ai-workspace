import type { DelegationSelection } from "@ocw/contracts";
import { delegatedMandates as m, messages, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { resolveDelegatedAuthority } from "../organization";

/** A persisted source message and at least one usable mandate. No authorization
 * or session material is sent to the cell. The proposal route rechecks both. */
export async function delegationOffer(
  tx: Tx,
  p: { humanUserId: string; agentId: string; messageId: string; conversationId: string },
) {
  if (tenantOf(tx).userId !== p.humanUserId) return null;
  const candidates = await tx
    .select({ id: m.id, operation: m.operation, unitId: m.unitId, targetId: m.targetId })
    .from(m)
    .where(
      and(
        eq(m.requesterId, p.humanUserId),
        eq(m.agentId, p.agentId),
        eq(m.status, "active"),
        sql`${m.expiresAt}>clock_timestamp()`,
      ),
    )
    .orderBy(m.id)
    .limit(10);
  if (!candidates.length) return null;
  const [original] = await tx
    .select({ sessionId: messages.sessionId })
    .from(messages)
    .where(
      and(
        eq(messages.id, p.messageId),
        eq(messages.conversationId, p.conversationId),
        eq(messages.authorId, p.humanUserId),
        sql`app.delegation_message_current(${messages.id})`,
      ),
    );
  if (!original?.sessionId || (tenantOf(tx).sessionId && tenantOf(tx).sessionId !== original.sessionId))
    return null;
  for (const row of candidates) {
    const selection: DelegationSelection | null =
      row.operation === "create"
        ? { operation: "create", unitId: row.unitId }
        : row.targetId
          ? { operation: "configure", targetId: row.targetId }
          : null;
    if (!selection) continue;
    const permission = await resolveDelegatedAuthority(tx, {
      agentId: p.agentId,
      requesterId: p.humanUserId,
      selection,
      mandateId: row.id,
    });
    if (permission.allowed) return original.sessionId;
  }
  return null;
}
