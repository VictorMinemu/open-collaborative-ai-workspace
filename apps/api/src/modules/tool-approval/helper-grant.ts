import { TOOL_APPROVAL_LIMITS, TOOL_CALL_KIND } from "@ocw/contracts";
import {
  toolCallApprovals as A,
  taskHelpers as H,
  approvalRequests as R,
  agentTurns as T,
  type Tx,
  tenantOf,
  backgroundExecutions as X,
} from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { actionHash, approvalParent } from "../approval";
import { apiApprovalVersion } from "./binding";
import { mayUseFirstGrant } from "./consents";
import { callAuthority, mayRemember, personalRuleFor } from "./eligibility";
import { botAccountInUse, canDecideStoredCall, currentRule, parseArgs, toolCallHashTuple } from "./kind";
import { personalGate } from "./personal";

export type HelperGrantKey = Pick<
  typeof H.$inferSelect,
  "id" | "agentId" | "userId" | "taskId" | "conversationId" | "parentEventId" | "approvalId"
>;
/** A pin narrows a delivered offer. It never grants a tool or consumes a
 * decision. The regular approvalForCall must still validate and consume it. */
export async function helperGrant(tx: Tx, h: HelperGrantKey) {
  if (!h.approvalId || tenantOf(tx).userId !== h.userId) return null;
  const [row] = await tx
    .select({ request: R, action: A, source: T })
    .from(R)
    .innerJoin(A, eq(A.id, R.resourceId))
    .innerJoin(T, eq(T.eventId, R.eventId))
    .where(
      and(
        eq(R.id, h.approvalId),
        eq(R.kind, TOOL_CALL_KIND),
        eq(R.requestedForUserId, h.userId),
        eq(R.requestedByAgentId, h.agentId),
        eq(T.privateKind, "helper"),
      ),
    );
  if (!row) return null;
  const { request: r, action: a, source: t } = row;
  if (
    r.status !== "approved" ||
    !r.decidedAt ||
    !r.decidedBy ||
    !r.cardMessageId ||
    r.consumedAt ||
    r.undoneAt ||
    r.reportedEditedAt ||
    t.stoppedAt ||
    t.agentId !== h.agentId ||
    t.userId !== h.userId ||
    t.taskId !== h.taskId ||
    t.conversationId !== h.conversationId ||
    t.eventId !== a.eventId ||
    a.agentId !== h.agentId ||
    a.requestedForUserId !== h.userId ||
    a.conversationId !== h.conversationId ||
    (a.sourceKind !== "mcp" && a.sourceKind !== "vault")
  )
    return null;
  const until = Math.min(Date.parse(r.expiresAt), Date.parse(r.decidedAt) + TOOL_APPROVAL_LIMITS.grantUseMs);
  if (until <= Date.now()) return null;
  const binding = await approvalParent(tx, t.eventId);
  if (!binding || binding.id !== h.id || binding.turn.eventId !== h.parentEventId || binding.turn.stoppedAt)
    return null;
  const rule = await currentRule(tx, a);
  const personal = await personalRuleFor(tx, t, a.tool);
  if (!rule && !personalGate(personal)) return null;
  if (!(await canDecideStoredCall(tx, a, r.decidedBy))) return null;
  const authority = await callAuthority(tx, t, a.tool, a.sourceKind === "mcp" ? a.sourceId : null, personal);
  if (
    !authority.child ||
    authority.taskId !== h.taskId ||
    authority.sourceEventId !== t.eventId ||
    authority.binding !== a.consentBinding
  )
    return null;
  const tuple = toolCallHashTuple({
    ...a,
    argumentsSha256: sha256Hex(a.argumentsCanonical),
    botAccount: await botAccountInUse(tx, a),
    apiVersion: await apiApprovalVersion(tx, a),
  });
  const hash = actionHash(TOOL_CALL_KIND, tuple);
  if (hash !== r.actionHash || hash !== a.actionHash) return null;
  const eligible = !a.requesterDecides && (await mayRemember(tx, authority, a.tool, parseArgs(a), hash));
  if (!(await mayUseFirstGrant(tx, r.id, authority, eligible))) return null;
  return {
    id: r.id,
    hash,
    eventId: t.eventId,
    messageId: r.cardMessageId,
    pin: { tool: a.tool, arguments: a.argumentsCanonical, useBy: new Date(until).toISOString() },
  };
}
/** Even a byte-identical call cannot pull a one-use grant from a sibling,
 * or from another event of this helper. Reusable consent still belongs to
 * the approval service's scope and trusted binding. */
export async function expectedHelperGrant(tx: Tx, turn: typeof T.$inferSelect) {
  if (!turn.privateKind) return { pinned: null, ordinal: 0 };
  if (turn.privateKind !== "helper" || turn.stoppedAt || turn.doneAt || !turn.taskId) return null;
  const [bound] = await tx
    .select({ h: H, x: X })
    .from(X)
    .innerJoin(H, eq(H.id, X.helperId))
    .where(
      and(
        eq(X.eventId, turn.eventId),
        eq(X.state, "admitted"),
        eq(H.status, "running"),
        eq(H.taskId, turn.taskId),
        eq(H.userId, turn.userId),
        eq(H.agentId, turn.agentId),
      ),
    );
  if (!bound || bound.x.approvalId !== bound.h.approvalId || bound.x.ordinal !== bound.h.sequence)
    return null;
  const { h, x } = bound;
  if (!x.approvalId) return { pinned: null, ordinal: x.ordinal };
  const pinned = await helperGrant(tx, h);
  if (!pinned || pinned.messageId !== turn.messageId) return null;
  return { pinned, ordinal: x.ordinal };
}

/** A pending request confers no grant. Keep it visible only while its
 * original policy and subject still match the live decision surface. */
export async function pendingHelperTool(tx: Tx, h: HelperGrantKey) {
  if (!h.approvalId || tenantOf(tx).userId !== h.userId) return null;
  const [row] = await tx
    .select({ action: A, source: T })
    .from(R)
    .innerJoin(A, eq(A.id, R.resourceId))
    .innerJoin(T, eq(T.eventId, R.eventId))
    .where(
      and(
        eq(R.id, h.approvalId),
        eq(R.kind, TOOL_CALL_KIND),
        eq(R.status, "pending"),
        eq(R.requestedForUserId, h.userId),
        eq(R.requestedByAgentId, h.agentId),
        eq(T.privateKind, "helper"),
        eq(T.taskId, h.taskId),
      ),
    );
  if (!row) return null;
  const { action: a, source: t } = row;
  const personal = await personalRuleFor(tx, t, a.tool);
  if (!(await currentRule(tx, a)) && !personalGate(personal)) return null;
  const authority = await callAuthority(tx, t, a.tool, a.sourceKind === "mcp" ? a.sourceId : null, personal);
  return authority.child &&
    authority.taskId === h.taskId &&
    authority.sourceEventId === t.eventId &&
    authority.binding === a.consentBinding
    ? a.tool
    : null;
}
