import { readFileSync } from "node:fs";
import { AgentChannelApiDraftResponse, ApiConnectorDefinition } from "@ocw/contracts";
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
  expect(r.total).toBe(2000);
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
  expect(r.dropped).toEqual([{ key: header, reason: "schema_unsupported" }]);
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
it.each([
  ["alias-bomb.yaml", "spec_invalid"],
  ["swagger2.json", "unsupported_spec"],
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
  expect(await openApiIndex(Buffer.alloc(4194305), { specUrl })).toMatchObject({ code: "spec_too_large" });
  const all = await Promise.all(Array.from({ length: 6 }, () => openApiIndex(sample, { specUrl })));
  expect(all).toContainEqual(expect.objectContaining({ code: "parser_busy" }));
  expect(readFileSync(new URL("./openapi-worker.mjs", import.meta.url), "utf8")).not.toMatch(
    /node:(?:http|net|tls|dns)|fetch\s*\(/u,
  );
});
it.each(["path", "operation"])(
  "honours %s server overrides and refuses a selection across bases",
  async (level) => {
    const doc = JSON.parse(sample.toString());
    const row = doc.paths["/v1/items"];
    (level === "path" ? row : row.post).servers = [{ url: "https://fake.example/custom" }];
    const bytes = Buffer.from(JSON.stringify(doc));
    expect(await openApiCandidate(bytes, { specUrl, include: [create] })).toMatchObject({
      status: "candidate",
      definition: { baseUrl: "https://fake.example/custom" },
    });
    expect(await openApiCandidate(bytes, { specUrl, include: [create, get] })).toMatchObject({
      status: "refused",
      code: "spec_invalid",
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
