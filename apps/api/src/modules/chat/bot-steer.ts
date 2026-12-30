import { randomUUID } from "node:crypto";
import {
  AgentTurnSteerEvent,
  BOT_STEER_MAX,
  BOT_STEER_TIMEOUT_SECONDS,
  type BotSteerRefusal,
  type SteerOutcome,
  speaksThroughReport,
} from "@ocw/contracts";
import { agentTurns, botChatQueue as queue, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { cellSteerable } from "../../lib/cell-caps";
import {
  dispatchQueueHead,
  liveQueue,
  lockBotQueue,
  publishQueueChanged,
  type QueueKey,
  renumber,
  requeueSteer,
  runningTurnOf,
} from "./bot-queue";
import { authorOf, loadDirectory } from "./directory";
import { getMessage } from "./service";

export async function markSteering(
  tx: Tx,
  core: Core,
  p: QueueKey & { authorUserId: string },
  messageId: string,
): Promise<BotSteerRefusal | AgentTurnSteerEvent> {
  await lockBotQueue(tx, p);
  const row = (await liveQueue(tx, p)).find((r) => r.messageId === messageId);
  const message = await getMessage(tx, messageId);
  if (row?.state !== "queued" || !message || message.deletedAt || message.authorId !== p.authorUserId)
    return "not_queued";
  const turn = await runningTurnOf(tx, p, { ownOnly: true });
  // A watch's check or a wake of Pulse answers nobody in the chat, so a message never joins it: it goes next.
  if (!turn || turn.userId !== p.authorUserId || speaksThroughReport(turn.tools)) {
    await renumber(tx, p, row.id);
    await publishQueueChanged(tx, core, row);
    tenantOf(tx).afterCommit(() => dispatchQueueHead(core, p));
    return "not_running";
  }
  if (!(await cellSteerable(core, p.organizationId))) return "steer_unsupported";
  if (row.hasContext) return "has_context";
  const previous = await tx
    .select({ id: queue.id })
    .from(queue)
    .where(and(eq(queue.intoEventId, turn.eventId), inArray(queue.state, ["steering", "steered"])))
    .limit(BOT_STEER_MAX);
  if (previous.length >= BOT_STEER_MAX) {
    await renumber(tx, p, row.id);
    await publishQueueChanged(tx, core, row);
    return "steer_limit";
  }
  const steerEventId = randomUUID(),
    intoEventId = turn.eventId,
    now = new Date().toISOString();
  const [updated] = await tx
    .update(queue)
    .set({ state: "steering", steerRequestedAt: now, intoEventId, steerEventId, updatedAt: now })
    .where(and(eq(queue.id, row.id), eq(queue.state, "queued")))
    .returning({ id: queue.id });
  if (!updated) return "not_queued";
  const { conversationId, agentId, authorUserId: userId } = p;
  const author = authorOf(await loadDirectory(tx), "user", userId);
  const event = AgentTurnSteerEvent.parse({
    eventId: intoEventId,
    steerEventId,
    agentId,
    conversationId,
    messageId,
    body: message.body,
    author: { kind: "user", id: userId, displayName: author.displayName },
  });
  await publishQueueChanged(tx, core, row);
  return event;
}

/** The two unguessable ids name one pending injection. A replay cannot turn a decline into a success. */
export async function settleSteer(
  tx: Tx,
  core: Core,
  organizationId: string,
  eventId: string,
  steerEventId: string,
  outcome: SteerOutcome,
  source: { clientKind: string; sessionId: string },
) {
  const [turn] = await tx
    .select({ agentId: agentTurns.agentId, conversationId: agentTurns.conversationId })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId));
  const match = and(eq(queue.steerEventId, steerEventId), eq(queue.intoEventId, eventId));
  const [candidate] = turn
    ? await tx
        .select({ id: queue.id })
        .from(queue)
        .where(and(match, eq(queue.agentId, turn.agentId), eq(queue.conversationId, turn.conversationId)))
    : [];
  if (!turn || !candidate) return false;
  const key = { ...turn, organizationId };
  await lockBotQueue(tx, key);
  const [row] = await tx
    .select()
    .from(queue)
    .where(and(match, eq(queue.id, candidate.id), eq(queue.state, "steering")));
  if (!row) return true;
  const running = await runningTurnOf(tx, key, { ownOnly: true });
  const joined =
    outcome === "steered" &&
    running?.eventId === eventId &&
    running.userId === row.authorUserId &&
    row.steerRequestedAt &&
    Date.now() - Date.parse(row.steerRequestedAt) < BOT_STEER_TIMEOUT_SECONDS * 1000;
  if (joined) {
    await tx
      .update(queue)
      .set({ state: "steered", updatedAt: sql`now()` })
      .where(and(match, eq(queue.state, "steering")));
    await renumber(tx, key);
  } else {
    await requeueSteer(tx, row);
    tenantOf(tx).afterCommit(() => dispatchQueueHead(core, key));
  }
  await core.audit.record(tx, {
    ...source,
    action: "agent.turn.steer",
    actorKind: "agent",
    actorId: row.agentId,
    agentId: row.agentId,
    userId: row.authorUserId,
    resourceType: "agent_turn",
    resourceId: eventId,
    result: joined ? "success" : "denied",
    metadata: {
      conversationId: row.conversationId,
      messageId: row.messageId,
      intoEventId: eventId,
      outcome: joined ? "steered" : "declined",
    },
  });
  await publishQueueChanged(tx, core, row);
  return true;
}
