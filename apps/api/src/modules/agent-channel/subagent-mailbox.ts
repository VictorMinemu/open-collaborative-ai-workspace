import type { AgentChannelSubagentSend } from "@ocw/contracts";
import { helperBatches as B, taskHelpers as H, type Tx, backgroundExecutions as X } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { backgroundRequest } from "../../lib/background-request";
import { refusedBackground } from "./background-command";
import { cancelPrivateEvents } from "./background-turn";
import { selectPrivateConnection } from "./private-capabilities";
import {
  activeHelper,
  type HelperRow,
  helperReply,
  MAX_HELPER_TURNS,
  queueHelper,
  roomForHelper,
  taskHelpers,
} from "./subagent-queue";
import { closeHelperRequests } from "./subagent-return";
import { settleBatch } from "./subagent-wakes";
import { type HelperDeps, helperPolicy } from "./subagents";
import { refreshTaskCard } from "./task-card";
import type { BotTaskRow } from "./tasks";

/** A running event owns its admitted input, so an arriving message for that
 * event is always queued for the next generation. Ordinals never reset. */
export async function sendHelper(
  tx: Tx,
  deps: HelperDeps,
  task: BotTaskRow,
  input: AgentChannelSubagentSend,
) {
  const request = await backgroundRequest(tx, input.requestId, "helper.send", { taskId: task.id, ...input });
  const h = (await taskHelpers(tx, task.id, true)).find((item) => item.id === input.helperId);
  if (!h) return refusedBackground("not_in_turn");
  if (request.previous) return helperReply(h);
  if (!activeHelper(h.status)) return refusedBackground("stopped");
  if (h.status === "approval") return refusedBackground("not_approved");
  const policy = await helperPolicy(tx, deps, task, h.parentEventId);
  if (!policy) return refusedBackground("not_in_turn");
  if (!(await selectPrivateConnection(tx, deps, "helper"))) return refusedBackground("unsupported");
  if (h.mailbox.length >= 8 || (h.status !== "queued" && h.sequence >= MAX_HELPER_TURNS))
    return refusedBackground("limit");
  const requeue = h.status === "waiting";
  const needsTurn = requeue || (h.status === "running" && !h.mailbox.length);
  if (needsTurn && !(await roomForHelper(tx, task, policy.dailyLimit))) return refusedBackground("limit");
  const [updated] = await tx
    .update(H)
    .set({
      mailbox: [...h.mailbox, input.text],
      updatedAt: new Date().toISOString(),
      ...(requeue ? { status: "queued" as const, sequence: h.sequence + 1 } : {}),
    })
    .where(eq(H.id, h.id))
    .returning();
  if (!updated) throw new Error("Missing helper mailbox");
  if (requeue) {
    await tx
      .update(B)
      .set({ readyAt: null })
      .where(and(eq(B.id, h.batchId), isNull(B.consumedAt)));
    await queueHelper(tx, deps.core, updated);
  }
  await request.save(h.id);
  await deps.core.audit.record(tx, {
    action: "background.helper_sent",
    actorKind: "agent",
    actorId: h.agentId,
    agentId: h.agentId,
    userId: h.userId,
    resourceType: "task_helper",
    resourceId: h.id,
    metadata: {
      taskId: task.id,
      eventId: input.eventId,
      sequence: h.sequence,
      pending: updated.mailbox.length,
    },
  });
  return helperReply(updated);
}

/** The caller owns the task lock. Stop targeted generations in a stable
 * order. A terminal slot is history and never available for another helper. */
export async function cancelHelpers(
  tx: Tx,
  core: Core,
  taskId: string,
  opts: { helperId?: string; byUserId?: string; now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  const selected = (await taskHelpers(tx, taskId, true)).filter(
    (h) => !opts.helperId || h.id === opts.helperId,
  );
  const ids = selected.filter((h) => activeHelper(h.status)).map((h) => h.id);
  if (!ids.length) return selected;
  const events = await tx
    .select({ id: X.eventId })
    .from(X)
    .where(
      and(
        eq(X.taskId, taskId),
        inArray(X.helperId, ids),
        inArray(X.state, ["queued", "claimed", "admitted"]),
      ),
    )
    .orderBy(X.eventId);
  await cancelPrivateEvents(
    tx,
    core,
    events.map((e) => e.id),
    now,
  );
  await closeHelperRequests(
    tx,
    core,
    selected.filter((h) => ids.includes(h.id)),
  );
  const closed = await tx
    .update(H)
    .set({ status: "stopped", mailbox: [], approvalId: null, updatedAt: now.toISOString() })
    .where(inArray(H.id, ids))
    .returning();
  for (const h of closed)
    await core.audit.record(tx, {
      action: "background.helper_stopped",
      actorKind: opts.byUserId ? "user" : "agent",
      actorId: opts.byUserId ?? h.agentId,
      userId: h.userId,
      agentId: h.agentId,
      resourceType: "task_helper",
      resourceId: h.id,
      metadata: { taskId, parentEventId: h.parentEventId },
    });
  return closed;
}
export async function stopHelper(
  tx: Tx,
  core: Core,
  task: BotTaskRow,
  input: { requestId: string; helperId: string; eventId?: string },
  byUserId?: string,
) {
  const request = await backgroundRequest(tx, input.requestId, "helper.stop", {
    taskId: task.id,
    ...input,
    byUserId: byUserId ?? null,
  });
  const [h]: HelperRow[] = request.previous
    ? (await taskHelpers(tx, task.id)).filter((row) => row.id === request.previous)
    : await cancelHelpers(tx, core, task.id, { helperId: input.helperId, ...(byUserId ? { byUserId } : {}) });
  if (!h) return refusedBackground("not_in_turn");
  if (!request.previous) {
    await request.save(h.id);
    await settleBatch(tx, core, task, h.batchId);
    await refreshTaskCard(tx, core, task);
  }
  return helperReply(h);
}
