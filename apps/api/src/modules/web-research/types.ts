import type {
  AgentChannelWebReadResponse,
  AgentChannelWebSearchResponse,
  WebReadInput as ReadRequest,
  WebSearchInput as SearchRequest,
  WEB_SOURCE_SCOPES,
  WebProviderId,
  WebProviderOutcome,
  WebProviderReport,
  WebQuestionKind,
  WebSearchResult,
} from "@ocw/contracts";
import type { Core } from "../../core";

export type WebSearchScope = { kind: (typeof WEB_SOURCE_SCOPES)[number]; key: string };
export type WebSearchInput = SearchRequest & {
  orgId: string;
  scope: WebSearchScope;
  language?: string;
  timeZone?: string;
  interactive?: boolean;
};
export type WebSearchOutput = AgentChannelWebSearchResponse;
export type WebReadInput = ReadRequest & { orgId: string };
export type WebReadOutput = AgentChannelWebReadResponse;
export type BrowserFallback = (url: string) => Promise<{ title: string; text: string } | null>;
export type ReadOptions = {
  scope: WebSearchScope;
  respectRobots: boolean;
  browserFallback?: BrowserFallback;
};
export type ProviderRate = {
  perSecond?: number;
  perMinute?: number;
  perHour?: number;
  minIntervalMs?: number;
  concurrent?: number;
  dailyBudget?: number;
};
export type ProviderHit = Omit<WebSearchResult, "sourceId" | "host" | "provider">;
export type ProviderAnswer = {
  outcome: WebProviderOutcome;
  remaining?: number;
  results: ProviderHit[];
  retryAfterMs?: number;
  engines?: WebProviderReport[];
};
export type ProviderOptions = { kind: WebQuestionKind; language: "es" | "en"; site?: string; since?: string };
export type WebSearchProvider = {
  id: WebProviderId;
  layer: "direct" | "engines";
  kinds: readonly WebQuestionKind[];
  rate: ProviderRate;
  capabilities: {
    search: true;
    domainFilter: boolean;
    dateFilter: boolean;
    languages: readonly string[];
    maxResults: number;
  };
  search: (
    ctx: Pick<Core, "env" | "bus">,
    query: string,
    options: ProviderOptions,
  ) => Promise<ProviderAnswer>;
};
export type SourcedHit = ProviderHit & { provider: WebProviderId };
export type SearchBatch = {
  query: string;
  alreadySearched?: boolean;
  results: WebSearchResult[];
  providers: WebProviderReport[];
};
