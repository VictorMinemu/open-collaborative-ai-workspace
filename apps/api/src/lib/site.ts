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

/**
 * Whether a session kept for `site`, with the identity provider hosts it is linked to, signs the page at `host` in. A
 * provider's cookies are usually for its whole domain (`accounts.google.com` signs in `mail.google.com` too), so an act
 * anywhere under it is an act with the person's account.
 */
export const sessionCovers = (site: string, linkedHosts: readonly string[], host: string): boolean =>
  inSite(site, host) || linkedHosts.some((h) => inSite(siteOf(h), host));

/** Whether `host` belongs to the saved `site`: that host, or one under a registrable domain. */
export function inSite(site: string, host: string): boolean {
  const s = site.toLowerCase();
  const h = host.toLowerCase();
  return h === s || (h.endsWith(`.${s}`) && !h.includes(":") && coversSubdomains(s));
}

/**
 * Whether `text` names an address of another site than `site`: a link or a bare domain, however it is spelled. Used on
 * words a model wrote for a card that asks for a password (ADR-0188): the card's own address is the platform's, and
 * nothing next to it may read like another one. An e-mail address is somebody's, not a place.
 */
export function namesAnotherSite(text: string, site: string): boolean {
  const words = text.normalize("NFKC").replace(/[\u3002\uff61]/g, ".");
  for (const m of words.matchAll(
    /(@?)((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]+)/gu,
  )) {
    const host = (m[2] ?? "").toLowerCase();
    if (m[1] || words[(m.index ?? 0) + m[0].length] === "@") continue;
    const { domain, isIcann, isPrivate, isIp } = parse(host, { allowPrivateDomains: true });
    if ((isIp || (domain && (isIcann || isPrivate))) && !inSite(site, host)) return true;
  }
  return false;
}
