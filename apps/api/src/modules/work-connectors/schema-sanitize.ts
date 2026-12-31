import { CONNECTOR_BRIDGE_LIMITS, fitsMcpBytes } from "@ocw/contracts";
import { cleanWords } from "./names";

/**
 * Phase 07.42-10 (ADR-0117 §2, §5; D-02, R-05): a third-party input schema as a grant may carry it, and the account
 * field a tool gains when its author has several accounts. Pure walks over plain data: nothing is fetched or run.
 *
 * An ALLOWLIST of JSON Schema: a keyword that is not in `KEYWORDS`, or whose value has the wrong kind, is left out. The
 * result is also a schema both runtimes' providers take, because one bad tool would fail the person's whole request.
 * The service still checks the arguments itself; losing a constraint here only makes the hint less precise.
 */

type Json = Record<string, unknown>;
export type ToolInputSchema = Json & { type: "object" };

/** The argument the API adds and takes out again. It never reaches a service. */
export const ACCOUNT_FIELD = "ocw_account";

const MAX_DEPTH = 16;
const TOKEN_CHARS = 64;
const PATTERN_CHARS = 512;
const TYPES: ReadonlySet<unknown> = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);
const PROTOTYPE_KEYS: ReadonlySet<unknown> = new Set(["__proto__", "constructor", "prototype"]);
const COMBINATORS = ["anyOf", "oneOf", "allOf"] as const;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) =>
  v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v);

/** Undefined = the keyword is left out. `sub` reads a subschema. */
type Keep = (value: unknown, sub: (value: unknown) => unknown) => unknown;

const words =
  (max: number): Keep =>
  (v) =>
    typeof v === "string" ? cleanWords(v, max) : undefined;
const number: Keep = (v) => (Number.isFinite(v) ? v : undefined);
const count: Keep = (v) => (Number.isInteger(v) && (v as number) >= 0 ? v : undefined);
const some = (values: unknown[]) => (values.length > 0 ? values : undefined);
const list: Keep = (v, sub) =>
  Array.isArray(v) ? some(v.map(sub).filter((s) => s !== undefined)) : undefined;
const named: Keep = (v, sub) =>
  isObject(v)
    ? Object.fromEntries(
        Object.entries(v)
          .filter(([name]) => !PROTOTYPE_KEYS.has(name))
          .map(([name, schema]) => [name, sub(schema)])
          .filter(([, schema]) => schema !== undefined),
      )
    : undefined;

const KEYWORDS: ReadonlyMap<string, Keep> = new Map<string, Keep>([
  [
    "type",
    (v) =>
      Array.isArray(v) ? some([...new Set(v)].filter((t) => TYPES.has(t))) : TYPES.has(v) ? v : undefined,
  ],
  ["title", words(CONNECTOR_BRIDGE_LIMITS.titleChars)],
  ["description", words(CONNECTOR_BRIDGE_LIMITS.descriptionChars)],
  ["properties", named],
  ["$defs", named],
  ["definitions", named],
  [
    "required",
    (v) =>
      Array.isArray(v)
        ? [...new Set(v)].filter((n) => typeof n === "string" && !PROTOTYPE_KEYS.has(n))
        : undefined,
  ],
  ["items", (v, sub) => sub(v)],
  ["prefixItems", list],
  ["additionalProperties", (v, sub) => sub(v)],
  ...COMBINATORS.map((key): [string, Keep] => [key, list]),
  ["not", (v, sub) => sub(v)],
  // Local ones only. Whether it leads somewhere is checked at the end, on what was kept.
  ["$ref", (v) => (typeof v === "string" && v.startsWith("#") ? v : undefined)],
  ["enum", (v) => (Array.isArray(v) ? some(v.filter(isScalar)) : undefined)],
  ["const", (v) => (isScalar(v) ? v : undefined)],
  ["default", (v) => (isScalar(v) || (Array.isArray(v) && v.every(isScalar)) ? v : undefined)],
  [
    "format",
    (v) => (typeof v === "string" && /^[\w-]+$/u.test(v) && v.length <= TOKEN_CHARS ? v : undefined),
  ],
  ["pattern", (v) => (typeof v === "string" && v.length <= PATTERN_CHARS && isRegExp(v) ? v : undefined)],
  ...["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"].map((key): [string, Keep] => [
    key,
    number,
  ]),
  ...["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"].map(
    (key): [string, Keep] => [key, count],
  ),
  ["multipleOf", (v) => (Number.isFinite(v) && (v as number) > 0 ? v : undefined)],
  ["uniqueItems", (v) => (typeof v === "boolean" ? v : undefined)],
]);

/** Whether it compiles. It is never run against anything. */
function isRegExp(source: string): boolean {
  try {
    new RegExp(source, "u");
    return true;
  } catch {
    return false;
  }
}

/** Undefined = not a schema. Objects that hold a `$ref` are added to `references`. */
function schemaAt(value: unknown, depth: number, references: Json[]): unknown {
  if (typeof value === "boolean") return value;
  if (!isObject(value)) return undefined;
  if (depth >= MAX_DEPTH) return {};
  const sub = (v: unknown) => schemaAt(v, depth + 1, references);
  const out: Json = {};
  for (const [key, item] of Object.entries(value)) {
    // Before draft 2020-12, a list of item schemas was written as `items`.
    const keyword = key === "items" && Array.isArray(item) ? "prefixItems" : key;
    const kept = KEYWORDS.get(keyword)?.(item, sub);
    if (kept !== undefined) out[keyword] = kept;
  }
  if ("$ref" in out) references.push(out);
  return out;
}

/** Whether a local reference (a JSON pointer) names a schema of `root`. */
function leadsSomewhere(root: Json, reference: string): boolean {
  let path: string[];
  try {
    path = reference
      .slice(1)
      .split("/")
      .map((part) => decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~"));
  } catch {
    return false;
  }
  if (path.shift() !== "") return false;
  let at: unknown = root;
  for (const key of path) {
    if (typeof at !== "object" || at === null || !Object.hasOwn(at, key)) return false;
    at = (at as Json)[key];
  }
  return isObject(at) || typeof at === "boolean";
}

/** `schema` as a grant may carry it, always an object's; null = it is too large even so, and the tool is left out. */
export function sanitizeToolSchema(schema: unknown): ToolInputSchema | null {
  if (!isObject(schema)) return { type: "object", properties: {} };
  const references: Json[] = [];
  const {
    anyOf,
    oneOf,
    allOf,
    not,
    enum: _values,
    const: _value,
    ...kept
  } = schemaAt(schema, 0, references) as Json;
  // A provider refuses the whole request over a combination at the top level, so its arguments become plain ones.
  const branches = [anyOf, oneOf, allOf].flat().filter(isObject);
  const lifted = branches.map((b) => b.properties).filter(isObject);
  if (lifted.length > 0)
    kept.properties = Object.assign({}, ...lifted.reverse(), kept.properties as Json | undefined);
  const root: ToolInputSchema = { ...kept, type: "object" };
  for (const holder of [root, ...references])
    if (typeof holder.$ref === "string" && !leadsSomewhere(root, holder.$ref)) delete holder.$ref;
  return fitsMcpBytes(root, CONNECTOR_BRIDGE_LIMITS.schemaBytes) ? root : null;
}

/** Whether the service itself takes an argument of that name, so ours can neither be added nor taken out. */
export const hasAccountField = ({ properties }: Json): boolean =>
  isObject(properties) && Object.hasOwn(properties, ACCOUNT_FIELD);

const ACCOUNT_WORDS = "Which account to use: the person's own or one shared with them";

/**
 * `schema` with an optional choice of `labels`. More than the bound, or than fit, are never cut in silence (ADR-0191):
 * the argument then takes any name and says how many accounts there are. `offered` false = the schema came back as it was, because the
 * tool has its own argument of that name or the choice does not fit; without a choice, a tie between accounts is refused.
 */
export function injectAccountChoice<S extends Json>(
  schema: S,
  labels: readonly string[],
): { schema: S; offered: boolean } {
  const choices = [...new Set(labels)];
  if (choices.length === 0 || hasAccountField(schema)) return { schema, offered: false };
  const listed = { type: "string", enum: choices, description: ACCOUNT_WORDS };
  const open = {
    type: "string",
    description: `${ACCOUNT_WORDS}, by its name. There are ${choices.length}.`,
  };
  for (const field of choices.length <= CONNECTOR_BRIDGE_LIMITS.labels ? [listed, open] : [open]) {
    const next = {
      ...schema,
      properties: {
        ...(isObject(schema.properties) ? schema.properties : {}),
        [ACCOUNT_FIELD]: field,
      },
    };
    if (fitsMcpBytes(next, CONNECTOR_BRIDGE_LIMITS.schemaBytes)) return { schema: next, offered: true };
  }
  return { schema, offered: false };
}

/** The arguments for the service, and the account the model named, if any. A name that is not text fits no account. */
export function takeAccountChoice(args: Json): { arguments: Json; requestedLabel?: string } {
  const { [ACCOUNT_FIELD]: named, ...rest } = args;
  if (named === undefined || named === null) return { arguments: rest };
  return { arguments: rest, requestedLabel: typeof named === "string" ? named : "" };
}
