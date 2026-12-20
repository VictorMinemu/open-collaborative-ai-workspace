import {
  type BestMatch,
  type BotSearchKind,
  type CardHit,
  type FileHit,
  INTERNAL_SEARCH_LIMITS,
  isAiChatKind,
  type MemoryHit,
  type SearchMessageHit,
  type SearchQuery,
  type SharedSearchHit,
  SNIPPET_MARK_START,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { authOf, tenant } from "../../core";
import { listPersonalAgents } from "../agent";
import { authorOf, type Directory, loadDirectory } from "../chat";
import { createPermissionService } from "../organization";
import { bestMatches } from "./best-matches";
import { hitKey } from "./fusion";
import { hybridSearch, type SearchHit, type SearchInput } from "./hybrid";
import type { SearchRouteDeps } from "./index";
import { prepareEmbedding } from "./meaning";
import { prepareOrder } from "./ranking";
import { readableSet } from "./readable";
import { aiAnswerAuthors, conversationRefs, searchMessages } from "./service";
import { filterSharedHits } from "./shared-candidates";

export async function readForRequest(
  req: FastifyRequest,
  tx: Tx,
  deps: SearchRouteDeps,
  kinds: readonly BotSearchKind[],
) {
  const set = await readableSet(tx, deps.core, {
    userId: authOf(req).userId,
    memory: deps.memory,
    includeMemory: kinds.includes("memory"),
    includeShared: kinds.includes("file"),
  });
  markDecided(req);
  return set;
}

/** Inference is opt-in and runs outside database transactions. Only the final resolver pass can return content. */
export async function prepareHumanSearch(
  req: FastifyRequest,
  deps: SearchRouteDeps,
  kinds: readonly BotSearchKind[],
  q: string,
  filters: SearchInput["filters"] = {},
) {
  const embedding = await prepareEmbedding(deps.embeddings, q);
  const input = { q, kinds, filters, embedding };
  const order = await prepareOrder(deps.reranker, q, () =>
    deps.core.db.withTenant(tenant(req), async (tx) => {
      const readable = await readForRequest(req, tx, deps, kinds);
      const result = await hybridSearch(tx, deps.core, {
        ...input,
        readable,
        limit: INTERNAL_SEARCH_LIMITS.rerankTop,
      });
      return filterSharedHits(tx, deps.core, result.hits);
    }),
  );
  return { ...input, order };
}

/** Link targets, authors and labels for the approved page only. No new scope, conversation or file is created. */
export async function presentHits(
  tx: Tx,
  deps: SearchRouteDeps,
  viewerId: string,
  dir: Directory,
  hits: SearchHit[],
) {
  const refs = await conversationRefs(
    tx,
    hits.flatMap((h) => (h.conversationId ? [h.conversationId] : [])),
    viewerId,
    dir,
  );
  const authors = await aiAnswerAuthors(
    tx,
    hits
      .filter(
        (h) =>
          h.kind === "message" &&
          h.details.authorKind === "agent" &&
          !h.details.authorId &&
          h.conversationId &&
          isAiChatKind(refs.get(h.conversationId)?.kind),
      )
      .map((h) => h.id),
    deps.labelOf,
  );
  hits = await filterSharedHits(tx, deps.core, hits);
  const agentId = hits.some((h) => h.kind === "file" && !h.conversationId && !h.details.sharedRef)
    ? (await listPersonalAgents(tx, createPermissionService(deps.core), { userId: viewerId })).bots[0]?.id
    : undefined;
  const labels = new Map<string, string>();
  const messages: SearchMessageHit[] = [],
    cards: CardHit[] = [],
    files: FileHit[] = [],
    sharedFiles: SharedSearchHit[] = [],
    memory: MemoryHit[] = [];
  const best = new Set(bestMatches(hits)?.map(hitKey));
  const matches: BestMatch[] = [];
  for (const h of hits) {
    const { details: d, at: createdAt, snippet, id } = h;
    const conversation = h.conversationId ? refs.get(h.conversationId) : undefined;
    if (h.conversationId && !conversation) continue;
    const inBest = best.has(hitKey(h));
    const excerpt = snippet.includes(SNIPPET_MARK_START) || h.meaningOnly !== undefined ? snippet : undefined;
    if (h.kind === "message" && conversation && d.seq !== undefined && d.authorKind) {
      const hit: SearchMessageHit = {
        messageId: id,
        conversation,
        threadRootId: d.threadRootId ?? null,
        seq: Number(d.seq),
        author: authors.get(id) ?? authorOf(dir, d.authorKind, d.authorId ?? null),
        createdAt,
        snippet,
      };
      messages.push(hit);
      if (inBest) matches.push({ kind: h.kind, hit });
    } else if (h.kind === "card" && conversation) {
      const title = h.markedTitle ?? h.title;
      const hit: CardHit = {
        id,
        rootId: id,
        boardId: conversation.id,
        boardName: conversation.name ?? conversation.label,
        column: d.column ?? undefined,
        title,
        snippet: title.includes(SNIPPET_MARK_START) ? "" : (excerpt ?? ""),
        createdAt,
      };
      cards.push(hit);
      if (inBest) matches.push({ kind: h.kind, hit });
    } else if (h.kind === "file" && d.sharedRef) {
      const hit: SharedSearchHit = {
        ref: d.sharedRef,
        name: h.title,
        type: d.contentType ?? "application/octet-stream",
        snippet: excerpt,
        updatedAt: createdAt,
      };
      sharedFiles.push(hit);
      if (inBest) matches.push({ kind: "shared", hit });
    } else if (h.kind === "file") {
      const common = {
        id,
        name: h.title,
        type: d.contentType ?? "application/octet-stream",
        snippet: excerpt,
        createdAt,
      };
      const hit: FileHit = conversation
        ? {
            ...common,
            source: "attachment",
            messageId: h.messageId ?? undefined,
            threadRootId: d.threadRootId ?? undefined,
            conversation: {
              id: conversation.id,
              kind: conversation.kind,
              label: conversation.label.slice(0, 1024),
            },
            ref: { root: "attachment", attachmentId: id },
          }
        : { ...common, source: "saved", agentId, ref: { root: "saved", savedFileId: id } };
      files.push(hit);
      if (inBest) matches.push({ kind: h.kind, hit });
    } else if (h.kind === "memory" && h.scopeId) {
      if (!labels.has(h.scopeId)) labels.set(h.scopeId, (await deps.memory.scopeFacts(tx, h.scopeId)).label);
      const hit: MemoryHit = {
        scopeId: h.scopeId,
        scopeLabel: labels.get(h.scopeId)!,
        path: h.title,
        snippet: excerpt,
        updatedAt: createdAt,
      };
      memory.push(hit);
      if (inBest) matches.push({ kind: h.kind, hit });
    }
  }
  return { messages, cards, files, sharedFiles, memory, bestMatches: matches.length ? matches : undefined };
}

export async function overviewContent(
  tx: Tx,
  deps: SearchRouteDeps,
  viewerId: string,
  dir: Directory,
  input: SearchInput,
) {
  const result = await hybridSearch(tx, deps.core, input);
  const limit = INTERNAL_SEARCH_LIMITS.perSection;
  const top: SearchHit[] = [];
  let meaning = result.meaning;
  const seen = new Map<BotSearchKind, number>();
  for (const h of result.hits) {
    const count = seen.get(h.kind) ?? 0;
    if (count < limit) top.push(h);
    seen.set(h.kind, count + 1);
  }
  // A very frequent term can fill the mixed window with one kind. The other sections still get their
  // own filtered top five. They cannot replace the global top matches.
  if (result.nextCursor) {
    const keys = new Set(top.map(hitKey));
    for (const kind of input.kinds) {
      if ((seen.get(kind) ?? 0) >= limit || (!input.embedding && kind === "message")) continue;
      const page = await hybridSearch(tx, deps.core, { ...input, kinds: [kind], order: undefined, limit });
      if (page.meaning) meaning = true;
      for (const h of page.hits) if (!keys.has(hitKey(h))) top.push(h);
    }
  }
  const rows = await presentHits(tx, deps, viewerId, dir, top);
  const messages = meaning
    ? rows.messages
    : (
        await searchMessages(tx, {
          readableIds: [...input.readable.conversationIds],
          viewerId,
          q: input.q,
          limit,
          dir,
          labelOf: deps.labelOf,
        })
      ).hits;
  return {
    messages,
    cards: rows.cards.slice(0, limit),
    files: rows.files.slice(0, limit),
    ...(rows.sharedFiles.length ? { sharedFiles: rows.sharedFiles.slice(0, limit) } : {}),
    memory: rows.memory.slice(0, limit),
    bestMatches: rows.bestMatches,
    meaning,
  };
}

export async function searchContentPage(
  req: FastifyRequest,
  deps: SearchRouteDeps,
  kind: BotSearchKind,
  query: SearchQuery,
) {
  // The established message endpoint accepts up to 50. Only the new kind pages are capped at 20.
  const limit = kind === "message" ? query.limit : Math.min(query.limit, INTERNAL_SEARCH_LIMITS.pageSize);
  const input = await prepareHumanSearch(req, deps, [kind], query.q, query);
  return deps.core.db.withTenant(tenant(req), async (tx) => {
    const readable = await readForRequest(req, tx, deps, input.kinds);
    const { hits, nextCursor, meaning } = await hybridSearch(tx, deps.core, {
      ...input,
      readable,
      limit,
      cursor: query.cursor,
    });
    const viewerId = authOf(req).userId;
    const dir = await loadDirectory(tx);
    // Word-only first pages keep the original keyset cursor, including during an inference outage.
    // Continue an existing hybrid cursor in its own ranking, even if the service just went down.
    if (kind === "message" && !meaning && !query.cursor) {
      const words = await searchMessages(tx, {
        ...query,
        readableIds: [...readable.conversationIds],
        viewerId,
        dir,
        labelOf: deps.labelOf,
      });
      return {
        messages: words.hits,
        sharedFiles: [],
        cards: [],
        files: [],
        memory: [],
        nextCursor: words.nextCursor,
        meaning,
      };
    }
    const results = await presentHits(tx, deps, viewerId, dir, hits);
    return { ...results, nextCursor, meaning };
  });
}
