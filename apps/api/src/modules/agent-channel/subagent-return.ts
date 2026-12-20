import {
  taskHelpers as H,
  approvalRequests as R,
  agentTurns as T,
  type Tx,
  tenantOf,
  backgroundExecutions as X,
} from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { approvalParent } from "../approval";
import { helperGrant } from "../tool-approval";
import type { AgentTurnRow } from "./claim";
import { lockHelperExecution } from "./private-guard";
import { type HelperRow, helperEventId, MAX_HELPER_TURNS } from "./subagent-queue";
import { closeHelperRequestIds } from "./subagent-stop";
import { settleBatch } from "./subagent-wakes";
import { refreshTaskCard } from "./task-card";
import type { BotTaskRow } from "./tasks";

/** This runs in the same claim as the approval request. From here even
 * a still-running cell cannot use the old event to execute the action. */
export async function awaitHelperApproval(tx: Tx, core: Core, turn: AgentTurnRow, id: string) {
  if (turn.privateKind !== "helper") return;
  const locked = await lockHelperExecution(tx, turn, "admitted");
  if (!locked) throw new Error("Helper no longer owns its request");
  const { helper: h, task, execution: x } = locked;
  const [request] = await tx
    .select()
    .from(R)
    .where(
      and(
        eq(R.id, id),
        eq(R.kind, "tool.call"),
        eq(R.eventId, x.eventId),
        eq(R.status, "pending"),
        eq(R.requestedByAgentId, h.agentId),
        eq(R.requestedForUserId, h.userId),
      ),
    );
  if (!request || h.approvalId || h.sequence >= MAX_HELPER_TURNS)
    throw new Error("Inconsistent helper request");
  const now = new Date().toISOString();
  const leaseUntil = new Date(
    Math.min(Date.parse(task.deadlineAt), Date.parse(request.expiresAt)),
  ).toISOString();
  await tx.update(T).set({ doneAt: now }).where(eq(T.eventId, x.eventId));
  await tx.update(X).set({ leaseUntil }).where(eq(X.id, x.id));
  await tx.update(H).set({ status: "approval", approvalId: id, updatedAt: now }).where(eq(H.id, h.id));
  await core.audit.record(tx, {
    action: "background.helper_approval",
    actorKind: "agent",
    actorId: h.agentId,
    agentId: h.agentId,
    userId: h.userId,
    resourceType: "task_helper",
    resourceId: h.id,
    metadata: { taskId: h.taskId, eventId: x.eventId, approvalId: id },
  });
  await refreshTaskCard(tx, core, task);
}

/** A different person may decide. The decision transaction can only wake
 * the trusted slot. Its owner transaction will re-check all authority. */
export async function routeHelperDecision(tx: Tx, core: Core, messageId: string) {
  const [source] = await tx
    .select({ eventId: T.eventId })
    .from(R)
    .innerJoin(T, eq(T.eventId, R.eventId))
    .where(and(eq(R.cardMessageId, messageId), eq(R.kind, "tool.call"), eq(T.privateKind, "helper")));
  if (!source) return false;
  const parent = await approvalParent(tx, source.eventId);
  if (parent)
    await core.jobs.sendInTx(tx, "background.helper", {
      organizationId: tenantOf(tx).organizationId,
      helperId: parent.id,
    });
  return true;
}

/** Claim the next ordinal under the task lock. A denied, revoked or expired
 * decision terminates this path and never falls back to a public turn. */
export async function resumeHelper(tx: Tx, core: Core, task: BotTaskRow, h: HelperRow, now: Date) {
  if (h.status !== "approval" || !h.approvalId) return null;
  const eventId = helperEventId(h.id, h.sequence);
  const [request] = await tx
    .select()
    .from(R)
    .where(and(eq(R.id, h.approvalId), eq(R.eventId, eventId)));
  if (
    request?.status === "pending" &&
    Date.parse(request.expiresAt) > now.getTime() &&
    Date.parse(task.deadlineAt) > now.getTime()
  )
    return null;
  const [x] = await tx
    .select()
    .from(X)
    .where(and(eq(X.eventId, eventId), eq(X.helperId, h.id), eq(X.state, "admitted")))
    .for("update");
  if (!x) return null;
  const grant = await helperGrant(tx, h);
  const valid =
    !!grant &&
    h.sequence < MAX_HELPER_TURNS &&
    grant.eventId === eventId &&
    !!x.leaseUntil &&
    Date.parse(x.leaseUntil) > now.getTime();
  const finishedAt = now.toISOString();
  await tx.update(X).set({ state: "completed", finishedAt }).where(eq(X.id, x.id));
  const [next] = await tx
    .update(H)
    .set(
      valid
        ? { status: "queued", sequence: h.sequence + 1, updatedAt: finishedAt }
        : { status: "unresolved", mailbox: [], approvalId: null, updatedAt: finishedAt },
    )
    .where(eq(H.id, h.id))
    .returning();
  await core.audit.record(tx, {
    action: valid ? "background.helper_return_queued" : "background.helper_return_closed",
    actorKind: "system",
    agentId: h.agentId,
    userId: h.userId,
    resourceType: "task_helper",
    resourceId: h.id,
    metadata: { taskId: task.id, eventId, approvalId: h.approvalId },
  });
  if (!valid) {
    await closeHelperRequests(tx, core, [h]);
    await settleBatch(tx, core, task, h.batchId);
    await refreshTaskCard(tx, core, task);
  }
  return valid ? (next ?? null) : null;
}

export async function closeHelperRequests(tx: Tx, core: Core, helpers: HelperRow[]) {
  const ids = helpers.flatMap((h) => (h.approvalId ? [h.approvalId] : [])).sort();
  await closeHelperRequestIds(tx, core, ids);
}
