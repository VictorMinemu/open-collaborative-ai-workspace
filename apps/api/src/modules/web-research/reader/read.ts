import { AgentChannelWebReadResponse, SourceId, type WebReadOutcome, type WebReadPage } from "@ocw/contracts";
import type { Core } from "../../../core";
import { createRerankClient, rerankTexts } from "../../../lib/rerank";
import { lastQuery, readHistory, rememberRead } from "../cache";
import { requireWeb } from "../search";
import { markSourceRead, resolveSourceTargets, type Source, scopedSources } from "../sources";
import type { ReadOptions, WebReadInput, WebReadOutput } from "../types";
import { boundedText, extractPage } from "./extract";
import { fetchPage, transportUrl } from "./fetch";
import { type CachedPage, pageCacheGet, pageCacheSet } from "./page-cache";
import { robotsAllows } from "./robots";
import { cleanText, untrustedWebBlock } from "./sanitize";
import { type RankedPage, selectPassages } from "./select";
import { readSpecial, specialRoute } from "./special";
import { waybackFallback } from "./wayback";

type Dependencies = Pick<Core, "env" | "db" | "bus">;
type Page = RankedPage & { outcome: WebReadOutcome; archivedAt?: string; cacheable: boolean };
type Check = (url: string) => Promise<boolean>;
function sourcePage(source: Source, outcome: WebReadOutcome) {
  return {
    sourceId: `S${source.n}`,
    host: source.host,
    title: source.title,
    text: "",
    outcome,
    cacheable: false,
  };
}
async function loadPage(
  core: Dependencies,
  organizationId: string,
  source: Source,
  opts: ReadOptions,
  cacheOnly = false,
): Promise<Page> {
  const refuse = (outcome: WebReadOutcome): Page => sourcePage(source, outcome);
  const url = transportUrl(core.env, source.url);
  if (!url) return refuse("failed");
  const allowed: Check | undefined = opts.respectRobots
    ? (target) => robotsAllows(core, organizationId, target)
    : undefined;
  // The history comes from GitHub's public API, never from the page robots.txt refuses. The page itself stays refused.
  const history = specialRoute(url)?.kind === "commits";
  const pageAllowed = !allowed || (await allowed(url));
  if (!pageAllowed && !history) return refuse("disallowed_by_robots");
  const cached = await core.db.withTenant({ organizationId }, (tx) => pageCacheGet(tx, source.url));
  // A daily review must see today's commits, so a new read never answers from a kept history.
  if (cached && (!history || cacheOnly)) {
    if (allowed && cached.finalUrl !== url && !(await allowed(cached.finalUrl)))
      return refuse("disallowed_by_robots");
    return {
      ...sourcePage(source, cached.outcome),
      text: cached.text,
      title: cached.title,
      host: cached.host,
      archivedAt: cached.archivedAt ? new Date(cached.archivedAt).toISOString() : undefined,
      cacheable: true,
    };
  }
  if (cacheOnly) return refuse("failed");
  async function save(page: Omit<CachedPage, "url" | "host">): Promise<Page> {
    if (!page.text.trim()) return refuse("failed");
    const host = new URL(page.finalUrl).hostname.replace(/^www\./u, "");
    const saved = await core.db.withTenant({ organizationId }, (tx) =>
      pageCacheSet(tx, {
        ...page,
        url: source.url,
        host,
        title: page.title || source.title,
      }),
    );
    return {
      ...sourcePage(source, saved.outcome),
      text: saved.text,
      title: saved.title,
      host: saved.host,
      archivedAt: saved.archivedAt ?? undefined,
      cacheable: true,
    };
  }
  if (specialRoute(url)) {
    const special = await readSpecial(core, url);
    if (special) return save({ ...special, finalUrl: url, outcome: "read" });
  }
  if (!pageAllowed) return refuse("disallowed_by_robots");
  // Keep the submitted scheme so the transport can distinguish a failed HTTPS upgrade.
  const response = await fetchPage(core, source.url, {
    allowed: allowed ? (next) => (next === url ? Promise.resolve(true) : allowed(next)) : undefined,
  });
  if (!response.ok) {
    if (response.code === "blocked" && response.blockedUrl) {
      const archived = await waybackFallback(core, response.blockedUrl, allowed);
      if (archived) return save({ ...archived, finalUrl: response.blockedUrl, outcome: "archived" });
    }
    return refuse(response.code === "invalid_target" ? "failed" : response.code);
  }
  const { finalUrl, contentType } = response;
  const page = await extractPage(response.bytes, contentType, finalUrl);
  if (!page.ok) return refuse(page.code);
  if (page.text.length < 500 && page.looksDynamic) {
    // A browser snapshot belongs only to the requesting turn. Never put one in the shared page cache.
    const snapshot = await opts.browserFallback?.(finalUrl).catch(() => null);
    if (!snapshot?.text.trim()) return refuse("needs_browser");
    return {
      ...sourcePage(source, "read"),
      host: new URL(finalUrl).hostname,
      title: cleanText(snapshot.title || source.title).slice(0, 500),
      text: boundedText(snapshot.text),
    };
  }
  return save({ title: page.title, text: page.text, contentType, finalUrl, outcome: "read" });
}
function description(page: Page) {
  const archive = page.archivedAt ? ` (archived copy of ${page.archivedAt.slice(0, 10)})` : "";
  return `[${page.sourceId}] ${page.host} ${page.outcome}${archive}`;
}

export async function readWebTargets(
  core: Dependencies,
  input: WebReadInput,
  opts: ReadOptions,
): Promise<WebReadOutput> {
  requireWeb(core);
  const { orgId: organizationId, targets, question } = input;
  const { scope } = opts;
  const redis = core.bus.pub;
  const resolved = await core.db.withTenant({ organizationId }, (tx) =>
    resolveSourceTargets(tx, scope, targets),
  );
  const sources = [...new Map(resolved.map((row) => [row.n, row])).values()];
  const pages = await Promise.all(
    sources.map(async (source) => {
      const page = await loadPage(core, organizationId, source, opts);
      await core.db.withTenant({ organizationId }, (tx) =>
        markSourceRead(tx, scope, source.n, page.outcome, page.title),
      );
      return page;
    }),
  );
  const singleUrl = targets.length === 1 && !SourceId.safeParse(targets[0]).success;
  const previousQuery =
    question || singleUrl ? undefined : ((await lastQuery(redis, organizationId, scope)) ?? undefined);
  const topic = question ?? previousQuery ?? "";
  const seen = new Set(pages.map((p) => p.sourceId));
  const ranked = pages.filter((p) => p.text);
  if (topic && ranked.length) {
    const ids = (await readHistory(redis, organizationId, scope, topic)).filter((id) => !seen.has(id));
    const history = await core.db.withTenant({ organizationId }, (tx) => scopedSources(tx, scope, ids));
    // Re-rank only prior reads still in this scope's cache. Never refetch a page from an old call.
    for (const source of history) {
      const old = await loadPage(core, organizationId, source, opts, true);
      if (old.text) ranked.push(old);
    }
    await rememberRead(
      redis,
      organizationId,
      scope,
      topic,
      pages.filter((p) => p.cacheable).map((p) => p.sourceId),
    );
  }
  const client = createRerankClient(core.env);
  const { items, morePassages } = await selectPassages(ranked, {
    question,
    lastQuery: previousQuery,
    singleUrl,
    rerank: client ? (q, texts) => rerankTexts(client, q, texts) : undefined,
  });
  const results: WebReadPage[] = pages.map(({ sourceId, host, title, outcome, archivedAt }) => ({
    sourceId,
    host,
    title,
    outcome,
    archivedAt,
    passages: items.filter((p) => p.sourceId === sourceId).length,
  }));
  const byId = new Map(ranked.map((page) => [page.sourceId, page]));
  const lines = pages
    .filter((p) => !items.some((item) => item.sourceId === p.sourceId))
    .map((p) => `${description(p)}\n${untrustedWebBlock(p.host, p.title)}`);
  for (const item of items) {
    const page = byId.get(item.sourceId);
    if (page)
      lines.push(
        description(page) +
          "\n" +
          untrustedWebBlock(page.host, [item.title, item.section, item.text].filter(Boolean).join("\n")),
      );
  }
  lines.push(`${morePassages} more passages not shown`);
  return AgentChannelWebReadResponse.parse({ block: lines.join("\n\n"), pages: results, morePassages });
}
