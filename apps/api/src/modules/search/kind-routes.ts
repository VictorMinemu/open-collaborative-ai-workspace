import {
  INTERNAL_SEARCH_LIMITS,
  SearchAiChatsResult,
  SearchCardsResult,
  SearchFilesResult,
  SearchKindQuery,
  SearchMemoryResult,
} from "@ocw/contracts";
import { type App, authOf, tenant } from "../../core";
import { loadDirectory } from "../chat";
import { nextPage, pageOffset } from "./cursor";
import { readForRequest, searchContentPage } from "./human-results";
import type { SearchRouteDeps } from "./index";
import { searchAiChats } from "./service";

export function registerSearchKindRoutes(app: App, deps: SearchRouteDeps) {
  const user = { config: { authz: "user" as const }, preHandler: deps.preHandler };
  const schema = { tags: ["search"], querystring: SearchKindQuery };
  app.get(
    "/search/cards",
    { ...user, schema: { ...schema, response: { 200: SearchCardsResult } } },
    async (req) => {
      const { cards: hits, nextCursor, meaning } = await searchContentPage(req, deps, "card", req.query);
      return { hits, nextCursor, meaning };
    },
  );
  app.get(
    "/search/files",
    { ...user, schema: { ...schema, response: { 200: SearchFilesResult } } },
    async (req) => {
      const {
        files: hits,
        sharedFiles,
        nextCursor,
        meaning,
      } = await searchContentPage(req, deps, "file", req.query);
      return { hits, ...(sharedFiles.length ? { sharedFiles } : {}), nextCursor, meaning };
    },
  );
  app.get(
    "/search/memory",
    { ...user, schema: { ...schema, response: { 200: SearchMemoryResult } } },
    async (req) => {
      const { memory: hits, nextCursor, meaning } = await searchContentPage(req, deps, "memory", req.query);
      return { hits, nextCursor, meaning };
    },
  );
  app.get(
    "/search/ai-chats",
    { ...user, schema: { ...schema, response: { 200: SearchAiChatsResult } } },
    async (req) =>
      deps.core.db.withTenant(tenant(req), async (tx) => {
        const readable = await readForRequest(req, tx, deps, []);
        const { q, cursor } = req.query;
        const page = { q, cursor, section: "ai-chats", filters: req.query };
        const offset = pageOffset(page);
        const limit = Math.min(req.query.limit, INTERNAL_SEARCH_LIMITS.pageSize);
        const hits = await searchAiChats(tx, {
          readableIds: [...readable.conversationIds],
          viewerId: authOf(req).userId,
          q,
          limit: limit + 1,
          offset,
          filters: req.query,
          labelOf: deps.labelOf,
          dir: await loadDirectory(tx),
        });
        return {
          hits: hits.slice(0, limit),
          nextCursor: hits.length > limit ? nextPage(page, offset + limit) : null,
          meaning: false,
        };
      }),
  );
}
