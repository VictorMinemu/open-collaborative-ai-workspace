import { aiMessageContext, type Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";
import { aiAccessOf, createConversationAccess, postReviewedMessage, type ReviewedMessage } from "../chat";
import type { ModelGateway } from "../model-gateway";
import { emitChatUpdated } from "./dto";
import { createChatGrants } from "./grants";
import { createEmptyChat } from "./service";

/** No generation is requested. The one ordinary grant also owns the notice and invitation. */
export async function inviteToNewChat(
  core: Core,
  gateway: ModelGateway,
  req: FastifyRequest,
  tx: Tx,
  userId: string,
  input: ReviewedMessage,
) {
  const { conv, chat } = await createEmptyChat(core, req, tx, "invite");
  const grant = await createChatGrants(core, gateway).grant(
    req,
    tx,
    conv.id,
    { kind: "user", id: userId },
    "chat",
  );
  if (
    grant.status !== 201 ||
    (await aiAccessOf(tx, userId, conv.id)) !== "chat" ||
    !(await createConversationAccess(core).isReadable(tx, userId, conv.id, { kinds: ["ai_chat"] }))
  )
    throw notFound();
  const { row } = await postReviewedMessage(core, req, tx, conv, "invite", input);
  await tx.insert(aiMessageContext).values({
    organizationId: conv.organizationId,
    conversationId: conv.id,
    messageId: row.id,
    authorKind: "user",
    access: "owner",
    level: "owner",
    addressed: false,
    shared: true,
    tools: { web: false },
  });
  await emitChatUpdated(core, tx, conv, chat, { gateway, generating: false });
  return { conversationId: conv.id, messageId: row.id };
}
