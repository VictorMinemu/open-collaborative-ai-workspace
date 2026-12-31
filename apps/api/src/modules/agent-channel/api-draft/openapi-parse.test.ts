import { readFileSync } from "node:fs";
import {
  AgentChannelApiDraftResponse,
  API_DRAFT_LIMITS,
  ApiConnectorDefinition,
  hasBlockingApiFinding,
  scanApiConnectorDefinition,
} from "@ocw/contracts";
import { expect, it } from "vitest";
import { openApiCandidate, openApiIndex } from "./openapi-parse";

const fixture = (name: string) =>
  readFileSync(new URL(`../../../../../../infra/fake-model/fixtures/openapi/${name}`, import.meta.url));
const specUrl = "https://fake.example/rest/openapi.json";
const list = "GET /v1/items",
  get = "GET /v1/items/{id}",
  create = "POST /v1/items",
  header = "GET /v1/headers";
const include = [list, get, create, header];
const sample = fixture("items.json");
it("indexes JSON and YAML with bounded summaries and only GET as a possible read", async () => {
  const json = await openApiIndex(sample, { specUrl });
  const yaml = await openApiIndex(fixture("items.yaml"), { specUrl });
  if (json.status !== "index" || yaml.status !== "index") throw Error("missing index");
  expect(AgentChannelApiDraftResponse.parse(json)).toMatchObject({ total: 6, truncated: false });
  expect(json.operations.map((o) => o.key)).toEqual(yaml.operations.map((o) => o.key));
  for (const row of json.operations) expect(row.readOnlyCandidate).toBe(row.key.startsWith("GET "));
  expect(await openApiIndex(sample, { specUrl, filter: "GETITEM" })).toMatchObject({
    total: 1,
    operations: [{ key: get }],
  });
});
it("limits scanning, rows and UTF8 bytes", async () => {
  const paths = Object.fromEntries(
    Array.from({ length: 3000 }, (_, i) => [`/item/${i}`, { get: { summary: "Á".repeat(300) } }]),
  );
  const r = await openApiIndex(Buffer.from(JSON.stringify({ openapi: "3.0.2", paths })), { specUrl });
  if (r.status !== "index") throw Error("missing index");
  // The whole document is counted, although only the first 2,000 are read.
  expect(r.total).toBe(3000);
  expect(r.truncated).toBe(true);
  expect(r.operations.length).toBeLessThanOrEqual(500);
  expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(32768);
});
it("converts selected operations, resolves local refs and merges allOf", async () => {
  const r = await openApiCandidate(sample, { specUrl, include, keyCheck: list });
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  expect(ApiConnectorDefinition.parse(r.definition)).toMatchObject({
    name: "Fake Items",
    baseUrl: "https://fake.example/rest",
    auth: { kind: "api_key_header", header: "X-Api-Key" },
    keyCheck: "list_items",
    tools: [
      { name: "list_items", query: ["limit"] },
      { name: "get_item", inputSchema: { required: ["id"], properties: { id: { type: "string" } } } },
      { name: "create_item", body: ["name", "note"], readOnly: false, inputSchema: { required: ["name"] } },
    ],
  });
  expect(r.dropped).toEqual([{ key: header, reason: "header_parameter" }]);
  expect(r.total).toBe(6);
});
it("allows naming selected tools, reporting bad overrides through the contract", async () => {
  expect(
    await openApiCandidate(sample, {
      specUrl,
      include: [list],
      names: { [list]: "browse" },
      descriptions: { [list]: "Look up items" },
    }),
  ).toMatchObject({
    status: "candidate",
    definition: { tools: [{ name: "browse", description: "Look up items" }] },
  });
  expect(
    await openApiCandidate(sample, { specUrl, include: [list], names: { [list]: "Bad name" } }),
  ).toMatchObject({ status: "refused", code: "api_definition_invalid", issues: expect.any(Array) });
});
it.each([
  ["external-ref.json", "external_ref"],
  ["ref-cycle.json", "ref_cycle"],
])("drops the affected operation for %s", async (name, reason) => {
  expect(await openApiCandidate(fixture(name), { specUrl, include: [list, create] })).toMatchObject({
    status: "candidate",
    dropped: [{ key: create, reason }],
    definition: { tools: [{ name: "list_items" }] },
  });
});
it("never lets an example in the documentation refuse the whole service", async () => {
  const doc = JSON.parse(sample.toString());
  const row = doc.paths["/v1/items"];
  const example = "```\ncurl -H 'Authorization: 1234567890' https://fake.example\n```";
  // An example of a call in the text, as Chatwoot's document has: the action stays, without that text.
  row.get.description = `List the items.\n\n${"Read this first. ".repeat(12)}\n${example}`;
  row.post.description = example;
  // The same where it is not only wording: that action leaves, and is named.
  doc.paths["/v1/items/{id}"].get.parameters = [
    { name: "id", in: "path", required: true, schema: { type: "string", enum: ["password: hunter22"] } },
  ];
  const r = await openApiCandidate(Buffer.from(JSON.stringify(doc)), {
    specUrl,
    include: [list, create, get],
  });
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  expect(r.definition.tools.map((t) => t.name)).toEqual(["list_items", "create_item"]);
  expect(r.definition.tools[0]?.description).toMatch(/^List the items\./u);
  expect(r.definition.tools[1]?.description).toBe("create_item");
  expect(r.dropped).toEqual([{ key: get, reason: "unsafe_text" }]);
  expect(hasBlockingApiFinding(scanApiConnectorDefinition(r.definition))).toBe(false);
});
it("counts and names what is in another file or cannot be read, never a part as the whole", async () => {
  const doc = JSON.parse(sample.toString());
  doc.paths["/v1/orders"] = { $ref: "./orders.yaml" };
  doc.paths["/v1/bad path"] = { get: { responses: {} }, post: { responses: {} } };
  doc.paths["x-notes"] = { get: {} };
  const bytes = Buffer.from(JSON.stringify(doc));
  const r = await openApiCandidate(bytes, { specUrl, include: "all" });
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  expect(r.total).toBe(9);
  expect(r.dropped).toContainEqual({ key: "ANY /v1/orders", reason: "external_ref" });
  expect(await openApiIndex(bytes, { specUrl })).toMatchObject({ total: 9 });
  // However many there are, they take no action's place.
  const elsewhere = Array.from({ length: 300 }, (_, i) => [`/other/${i}`, { $ref: "./other.yaml" }]);
  doc.paths = { ...Object.fromEntries(elsewhere), ...JSON.parse(sample.toString()).paths };
  const all = await openApiCandidate(Buffer.from(JSON.stringify(doc)), { specUrl, include: "all" });
  if (all.status !== "candidate") throw Error(JSON.stringify(all));
  expect(all.total).toBe(306);
  expect(all.definition.tools.length).toBeGreaterThan(2);
});
it.each([
  ["alias-bomb.yaml", "spec_invalid"],
  ["cookie-auth.json", "unsupported_auth"],
])("refuses %s", async (name, code) => {
  expect(await openApiCandidate(fixture(name), { specUrl, include: [list] })).toMatchObject({
    status: "refused",
    code,
  });
});
it.each(["ftp://example.org", "https://{name}.example.org"])("refuses bad server %s", async (url) => {
  const doc = JSON.parse(sample.toString());
  doc.servers = [{ url }];
  expect(
    await openApiCandidate(Buffer.from(JSON.stringify(doc)), { specUrl, include: [list] }),
  ).toMatchObject({ code: "spec_invalid" });
});
it("limits inputs and queued work, and has no network dependencies", async () => {
  expect(await openApiIndex(Buffer.alloc(API_DRAFT_LIMITS.specBytes + 1), { specUrl })).toMatchObject({
    code: "spec_too_large",
  });
  const all = await Promise.all(Array.from({ length: 6 }, () => openApiIndex(sample, { specUrl })));
  expect(all).toContainEqual(expect.objectContaining({ code: "parser_busy" }));
  expect(readFileSync(new URL("./openapi-worker.mjs", import.meta.url), "utf8")).not.toMatch(
    /node:(?:http|net|tls|dns)|fetch\s*\(/u,
  );
});
it.each(["path", "operation"])(
  "honours %s server overrides and leaves out, by name, an action at another address",
  async (level) => {
    const doc = JSON.parse(sample.toString());
    const row = doc.paths["/v1/items"];
    (level === "path" ? row : row.post).servers = [{ url: "https://fake.example/custom" }];
    const bytes = Buffer.from(JSON.stringify(doc));
    expect(await openApiCandidate(bytes, { specUrl, include: [create] })).toMatchObject({
      status: "candidate",
      definition: { baseUrl: "https://fake.example/custom" },
    });
    expect(await openApiCandidate(bytes, { specUrl, include: [get, create] })).toMatchObject({
      status: "candidate",
      definition: { baseUrl: "https://fake.example/rest", tools: [{ name: "get_item" }] },
      dropped: [{ key: create, reason: "other_address" }],
    });
  },
);
it.each([{ style: "form", explode: false }, { style: "spaceDelimited" }, { style: "deepObject" }])(
  "does not rewrite a required array's query style %j",
  async (style) => {
    const doc = JSON.parse(sample.toString());
    doc.paths["/v1/items"].get.parameters = [
      {
        name: "ids",
        in: "query",
        required: true,
        schema: { type: "array", items: { type: "integer" } },
        ...style,
      },
    ];
    expect(
      await openApiCandidate(Buffer.from(JSON.stringify(doc)), { specUrl, include: [list] }),
    ).toMatchObject({ status: "refused", code: "spec_invalid" });
  },
);

/** ADR-0194: the shapes real documents have. One bad action is left out and named; it never takes the rest with it. */
const paths = (extra: object = {}) => ({
  openapi: "3.1.0",
  info: { title: "Helpdesk" },
  servers: [{ url: "https://help.example/" }],
  components: {
    securitySchemes: {
      personal: { type: "apiKey", in: "header", name: "api_access_token" },
      personalBearer: { type: "http", scheme: "bearer" },
      platform: { type: "apiKey", in: "header", name: "api_access_token" },
    },
  },
  paths: {
    "/api/accounts/{account_id}/tickets": {
      parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "number" } }],
      get: { operationId: "list-tickets", security: [{ personal: [] }, { personalBearer: [] }] },
      post: {
        operationId: "create-ticket",
        security: [{ personal: [] }, { personalBearer: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "title"],
                properties: {
                  id: { type: "integer", readOnly: true },
                  title: { type: "string" },
                  priority: { type: ["string", "null"], enum: ["low", "high", null] },
                  extra: { type: "object", description: "Anything else" },
                  photo: { type: "string", format: "binary" },
                  owner: { oneOf: [{ type: "integer" }, { type: "null" }] },
                },
              },
            },
          },
        },
      },
    },
    "/public/survey": { get: { operationId: "survey", security: [] } },
    "/platform/users": { get: { operationId: "platform-users", security: [{ platform: [] }] } },
    "/api/avatar": {
      post: {
        operationId: "avatar",
        security: [{ personal: [] }],
        requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object" } } } },
      },
    },
    ...extra,
  },
});
const bytesOf = (doc: object) => Buffer.from(JSON.stringify(doc));
const all = { specUrl: "https://docs.example/openapi.json", include: "all" as const };

it("reads a whole service whose key header has an underscore, and names what it leaves out", async () => {
  const r = await openApiCandidate(bytesOf(paths()), all);
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  expect(r.definition).toMatchObject({
    baseUrl: "https://help.example",
    auth: { kind: "api_key_header", header: "api_access_token" },
  });
  expect(r.definition.tools.map((t) => t.name)).toEqual(["list_tickets", "create_ticket", "survey"]);
  expect(r.definition.tools[1]?.inputSchema).toMatchObject({
    required: ["account_id", "title"],
    properties: {
      account_id: { type: "number" },
      priority: { type: ["string", "null"], enum: ["low", "high"] },
      extra: { type: "object", additionalProperties: true },
      owner: { type: ["integer", "null"] },
    },
  });
  expect(Object.keys(r.definition.tools[1]?.inputSchema.properties ?? {})).not.toContain("photo");
  expect(r.total).toBe(5);
  expect(r.dropped).toEqual([
    { key: "POST /api/avatar", reason: "file_upload" },
    { key: "GET /platform/users", reason: "other_sign_in" },
  ]);
});
it("leaves out one action with a sign-in or a path that is not one, never the document", async () => {
  const security = [{ key: [] }];
  const doc = {
    openapi: "3.0.0",
    info: { title: "Odd" },
    servers: [{ url: "https://odd.example" }],
    components: { securitySchemes: { key: { type: "http", scheme: "bearer" } } },
    security,
    paths: {
      "/ok": { get: {} },
      "/object": { get: { security: {} } },
      "/null": { get: { security: [null] } },
      "/con\u0001trol": { get: {} },
    },
  };
  const r = await openApiCandidate(bytesOf(doc), all);
  expect(r).toMatchObject({
    status: "candidate",
    total: 4,
    definition: { tools: [{ pathTemplate: "/ok" }] },
    dropped: [
      { key: "GET /object", reason: "other_sign_in" },
      { key: "GET /null", reason: "other_sign_in" },
    ],
  });
});

it("excludes what the agent names", async () => {
  const r = await openApiCandidate(bytesOf(paths()), { ...all, exclude: ["GET /public/survey"] });
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  expect(r.definition.tools.map((t) => t.name)).toEqual(["list_tickets", "create_ticket"]);
});
it("takes a constant header from the document or from the agent, never as a value chosen per call", async () => {
  const version = (schema: object) => ({
    security: [{ personal: [] }],
    parameters: [
      { name: "api-version", in: "header", required: true, schema },
      { name: "Authorization", in: "header", required: true, schema: { type: "string" } },
    ],
  });
  const doc = bytesOf(
    paths({
      "/v2/a": { get: { operationId: "a", ...version({ type: "string", default: "2024-08-13" }) } },
      "/v2/b": { get: { operationId: "b", ...version({ type: "string" }) } },
    }),
  );
  const include = ["GET /v2/a", "GET /v2/b"];
  const r = await openApiCandidate(doc, { specUrl, include });
  expect(r).toMatchObject({
    definition: { tools: [{ name: "a", headers: [{ name: "api-version", value: "2024-08-13" }] }] },
    dropped: [{ key: "GET /v2/b", reason: "header_parameter" }],
  });
  const given = await openApiCandidate(doc, { specUrl, include, headers: { "API-Version": "2025-01-01" } });
  expect(given).toMatchObject({
    definition: { tools: [{ name: "a" }, { name: "b", headers: [{ value: "2025-01-01" }] }] },
    dropped: [],
  });
});
it("asks for the address or the sign-in the document does not say, and takes them from the agent", async () => {
  const { servers: _servers, components: _components, ...bare } = paths();
  const doc = bytesOf(bare);
  expect(await openApiCandidate(doc, all)).toMatchObject({ status: "refused", code: "address_unknown" });
  const baseUrl = "https://help.company.example";
  expect(await openApiCandidate(doc, { ...all, baseUrl })).toMatchObject({ code: "unsupported_auth" });
  expect(await openApiCandidate(doc, { ...all, baseUrl, auth: { kind: "bearer" } })).toMatchObject({
    status: "candidate",
    definition: { baseUrl, auth: { kind: "bearer" } },
  });
  expect(await openApiCandidate(doc, { ...all, baseUrl, auth: { kind: "cookie" } })).toMatchObject({
    code: "api_definition_invalid",
  });
});
