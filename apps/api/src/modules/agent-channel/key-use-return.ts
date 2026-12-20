import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, TOOL_CALL_KIND } from "@ocw/contracts";
import {
  agentTurns,
  approvalRequests,
  keyUseRequests,
  type Tx,
  tenantOf,
  toolCallApprovals,
  vaultItems,
  withSavepoint,
} from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import type { CardAction } from "../../lib/chat-agent-bridge";
import { keyReturnFor } from "../keychain";
import { emitCardAction } from "./cards";
import type { ToolApprovalGate } from "./tool-calls";

/** The human may have approved through either surface. Every return has one owner and one durable identity. */
export async function resumeKeyUse(
  tx: Tx,
  core: Core,
  approval: ToolApprovalGate,
  requestId: string,
): Promise<void> {
  await withSavepoint(
    tx,
    async (sp) => {
      const ready = await keyReturnFor(sp, core, requestId);
      if (!ready) return false;
      const { r, live, approvalId, messageId, useBy } = ready;
      const tool = BUILTIN_TOOLS.httpRequest;
      const { source } = live;
      const prepared = await approval.prepareApprovalForCall(sp, {
        turn: { eventId: source.eventId, agentId: source.agentId },
        tool,
        toolCallId: null,
        args: JSON.parse(live.canonical),
        source: { kind: "vault", id: r.vaultItemId, target: new URL(r.origin).host },
      });
      if (
        approvalId
          ? prepared.outcome.kind !== "grant" || prepared.outcome.approvalId !== approvalId
          : prepared.outcome.kind !== "none"
      )
        return false;
      const eventId = randomUUID();
      const [reserved] = await sp
        .update(keyUseRequests)
        .set({ continuationId: eventId })
        .where(
          and(
            eq(keyUseRequests.id, r.id),
            eq(keyUseRequests.status, "granted"),
            isNull(keyUseRequests.continuationId),
          ),
        )
        .returning({ id: keyUseRequests.id });
      if (!reserved) return false;
      // Only the existing canonical one-call pin crosses this boundary. It confers no authority on the proxy.
      await emitCardAction(
        core,
        sp,
        {
          messageId,
          actorUserId: r.userId,
          turnUserId: r.userId,
          outcome: "approved",
          grant: { tool, arguments: live.canonical, useBy },
          tainted: live.tainted,
          memberData: source.memberData,
          sessionOutputRead: source.sessionOutputRead,
        },
        { after: tenantOf(sp).afterCommit, privateReturn: { eventId, agentId: r.agentId } },
      );
      const [delivered] = await sp.select().from(agentTurns).where(eq(agentTurns.eventId, eventId));
      if (
        !delivered ||
        delivered.userId !== r.userId ||
        delivered.agentId !== r.agentId ||
        delivered.conversationId !== r.conversationId ||
        !delivered.tools.includes(tool) ||
        (delivered.taskId && delivered.taskId !== r.taskId)
      )
        return false;
      if (r.taskId && !delivered.taskId)
        await sp.update(agentTurns).set({ taskId: r.taskId }).where(eq(agentTurns.eventId, eventId));
      await core.audit.record(sp, {
        action: "key_use.returned",
        userId: r.userId,
        agentId: r.agentId,
        resourceType: "key_use_request",
        resourceId: r.id,
        metadata: { agentId: r.agentId, eventId, approvalId },
      });
      return true;
    },
    (ok) => ok,
  );
}

/** A reviewer cannot read a personal grant. The transaction queues only server-bound IDs for
 * a fresh owner transaction, which can race the owner's reply without duplicating delivery. */
export async function handleKeyDecision(tx: Tx, core: Core, approval: ToolApprovalGate, action: CardAction) {
  if (!action.turnUserId || (action.grant && action.grant.tool !== BUILTIN_TOOLS.httpRequest)) return false;
  const [row] = await tx
    .select({
      id: approvalRequests.id,
      owner: approvalRequests.requestedForUserId,
      item: toolCallApprovals.sourceId,
      scope: vaultItems.scope,
    })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .leftJoin(vaultItems, eq(vaultItems.id, toolCallApprovals.sourceId))
    .where(
      and(
        eq(approvalRequests.cardMessageId, action.messageId),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(toolCallApprovals.tool, BUILTIN_TOOLS.httpRequest),
        eq(toolCallApprovals.sourceKind, "vault"),
      ),
    );
  if (!row || row.scope === "unit") return false;
  const { organizationId, afterCommit } = tenantOf(tx);
  const owner = row.owner;
  if (!owner || owner !== action.turnUserId || action.outcome !== "approved" || !row.item) return true;
  afterCommit(async () => {
    try {
      await core.db.withTenant({ organizationId, userId: owner }, async (ownerTx) => {
        const [request] = await ownerTx
          .select({ id: keyUseRequests.id })
          .from(keyUseRequests)
          .where(and(eq(keyUseRequests.approvalId, row.id), eq(keyUseRequests.userId, owner)));
        if (request) await resumeKeyUse(ownerTx, core, approval, request.id);
      });
    } catch {
      // Concurrent removal or a closed action cannot dispatch. Never log request contents or repeat a write.
    }
  });
  return true;
}
