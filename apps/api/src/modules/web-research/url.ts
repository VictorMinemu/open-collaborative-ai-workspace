import { createHash } from "node:crypto";
import { WebUrl } from "@ocw/contracts";

/** A result identity. Never use the deduplication key as the request target or as evidence of authority. */
export function normalizeUrl(raw: string): string {
  const url = new URL(WebUrl.parse(raw));
  for (const name of new Set(url.searchParams.keys())) {
    if (/^(?:utm_.*|fbclid|gclid|mc_eid|ref_src)$/iu.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  const path = url.pathname === "/" ? "/" : url.pathname.replace(/\/$/u, "");
  return url.host.replace(/^www\./iu, "") + path + url.search;
}
export function urlHash(raw: string): string {
  return createHash("sha256").update(normalizeUrl(raw)).digest("hex");
}
export function originOnly(raw: string): string {
  return new URL(WebUrl.parse(raw)).origin;
}
export function upgradeToHttps(raw: string): string | null {
  const parsed = WebUrl.safeParse(raw);
  if (!parsed.success) return null;
  const url = new URL(parsed.data);
  url.protocol = "https:";
  url.hash = "";
  return url.href;
}
