import { createHash } from "node:crypto";
import {
  AGENT_CARD_TITLE_MAX,
  AgentChannelEventTypes,
  type AgentChannelTurnDone,
  CoordinationEvent,
  cellTopic,
  inSpanish,
  type ModelRef,
  PERSON_REQUEST_LIMITS,
  type TurnPersonRequest,
} from "@ocw/contracts";
import {
  agentTurns,
  approvalRequests,
  coordinationCases,
  messageCards,
  messages,
  personRequests,
  type Tx,
  tenantOf,
  toolCallApprovals,
} from "@ocw/db";
import { and, desc, eq, inArray, isNull, notExists } from "drizzle-orm";
import type { AgentMention } from "../../lib/chat-agent-bridge";
import { HttpError } from "../../lib/errors";
import { type JobContext, type JobData, lastAttempt } from "../../lib/jobs";
import type { PersonRequestPort } from "../../lib/person-requests";
import { buildMentionEvents } from "../agent-channel";
import { convTopic, createAgentChat } from "../chat";
import { accountInAudience } from "../connectors";
import { mcpServerUsable } from "../mcp";
import type { BackgroundDeps } from "./access";
import {
  agentAnswer,
  auditRequest,
  cardOf,
  earlierExchanges,
  giveBack,
  isFinal,
  lockRequest,
  move,
  ownChat,
  type PersonRequestRow,
  personalAgentOf,
  queueStep,
  tellWaiting,
} from "./person-requests";
import { activeMember, trustNow } from "./person-trust";

/**
 * ADR-0151: a request on its way. Every step is a durable, ids-only job that decides again from the rows, so it does not
 * matter who is connected, and a retried or repeated job changes nothing twice. All of it runs as the recipient, except
 * `return`, which posts in the sender's own chat as the sender.
 */

export type RunDeps = BackgroundDeps & { modelLabel?: ((ref: ModelRef) => string) | undefined };

const R = personRequests;
/** What the run turn is told; the request itself travels as data in its own block. */
const RUN_SENTENCE = "Handle the teammate request in the person_request block.";

/** The event id of a request's nth run: a repeated job can never start a second turn for it. */
export function runEventId(requestId: string, run: number): string {
  const h = createHash("sha256").update(`ocw.person_request.run\u0000${requestId}\u0000${run}`).digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x80;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** A person's text or name as one plain line inside a server sentence: it can carry no formatting, link or quote mark. */
export const plainLine = (text: string, max: number): string => {
  const line = text
    .replace(/[*_`~[\]()<>|#«»\\]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

/** One standing chat per side and counterpart: later requests between the same two people land there (point 5). */
async function standingChat(
  tx: Tx,
  { core }: RunDeps,
  p: { agentId: string; ownerId: string; other: { id: string; name: string } },
): Promise<string> {
  const chat = await createAgentChat(
    tx,
    { audit: core.audit, realtime: core.realtime },
    {
      agentId: p.agentId,
      ownerUserId: p.ownerId,
      title: p.other.name,
      titleSource: "agent",
      emoji: "people",
      originKind: "person",
      originRef: p.other.id,
      openKey: `person:${p.other.id}`,
      // It holds a colleague's words from its first message on.
      tainted: true,
    },
  );
  return chat.conversationId;
}

async function deliver(tx: Tx, deps: RunDeps, id: string): Promise<void> {
  const { core } = deps;
  const [seen] = await tx.select().from(R).where(eq(R.id, id)).limit(1);
  if (seen?.phase !== "queued" || seen.cardMessageId) return;
  const [request] = await tx
    .select({ subject: coordinationCases.subject, state: coordinationCases.state })
    .from(coordinationCases)
    .where(eq(coordinationCases.id, id))
    .limit(1);
  const sender = await activeMember(tx, seen.senderId);
  const agent = await personalAgentOf(tx, seen.recipientId, seen.toAgentId);
  if (!request) return;
  if (!agent) {
    const row = await lockRequest(tx, core, id);
    if (row?.phase === "queued") await giveBack(tx, core, row, "unavailable");
    return;
  }
  if (!sender || request.state === "withdrawn") {
    const row = await lockRequest(tx, core, id);
    if (row?.phase === "queued") await move(tx, core, row, { phase: "withdrawn" });
    return;
  }
  const conversationId = await standingChat(tx, deps, {
    agentId: agent.id,
    ownerId: seen.recipientId,
    other: sender,
  });
  await core.realtime.lockStreams(tx, [convTopic(conversationId)]);
  const [row] = await tx.select().from(R).where(eq(R.id, id)).for("update").limit(1);
  if (row?.phase !== "queued" || row.cardMessageId) return;
  const phase =
    row.kind === "notice"
      ? "noted"
      : (await trustNow(tx, row.senderId)) === "always"
        ? "queued"
        : ("waiting" as const);
  const name = plainLine(sender.name, 80);
  const card = cardOf(phase);
  const posted = await core.chatAgent.postAgentMessageIn(tx, {
    agentId: agent.id,
    conversationId,
    threadRootId: null,
    body: `${name}: ${request.subject}`,
    idempotencyKey: `person-request:${row.id}`,
    onBehalfOfUserId: row.recipientId,
    // Inert text: a colleague's words can ping nobody and link nothing.
    researchReport: true,
    origin: { kind: "person_request", refId: row.id, turnEventId: null },
    cardPlatformOwned: true,
    card: {
      kind: "person_request",
      title: name.slice(0, AGENT_CARD_TITLE_MAX),
      summary: `${name}: ${request.subject}`,
      status: card.status,
      statusLabel: card.statusLabel,
      fields: [],
      actions: [],
    },
  });
  const [next] = await tx
    .update(R)
    .set({
      toAgentId: agent.id,
      toConversationId: conversationId,
      cardMessageId: posted.messageId,
      phase,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(R.id, row.id))
    .returning();
  if (!next) return;
  await auditRequest(tx, core, next, "delivered", { phase }, agent.id);
  if (phase === "queued") await queueStep(tx, core, next, "run", { run: 1 });
}

/** Reserves the next run turn of the request, under its lock. */
async function reserveRun(tx: Tx, row: PersonRequestRow): Promise<string> {
  const run = row.runs + 1;
  const eventId = runEventId(row.id, run);
  await tx
    .update(R)
    .set({
      phase: "working",
      runs: run,
      runEventId: eventId,
      hold: null,
      failure: null,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(R.id, row.id));
  return eventId;
}

const watchAt = () => new Date(Date.now() + PERSON_REQUEST_LIMITS.watchMinutes * 60_000);

async function run(tx: Tx, deps: RunDeps, id: string, nth: number): Promise<void> {
  const { core } = deps;
  const row = await lockRequest(tx, core, id);
  // `queued`: trusted on arrival. `working`: its owner said "do it". Any other phase, or a run already started: no.
  if (!row || (row.phase !== "queued" && row.phase !== "working") || row.runs + 1 !== nth) return;
  if (!row.toConversationId || !row.cardMessageId) return;
  // Trust, the organization's maximum and the people are read again now, not when the job was written.
  const trust = await trustNow(tx, row.senderId);
  if (row.phase === "queued" && trust !== "always") {
    await move(tx, core, row, { phase: "waiting" });
    return;
  }
  const sender = await activeMember(tx, row.senderId);
  if (!sender) {
    await move(tx, core, row, { phase: "withdrawn" });
    return;
  }
  if (row.runs >= PERSON_REQUEST_LIMITS.runsPerRequest) {
    await giveBack(tx, core, row, "limit");
    return;
  }
  const eventId = await reserveRun(tx, row);
  const mention: AgentMention = {
    organizationId: row.organizationId,
    conversationId: row.toConversationId,
    threadRootId: row.cardMessageId,
    messageId: row.cardMessageId,
    agentIds: [row.toAgentId],
    // The recipient: their rights, their limits, their model. The sender is named only inside the data block.
    author: { kind: "user", id: row.recipientId, displayName: "" },
    body: RUN_SENTENCE,
    createdAt: new Date().toISOString(),
    delivery: "dm",
    trigger: "person_request",
    origin: { kind: "person_request", ref: row.id },
    taintedAtStart: true,
    eventId,
  };
  let limited = false;
  const [event] = await buildMentionEvents(tx, mention, {
    core,
    perms: deps.perms,
    modelLabel: deps.modelLabel,
    onLimitReached: () => {
      limited = true;
    },
  });
  if (!event) {
    await giveBack(tx, core, { ...row, runs: nth, runEventId: eventId }, limited ? "limit" : "unavailable");
    return;
  }
  await core.realtime.appendEvent(tx, cellTopic(row.organizationId), AgentChannelEventTypes.mention, event, {
    actorUserId: row.recipientId,
  });
  const [working] = await tx.select().from(R).where(eq(R.id, row.id)).limit(1);
  if (working) await move(tx, core, working, { phase: "working" });
  await queueStep(tx, core, row, "watch", { run: nth, startAfter: watchAt() });
  await auditRequest(tx, core, row, "run_started", { eventId, run: nth }, row.toAgentId);
}

/** Whether a call of any run of this request still waits for its owner's approval. */
async function approvalPending(tx: Tx, requestId: string): Promise<boolean> {
  const [pending] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .innerJoin(agentTurns, eq(agentTurns.eventId, toolCallApprovals.eventId))
    .where(
      and(
        eq(approvalRequests.status, "pending"),
        eq(agentTurns.originKind, "person_request"),
        eq(agentTurns.originRef, requestId),
      ),
    )
    .limit(1);
  return !!pending;
}

/** The text the run left in its chat: its last own message, never a card. */
async function lastText(tx: Tx, row: PersonRequestRow, eventId: string): Promise<string> {
  const [message] = await tx
    .select({ body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, row.toConversationId ?? ""),
        eq(messages.turnEventId, eventId),
        eq(messages.authorKind, "agent"),
        isNull(messages.deletedAt),
        notExists(
          tx
            .select({ id: messageCards.messageId })
            .from(messageCards)
            .where(eq(messageCards.messageId, messages.id)),
        ),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(1);
  return message?.body ?? "";
}

/** Whether the person who asked could use this very account of this service themselves. */
const shared = async (
  tx: Tx,
  a: { serverId: string; accountId: string | null },
  senderId: string,
): Promise<boolean> =>
  !!a.accountId &&
  (await mcpServerUsable(tx, a.serverId, senderId)) &&
  (await accountInAudience(tx, { accountId: a.accountId, userId: senderId }));

/** A run turn ended (or was lost): its answer leaves, waits for its owner, or the request goes back to them. */
async function settle(
  tx: Tx,
  { core }: RunDeps,
  id: string,
  eventId: string,
  outcome: AgentChannelTurnDone["outcome"],
): Promise<void> {
  const row = await lockRequest(tx, core, id);
  // A later run, an answer already given with the tool, or a decision of its owner: this end is no longer news.
  if (row?.phase !== "working" || row.runEventId !== eventId) return;
  if (outcome === "stopped") await giveBack(tx, core, row, "stopped");
  else if (await approvalPending(tx, id))
    await tellWaiting(tx, core, await move(tx, core, row, { phase: "approval" }));
  else if (outcome === "failed") await giveBack(tx, core, row, "failed");
  else
    try {
      await agentAnswer(tx, core, row, await lastText(tx, row, eventId));
    } catch (err) {
      // Its owner made another offer on the home desk meanwhile: this answer is not theirs any more, and nothing stays
      // "working" with nobody at it.
      if (!(err instanceof HttpError)) throw err;
      await giveBack(tx, core, row, "needs_person");
    }
}

/** The safety net of a run nobody reported: the cell died, or its report was lost. */
async function watch(tx: Tx, deps: RunDeps, id: string, nth: number): Promise<void> {
  const eventId = runEventId(id, nth);
  const [turn] = await tx
    .select({ doneAt: agentTurns.doneAt, stoppedAt: agentTurns.stoppedAt })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId))
    .limit(1);
  await settle(tx, deps, id, eventId, turn?.stoppedAt ? "stopped" : turn?.doneAt ? "replied" : "failed");
}

/** Brings the request in line after either person used the home desk (`POST /coordination/:id`) instead of the card. */
async function sync(tx: Tx, { core }: RunDeps, id: string): Promise<void> {
  const row = await lockRequest(tx, core, id);
  if (!row || isFinal(row.phase)) return;
  const [request] = await tx.select().from(coordinationCases).where(eq(coordinationCases.id, id)).limit(1);
  if (!request) return;
  const note = CoordinationEvent.array().parse(request.events).at(-1)?.note.trim();
  if (request.state === "withdrawn") await move(tx, core, row, { phase: "withdrawn", answer: null });
  else if (request.state === "declined") {
    await move(tx, core, row, { phase: "declined", answer: null, answeredBy: null });
    await queueStep(tx, core, row, "return");
  } else if ((request.state === "answered" || request.state === "submitted") && note) {
    await move(tx, core, row, { phase: "answered", answer: note, answeredBy: "person" });
    await queueStep(tx, core, row, "return");
  }
}

/** The message the sender reads. Server-written around the answer; it says who answered and never why something waits. */
export function returnText(
  row: Pick<PersonRequestRow, "phase" | "answer" | "answeredBy">,
  p: { name: string; subject: string },
): string | null {
  const es = inSpanish(p.subject);
  const who = plainLine(p.name, 80);
  const quote = plainLine(p.subject, 120);
  if (row.phase === "answered" && row.answer) {
    const by =
      row.answeredBy === "agent"
        ? es
          ? `**El agente de ${who}** contesta a «${quote}»:`
          : `**${who}'s agent** answered “${quote}”:`
        : es
          ? `**${who}** contesta a «${quote}»:`
          : `**${who}** answered “${quote}”:`;
    return `${by}\n\n${row.answer}`;
  }
  if (row.phase === "declined") {
    const said = es ? `**${who}** ha dicho que no a «${quote}».` : `**${who}** said no to “${quote}”.`;
    return row.answer ? `${said}\n\n${row.answer}` : said;
  }
  if (isFinal(row.phase)) return null;
  return es
    ? `**${who}** tiene que contestar en persona a «${quote}». Te aviso aquí cuando lo haga.`
    : `**${who}** has to answer “${quote}” in person. I'll tell you here when they do.`;
}

/** Posts the outcome in the chat it was asked from, as the sender. It starts no turn. */
async function giveReturn(tx: Tx, deps: RunDeps, id: string): Promise<void> {
  const { core } = deps;
  const { userId } = tenantOf(tx);
  const [row] = await tx.select().from(R).where(eq(R.id, id)).limit(1);
  if (!row || row.senderId !== userId) return;
  const [request] = await tx
    .select({ subject: coordinationCases.subject })
    .from(coordinationCases)
    .where(eq(coordinationCases.id, id))
    .limit(1);
  const recipient = await activeMember(tx, row.recipientId);
  const text = request
    ? returnText(row, { name: recipient?.name ?? "Former member", subject: request.subject })
    : null;
  if (!text) return;
  let agentId = row.fromAgentId;
  let conversationId = row.fromConversationId;
  if (!(await ownChat(tx, conversationId, agentId))) {
    const agent = await personalAgentOf(tx, row.senderId);
    // Without an agent of their own they still have the answer in the case on their home desk.
    if (!agent) return;
    agentId = agent.id;
    conversationId = await standingChat(tx, deps, {
      agentId,
      ownerId: row.senderId,
      other: { id: row.recipientId, name: recipient?.name ?? "Former member" },
    });
  }
  if (!agentId || !conversationId) return;
  await core.chatAgent.postAgentMessageIn(tx, {
    agentId,
    conversationId,
    threadRootId: null,
    body: text,
    idempotencyKey: `${isFinal(row.phase) ? "person-answer" : "person-pending"}:${row.id}`,
    onBehalfOfUserId: row.senderId,
    researchReport: true,
    origin: { kind: "person_request", refId: row.id, turnEventId: null },
  });
}

/** The worker of `person_request.step`. */
export async function requestStep(
  deps: RunDeps,
  data: JobData<"person_request.step">,
  ctx?: JobContext,
): Promise<void> {
  const { core } = deps;
  const who = { organizationId: data.organizationId, userId: data.userId };
  try {
    await core.db.withTenant(who, async (tx) => {
      const id = data.requestId;
      if (data.step === "deliver") await deliver(tx, deps, id);
      else if (data.step === "run") await run(tx, deps, id, data.run);
      else if (data.step === "watch") await watch(tx, deps, id, data.run);
      else if (data.step === "sync") await sync(tx, deps, id);
      else await giveReturn(tx, deps, id);
    });
  } catch (err) {
    core.log.warn(
      {
        requestId: data.requestId,
        step: data.step,
        err: { name: (err as Error)?.name, code: (err as { code?: unknown })?.code },
      },
      "person request step failed",
    );
    // The last attempt of a delivery or a run ends in words for both people, never in silence.
    if (!lastAttempt(ctx) || (data.step !== "deliver" && data.step !== "run")) throw err;
    await core.db.withTenant(who, async (tx) => {
      const row = await lockRequest(tx, core, data.requestId);
      if (row && (row.phase === "queued" || row.phase === "working"))
        await giveBack(tx, core, row, "unavailable");
    });
  }
}

/** The half of the port that follows a run turn. The tool's half is `person-request-tool.ts`. */
export function requestRuns(deps: RunDeps): Omit<PersonRequestPort, "call" | "waits"> {
  const { core } = deps;
  return {
    async block(tx, p): Promise<TurnPersonRequest | null> {
      const [row] = await tx.select().from(R).where(eq(R.id, p.requestId)).limit(1);
      if (
        !row ||
        row.recipientId !== tenantOf(tx).userId ||
        row.toAgentId !== p.agentId ||
        row.runEventId !== p.eventId ||
        row.phase !== "working"
      )
        return null;
      const sender = await activeMember(tx, row.senderId);
      const [request] = await tx
        .select({ subject: coordinationCases.subject })
        .from(coordinationCases)
        .where(eq(coordinationCases.id, row.id))
        .limit(1);
      if (!sender || !request) return null;
      return {
        requestId: row.id,
        kind: row.kind,
        from: sender.name,
        text: request.subject,
        earlier: await earlierExchanges(tx, row),
      };
    },
    async resume(tx, requestId) {
      const row = await lockRequest(tx, core, requestId);
      if (!row || (row.phase !== "approval" && row.phase !== "working")) return null;
      if (!(await activeMember(tx, row.senderId))) return null;
      const eventId = await reserveRun(tx, row);
      const [next] = await tx.select().from(R).where(eq(R.id, row.id)).limit(1);
      if (!next) return null;
      await move(tx, core, next, { phase: "working" });
      await queueStep(tx, core, next, "watch", { run: next.runs, startAfter: watchAt() });
      await auditRequest(
        tx,
        core,
        next,
        "run_started",
        { eventId, run: next.runs, resumed: true },
        row.toAgentId,
      );
      return eventId;
    },
    async sender(tx, requestId) {
      const [row] = await tx.select().from(R).where(eq(R.id, requestId)).limit(1);
      if (!row || row.recipientId !== tenantOf(tx).userId) return null;
      return (await activeMember(tx, row.senderId))?.id ?? null;
    },
    async mayReach(tx, p) {
      const [row] = await tx
        .select({ privateSource: R.privateSource, privateAccountId: R.privateAccountId })
        .from(R)
        .where(eq(R.id, p.requestId))
        .limit(1);
      if (!row) return false;
      return !row.privateSource || (!!p.accountId && p.accountId === row.privateAccountId);
    },
    async usesAccount(tx, p) {
      const [row] = await tx.select({ senderId: R.senderId }).from(R).where(eq(R.id, p.requestId)).limit(1);
      if (row && (await shared(tx, p, row.senderId))) return;
      await tx
        .update(R)
        .set({ privateSource: true, privateAccountId: p.accountId })
        .where(and(eq(R.id, p.requestId), eq(R.privateSource, false)));
    },
    async runDone(p) {
      await core.db.withTenant({ organizationId: p.organizationId, userId: p.userId }, (tx) =>
        settle(tx, deps, p.requestId, p.eventId, p.outcome),
      );
    },
  };
}

/** Requests whose case the two people may have changed on the home desk: aligned by a job, never inside that route. */
export async function queueSync(tx: Tx, deps: Pick<BackgroundDeps, "core">, caseId: string): Promise<void> {
  const [row] = await tx
    .select()
    .from(R)
    .where(and(eq(R.id, caseId), inArray(R.phase, ["queued", "waiting", "working", "approval", "review"])))
    .limit(1);
  if (row) await queueStep(tx, deps.core, row, "sync");
}
