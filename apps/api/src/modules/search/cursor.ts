import { createHash } from "node:crypto";
import { badRequest } from "../../lib/errors";
import type { SearchInput } from "./hybrid";

type Page = Pick<SearchInput, "q" | "filters" | "cursor"> & { section: string };

function fingerprint({ q, filters, section }: Page) {
  return createHash("sha256")
    .update(JSON.stringify([section, q, filters?.after, filters?.before, filters?.from, filters?.in]))
    .digest("base64url")
    .slice(0, 20);
}
/** The cursor contains no query text, permissions or source ids. Every page re-runs the access checks. */
export function nextPage(page: Page, offset: number) {
  return `${fingerprint(page)}.${offset}`;
}
export function pageOffset(page: Page): number {
  if (page.cursor === undefined) return 0;
  const [hash, offset, extra] = page.cursor.split(".");
  if (extra !== undefined || hash !== fingerprint(page) || !offset || !/^[1-9][0-9]{0,8}$/u.test(offset))
    throw badRequest("Invalid cursor", "invalid_cursor");
  return Number(offset);
}
