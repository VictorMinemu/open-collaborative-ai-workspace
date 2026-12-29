export {
  type McpSearchDeps,
  type McpSearchPlan,
  mcpExcerpt,
  prepareMcpSearch,
  searchForMcp,
} from "./mcp-search";

import {
  AgentChatSearchQuery,
  AgentChatSearchResponse,
  BOT_SEARCH_KINDS,
  IdParams,
  INTERNAL_SEARCH_LIMITS,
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
import { createEmbeddingsClient, type EmbeddingsClient } from "../../lib/embeddings";
import { createRerankClient, type RerankClient } from "../../lib/rerank";
import type { ObjectStorage } from "../artifact";
import { BOT_TURN_KINDS, createConversationAccess, loadDirectory, ownPersonalAgent } from "../chat";
import type { MemoryService } from "../memory";
import { agentResource, createPermissionService } from "../organization";
import { registerSearchDocumentJobs } from "./document-jobs";
import { registerSearchEmbedJobs } from "./embed-jobs";
import { overviewContent, prepareHumanSearch, readForRequest, searchContentPage } from "./human-results";
import { registerSearchKindRoutes } from "./kind-routes";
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
import { registerSearchSettingsRoutes } from "./settings-routes";
import { registerSharedIndex } from "./shared-index";

export { enqueueSearchEmbed } from "./embed-jobs";
export { conversationSnippets } from "./history";
export { countWordMatches, hybridSearch, type SearchHit, type SearchInput } from "./hybrid";
export { prepareEmbedding } from "./meaning";
export { prepareOrder } from "./ranking";
export { type ReadableSet, readableSet } from "./readable";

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
export { projectReadable, readableShared } from "./shared-candidates";
export { handleSharedIndex } from "./shared-index";
export { messageVersion, outsideOrigin } from "./sources";

/** The four kind routes and both admin routes use the same user-scoped limiter as the palette. */
export interface SearchRouteDeps {
  core: Core;
  memory: MemoryService;
  labelOf: ModelLabelOf | undefined;
  preHandler: (Core["identity"]["requireUser"] | ReturnType<App["rateLimit"]>)[];
  embeddings: EmbeddingsClient | null;
  reranker: RerankClient | null;
}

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
export function createSearchModule(
  core: Core,
  deps: { modelLabel?: ModelLabelOf; memory: MemoryService; storage: ObjectStorage | null },
): ApiModule {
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
      kinds: BOT_TURN_KINDS,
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
      const embeddings = createEmbeddingsClient(core.env);
      const reranker = createRerankClient(core.env);
      const routes = { core, memory: deps.memory, labelOf, preHandler, embeddings, reranker };
      registerSearchEmbedJobs(core, embeddings);
      registerSearchDocumentJobs(core, deps.storage, embeddings);
      registerSharedIndex(core, deps.storage, embeddings);
      registerSearchKindRoutes(app, routes);
      registerSearchSettingsRoutes(app, routes);

      app.get(
        "/search",
        {
          config: { authz: "user" },
          preHandler,
          schema: { tags, querystring: SearchTextQuery, response: { 200: SearchOverview } },
        },
        async (req) => {
          const { q } = req.query;
          const input = await prepareHumanSearch(req, routes, BOT_SEARCH_KINDS, q);
          return core.db.withTenant(tenant(req), async (tx) => {
            const me = authOf(req).userId;
            const readable = await readForRequest(req, tx, routes, input.kinds);
            const readableIds = [...readable.conversationIds];
            const dir = await loadDirectory(tx);
            const content = await overviewContent(tx, routes, me, dir, {
              ...input,
              readable,
              limit: INTERNAL_SEARCH_LIMITS.textCandidates,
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
            return { ...content, people, channels, aiChats, agentChats };
          });
        },
      );

      app.get(
        "/search/messages",
        {
          config: { authz: "user" },
          preHandler,
          schema: { tags, querystring: SearchQuery, response: { 200: SearchMessagesResult } },
        },
        async (req) => {
          // Legacy cursors keep their keyset ordering. A meaning page has its own filter-bound cursor.
          if ((embeddings && !req.query.cursor) || req.query.cursor?.includes(".")) {
            const {
              messages: hits,
              nextCursor,
              meaning,
            } = await searchContentPage(req, routes, "message", req.query);
            return { hits, nextCursor, meaning };
          }
          return core.db.withTenant(tenant(req), async (tx) => {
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
          });
        },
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

export { type MeetingEvidence, meetingEvidence, meetingEvidenceCurrent } from "./meeting-evidence";
