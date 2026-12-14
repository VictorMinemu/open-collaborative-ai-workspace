import { readFileSync } from "node:fs";
import { WEB_LIMITS, type WebSearchInput, WebUrl } from "@ocw/contracts";
import { cleanText } from "./reader/sanitize";
import type { SourcedHit } from "./types";
import { normalizeUrl } from "./url";

const blocked = new Map<string, string[]>();
for (const line of readFileSync(new URL("./data/junk-domains.txt", import.meta.url), "utf8").split(
  /\r?\n/u,
)) {
  if (!line || line.startsWith("#")) continue;
  const [domain, ...rest] = line.split("/");
  if (domain)
    blocked.set(domain, [...(blocked.get(domain) ?? []), rest.length ? `/${rest.join("/")}/` : "/"]);
}

function junk(host: string, path: string): boolean {
  let name = host;
  while (name.includes(".")) {
    if (blocked.get(name)?.some((prefix) => path.startsWith(prefix))) return true;
    name = name.slice(name.indexOf(".") + 1);
  }
  return false;
}
export function mergeResults(
  items: readonly SourcedHit[],
  opts: Pick<WebSearchInput, "site" | "since"> = {},
): Array<SourcedHit & { host: string }> {
  const output: Array<SourcedHit & { host: string }> = [];
  const seen = new Set<string>(),
    counts = new Map<string, number>();
  const site = opts.site?.toLowerCase().replace(/^www\./u, "");
  for (const hit of items) {
    if (!WebUrl.safeParse(hit.url).success) continue;
    const u = new URL(hit.url);
    const host = u.hostname.replace(/^www\./u, "").replace(/\.$/u, "");
    if (!host || host.length > 253 || junk(host, u.pathname)) continue;
    if (site && host !== site && !host.endsWith(`.${site}`)) continue;
    if (opts.since && hit.publishedAt && hit.publishedAt.slice(0, 10) < opts.since) continue;
    const identity = normalizeUrl(hit.url);
    const count = counts.get(host) ?? 0;
    if (seen.has(identity) || count >= WEB_LIMITS.perDomain) continue;
    seen.add(identity);
    counts.set(host, count + 1);
    output.push({
      ...hit,
      host,
      title: cleanText(hit.title).slice(0, 500),
      snippet: cleanText(hit.snippet).slice(0, 1000),
    });
    if (output.length >= WEB_LIMITS.resultsPerQuery) break;
  }
  return output;
}
