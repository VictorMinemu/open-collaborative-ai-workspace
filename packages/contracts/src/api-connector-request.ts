import { z } from "zod";
import { HTTP_TOOL_LIMITS } from "./agent-channel";
import type { ApiConnectorDefinition, ApiJsonSchemaObject, ApiMethod, ApiSchemaField } from "./api-connector";

function valueSchema(field: ApiSchemaField): z.ZodType {
  const tag = Array.isArray(field.type) ? field.type[0] : field.type;
  let value: z.ZodType;
  if ("additionalProperties" in field && field.additionalProperties === true)
    value = z.record(z.string().max(256), z.unknown());
  else if ("properties" in field) value = subsetToZod({ ...field, type: "object" });
  else if ("items" in field) value = z.array(valueSchema(field.items)).max(field.maxItems ?? 100);
  else if (tag === "boolean") value = z.boolean();
  else if (tag === "string") {
    const spec = field as Extract<ApiSchemaField, { type: "string" | ["string", "null"] }>;
    let text = z
      .string()
      .min(spec.minLength ?? 0)
      .max(spec.maxLength ?? 8192);
    if (spec.pattern) text = text.regex(new RegExp(spec.pattern, "v"));
    value = text;
  } else {
    const min = "minimum" in field ? field.minimum : undefined;
    const max = "maximum" in field ? field.maximum : undefined;
    value = (tag === "integer" ? z.number().int() : z.number())
      .min(min ?? -Number.MAX_VALUE)
      .max(max ?? Number.MAX_VALUE);
  }
  if ("enum" in field && field.enum) {
    const allowed = new Set<unknown>(field.enum);
    value = value.refine((v) => allowed.has(v));
  }
  return Array.isArray(field.type) ? value.nullable() : value;
}

export function subsetToZod(schema: ApiJsonSchemaObject): z.ZodType<Record<string, unknown>> {
  const required = new Set(schema.required);
  const entries = Object.entries(schema.properties).map(([key, field]) => {
    const value = valueSchema(field);
    return [key, required.has(key) ? value : value.optional()] as const;
  });
  return z.strictObject(Object.fromEntries(entries));
}

export type ApiRequest = { method: ApiMethod; url: URL; headers: Record<string, string>; body?: string };
export type ApiRequestResult =
  | { ok: true; request: ApiRequest }
  | {
      ok: false;
      code:
        | "unknown_tool"
        | "arguments_invalid"
        | "path_value_invalid"
        | "origin_escape"
        | "url_too_long"
        | "body_too_large";
    };
/** Resolve data against the pinned path. Credentials are injected only after the call is claimed. */
export function buildApiRequest(
  definition: ApiConnectorDefinition,
  toolName: string,
  args: unknown,
): ApiRequestResult {
  const tool = definition.tools.find((t) => t.name === toolName);
  if (!tool) return { ok: false, code: "unknown_tool" };
  const parsed = subsetToZod(tool.inputSchema).safeParse(args);
  if (!parsed.success) return { ok: false, code: "arguments_invalid" };
  const values = parsed.data;
  const segments = tool.pathTemplate.split("/");
  for (const [i, part] of segments.entries()) {
    if (!part.startsWith("{")) continue;
    const raw = String(values[part.slice(1, -1)]);
    if (!raw || raw === "." || raw === ".." || raw.length > 256 || /[\p{Cc}]/u.test(raw))
      return { ok: false, code: "path_value_invalid" };
    try {
      segments[i] = encodeURIComponent(raw);
    } catch {
      return { ok: false, code: "path_value_invalid" };
    }
  }
  const base = new URL(definition.baseUrl);
  const prefix = base.pathname.replace(/\/$/u, "");
  const expected = prefix + segments.join("/");
  const url = new URL(base.origin + expected);
  if (
    url.origin !== base.origin ||
    url.username ||
    url.password ||
    base.username ||
    base.password ||
    !url.pathname.startsWith(`${prefix}/`) ||
    url.pathname !== expected
  )
    return { ok: false, code: "origin_escape" };
  for (const pair of definition.fixedQuery) url.searchParams.append(pair.name, pair.value);
  for (const key of tool.query) {
    const v = values[key];
    if (v === undefined) continue;
    if (url.searchParams.has(key)) return { ok: false, code: "arguments_invalid" };
    for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(key, String(item));
  }
  if (url.href.length > HTTP_TOOL_LIMITS.urlChars) return { ok: false, code: "url_too_long" };
  const headers: Record<string, string> = {
    ...Object.fromEntries(definition.fixedHeaders.map((h) => [h.name, h.value])),
    accept: "application/json",
  };
  for (const { name, value } of tool.headers ?? []) {
    // One spelling per name: an action's own Accept replaces the usual one.
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
    headers[name] = value;
  }
  const request: ApiRequest = { method: tool.method, url, headers };
  if (tool.method !== "GET" && tool.body.length) {
    request.body = JSON.stringify(
      Object.fromEntries(tool.body.filter((k) => Object.hasOwn(values, k)).map((k) => [k, values[k]])),
    );
    if (new TextEncoder().encode(request.body).length > HTTP_TOOL_LIMITS.requestBodyBytes)
      return { ok: false, code: "body_too_large" };
    headers["content-type"] = "application/json";
  }
  return { ok: true, request };
}
