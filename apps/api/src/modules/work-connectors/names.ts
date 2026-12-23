import { CONNECTOR_BRIDGE_LIMITS } from "@ocw/contracts";
import { sha256Hex } from "../../lib/crypto";
import { withoutAddresses } from "./addresses";

/**
 * Phase 07.42-10 (ADR-0117 §5; R-05): the names and display titles of a grant's tools. Pure. Everything here comes from
 * third parties, and a device only ever sends a minted name back, so a name must be the API's, valid and unique.
 */

export interface BridgeNameItem {
  serverId: string;
  serverName: string;
  /** The service's own name for the tool. Unique per server. */
  toolName: string;
  /** Null when there is none to show: a public-list server's title is its publisher's wording. */
  toolTitle: string | null;
}

const HASH_CHARS = 6;
/** What a cut name keeps of the service's, so that something is left for the tool's. */
const SERVICE_CHARS = 16;

/** Text without control and format characters (bidi overrides, zero-width marks, tags) or addresses, cut to `max`. */
export function cleanWords(text: string, max: number): string {
  // Hidden characters go first: without them, two halves can be an address.
  const words = withoutAddresses(text.replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, ""));
  const cut = words.slice(0, max);
  // Never half a surrogate pair: it is not valid JSON text, and the digest refuses it.
  return cut.length < words.length ? cut.replace(/[\uD800-\uDBFF]$/u, "") : cut;
}
const oneLine = (text: string) => cleanWords(text, Number.POSITIVE_INFINITY).replace(/\s+/gu, " ").trim();

const slug = (text: string, fallback: string) =>
  oneLine(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "_")
    .replace(/_{2,}/gu, "_")
    .replace(/^[_-]+|[_-]+$/gu, "") || fallback;

/**
 * One name and one title per item, in the order of `items`. A name is `<service>__<tool>`, lowercase. A name that is too
 * long, or that several tools would share, ends in a hash of the tool's identity instead: ALL the tools of a collision
 * get one, so a name never moves from one service's tool to another's while both are there. The same set gives the same
 * names in any order.
 */
export function mintBridgeNames(items: readonly BridgeNameItem[]): { name: string; title: string }[] {
  const wanted = items.map((item) => {
    const service = slug(item.serverName, "service");
    const tool = slug(item.toolName, "tool");
    return { plain: `${service}__${tool}`, short: `${service.slice(0, SERVICE_CHARS)}__${tool}` };
  });
  const uses = new Map<string, number>();
  for (const { plain } of wanted) uses.set(plain, (uses.get(plain) ?? 0) + 1);

  const names: string[] = new Array(items.length);
  const hashed: { index: number; identity: string }[] = [];
  const taken = new Set<string>();
  wanted.forEach(({ plain }, index) => {
    if (plain.length <= CONNECTOR_BRIDGE_LIMITS.nameChars && uses.get(plain) === 1) {
      names[index] = plain;
      taken.add(plain);
    } else {
      const { serverId, toolName } = items[index] as BridgeNameItem;
      hashed.push({ index, identity: JSON.stringify([serverId, toolName]) });
    }
  });
  hashed.sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
  for (const { index, identity } of hashed) {
    const head = wanted[index]?.short.slice(0, CONNECTOR_BRIDGE_LIMITS.nameChars - HASH_CHARS - 1);
    let name: string;
    let round = 0;
    do name = `${head}_${sha256Hex(`${identity}${round++ || ""}`).slice(0, HASH_CHARS)}`;
    while (taken.has(name));
    names[index] = name;
    taken.add(name);
  }

  return items.map(({ serverName, toolName, toolTitle }, index) => ({
    name: names[index] as string,
    title: cleanWords(
      `${oneLine(serverName) || "Service"} · ${oneLine(toolTitle ?? "") || oneLine(toolName) || "Tool"}`,
      CONNECTOR_BRIDGE_LIMITS.titleChars,
    ),
  }));
}
