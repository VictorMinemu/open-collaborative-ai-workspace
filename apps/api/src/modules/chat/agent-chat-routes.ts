import {
  CreateAgentChatRequest,
  CreateAgentChatResponse,
  IdParams,
  type Message,
  type PostMessageRequest,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, authOf, tenant } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { AuthzDeniedError, agentResource, type ChannelFacts } from "../organization";
import { agentChatOf, agentChatSummary, createAgentChat, heuristicChatTitle } from "./agent-chats";
import { agentFactsOf, loadDirectory } from "./directory";
import type { ChatRouteCtx } from "./index";
import type { ConversationRow } from "./service";

/**
 * A person's post in a conversation already proved readable for them: the body of `POST /conversations/:id/messages`
 * (chat/index.ts), shared so a chat's first message is posted exactly like any later one.
 */
export type PostHumanMessageIn = (
  req: FastifyRequest,
  tx: Tx,
  conv: ConversationRow,
  facts: ChannelFacts,
  body: PostMessageRequest,
) => Promise<Message>;

const AGENT_NOT_FOUND = "Agent not found";

/**
 * Phase 07.23 (D-02, AGS-02; T-07.23-05-02): the routes of a person's chats with their personal agents.
 *
 * `POST /agents/:id/chats { body, … }` starts a new chat with the caller's own personal agent by its first message (no
 * empty chats, UI-SPEC § 5.8): the `agent_chat` conversation, its row (title from the message, `pending` until the
 * titler names it, emoji `chat`, origin `human`), the two members and the message, in one transaction, and the agent
 * gets the message exactly like a DM message. Refusals, decided before anything is written: a missing or deleted agent,
 * someone else's personal agent, or a team bot the caller may not see → 404; a team bot the caller sees → 400
 * `agent_not_personal`; the caller's own agent switched off → 409 `agent_off`.
 */
export function registerAgentChatRoutes(
  app: App,
  ctx: ChatRouteCtx & { postHumanMessageIn: PostHumanMessageIn },
): void {
  const { core, deps, access, perms, postHumanMessageIn } = ctx;
  const tags = ["chat"];

  app.post(
    "/agents/:id/chats",
    {
      config: { authz: "user" },
      preHandler: core.identity.requireUser,
      schema: {
        tags,
        params: IdParams,
        body: CreateAgentChatRequest,
        response: { 200: CreateAgentChatResponse },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const me = authOf(req).userId;
        const dir = await loadDirectory(tx);
        const bot = dir.agents.get(req.params.id);
        // Someone else's personal agent is missing to the caller, like a deleted one (it never reveals that it exists).
        if (!bot || bot.deleted || (bot.scope === "personal" && bot.ownerUserId !== me)) {
          throw notFound(AGENT_NOT_FOUND, "agent_not_found");
        }
        // The caller may use this bot (`bot.read`: a personal agent its owner only, a unit persona who may see it,
        // module rules); its status is answered below, so the decision is taken as if it were on.
        try {
          await perms.assertCan(
            req,
            tx,
            "bot.read",
            agentResource({ ...agentFactsOf(bot), disabled: false }, me),
            { hideAs404: true },
          );
        } catch (err) {
          // Hidden reads exactly like missing (same status, code and message).
          if (err instanceof AuthzDeniedError && err.hidden)
            throw notFound(AGENT_NOT_FOUND, "agent_not_found");
          throw err;
        }
        if (bot.scope !== "personal") {
          throw badRequest("Only a personal agent has chats", "agent_not_personal");
        }
        if (bot.status === "disabled") throw conflict("This agent is switched off", "agent_off");

        const { conversationId } = await createAgentChat(tx, deps, {
          agentId: bot.id,
          ownerUserId: me,
          title: heuristicChatTitle(req.body.body),
          titleSource: "pending",
          emoji: "chat",
          originKind: "human",
        });
        const { conv, facts } = await access.readable(req, tx, conversationId, {
          kinds: ["agent_chat"],
          notFoundMessage: "Conversation not found",
        });
        const message = await postHumanMessageIn(req, tx, conv, facts, req.body);
        const row = await agentChatOf(tx, conversationId);
        if (!row) throw new Error("agent chat vanished during its creation");
        // The owner just wrote the only message: nothing unread, not pinned; the list (plan 10) tells running turns.
        return {
          chat: agentChatSummary(row, { pinnedAt: null, unread: false, running: false }),
          message,
        };
      }),
  );
}
