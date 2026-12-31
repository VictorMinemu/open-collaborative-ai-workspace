import { describe, expect, it } from "vitest";
import {
  API_CONNECTOR_FORMAT,
  API_DEFINITION_ISSUE_CODES,
  ApiConnectorDefinition,
  isApiDestructive,
  isApiWrite,
} from "./api-connector";

const input = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const get = {
  name: "read_item",
  description: "Read one",
  method: "GET",
  pathTemplate: "/items/{id}",
  inputSchema: input,
  readOnly: true,
};
const def = {
  format: API_CONNECTOR_FORMAT,
  name: "Items",
  baseUrl: "https://items.example/api",
  auth: { kind: "bearer" },
  tools: [get],
};
const obj = (v: unknown) => ({ type: "object", properties: { entry: v } });
const schema = (v: unknown) => ({
  tools: [
    { ...get, pathTemplate: "/items", method: "POST", readOnly: false, body: ["entry"], inputSchema: obj(v) },
  ],
});
const tool = (patch: object) => ({ tools: [{ ...get, ...patch }] });
describe("API definition", () => {
  it.each([
    { kind: "api_key_header", header: "X-Api-Key" },
    { kind: "api_key_header", header: "Authorization", prefix: "Token " },
    { kind: "api_key_query", param: "api_key" },
    { kind: "bearer" },
    { kind: "basic" },
    ...["authorization_code", "client_credentials"].map((flow) => ({
      kind: "oauth_company_app",
      flow,
      tokenUrl: "https://items.example/token",
      authorizationUrl: "https://items.example/allow",
      scopes: ["read"],
    })),
  ])("accepts $kind", (auth) => {
    const parsed = ApiConnectorDefinition.parse({ ...def, auth });
    expect(parsed.tools[0]?.inputSchema.additionalProperties).toBe(false);
    expect(isApiWrite(parsed.tools[0]!)).toBe(false);
    expect(isApiDestructive({ ...parsed.tools[0]!, method: "DELETE" })).toBe(true);
    expect(ApiConnectorDefinition.parse(parsed)).toEqual(parsed);
  });
  it.each([
    { type: "array", items: obj({ type: "number", minimum: 1, maximum: 5 }) },
    { type: "array", items: { type: "boolean" } },
    { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
    { type: ["string", "null"], pattern: "^[a-z]+$", minLength: 1, maxLength: 5, enum: ["foo", "bar"] },
    obj(obj({ type: "integer", enum: [1, 2] })),
  ])("accepts bounded nested input %j", (value) => {
    expect(ApiConnectorDefinition.safeParse({ ...def, ...schema(value) }).success).toBe(true);
  });
  const cases: [string, object][] = [
    ["schema_unsupported", { bad: "NEVER_ECHO" }],
    ["schema_unsupported", tool({ bad: 1 })],
    ...["PUT", "PATCH", "POST", "DELETE"].map((method): [string, object] => [
      "readonly_not_get",
      tool({ method }),
    ]),
    ["placeholder_unknown", tool({ pathTemplate: "/{x}" })],
    ["placeholder_optional", tool({ inputSchema: { ...input, required: [] } })],
    ["placeholder_unknown", tool({ inputSchema: { ...input, properties: { id: { type: "boolean" } } } })],
    ["placeholder_partial", tool({ pathTemplate: "/a{id}" })],
    ...["bad", "/..", "//", "/a\\b", "/a%20", "/x?", "/x#", "/with space", "/x\n"].map(
      (pathTemplate): [string, object] => ["path_unsafe", tool({ pathTemplate })],
    ),
    ["mapping_conflict", tool({ query: ["id"] })],
    ["mapping_conflict", tool({ body: ["id"] })],
    ["mapping_conflict", tool({ method: "POST", readOnly: false, pathTemplate: "/items" })],
    [
      "mapping_conflict",
      { fixedQuery: [{ name: "id", value: "1" }], ...tool({ pathTemplate: "/items", query: ["id"] }) },
    ],
    ["mapping_conflict", { tools: [get, get] }],
    ["too_large", { tools: Array(201).fill(get) }],
    ["too_large", tool({ description: "a".repeat(1025) })],
    ["too_large", schema(obj(obj(obj({ type: "string" }))))],
    [
      "too_large",
      tool({
        inputSchema: {
          ...input,
          properties: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, { type: "string" }])),
        },
      }),
    ],
    ...[
      { enum: Array(65).fill("x") },
      { enum: ["a".repeat(129)] },
      { maxLength: 8193 },
      { pattern: "a".repeat(201) },
    ].map((patch): [string, object] => ["too_large", schema({ type: "string", ...patch })]),
    ["too_large", schema({ type: "array", maxItems: 101, items: { type: "string" } })],
    ...["[", "^(a+)+$", "a*a*a*a*b", "^a?a?a?a?b", "^a{1,99}a{1,99}$", "^a{1000000}$"].map(
      (pattern): [string, object] => ["schema_unsupported", schema({ type: "string", pattern })],
    ),
    [
      "too_large",
      tool({
        inputSchema: {
          ...input,
          properties: Object.fromEntries(
            Array.from({ length: 32 }, (_, i) => [
              i === 0 ? "id" : "p" + i,
              { type: "string", description: "x".repeat(600) },
            ]),
          ),
        },
      }),
    ],
    ...["$ref", "oneOf", "anyOf", "allOf", "not", "patternProperties", "additionalProperties"].map(
      (key): [string, object] => ["schema_unsupported", tool({ inputSchema: { ...input, [key]: true } })],
    ),
    [
      "mapping_conflict",
      tool({
        pathTemplate: "/",
        query: ["id"],
        inputSchema: { ...input, properties: { id: { type: ["string", "null"] } } },
      }),
    ],
    ...[
      "https://user:passwd@example.org",
      "https://example.org?x",
      "https://example.org#test",
      "data:text/plain,x",
    ].map((baseUrl): [string, object] => ["base_url_invalid", { baseUrl }]),
    ["key_check_invalid", { keyCheck: "unknown" }],
    ["key_check_invalid", { keyCheck: "read_item" }],
    ["key_check_invalid", { keyCheck: "read_item", ...tool({ readOnly: false }) }],
  ];
  it.each(cases)("refuses %s without echoing values %#", (code, patch) => {
    const parsed = ApiConnectorDefinition.safeParse({ ...def, ...patch });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const codes = parsed.error.issues.map((i) => (i.code === "custom" ? i.params?.code : null));
      expect(codes).toContain(code);
      for (const c of codes) expect(API_DEFINITION_ISSUE_CODES).toContain(c);
      expect(JSON.stringify(parsed.error.issues)).not.toContain("NEVER_ECHO");
    }
  });
});
