import { aiChats, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core } from "../../core";
import { notFound } from "../../lib/errors";
import { createConversationAccess } from "../chat";
import { createPermissionService } from "../organization";
import { createChatGuards } from "./service";

/** Ordinary multiplayer ownership and sharing gates also govern excerpt disclosure. */
export async function shareableTransferRevision(core: Core, req: FastifyRequest, tx: Tx, id: string) {
  const guards = createChatGuards(createConversationAccess(core), createPermissionService(core));
  const { facts } = await guards.readableChat(req, tx, id);
  await guards.assertOn(req, tx, "ai_chat.share", facts);
  const [row] = await tx
    .select({ owner: aiChats.ownerUserId, version: sql<string>`xmin::text` })
    .from(aiChats)
    .where(eq(aiChats.conversationId, id))
    .for("share");
  if (!row || row.owner !== authOf(req).userId || facts.aiAccess !== "owner")
    throw notFound("Conversation unavailable.");
  return row.version;
}
