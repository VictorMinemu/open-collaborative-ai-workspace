import { createHash } from "node:crypto";
import {
  SourceId,
  WEB_LIMITS,
  WebProviderReport,
  type WebQuestionKind,
  WebSearchResult,
} from "@ocw/contracts";
import { z } from "zod";
import type { RedisClient } from "../../lib/redis";
import type { ChainResult } from "./chain";
import { normalizeQuery } from "./text";
import type { WebSearchScope } from "./types";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const scoped = (orgId: string, scope: WebSearchScope) => `web:scope:${orgId}:${scope.kind}:${scope.key}`;
const reports = z.array(WebProviderReport).max(80);
const cached = z.object({
  results: z.array(WebSearchResult.omit({ sourceId: true })).max(WEB_LIMITS.resultsPerQuery),
  providers: reports,
});
const marker = z.strictObject({ ids: z.array(SourceId).max(WEB_LIMITS.resultsPerQuery), providers: reports });
type SearchKeyOptions = {
  kind: WebQuestionKind;
  language: string;
  site?: string;
  since?: string;
  version: number;
  directOff?: boolean;
  interactive?: boolean;
  hasEngine?: boolean;
};

export function searchCacheKey(orgId: string, query: string, opts: SearchKeyOptions): string {
  const hash = digest([
    normalizeQuery(query),
    opts.kind,
    opts.language,
    opts.site?.toLowerCase(),
    opts.since,
    opts.version,
    Boolean(opts.directOff),
    Boolean(opts.interactive),
    Boolean(opts.hasEngine),
  ]);
  return `web:results:${orgId}:${hash}`;
}
async function readCache<T>(redis: RedisClient, key: string, schema: z.ZodType<T>): Promise<T | null> {
  const raw = await redis.get(key);
  if (!raw) return null;
  try {
    return schema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}
export function searchCacheGet(redis: RedisClient, key: string) {
  return readCache(redis, key, cached);
}
export async function searchCacheSet(redis: RedisClient, key: string, result: ChainResult) {
  // Empty answers are cacheable. A temporary block or error must not outlive its cooldown.
  if (!result.results.length && !result.providers.some((p) => p.outcome === "empty")) return;
  await redis.set(key, JSON.stringify(cached.parse(result)), { EX: WEB_LIMITS.searchCacheSeconds });
}

// A deep task may last fifteen minutes, longer than the provider's ten-minute snippet lease.
// Retain just ids and outcomes to avoid calling the provider again. Never extend a result's TTL on read.
export async function rememberSearch(
  redis: RedisClient,
  orgId: string,
  scope: WebSearchScope,
  key: string,
  query: string,
  ids: string[],
  providers: WebProviderReport[],
) {
  const base = scoped(orgId, scope);
  await redis
    .multi()
    .set(`${base}:seen:${digest(key)}`, JSON.stringify(marker.parse({ ids, providers })), {
      EX: scope.kind === "task" ? 900 : 600,
    })
    .set(`${base}:last`, query, { EX: WEB_LIMITS.searchCacheSeconds })
    .exec();
}
export function lookupSearch(redis: RedisClient, orgId: string, scope: WebSearchScope, key: string) {
  return readCache(redis, `${scoped(orgId, scope)}:seen:${digest(key)}`, marker);
}
export function lastQuery(redis: RedisClient, orgId: string, scope: WebSearchScope) {
  return redis.get(`${scoped(orgId, scope)}:last`);
}

const readsKey = (orgId: string, scope: WebSearchScope, question: string) =>
  `${scoped(orgId, scope)}:read:${digest(normalizeQuery(question))}`;
export async function rememberRead(
  redis: RedisClient,
  orgId: string,
  scope: WebSearchScope,
  question: string,
  ids: string[],
) {
  if (!ids.length || !question) return;
  const key = readsKey(orgId, scope, question);
  await redis
    .multi()
    .sAdd(
      key,
      ids.map((id) => SourceId.parse(id)),
    )
    .expire(key, scope.kind === "task" ? 900 : 600)
    .exec();
}
export async function readHistory(
  redis: RedisClient,
  orgId: string,
  scope: WebSearchScope,
  question: string,
) {
  if (!question) return [];
  const ids = await redis.sMembers(readsKey(orgId, scope, question));
  return ids
    .filter((id) => SourceId.safeParse(id).success)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .slice(-40);
}
