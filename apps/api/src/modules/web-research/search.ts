import {
  AgentChannelWebSearchResponse,
  WEB_RESEARCH_REFUSAL_SENTENCES,
  type WebProviderId,
  type WebSearchResult,
} from "@ocw/contracts";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { lookupSearch, rememberSearch, searchCacheGet, searchCacheKey, searchCacheSet } from "./cache";
import { runChain } from "./chain";
import { classifyQuestion } from "./classify";
import { formatWebSearchBlock, searchStatus } from "./format";
import { cooldownUntil, dailyBudgetLeft, setCooldown } from "./limits";
import { providerBaseUrl } from "./providers/base-url";
import { providers } from "./providers/registry";
import { searchControls } from "./settings";
import { allocateSourceIds, scopedSources } from "./sources";
import { recordProviderOutcome } from "./stats";
import type { ProviderAnswer, ProviderOptions, SearchBatch, WebSearchInput, WebSearchOutput } from "./types";
import { urlHash } from "./url";

type Dependencies = Pick<Core, "db" | "bus" | "env">;
type Controls = Awaited<ReturnType<typeof searchControls>>;
export function requireWeb(core: Pick<Core, "env">) {
  if (core.env.OCW_WEB_RESEARCH === "off")
    throw new HttpError(403, "web_research_off", WEB_RESEARCH_REFUSAL_SENTENCES.web_research_off);
}

async function ask(
  core: Dependencies,
  orgId: string,
  id: WebProviderId,
  query: string,
  options: ProviderOptions,
): Promise<ProviderAnswer> {
  const redis = core.bus.pub;
  if (!providerBaseUrl(core.env, id)) return { outcome: "off", results: [] };
  const until = await cooldownUntil(redis, orgId, id);
  if (until) return { outcome: "resting", retryAfterMs: Math.max(0, until - Date.now()), results: [] };
  let answer: ProviderAnswer;
  try {
    answer = await providers[id].search(core, query, options);
  } catch {
    answer = { outcome: "error", results: [] };
  }
  await setCooldown(redis, orgId, id, answer.outcome, answer.retryAfterMs);
  await recordProviderOutcome(core, orgId, id, answer.outcome);
  for (const engine of answer.engines ?? []) {
    if (engine.engine) await recordProviderOutcome(core, orgId, id, engine.outcome, engine.engine);
  }
  return answer;
}

/** The manual evaluation and interactive searches use the same live provider chain. No source ids here. */
export async function liveSearch(
  core: Dependencies,
  orgId: string,
  controls: Controls,
  query: string,
  options: ProviderOptions & { placeHint?: boolean; interactive?: boolean },
) {
  requireWeb(core);
  const max = providers.openalex.rate.dailyBudget ?? 0;
  const lowOpenAlex =
    options.kind === "research" &&
    max > 0 &&
    (await dailyBudgetLeft(core.bus.pub, "openalex", max)) < max / 5;
  return runChain(
    {
      ...options,
      order: controls.order,
      disabled: controls.disabledProviders,
      directOff: core.env.OCW_WEB_DIRECT_SOURCES === "off",
      lowOpenAlex,
      invoke: (id) => ask(core, orgId, id, query, options),
    },
    options.kind,
  );
}
async function oneQuery(
  core: Dependencies,
  input: WebSearchInput,
  controls: Controls,
  query: string,
  key: string,
  options: ProviderOptions & { placeHint: boolean; interactive?: boolean },
): Promise<SearchBatch> {
  const { orgId, scope } = input;
  const redis = core.bus.pub;
  const [previous, cached] = await Promise.all([
    lookupSearch(redis, orgId, scope, key),
    searchCacheGet(redis, key),
  ]);
  if (previous) {
    const rows = await core.db.withTenant({ organizationId: orgId }, (tx) =>
      scopedSources(tx, scope, previous.ids),
    );
    const byHash = new Map(cached?.results.map((hit) => [urlHash(hit.url), hit]));
    const results: WebSearchResult[] = rows.flatMap((row) => {
      const hit = byHash.get(row.urlHash);
      const provider =
        hit?.provider ??
        (row.provider === "direct"
          ? previous.providers.find((p) => p.outcome === "answered")?.provider
          : row.provider);
      if (!provider) return [];
      return [
        {
          sourceId: `S${row.n}`,
          url: row.url,
          title: row.title,
          host: row.host,
          provider,
          publishedAt: hit?.publishedAt,
          snippet: hit?.snippet ?? "",
        },
      ];
    });
    return { query, alreadySearched: true, results, providers: previous.providers };
  }
  const batch = cached ?? (await liveSearch(core, orgId, controls, query, options));
  if (!cached) await searchCacheSet(redis, key, batch);
  const sources = await core.db.withTenant({ organizationId: orgId }, (tx) =>
    allocateSourceIds(tx, scope, batch.results),
  );
  const results = sources.flatMap((source, i) => {
    const hit = batch.results[i];
    return hit ? [{ ...hit, url: source.url, sourceId: `S${source.n}` }] : [];
  });
  await rememberSearch(
    redis,
    orgId,
    scope,
    key,
    query,
    results.map((r) => r.sourceId),
    batch.providers,
  );
  return { query, results, providers: batch.providers };
}

export async function runWebSearch(core: Dependencies, input: WebSearchInput): Promise<WebSearchOutput> {
  requireWeb(core);
  const controls = await core.db.withTenant({ organizationId: input.orgId }, searchControls);
  const calls = new Map<string, Promise<SearchBatch>>();
  const batches = await Promise.all(
    input.queries.map((query) => {
      const { kind, lang, placeHint } = classifyQuestion(query, input.kind, input.language);
      const options = {
        kind,
        language: lang,
        site: input.site,
        since: input.since,
        placeHint,
        interactive: input.interactive,
      };
      const key = searchCacheKey(input.orgId, query, {
        ...options,
        version: controls.version,
        directOff: core.env.OCW_WEB_DIRECT_SOURCES === "off",
        hasEngine: !!providerBaseUrl(core.env, "searxng"),
      });
      const started = calls.get(key);
      if (started) return started.then((batch) => ({ ...batch, query, alreadySearched: true }));
      const call = oneQuery(core, input, controls, query, key, options);
      calls.set(key, call);
      return call;
    }),
  );
  const unique = new Map(batches.flatMap((b) => b.results).map((hit) => [hit.sourceId, hit]));
  return AgentChannelWebSearchResponse.parse({
    status: searchStatus(batches),
    block: formatWebSearchBlock(batches, input.timeZone),
    results: [...unique.values()],
    providers: batches.flatMap((b) => b.providers),
  });
}
