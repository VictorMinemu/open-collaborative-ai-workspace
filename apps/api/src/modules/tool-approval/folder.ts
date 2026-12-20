import {
  canonicalJson,
  type FolderCallClaim,
  type FolderWriteDetail,
  type LocalFolderApproval,
  localFolderApproval,
  TOOL_CALL_KIND,
} from "@ocw/contracts";
import { type agentTurns, approvalRequests, type Tx, toolCallApprovals } from "@ocw/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import type { ApprovalRow } from "../approval";

/** The exact approved proposal is private. Compare it here instead of trusting
 * a transport call to reconstruct the approval from an id. */
export async function matchesFolderApproval(
  tx: Tx,
  claim: FolderCallClaim,
  kind: "review" | "write",
  conversationId: string,
) {
  if (!claim.review || claim.call.op !== "write") return false;
  const [row] = await tx
    .select({ approval: approvalRequests, tool: toolCallApprovals })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.id, claim.review.approvalId),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(approvalRequests.actionHash, claim.review.actionHash),
        eq(toolCallApprovals.tool, "ocw_local_folder"),
        eq(toolCallApprovals.actionHash, claim.review.actionHash),
      ),
    );
  if (!row) return false;
  const { approval, tool } = row;
  if (
    !tool.requesterDecides ||
    tool.tainted ||
    approval.requestedByAgentId !== claim.agentId ||
    approval.requestedForUserId !== claim.ownerId ||
    tool.conversationId !== conversationId ||
    tool.requestedForUserId !== claim.ownerId ||
    tool.agentId !== claim.agentId ||
    approval.eventId !== tool.eventId ||
    new Date(approval.expiresAt).valueOf() <= Date.now() ||
    (kind === "review"
      ? approval.status !== "pending" || claim.eventId !== tool.eventId
      : approval.status !== "applied" || !approval.consumedAt || approval.decidedBy !== claim.ownerId)
  )
    return false;
  const expected = storedFolderAction(tool);
  return expected &&
    expected.organizationId === claim.organizationId &&
    expected.requesterId === claim.ownerId &&
    expected.agentId === claim.agentId &&
    expected.eventId === tool.eventId &&
    expected.deviceId === claim.deviceId &&
    expected.revision === claim.revision &&
    canonicalJson(expected.call) === canonicalJson(claim.call) &&
    expected.sha256 === sha256Hex(claim.call.text)
    ? expected
    : null;
}

export interface FolderApprovalPort {
  proposal: (tx: Tx, turn: { agentId: string; eventId: string }, a: LocalFolderApproval) => Promise<boolean>;
  detail: (tx: Tx, a: LocalFolderApproval) => Promise<FolderWriteDetail | null>;
  reviewed: (tx: Tx, row: ApprovalRow, a: LocalFolderApproval) => Promise<boolean>;
}
export function storedFolderAction(tool: typeof toolCallApprovals.$inferSelect) {
  if (
    tool.tool !== "ocw_local_folder" ||
    !tool.requesterDecides ||
    tool.tainted ||
    tool.sourceKind !== "builtin" ||
    tool.sourceId ||
    tool.target ||
    tool.argumentsSha256 !== sha256Hex(tool.argumentsCanonical)
  )
    return null;
  try {
    const a = localFolderApproval.parse(JSON.parse(tool.argumentsCanonical));
    if (
      a.organizationId !== tool.organizationId ||
      a.agentId !== tool.agentId ||
      a.requesterId !== tool.requestedForUserId ||
      a.eventId !== tool.eventId ||
      a.sha256 !== sha256Hex(a.call.text) ||
      canonicalJson(a) !== tool.argumentsCanonical
    )
      return null;
    return a;
  } catch {
    return null;
  }
}
export async function approvedFolderAction(tx: Tx, turn: typeof agentTurns.$inferSelect) {
  const [row] = await tx
    .select({ tool: toolCallApprovals })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(approvalRequests.cardMessageId, turn.messageId),
        eq(approvalRequests.requestedByAgentId, turn.agentId),
        eq(approvalRequests.requestedForUserId, turn.userId),
        eq(approvalRequests.decidedBy, turn.userId),
        eq(approvalRequests.status, "approved"),
        isNull(approvalRequests.consumedAt),
        gt(approvalRequests.expiresAt, sql`now()`),
        sql`${approvalRequests.decidedAt}+interval '15 minutes'>now()`,
        eq(toolCallApprovals.tool, "ocw_local_folder"),
        eq(toolCallApprovals.conversationId, turn.conversationId),
        eq(approvalRequests.actionHash, toolCallApprovals.actionHash),
      ),
    );
  return row ? storedFolderAction(row.tool) : null;
}
export async function pendingFolderApprovals(tx: Tx, folderId: string) {
  const rows = await tx
    .select({ id: approvalRequests.id, tool: toolCallApprovals })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(approvalRequests.status, "pending"),
        eq(toolCallApprovals.tool, "ocw_local_folder"),
      ),
    );
  return rows.filter((r) => storedFolderAction(r.tool)?.call.folderId === folderId).map((r) => r.id);
}
