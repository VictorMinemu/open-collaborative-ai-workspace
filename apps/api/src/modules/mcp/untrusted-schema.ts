/**
 * 07.41 review MD-05 (security follow-ups): the input schema of an unreviewed server's tool (a member's public-list
 * install, `registry_name` set), reduced to its structure. An ALLOWLIST, not a list of annotations to remove: any
 * keyword, known or not (`x-…`, `pattern`, `format`, a made-up `instructions`), could carry text a model reads, so only
 * these survive, each checked for its type:
 * - `type`: the fixed JSON Schema type names (one, or a list of them);
 * - `properties`, `$defs`: maps of identifier names to subschemas; `required`: identifier names;
 * - `items` (a schema, a boolean, or a list of schemas), `prefixItems`, `additionalProperties` (a schema or a boolean),
 *   `anyOf`, `oneOf`, `allOf` (lists of schemas), `not` (a schema);
 * - a local `$ref` made of identifier segments (`#/$defs/thing`);
 * - `enum` and `const`: identifier strings, numbers, booleans and null (prose and objects go);
 * - the numeric and boolean constraints.
 * An identifier is 1 to 64 of `A-Z a-z 0-9 _ . : -`. Anything else is omitted: a property or `$defs` entry whose name is
 * not an identifier goes whole. Subschemas below `MAX_DEPTH` read as `{}`. The upstream server still validates the
 * arguments; this only bounds what a model reads.
 */

const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,64}$/u;
const LOCAL_REF = /^#(?:\/[A-Za-z0-9_.:$-]{1,64}){0,8}$/u;
const TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);
const NUMBERS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const;
const COUNTS = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"] as const;
const COMBINATORS = ["anyOf", "oneOf", "allOf"] as const;
const MAX_DEPTH = 16;

type Schema = boolean | Record<string, unknown>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isIdentifier = (v: unknown): v is string => typeof v === "string" && IDENTIFIER.test(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A value `enum` or `const` may hold: an identifier string, a finite number, a boolean or null. */
const isPlainValue = (v: unknown): boolean =>
  v === null || typeof v === "boolean" || isFiniteNumber(v) || isIdentifier(v);

/** A schema position: a boolean stays, an object is reduced, anything else is not a schema (null). */
function schemaAt(value: unknown, depth: number): Schema | null {
  if (typeof value === "boolean") return value;
  if (!isObject(value)) return null;
  if (depth >= MAX_DEPTH) return {};
  const out: Record<string, unknown> = {};
  const sub = (v: unknown) => schemaAt(v, depth + 1);
  const list = (v: unknown) => (Array.isArray(v) ? v.map(sub).filter((s): s is Schema => s !== null) : null);
  const named = (v: unknown) => {
    if (!isObject(v)) return null;
    const entries: Array<[string, Schema]> = [];
    for (const [name, s] of Object.entries(v)) {
      const kept = isIdentifier(name) ? sub(s) : null;
      if (kept !== null) entries.push([name, kept]);
    }
    return Object.fromEntries(entries);
  };

  const type = value.type;
  if (typeof type === "string" && TYPES.has(type)) out.type = type;
  else if (Array.isArray(type)) {
    const types = type.filter((t): t is string => typeof t === "string" && TYPES.has(t));
    if (types.length > 0) out.type = types;
  }
  const properties = named(value.properties);
  if (properties) out.properties = properties;
  const defs = named(value.$defs);
  if (defs) out.$defs = defs;
  if (Array.isArray(value.required)) out.required = value.required.filter(isIdentifier);
  if (Array.isArray(value.items)) out.items = list(value.items);
  else {
    const items = sub(value.items);
    if (items !== null) out.items = items;
  }
  const prefixItems = list(value.prefixItems);
  if (prefixItems) out.prefixItems = prefixItems;
  const additional = sub(value.additionalProperties);
  if (additional !== null) out.additionalProperties = additional;
  for (const key of COMBINATORS) {
    const schemas = list(value[key]);
    if (schemas && schemas.length > 0) out[key] = schemas;
  }
  const not = sub(value.not);
  if (not !== null) out.not = not;
  if (typeof value.$ref === "string" && LOCAL_REF.test(value.$ref)) out.$ref = value.$ref;
  if (Array.isArray(value.enum)) {
    const values = value.enum.filter(isPlainValue);
    if (values.length > 0) out.enum = values;
  }
  if ("const" in value && isPlainValue(value.const)) out.const = value.const;
  for (const key of NUMBERS) if (isFiniteNumber(value[key])) out[key] = value[key];
  for (const key of COUNTS) if (isCount(value[key])) out[key] = value[key];
  if (isFiniteNumber(value.multipleOf) && value.multipleOf > 0) out.multipleOf = value.multipleOf;
  if (typeof value.uniqueItems === "boolean") out.uniqueItems = value.uniqueItems;
  return out;
}

/** `schema` reduced to its allowed structure; null when it is not a schema (a boolean stays). */
export function withoutSchemaText(schema: unknown): Schema | null {
  return schemaAt(schema, 0);
}

/** A tool's input schema (an object) reduced to its allowed structure, always an object. */
export function structuralInputSchema(schema: object): Record<string, unknown> {
  const kept = schemaAt(schema, 0);
  return isObject(kept) ? kept : {};
}
