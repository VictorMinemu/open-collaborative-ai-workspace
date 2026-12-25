import { type AgentDelivery, resolveDraftRecipient, reviewAgentDraft } from "@ocw/contracts";
import {
  agentChats,
  agents,
  agentTurns,
  attachments,
  messageContextRefs,
  messageFileRefs,
  messages,
  orgMembers,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, ne, notExists } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { conflict, notFound } from "../../lib/errors";
import { channelFacts, createConversationAccess, ownPersonalAgent } from "../chat";
import { channelResource } from "../organization";
import type { BackgroundDeps } from "./access";

const changed = () => conflict("Ask the agent for a fresh draft before sending.");

/** Sending from a private agent chat requires both principals' current authority. The chat
 * row is updated on every append, so a newer exchange cannot commit during review. */
export async function authorizeAgentDelivery(
  tx: Tx,
  req: FastifyRequest,
  deps: BackgroundDeps,
  input: AgentDelivery,
) {
  const { agentId, conversationId } = input;
  const { userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const [agent] = await tx
    .select({ status: agents.status })
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, userId),
        isNull(agents.deletedAt),
      ),
    )
    .for("share");
  if (!agent || agent.status === "disabled") throw notFound();
  await ownPersonalAgent(req, tx, deps.perms, agentId);
  const [chat] = await tx
    .select({ tainted: agentChats.tainted })
    .from(agentChats)
    .where(
      and(
        eq(agentChats.conversationId, conversationId),
        eq(agentChats.ownerUserId, userId),
        eq(agentChats.agentId, agentId),
        isNull(agentChats.archivedAt),
      ),
    )
    .for("share");
  if (!chat) throw notFound();
  const { conv, facts } = await createConversationAccess(deps.core).readable(req, tx, conversationId, {
    kinds: ["agent_chat", "dm"],
  });
  if (conv.archivedAt || chat.tainted) throw changed();
  const permission = await deps.perms.decide(
    tx,
    { kind: "agent", agentId, onBehalfOfUserId: userId },
    "channel.post",
    channelResource(await channelFacts(tx, conv, { kind: "agent", id: agentId })),
    channelResource(facts),
  );
  if (!permission.allowed) throw notFound();
}

/** Verify the immutable proposal against the latest authenticated reply before applying
 * a human revision. A revision can change the text only, never the target, kind or retry key. */
export async function confirmedDraft(tx: Tx, input: AgentDelivery) {
  const { userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const { agentId, conversationId } = input;
  const pair = await tx
    .select({
      id: messages.id,
      body: messages.body,
      authorKind: messages.authorKind,
      authorId: messages.authorId,
      status: messages.status,
      conversationId: messages.conversationId,
      createdAt: messages.createdAt,
      deletedAt: messages.deletedAt,
      editedAt: messages.editedAt,
      threadId: messages.threadId,
      turn: messages.turnEventId,
      quoteId: messages.quotedMessageId,
    })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.seq))
    .limit(2)
    .for("share");
  const [reply, request] = pair;
  if (!reply?.turn || !request || reply.id !== input.messageId || pair.some((row) => row.quoteId))
    throw changed();
  const ids = [request.id, reply.id];
  const [turn] = await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.eventId, reply.turn),
        eq(agentTurns.agentId, agentId),
        eq(agentTurns.userId, userId),
        eq(agentTurns.conversationId, conversationId),
        eq(agentTurns.messageId, request.id),
        eq(agentTurns.originKind, "mention"),
        isNotNull(agentTurns.doneAt),
        isNull(agentTurns.stoppedAt),
        isNull(agentTurns.privateKind),
        eq(agentTurns.tainted, false),
        eq(agentTurns.memberData, false),
        eq(agentTurns.sessionOutputRead, false),
        notExists(
          tx.select({ id: attachments.id }).from(attachments).where(inArray(attachments.messageId, ids)),
        ),
        notExists(
          tx
            .select({ id: messageFileRefs.id })
            .from(messageFileRefs)
            .where(inArray(messageFileRefs.messageId, ids)),
        ),
        notExists(
          tx
            .select({ id: messageContextRefs.messageId })
            .from(messageContextRefs)
            .where(inArray(messageContextRefs.messageId, ids)),
        ),
      ),
    )
    .for("share");
  if (!turn) throw changed();
  const draft = reviewAgentDraft([request, reply], userId, agentId, conversationId, Date.now());
  if (!draft || draft.clarify || draft.kind !== input.kind || draft.subject !== input.subject)
    throw changed();
  const people = await tx
    .select({ userId: orgMembers.userId, displayName: orgMembers.displayName })
    .from(orgMembers)
    .where(and(isNull(orgMembers.deactivatedAt), ne(orgMembers.userId, userId)));
  const recipientId = resolveDraftRecipient(draft.recipient, people);
  if (!recipientId || recipientId !== input.recipientId) throw changed();
  return {
    recipientId,
    kind: draft.kind,
    subject: input.editedSubject ?? draft.subject,
    requestId: draft.id,
    dueAt: null,
  };
}
