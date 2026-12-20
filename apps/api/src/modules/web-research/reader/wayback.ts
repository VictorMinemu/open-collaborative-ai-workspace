import { z } from "zod";
import type { Core } from "../../../core";
import { providerFetch } from "../http";
import { takeProviderToken } from "../limits";
import { json } from "../providers/adapter";
import { providerBaseUrl } from "../providers/base-url";
import { extractPage } from "./extract";
import { fetchPage } from "./fetch";
import type { SpecialPage } from "./special";

const availability = z.object({
  archived_snapshots: z.object({
    closest: z.object({
      available: z.literal(true),
      timestamp: z.string().regex(/^\d{14}$/u),
      status: z.coerce.string().regex(/^2\d\d$/u),
    }),
  }),
});
/** Reject dates that Date would silently normalize, e.g. February 30 or 24:00. */
export function archiveDate(value: unknown): Date | null {
  const parsed = availability.safeParse(value);
  if (!parsed.success) return null;
  const ts = parsed.data.archived_snapshots.closest.timestamp;
  const instant = ts.replace(/^(....)(..)(..)(..)(..)(..)$/u, "$1-$2-$3T$4:$5:$6.000Z");
  const date = new Date(instant);
  return Number.isFinite(date.getTime()) && date.toISOString() === instant ? date : null;
}

/** Only for a public page egress already reached. Use the date alone from the archive reply.
 * Never send a signed or query-bearing URL to a secondary service or take a fetch target from its JSON. */
export async function waybackFallback(
  core: Pick<Core, "env" | "bus">,
  url: string,
  allowed?: (url: string) => Promise<boolean>,
): Promise<(SpecialPage & { archivedAt: Date }) | null> {
  const target = URL.parse(url);
  if (
    !target ||
    target.search ||
    target.username ||
    target.password ||
    target.hash ||
    core.env.OCW_WEB_RESEARCH === "off"
  )
    return null;
  const base = providerBaseUrl(core.env, "wayback");
  const release = await takeProviderToken(core.bus.pub, "wayback", { perSecond: 3, concurrent: 2 });
  if (!release) return null;
  try {
    const params = new URLSearchParams({
      url,
      timestamp: new Date().toISOString().slice(0, 10).replaceAll("-", ""),
    });
    const result = await providerFetch(core, `${base}/wayback/available?${params}`, {
      maxBytes: 64_000,
      timeoutMs: 6000,
      accept: "application/json",
    });
    if (!result.ok) return null;
    const archivedAt = archiveDate(json(result.text));
    if (!archivedAt) return null;
    const ts = archivedAt.toISOString().slice(0, 19).replace(/\D/gu, "");
    const snapshots = base === "https://archive.org" ? "https://web.archive.org" : base;
    const raw = await fetchPage(core, `${snapshots}/web/${ts}id_/${url}`, {
      allowed: async (u) =>
        new URL(u).origin === new URL(snapshots).origin && (!allowed || (await allowed(u))),
    });
    if (!raw.ok) return null;
    const page = await extractPage(raw.bytes, raw.contentType, url);
    if (!page.ok || !page.text.trim()) return null;
    return { text: page.text, title: page.title, contentType: raw.contentType, archivedAt };
  } finally {
    await release();
  }
}
