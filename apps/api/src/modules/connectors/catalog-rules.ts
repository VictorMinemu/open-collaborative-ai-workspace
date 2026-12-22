import { CONNECTOR_PROXY_MODES, type ConnectorAuthMode, normalizeConnectorUrl } from "@ocw/contracts";

/**
 * 07.41-15 review (D, F, H): the catalog rules every connect path shares, pure so the find station, the tap and the install
 * transaction decide the same way.
 *
 * An ADMIN's decision restricts: a server an admin added (`install_origin = 'admin'`), or a member's install an admin
 * has since re-scoped, that the asker may not use holds its address and its name for everyone it is not open to. A
 * MEMBER's personal install (`install_origin = 'member'` and still audience user{created_by}) restricts nobody: another
 * member who asks for the same service gets their own member-scoped server (`installForAsker`), never the first one's.
 * An admin disabling a member's install makes it an admin's decision (H).
 *
 * Usability is computed once (`catalogUsable`): the audience (`app.mcp_server_usable`), the organization's switch on
 * the server and a mode the API's proxy answers. Every row these rules read carries that one value.
 */

const PROXIED: ReadonlySet<string> = new Set(CONNECTOR_PROXY_MODES);

/** The one effective usability of a catalog server for an asker: audience ∩ enabled ∩ proxied (07.41-15 review H). */
export function catalogUsable(
  audienceUsable: boolean,
  server: { orgEnabled: boolean; authMode: ConnectorAuthMode | string },
): boolean {
  return audienceUsable && server.orgEnabled === true && PROXIED.has(server.authMode);
}

/** One catalog server as the rules read it, for one asker. */
export interface CatalogRuleRow {
  name: string;
  /** The asker may use it (`catalogUsable`: audience, enabled, proxied). */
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
 * A member's personal install: origin `member`, still on, and an audience of exactly one user, its creator. Anything
 * else (an admin's server, a member's install an admin re-scoped or disabled) is an admin's decision.
 */
export function isMemberPersonalInstall(
  server: { installOrigin: string; createdBy: string | null; orgEnabled: boolean },
  audience: ReadonlyArray<{ kind: string; targetId: string }>,
): boolean {
  return (
    server.installOrigin === "member" &&
    server.orgEnabled === true &&
    server.createdBy !== null &&
    audience.length === 1 &&
    audience[0]?.kind === "user" &&
    audience[0].targetId === server.createdBy
  );
}

/** One catalog server as the address rule reads it: its address, the asker's effective usability and its origin. */
export interface AddressRow<S extends { url: string | null }> {
  server: S;
  usable: boolean;
  memberInstalled: boolean;
}

/**
 * What a member's install finds at an address key: the asker's own usable server (`existing`), an admin's decision
 * the asker may not use, a disabled server included (`held`), or nothing that stops a new install of their own
 * (`open`). Another member's personal install at the same address is ignored: 07.40/07.41 model a member install as a
 * server whose audience is that one member (`McpServerAudience` user{userId}, one user), so the new asker gets a
 * SEPARATE member-scoped server rather than being added to someone else's personal server (adding them would turn one
 * member's install into a shared one that member controls, and the audience kind holds one user only).
 */
export function addressFor<S extends { url: string | null }>(
  rows: ReadonlyArray<AddressRow<S>>,
  urlKey: string,
): { kind: "existing"; server: S } | { kind: "held" } | { kind: "open" } {
  const same = rows.filter((r) => r.server.url !== null && normalizeConnectorUrl(r.server.url) === urlKey);
  const mine = same.find((r) => r.usable);
  if (mine) return { kind: "existing", server: mine.server };
  if (same.some((r) => !r.memberInstalled)) return { kind: "held" };
  return { kind: "open" };
}

/** The rule rows `nameRestricted` reads, with the same usability as `addressFor`. */
export const ruleRowsOf = (
  rows: ReadonlyArray<{ server: { name: string }; usable: boolean; memberInstalled: boolean }>,
): CatalogRuleRow[] =>
  rows.map((r) => ({ name: r.server.name, usable: r.usable, memberInstalled: r.memberInstalled }));
