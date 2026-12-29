import { parse } from "tldts";

/**
 * The site of a bot's browser (ADR-0152): a registrable domain with every host under it (`app.example.com` and
 * `id.example.com` are `example.com`), by the public suffix list with its private section, so two customers of a shared
 * host (`a.github.io`, `b.github.io`) are two sites. An address without a registrable domain (an IP, `localhost`, a
 * shared suffix itself) and a host on its own port are that exact host only. Pure.
 *
 * The Work Zone browser keeps its exact-host rule (`siteKeyOf`).
 */
export function siteOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.includes(":")) return h;
  const { domain, isIp } = parse(h, { allowPrivateDomains: true });
  return isIp || !domain ? h : domain;
}

/** Whether a saved site covers the hosts under it: only a registrable domain does. */
export const coversSubdomains = (site: string): boolean =>
  !site.includes(":") && siteOf(site) === site && siteOf(`x.${site}`) === site;

/** Whether `host` belongs to the saved `site`: that host, or one under a registrable domain. */
export function inSite(site: string, host: string): boolean {
  const s = site.toLowerCase();
  const h = host.toLowerCase();
  return h === s || (h.endsWith(`.${s}`) && !h.includes(":") && coversSubdomains(s));
}
