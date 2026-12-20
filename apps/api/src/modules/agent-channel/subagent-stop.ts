import { approvalRequests as R, agentTurns as T, type Tx } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { cancelPrivateEvents } from "./background-turn";
import type { BotTaskRow } from "./tasks";

/** Only the owning approval service can close the decision. A helper waiting
 * for approval has already reported done, so it also needs an explicit Stop. */
export async function closeHelperRequestIds(tx: Tx, core: Core, ids: string[]) {
  if (!ids.length) return;
  const pending = await tx
    .select({ id: R.id, eventId: T.eventId })
    .from(R)
    .innerJoin(T, and(eq(T.eventId, R.eventId), eq(T.privateKind, "helper")))
    .where(and(inArray(R.id, ids), eq(R.status, "pending"), eq(R.kind, "tool.call")))
    .orderBy(R.id);
  if (!pending.length) return;
  await tx
    .update(T)
    .set({ stoppedAt: new Date().toISOString() })
    .where(
      and(
        inArray(
          T.eventId,
          pending.map((p) => p.eventId),
        ),
        isNull(T.stoppedAt),
      ),
    );
  if (!core.closeHelperApprovals) throw new Error("No approval lifecycle");
  await core.closeHelperApprovals(
    tx,
    pending.map((p) => p.id),
  );
}

/** The terminal task update closes all private leases and slots through its
 * narrow database trigger, including when a moderator cannot see them. The
 * task lock is still held. Only platform turn IDs and request IDs are read
 * here. Neither the worker nor a moderator needs a private data lens. */
export async function stopHelpers(tx: Tx, core: Core, task: BotTaskRow) {
  if (!task.helpersAttached) return;
  const scope = and(
    eq(T.taskId, task.id),
    eq(T.organizationId, task.organizationId),
    eq(T.agentId, task.agentId),
    eq(T.userId, task.requesterUserId),
    eq(T.privateKind, "helper"),
  );
  const live = await tx
    .select({ id: T.eventId })
    .from(T)
    .where(and(scope, isNull(T.doneAt), isNull(T.stoppedAt)))
    .orderBy(T.eventId);
  const pending = await tx
    .select({ id: R.id })
    .from(R)
    .innerJoin(T, eq(T.eventId, R.eventId))
    .where(and(scope, eq(R.kind, "tool.call"), eq(R.status, "pending")))
    .orderBy(R.id);
  await closeHelperRequestIds(
    tx,
    core,
    pending.map((p) => p.id),
  );
  await cancelPrivateEvents(
    tx,
    core,
    live.map((t) => t.id),
    new Date(),
  );
  await core.audit.record(tx, {
    action: "background.helpers_closed",
    actorKind: "system",
    agentId: task.agentId,
    userId: task.requesterUserId,
    resourceType: "bot_task",
    resourceId: task.id,
    metadata: { active: live.length, pending: pending.length },
  });
}
