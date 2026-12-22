/**
 * Phase 07.42-05 (ADR-0117 §1): no address reaches a device in a grant. A reviewed server's words and schemas may still
 * hold one, and the wire contract only refuses address KEYS, so they are taken out here. This is about addresses only:
 * `schema-sanitize.ts` holds the allowlist of JSON Schema keywords.
 */

const ADDRESS = /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>()`]*/giu;
const LINK = "(link)";

export const withoutAddresses = (text: string): string => text.replace(ADDRESS, LINK);
const holdsAddress = (text: string) => text.includes("://");

type Schema = Record<string, unknown>;
const isObject = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Keywords whose value maps names of the tool's own choosing to schemas. */
const MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
/** Prose: an address becomes a word. Anywhere else the whole value goes, since a changed value would be wrong. */
const PROSE = new Set(["title", "description", "$comment"]);
const MAX_DEPTH = 32;

function clean(value: unknown, depth: number, names: boolean): unknown {
  if (typeof value === "string") return holdsAddress(value) ? undefined : value;
  if (typeof value !== "object" || value === null) return value;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value))
    return value.map((item) => clean(item, depth + 1, false)).filter((item) => item !== undefined);
  const kept: [string, unknown][] = [];
  for (const [key, item] of Object.entries(value)) {
    if (holdsAddress(key)) continue;
    if (!names) {
      if (key === "$schema" || key === "$id") continue;
      if (key === "$ref" && !(typeof item === "string" && item.startsWith("#"))) continue;
      if (PROSE.has(key) && typeof item === "string") {
        kept.push([key, withoutAddresses(item)]);
        continue;
      }
    }
    const next = clean(item, depth + 1, !names && MAPS.has(key) && isObject(item));
    if (next !== undefined) kept.push([key, next]);
  }
  // Own properties, whatever the names are (`__proto__` included).
  return Object.fromEntries(kept);
}

/** The schema without `$schema`, `$id`, any remote `$ref` and any value or name that holds an address. */
export function withoutSchemaAddresses(schema: object): Schema {
  const kept = clean(schema, 0, false);
  return isObject(kept) ? kept : {};
}
