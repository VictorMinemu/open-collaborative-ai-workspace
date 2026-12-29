import {
  type AgentCardStatus,
  asksSomething,
  CoordinationKind,
  coordinationActions,
  hasChatSecret,
  Id,
  PERSON_REQUEST_FINAL,
  PERSON_REQUEST_LIMITS,
  PersonRequestCardView,
  PersonRequestDecision,
  type PersonRequestFailure,
  type PersonRequestPhase,
} from "@ocw/contracts";
import { agentChats, agents, coordinationCases, personRequests, type Tx, tenantOf } from "@ocw/db";
import { and, asc, count, eq, gt, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { type App, type Core, tenant } from "../../core";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { updatePlatformCardNotified } from "../agent-channel";
import { isOrganizationHrAgent } from "../bot-capabilities";
import { convTopic } from "../chat";
import type { BackgroundDeps } from "./access";
import { view as caseView, notifyCoordination } from "./coordination-events";
import { activeMember, maximumTrust, setTrust, storedTrust } from "./person-trust";

/**
 * ADR-0151: a message from one person to another through their agents. The coordination case is the record both see; the
 * `person_requests` row (same id) says where it is: on its way, waiting for its owner, being worked on, or answered.
 *
 * Every function runs in the transaction of one of the two people (participant-only RLS). What the sender may never
 * learn (a draft waiting for Send, why it waits, which account was read, the trust level) leaves only through
 * `cardViews` and `turnBlock`, which answer the recipient alone. Audits carry ids and codes, never a text.
 */

export type PersonRequestRow = typeof personRequests.$inferSelect;
type CaseRow = typeof coordinationCases.$inferSelect;
type Kind = PersonRequestRow["kind"];
export type Origin = { agentId: string; conversationId: string; eventId: string | null };
export type Step = "deliver" | "run" | "watch" | "sync" | "return";

const R = personRequests;
const C = coordinationCases;
export const isFinal = (phase: PersonRequestPhase) => PERSON_REQUEST_FINAL.includes(phase);
const DAY = sql`now() - interval '1 day'`;

/** The agent that receives a person's requests: their oldest live personal agent (never the HR agent). */
export async function personalAgentOf(
  tx: Tx,
  ownerId: string,
  preferred?: string | null,
): Promise<{ id: string; name: string } | null> {
  const rows = await tx
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(
      and(
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, ownerId),
        isNull(agents.deletedAt),
        ne(agents.status, "disabled"),
      ),
    )
    .orderBy(
      sql`(${agents.id} = ${preferred ?? null}::uuid) is true desc`,
      asc(agents.createdAt),
      asc(agents.id),
    )
    .limit(10);
  for (const row of rows) if (!(await isOrganizationHrAgent(tx, row.id))) return row;
  return null;
}

export async function queueStep(
  tx: Tx,
  core: Core,
  row: Pick<PersonRequestRow, "id" | "organizationId" | "senderId" | "recipientId">,
  step: Step,
  opts: { run?: number; startAfter?: Date } = {},
): Promise<void> {
  await core.jobs.sendInTx(
    tx,
    "person_request.step",
    {
      organizationId: row.organizationId,
      requestId: row.id,
      userId: step === "return" ? row.senderId : row.recipientId,
      step,
      run: opts.run ?? 0,
    },
    opts.startAfter ? { startAfter: opts.startAfter } : {},
  );
}

export async function auditRequest(
  tx: Tx,
  core: Core,
  row: Pick<PersonRequestRow, "id" | "senderId" | "recipientId" | "kind">,
  action: string,
  extra: Record<string, unknown> = {},
  agentId?: string | null,
): Promise<void> {
  await core.audit.record(tx, {
    action: `person_request.${action}`,
    resourceType: "coordination_case",
    resourceId: row.id,
    ...(agentId ? { agentId } : {}),
    metadata: {
      requestId: row.id,
      senderId: row.senderId,
      recipientId: row.recipientId,
      kind: row.kind,
      ...extra,
    },
  });
}

export type SendRefusal = "org_off" | "no_agent" | "limit";

/** Whether the sender may put one more request on its way to this person. Serialized per sender. */
export async function sendRefusal(tx: Tx, recipientId: string): Promise<SendRefusal | null> {
  const { organizationId, userId } = tenantOf(tx);
  if ((await maximumTrust(tx)) === "off") return "org_off";
  if (!(await personalAgentOf(tx, recipientId))) return "no_agent";
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`person_request:${organizationId}:${userId}`}, 0))`,
  );
  const mine = eq(R.senderId, userId ?? "");
  const [n] = await tx
    .select({
      day: count(sql`case when ${R.createdAt} > ${DAY} then 1 end`),
      pair: count(sql`case when ${R.createdAt} > ${DAY} and ${R.recipientId} = ${recipientId} then 1 end`),
      open: count(
        sql`case when ${R.recipientId} = ${recipientId} and ${notInArray(R.phase, [...PERSON_REQUEST_FINAL])} then 1 end`,
      ),
    })
    .from(R)
    .where(mine);
  const { perSenderDay, perPairDay, openPerPair } = PERSON_REQUEST_LIMITS;
  return n && (n.day >= perSenderDay || n.pair >= perPairDay || n.open >= openPerPair) ? "limit" : null;
}

/** A notice that plainly asks for something is what it asks for, whatever the model or the draft called it. */
export const kindOf = (kind: Kind, text: string): Kind =>
  kind === "notice" ? (asksSomething(text) ?? "notice") : kind;

/**
 * Puts a new case on its way to the recipient's agent, within the same limits from every surface. False = it stays on
 * the home desk only: they have no agent, the sender reached a limit, or the organization turned this off.
 */
export async function relay(tx: Tx, core: Core, c: CaseRow, from: Origin | null): Promise<boolean> {
  if (await sendRefusal(tx, c.recipientId)) return false;
  const agent = await personalAgentOf(tx, c.recipientId);
  if (!agent) return false;
  const [row] = await tx
    .insert(R)
    .values({
      id: c.id,
      organizationId: c.organizationId,
      senderId: c.senderId,
      recipientId: c.recipientId,
      kind: CoordinationKind.parse(c.kind),
      fromAgentId: from?.agentId ?? null,
      fromConversationId: from?.conversationId ?? null,
      fromEventId: from?.eventId ?? null,
      toAgentId: agent.id,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) return true;
  await queueStep(tx, core, row, "deliver");
  await auditRequest(tx, core, row, "sent", from ? { eventId: from.eventId } : {}, from?.agentId);
  return true;
}

/** Writes the case and its relay. The same `requestId` from the same sender is one message, however often it is sent. */
export async function sendRequest(
  tx: Tx,
  core: Core,
  p: { requestId: string; recipientId: string; kind: Kind; text: string; from: Origin },
): Promise<{ id: string; kind: string } | SendRefusal> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const same = and(eq(C.senderId, userId), eq(C.requestId, p.requestId));
  const [prior] = await tx.select({ id: C.id, kind: C.kind }).from(C).where(same).limit(1);
  if (prior) return prior;
  const refused = await sendRefusal(tx, p.recipientId);
  if (refused) return refused;
  const kind = kindOf(p.kind, p.text);
  const [row] = await tx
    .insert(C)
    .values({
      organizationId,
      senderId: userId,
      recipientId: p.recipientId,
      subject: p.text,
      kind,
      requestId: p.requestId,
      dueAt: null,
      state: kind === "notice" ? "delivered" : "requested",
    })
    .onConflictDoNothing()
    .returning();
  if (!row) {
    const [raced] = await tx.select({ id: C.id, kind: C.kind }).from(C).where(same).limit(1);
    if (!raced) throw conflict("This request has already been used.");
    return raced;
  }
  await relay(tx, core, row, p.from);
  await notifyCoordination(core, tx, row, kind, p.from.agentId);
  return { id: row.id, kind };
}

/**
 * The request under its lock. The conversation's stream comes first, as in every post, so a person writing in the same
 * chat and a decision never wait for each other.
 */
export async function lockRequest(tx: Tx, core: Core, id: string): Promise<PersonRequestRow | null> {
  const [seen] = await tx.select({ conv: R.toConversationId }).from(R).where(eq(R.id, id)).limit(1);
  if (!seen) return null;
  if (seen.conv) await core.realtime.lockStreams(tx, [convTopic(seen.conv)]);
  const [row] = await tx.select().from(R).where(eq(R.id, id)).for("update").limit(1);
  return row ?? null;
}

const CARD: Record<PersonRequestPhase, { status: AgentCardStatus; statusLabel: string }> = {
  queued: { status: "running", statusLabel: "Received" },
  waiting: { status: "pending", statusLabel: "Waiting for you" },
  working: { status: "running", statusLabel: "Working on it" },
  approval: { status: "pending", statusLabel: "Needs approval" },
  review: { status: "pending", statusLabel: "Answer to review" },
  answered: { status: "succeeded", statusLabel: "Answered" },
  declined: { status: "cancelled", statusLabel: "Declined" },
  withdrawn: { status: "cancelled", statusLabel: "Withdrawn" },
  noted: { status: "info", statusLabel: "Received" },
};
export const cardOf = (phase: PersonRequestPhase) => CARD[phase];

type Change = Partial<
  Pick<PersonRequestRow, "answer" | "answeredBy" | "hold" | "failure" | "runs" | "runEventId">
> & { phase: PersonRequestPhase };

/** Moves the request and its card together. */
export async function move(tx: Tx, core: Core, row: PersonRequestRow, change: Change) {
  const [next] = await tx
    .update(R)
    .set({ hold: null, failure: null, ...change, updatedAt: new Date().toISOString() })
    .where(eq(R.id, row.id))
    .returning();
  if (!next) throw notFound();
  if (next.cardMessageId)
    await updatePlatformCardNotified(tx, core, { messageId: next.cardMessageId, ...CARD[next.phase] });
  return next;
}

/** Brings the shared case in line. False when the two people already closed or changed it themselves. */
async function settleCase(
  tx: Tx,
  core: Core,
  row: PersonRequestRow,
  action: "answer" | "decline",
  note: string,
): Promise<boolean> {
  const [stored] = await tx.select().from(C).where(eq(C.id, row.id)).for("update").limit(1);
  if (!stored) return false;
  const current = caseView(stored);
  const state = coordinationActions(current, row.recipientId)[action];
  if (!state) return false;
  const at = new Date().toISOString();
  const [updated] = await tx
    .update(C)
    .set({
      state,
      version: stored.version + 1,
      updatedAt: at,
      events: [...current.events, { actorId: row.recipientId, at, action, note: note.slice(0, 1200) }],
    })
    .where(eq(C.id, row.id))
    .returning();
  if (!updated) return false;
  await notifyCoordination(core, tx, updated, action, row.toAgentId);
  return true;
}

const gone = () => conflict("This request is already closed.", "request_closed");

/** The answer leaves for the asker's chat. */
export async function answerWith(
  tx: Tx,
  core: Core,
  row: PersonRequestRow,
  answer: string,
  by: "person" | "agent",
): Promise<PersonRequestRow> {
  if (!(await settleCase(tx, core, row, "answer", answer))) throw gone();
  const next = await move(tx, core, row, { phase: "answered", answer, answeredBy: by });
  await queueStep(tx, core, next, "return");
  await auditRequest(tx, core, next, "answered", { by }, by === "agent" ? row.toAgentId : null);
  return next;
}

export async function declineWith(tx: Tx, core: Core, row: PersonRequestRow, reason: string | null) {
  if (!(await settleCase(tx, core, row, "decline", ""))) throw gone();
  const next = await move(tx, core, row, {
    phase: "declined",
    answer: reason,
    answeredBy: reason ? "person" : null,
  });
  await queueStep(tx, core, next, "return");
  await auditRequest(tx, core, next, "declined");
  return next;
}

/** The asker hears once per request that it now depends on its owner: never why, and never twice. */
export async function tellWaiting(tx: Tx, core: Core, row: PersonRequestRow): Promise<void> {
  if (row.failureTold) return;
  await tx.update(R).set({ failureTold: true }).where(eq(R.id, row.id));
  await queueStep(tx, core, row, "return");
}

/** The run did not end in an answer: back to its owner, and the asker hears once that it is waiting. */
export async function giveBack(
  tx: Tx,
  core: Core,
  row: PersonRequestRow,
  failure: PersonRequestFailure,
  hold: PersonRequestRow["hold"] = null,
): Promise<PersonRequestRow> {
  const next = await move(tx, core, row, { phase: "waiting", failure, hold });
  await auditRequest(tx, core, next, "failed", { failure, ...(hold ? { hold } : {}) }, row.toAgentId);
  await tellWaiting(tx, core, next);
  return next;
}

/** What the agent wrote as the answer: sent, kept for its owner, or refused because it looks like a secret. */
export async function agentAnswer(
  tx: Tx,
  core: Core,
  row: PersonRequestRow,
  text: string,
): Promise<PersonRequestRow> {
  const answer = text.trim().slice(0, PERSON_REQUEST_LIMITS.answerChars);
  if (!answer) return giveBack(tx, core, row, "failed");
  if (hasChatSecret(answer)) return giveBack(tx, core, row, "needs_person", "secret");
  if (row.privateSource) return holdForReview(tx, core, row, answer, "private_source");
  return answerWith(tx, core, row, answer, "agent");
}

export async function holdForReview(
  tx: Tx,
  core: Core,
  row: PersonRequestRow,
  answer: string,
  hold: "private_source" | "confirm",
): Promise<PersonRequestRow> {
  const next = await move(tx, core, row, { phase: "review", answer, answeredBy: "agent", hold });
  await auditRequest(tx, core, next, "held", { hold }, row.toAgentId);
  // With `confirm` its owner is answering right now; the other holds may wait for hours.
  if (hold === "private_source") await tellWaiting(tx, core, next);
  return next;
}

/** The recipient starts the work themselves. The organization's maximum still applies: `notify` never runs. */
export async function startWork(
  tx: Tx,
  core: Core,
  row: PersonRequestRow,
  via: "chat" | "card",
): Promise<PersonRequestRow> {
  const maximum = await maximumTrust(tx);
  if (maximum === "off" || maximum === "notify")
    throw conflict("Your organization does not let agents work on messages from other people.", "org_limit");
  if (row.kind === "notice") throw conflict("A notice asks for nothing.", "request_closed");
  if (row.runs >= PERSON_REQUEST_LIMITS.runsPerRequest)
    throw conflict("This request was already tried several times. Answer it yourself.", "run_limit");
  const next = await move(tx, core, row, { phase: "working", answer: null, answeredBy: null });
  await queueStep(tx, core, next, "run", { run: next.runs + 1 });
  await auditRequest(tx, core, next, "decided", { action: "do", via });
  return next;
}

/** One decision of the recipient, under the request's lock. */
export async function decide(
  tx: Tx,
  core: Core,
  id: string,
  d: PersonRequestDecision,
): Promise<PersonRequestRow> {
  const { userId } = tenantOf(tx);
  const row = await lockRequest(tx, core, id);
  if (!row) throw notFound("Request not found", "request_not_found");
  if (row.recipientId !== userId)
    throw forbidden("Only the person who was asked can decide.", "not_recipient");
  if (isFinal(row.phase)) throw gone();
  // Their agent is on it: Stop in the chat ends that turn and brings the request back here.
  if (row.phase === "working") throw conflict("Your agent is working on this now.", "request_working");
  if (d.text && hasChatSecret(d.text)) throw badRequest("Remove sensitive text before sharing.", "secret");
  switch (d.action) {
    case "always":
      await setTrust(tx, core, { personId: row.senderId, level: "always", via: "card" });
      return startWork(tx, core, row, "card");
    case "do":
      return startWork(tx, core, row, "card");
    case "decline":
      return declineWith(tx, core, row, d.text ?? null);
    case "answer":
      return answerWith(tx, core, row, d.text ?? "", "person");
    case "send":
      if (row.phase !== "review" || !row.answer) throw gone();
      if (row.answer.trim() !== d.text)
        throw conflict("The answer changed. Read it again.", "answer_changed");
      return answerWith(tx, core, row, row.answer, "agent");
    case "discard":
      if (row.phase !== "review") throw gone();
      return move(tx, core, row, { phase: "waiting", answer: null, answeredBy: null });
  }
}

/** The card as its recipient sees it. Nobody else gets a view, the sender included. */
export async function cardViews(
  tx: Tx,
  where: { messageIds: string[] } | { id: string },
  viewerId: string,
): Promise<Map<string, PersonRequestCardView>> {
  const out = new Map<string, PersonRequestCardView>();
  const rows = await tx
    .select({ r: R, text: C.subject })
    .from(R)
    .innerJoin(C, eq(C.id, R.id))
    .where(
      and(
        eq(R.recipientId, viewerId),
        "id" in where ? eq(R.id, where.id) : inArray(R.cardMessageId, where.messageIds),
      ),
    );
  if (rows.length === 0) return out;
  const maximum = await maximumTrust(tx);
  for (const { r, text } of rows) {
    const sender = await activeMember(tx, r.senderId);
    out.set(
      r.cardMessageId ?? r.id,
      PersonRequestCardView.parse({
        requestId: r.id,
        sender: { id: r.senderId, name: sender?.name ?? "Former member" },
        kind: r.kind,
        text,
        phase: r.phase,
        trust: (await storedTrust(tx, r.senderId)) ?? "ask",
        maximum,
        answer: r.answer,
        answeredBy: r.answeredBy,
        hold: r.hold,
        failure: r.failure,
      }),
    );
  }
  return out;
}

/** What the two people exchanged before this request, newest last. Only texts both already hold: never a held draft. */
export async function earlierExchanges(tx: Tx, row: PersonRequestRow) {
  const rows = await tx
    .select({ r: R, text: C.subject })
    .from(R)
    .innerJoin(C, eq(C.id, R.id))
    .where(
      and(
        ne(R.id, row.id),
        gt(sql`${row.createdAt}::timestamptz`, R.createdAt),
        or(
          and(eq(R.senderId, row.senderId), eq(R.recipientId, row.recipientId)),
          and(eq(R.senderId, row.recipientId), eq(R.recipientId, row.senderId)),
        ),
      ),
    )
    .orderBy(sql`${R.createdAt} desc`)
    .limit(PERSON_REQUEST_LIMITS.contextExchanges);
  const cut = (s: string) => s.slice(0, PERSON_REQUEST_LIMITS.messageChars);
  return rows.reverse().map(({ r, text }) => ({
    by: r.senderId === row.senderId ? ("them" as const) : ("me" as const),
    text: cut(text),
    answer: r.phase === "answered" && r.answer ? cut(r.answer) : null,
  }));
}

/** Whether `conversationId` is this person's own live chat with one of their own agents, for posting into it. */
export async function ownChat(tx: Tx, conversationId: string | null, agentId: string | null) {
  const { userId } = tenantOf(tx);
  if (!conversationId || !agentId || !userId) return false;
  const [row] = await tx
    .select({ id: agentChats.conversationId })
    .from(agentChats)
    .innerJoin(agents, eq(agents.id, agentChats.agentId))
    .where(
      and(
        eq(agentChats.conversationId, conversationId),
        eq(agentChats.agentId, agentId),
        eq(agentChats.ownerUserId, userId),
        eq(agents.ownerUserId, userId),
        isNull(agents.deletedAt),
        ne(agents.status, "disabled"),
      ),
    )
    .limit(1);
  return !!row;
}

export function registerPersonRequests(app: App, deps: BackgroundDeps): void {
  const { core, perms } = deps;
  core.chatAgent.registerCardView("person_request", {
    viewsOf: (tx, messageIds, viewerId) => cardViews(tx, { messageIds }, viewerId),
  });
  app.post(
    "/person-requests/:id/decision",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      schema: {
        tags: ["background"],
        params: z.strictObject({ id: Id }),
        body: PersonRequestDecision,
        response: { 200: PersonRequestCardView },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "member.read");
        await perms.assertCan(req, tx, "channel.post");
        const row = await decide(tx, core, req.params.id, req.body);
        const view = (await cardViews(tx, { id: row.id }, row.recipientId)).get(row.cardMessageId ?? row.id);
        if (!view) throw notFound();
        return view;
      }),
  );
}
