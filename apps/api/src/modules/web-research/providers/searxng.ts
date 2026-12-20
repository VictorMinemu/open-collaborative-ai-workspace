import type { WebProviderOutcome, WebProviderReport } from "@ocw/contracts";
import { z } from "zod";
import type { ProviderAnswer } from "../types";
import { answer, defineProvider, isoDate, json, malformed } from "./adapter";

const engine = z.string().min(1).max(100);
const response = z.object({
  results: z.array(
    z.object({
      url: z.string(),
      title: z.string().default(""),
      content: z.string().nullish(),
      engine: engine.optional(),
      engines: z.array(engine).optional(),
      publishedDate: z.string().nullish(),
    }),
  ),
  unresponsive_engines: z.array(z.tuple([engine, z.string()])).default([]),
});
export function parseSearxng(data: unknown): ProviderAnswer {
  const parsed = response.safeParse(data);
  if (!parsed.success) return malformed();
  const result = answer(
    parsed.data.results.map((hit) => ({
      url: hit.url,
      title: hit.title,
      snippet: hit.content ?? "",
      publishedAt: isoDate(hit.publishedDate ?? undefined),
    })),
  );
  const engines = new Map<string, WebProviderOutcome>();
  for (const hit of parsed.data.results)
    for (const name of hit.engines ?? (hit.engine ? [hit.engine] : [])) engines.set(name, "answered");
  for (const [name, why] of parsed.data.unresponsive_engines) {
    const outcome = /captcha|blocked|denied|\b429\b|too many requests|access forbidden|rate limit/iu.test(why)
      ? "blocked"
      : /time.?out|timed out/iu.test(why)
        ? "timeout"
        : "error";
    engines.set(name, outcome);
  }
  const reports: WebProviderReport[] = [...engines]
    .slice(0, 30)
    .map(([name, outcome]) => ({ provider: "searxng", engine: name, outcome }));
  if (!result.results.length && reports.length)
    result.outcome = reports.some((p) => p.outcome === "error")
      ? "error"
      : reports.some((p) => p.outcome === "blocked")
        ? "blocked"
        : "timeout";
  return { ...result, engines: reports };
}
export const searxngProvider = defineProvider(
  "searxng",
  ["general", "news", "code", "legal_es", "research", "quick_fact"],
  { perSecond: 10 },
  async (request, q, opts) =>
    parseSearxng(
      json(
        await request("/search", {
          params: {
            q: opts.site ? `site:${opts.site} ${q}` : q,
            format: "json",
            language: opts.language,
            categories: opts.kind === "news" ? "news" : "general",
          },
        }),
      ),
    ),
  { domainFilter: true },
);
