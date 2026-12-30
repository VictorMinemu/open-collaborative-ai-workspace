import {
  BOT_QUEUE_EXPIRY_HOURS,
  BOT_QUEUE_FULL_TEXT,
  BOT_QUEUE_LISTED_DAYS,
  BOT_QUEUE_LIVE_STATES,
  BOT_QUEUE_MAX,
  BOT_STEER_REFUSAL_TEXT,
  BOT_STEER_TIMEOUT_SECONDS,
  type BotQueueView,
  EventTypes,
  type LostTurn,
  type Message,
  PRIVATE_BOT_CHAT_KINDS,
  speaksThroughReport,
} from "@ocw/contracts";
import {
  agentChats,
  agentTurns,
  messageContextRefs,
  messageFileRefs,
  messages,
  orgMembers,
  botChatQueue as queue,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { cellSteerable } from "../../lib/cell-caps";
import { derivedId } from "../../lib/derived-id";
import { HttpError, notFound } from "../../lib/errors";
import { agentResource, channelResource, createPermissionService } from "../organization";
import { createConversationAccess } from "./access";
import { caseOfChatKey, readCaseBrief } from "./case-brief";
import { agentFactsOf, authorOf, type Directory, loadDirectory } from "./directory";
import { dmAgentOf } from "./dm";
import type { QuestionFile } from "./file-refs";
import {
  channelFacts,
  convTopic,
  getConversation,
  getMembership,
  getMessage,
  lockNextSeq,
  type MessageRow,
  type PostResult,
} from "./service";

export type QueueRow = typeof queue.$inferSelect;
export type QueueKey = { organizationId: string; agentId: string; conversationId: string };
export const TURN_RUNNING_MINUTES = 30;
const live = inArray(queue.state, [...BOT_QUEUE_LIVE_STATES]);
const belongs = (p: QueueKey) =>
  and(eq(queue.conversationId, p.conversationId), eq(queue.agentId, p.agentId));
const BOT_QUEUE_NS = "961bc599-e290-4a06-9860-61297dd69d25";

const TURN_RETRY_NS = "5b0c1a52-6a0e-4c0e-9a0b-3f1f6d1f7c21";

/** Conversation stream first, including on the worker. A human post already holds that row lock. */
export async function lockBotQueue(tx: Tx, p: QueueKey) {
  const next = await lockNextSeq(tx, convTopic(p.conversationId));
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`bot_chat_queue:${p.agentId}:${p.conversationId}`},0))`,
  );
  return next - 1;
}

/**
 * The turn this chat is waiting for. `ownOnly` (steering) leaves out a run about a colleague's request (ADR-0151): what
 * its owner writes would end in the answer that colleague gets.
 */
export async function runningTurnOf(tx: Tx, p: QueueKey, o: { ownOnly?: boolean } = {}) {
  const [turn] = await tx
    .select({
      eventId: agentTurns.eventId,
      userId: agentTurns.userId,
      originKind: agentTurns.originKind,
      tools: agentTurns.tools,
    })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.conversationId, p.conversationId),
        eq(agentTurns.agentId, p.agentId),
        isNull(agentTurns.privateKind),
        o.ownOnly ? ne(agentTurns.originKind, "person_request") : undefined,
        isNull(agentTurns.doneAt),
        isNull(agentTurns.stoppedAt),
        isNull(agentTurns.lostAt),
        sql`${agentTurns.createdAt}>now()-make_interval(mins=>${TURN_RUNNING_MINUTES})`,
      ),
    )
    .orderBy(desc(agentTurns.createdAt))
    .limit(1);
  return turn ?? null;
}

/** How long a lost turn is offered again. */
const LOST_TURN_HOURS = 24;

/**
 * ADR-0156: the newest turn of this chat that was lost and is still owed: the person wrote its message, nobody stopped,
 * finished or retried it, and they have not moved on (a message they wrote after the loss was delivered).
 */
export async function lostTurnOf(tx: Tx, p: QueueKey): Promise<LostTurn | null> {
  const res = await tx.execute(sql`
    select t.event_id, t.message_id
    from app.agent_turns t
    join app.messages m on m.organization_id = t.organization_id and m.id = t.message_id
      and m.conversation_id = t.conversation_id and m.author_kind = 'user' and m.author_id = t.user_id
      and m.deleted_at is null
    where t.conversation_id = ${p.conversationId}::uuid and t.agent_id = ${p.agentId}::uuid
      and t.private_kind is null and t.lost_at > now() - make_interval(hours => ${LOST_TURN_HOURS})
      and t.done_at is null and t.stopped_at is null
      and not exists (
        select 1 from app.agent_turns n
        join app.messages later on later.organization_id = n.organization_id and later.id = n.message_id
        where n.conversation_id = t.conversation_id and n.agent_id = t.agent_id and later.created_at > t.lost_at)
    order by t.created_at desc
    limit 1`);
  const row = (res.rows as Array<{ event_id: string; message_id: string }>)[0];
  return row ? { eventId: row.event_id, messageId: row.message_id } : null;
}

export async function publishQueueChanged(
  tx: Tx,
  core: Core,
  p: Pick<QueueRow, "conversationId" | "authorUserId">,
) {
  await core.realtime.appendEvent(tx, `user:${p.authorUserId}`, EventTypes.botChatQueueChanged, {
    conversationId: p.conversationId,
  });
}
/** Whether a message may join the running turn: never a colleague's request or a turn that only reports. */
const steerableNow = async (
  core: Core,
  p: QueueKey,
  turn: { originKind: string; tools: readonly string[] } | null | undefined,
) =>
  turn?.originKind !== "person_request" &&
  !speaksThroughReport(turn?.tools ?? []) &&
  (await cellSteerable(core, p.organizationId));

export async function botQueueView(tx: Tx, core: Core, p: QueueKey): Promise<BotQueueView> {
  const turn = await runningTurnOf(tx, p);
  const lostTurn = await lostTurnOf(tx, p);
  const rows = await tx
    .select()
    .from(queue)
    .where(
      and(
        belongs(p),
        or(live, gte(queue.updatedAt, sql`now()-make_interval(days=>${BOT_QUEUE_LISTED_DAYS})`)),
      ),
    )
    .orderBy(desc(live), asc(queue.position), desc(queue.updatedAt));
  return {
    steerable: await steerableNow(core, p, turn),
    running: !!turn,
    runningEventId: turn?.eventId ?? null,
    items: rows.map(({ messageId, state, position, hasContext, intoEventId, steerRequestedAt }) => ({
      messageId,
      state,
      position,
      hasContext,
      intoEventId,
      steerRequestedAt: steerRequestedAt ? new Date(steerRequestedAt).toISOString() : null,
    })),
    ...(lostTurn ? { lostTurn } : {}),
  };
}
export async function withBotQueue(tx: Tx, list: Message[]): Promise<Message[]> {
  if (!list.length) return list;
  const rows = await tx
    .select()
    .from(queue)
    .where(
      inArray(
        queue.messageId,
        list.map((m) => m.id),
      ),
    );
  const byMessage = new Map(rows.map((r) => [r.messageId, r]));
  return list.map((m) => {
    const r = byMessage.get(m.id);
    if (!r) return m;
    return {
      ...m,
      botQueue: { state: r.state, position: r.position, hasContext: r.hasContext },
      ...(r.shownAfterSeq !== null ? { shownAfterSeq: r.shownAfterSeq } : {}),
    };
  });
}
/** Called as the conversation's human, both at post time and when draining. Never infer the bot from the URL. */
export async function botChatKey(
  tx: Tx,
  core: Core,
  conversationId: string,
  authorUserId: string,
  write: boolean,
  req?: FastifyRequest,
) {
  const conv = await getConversation(tx, conversationId, PRIVATE_BOT_CHAT_KINDS);
  const agentId = conv && (await dmAgentOf(tx, conversationId));
  if (!conv || !agentId || !(await getMembership(tx, conversationId, "user", authorUserId)))
    throw notFound("Conversation not found");
  const perms = createPermissionService(core);
  const subject = { kind: "user" as const, userId: authorUserId };
  const dir = await loadDirectory(tx);
  const bot = dir.agents.get(agentId);
  if (!bot || bot.deleted || (write && conv.archivedAt)) throw notFound("Conversation not found");
  const resource = agentResource({ ...agentFactsOf(bot), disabled: bot.status === "disabled" }, authorUserId);
  const access = createConversationAccess(core);
  if (req) {
    const { facts } = await access.readableRow(req, tx, conv);
    await perms.assertCan(req, tx, "bot.read", resource, { hideAs404: true });
    if (write) await perms.assertCan(req, tx, "channel.post", channelResource(facts), { hideAs404: true });
  } else {
    if (
      !(await access.isReadable(tx, authorUserId, conversationId, { kinds: PRIVATE_BOT_CHAT_KINDS })) ||
      !(await perms.decide(tx, subject, "bot.read", resource)).allowed ||
      (write &&
        !(
          await perms.decide(
            tx,
            subject,
            "channel.post",
            channelResource(await channelFacts(tx, conv, { kind: "user", id: authorUserId })),
          )
        ).allowed)
    )
      throw notFound("Conversation not found");
  }
  return { organizationId: conv.organizationId, conversationId, agentId, authorUserId };
}

async function dispatchDmMessage(
  tx: Tx,
  core: Core,
  p: QueueKey,
  dir: Directory,
  author: { id: string; clientTimeZone?: string },
  message: MessageRow,
  question?: QuestionFile,
  eventId?: string,
  caseBrief?: PostResult["caseBrief"],
) {
  const bot = dir.agents.get(p.agentId);
  if (!bot || bot.deleted || bot.status === "disabled") return false;
  if (
    !(
      await createPermissionService(core).decide(
        tx,
        { kind: "user", userId: author.id },
        "bot.read",
        agentResource({ ...agentFactsOf(bot), disabled: false }, author.id),
      )
    ).allowed
  )
    return false;
  await core.chatAgent.emitAgentMention(
    tx,
    {
      organizationId: p.organizationId,
      conversationId: p.conversationId,
      threadRootId: message.id,
      messageId: message.id,
      agentIds: [p.agentId],
      author: { kind: "user", id: author.id, displayName: authorOf(dir, "user", author.id).displayName },
      body: message.body,
      createdAt: new Date(message.createdAt).toISOString(),
      delivery: "dm",
      ...(caseBrief ? { caseBrief } : {}),
      ...(eventId ? { eventId } : {}),
      ...(author.clientTimeZone ? { clientTimeZone: author.clientTimeZone } : {}),
      ...(question && (!question.onlyAgentId || question.onlyAgentId === p.agentId)
        ? { aboutFile: question.about }
        : {}),
    },
    tenantOf(tx).afterCommit,
  );
  return true;
}

export async function queueOrDeliver(
  tx: Tx,
  core: Core,
  dir: Directory,
  result: PostResult,
  author: { id: string; clientTimeZone?: string },
) {
  const { conversationId, organizationId, id: messageId } = result.row;
  const agentId = await dmAgentOf(tx, conversationId);
  if (!agentId) return;
  const p = { conversationId, organizationId, agentId, authorUserId: author.id };
  await lockBotQueue(tx, p);
  const pending = await liveQueue(tx, p);
  const running = await runningTurnOf(tx, p);
  if (!running && !pending.length) {
    await publishQueueChanged(tx, core, p);
    await dispatchDmMessage(
      tx,
      core,
      p,
      dir,
      author,
      result.row,
      result.aboutFile,
      undefined,
      result.caseBrief,
    );
    return;
  }
  if (result.caseBrief) throw new HttpError(409, "brief_busy", "Start a fresh private brief.");
  if (pending.length >= BOT_QUEUE_MAX) throw new HttpError(409, "queue_full", BOT_QUEUE_FULL_TEXT);
  const hasContext = !!(
    result.message.attachments?.length ||
    result.aboutFile ||
    (
      await tx
        .select({ id: messageFileRefs.id })
        .from(messageFileRefs)
        .where(and(eq(messageFileRefs.messageId, messageId), eq(messageFileRefs.root, "shared")))
        .limit(1)
    ).length ||
    (
      await tx
        .select({ id: messageContextRefs.messageId })
        .from(messageContextRefs)
        .where(eq(messageContextRefs.messageId, messageId))
        .limit(1)
    ).length
  );
  await tx.insert(queue).values({
    organizationId,
    conversationId,
    agentId,
    authorUserId: author.id,
    messageId,
    state: "queued",
    position: pending.length + 1,
    hasContext,
  });
  await publishQueueChanged(tx, core, p);
  // Always look again: the running turn may have ended before this row could be seen, and its own drain is over by then.
  tenantOf(tx).afterCommit(() => dispatchQueueHead(core, p));
}

export function liveQueue(tx: Tx, p: QueueKey) {
  return tx
    .select()
    .from(queue)
    .where(and(belongs(p), live))
    .orderBy(asc(queue.position), asc(queue.createdAt));
}
/** At most ten rows, always under lock. A compact rank keeps the displayed position identical after reload. */
export async function renumber(tx: Tx, p: QueueKey, first?: string) {
  const rows = await liveQueue(tx, p);
  if (first) rows.sort((a, b) => Number(b.id === first) - Number(a.id === first));
  for (const [i, row] of rows.entries())
    if (row.position !== i + 1)
      await tx
        .update(queue)
        .set({ position: i + 1, updatedAt: sql`now()` })
        .where(eq(queue.id, row.id));
}
export async function editQueued(
  tx: Tx,
  core: Core,
  p: QueueKey,
  messageId: string,
  action: "remove" | "run-next",
) {
  await lockBotQueue(tx, p);
  const row = (await liveQueue(tx, p)).find((r) => r.messageId === messageId);
  if (
    row?.state !== "queued" ||
    (action === "run-next" && !row.hasContext && (await steerableNow(core, p, await runningTurnOf(tx, p))))
  )
    throw new HttpError(409, "not_queued", BOT_STEER_REFUSAL_TEXT.not_queued);
  if (action === "remove")
    await tx.update(queue).set({ state: "removed", updatedAt: sql`now()` }).where(eq(queue.id, row.id));
  await renumber(tx, p, action === "run-next" ? row.id : undefined);
  await publishQueueChanged(tx, core, row);
  return botQueueView(tx, core, p);
}

async function questionOf(
  tx: Tx,
  row: Pick<QueueRow, "messageId" | "authorUserId">,
): Promise<QuestionFile | undefined> {
  const [q] = await tx
    .select()
    .from(messageFileRefs)
    .where(
      and(eq(messageFileRefs.messageId, row.messageId), eq(messageFileRefs.createdBy, row.authorUserId)),
    );
  if (!q) return;
  const { root, name, path, attachmentId } = q;
  if (root === "sandbox" && path && q.agentId) return { onlyAgentId: q.agentId, about: { root, name, path } };
  if (root === "memory" && path && q.memoryScopeId)
    return { onlyAgentId: null, about: { root, name, scopeId: q.memoryScopeId, path } };
  if ((root === "saved" || root === "attachment") && attachmentId)
    return { onlyAgentId: null, about: { root, name, attachmentId } };
  return;
}
export async function requeueSteer(tx: Tx, row: QueueRow) {
  await tx
    .update(queue)
    .set({
      state: "queued",
      steerEventId: null,
      steerRequestedAt: null,
      intoEventId: null,
      updatedAt: sql`now()`,
    })
    .where(and(eq(queue.id, row.id), eq(queue.state, "steering")));
  await renumber(tx, row, row.id);
}
async function drain(tx: Tx, core: Core, p: QueueKey, authorUserId: string, finishedEventId?: string) {
  const shownAfterSeq = await lockBotQueue(tx, p);
  const pending = await liveQueue(tx, p);
  if (!pending.length) return;
  const running = await runningTurnOf(tx, p);
  const now = Date.now();
  let changed = false;
  for (const row of pending.toReversed()) {
    if (now - Date.parse(row.createdAt) >= BOT_QUEUE_EXPIRY_HOURS * 3600000) {
      await tx.update(queue).set({ state: "expired", updatedAt: sql`now()` }).where(eq(queue.id, row.id));
      changed = true;
    } else if (
      row.state === "steering" &&
      // The cell reports accepted joins before completion. An ended turn can no longer accept one.
      (!running ||
        row.intoEventId === finishedEventId ||
        now - (row.steerRequestedAt ? Date.parse(row.steerRequestedAt) : 0) >=
          BOT_STEER_TIMEOUT_SECONDS * 1000)
    ) {
      await requeueSteer(tx, row);
      changed = true;
    }
  }
  if (changed) {
    await renumber(tx, p);
    await publishQueueChanged(tx, core, { ...p, authorUserId });
  }
  if (running) return;
  const rows = await liveQueue(tx, p);
  if (!rows.length || rows.some((r) => r.state === "steering")) return;
  let authorized = false;
  const [active] = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, authorUserId), isNull(orgMembers.deactivatedAt)));
  if (active)
    try {
      const key = await botChatKey(tx, core, p.conversationId, authorUserId, true);
      authorized = key.agentId === p.agentId;
    } catch (err) {
      if (!(err instanceof HttpError && err.statusCode === 404)) throw err;
    }
  const dir = authorized ? await loadDirectory(tx) : undefined;
  for (const row of rows) {
    const message = dir ? await getMessage(tx, row.messageId) : null;
    if (
      dir &&
      message &&
      !message.deletedAt &&
      message.authorKind === "user" &&
      message.authorId === authorUserId
    ) {
      const eventId = derivedId(BOT_QUEUE_NS, row.id);
      // Several turns can finish without a reply. Under the chat lock, preserve their delivery order
      // after the same stream event even if Run next changed the original message order.
      const [delivery] = await tx
        .select({ position: sql<number>`coalesce(max(${queue.position}), 0) + 1`.mapWith(Number) })
        .from(queue)
        .where(and(belongs(p), eq(queue.shownAfterSeq, shownAfterSeq)));
      await tx
        .update(queue)
        .set({
          state: "dispatched",
          dispatchedEventId: eventId,
          shownAfterSeq,
          position: delivery?.position ?? 1,
          updatedAt: sql`now()`,
        })
        .where(and(eq(queue.id, row.id), eq(queue.state, "queued")));
      await renumber(tx, p);
      await publishQueueChanged(tx, core, row);
      await dispatchDmMessage(
        tx,
        core,
        p,
        dir,
        { id: authorUserId },
        message,
        row.hasContext ? await questionOf(tx, row) : undefined,
        eventId,
      );
      const [created] = await tx
        .select({ id: agentTurns.eventId })
        .from(agentTurns)
        .where(eq(agentTurns.eventId, eventId));
      if (created) return;
    }
    // Revoked, disabled, deleted or denied by delivery policy. Never retry a policy refusal.
    await tx
      .update(queue)
      .set({ state: "removed", dispatchedEventId: null, shownAfterSeq: null, updatedAt: sql`now()` })
      .where(eq(queue.id, row.id));
    await renumber(tx, p);
    await publishQueueChanged(tx, core, row);
  }
}

/**
 * ADR-0156: the message of a lost turn, sent to the agent again as a new turn with an id derived from the lost one, so
 * pressing twice is one turn. The caller locked the chat (`lockBotQueue`), decided the person and ended the lost turn.
 * Answers the new turn's id, or null when the agent may no longer be asked.
 */
export async function redeliverLostTurn(
  tx: Tx,
  core: Core,
  req: FastifyRequest,
  p: QueueKey & { authorUserId: string },
  lost: LostTurn,
): Promise<string | null> {
  const message = await getMessage(tx, lost.messageId);
  if (!message || message.deletedAt || message.authorKind !== "user" || message.authorId !== p.authorUserId)
    return null;
  const eventId = derivedId(TURN_RETRY_NS, lost.eventId);
  const question = await questionOf(tx, { messageId: message.id, authorUserId: p.authorUserId });
  const dir = await loadDirectory(tx);
  const caseBrief = await caseBriefOf(tx, core, req, p, message);
  await dispatchDmMessage(tx, core, p, dir, { id: p.authorUserId }, message, question, eventId, caseBrief);
  const [created] = await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId));
  return created?.id ?? null;
}

/**
 * The message that opened a coordination case's private chat is a brief: a reading turn without tools. Asked again it is
 * the same brief, decided again (the case still theirs and at that revision), never an ordinary turn with the bot's tools.
 */
async function caseBriefOf(
  tx: Tx,
  core: Core,
  req: FastifyRequest,
  p: QueueKey & { authorUserId: string },
  message: MessageRow,
): Promise<PostResult["caseBrief"]> {
  const [chat] = await tx
    .select({ openKey: agentChats.openKey })
    .from(agentChats)
    .where(eq(agentChats.conversationId, p.conversationId));
  const ref = caseOfChatKey(chat?.openKey ?? null);
  if (!ref) return undefined;
  const [earlier] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, p.conversationId),
        eq(messages.authorKind, "user"),
        lt(messages.seq, message.seq),
      ),
    )
    .limit(1);
  if (earlier) return undefined;
  const perms = createPermissionService(core);
  await perms.assertCan(req, tx, "member.read");
  await perms.assertCan(req, tx, "channel.read");
  return (await readCaseBrief(tx, p.authorUserId, ref)).brief;
}

/** A cell callback has no user. Resolve the author by ids, then acquire the stream and re-decide as that person. */
export async function dispatchQueueHead(core: Core, p: QueueKey, finishedEventId?: string) {
  try {
    const author = await core.db.withTenant(
      { organizationId: p.organizationId, userId: null },
      async (tx) => {
        const [row] = await tx
          .select({ id: queue.authorUserId })
          .from(queue)
          .where(and(belongs(p), live))
          .limit(1);
        return row?.id;
      },
    );
    if (author)
      await core.db.withTenant({ organizationId: p.organizationId, userId: author }, (tx) =>
        drain(tx, core, p, author, finishedEventId),
      );
  } catch (err) {
    // The whole second transaction rolled back. The minute sweep retries it.
    core.log.warn(
      {
        organizationId: p.organizationId,
        conversationId: p.conversationId,
        agentId: p.agentId,
        error: (err as Error).name,
      },
      "bot queue delivery deferred",
    );
  }
}
