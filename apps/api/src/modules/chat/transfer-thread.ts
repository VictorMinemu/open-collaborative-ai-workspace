import { randomUUID } from "node:crypto";
import { type FileLocator, TransferText } from "@ocw/contracts";
import { agentTurns, type Tx, tenantOf } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { notFound } from "../../lib/errors";
import { agentResource, channelResource, createPermissionService } from "../organization";
import { createConversationAccess } from "./access";
import { agentFactsOf, authorOf, loadDirectory } from "./directory";
import { addMember, type ConversationRow, channelFacts, createChannel, postMessage } from "./service";

export type ReviewedMessage = {
  deliveryId: string;
  text: string;
  links: { ref: Extract<FileLocator, { root: "memory" | "attachment" | "shared" }>; revision: string }[];
};
export async function postReviewedMessage(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  conv: ConversationRow,
  kind: "invite" | "handoff",
  input: ReviewedMessage,
) {
  const { userId, clientKind, sessionId } = authOf(req);
  const dir = await loadDirectory(tx);
  const posted = await postMessage(tx, core, dir, {
    conv,
    author: { kind: "user", id: userId },
    body: TransferText.parse(input.text),
    mentions: [],
    clientKind,
    sessionId,
    clientMessageId: input.deliveryId,
    reviewedTransfer: { kind, deliveryId: input.deliveryId, links: input.links },
  });
  if (!posted.created) throw notFound();
  return posted;
}

/** The human is the only possible author. This is an ordinary first mention in a
 * brand-new private channel. No bot can initiate this route or acquire a consult. */
export async function handOff(
  core: Core,
  req: FastifyRequest,
  tx: Tx,
  target: string,
  input: ReviewedMessage,
) {
  const { userId, sessionId, organizationId } = authOf(req);
  const permissions = createPermissionService(core);
  const directory = await loadDirectory(tx);
  const bot = directory.agents.get(target);
  if (bot?.status !== "ready" || bot.deleted || bot.scope !== "team") throw notFound();
  await permissions.assertCan(req, tx, "channel.create", undefined, { hideAs404: true });
  await permissions.assertCan(req, tx, "bot.read", agentResource(agentFactsOf(bot), userId), {
    hideAs404: true,
  });
  const conv = await createChannel(
    tx,
    core,
    { userId, sessionId },
    { name: `handoff-${randomUUID().slice(0, 12)}`, visibility: "private", layout: "text", unit: null },
  );
  const human = { kind: "user" as const, id: userId };
  const agent = { kind: "agent" as const, id: target };
  const { facts } = await createConversationAccess(core).readableRow(req, tx, conv);
  const resource = channelResource(facts);
  await permissions.assertCan(req, tx, "channel.members.add", resource, { hideAs404: true });
  await permissions.assertCan(req, tx, "channel.post", resource, { hideAs404: true });
  if (!(await addMember(tx, core, conv, agent, { reason: "team_handoff" }))) throw notFound();
  const acting = { kind: "agent" as const, agentId: target, onBehalfOfUserId: userId };
  const botResource = channelResource(await channelFacts(tx, conv, agent));
  for (const permission of ["channel.read", "channel.post"] as const) {
    if (!(await permissions.decide(tx, acting, permission, botResource, resource)).allowed) throw notFound();
  }
  const posted = await postReviewedMessage(core, req, tx, conv, "handoff", input);
  const id = posted.row.id;
  await core.chatAgent.emitAgentMention(
    tx,
    {
      organizationId,
      conversationId: conv.id,
      threadRootId: id,
      messageId: id,
      agentIds: [target],
      delivery: "thread",
      taintedAtStart: true,
      author: { ...human, displayName: authorOf(directory, "user", userId).displayName },
      body: posted.row.body,
      createdAt: posted.message.createdAt,
    },
    tenantOf(tx).afterCommit,
  );
  // The ordinary delivery may refuse, including a last-slot race. Never report a hand-off that did not start.
  const [turn] = await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.messageId, id),
        eq(agentTurns.conversationId, conv.id),
        eq(agentTurns.userId, userId),
        eq(agentTurns.agentId, target),
        eq(agentTurns.tainted, true),
      ),
    );
  if (!turn) throw notFound();
  return { conversationId: conv.id, messageId: id };
}
