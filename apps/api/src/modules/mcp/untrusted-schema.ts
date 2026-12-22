/**
 * 07.41 review MD-05 (security follow-up): the free text of a tool's JSON Schema that a model reads as instructions.
 * An unreviewed server (a member's public-list install, `registry_name` set) keeps the structure of its schema (types,
 * properties, required, enums, combinators) and loses these annotations at every schema position.
 */
const ANNOTATIONS: ReadonlySet<string> = new Set(["description", "title", "examples", "default", "$comment"]);

/** Keywords whose value maps names (data) to subschemas: the names stay, each subschema is stripped. */
const SCHEMA_MAPS: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/** Keywords whose value is data, never a schema: kept as is (an enum value may well hold a "description" key). */
const VALUES: ReadonlySet<string> = new Set(["enum", "const", "required", "dependentRequired"]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `schema` without its free-text annotations, at any depth. Anything that is not an object is returned as is. */
export function withoutSchemaText(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutSchemaText);
  if (!isObject(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key)) continue;
    if (VALUES.has(key)) out[key] = value;
    else if (SCHEMA_MAPS.has(key) && isObject(value))
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [name, withoutSchemaText(sub)]),
      );
    else out[key] = withoutSchemaText(value);
  }
  return out;
}
