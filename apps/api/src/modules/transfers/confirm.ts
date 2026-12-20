import type { TransferConfirm, TransferResult } from "@ocw/contracts";
import { conversationMembers, messages, type Tx, transferReceipts } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { inviteToNewChat } from "../ai-chat";
import { aiAccessOf, createConversationAccess, handOff } from "../chat";
import type { ModelGateway } from "../model-gateway";
import { changed, unavailable } from "./audience";
import { type Receipt, recheck, reviewed } from "./preview";

function result(kind: Receipt["kind"], conversationId: string, messageId: string): TransferResult {
  return kind === "invite" ? { kind, conversationId } : { kind, conversationId, threadRootId: messageId };
}

async function replay(core: Core, req: FastifyRequest, tx: Tx, row: Receipt) {
  const id = row.destinationId;
  if (!id || !row.messageId) throw unavailable();
  const access = createConversationAccess(core);
  await access.readable(req, tx, id, { kinds: row.kind === "invite" ? ["ai_chat"] : ["channel"] });
  const [posted] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, id), eq(messages.id, row.messageId), isNull(messages.deletedAt)))
    .for("share");
  if (!posted) throw unavailable();
  if (row.recipientId) {
    if (
      (await aiAccessOf(tx, row.recipientId, id)) !== "chat" ||
      !(await access.isReadable(tx, row.recipientId, id, { kinds: ["ai_chat"] }))
    )
      throw unavailable();
  } else {
    const roster = await tx
      .select({ kind: conversationMembers.memberKind, id: conversationMembers.memberId })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, id))
      .for("share");
    if (
      roster.length !== 2 ||
      !roster.some((m) => m.kind === "agent" && m.id === row.targetAgentId) ||
      !roster.some((m) => m.kind === "user" && m.id === authOf(req).userId)
    )
      throw unavailable();
  }
  return result(row.kind, id, row.messageId);
}

export async function confirmTransfer(
  core: Core,
  gateway: ModelGateway,
  req: FastifyRequest,
  tx: Tx,
  draft: TransferConfirm,
  checkOnly = false,
) {
  const { row, epoch } = await reviewed(tx, draft);
  const links = await recheck(core, req, tx, draft, row, epoch);
  if (row.consumedAt) return replay(core, req, tx, row);
  if (checkOnly) throw changed();
  const input = { deliveryId: row.deliveryId, text: draft.text, links };
  const { conversationId, messageId } =
    draft.destination.kind === "invite"
      ? await inviteToNewChat(core, gateway, req, tx, draft.destination.userId, input)
      : await handOff(core, req, tx, draft.destination.agentId, input);
  const [saved] = await tx
    .update(transferReceipts)
    .set({ consumedAt: sql`clock_timestamp()`, destinationId: conversationId, messageId })
    .where(
      and(
        eq(transferReceipts.id, row.id),
        isNull(transferReceipts.consumedAt),
        isNull(transferReceipts.cancelledAt),
        sql`${transferReceipts.expiresAt}>clock_timestamp()`,
      ),
    )
    .returning({ id: transferReceipts.id });
  if (!saved) throw changed();
  return result(row.kind, conversationId, messageId);
}
