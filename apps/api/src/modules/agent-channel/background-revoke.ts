import { botTasks as K, agentTurns as T, type Tx } from "@ocw/db";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { Core } from "../../core";
import { cancelPrivateEvents } from "./background-turn";
import { lockOrganizationTasks, stopTask } from "./tasks";

export type BackgroundSubject = { agentId: string } | { userId: string };

const affectedTasks = (tx: Tx, target: BackgroundSubject) =>
  tx
    .select()
    .from(K)
    .where(
      and(
        eq(K.kind, "task"),
        "userId" in target ? eq(K.requesterUserId, target.userId) : eq(K.agentId, target.agentId),
        or(eq(K.helpersAttached, true), eq(K.missionAttached, true)),
        inArray(K.status, ["running", "waiting"]),
      ),
    )
    .orderBy(K.id)
    .for("update");
/** Serialize with admission and tool claims before the agent or member
 * changes. Otherwise a claim could be waiting on the same agent row. */
export async function lockBackgroundSubject(tx: Tx, target: BackgroundSubject) {
  await lockOrganizationTasks(tx);
  await affectedTasks(tx, target);
}
/** Called by the owning lifecycle transaction under the organization
 * lock. Use the same terminal path as a timeout and never impersonate the
 * requester. At most the existing number of active tasks can match. */
export async function revokeBackgroundTasks(tx: Tx, core: Core, target: BackgroundSubject) {
  const byUser = "userId" in target;
  const tasks = await affectedTasks(tx, target);
  for (const task of tasks)
    await stopTask(tx, core, task, byUser ? "access_lost" : "bot_unavailable", { notify: false });
  const attempts = await tx
    .select({ id: T.eventId })
    .from(T)
    .where(
      and(
        byUser ? eq(T.userId, target.userId) : eq(T.agentId, target.agentId),
        eq(T.privateKind, "review"),
        isNull(T.doneAt),
        isNull(T.stoppedAt),
      ),
    )
    .orderBy(T.eventId);
  await cancelPrivateEvents(
    tx,
    core,
    attempts.map((row) => row.id),
    new Date(),
  );
  return { tasks: tasks.length, reviews: attempts.length };
}
