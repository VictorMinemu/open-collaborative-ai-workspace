import type { OcwMcpSearchHit } from "@ocw/contracts";
import { mcpConversationSource, mcpSearchSources } from "../chat";
import { mcpFileDescription } from "../files";
import { mcpNoteSource } from "../memory";
import {
  type McpSearchDeps,
  type McpSearchPlan,
  mcpExcerpt,
  prepareMcpSearch,
  searchForMcp,
} from "../search";
import { mcpPage } from "./cursor";
import { type McpHandler, type McpSource, refuseMcp } from "./dispatch";

export function createMcpSearch(deps: McpSearchDeps): McpHandler {
  const run =
    (plan?: McpSearchPlan): McpHandler =>
    async (ctx, call) => {
      if (call.name !== "search") refuseMcp();
      const { principal: p, tx, core } = ctx;
      const page = mcpPage(ctx, call.name, call.arguments),
        offset = page.position ?? 0;
      const hits = await searchForMcp(tx, core, deps.memory, p, call.arguments, page.limit, offset, plan);
      const items: OcwMcpSearchHit[] = [];
      const sources: McpSource[] = [];
      for (const hit of hits.hits) {
        // Never reinterpret a Shared item ID as a personal Saved file ID.
        if (hit.details.sharedRef) continue;
        const excerpt = mcpExcerpt(hit.snippet);
        if (!excerpt) continue;
        switch (hit.kind) {
          case "message":
          case "card": {
            if (!hit.conversationId || !hit.messageId) refuseMcp();
            const refs = await mcpSearchSources(
              tx,
              hit.conversationId,
              hit.messageId,
              hit.kind,
              hit.sourceVersion,
            );
            if (!refs) refuseMcp();
            sources.push(mcpConversationSource(hit.conversationId), ...refs);
            items.push({
              kind: hit.kind,
              conversationId: hit.conversationId,
              messageId: hit.messageId,
              excerpt,
            });
            break;
          }
          case "memory": {
            if (!hit.scopeId) refuseMcp();
            sources.push(mcpNoteSource(hit.scopeId, hit.id, hit.sourceVersion));
            items.push({
              kind: "memory",
              scopeId: hit.scopeId,
              noteId: hit.id,
              revision: hit.sourceVersion,
              excerpt,
            });
            break;
          }
          case "file": {
            const found = await mcpFileDescription(
              core,
              p.organizationId,
              p.readers,
              hit.conversationId
                ? { root: "attachment", attachmentId: hit.id }
                : { root: "saved", savedFileId: hit.id },
            );
            if (
              !found ||
              found.source.parentId !== hit.conversationId ||
              (!hit.conversationId && found.rawVersion !== String(hit.sourceVersion))
            )
              refuseMcp();
            sources.push(found.source);
            items.push({ kind: "file", file: found.file, excerpt });
            break;
          }
        }
      }
      const cursor = hits.nextCursor ? page.next(offset + page.limit) : null;
      return {
        sources: [...new Map(sources.map((r) => [JSON.stringify(r), r])).values()],
        response: { status: "ok", name: "search", result: { items, cursor } },
      };
    };
  const handler = run();
  if (deps.embeddings || deps.reranker)
    handler.prepare = async ({ authorized, core, signal }, call) => {
      if (call.name !== "search") refuseMcp();
      const plan = await prepareMcpSearch(deps, call.arguments, (hint, limit) =>
        authorized(async (tx, p) => {
          const result = await searchForMcp(tx, core, deps.memory, p, call.arguments, limit, 0, hint);
          return result.hits;
        }),
      );
      signal.throwIfAborted();
      return run(plan);
    };
  return handler;
}
