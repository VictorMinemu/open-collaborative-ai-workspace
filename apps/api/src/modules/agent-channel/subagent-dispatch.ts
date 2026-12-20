import { randomUUID } from "node:crypto";
import { cellTopic } from "@ocw/contracts";
import { taskHelpers as H, agentTurns as T, backgroundExecutions as X } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { bindSubagentApprovalTurn } from "../approval";
import { helperGrant } from "../tool-approval";
import { interruptHelper } from "./private-admission";
import { selectPrivateConnection } from "./private-capabilities";
import { helperAuthority } from "./private-guard";
import { helperEventId, roomForHelper, taskHelpers } from "./subagent-queue";
import { resumeHelper } from "./subagent-return";
import type { HelperDeps } from "./subagents";
import { lockOrganizationTasks, lockTask } from "./tasks";

/** Recover the original authenticated anchor, even between scheduled turns.
 * Queue retries publish neither a second event nor a second authority. */
export async function dispatchHelper(
  deps: HelperDeps,
  actor: { organizationId: string; userId: string; agentId: string },
  id: string,
  now: Date,
) {
  const { core } = deps;
  const { organizationId, userId, agentId } = actor;
  await core.db.withTenant(actor, async (tx) => {
    const [ref] = await tx
      .select({ taskId: H.taskId })
      .from(H)
      .where(and(eq(H.id, id), eq(H.agentId, agentId), eq(H.userId, userId)));
    if (!ref) return;
    await lockOrganizationTasks(tx);
    const task = await lockTask(tx, ref.taskId);
    if (!task || task.requesterUserId !== userId || task.agentId !== agentId) return;
    const slot = (await taskHelpers(tx, task.id, true)).find((v) => v.id === id);
    if (!slot || slot.conversationId !== task.conversationId) return;
    const h = slot.status === "approval" ? await resumeHelper(tx, core, task, slot, now) : slot;
    if (h?.status !== "queued") return;
    const { taskId, conversationId, parentEventId } = h;
    const eventId = helperEventId(id, h.sequence);
    const [published] = await tx.select({ id: X.id }).from(X).where(eq(X.eventId, eventId));
    if (published) return;
    const grant = h.approvalId ? await helperGrant(tx, h) : null;
    const policy = await helperAuthority(tx, deps, task, h, grant?.pin.tool);
    const connection = await selectPrivateConnection(tx, deps, "helper");
    const [parent] = await tx.select().from(T).where(eq(T.eventId, parentEventId));
    if (
      (h.approvalId && !grant) ||
      !parent ||
      !policy ||
      !connection ||
      !(await roomForHelper(tx, task, policy.dailyLimit, 0))
    ) {
      await interruptHelper(tx, core, task, h);
      return;
    }
    const identity = { organizationId, userId, agentId, conversationId, taskId, eventId };
    const laneId = h.id,
      connectionId = connection.connectionId;
    const leaseUntil = new Date(Math.min(Date.parse(task.deadlineAt), now.getTime() + 60000)).toISOString();
    await tx.insert(T).values({
      ...identity,
      conversationKind: policy.conversationKind,
      messageId: grant?.messageId ?? parent.messageId,
      originKind: "task",
      originRef: taskId,
      privateKind: "helper",
      backgroundScopeHash: policy.modelRevision,
      tools: policy.turn.tools,
      toolFlags: policy.turn.toolFlags,
      tainted: policy.turn.tainted,
      memberData: policy.memberData,
      sessionOutputRead: policy.sessionOutputRead,
    });
    await bindSubagentApprovalTurn(tx, { eventId, parentEventId, subagent: { id: h.id, name: h.name } });
    await tx.insert(X).values({
      ...identity,
      parentEventId,
      helperId: id,
      ordinal: h.sequence,
      approvalId: h.approvalId,
      connectionId,
      laneId,
      modelRevision: policy.modelRevision,
      leaseId: randomUUID(),
      leaseUntil,
    });
    const type = "agent.helper.v1";
    await core.realtime.appendEvent(tx, cellTopic(organizationId), type, {
      type,
      organizationId,
      cellId: organizationId,
      agentId,
      eventId,
      connectionId,
      laneId,
    });
    await core.audit.record(tx, {
      action: "background.helper_dispatched",
      actorKind: "system",
      userId,
      agentId,
      resourceType: "task_helper",
      resourceId: id,
      metadata: { taskId, eventId, parentEventId, ordinal: h.sequence },
    });
  });
}
