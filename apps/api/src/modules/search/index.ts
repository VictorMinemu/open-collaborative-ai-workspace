import {
  AgentChatSearchQuery,
  AgentChatSearchResponse,
  IdParams,
  PRIVATE_BOT_CHAT_KINDS,
  SearchChannelsResult,
  SearchMessagesResult,
  SearchOverview,
  SearchPeopleResult,
  SearchQuery,
  SearchTextQuery,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type ApiModule, type App, authOf, type Core, tenant } from "../../core";
import { createConversationAccess, ownPersonalAgent } from "../chat";
import { loadDirectory } from "../chat/directory";
import { READABLE_KINDS } from "../chat/readable-kinds";
import { agentResource, createPermissionService } from "../organization";
import {
  type ModelLabelOf,
  type PersonCandidate,
  searchAgentChats,
  searchAgentChatTitles,
  searchAiChats,
  searchChannels,
  searchMessages,
  searchPeople,
} from "./service";

export {
  conversationRefs,
  type ModelLabelOf,
  searchAgentChats,
  searchAgentChatTitles,
  searchAiChats,
  searchChannels,
  searchMessages,
  searchPeople,
  snippetRanges,
} from "./service";

/**
 * Every kind a member can search (P-03): AI chats join the readable set here; the resolver keeps each one to its
 * owner and grantees (admins included in the hidden rule), SQL only narrows. Phase 07.23 (D-05): agent chats too, which
 * the resolver keeps to their owner alone (no admin, no other member).
 */
const SEARCH_KINDS = READABLE_KINDS;

/**
 * The conversations a person's chats with one personal agent live in: its DM (the first chat) and the agent chats, the
 * private bot chat kinds (D-16).
 */
const AGENT_CHAT_SEARCH_KINDS = PRIVATE_BOT_CHAT_KINDS;

/** Items per section of the ⌘K overview. */
const OVERVIEW_LIMIT = 5;
/** People and channels routes. */
const LIST_LIMIT = 20;

/**
 * Search module (CHAT-11, D-04): messages (PostgreSQL full-text), people and channels (pg_trgm) for the ⌘K
 * palette and the results page. Every route computes the caller's readable set through the resolver (P-03)
 * before any search runs, so admins see exactly what they could open, and shares one 30/min/user budget (P-11).
 */
export function createSearchModule(core: Core, deps: { modelLabel?: ModelLabelOf } = {}): ApiModule {
  const labelOf = deps.modelLabel;
  const access = createConversationAccess(core);
  const perms = createPermissionService(core);

  /**
   * People the resolver lets the caller see: members only with `member.read` (the /members directory's
   * permission), bots through `bot.read` per bot, exactly like GET /agents.
   */
  function visiblePeople(req: FastifyRequest, tx: Tx) {
    return async (candidates: PersonCandidate[]): Promise<PersonCandidate[]> => {
      const me = authOf(req).userId;
      const users = candidates.filter((c) => c.kind === "user");
      const canReadMembers = users.length > 0 && (await perms.can(req, tx, "member.read"));
      const bots = await perms.filter(
        req,
        tx,
        candidates.filter((c) => c.kind === "agent"),
        "bot.read",
        (a) =>
          agentResource(
            {
              scope: a.scope ?? "team",
              ownerUserId: a.ownerUserId ?? null,
              disabled: a.status === "disabled",
            },
            me,
          ),
      );
      const keep = new Set([...(canReadMembers ? users : []), ...bots]);
      return candidates.filter((c) => keep.has(c));
    };
  }

  /**
   * The readable conversation ids (archived included, labelled in results). `readableIds` decides every id with
   * the resolver (`channel.read`), so the request is a resolver decision for the authz coverage hook.
   */
  async function readableFor(req: FastifyRequest, tx: Tx): Promise<string[]> {
    const ids = await access.readableIds(tx, authOf(req).userId, {
      includeArchived: true,
      kinds: SEARCH_KINDS,
    });
    markDecided(req);
    return ids;
  }

  return {
    name: "search",
    register(app: App) {
      const requireUser = core.identity.requireUser;
      const tags = ["search"];
      // One handler (one store) on every search route: the budget is per user across the overview, messages,
      // people and channels, and it runs after requireUser so the key is the user, not the IP.
      const limit = app.rateLimit({
        max: core.env.OCW_SEARCH_RATE_LIMIT_PER_MINUTE,
        timeWindow: "1 minute",
        keyGenerator: (req: FastifyRequest) => `search:${req.auth?.userId ?? req.ip}`,
      });
      const preHandler = [requireUser, limit];

      app.get(
        "/search",
        {
          config: { authz: "user" },
          preHandler,
          schema: { tags, querystring: SearchTextQuery, response: { 200: SearchOverview } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const me = authOf(req).userId;
            const readableIds = await readableFor(req, tx);
            const dir = await loadDirectory(tx);
            const { q } = req.query;
            const messages = await searchMessages(tx, {
              readableIds,
              viewerId: me,
              q,
              limit: OVERVIEW_LIMIT,
              dir,
              labelOf,
            });
            const people = await searchPeople(tx, {
              viewerId: me,
              q,
              limit: OVERVIEW_LIMIT,
              dir,
              visible: visiblePeople(req, tx),
            });
            const channels = await searchChannels(tx, {
              readableIds,
              viewerId: me,
              q,
              limit: OVERVIEW_LIMIT,
            });
            const aiChats = await searchAiChats(tx, {
              readableIds,
              viewerId: me,
              q,
              limit: OVERVIEW_LIMIT,
              labelOf,
              dir,
            });
            const agentChats = await searchAgentChatTitles(tx, {
              readableIds,
              viewerId: me,
              q,
              limit: OVERVIEW_LIMIT,
            });
            return { messages: messages.hits, people, channels, aiChats, agentChats };
          }),
      );

      app.get(
        "/search/messages",
        {
          config: { authz: "user" },
          preHandler,
          schema: { tags, querystring: SearchQuery, response: { 200: SearchMessagesResult } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const readableIds = await readableFor(req, tx);
            const { q, in: inConv, from, after, before, cursor, limit: pageSize } = req.query;
            return searchMessages(tx, {
              readableIds,
              viewerId: authOf(req).userId,
              q,
              in: inConv,
              from,
              after,
              before,
              cursor,
              limit: pageSize,
              dir: await loadDirectory(tx),
              labelOf,
            });
          }),
      );

      // 07.23-12 (D-05, R15, AGS-04): the search of the Agent section's chat list. The agent must be the caller's own
      // personal agent (anyone else's or a missing one: 404 `agent_not_found`; a team bot: 400); the candidates are the
      // caller's readable DMs and agent chats (the resolver), narrowed to their chats with that agent.
      app.get(
        "/agents/:id/chats/search",
        {
          config: { authz: "user" },
          preHandler,
          schema: {
            tags,
            params: IdParams,
            querystring: AgentChatSearchQuery,
            response: { 200: AgentChatSearchResponse },
          },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const me = authOf(req).userId;
            const bot = await ownPersonalAgent(req, tx, perms, req.params.id);
            const readableIds = await access.readableIds(tx, me, {
              includeArchived: true,
              kinds: AGENT_CHAT_SEARCH_KINDS,
            });
            markDecided(req);
            return searchAgentChats(tx, {
              readableIds,
              agentId: bot.id,
              ownerUserId: me,
              q: req.query.q,
              archived: req.query.archived,
            });
          }),
      );

      app.get(
        "/search/people",
        {
          config: { authz: "user" },
          preHandler,
          schema: { tags, querystring: SearchTextQuery, response: { 200: SearchPeopleResult } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const people = await searchPeople(tx, {
              viewerId: authOf(req).userId,
              q: req.query.q,
              limit: LIST_LIMIT,
              dir: await loadDirectory(tx),
              visible: visiblePeople(req, tx),
            });
            // An empty candidate list decided nothing yet; the answer is still the resolver's (no rows to judge).
            markDecided(req);
            return { people };
          }),
      );

      app.get(
        "/search/channels",
        {
          config: { authz: "user" },
          preHandler,
          schema: { tags, querystring: SearchTextQuery, response: { 200: SearchChannelsResult } },
        },
        async (req) =>
          core.db.withTenant(tenant(req), async (tx) => {
            const readableIds = await readableFor(req, tx);
            return {
              channels: await searchChannels(tx, {
                readableIds,
                viewerId: authOf(req).userId,
                q: req.query.q,
                limit: LIST_LIMIT,
              }),
            };
          }),
      );
    },
  };
}
