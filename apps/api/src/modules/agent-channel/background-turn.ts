import { randomUUID } from "node:crypto";
import { AgentChannelEventTypes, AgentTurnStopCellEvent, cellTopic, type MentionModel } from "@ocw/contracts";
import { agentTurns as T, type Tx, tenantOf, backgroundExecutions as X } from "@ocw/db";
import { and, inArray, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { privateTurnPolicy } from "../bot-capabilities";
import type { PermissionService } from "../organization";
import { selectPrivateConnection } from "./private-capabilities";

type ReviewDelivery = {
  agentId: string;
  conversationId: string;
  followUpId: string;
  occurrenceId: string;
  eventId: string;
  leaseId: string;
  leaseUntil: string;
  model: MentionModel;
  tainted: boolean;
};
export async function deliverPrivateReview(
  tx: Tx,
  deps: { core: Core; perms: PermissionService },
  d: ReviewDelivery,
) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) return false;
  const connection = await selectPrivateConnection(tx, deps, "review");
  if (!connection) return false;
  const { core, perms } = deps,
    { agentId, conversationId, eventId, occurrenceId } = d;
  const policy = await privateTurnPolicy(tx, core, perms, {
    kind: "review",
    agentId,
    conversationId,
    tainted: d.tainted,
  });
  if (!policy || policy.model.modelId !== d.model.modelId || policy.model.provider !== d.model.provider)
    return false;
  const identity = { organizationId, userId, agentId, conversationId, eventId };
  const laneId = randomUUID(),
    connectionId = connection.connectionId;
  const [created] = await tx
    .insert(T)
    .values({
      ...identity,
      conversationKind: policy.conversationKind,
      messageId: occurrenceId,
      originKind: "automation",
      originRef: d.followUpId,
      privateKind: "review",
      backgroundScopeHash: policy.modelRevision,
      tainted: d.tainted,
    })
    .onConflictDoNothing()
    .returning({ id: T.eventId });
  if (!created) return false;
  await tx.insert(X).values({
    ...identity,
    occurrenceId,
    leaseId: d.leaseId,
    leaseUntil: d.leaseUntil,
    ordinal: 1,
    modelRevision: policy.modelRevision,
    laneId,
    connectionId,
  });
  const type = "agent.background.v1";
  await core.realtime.appendEvent(tx, cellTopic(organizationId), type, {
    type,
    agentId,
    organizationId,
    cellId: organizationId,
    eventId,
    laneId,
    connectionId,
  });
  await core.audit.record(tx, {
    action: "background.review_queued",
    actorKind: "system",
    userId,
    agentId,
    resourceType: "background_occurrence",
    resourceId: occurrenceId,
    metadata: { eventId },
  });
  return true;
}

/** Stop authority is persisted before the signal. A disconnected cell cannot
 * later admit or complete this work, even if the fast-path frame was missed. */
export async function cancelPrivateEvents(tx: Tx, core: Core, eventIds: string[], now: Date) {
  if (!eventIds.length) return;
  const { organizationId } = tenantOf(tx);
  const finishedAt = now.toISOString();
  const turns = await tx
    .update(T)
    .set({ stoppedAt: finishedAt, doneAt: finishedAt })
    .where(
      and(
        inArray(T.eventId, eventIds),
        inArray(T.privateKind, ["review", "helper"]),
        isNull(T.stoppedAt),
        isNull(T.doneAt),
      ),
    )
    .returning({ eventId: T.eventId, agentId: T.agentId });
  await tx
    .update(X)
    .set({ state: "cancelled", finishedAt })
    .where(and(inArray(X.eventId, eventIds), inArray(X.state, ["queued", "claimed", "admitted"])));
  for (const turn of turns)
    await core.realtime.appendEvent(
      tx,
      cellTopic(organizationId),
      AgentChannelEventTypes.turnStop,
      AgentTurnStopCellEvent.parse(turn),
    );
}
