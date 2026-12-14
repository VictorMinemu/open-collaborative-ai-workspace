import { describe, expect, it } from "vitest";
import {
  AgentChannelWebRead,
  AgentChannelWebSearch,
  RESEARCH_BUDGETS,
  ResearchLimits,
  SourceId,
  WEB_DEFERRED_GROUPS,
  WEB_LIMITS,
  WEB_PROVIDER_IDS,
  WEB_PROVIDER_LAYER,
  WEB_QUESTION_KINDS,
  WEB_READ_OUTCOMES,
  WEB_RESEARCH_REFUSAL_CODES,
  WEB_RESEARCH_REFUSAL_SENTENCES,
  WebEvalLatest,
  WebResearchSettingsPatch,
  WebResearchSettingsView,
  webSearchStatusSentence,
} from "./web-research";

const turn = {
  agentId: "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f",
  eventId: "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e60",
};

describe("web research boundaries", () => {
  it("distinguishes an unavailable search from a completed search with no matches", () => {
    expect(webSearchStatusSentence("blocked_or_failing")).toBe(
      "The web search is blocked or failing right now.",
    );
    expect(webSearchStatusSentence("no_results")).toBe("No results.");
    for (const code of WEB_RESEARCH_REFUSAL_CODES)
      expect(WEB_RESEARCH_REFUSAL_SENTENCES[code]).toMatch(/^[^{}]+\.$/u);
  });

  it("bounds requests and never accepts an identity or permissions from a model", () => {
    for (const queries of [[], [" "], ["x".repeat(201)], ["a", "b", "c", "d"]]) {
      expect(AgentChannelWebSearch.safeParse({ ...turn, queries }).success).toBe(false);
    }
    for (const kind of WEB_QUESTION_KINDS) {
      expect(AgentChannelWebSearch.parse({ ...turn, kind, queries: [" a ", "b", "c"] }).queries[0]).toBe("a");
    }
    for (const extra of [
      { kind: "secret" },
      { userId: turn.agentId },
      { site: "https://site.test/path" },
      { since: "not-a-date" },
    ]) {
      expect(AgentChannelWebSearch.safeParse({ ...turn, ...extra, queries: ["q"] }).success).toBe(false);
    }
  });

  it("reads only source ids and web URLs without credentials", () => {
    for (const s of ["S1", "S9999"]) expect(SourceId.parse(s)).toBe(s);
    const targets = ["S1", "https://docs.example.org/topic", "http://example.org"];
    expect(AgentChannelWebRead.parse({ ...turn, targets }).targets).toEqual(targets);
    for (const s of [
      "S0",
      "S10000",
      "s1",
      "S01",
      "javascript:alert(1)",
      "file:///foo",
      "data:,foo",
      "https://user:pw@example.org",
      `https://example.org/${"x".repeat(2048)}`,
    ]) {
      expect(AgentChannelWebRead.safeParse({ ...turn, targets: [s] }).success).toBe(false);
    }
    expect(AgentChannelWebRead.safeParse({ ...turn, targets: [...targets, "S2"] }).success).toBe(false);
    expect(AgentChannelWebRead.safeParse({ ...turn, targets, question: "q".repeat(301) }).success).toBe(
      false,
    );
    expect(WEB_READ_OUTCOMES).toEqual(
      expect.arrayContaining([
        "blocked",
        "needs_browser",
        "too_large",
        "disallowed_by_robots",
        "insecure_http",
      ]),
    );
    expect(WEB_LIMITS).toMatchObject({
      queriesPerCall: 3,
      resultsPerQuery: 10,
      searchesPerTurn: 5,
      readsPerTurn: 10,
      bodyMaxBytes: 5242880,
      pdfMaxBytes: 20971520,
      maxRedirects: 5,
      passageChars: 800,
      pageTextMaxBytes: 400000,
    });
  });

  it("only lets the organization lower positive research budgets", () => {
    const limits = {
      quick: { turns: 4, searches: 3, reads: 6, minutes: 2 },
      standard: { turns: 8, searches: 6, reads: 12, minutes: 3 },
      deep: { turns: 30, searches: 20, reads: 40, minutes: 15 },
    };
    for (const depth of ["quick", "standard", "deep"] as const) {
      expect(RESEARCH_BUDGETS[depth]).toEqual({ default: limits[depth], max: limits[depth] });
      for (const [name, n] of Object.entries(limits[depth])) {
        for (const value of [0, 1.2, n + 1]) {
          expect(
            ResearchLimits.safeParse({ ...limits, [depth]: { ...limits[depth], [name]: value } }).success,
          ).toBe(false);
        }
      }
    }
    expect(ResearchLimits.parse({ ...limits, quick: { ...limits.quick, searches: 1 } }).quick.searches).toBe(
      1,
    );
    const order = Object.fromEntries(
      WEB_QUESTION_KINDS.map((kind) => [kind, [{ providers: ["wikipedia"], parallel: false }]]),
    );
    expect(
      WebResearchSettingsView.parse({
        version: 1,
        off: false,
        directOff: false,
        botHostedSearch: "off",
        firstEngine: "duckduckgo",
        summary: { searches: 0, answeredPct: 0, failing: 0 },
        providers: WEB_PROVIDER_IDS.map((id) => ({
          id,
          label: id,
          layer: WEB_PROVIDER_LAYER[id],
          enabled: true,
          serves: ["general"],
          toggleable: true,
          state: "idle",
          health: { calls: 0, answered: 0, empty: 0, blocked: 0, errors: 0 },
        })),
        order: { learned: order, default: order },
        research: { limits, maxima: limits },
      }).providers,
    ).toHaveLength(13);
  });

  it("versions changes, refuses unknown providers and fixes the evaluation size", () => {
    for (const patch of [
      { providers: { npm: true } },
      { version: 1, providers: { unknown: true } },
      { version: 0, firstEngine: "searxng" },
    ]) {
      expect(WebResearchSettingsPatch.safeParse(patch).success).toBe(false);
    }
    expect(WebResearchSettingsPatch.parse({ version: 1, providers: { npm: false } }).providers).toEqual({
      npm: false,
    });
    expect(WEB_DEFERRED_GROUPS.map((g) => g.id)).toEqual(["direct_more", "free_keys", "paid", "scraping"]);
    for (const state of ["never", "running", "done", "failed"]) {
      expect(WebEvalLatest.safeParse({ state, total: 50, startedBy: null }).success).toBe(true);
    }
    expect(WebEvalLatest.safeParse({ state: "done", total: 100, startedBy: null }).success).toBe(false);
  });
});
