import { z } from "zod";
import type { ApiConnectorDefinition, ApiTool } from "./api-connector";
import { detectSensitive, hasBlockingFinding } from "./sensitive-data";
import { scanTextField } from "./skill-scan";
import { canonicalJson } from "./tool-approvals";

/** ADR-0194: the most a definition may hold (the table checks say the same). */
export const API_DEFINITION_BYTES = 262144;
export const API_SCAN_BLOCKING_CODES = [
  "secret",
  "ascii_smuggling",
  "header_forbidden",
  "too_large",
  "host_scheme",
  "host_userinfo",
  "host_query",
  "host_ip_literal",
  "host_refused",
  "host_port",
  "host_platform",
  "host_private_dns",
  "host_unresolved",
] as const;
export const API_SCAN_WARNING_CODES = [
  "invisible_unicode",
  "instruction_override",
  "encoded_blob",
  "get_looks_like_write",
] as const;
export const ApiScanWarningCode = z.enum(API_SCAN_WARNING_CODES);
export type ApiScanWarningCode = z.infer<typeof ApiScanWarningCode>;
const blocking: ReadonlySet<string> = new Set(API_SCAN_BLOCKING_CODES);
const severity = (code: string) => (blocking.has(code) ? "block" : "warn");
export const ApiScanFinding = z
  .strictObject({
    code: z.enum([...API_SCAN_BLOCKING_CODES, ...API_SCAN_WARNING_CODES]),
    severity: z.enum(["block", "warn"]),
    count: z.int().positive(),
    tool: z.int().min(0).max(199).optional(),
  })
  .refine((f) => f.severity === severity(f.code));
export type ApiScanFinding = z.infer<typeof ApiScanFinding>;

export function hasBlockingApiFinding(findings: readonly ApiScanFinding[]) {
  return findings.some((f) => blocking.has(f.code));
}

/** Same exclusions as the keychain's sanitizeModelHeaders. Parity is checked by the scan tests. */
export const API_DROPPED_HEADERS = [
  "authorization",
  "cookie",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "expect",
] as const;
const dropped: ReadonlySet<string> = new Set(API_DROPPED_HEADERS);
/** Headers that make a server run another method, path or host than the one the card shows. */
const REWRITES: ReadonlySet<string> = new Set([
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
  "x-original-url",
  "x-rewrite-url",
  "x-original-host",
  "forwarded",
]);
/**
 * One spelling per header for every comparison. Several servers (CGI, WSGI, Rack) read "_" and "-" as one, so
 * "content_length" is refused like "content-length" and "X_Key" clashes with "X-Key".
 */
export const apiHeaderKey = (name: string) => name.toLowerCase().replaceAll("_", "-");
const forbidden = (header: string) =>
  dropped.has(header) ||
  REWRITES.has(header) ||
  header.startsWith("proxy-") ||
  header.startsWith("x-forwarded-");
export function isForbiddenApiAuthHeader(name: string) {
  return name.toLowerCase() !== "authorization" && forbidden(apiHeaderKey(name));
}
// Match the short inline assignments that tool-approval/risk.ts also refuses.
const INLINE_CREDENTIAL =
  /\b(?:passwd|password|passcode|contraseña|authorization|cookie|(?:access[ _-]?|refresh[ _-]?|id[ _-]?)?token|(?:api|private)[ _-]?key|(?:client[ _-]?)?secret)["']?\s*[:=]\s*\S/iu;
const WRITE_VERB = /^(?:send|delete|remove|publish|pay|transfer|cancel)/i;
const WRITE_WORD = /(?:^|[^a-z])(?:send|delete|remove|publish|pay|transfer|cancel)(?:[^a-z]|$)/i;
/** For what a request always carries ("bulk_delete", "deleteAll"): the word anywhere, not a longer one ("payments"). */
const saysWrite = (text: string) => WRITE_WORD.test(text.replace(/([a-z])([A-Z])/gu, "$1_$2"));
/** An input with one possible value is not an input: the request says that value (`?action=delete_all`). */
export function fixedInputOf(tool: ApiTool, name: string): string | null {
  const field = tool.inputSchema.properties[name];
  const only = field && "enum" in field && field.enum?.length === 1 ? field.enum[0] : null;
  return only === null || only === undefined ? null : String(only);
}

/** The definition is already parsed and depth-bounded. Check map keys too, never retain matched text. */
export function scanApiConnectorDefinition(definition: ApiConnectorDefinition): ApiScanFinding[] {
  const findings = new Map<string, ApiScanFinding>();
  function add(code: ApiScanFinding["code"], tool?: number, count = 1) {
    const key = code + "-" + tool;
    const hit = findings.get(key);
    if (hit) hit.count += count;
    else
      findings.set(key, { code, severity: severity(code), count, ...(tool === undefined ? {} : { tool }) });
  }
  function walk(value: unknown, tool?: number) {
    if (typeof value === "string") {
      const { findings } = detectSensitive(value);
      if (hasBlockingFinding(findings)) add("secret", tool, findings.find((f) => f.kind === "secret")?.count);
      else if (INLINE_CREDENTIAL.test(value)) add("secret", tool);
      for (const code of scanTextField(value)) add(code, tool);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, tool);
    } else if (value && typeof value === "object") {
      for (const [key, field] of Object.entries(value)) {
        walk(key, tool);
        walk(field, tool);
      }
    }
  }
  if (new TextEncoder().encode(canonicalJson(definition)).length > API_DEFINITION_BYTES) add("too_large");
  const { tools, ...rest } = definition;
  walk(rest);
  const authHeader = definition.auth.kind === "api_key_header" ? definition.auth.header : "authorization";
  if (isForbiddenApiAuthHeader(authHeader)) add("header_forbidden");
  const refusedHeader = ({ name }: { name: string }) => {
    const header = apiHeaderKey(name);
    return forbidden(header) || header === apiHeaderKey(authHeader);
  };
  // The body's type follows from the body: nothing fixed ever says another one.
  const refusedFixed = (pair: { name: string }) =>
    refusedHeader(pair) || apiHeaderKey(pair.name) === "content-type";
  for (const pair of definition.fixedHeaders) if (refusedFixed(pair)) add("header_forbidden");
  // A fixed query or header may choose what an action does (`?action=delete_all`).
  const pairWrites = ({ name, value }: { name: string; value: string }) =>
    saysWrite(name) || saysWrite(value);
  const allWrite = [...definition.fixedQuery, ...definition.fixedHeaders].some(pairWrites);
  tools.forEach((tool, index) => {
    walk(tool, index);
    for (const pair of tool.headers ?? []) if (refusedFixed(pair)) add("header_forbidden", index);
    if (
      tool.method === "GET" &&
      (allWrite ||
        (tool.headers ?? []).some(pairWrites) ||
        Object.keys(tool.inputSchema.properties).some((name) => {
          const value = fixedInputOf(tool, name);
          return value !== null && pairWrites({ name, value });
        }) ||
        WRITE_VERB.test(tool.name) ||
        tool.pathTemplate.split("/").some((segment) => WRITE_VERB.test(segment)))
    )
      add("get_looks_like_write", index);
  });
  return [...findings.values()];
}
