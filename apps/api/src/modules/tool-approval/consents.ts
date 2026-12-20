import type { ReusableScope } from "@ocw/contracts";
import {
  agentTurns,
  approvalConsents,
  approvalRequests,
  type Tx,
  tenantOf,
  toolCallApprovals,
} from "@ocw/db";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { conflict } from "../../lib/errors";
import type { ApprovalRow } from "../approval";
import { type CallAuthority, callAuthority, mayRemember, personalRuleFor } from "./eligibility";

/** Recompute eligibility on reads and on the hash-bound decision. Never trust the options in the UI. */
async function decisionAuthority(tx: Tx, row: ApprovalRow, userId: string) {
  if (row.requestedForUserId !== userId || tenantOf(tx).userId !== userId) return null;
  const [stored] = await tx
    .select({ t: toolCallApprovals, turn: agentTurns })
    .from(toolCallApprovals)
    .innerJoin(agentTurns, eq(agentTurns.eventId, toolCallApprovals.eventId))
    .where(and(eq(toolCallApprovals.id, row.resourceId), eq(toolCallApprovals.requestedForUserId, userId)))
    .limit(1);
  if (!stored) return null;
  const { t, turn } = stored;
  if (
    t.requesterDecides ||
    t.tainted ||
    t.sourceKind !== "mcp" ||
    !t.sourceId ||
    !t.consentBinding ||
    t.actionHash !== row.actionHash
  )
    return null;
  const personal = await personalRuleFor(tx, { agentId: turn.agentId, userId }, t.tool);
  const a = await callAuthority(tx, turn, t.tool, t.sourceId, personal, t.connectionId);
  if (
    !a.connector ||
    a.binding !== t.consentBinding ||
    !(await mayRemember(tx, a, t.tool, JSON.parse(t.argumentsCanonical), row.actionHash))
  )
    return null;
  return {
    agentId: turn.agentId,
    tool: t.tool,
    binding: t.consentBinding,
    taskId: a.taskId,
    scopes: a.connector.scopes.filter((s) => s !== "task" || a.taskId),
  };
}

export async function reusableScopes(tx: Tx, row: ApprovalRow, userId: string): Promise<ReusableScope[]> {
  return (await decisionAuthority(tx, row, userId))?.scopes ?? [];
}

export async function remember(
  tx: Tx,
  row: ApprovalRow,
  userId: string,
  scope: ReusableScope,
): Promise<void> {
  const a = await decisionAuthority(tx, row, userId);
  if (!a?.scopes.includes(scope))
    throw conflict("This action needs a new decision each time", "approval_scope_unavailable");
  await tx.insert(approvalConsents).values({
    organizationId: tenantOf(tx).organizationId,
    userId,
    agentId: a.agentId,
    tool: a.tool,
    approvalId: row.id,
    actionHash: row.actionHash,
    binding: a.binding,
    scope,
    taskId: scope === "task" ? a.taskId : null,
    expiresAt: scope === "hour" ? sql`now() + interval '1 hour'` : null,
  });
}

/** A scoped grant's first use still consumes the original one-shot token. A revoked, expired, tainted
 * or unrelated task must never be able to take that token. The row lock serializes revocation. */
export async function mayUseFirstGrant(
  tx: Tx,
  approvalId: string,
  a: CallAuthority,
  eligible: boolean,
): Promise<boolean> {
  const [scope] = await tx
    .select()
    .from(approvalConsents)
    .where(eq(approvalConsents.approvalId, approvalId))
    .for("share");
  if (!scope) return !a.child || !!a.taskId;
  return (
    eligible &&
    scope.revokedAt === null &&
    (!scope.expiresAt || new Date(scope.expiresAt).getTime() > Date.now()) &&
    scope.binding === a.binding &&
    !!a.connector?.scopes.includes(scope.scope) &&
    (!scope.taskId || a.taskId === scope.taskId)
  );
}

/** A repeat never returns a one-call approval id to the taint exception in claimToolCall. */
export async function findConsent(tx: Tx, a: CallAuthority, hash: string) {
  if (!a.connector || !a.binding || !a.connector.scopes.length) return null;
  const [row] = await tx
    .select({ approvalId: approvalConsents.approvalId, scope: approvalConsents.scope })
    .from(approvalConsents)
    .innerJoin(approvalRequests, eq(approvalRequests.id, approvalConsents.approvalId))
    .where(
      and(
        eq(approvalConsents.actionHash, hash),
        eq(approvalConsents.binding, a.binding),
        isNull(approvalConsents.revokedAt),
        eq(approvalRequests.status, "applied"),
        isNull(approvalRequests.undoneAt),
        isNull(approvalRequests.reportedEditedAt),
        or(isNull(approvalConsents.expiresAt), gt(approvalConsents.expiresAt, sql`now()`)),
        or(isNull(approvalConsents.taskId), a.taskId ? eq(approvalConsents.taskId, a.taskId) : undefined),
      ),
    )
    .orderBy(desc(approvalConsents.createdAt))
    .limit(1)
    .for("share", { of: approvalConsents });
  return row && a.connector.scopes.includes(row.scope) ? row : null;
}
