import { z } from "zod";
import { Id, IsoDateTime } from "./common";

/** Web access for bot turns, AI generations and research tasks. Only the server issues source ids. */
export const WEB_LIMITS = {
  queriesPerCall: 3,
  resultsPerQuery: 10,
  perDomain: 3,
  searchesPerTurn: 5,
  readsPerTurn: 10,
  targetsPerCall: 3,
  bodyMaxBytes: 5 * 1024 * 1024,
  pdfMaxBytes: 20 * 1024 * 1024,
  hopTimeoutMs: 15_000,
  maxRedirects: 5,
  pageTextMaxBytes: 400_000,
  passageChars: 800,
  passagesMin: 8,
  passagesMax: 12,
  passagesPerDomain: 2,
  searchCacheSeconds: 600,
  pageTtlDays: 1,
  docsTtlDays: 7,
  cooldownBlockedMs: 900_000,
  cooldownErrorMs: 300_000,
} as const;

export const WEB_QUESTION_KINDS = ["quick_fact", "news", "code", "legal_es", "research", "general"] as const;
export const WebQuestionKind = z.enum(WEB_QUESTION_KINDS);
export type WebQuestionKind = z.infer<typeof WebQuestionKind>;
export const WEB_PROVIDER_IDS = [
  "wikipedia",
  "openalex",
  "arxiv",
  "crossref",
  "pubmed",
  "github",
  "stackexchange",
  "hackernews",
  "npm",
  "boe",
  "nominatim",
  "searxng",
  "duckduckgo",
] as const;
export const WebProviderId = z.enum(WEB_PROVIDER_IDS);
export type WebProviderId = z.infer<typeof WebProviderId>;
export const WEB_PROVIDER_LAYERS = ["direct", "model", "engines"] as const;
export const WEB_PROVIDER_LAYER = {
  wikipedia: "direct",
  openalex: "direct",
  arxiv: "direct",
  crossref: "direct",
  pubmed: "direct",
  github: "direct",
  stackexchange: "direct",
  hackernews: "direct",
  npm: "direct",
  boe: "direct",
  nominatim: "direct",
  searxng: "engines",
  duckduckgo: "engines",
} as const satisfies Record<WebProviderId, (typeof WEB_PROVIDER_LAYERS)[number]>;
export const WEB_SPECIAL_ORIGIN_IDS = ["github_raw", "x_oembed", "wayback"] as const;
export const WEB_SOURCE_SCOPES = ["turn", "task", "generation"] as const;
export const WEB_PROVIDER_OUTCOMES = [
  "answered",
  "empty",
  "blocked",
  "error",
  "timeout",
  "resting",
  "over_limit",
  "off",
] as const;
export type WebProviderOutcome = (typeof WEB_PROVIDER_OUTCOMES)[number];
export const WEB_SEARCH_STATUSES = ["results", "no_results", "blocked_or_failing"] as const;
export type WebSearchStatus = (typeof WEB_SEARCH_STATUSES)[number];
export function webSearchStatusSentence(status: WebSearchStatus): string {
  switch (status) {
    case "results":
      return "";
    case "no_results":
      return "No results.";
    case "blocked_or_failing":
      return "The web search is blocked or failing right now.";
  }
}
export const WEB_READ_OUTCOMES = [
  "read",
  "archived",
  "blocked",
  "needs_browser",
  "failed",
  "too_large",
  "timeout",
  "too_complex",
  "private_address",
  "too_many_redirects",
  "insecure_http",
  "disallowed_by_robots",
  "unsupported_type",
] as const;
export type WebReadOutcome = (typeof WEB_READ_OUTCOMES)[number];
export const AI_READ_SOURCE_OUTCOMES = ["read", "archived", "blocked", "needs_browser", "failed"] as const;
export const WEB_RESEARCH_REFUSAL_CODES = [
  "web_research_off",
  "web_search_limit",
  "web_read_limit",
  "unknown_source",
  "invalid_target",
] as const;
export const WEB_RESEARCH_REFUSAL_SENTENCES = {
  web_research_off: "Web search is off on this server.",
  web_search_limit: "The search limit for this turn has been reached.",
  web_read_limit: "The page read limit for this turn has been reached.",
  unknown_source: "This source is not available in the current turn or research task.",
  invalid_target: "Use a source id or a web URL.",
} as const satisfies Record<(typeof WEB_RESEARCH_REFUSAL_CODES)[number], string>;

const turn = { eventId: Id, agentId: Id };
const count = z.number().int().nonnegative();
const host = z.string().min(1).max(253);
const site = host.regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu);
export const SourceId = z.string().regex(/^S[1-9][0-9]{0,3}$/u);
export type SourceId = z.infer<typeof SourceId>;
/** Syntax only. The API decides the target address at each connection, including redirects. */
export const WebUrl = z
  .url({ protocol: /^https?$/u })
  .max(2048)
  .refine((value) => {
    const u = URL.parse(value);
    return !!u && !u.username && !u.password && /^https?:\/\//iu.test(value);
  });
export const WebReadTarget = z.union([SourceId, WebUrl]);
export type WebReadTarget = z.infer<typeof WebReadTarget>;
export const WebSearchInput = z.strictObject({
  queries: z.array(z.string().trim().min(1).max(200)).min(1).max(WEB_LIMITS.queriesPerCall),
  kind: WebQuestionKind.optional(),
  site: site.optional(),
  since: z.iso.date().optional(),
});
export type WebSearchInput = z.infer<typeof WebSearchInput>;
export const AgentChannelWebSearch = WebSearchInput.extend(turn);
export type AgentChannelWebSearch = z.infer<typeof AgentChannelWebSearch>;
export const WebSearchResult = z.object({
  sourceId: SourceId,
  title: z.string().max(500),
  url: WebUrl,
  host,
  snippet: z.string().max(1000),
  publishedAt: IsoDateTime.optional(),
  provider: WebProviderId,
});
export type WebSearchResult = z.infer<typeof WebSearchResult>;
export const WebProviderReport = z.object({
  provider: WebProviderId,
  engine: z.string().max(100).optional(),
  outcome: z.enum(WEB_PROVIDER_OUTCOMES),
  retryAfterMs: count.optional(),
});
export type WebProviderReport = z.infer<typeof WebProviderReport>;
export const AgentChannelWebSearchResponse = z.object({
  status: z.enum(WEB_SEARCH_STATUSES),
  block: z.string().max(150_000),
  results: z.array(WebSearchResult).max(WEB_LIMITS.queriesPerCall * WEB_LIMITS.resultsPerQuery),
  providers: z.array(WebProviderReport).max(240),
});
export type AgentChannelWebSearchResponse = z.infer<typeof AgentChannelWebSearchResponse>;
export const WebReadInput = z.strictObject({
  targets: z.array(WebReadTarget).min(1).max(WEB_LIMITS.targetsPerCall),
  question: z.string().trim().min(1).max(300).optional(),
});
export type WebReadInput = z.infer<typeof WebReadInput>;
export const AgentChannelWebRead = WebReadInput.extend(turn);
export type AgentChannelWebRead = z.infer<typeof AgentChannelWebRead>;
export const WebReadPage = z.object({
  sourceId: SourceId,
  host,
  title: z.string().max(500),
  outcome: z.enum(WEB_READ_OUTCOMES),
  archivedAt: IsoDateTime.optional(),
  passages: count.max(WEB_LIMITS.passagesMax),
});
export type WebReadPage = z.infer<typeof WebReadPage>;
export const AgentChannelWebReadResponse = z.object({
  block: z.string().max(50_000),
  pages: z.array(WebReadPage).max(WEB_LIMITS.targetsPerCall),
  morePassages: count,
});
export type AgentChannelWebReadResponse = z.infer<typeof AgentChannelWebReadResponse>;

export const RESEARCH_DEPTHS = ["quick", "standard", "deep"] as const;
export type ResearchDepth = (typeof RESEARCH_DEPTHS)[number];
function budget(turns: number, searches: number, reads: number, minutes: number) {
  const max = { turns, searches, reads, minutes };
  return { default: { ...max }, max };
}
export const RESEARCH_BUDGETS = {
  quick: budget(4, 3, 6, 2),
  standard: budget(8, 6, 12, 3),
  deep: budget(30, 20, 40, 15),
} as const;
export const ResearchBudget = z.strictObject({
  turns: count.min(1),
  searches: count.min(1),
  reads: count.min(1),
  minutes: count.min(1),
});
export type ResearchBudget = z.infer<typeof ResearchBudget>;
function depthLimits(depth: ResearchDepth) {
  const max = RESEARCH_BUDGETS[depth].max;
  return z.strictObject({
    turns: count.min(1).max(max.turns),
    searches: count.min(1).max(max.searches),
    reads: count.min(1).max(max.reads),
    minutes: count.min(1).max(max.minutes),
  });
}
export const ResearchLimits = z.strictObject({
  quick: depthLimits("quick"),
  standard: depthLimits("standard"),
  deep: depthLimits("deep"),
});
export type ResearchLimits = z.infer<typeof ResearchLimits>;
export const DEFAULT_RESEARCH_LIMITS: ResearchLimits = {
  quick: RESEARCH_BUDGETS.quick.default,
  standard: RESEARCH_BUDGETS.standard.default,
  deep: RESEARCH_BUDGETS.deep.default,
};

export const WEB_PROVIDER_STATES = ["working", "failing", "resting", "idle", "off", "not_set_up"] as const;
export const WEB_PROVIDER_DISABLED_REASONS = ["last_on", "not_set_up", "direct_off", "module_off"] as const;
export const WebProviderHealth = z.object({
  calls: count,
  answered: count,
  empty: count,
  blocked: count,
  errors: count,
});
export type WebProviderHealth = z.infer<typeof WebProviderHealth>;
export const WebEngineView = z.object({
  id: z.string().max(100),
  label: z.string().max(100),
  state: z.enum(WEB_PROVIDER_STATES),
  health: WebProviderHealth,
});
export type WebEngineView = z.infer<typeof WebEngineView>;
export const WebProviderView = WebEngineView.extend({
  id: WebProviderId,
  layer: z.enum(WEB_PROVIDER_LAYERS),
  serves: z.array(WebQuestionKind),
  enabled: z.boolean(),
  toggleable: z.boolean(),
  disabledReason: z.enum(WEB_PROVIDER_DISABLED_REASONS).optional(),
  cooldownUntil: IsoDateTime.optional(),
  moved: z.enum(["up", "down"]).optional(),
  engines: z.array(WebEngineView).optional(),
});
export type WebProviderView = z.infer<typeof WebProviderView>;
export const WebOrderStep = z.object({ providers: z.array(WebProviderId), parallel: z.boolean() });
export type WebOrderStep = z.infer<typeof WebOrderStep>;
const order = z.record(WebQuestionKind, z.array(WebOrderStep));
const firstEngine = z.enum(["searxng", "duckduckgo"]);
export const WebResearchSettingsView = z.object({
  off: z.boolean(),
  directOff: z.boolean(),
  version: count.min(1),
  summary: z.object({ searches: count, answeredPct: count.max(100), failing: count }),
  providers: z.array(WebProviderView),
  firstEngine,
  botHostedSearch: z.literal("off"),
  order: z.object({ learned: order, default: order }),
  research: z.object({ limits: ResearchLimits, maxima: ResearchLimits }),
});
export type WebResearchSettingsView = z.infer<typeof WebResearchSettingsView>;
export const WebResearchSettingsPatch = z
  .strictObject({
    version: count.min(1),
    providers: z.partialRecord(WebProviderId, z.boolean()).optional(),
    firstEngine: firstEngine.optional(),
    researchLimits: ResearchLimits.optional(),
  })
  .refine(
    (v) =>
      v.firstEngine !== undefined ||
      v.researchLimits !== undefined ||
      Object.keys(v.providers ?? {}).length > 0,
  );
export type WebResearchSettingsPatch = z.infer<typeof WebResearchSettingsPatch>;
export const WEB_DEFERRED_GROUPS = [
  { id: "direct_more", label: "INE, EUR-Lex, Wikidata, CENDOJ", reason: "No search API Tandem can use yet." },
  {
    id: "free_keys",
    label: "Keenable, Linkup, Exa, Tavily, Firecrawl, You.com",
    reason: "Need an account and a key with another company, which counts your use.",
  },
  { id: "paid", label: "Parallel, Perplexity, Brave", reason: "Charge for each search." },
  {
    id: "scraping",
    label: "Scraping search engines (ddgs)",
    reason: "Not offered for terms of use reasons.",
  },
] as const;
export const WebEvalStartResponse = z.object({ runId: Id });
export type WebEvalStartResponse = z.infer<typeof WebEvalStartResponse>;
const score = z.object({ questions: count.max(50), good: count.max(50) });
export const WebEvalLatest = z.object({
  state: z.enum(["never", "running", "done", "failed"]),
  done: count.max(50).optional(),
  total: z.literal(50),
  startedBy: z.string().nullable(),
  finishedAt: IsoDateTime.optional(),
  score: count.max(50).optional(),
  byKind: z.partialRecord(WebQuestionKind, score).optional(),
  byProvider: z.partialRecord(WebProviderId, score).optional(),
  unsearchable: count.max(50).optional(),
  reason: z.string().max(200).optional(),
});
export type WebEvalLatest = z.infer<typeof WebEvalLatest>;
