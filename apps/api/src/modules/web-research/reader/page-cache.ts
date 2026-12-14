import { WEB_LIMITS } from "@ocw/contracts";
import { type Tx, tenantOf, webPageCache as w } from "@ocw/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { urlHash } from "../url";
import { boundedText } from "./extract";
import { cleanText } from "./sanitize";

export function pageTtlFor(host: string) {
  const domain = host.toLowerCase().replace(/\.$/u, "");
  return domain === "developer.mozilla.org" ||
    domain.startsWith("docs.") ||
    domain.endsWith(".readthedocs.io") ||
    [
      "nodejs.org",
      "www.postgresql.org",
      "learn.microsoft.com",
      "developer.apple.com",
      "developer.android.com",
    ].includes(domain)
    ? WEB_LIMITS.docsTtlDays
    : WEB_LIMITS.pageTtlDays;
}
export async function pageCacheGet(tx: Tx, url: string) {
  const [row] = await tx
    .select()
    .from(w)
    .where(
      and(
        eq(w.organizationId, tenantOf(tx).organizationId),
        eq(w.urlHash, urlHash(url)),
        gt(w.expiresAt, sql`now()`),
      ),
    );
  return row ?? null;
}
export type CachedPage = Pick<
  typeof w.$inferSelect,
  "finalUrl" | "host" | "title" | "text" | "contentType" | "outcome"
> & { url: string; archivedAt?: Date | null };
export async function pageCacheSet(tx: Tx, page: CachedPage) {
  const now = new Date();
  const fields = {
    finalUrl: page.finalUrl,
    host: page.host,
    title: cleanText(page.title).slice(0, 500),
    text: boundedText(page.text),
    contentType: page.contentType,
    outcome: page.outcome,
    archivedAt: page.archivedAt?.toISOString() ?? null,
    fetchedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 86400000 * pageTtlFor(page.host)).toISOString(),
  };
  await tx
    .insert(w)
    .values({ organizationId: tenantOf(tx).organizationId, urlHash: urlHash(page.url), ...fields })
    .onConflictDoUpdate({ target: [w.organizationId, w.urlHash], set: fields });
  return fields;
}
