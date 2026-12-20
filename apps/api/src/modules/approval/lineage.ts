import { ApprovalSubagent } from "@ocw/contracts";
import {
  agentTurns,
  approvalRequests,
  approvalSubagentTurns,
  botTasks,
  keyUseRequests,
  messages,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { conflict } from "../../lib/errors";

type Turn = typeof agentTurns.$inferSelect;
const invalid = () => conflict("The parent task is no longer available", "approval_parent_unavailable");

/** A duration can name only a task that is still live for this exact participant and conversation. */
export async function activeApprovalTask(
  tx: Tx,
  t: Pick<Turn, "taskId" | "agentId" | "userId" | "conversationId">,
) {
  if (!t.taskId) return null;
  const [task] = await tx
    .select({ id: botTasks.id, tainted: botTasks.tainted })
    .from(botTasks)
    .where(
      and(
        eq(botTasks.id, t.taskId),
        eq(botTasks.agentId, t.agentId),
        eq(botTasks.requesterUserId, t.userId),
        eq(botTasks.conversationId, t.conversationId),
        inArray(botTasks.status, ["running", "waiting"]),
        isNull(botTasks.finishedAt),
        gt(botTasks.deadlineAt, sql`now()`),
      ),
    )
    .limit(1);
  return task ?? null;
}

/**
 * Called by the server dispatching a child, before exposing its event. Neither the cell nor a submitted
 * card can set this attribution. Serialize both rows so crossed bindings cannot produce a cycle.
 */
export async function bindSubagentApprovalTurn(
  tx: Tx,
  input: { eventId: string; parentEventId: string; subagent: ApprovalSubagent },
): Promise<void> {
  const { organizationId, userId } = tenantOf(tx);
  const subagent = ApprovalSubagent.parse(input.subagent);
  if (!userId || input.eventId === input.parentEventId) throw invalid();
  const ids = [input.eventId, input.parentEventId];
  const turns = await tx
    .select()
    .from(agentTurns)
    .where(and(inArray(agentTurns.eventId, ids), eq(agentTurns.userId, userId), isNull(agentTurns.stoppedAt)))
    .orderBy(asc(agentTurns.eventId))
    .for("update");
  const child = turns.find((t) => t.eventId === input.eventId);
  const parent = turns.find((t) => t.eventId === input.parentEventId);
  if (
    !child ||
    !parent ||
    child.doneAt ||
    child.toolCalls !== 0 ||
    child.agentId !== parent.agentId ||
    child.conversationId !== parent.conversationId ||
    child.taskId !== parent.taskId ||
    !(await activeApprovalTask(tx, parent))
  )
    throw invalid();
  const [loop] = await tx
    .select({ id: approvalSubagentTurns.eventId })
    .from(approvalSubagentTurns)
    .where(
      or(inArray(approvalSubagentTurns.eventId, ids), eq(approvalSubagentTurns.parentEventId, child.eventId)),
    )
    .limit(1);
  if (loop) throw invalid();
  await tx.insert(approvalSubagentTurns).values({
    organizationId,
    userId,
    eventId: child.eventId,
    parentEventId: parent.eventId,
    subagentId: subagent.id,
    name: subagent.name,
  });
  // A child cannot shed the parent's external-content and signed-in-session restrictions.
  if (parent.tainted || parent.memberData || parent.sessionOutputRead) {
    await tx
      .update(agentTurns)
      .set({
        tainted: parent.tainted || child.tainted,
        memberData: parent.memberData || child.memberData,
        sessionOutputRead: parent.sessionOutputRead || child.sessionOutputRead,
      })
      .where(eq(agentTurns.eventId, child.eventId));
  }
}

/** A platform-generated decision turn actually replies to the approval card. Recover the original task
 * and child only from the immutable card link, never from model arguments or a matching tool name. */
export async function approvalSourceTurn(tx: Tx, t: Turn): Promise<Turn> {
  const [source] = await tx
    .select({ turn: agentTurns })
    .from(approvalRequests)
    .innerJoin(agentTurns, eq(agentTurns.eventId, approvalRequests.eventId))
    .where(
      and(
        eq(approvalRequests.cardMessageId, t.messageId),
        eq(approvalRequests.kind, "tool.call"),
        eq(approvalRequests.status, "approved"),
        eq(agentTurns.agentId, t.agentId),
        eq(agentTurns.userId, t.userId),
        eq(agentTurns.conversationId, t.conversationId),
      ),
    )
    .limit(1);
  if (source) return source.turn;
  const [privateUse] = await tx
    .select({ turn: agentTurns })
    .from(keyUseRequests)
    .innerJoin(agentTurns, eq(agentTurns.eventId, keyUseRequests.eventId))
    .where(
      and(
        eq(keyUseRequests.continuationId, t.eventId),
        eq(agentTurns.userId, t.userId),
        eq(agentTurns.agentId, t.agentId),
        eq(agentTurns.conversationId, t.conversationId),
      ),
    );
  return privateUse?.turn ?? t;
}

export async function approvalParent(tx: Tx, eventId: string | null) {
  if (!eventId) return null;
  const [parent] = await tx
    .select({
      id: approvalSubagentTurns.subagentId,
      name: approvalSubagentTurns.name,
      turn: agentTurns,
      threadId: messages.threadId,
    })
    .from(approvalSubagentTurns)
    .innerJoin(agentTurns, eq(agentTurns.eventId, approvalSubagentTurns.parentEventId))
    .innerJoin(messages, eq(messages.id, agentTurns.messageId))
    .where(eq(approvalSubagentTurns.eventId, eventId))
    .limit(1);
  return parent ?? null;
}

export async function parentCard(
  tx: Tx,
  row: { eventId: string | null; requestedForUserId: string | null; requestedByAgentId: string | null },
  conversationId: string,
) {
  const parent = await approvalParent(tx, row.eventId);
  if (!parent) return null;
  if (
    parent.turn.userId !== row.requestedForUserId ||
    parent.turn.agentId !== row.requestedByAgentId ||
    parent.turn.conversationId !== conversationId ||
    parent.turn.stoppedAt ||
    !(await activeApprovalTask(tx, parent.turn))
  )
    throw invalid();
  return parent;
}
