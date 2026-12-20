import {
  AgentChannelMemorySearch,
  AgentChannelMemorySearchResponse,
  AgentChannelRecall,
  AgentChannelRecallResponse,
  AgentChannelSearch,
  AgentChannelSearchResponse,
  BOT_SEARCH_KINDS,
  type BotSearchHit,
  BUILTIN_TOOLS,
  INTERNAL_SEARCH_LIMITS,
  SEARCH_REFUSAL_SENTENCES,
  SEARCH_TOOL_FLAGS,
  splitSnippet,
} from "@ocw/contracts";
import { agents, agentTurns, type Tx } from "@ocw/db";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { App, Core } from "../../core";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { conflict, forbidden, HttpError } from "../../lib/errors";
import { createRerankClient } from "../../lib/rerank";
import { loadDirectory } from "../chat";
import type { MemoryService } from "../memory";
import type { PermissionService } from "../organization";
import {
  conversationRefs,
  countWordMatches,
  hybridSearch,
  prepareEmbedding,
  prepareOrder,
  type SearchHit,
} from "../search";
import { type CellPrincipal, cellOf } from "./auth";
import {
  type AgentTurnRow,
  auditUnknownTurn,
  cellAuditBase,
  claimToolCall,
  finishToolCall,
  liveTurn,
  taintReturnTurns,
} from "./claim";
import { lockToolTask } from "./private-budget";
import { recallConversations } from "./recall";
import { turnHumanOf } from "./sandbox";
import { audienceFilter, checkSharedResults, hitTaints } from "./search-audience";
import { searchBlock } from "./search-block";

type SearchTools = { core: Core; perms: PermissionService; memory: MemoryService };
type Call =
  | { type: "recall"; body: AgentChannelRecall }
  | { type: "search"; body: AgentChannelSearch }
  | { type: "memorySearch"; body: AgentChannelMemorySearch };
const actions = {
  recall: "search.recall",
  search: "search.bot_query",
  memorySearch: "search.memory_query",
} as const;
const noTurn = () => forbidden("This tool needs an active turn.", "no_trigger");
const stopped = () => conflict("This turn was stopped.", "turn_stopped");

async function activeTurn(tx: Tx, core: Core, call: Call, human: string) {
  const { eventId, agentId } = call.body;
  await lockToolTask(tx, eventId);
  const [status] = await tx
    .select({ stopped: agentTurns.stoppedAt, done: agentTurns.doneAt })
    .from(agentTurns)
    .innerJoin(agents, eq(agents.id, agentTurns.agentId))
    .where(
      and(
        eq(agentTurns.eventId, eventId),
        eq(agentTurns.agentId, agentId),
        eq(agentTurns.userId, human),
        ne(agents.status, "disabled"),
        isNull(agents.deletedAt),
      ),
    )
    .for("update", { of: agentTurns });
  if (status?.stopped) return stopped();
  if (!status || status.done) return noTurn();
  return (await liveTurn(tx, core, call.body)) ?? noTurn();
}

const plain = (s: string) =>
  splitSnippet(s)
    .map((run) => run.text)
    .join("");

async function answerFor(tx: Tx, turn: AgentTurnRow, call: Call, hits: SearchHit[], hidden: number) {
  if (call.type === "memorySearch") {
    const files = hits.flatMap((h) =>
      h.scopeId ? [{ scope: h.scopeId, path: h.title, snippet: plain(h.snippet), updatedAt: h.at }] : [],
    );
    return { hits: files, block: searchBlock(files) };
  }
  const refs = await conversationRefs(
    tx,
    hits.flatMap((h) => (h.conversationId ? [h.conversationId] : [])),
    turn.userId,
    await loadDirectory(tx),
  );
  const items: BotSearchHit[] = hits.map((h) => {
    const where = h.details.sharedRef
      ? "Shared with me"
      : h.conversationId
        ? refs.get(h.conversationId)?.label
        : h.scopeId
          ? "Memory"
          : "Saved files";
    return {
      kind: h.kind,
      ...(h.details.sharedRef ? { sharedRef: h.details.sharedRef } : {}),
      id: h.id,
      title: (h.title || where || "Message").slice(0, 1024),
      where: (where ?? "").slice(0, 1024),
      at: h.at,
      snippet: plain(h.snippet),
    };
  });
  return {
    hits: items,
    hidden,
    block: searchBlock(items, hidden),
  };
}

export function registerSearchToolRoutes(app: App, { core, memory }: SearchTools) {
  const embeddings = createEmbeddingsClient(core.env);
  const reranker = createRerankClient(core.env);
  const route = { config: { authz: "cell" as const } };
  const schema = { tags: ["agent-channel"], security: [{ cellToken: [] as string[] }] };
  async function execute(cell: CellPrincipal, call: Call) {
    const tool = BUILTIN_TOOLS[call.type];
    const { eventId, agentId } = call.body;
    const q = call.body.query ?? "";
    const limit = call.type === "recall" ? INTERNAL_SEARCH_LIMITS.botLimit : call.body.limit;
    const human = await turnHumanOf(core, cell, { eventId, agentId, tool });
    const ctx = { organizationId: cell.organizationId, userId: human };
    const start = Date.now();
    const kinds =
      call.type === "search"
        ? [...new Set(call.body.kinds ?? BOT_SEARCH_KINDS)]
        : call.type === "recall"
          ? ["message" as const]
          : ["memory" as const];
    const meta = { eventId, kinds };
    const claimed = await core.db.withTenant(ctx, async (tx) => {
      const turn = await activeTurn(tx, core, call, human);
      if (turn instanceof HttpError) {
        await auditUnknownTurn(tx, core, { cell, tool, reason: turn.code, metadata: meta });
        return turn;
      }
      const claim = await claimToolCall(tx, core, {
        cell,
        turn,
        tool,
        flags: SEARCH_TOOL_FLAGS,
        web: false,
        searchCall: true,
        sourceKind: "builtin",
        sourceId: null,
        target: null,
        reason: turn.tools.includes(tool) ? null : "not_in_turn",
        metadata: meta,
      });
      if (!claim.allowed) {
        if (claim.reason === "turn_stopped") return stopped();
        if (claim.reason === "cap_reached")
          return new HttpError(429, "search_limit", SEARCH_REFUSAL_SENTENCES.search_limit);
        return forbidden("This tool was not offered on this turn.", "not_in_turn");
      }
      return claim;
    });
    if (claimed instanceof HttpError) throw claimed;
    const input = {
      q,
      kinds,
      limit,
      embedding: call.type === "recall" ? null : await prepareEmbedding(embeddings, q),
      filters: call.type === "search" ? { after: call.body.from, before: call.body.to } : {},
    };
    const allowed = (tx: Tx, turn: AgentTurnRow) =>
      audienceFilter(tx, core, memory, turn, {
        includeMemory: kinds.includes("memory"),
        includeShared: call.type === "search" && kinds.includes("file"),
        ...(call.type === "memorySearch" && call.body.scopes ? { scopes: call.body.scopes } : {}),
      });
    const order = await prepareOrder(call.type === "recall" ? null : reranker, q, () =>
      core.db.withTenant(ctx, async (tx) => {
        const turn = await activeTurn(tx, core, call, human);
        if (turn instanceof HttpError || !turn.tools.includes(tool)) return [];
        const { readable } = await allowed(tx, turn);
        const result = await hybridSearch(tx, core, {
          ...input,
          readable,
          limit: INTERNAL_SEARCH_LIMITS.rerankTop,
        });
        return checkSharedResults(tx, core, turn, readable, result.hits);
      }),
    );
    const result = await core.db.withTenant(ctx, async (tx) => {
      const turn = await activeTurn(tx, core, call, human);
      if (turn instanceof HttpError || !turn.tools.includes(tool)) {
        await finishToolCall(tx, core, {
          cell,
          callId: claimed.callId,
          status: "blocked",
          durationMs: Date.now() - start,
          metadata: meta,
        });
        return turn instanceof HttpError ? turn : noTurn();
      }
      const audience = await allowed(tx, turn);
      async function retrieve(live: AgentTurnRow) {
        if (call.type === "recall") return recallConversations(tx, live, call.body, audience);
        const result = await hybridSearch(tx, core, { ...input, order, readable: audience.readable });
        const hidden =
          call.type === "search" ? await countWordMatches(tx, { ...input, readable: audience.hidden }) : 0;
        const hits = await checkSharedResults(tx, core, live, audience.readable, result.hits);
        const answer = await answerFor(tx, live, call, hits, hidden);
        return { answer, hits, hidden, count: hits.length };
      }
      const { answer, hits, hidden, count } = await retrieve(turn);
      if (await hitTaints(tx, hits)) {
        await tx.update(agentTurns).set({ tainted: true }).where(eq(agentTurns.eventId, eventId));
        await taintReturnTurns(tx, eventId);
      }
      const metadata = { ...meta, count, hidden };
      await finishToolCall(tx, core, {
        cell,
        callId: claimed.callId,
        status: "ok",
        durationMs: Date.now() - start,
        metadata,
      });
      await core.audit.record(tx, {
        ...cellAuditBase(cell),
        action: actions[call.type],
        actorKind: "agent",
        actorId: agentId,
        agentId,
        userId: human,
        resourceType: "tool",
        resourceId: tool,
        result: "success",
        metadata,
      });
      return answer;
    });
    if (result instanceof HttpError) throw result;
    return result;
  }
  app.post(
    "/search",
    {
      ...route,
      schema: { ...schema, body: AgentChannelSearch, response: { 200: AgentChannelSearchResponse } },
    },
    async (req) =>
      AgentChannelSearchResponse.parse(await execute(cellOf(req), { type: "search", body: req.body })),
  );
  app.post(
    "/search/recall",
    {
      ...route,
      schema: { ...schema, body: AgentChannelRecall, response: { 200: AgentChannelRecallResponse } },
    },
    async (req) =>
      AgentChannelRecallResponse.parse(await execute(cellOf(req), { type: "recall", body: req.body })),
  );
  app.post(
    "/search/memory",
    {
      ...route,
      schema: {
        ...schema,
        body: AgentChannelMemorySearch,
        response: { 200: AgentChannelMemorySearchResponse },
      },
    },
    async (req) =>
      AgentChannelMemorySearchResponse.parse(
        await execute(cellOf(req), { type: "memorySearch", body: req.body }),
      ),
  );
}
