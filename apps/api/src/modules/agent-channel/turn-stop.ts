import {
  AgentChannelEventTypes,
  AgentTurnStopCellEvent,
  type AgentTurnStoppedEvent,
  AgentTurnStopResponse,
  cellTopic,
  EphemeralTypes,
  Id,
} from "@ocw/contracts";
import { agentChains, agentTurns, messages, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { invalidateTurnReviews } from "../approval";
import {
  agentChatOf,
  announceAgentChat,
  BOT_TURN_KINDS,
  convTopic,
  createConversationAccess,
  dispatchQueueHead,
  dmAgentOf,
  lockNextSeq,
  publishQueueChanged,
  TURN_RUNNING_MINUTES,
} from "../chat";
import { stopFolderOperations } from "../local-folders";
import type { PermissionService } from "../organization";
import { finishActivityForTurn } from "./activity";
import { cancelChain } from "./chains";
import type { AgentTurnRow } from "./claim";
import { lockHelperExecution } from "./private-guard";
import { cancelHelpers } from "./subagent-mailbox";
import { settleBatch } from "./subagent-wakes";
import { refreshTaskCard } from "./task-card";
import { isActiveTask, lockOrganizationTasks, lockTask, mayStopBotWork, stopTask } from "./tasks";
import { judgedConversationId } from "./work-session-calls";

/**
 * Stop for a bot turn (Phase 07.23, D-09, D-17; AGS-07): `POST /api/v1/agent-turns/:eventId/stop`, platform-authoritative.
 * A person who reads the turn's conversation and may stop it marks the running turn stopped in ONE conditional update
 * (`stopped_at`, `stopped_by_user_id`); from then on the Agent Channel API refuses every tool call and post of that turn
 * (`turn_stopped`: the claim's conditional UPDATE, `liveTurn`, the reply target). Then, in the same transaction: the cell
 * hears `agent.turn_stop.v1 { eventId, agentId }` on `cell:<org>` (the plugin aborts that run on its fast path, plan 06),
 * the conversation's readers hear the ids-only ephemeral `agent.turn_stopped` after the commit, and one
 * `agent.turn.stop` is audited (actor, agent, ids only). The turn's live activity stops running (its clearing frame goes
 * to the readers), its long task is stopped (ADR-0042, `stopped_by_person`) and the chain it roots is cancelled
 * (ADR-0027, `user`); typing posted later with its event id is dropped. A stop is never a failure: no error notice, no
 * failure count.
 *
 * Only a running turn stops: no `done_at`, no `stopped_at`, younger than 30 minutes (the lost-turn window the chat list's
 * "working" state and ADR-0042's tick use). A finished or lost turn is 409 `turn_done`; a second stop answers
 * `alreadyStopped` and writes nothing. A turn of a conversation the caller cannot read, of another organization (RLS) or
 * that does not exist is 404 `turn_not_found` (existence hidden); a reader who may not stop it is 403 `not_allowed`.
 */

const tags = ["agent-channel"];
const NOT_FOUND = "Turn not found";

/** The window in which an unfinished turn still counts as running (older = lost; `agent-chat-list.ts`, ADR-0042). */
export { TURN_RUNNING_MINUTES };

const turnNotFound = () => notFound(NOT_FOUND, "turn_not_found");

/**
 * Who may stop a bot turn (D-09), exactly three people: the person whose message started it (`agent_turns.user_id`); a
 * moderator of its channel (`message.delete_any`, a thread judged on its channel; `mayStopBotWork`, the task Stop's rule
 * without the bot's managers); or the owner of the personal agent's chat it runs in (an agent chat or the agent's DM,
 * `agent_chats.owner_user_id`). Never an admin as such, never the bot's manager, never an AI chat's owner. The caller has
 * already checked that `userId` reads the turn's conversation (404 otherwise); the server decides on every click.
 */
export async function mayStopTurn(
  tx: Tx,
  perms: PermissionService,
  turn: Pick<AgentTurnRow, "userId" | "conversationId" | "agentId">,
  userId: string,
): Promise<boolean> {
  const work = { requesterUserId: turn.userId, conversationId: turn.conversationId, agentId: turn.agentId };
  if (await mayStopBotWork(tx, perms, work, userId, { includeManagers: false })) return true;
  const chat = await agentChatOf(tx, await judgedConversationId(tx, turn.conversationId));
  return chat !== null && chat.ownerUserId === userId && chat.agentId === turn.agentId;
}

/** The single-level thread a turn runs in (its trigger message's thread root), or null at the conversation's root. */
async function threadRootOf(tx: Tx, turn: Pick<AgentTurnRow, "messageId">): Promise<string | null> {
  const [trigger] = await tx
    .select({ id: messages.id, threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, turn.messageId))
    .limit(1);
  return trigger?.threadId ?? null;
}

/**
 * What a turn that was just marked stopped leaves open: its folder changes, private sign-ins and reviews end with it, and
 * its live activity stops running (the clearing frame goes after the commit). Every path that sets `stopped_at` for a
 * person runs it.
 */
export async function revokeTurnWork(tx: Tx, core: Core, turn: AgentTurnRow): Promise<void> {
  if (core.localFolders) await stopFolderOperations(tx, core.localFolders, turn.eventId);
  await core.stopPrivateSignIns?.(tx, turn.eventId);
  await invalidateTurnReviews(tx, turn.eventId);
  await finishActivityForTurn(tx, core, turn);
}

/**
 * Stops the turn `eventId` for the person of `req`, in their tenant transaction (see the file comment).
 * Throws the route's 404 / 403 / 409; answers `{ stopped: true, alreadyStopped }` otherwise.
 */
export async function stopTurn(
  tx: Tx,
  deps: { core: Core; perms: PermissionService },
  p: { req: FastifyRequest; eventId: string },
): Promise<AgentTurnStopResponse> {
  const { core, perms } = deps;
  const { userId } = authOf(p.req);
  const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, p.eventId)).limit(1);
  if (!turn || turn.privateKind === "review" || (turn.privateKind === "helper" && turn.userId !== userId))
    throw turnNotFound();
  // The resolver: the caller reads the turn's conversation (a thread through its channel), else it does not exist.
  const judged = await judgedConversationId(tx, turn.conversationId);
  try {
    await createConversationAccess(core).readable(p.req, tx, judged, {
      kinds: BOT_TURN_KINDS,
      notFoundMessage: NOT_FOUND,
    });
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) throw turnNotFound();
    throw err;
  }
  if (!(await mayStopTurn(tx, perms, turn, userId))) {
    throw new HttpError(
      403,
      "not_allowed",
      "Only the person who started this turn, the chat's owner or a channel moderator can stop it",
    );
  }
  if (turn.stoppedAt) return { stopped: true, alreadyStopped: true };

  // Lock order, before the turn row: the task row (the task routes lock it before they claim the turn), then the stream
  // of the chain this turn roots (the consult route holds it while it claims the turn, chains.ts CR-A-02).
  if (turn.taskId && turn.backgroundScopeHash) await lockOrganizationTasks(tx);
  const task = turn.taskId ? await lockTask(tx, turn.taskId) : null;
  if (turn.privateKind === "helper") {
    if (!task || task.requesterUserId !== userId) throw turnNotFound();
    const [current] = await tx
      .select({ stopped: agentTurns.stoppedAt, done: agentTurns.doneAt })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, turn.eventId));
    if (current?.stopped) return { stopped: true, alreadyStopped: true };
    const locked =
      current && !current.done && isActiveTask(task)
        ? ((await lockHelperExecution(tx, turn, "admitted")) ??
          (await lockHelperExecution(tx, turn, "queued")))
        : null;
    if (!locked) throw new HttpError(409, "turn_done", "This turn already finished");
    await cancelHelpers(tx, core, task.id, { helperId: locked.helper.id, byUserId: userId });
    await tx.update(agentTurns).set({ stoppedByUserId: userId }).where(eq(agentTurns.eventId, turn.eventId));
    await settleBatch(tx, core, task, locked.helper.batchId);
    await refreshTaskCard(tx, core, (await lockTask(tx, task.id)) ?? task);
    return { stopped: true, alreadyStopped: false };
  }
  const [rooted] = await tx
    .select({ id: agentChains.id, conversationId: agentChains.conversationId })
    .from(agentChains)
    .where(eq(agentChains.rootEventId, turn.eventId))
    .limit(1);
  if (rooted) await lockNextSeq(tx, convTopic(rooted.conversationId));

  const [marked] = await tx
    .update(agentTurns)
    .set({ stoppedAt: sql`now()`, stoppedByUserId: userId })
    .where(
      and(
        eq(agentTurns.eventId, turn.eventId),
        isNull(agentTurns.stoppedAt),
        isNull(agentTurns.doneAt),
        sql`${agentTurns.createdAt} > now() - make_interval(mins => ${TURN_RUNNING_MINUTES})`,
      ),
    )
    .returning({ eventId: agentTurns.eventId });
  if (!marked) {
    // A concurrent Stop won (idempotent), or the turn is no longer running.
    const [now] = await tx
      .select({ stoppedAt: agentTurns.stoppedAt })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, turn.eventId))
      .limit(1);
    if (now?.stoppedAt) return { stopped: true, alreadyStopped: true };
    throw new HttpError(409, "turn_done", "This turn already finished");
  }

  await revokeTurnWork(tx, core, turn);
  // ADR-0042: stopping a task's turn stops the task, as the task's own Stop does (the person acted: no thread message;
  // the card says who stopped it; `wait_seq` moves, so no continuation is delivered).
  if (task && isActiveTask(task)) {
    await stopTask(tx, core, task, "stopped_by_person", {
      byUserId: userId,
      notify: false,
      eventId: turn.eventId,
    });
  }
  // ADR-0027: stopping a chain's root turn cancels its chain (pending hops cancelled). A consulted bot's own in-flight
  // turn is not stopped here (subagents come with E9); its late answer finds no pending hop.
  if (rooted) await cancelChain(tx, { core }, rooted.id, { byUserId: userId, reason: "user" });

  const { organizationId, afterCommit } = tenantOf(tx);
  // A personal agent's chat (an agent chat or its DM) is no longer working: the owner's list row updates.
  await announceAgentChat(tx, core, turn.conversationId);
  if ((await dmAgentOf(tx, turn.conversationId)) === turn.agentId) {
    await publishQueueChanged(tx, core, { conversationId: turn.conversationId, authorUserId: turn.userId });
    afterCommit(() =>
      dispatchQueueHead(
        core,
        { organizationId, agentId: turn.agentId, conversationId: turn.conversationId },
        turn.eventId,
      ),
    );
  }
  // The cell aborts that run (plan 06's fast path); last, after the conversation and user streams (07.5-16 order).
  await core.realtime.appendEvent(
    tx,
    cellTopic(organizationId),
    AgentChannelEventTypes.turnStop,
    AgentTurnStopCellEvent.parse({ eventId: turn.eventId, agentId: turn.agentId }),
    { actorUserId: userId },
  );
  await core.audit.record(tx, {
    action: "agent.turn.stop",
    actorKind: "user",
    actorId: userId,
    userId,
    agentId: turn.agentId,
    resourceType: "agent_turn",
    resourceId: turn.eventId,
    result: "success",
    // Ids only: never the trigger's text, a name or anything the bot produced.
    metadata: {
      eventId: turn.eventId,
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      requesterUserId: turn.userId,
    },
  });
  // Readers clear the typing line and the live activity at once (ids only, Pitfall 10).
  const event: AgentTurnStoppedEvent = {
    eventId: turn.eventId,
    agentId: turn.agentId,
    conversationId: turn.conversationId,
    threadRootId: await threadRootOf(tx, turn),
  };
  afterCommit(async () => {
    try {
      await core.realtime.publishEphemeral(
        convTopic(turn.conversationId),
        EphemeralTypes.agentTurnStopped,
        event,
      );
    } catch (err) {
      core.log.warn(
        { err: { name: (err as Error)?.name }, eventId: turn.eventId },
        "agent.turn_stopped publish failed",
      );
    }
  });
  return { stopped: true, alreadyStopped: false };
}

const EventIdParams = z.object({ eventId: Id });

/** Registers `POST /api/v1/agent-turns/:eventId/stop` (signed-in person). */
export function registerTurnStopUserRoute(app: App, core: Core, perms: PermissionService): void {
  app.register(
    async (raw) => {
      // Child scopes lose the Zod type provider in their inferred type; restore it.
      const scope = raw as unknown as App;
      scope.post(
        "/agent-turns/:eventId/stop",
        {
          config: { authz: "user" as const },
          preHandler: core.identity.requireUser,
          schema: { tags, params: EventIdParams, response: { 200: AgentTurnStopResponse } },
        },
        async (req): Promise<AgentTurnStopResponse> =>
          core.db.withTenant(tenant(req), (tx) =>
            stopTurn(tx, { core, perms }, { req, eventId: req.params.eventId }),
          ),
      );
    },
    { prefix: "/api/v1" },
  );
}
