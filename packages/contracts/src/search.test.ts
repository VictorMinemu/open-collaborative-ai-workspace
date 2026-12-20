import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AgentChannelMemorySearch,
  AgentChannelMemorySearchResponse,
  AgentChannelRecall,
  AgentChannelSearch,
  AgentChannelSearchResponse,
  INTERNAL_SEARCH_LIMITS,
  SearchAiChatsResult,
  SearchCardsResult,
  SearchFilesResult,
  SearchKindQuery,
  SearchMemoryResult,
  SearchOverview,
  SearchSettingsView,
  searchHiddenSentence,
} from "./search";

const id = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
const turn = { agentId: id, eventId: "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e60" };
const createdAt = "2026-12-13T17:30:00Z";

describe("workspace search", () => {
  it("keeps older overviews readable and binds each kind to its own hit shape", () => {
    const old = { people: [], channels: [], messages: [] };
    expect(SearchOverview.parse(old)).toEqual(old);
    const hit = { id, name: "minutes.md", type: "text/markdown", source: "saved", createdAt };
    const best = { kind: "file", hit };
    const overview = {
      ...old,
      files: [hit],
      cards: [
        { id, rootId: id, boardId: id, boardName: "Work", title: "Review", snippet: "Notes", createdAt },
      ],
      memory: [{ scopeId: id, scopeLabel: "Personal", path: "MEMORY.md", updatedAt: createdAt }],
      bestMatches: [best],
      meaning: false,
    };
    expect(SearchOverview.parse(overview)).toEqual(overview);
    expect(SearchOverview.safeParse({ ...overview, bestMatches: [{ kind: "memory", hit }] }).success).toBe(
      false,
    );
    expect(SearchOverview.safeParse({ ...overview, bestMatches: Array(4).fill(best) }).success).toBe(false);
    expect(SearchOverview.safeParse({ ...overview, files: [{ ...hit, source: "host" }] }).success).toBe(
      false,
    );
    for (const schema of [SearchCardsResult, SearchFilesResult, SearchMemoryResult, SearchAiChatsResult]) {
      const page = { hits: [], meaning: false, nextCursor: null };
      expect(schema.parse(page)).toEqual(page);
    }
  });

  it("validates dates and optional meaning search", () => {
    const query = { q: "notes", in: id, from: id, after: "2026-10-01", before: "2026-10-30", cursor: "next" };
    expect(SearchKindQuery.parse(query)).toMatchObject(query);
    expect(SearchKindQuery.safeParse({ ...query, after: "2026-11-01" }).success).toBe(false);
    for (const state of ["working", "not_set_up", "unreachable"]) {
      expect(
        SearchSettingsView.parse({
          meaning: { state },
          corpora: [{ id: "files", words: 3, meaning: null }],
          backfill: null,
          rateLimitPerMinute: 60,
        }).meaning.state,
      ).toBe(state);
    }
  });

  it("bounds bot inputs, never exposes a hidden title and defaults to the current agent", () => {
    for (const fields of [
      { limit: 0 },
      { limit: 11 },
      { kinds: ["keys"] },
      { userId: id },
      { from: "2026-02-29" },
      { from: "2026-01-02", to: "2026-01-01" },
    ]) {
      expect(AgentChannelSearch.safeParse({ ...turn, query: "notes", ...fields }).success).toBe(false);
    }
    expect(AgentChannelSearch.parse({ ...turn, query: " notes ", kinds: ["memory", "file"] }).limit).toBe(10);
    expect(AgentChannelRecall.parse({ ...turn, from: "2026-10-01" }).scope).toBe("this_agent");
    expect(AgentChannelRecall.safeParse(turn).success).toBe(false);
    for (const hidden of [-1, 0.5, { title: "no" }, ["no"]]) {
      expect(AgentChannelSearchResponse.safeParse({ hidden, hits: [], block: "" }).success).toBe(false);
    }
    expect(searchHiddenSentence(1)).toBe("1 hidden because not everyone here can read them");
    expect(searchHiddenSentence(3)).toBe("3 hidden because not everyone here can read them");
    expect(INTERNAL_SEARCH_LIMITS).toMatchObject({
      textCandidates: 50,
      meaningCandidates: 50,
      rerankTop: 30,
      rrfK: 60,
      searchCallsPerTurn: 10,
      botLimit: 10,
    });
  });

  it("freezes the memory tool for the next phase", () => {
    const input = { ...turn, query: "contract", scopes: ["personal", id], limit: 2 };
    expect(AgentChannelMemorySearch.parse(input)).toEqual(input);
    expect(AgentChannelMemorySearch.safeParse({ ...input, scopes: ["someone"] }).success).toBe(false);
    expect(
      AgentChannelMemorySearchResponse.safeParse({
        hits: [{ scope: id, path: "../secret.md", updatedAt: createdAt, snippet: "x" }],
        block: "",
      }).success,
    ).toBe(false);
    const reference = JSON.parse(
      readFileSync(new URL("./search-memory-contract.json", import.meta.url), "utf8"),
    );
    expect({
      request: z.toJSONSchema(AgentChannelMemorySearch, { io: "input" }),
      response: z.toJSONSchema(AgentChannelMemorySearchResponse),
    }).toEqual(reference);
  });
});
