import { AgentChannelEventTypes, AgentTurnStopCellEvent, BotQueueView, cellTopic, Id } from "@ocw/contracts";
import { agentChains, agentTurns, type Tx } from "@ocw/db";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import {
  announceAgentChat,
  botChatKey,
  botQueueView,
  dispatchQueueHead,
  lockBotQueue,
  lostTurnOf,
  publishQueueChanged,
  redeliverLostTurn,
  runningTurnOf,
} from "../chat";
import { finishActivityForTurn } from "./activity";
import { cancelChain } from "./chains";
import { revokeTurnWork } from "./turn-stop";

/**
 * Turns whose cell went silent (ADR-0156). A cell pings `/typing` every few seconds for each turn it runs, naming the
 * turn; the last ping is kept in Redis. A private chat's turn that was working and has not been heard of for
 * `TURN_SILENT_MS` is lost: `lost_at` is set, the chat stops showing it as working, its queue goes on, and the person
 * gets "Try again". A turn the cell never picked up (it is off, its events wait for it) is lost only at the 30 minutes
 * after which it already stopped counting as running.
 *
 * Nothing is refused to a lost turn: if its cell comes back, the next ping (or its reply and done) takes the mark away.
 * Trying again is what ends it for good: the lost turn is stopped first (every later post or tool call of it is
 * refused, `turn_stopped`), then the same message is delivered as a new turn whose id derives from the lost one, so
 * there is never a second answer to one message.
 *
 * Only private chats of a bot: a long task has its own card, tick and Stop (ADR-0042), and a channel its consult and
 * automation ticks.
 */
export const TURN_SILENT_MS = 3 * 60_000;
const ALIVE_TTL_SECONDS = 24 * 3_600;
const aliveKey = (eventId: string) => `ocw:turn:alive:${eventId}`;

/** A ping of a running turn. Best effort: a turn without signs of life is never declared lost early. */
export async function turnAlive(
  core: Core,
  organizationId: string,
  { eventId, lost }: { eventId: string; lost: boolean },
  now = Date.now(),
): Promise<void> {
  try {
    await core.bus.pub.set(aliveKey(eventId), String(now), {
      expiration: { type: "EX", value: ALIVE_TTL_SECONDS },
    });
  } catch (err) {
    core.log.warn({ eventId, err: { name: (err as Error)?.name } }, "turn sign of life not kept");
  }
  if (!lost) return;
  // Its cell came back before anyone tried again.
  await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [back] = await tx
      .update(agentTurns)
      .set({ lostAt: null })
      .where(
        and(
          eq(agentTurns.eventId, eventId),
          isNotNull(agentTurns.lostAt),
          isNull(agentTurns.doneAt),
          isNull(agentTurns.stoppedAt),
        ),
      )
      .returning({ conversationId: agentTurns.conversationId, userId: agentTurns.userId });
    if (back) await announce(tx, core, back);
  });
}

async function announce(tx: Tx, core: Core, turn: { conversationId: string; userId: string }) {
  await announceAgentChat(tx, core, turn.conversationId);
  await publishQueueChanged(tx, core, { conversationId: turn.conversationId, authorUserId: turn.userId });
}

/**
 * One pass. `since` is when this process began to listen: signs of life that arrived nowhere while the API was away are
 * not a silence of the cell.
 */
export async function sweepLostTurns(core: Core, p: { since: number; now?: number }): Promise<number> {
  const now = p.now ?? Date.now();
  if (now - p.since < TURN_SILENT_MS) return 0;
  const silent = await core.db.pool.query<{
    organization_id: string;
    event_id: string;
    stale: boolean;
    answered: boolean;
  }>("select * from app.silent_agent_turns(null,500)");
  if (!silent.rows.length) return 0;
  const seen = await core.bus.pub.mGet(silent.rows.map((r) => aliveKey(r.event_id)));
  let lost = 0;
  for (const [i, row] of silent.rows.entries()) {
    const last = seen[i];
    const gone = last ? now - Number(last) >= TURN_SILENT_MS : row.stale && !row.answered;
    if (gone && (await markLost(core, row.organization_id, row.event_id))) lost += 1;
  }
  return lost;
}

async function markLost(core: Core, organizationId: string, eventId: string): Promise<boolean> {
  const turn = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [marked] = await tx
      .update(agentTurns)
      .set({ lostAt: sql`now()` })
      .where(
        and(
          eq(agentTurns.eventId, eventId),
          isNull(agentTurns.lostAt),
          isNull(agentTurns.doneAt),
          isNull(agentTurns.stoppedAt),
        ),
      )
      .returning();
    if (!marked) return null;
    await finishActivityForTurn(tx, core, marked);
    await announce(tx, core, marked);
    return marked;
  });
  if (!turn) return false;
  core.log.warn({ organizationId, eventId, agentId: turn.agentId }, "agent turn lost");
  await dispatchQueueHead(core, {
    organizationId,
    agentId: turn.agentId,
    conversationId: turn.conversationId,
  });
  return true;
}

const turnNotFound = () => notFound("Turn not found", "turn_not_found");

/** The person asks a lost turn's message again. Pressed twice, or from two devices, it is one new turn. */
export async function retryLostTurn(
  tx: Tx,
  core: Core,
  req: FastifyRequest,
  eventId: string,
): Promise<BotQueueView> {
  const { userId } = authOf(req);
  const [found] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, eventId)).limit(1);
  if (!found || found.privateKind || found.userId !== userId) throw turnNotFound();
  const p = await botChatKey(tx, core, found.conversationId, userId, true, req);
  if (p.agentId !== found.agentId) throw turnNotFound();
  await lockBotQueue(tx, p);
  const lost = await lostTurnOf(tx, p);
  // Already asked again, answered after all, or overtaken by a newer message: the view says what is true now.
  if (lost?.eventId !== eventId) return botQueueView(tx, core, p);
  if (await runningTurnOf(tx, p))
    throw new HttpError(409, "turn_running", "Wait for the current answer, then try again.");

  const [rooted] = await tx
    .select({ id: agentChains.id })
    .from(agentChains)
    .where(eq(agentChains.rootEventId, eventId))
    .limit(1);
  const [ended] = await tx
    .update(agentTurns)
    .set({ stoppedAt: sql`now()`, stoppedByUserId: userId })
    .where(
      and(
        eq(agentTurns.eventId, eventId),
        isNotNull(agentTurns.lostAt),
        isNull(agentTurns.stoppedAt),
        isNull(agentTurns.doneAt),
      ),
    )
    .returning({ eventId: agentTurns.eventId });
  if (!ended) return botQueueView(tx, core, p);
  await revokeTurnWork(tx, core, found);
  if (rooted) await cancelChain(tx, { core }, rooted.id, { byUserId: userId, reason: "user" });
  await announce(tx, core, found);
  // If the cell still holds that run, it ends it. Before the new turn on the same stream.
  await core.realtime.appendEvent(
    tx,
    cellTopic(p.organizationId),
    AgentChannelEventTypes.turnStop,
    AgentTurnStopCellEvent.parse({ eventId, agentId: found.agentId }),
    { actorUserId: userId },
  );
  const retried = await redeliverLostTurn(tx, core, req, p, lost);
  if (!retried)
    throw new HttpError(409, "turn_not_retried", "This agent can't take the message now. Try again later.");
  await core.audit.record(tx, {
    action: "agent.turn.retry",
    actorKind: "user",
    actorId: userId,
    userId,
    agentId: found.agentId,
    resourceType: "agent_turn",
    resourceId: eventId,
    result: "success",
    metadata: {
      eventId,
      retryEventId: retried,
      agentId: found.agentId,
      conversationId: found.conversationId,
    },
  });
  return botQueueView(tx, core, p);
}

export function registerLostTurns(app: App, core: Core): void {
  const since = Date.now();
  core.jobs.schedule("agent_turn.lost_sweep", "* * * * *");
  core.jobs.work("agent_turn.lost_sweep", async () => {
    await sweepLostTurns(core, { since });
  });
  app.post(
    "/api/v1/agent-turns/:eventId/retry",
    {
      config: { authz: "user" as const },
      preHandler: core.identity.requireUser,
      schema: {
        tags: ["agent-channel"],
        params: z.object({ eventId: Id }),
        response: { 200: BotQueueView },
      },
    },
    async (req) => core.db.withTenant(tenant(req), (tx) => retryLostTurn(tx, core, req, req.params.eventId)),
  );
}
