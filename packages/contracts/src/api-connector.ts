import { z } from "zod";
import { API_DEFINITION_BYTES, apiHeaderKey, isForbiddenApiAuthHeader } from "./api-connector-scan";
import { jsonBytes } from "./connectors";
import { McpMemberHeaderPrefix, McpOAuthScopes } from "./mcp";

/** Data only. A definition has no callbacks, templates for headers, or executable transformations. */
export const API_CONNECTOR_FORMAT = "ocw.api-connector/1" as const;
export const API_CONNECTOR_LIMITS = {
  definitionBytes: API_DEFINITION_BYTES,
  /** ADR-0194: a whole service fits, and one approval group still names every action. */
  tools: 200,
  descriptionChars: 1024,
  schemaBytes: 16384,
  pathChars: 512,
  /** The longest address a call may have (`HTTP_TOOL_LIMITS.urlChars`, which this file cannot import). */
  urlChars: 2048,
  placeholders: 8,
  fixedHeaders: 8,
  /** The most permissions a sign-in may ask for (`McpOAuthScopes`). */
  scopes: 32,
  properties: 64,
  depth: 3,
  enumValues: 64,
  maxLength: 8192,
  maxItems: 100,
} as const;
export const API_DEFINITION_ISSUE_CODES = [
  "too_large",
  "schema_unsupported",
  "base_url_invalid",
  "readonly_not_get",
  "placeholder_unknown",
  "placeholder_optional",
  "placeholder_partial",
  "path_unsafe",
  "mapping_conflict",
  "key_check_invalid",
  "header_forbidden",
] as const;
export type ApiDefinitionIssueCode = (typeof API_DEFINITION_ISSUE_CODES)[number];
function issue(ctx: z.RefinementCtx, code: ApiDefinitionIssueCode) {
  ctx.addIssue({ code: "custom", params: { code }, message: code });
}
// Keep server errors stable and free of attacker-controlled text, even for unknown fields.
function closed<T extends z.ZodType>(schema: T) {
  return z.unknown().transform((value, ctx): z.output<T> => {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    for (const error of result.error.issues.slice(0, 16)) {
      const code: ApiDefinitionIssueCode =
        error.code === "custom" && error.params?.code
          ? error.params.code
          : error.code === "too_big"
            ? "too_large"
            : "schema_unsupported";
      ctx.addIssue({ code: "custom", message: code, params: { code }, path: error.path });
    }
    return z.NEVER;
  });
}
export const ApiMethod = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);
export type ApiMethod = z.infer<typeof ApiMethod>;
export const ApiBaseUrl = z
  .string()
  .max(2048)
  .superRefine((text, ctx) => {
    const base = URL.parse(text);
    if (
      !base ||
      !/^https?:\/\/[^/]/iu.test(text) ||
      base.username ||
      base.password ||
      /[?#\\\s]/u.test(text) ||
      text.split("/")[2]?.includes("@") ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/iu.test(text)
    )
      issue(ctx, "base_url_invalid");
  });
const prop = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]{1,64}$/u)
  .refine((k) => !["__proto__", "constructor", "prototype"].includes(k));
const toolName = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u);
const oauthUrl = ApiBaseUrl;
/**
 * ADR-0194: a header an API connection may send. Unlike `McpHeaderName` it may hold an underscore (`api_access_token`):
 * every check compares names through `apiHeaderKey`, which reads "_" as "-", as the servers that confuse them do.
 */
export const ApiHeaderName = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/u);
export const ApiAuth = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("api_key_header"),
      header: ApiHeaderName,
      prefix: McpMemberHeaderPrefix.optional(),
    }),
    z.strictObject({ kind: z.literal("api_key_query"), param: prop }),
    z.strictObject({ kind: z.literal("bearer") }),
    z.strictObject({ kind: z.literal("basic") }),
    z.strictObject({
      kind: z.literal("oauth_company_app"),
      flow: z.enum(["authorization_code", "client_credentials"]),
      authorizationUrl: oauthUrl.optional(),
      tokenUrl: oauthUrl,
      scopes: McpOAuthScopes.default([]),
    }),
  ])
  .superRefine((auth, ctx) => {
    if (auth.kind === "api_key_header" && isForbiddenApiAuthHeader(auth.header))
      issue(ctx, "header_forbidden");
    if (auth.kind === "oauth_company_app" && auth.flow === "authorization_code" && !auth.authorizationUrl)
      issue(ctx, "schema_unsupported");
  });
export type ApiAuth = z.infer<typeof ApiAuth>;
/**
 * The same sign-in: the same kind, the key in the same place, or the same servers. A permission means what the server
 * that gives it says, so its name and its words never pass from one to another.
 */
export function sameApiSignIn(a: ApiAuth, b: ApiAuth): boolean {
  const place = (auth: ApiAuth) =>
    auth.kind === "api_key_header"
      ? [auth.header.toLowerCase()]
      : auth.kind === "api_key_query"
        ? [auth.param.toLowerCase()]
        : auth.kind === "oauth_company_app"
          ? [auth.flow, auth.tokenUrl, auth.authorizationUrl ?? ""]
          : [];
  return a.kind === b.kind && place(a).join(" ") === place(b).join(" ");
}
const description = z.string().max(1024).optional();
const enumerated = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(64).optional();
const types = <T extends string>(tag: T) =>
  z.union([z.literal(tag), z.tuple([z.literal(tag), z.literal("null")])]);
const length = z.number().int().nonnegative().max(8192);
const pattern = z
  .string()
  .max(200)
  .refine((text) => {
    // These run on untrusted input. Only fixed-width atoms and at most one
    // variable repeat at a fixed starting position are allowed.
    if (text.length > 200 || /\\(?:[1-9]|[kpPqu])/u.test(text)) return false;
    const atoms = text.replace(/\\./gu, "x").replace(/\[[^[\]]*\]/gu, "x");
    if (/[[\]()|]/u.test(atoms)) return false;
    let width = 0;
    const simple = atoms.replace(/\{(\d+)\}/gu, (_, n: string) => {
      width += Number(n);
      return "";
    });
    if (width > 256 || /[{}]/u.test(simple)) return false;
    const repeats = simple.match(/[?+*]/gu)?.length ?? 0;
    if (repeats > 1 || (repeats && !text.startsWith("^"))) return false;
    try {
      new RegExp(text, "v");
      return true;
    } catch {
      return false;
    }
  });
const stringField = z
  .strictObject({
    type: types("string"),
    description,
    enum: enumerated(z.string().max(128)),
    minLength: length.optional(),
    maxLength: length.optional(),
    pattern: pattern.optional(),
    format: z.enum(["date", "date-time", "email", "uuid", "uri"]).optional(),
  })
  .refine((v) => (v.minLength ?? 0) <= (v.maxLength ?? 8192));
const numeric = <T extends "number" | "integer">(tag: T) =>
  z
    .strictObject({
      type: types(tag),
      description,
      enum: enumerated(tag === "integer" ? z.number().int() : z.number()),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
    })
    .refine((v) => v.minimum === undefined || v.maximum === undefined || v.minimum <= v.maximum);
const scalar = z.union([
  stringField,
  numeric("number"),
  numeric("integer"),
  z.strictObject({ type: types("boolean"), description }),
]);
type Scalar = z.infer<typeof scalar>;
type Nullable<T extends string> = T | [T, "null"];
type NestedObject = Omit<ApiJsonSchemaObject, "type"> & { type: Nullable<"object"> };
/** Any JSON object, when the documentation gives no fixed fields (custom attributes). Bounded by the request size. */
type FreeObject = {
  type: Nullable<"object">;
  description?: string | undefined;
  additionalProperties: true;
};
export type ApiSchemaField =
  | Scalar
  | NestedObject
  | FreeObject
  | {
      type: Nullable<"array">;
      description?: string | undefined;
      items: Scalar | NestedObject | FreeObject;
      maxItems?: number | undefined;
    };
export type ApiJsonSchemaObject = {
  type: "object";
  description?: string | undefined;
  properties: Record<string, ApiSchemaField>;
  required: string[];
  additionalProperties: false;
};
const freeObject = z.strictObject({
  type: types("object"),
  description,
  additionalProperties: z.literal(true),
});
const scalarMap = {
  string: stringField,
  number: numeric("number"),
  integer: numeric("integer"),
  boolean: z.strictObject({ type: types("boolean"), description }),
};
function objectShape(depth: number) {
  return {
    description,
    properties: z
      .record(prop, fieldAt(depth + 1, true))
      .refine((p) => Object.keys(p).length <= API_CONNECTOR_LIMITS.properties, {
        params: { code: "too_large" },
      }),
    required: z.array(prop).max(API_CONNECTOR_LIMITS.properties).default([]),
    additionalProperties: z.literal(false).default(false),
  };
}
function requiredPresent(v: Pick<ApiJsonSchemaObject, "properties" | "required">) {
  return (
    v.required.every((k) => Object.hasOwn(v.properties, k)) && new Set(v.required).size === v.required.length
  );
}
// Dispatch on the scalar tag or its nullable form. Only descend into containers up to depth three.
function fieldAt(depth: number, allowArray: true): z.ZodType<ApiSchemaField>;
function fieldAt(depth: number, allowArray: false): z.ZodType<Scalar | NestedObject | FreeObject>;
function fieldAt(depth: number, allowArray: boolean): z.ZodType<ApiSchemaField> {
  return z.unknown().transform((value, ctx): ApiSchemaField => {
    if (!value || typeof value !== "object" || !("type" in value)) {
      issue(ctx, "schema_unsupported");
      return z.NEVER;
    }
    const tag = Array.isArray(value.type) ? value.type[0] : value.type;
    if (typeof tag !== "string") {
      issue(ctx, "schema_unsupported");
      return z.NEVER;
    }
    const free = tag === "object" && "additionalProperties" in value && value.additionalProperties === true;
    if ((tag === "array" || tag === "object") && !free && depth >= API_CONNECTOR_LIMITS.depth) {
      issue(ctx, "too_large");
      return z.NEVER;
    }
    const schema = free
      ? freeObject
      : tag === "object"
        ? z.strictObject({ type: types("object"), ...objectShape(depth) }).refine(requiredPresent)
        : tag === "array" && allowArray
          ? z.strictObject({
              type: types("array"),
              description,
              items: fieldAt(depth + 1, false),
              maxItems: z.number().int().nonnegative().max(100).optional(),
            })
          : Object.hasOwn(scalarMap, tag)
            ? scalarMap[tag as keyof typeof scalarMap]
            : null;
    if (!schema) {
      issue(ctx, "schema_unsupported");
      return z.NEVER;
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    for (const e of parsed.error.issues.slice(0, 8))
      issue(
        ctx,
        e.code === "too_big"
          ? "too_large"
          : e.code === "custom" && e.params?.code
            ? e.params.code
            : "schema_unsupported",
      );
    return z.NEVER;
  });
}
const root = z
  .strictObject({ type: z.literal("object"), ...objectShape(0) })
  .refine(requiredPresent)
  .superRefine((s, ctx) => {
    if (jsonBytes(s) > API_CONNECTOR_LIMITS.schemaBytes) issue(ctx, "too_large");
  });
export const ApiJsonSchemaObject = closed(root);
const placeholder = /^\{([A-Za-z0-9_.-]{1,64})\}$/u;
export const apiPathPlaceholders = (template: string) =>
  template.split("/").flatMap((part) => part.match(placeholder)?.[1] ?? []);
export const isApiWrite = (tool: { readOnly: boolean }) => !tool.readOnly;
export const isApiDestructive = (tool: { method: ApiMethod }) => tool.method === "DELETE";
const mapping = z.array(prop).max(API_CONNECTOR_LIMITS.properties).default([]);
const fixedPair = (name: z.ZodType<string>) =>
  z.strictObject({
    name,
    value: z
      .string()
      .max(256)
      .regex(/^[\x20-\x7E]*$/u),
  });
const shape = z.strictObject({
  name: toolName,
  title: z.string().min(1).max(120).optional(),
  description: z.string().min(1).max(1024),
  method: ApiMethod,
  pathTemplate: z.string().min(1).max(512),
  query: mapping,
  body: mapping,
  inputSchema: ApiJsonSchemaObject,
  readOnly: z.boolean(),
  /** Constant headers this one action needs (an API version). Never a value the model chooses per call. */
  headers: z.array(fixedPair(ApiHeaderName)).min(1).max(4).optional(),
});
export type ApiTool = z.infer<typeof shape>;
const toolSchema = shape.superRefine((tool, ctx) => {
  const {
    inputSchema: { properties, required },
    pathTemplate: path,
    query,
    body,
    method,
  } = tool;
  if (tool.readOnly && method !== "GET") issue(ctx, "readonly_not_get");
  if (
    !path.startsWith("/") ||
    path.includes("..") ||
    path.includes("//") ||
    /[^a-zA-Z0-9._~!$&'()*+,;=:@/{}-]/u.test(path)
  )
    issue(ctx, "path_unsafe");
  const segments = path.split("/");
  if (segments.some((s) => /[{}]/u.test(s) && !placeholder.test(s))) issue(ctx, "placeholder_partial");
  const params = apiPathPlaceholders(path);
  if (params.length > 8) issue(ctx, "too_large");
  for (const param of params) {
    const field = properties[param];
    if (!field || (field.type !== "string" && field.type !== "integer" && field.type !== "number"))
      issue(ctx, "placeholder_unknown");
    else if (!required.includes(param)) issue(ctx, "placeholder_optional");
  }
  const all = [...params, ...query, ...body];
  if (
    new Set(all).size !== all.length ||
    all.some((key) => !Object.hasOwn(properties, key)) ||
    (method === "GET" ? body.length > 0 : all.length !== Object.keys(properties).length)
  )
    issue(ctx, "mapping_conflict");
  for (const key of query) {
    const field = properties[key];
    if (
      !field ||
      Array.isArray(field.type) ||
      field.type === "object" ||
      ("items" in field && (Array.isArray(field.items.type) || field.items.type === "object"))
    )
      issue(ctx, "mapping_conflict");
  }
});
export const ApiTool = closed(toolSchema);
const fixed = (name: z.ZodType<string>) => z.array(fixedPair(name)).max(8).default([]);
const definition = z
  .strictObject({
    format: z.literal(API_CONNECTOR_FORMAT),
    name: z.string().min(1).max(80),
    baseUrl: ApiBaseUrl,
    auth: ApiAuth,
    fixedHeaders: fixed(ApiHeaderName),
    fixedQuery: fixed(prop),
    keyCheck: toolName.optional(),
    tools: z.array(ApiTool).min(1).max(API_CONNECTOR_LIMITS.tools),
  })
  .superRefine((d, ctx) => {
    if (jsonBytes(d) > API_CONNECTOR_LIMITS.definitionBytes) issue(ctx, "too_large");
    const keys = d.fixedQuery.map((x) => x.name);
    if (d.auth.kind === "api_key_query") keys.push(d.auth.param);
    const headers = d.fixedHeaders.map((h) => apiHeaderKey(h.name));
    const clash = (tool: ApiTool) => {
      const own = (tool.headers ?? []).map((h) => apiHeaderKey(h.name));
      return new Set([...headers, ...own]).size !== headers.length + own.length;
    };
    if (
      new Set(d.tools.map((t) => t.name)).size !== d.tools.length ||
      new Set(keys).size !== keys.length ||
      new Set(headers).size !== headers.length ||
      d.tools.some((t) => t.query.some((key) => keys.includes(key)) || clash(t))
    )
      issue(ctx, "mapping_conflict");
    if (d.keyCheck) {
      const check = d.tools.find((t) => t.name === d.keyCheck);
      if (!check?.readOnly || check.inputSchema.required.length > 0) issue(ctx, "key_check_invalid");
    }
  });
export const ApiConnectorDefinition = closed(definition);
export type ApiConnectorDefinition = z.infer<typeof ApiConnectorDefinition>;
