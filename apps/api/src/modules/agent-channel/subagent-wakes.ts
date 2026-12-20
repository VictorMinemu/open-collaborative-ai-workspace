import { BOT_TASK_LIMITS } from "@ocw/contracts";
import { helperBatches as B, botTasks as K, agentTurns as T, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { activeHelper, helperBarrier, taskHelpers } from "./subagent-queue";
import { type BotTaskRow, currentTurnDone, isActiveTask } from "./tasks";

/** The scheduler's first transaction sees only the trusted requester ID.
 * The second takes the task lock before looking at any private state. */
export async function withTaskWorker<R>(
  core: Core,
  organizationId: string,
  lookup: { taskId: string } | { eventId: string; agentId: string },
  run: (tx: Tx) => Promise<R>,
) {
  const userId = await core.db.withTenant({ organizationId }, async (tx) => {
    const [row] =
      "taskId" in lookup
        ? await tx
            .select({ id: K.requesterUserId })
            .from(K)
            .where(and(eq(K.id, lookup.taskId), eq(K.helpersAttached, true)))
        : await tx
            .select({ id: T.userId })
            .from(T)
            .where(and(eq(T.eventId, lookup.eventId), eq(T.agentId, lookup.agentId), isNull(T.privateKind)));
    return row?.id ?? null;
  });
  return core.db.withTenant({ organizationId, userId }, run);
}
/** A parent that simply returns while children work has yielded. Do not
 * nudge it or consume a wait. When both facts hold, schedule its ordinary
 * continuation once with the existing deterministic event ID. */
export async function releaseHelperWait(tx: Tx, core: Core, task: BotTaskRow) {
  const state = await helperBarrier(tx, task);
  if (!state) return false;
  if (state === "open" || !(await currentTurnDone(tx, task))) return true;
  if (task.status === "waiting" && task.waitKind !== "turn" && task.waitKind !== "nudge") {
    // Never shorten a timer, process deadline or Work Zone session wait.
    // If the original job already ran, replace its wake at the original time.
    if (task.wakeAt)
      await core.jobs.sendInTx(
        tx,
        "bot_task.continue",
        { organizationId: task.organizationId, taskId: task.id },
        { startAfter: new Date(task.wakeAt) },
      );
    return true;
  }
  const running = task.status === "running";
  const gap = BOT_TASK_LIMITS.minGapSeconds;
  const [next] = await tx
    .update(K)
    .set({
      status: "waiting",
      waitKind: "turn",
      waitRef: null,
      nudged: false,
      waitSeq: running ? task.waitSeq + 1 : task.waitSeq,
      wakeAt: sql`least(coalesce(${K.wakeAt},${K.deadlineAt}),${K.deadlineAt},now()+make_interval(secs=>${gap}))`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(K.id, task.id), eq(K.waitSeq, task.waitSeq), eq(K.status, task.status)))
    .returning({ wakeAt: K.wakeAt });
  if (next?.wakeAt)
    await core.jobs.sendInTx(
      tx,
      "bot_task.continue",
      { organizationId: task.organizationId, taskId: task.id },
      { startAfter: new Date(next.wakeAt) },
    );
  return true;
}

export async function settleBatch(tx: Tx, core: Core, task: BotTaskRow, batchId: string) {
  if (!isActiveTask(task)) return;
  const children = await taskHelpers(tx, task.id, true);
  if (children.some((h) => h.batchId === batchId && activeHelper(h.status))) return;
  const [ready] = await tx
    .update(B)
    .set({ readyAt: sql`now()` })
    .where(and(eq(B.id, batchId), eq(B.taskId, task.id), isNull(B.readyAt), isNull(B.consumedAt)))
    .returning({ id: B.id });
  if (ready) await releaseHelperWait(tx, core, task);
}

/** Consume only in the successful parent delivery transaction. The stream
 * gets a hint, while list rechecks every claim at the time of retrieval. */
export async function takeReadyBatch(tx: Tx, task: BotTaskRow) {
  if (!task.helpersAttached || task.requesterUserId !== tenantOf(tx).userId) return false;
  const [batch] = await tx
    .update(B)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(B.taskId, task.id), isNull(B.consumedAt), sql`${B.readyAt} is not null`))
    .returning({ id: B.id });
  return !!batch;
}
