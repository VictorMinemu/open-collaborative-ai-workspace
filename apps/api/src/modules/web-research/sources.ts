import {
  SourceId,
  WEB_RESEARCH_REFUSAL_SENTENCES,
  type WebProviderId,
  type WebReadOutcome,
  WebUrl,
} from "@ocw/contracts";
import { webPageCache as cache, type Tx, tenantOf, webSources as w } from "@ocw/db";
import { and, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { cleanText } from "./reader/sanitize";
import { recordSourceHit } from "./stats";
import type { WebSearchScope } from "./types";
import { urlHash } from "./url";

export type Source = typeof w.$inferSelect;
type SourceInput = { url: string; title: string; provider: WebProviderId | "direct" };
function scoped(tx: Tx, scope: WebSearchScope) {
  return and(
    eq(w.organizationId, tenantOf(tx).organizationId),
    eq(w.scopeKind, scope.kind),
    eq(w.scopeKey, scope.key),
  );
}
function unavailable(): never {
  throw new HttpError(404, "unknown_source", WEB_RESEARCH_REFUSAL_SENTENCES.unknown_source);
}
function invalid(): never {
  throw new HttpError(422, "invalid_target", WEB_RESEARCH_REFUSAL_SENTENCES.invalid_target);
}

/** Serialize only allocation within one scope. No external or model calls under this transaction lock. */
export async function allocateSourceIds(
  tx: Tx,
  scope: WebSearchScope,
  items: readonly SourceInput[],
): Promise<Source[]> {
  if (!items.length) return [];
  const organizationId = tenantOf(tx).organizationId;
  const lock = `web-source:${organizationId}:${scope.kind}:${scope.key}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`);
  const hashes = items.map((i) => urlHash(i.url));
  const existing = await tx
    .select()
    .from(w)
    .where(and(scoped(tx, scope), inArray(w.urlHash, hashes)));
  const byHash = new Map(existing.map((row) => [row.urlHash, row]));
  const pending = new Map<string, SourceInput>();
  for (const item of items) {
    const hash = urlHash(item.url);
    if (!byHash.has(hash) && !pending.has(hash)) pending.set(hash, item);
  }
  if (pending.size) {
    const [top] = await tx
      .select({ n: sql<number>`coalesce(max(${w.n}),0)::int` })
      .from(w)
      .where(scoped(tx, scope));
    let n = top?.n ?? 0;
    const values = [...pending].map(([hash, item]) => ({
      organizationId,
      scopeKey: scope.key,
      scopeKind: scope.kind,
      n: ++n,
      url: item.url,
      urlHash: hash,
      title: cleanText(item.title).slice(0, 500),
      host: new URL(item.url).hostname.replace(/^www\./u, ""),
      provider: item.provider,
    }));
    for (const row of await tx.insert(w).values(values).returning()) byHash.set(row.urlHash, row);
  }
  return hashes.map((hash) => byHash.get(hash) ?? unavailable());
}

export async function scopedSources(
  tx: Tx,
  scope: WebSearchScope,
  ids: readonly string[],
): Promise<Source[]> {
  if (!ids.length) return [];
  const numbers = ids.map((id) => (SourceId.safeParse(id).success ? Number(id.slice(1)) : unavailable()));
  const sourceRows = await tx
    .select()
    .from(w)
    .where(and(scoped(tx, scope), inArray(w.n, numbers)));
  const rows = new Map(sourceRows.map((s) => [s.n, s]));
  return numbers.map((n) => rows.get(n) ?? unavailable());
}

/** Resolve all ids before minting any supplied URLs. A guessed forward reference cannot become valid. */
export async function resolveSourceTargets(
  tx: Tx,
  scope: WebSearchScope,
  targets: readonly string[],
): Promise<Source[]> {
  const ids = targets.filter((t) => SourceId.safeParse(t).success);
  const sources = await scopedSources(tx, scope, ids);
  const known = new Map(sources.map((s) => [`S${s.n}`, s]));
  const urls = targets
    .filter((t) => !known.has(t))
    .map((url) => {
      if (!WebUrl.safeParse(url).success) invalid();
      return { url, provider: "direct" as const, title: new URL(url).hostname };
    });
  const allocated = await allocateSourceIds(tx, scope, urls);
  const byHash = new Map(allocated.map((s) => [s.urlHash, s]));
  return targets.map((target) => known.get(target) ?? byHash.get(urlHash(target)) ?? unavailable());
}

export async function markSourceRead(
  tx: Tx,
  scope: WebSearchScope,
  n: number,
  outcome: WebReadOutcome,
  title?: string,
) {
  // Preserve evidence of a successful read if a later refresh fails.
  const [row] = await tx
    .update(w)
    .set({ readOutcome: outcome, ...(title ? { title: cleanText(title).slice(0, 500) } : {}) })
    .where(
      and(
        scoped(tx, scope),
        eq(w.n, n),
        or(isNull(w.readOutcome), notInArray(w.readOutcome, ["read", "archived"])),
      ),
    )
    .returning({ provider: w.provider });
  if (row && (outcome === "read" || outcome === "archived")) await recordSourceHit(tx, row.provider, "read");
}
/** No quote can be checked merely by knowing a URL that another task or tenant read. */
export async function researchEvidence(
  tx: Tx,
  taskId: string,
  options: { n?: number; includeText?: boolean } = {},
) {
  return tx
    .select({
      id: w.id,
      n: w.n,
      url: w.url,
      title: w.title,
      host: w.host,
      archivedAt: cache.archivedAt,
      text: options.includeText ? cache.text : sql<string | null>`null`,
    })
    .from(w)
    .leftJoin(
      cache,
      and(
        eq(w.organizationId, cache.organizationId),
        eq(w.urlHash, cache.urlHash),
        inArray(w.readOutcome, ["read", "archived"]),
        sql`${cache.expiresAt} > now()`,
      ),
    )
    .where(
      and(
        scoped(tx, { kind: "task", key: taskId }),
        options.n !== undefined ? eq(w.n, options.n) : undefined,
      ),
    )
    .orderBy(w.n)
    .limit(240);
}

export async function markSourcesCited(tx: Tx, scope: WebSearchScope, ns: readonly number[]) {
  if (!ns.length) return;
  const sources = await tx
    .update(w)
    .set({ cited: true })
    .where(and(scoped(tx, scope), eq(w.cited, false), inArray(w.n, [...ns])))
    .returning({ provider: w.provider });
  const counts = new Map<Source["provider"], number>();
  for (const source of sources) counts.set(source.provider, (counts.get(source.provider) ?? 0) + 1);
  for (const [provider, n] of [...counts].sort(([a], [b]) => a.localeCompare(b)))
    await recordSourceHit(tx, provider, "cited", n);
}
