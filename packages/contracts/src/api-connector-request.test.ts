import { expect, it } from "vitest";
import { API_CONNECTOR_FORMAT, ApiConnectorDefinition } from "./api-connector";
import { buildApiRequest, subsetToZod } from "./api-connector-request";

const base = {
  format: API_CONNECTOR_FORMAT,
  name: "Items",
  baseUrl: "https://items.example/rest/",
  fixedHeaders: [{ name: "X-Version", value: "v1" }],
  fixedQuery: [{ name: "mode", value: "all" }],
  auth: { kind: "api_key_header", header: "X-Key" },
};
const tool = {
  name: "get_item",
  description: "Read item",
  method: "GET",
  pathTemplate: "/v1/items/{id}",
  readOnly: true,
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
    required: ["id"],
  },
  query: ["tags"],
};
const parse = (patch: object = {}) =>
  ApiConnectorDefinition.parse({ ...base, tools: [{ ...tool, ...patch }] });
it.each([
  "..",
  ".",
  "",
  "%2e%2e",
  "%2E%2E%2F",
  "a/b",
  "a\\b",
  "?x=1",
  "#f",
  "//example.org",
  "@example.org",
  "https://example.org",
  "../admin",
  "../../admin",
  "..%2f",
  "．．",
  "\t",
  "\0",
  "\r",
  "\n",
  "x".repeat(257),
  "\u200d",
  "\ud800",
  ";jsessionid=1",
  "∕",
  1,
  -1,
  0,
  true,
  "A+B",
  "🍓",
  "a b",
  "normal",
])("keeps a value within one path segment %#", (id) => {
  const result = buildApiRequest(parse(), tool.name, { id });
  if (!result.ok) {
    expect(["arguments_invalid", "path_value_invalid", "origin_escape"]).toContain(result.code);
    return;
  }
  expect(typeof id).toBe("string");
  expect(result.request.url.origin).toBe("https://items.example");
  expect(result.request.url.pathname).toBe(`/rest/v1/items/${encodeURIComponent(String(id))}`);
});
it("keeps constants, repeats query and leaves auth to the caller", () => {
  const r = buildApiRequest(parse(), tool.name, { id: "../admin", tags: ["a", "b & c"] });
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.request.url.href).toBe(
    "https://items.example/rest/v1/items/..%2Fadmin?mode=all&tags=a&tags=b+%26+c",
  );
  expect(r.request.headers).toEqual({ "X-Version": "v1", accept: "application/json" });
  expect(r.request.body).toBeUndefined();
  expect(buildApiRequest(parse(), tool.name, { id: "x", mode: "override" })).toMatchObject({
    code: "arguments_invalid",
  });
  expect(buildApiRequest(parse(), tool.name, { id: "x", tags: ["a".repeat(2050)] })).toMatchObject({
    code: "url_too_long",
  });
  expect(buildApiRequest(parse(), "other", {})).toMatchObject({ code: "unknown_tool" });
});
it("validates the closed argument shape", () => {
  const v = subsetToZod(
    parse({
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", pattern: "^x", format: "email", enum: ["x1", "x2", "bad"] },
          n: { type: "integer", minimum: 1, maximum: 3 },
        },
        required: ["id"],
      },
      query: ["n"],
    }).tools[0]!.inputSchema,
  );
  expect(v.safeParse({ id: "x1", n: 3 }).success).toBe(true);
  for (const invalid of [{}, { id: "bad" }, { id: "x3" }, { id: "x1", n: 4 }, { id: "x1", extra: true }])
    expect(v.safeParse(invalid).success).toBe(false);
});
it("sends only mapped JSON values and bounds bytes", () => {
  const d = parse({ method: "POST", readOnly: false, query: [], body: ["tags"] });
  const r = buildApiRequest(d, tool.name, { id: "1", tags: ["a"] });
  expect(r).toMatchObject({
    ok: true,
    request: { body: '{"tags":["a"]}', headers: { "content-type": "application/json" } },
  });
  expect(buildApiRequest(d, tool.name, { id: "1", tags: Array(9).fill("a".repeat(8000)) })).toMatchObject({
    code: "body_too_large",
  });
});
