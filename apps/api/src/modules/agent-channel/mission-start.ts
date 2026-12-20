import { agentTurns, missions, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { deliverFirstTask, type TaskWakesDeps } from "./task-wakes";
import { lockTask, startTask } from "./tasks";

type StartInput = {
  agentId: string;
  conversationId: string;
  threadRootId: string | null;
  proposedByEventId: string | null;
  goal: string;
  maxHours: number;
  maxTurns: number;
};
const refused = () =>
  conflict("The mission could not start. Check this agent's permissions and limits.", "mission_unavailable");

/** Starts from an accepted plan, never a fabricated mention. The owner is the
 * current transaction principal and all other facts come from the locked revision. */
export async function startReviewedMission(tx: Tx, core: Core, input: StartInput) {
  const { userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const { agentId, conversationId, threadRootId, proposedByEventId, maxHours, maxTurns } = input;
  const [member] = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)))
    .for("share");
  if (!member) throw notFound();
  const from = proposedByEventId ? await proposal(tx, input, userId, proposedByEventId) : null;
  const result = await startTask(tx, core, {
    goal: input.goal,
    mission: { agentId, conversationId, threadRootId, maxHours, maxTurns, tainted: from?.tainted ?? false },
  });
  if (!result.ok) {
    if (result.code === "task_active")
      throw conflict("This conversation already has an active task.", "task_active");
    if (result.code === "org_cap")
      throw conflict("The workspace has reached its running task limit.", "org_cap");
    throw refused();
  }
  return result.task.id;
}
async function proposal(
  tx: Tx,
  target: Pick<StartInput, "agentId" | "conversationId">,
  userId: string,
  eventId: string,
) {
  const [turn] = await tx
    .select({
      tainted: agentTurns.tainted,
      memberData: agentTurns.memberData,
      sessionOutputRead: agentTurns.sessionOutputRead,
    })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.eventId, eventId),
        eq(agentTurns.userId, userId),
        eq(agentTurns.agentId, target.agentId),
        eq(agentTurns.conversationId, target.conversationId),
        isNull(agentTurns.privateKind),
        isNull(agentTurns.stoppedAt),
      ),
    )
    .for("share");
  if (!turn) throw refused();
  return turn;
}
export async function deliverReviewedMission(tx: Tx, core: Core, deps: TaskWakesDeps, taskId: string) {
  const task = await lockTask(tx, taskId);
  const [row] = await tx
    .select()
    .from(missions)
    .where(and(eq(missions.taskId, taskId), eq(missions.status, "accepted")));
  if (
    !task ||
    !row ||
    row.agentId !== task.agentId ||
    row.userId !== task.requesterUserId ||
    row.conversationId !== task.conversationId ||
    row.rootMessageId !== task.threadRootId
  )
    throw refused();
  const result = await deliverFirstTask(tx, core, deps, task);
  if (!result.delivered) {
    if (result.reason === "daily_limit")
      throw conflict("This agent has reached its daily turn limit.", "daily_limit");
    throw refused();
  }
  if (row.proposedByEventId) {
    const { memberData, sessionOutputRead } = await proposal(tx, row, row.userId, row.proposedByEventId);
    if (memberData || sessionOutputRead)
      await tx
        .update(agentTurns)
        .set({
          ...(memberData ? { memberData: true } : {}),
          ...(sessionOutputRead ? { sessionOutputRead: true } : {}),
        })
        .where(eq(agentTurns.eventId, task.startedEventId));
  }
}
