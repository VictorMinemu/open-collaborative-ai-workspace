/**
 * 07.41-15 review (D, F): the catalog rules every connect path shares, pure so the find station, the tap and the install
 * transaction decide the same way.
 *
 * An ADMIN's decision restricts: a server an admin added (`install_origin = 'admin'`), or a member's install an admin
 * has since re-scoped, that the asker may not use holds its address and its name for everyone it is not open to. A
 * MEMBER's personal install (`install_origin = 'member'` and still audience user{created_by}) restricts nobody: another
 * member who asks for the same service gets their own member-scoped server (`installForAsker`), never the first one's.
 */

/** One catalog server as the rules read it, for one asker. */
export interface CatalogRuleRow {
  name: string;
  /** The asker may use it (audience, enabled, proxied). */
  usable: boolean;
  /** A member's personal install (origin `member`, audience exactly its creator): never an admin's decision. */
  memberInstalled: boolean;
}

/** NFKC, lowercase, whitespace collapsed (symbols, bidi and zero-width characters kept). */
function serviceKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/** Accent-free lowercase words (letters and digits): "Foo-Bar", "FOO_BAR" and "Fóo Bar" are all "foo bar". */
function wordsKey(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0)
    .join(" ");
}

/** True when `a` and `b` name the same service under either comparison (an empty key never matches). */
export function sameServiceName(a: string, b: string): boolean {
  const ka = serviceKey(a);
  if (ka.length > 0 && ka === serviceKey(b)) return true;
  const wa = wordsKey(a);
  return wa.length > 0 && wa === wordsKey(b);
}

/**
 * True when an admin's decision restricts one of `names` for this asker: a server the asker may not use, that is not a
 * member's personal install, has that name (exactly after NFKC, case and spaces, or word for word without symbols and
 * accents). The first run, the tap and the install transaction all call this.
 */
export function nameRestricted(rows: readonly CatalogRuleRow[], names: readonly string[]): boolean {
  return rows.some((r) => !r.usable && !r.memberInstalled && names.some((n) => sameServiceName(r.name, n)));
}

/**
 * A member's personal install: origin `member` and an audience of exactly one user, its creator. Anything else (an
 * admin's server, or a member's install an admin re-scoped) is an admin's decision.
 */
export function isMemberPersonalInstall(
  server: { installOrigin: string; createdBy: string | null },
  audience: ReadonlyArray<{ kind: string; targetId: string }>,
): boolean {
  return (
    server.installOrigin === "member" &&
    server.createdBy !== null &&
    audience.length === 1 &&
    audience[0]?.kind === "user" &&
    audience[0].targetId === server.createdBy
  );
}
