import {
  WEB_LIMITS,
  WEB_PROVIDER_LAYER,
  type WebProviderId,
  type WebQuestionKind,
  WebUrl,
} from "@ocw/contracts";
import { providerFetch } from "../http";
import { recordProviderLimit, takeProviderToken } from "../limits";
import { cleanText } from "../reader/sanitize";
import type { ProviderAnswer, ProviderHit, ProviderOptions, ProviderRate, WebSearchProvider } from "../types";
import { providerBaseUrl } from "./base-url";

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function plain(value: string): string {
  return cleanText(value.slice(0, 12_000))
    .replace(/<[^<>]*>/gu, "")
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/giu, (_, name: string) => {
      if (!name.startsWith("#")) return entities[name.toLowerCase()] ?? "";
      const n = Number.parseInt(name.slice(name[1] === "x" ? 2 : 1), name[1] === "x" ? 16 : 10);
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/\s+/gu, " ")
    .trim();
}
export function isoDate(date?: string | number): string | undefined {
  if (date === undefined) return undefined;
  const value = new Date(date);
  return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
}
export function answer(hits: ProviderHit[]): ProviderAnswer {
  const results = hits
    .filter((hit) => WebUrl.safeParse(hit.url).success)
    .slice(0, WEB_LIMITS.resultsPerQuery)
    .map((hit) => ({
      ...hit,
      title: plain(hit.title).slice(0, 500),
      snippet: plain(hit.snippet).slice(0, 1000),
    }));
  return { outcome: results.length ? "answered" : hits.length ? "error" : "empty", results };
}
export const malformed = (): ProviderAnswer => ({ outcome: "error", results: [] });

type RequestOptions = {
  language?: "es" | "en";
  accept?: string;
  method?: "GET" | "POST";
  params?: Record<string, string>;
};
type Client = (path: string, options?: RequestOptions) => Promise<string>;
class ProviderFailure extends Error {
  constructor(readonly answer: ProviderAnswer) {
    super(answer.outcome);
  }
}
export function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
export function defineProvider(
  id: WebProviderId,
  kinds: WebQuestionKind[],
  rate: ProviderRate,
  run: (request: Client, query: string, opts: ProviderOptions) => Promise<ProviderAnswer>,
  capabilities: Partial<WebSearchProvider["capabilities"]> = {},
): WebSearchProvider {
  return {
    id,
    kinds,
    rate,
    layer: WEB_PROVIDER_LAYER[id],
    capabilities: {
      search: true,
      domainFilter: false,
      dateFilter: false,
      languages: [],
      maxResults: WEB_LIMITS.resultsPerQuery,
      ...capabilities,
    },
    async search(ctx, query, opts) {
      if (
        ctx.env.OCW_WEB_RESEARCH === "off" ||
        (ctx.env.OCW_WEB_DIRECT_SOURCES === "off" && WEB_PROVIDER_LAYER[id] === "direct")
      )
        return { outcome: "off", results: [] };
      const request: Client = async (path, options = {}) => {
        const base = providerBaseUrl(ctx.env, id, options.language ?? opts.language);
        if (!base) throw new ProviderFailure({ outcome: "off", results: [] });
        const release = await takeProviderToken(ctx.bus.pub, id, rate);
        if (!release) throw new ProviderFailure({ outcome: "over_limit", results: [] });
        try {
          const params = new URLSearchParams(options.params).toString();
          const post = options.method === "POST";
          const url = `${base}${path}${params && !post ? `?${params}` : ""}`;
          const response = await providerFetch(ctx, url, {
            maxBytes: 1024 * 1024,
            timeoutMs: 8000,
            accept: options.accept ?? "application/json",
            body: post ? params : undefined,
            method: options.method,
            github: id === "github",
            searxng: id === "searxng",
          });
          if (!response.ok)
            throw new ProviderFailure({
              outcome: response.outcome,
              retryAfterMs: response.retryAfterMs,
              results: [],
            });
          return response.text;
        } finally {
          await release();
        }
      };
      try {
        const result = await run(request, query, opts);
        if (result.remaining !== undefined || result.retryAfterMs) {
          await recordProviderLimit(
            ctx.bus.pub,
            id,
            rate.dailyBudget ?? 0,
            result.remaining,
            result.retryAfterMs,
          );
        }
        return result;
      } catch (err) {
        return err instanceof ProviderFailure ? err.answer : malformed();
      }
    },
  };
}
