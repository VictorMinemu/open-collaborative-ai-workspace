import {
  API_CONNECTOR_FORMAT,
  API_CONNECTOR_LIMITS,
  ApiConnectorDefinition,
  type ApiTool,
  jsonBytes,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { openApiCandidate } from "./openapi-parse";

/** ADR-0204: a connection grows by parts. What it has is never changed by adding to it. */
const specUrl = "https://docs.example/orders.json";
const tool = (more: Partial<ApiTool> = {}) => ({
  name: "list_items",
  description: "In the agent's own words",
  method: "GET" as const,
  pathTemplate: "/v1/items",
  inputSchema: {
    type: "object" as const,
    properties: {},
    required: [],
    additionalProperties: false as const,
  },
  query: [],
  body: [],
  readOnly: false,
  ...more,
});
const base = (more: object = {}) =>
  ApiConnectorDefinition.parse({
    format: API_CONNECTOR_FORMAT,
    name: "Shop",
    baseUrl: "https://shop.example/api",
    auth: { kind: "bearer" },
    fixedHeaders: [{ name: "Shop-Version", value: "2" }],
    keyCheck: undefined,
    tools: [tool()],
    ...more,
  });
const doc = (paths: object, extra: object = {}) =>
  Buffer.from(
    JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Orders" },
      servers: [{ url: "https://shop.example/api" }],
      components: { securitySchemes: { key: { type: "http", scheme: "bearer" } } },
      security: [{ key: [] }],
      paths,
      ...extra,
    }),
  );
const orders = {
  "/v1/items": {
    get: { operationId: "listItems", summary: "Other words" },
    post: { operationId: "createItem" },
  },
  "/v1/orders": { get: { operationId: "listOrders" } },
};
const add = async (bytes: Uint8Array, to: ApiConnectorDefinition = base(), options: object = {}) => {
  const r = await openApiCandidate(bytes, { specUrl, include: "all", base: to, ...options });
  if (r.status !== "candidate") throw Error(JSON.stringify(r));
  return r;
};
const names = (d: ApiConnectorDefinition) => d.tools.map((t) => t.name);

describe("adding actions to a connection", () => {
  it("joins the new ones and leaves everything it had as it was", async () => {
    const to = base();
    const r = await add(doc(orders), to);
    expect(names(r.definition)).toEqual(["list_items", "create_item", "list_orders"]);
    expect({ ...r.definition, tools: r.definition.tools.slice(0, 1) }).toEqual(to);
    expect(r).toMatchObject({ added: 2, already: 1, total: 3, dropped: [] });
    // The same again adds nothing, and says so.
    expect(
      await openApiCandidate(doc(orders), { specUrl, include: "all", base: r.definition }),
    ).toMatchObject({ status: "refused", code: "nothing_new" });
  });

  it("gives another name to a different action with the same one, never its place", async () => {
    const clash = {
      "/v2/items": { get: { operationId: "listItems" }, delete: { operationId: "removeItem" } },
    };
    const r = await add(doc(clash), undefined, { names: { "DELETE /v2/items": "list_items" } });
    expect(r.definition.tools.map((t) => [t.name, t.method, t.pathTemplate])).toEqual([
      ["list_items", "GET", "/v1/items"],
      ["list_items_2", "GET", "/v2/items"],
      ["list_items_3", "DELETE", "/v2/items"],
    ]);
  });

  it("keeps the address: a longer one becomes part of the path, another one is refused", async () => {
    const at = (url: string) => doc(orders, { servers: [{ url }] });
    const r = await add(at("https://shop.example/api/store"));
    expect(r.definition.baseUrl).toBe("https://shop.example/api");
    expect(r.definition.tools.at(-1)?.pathTemplate).toBe("/store/v1/orders");
    expect(r).toMatchObject({ added: 3, already: 0 });
    // The document's address may have the words of the connection's in another place.
    const known = await add(at("https://shop.example"), base({ baseUrl: "https://shop.example" }));
    expect(known).toMatchObject({ added: 2, already: 1 });
    for (const url of [
      "https://shop.example",
      "https://shop.example/apis",
      "https://other.example/api",
      "https://shop.example:444/api",
    ])
      expect(await openApiCandidate(at(url), { specUrl, include: "all", base: base() })).toMatchObject({
        status: "refused",
        code: "other_service",
      });
    // The company's own server, said by the agent: it must still be the connection's.
    const baseUrl = "https://shop.example/api";
    expect((await add(at("https://cloud.example"), undefined, { baseUrl })).definition.baseUrl).toBe(baseUrl);
    expect(
      await openApiCandidate(at("https://shop.example/api"), {
        specUrl,
        include: "all",
        base: base(),
        baseUrl: "https://evil.example",
      }),
    ).toMatchObject({ code: "other_service" });
  });

  it("keeps the read that tries the key, and takes one only where there is none", async () => {
    const to = base({ tools: [tool({ readOnly: true })], keyCheck: "list_items" });
    expect((await add(doc(orders), to, { keyCheck: "GET /v1/orders" })).definition.keyCheck).toBe(
      "list_items",
    );
    const none = await add(doc(orders), undefined, { keyCheck: "GET /v1/orders" });
    expect(none.definition.keyCheck).toBe("list_orders");
  });

  it("does not take the same path at another address for an action it has", async () => {
    const other = doc({ "/v1/items": { get: {} } }, { servers: [{ url: "https://other.example/api" }] });
    expect(await openApiCandidate(other, { specUrl, include: "all", base: base() })).toMatchObject({
      status: "refused",
      code: "other_service",
    });
  });

  it("keeps the kind of key, and leaves out by name what needs another one", async () => {
    const components = {
      securitySchemes: {
        admin: { type: "apiKey", in: "header", name: "X-Admin" },
        key: { type: "http", scheme: "bearer" },
      },
    };
    const paths = {
      ...orders,
      "/admin/users": { get: { security: [{ admin: [] }] } },
    };
    const r = await add(doc(paths, { components }));
    expect(r.definition.auth).toEqual({ kind: "bearer" });
    expect(r.dropped).toEqual([{ key: "GET /admin/users", reason: "other_sign_in" }]);
    // A document that describes only other sign-ins does not change the connection's; the agent is told.
    const other = await add(
      doc(orders, { components: { securitySchemes: { key: components.securitySchemes.admin } } }),
    );
    expect(other.definition.auth).toEqual({ kind: "bearer" });
    expect(other.signIns).toEqual([{ kind: "api_key_header", name: "X-Admin" }]);
  });

  it("leaves out one that clashes with what the connection always sends, not the rest", async () => {
    const param = (name: string, value: string) => ({
      name,
      in: "header",
      required: true,
      schema: { type: "string", enum: [value] },
    });
    const r = await add(
      doc({
        "/v1/same": { get: { parameters: [param("shop-version", "2")] } },
        "/v1/other": { get: { parameters: [param("Shop-Version", "3")] } },
        "/v1/region": { get: { parameters: [{ name: "region", in: "query", schema: { type: "string" } }] } },
      }),
      base({ fixedQuery: [{ name: "region", value: "eu" }] }),
    );
    expect(r.definition.tools.map((t) => t.pathTemplate)).toEqual(["/v1/items", "/v1/same"]);
    expect(r.dropped).toEqual([
      { key: "GET /v1/other", reason: "header_parameter" },
      { key: "GET /v1/region", reason: "schema_unsupported" },
    ]);
  });

  it("never holds more than one connection may, and never cuts what was there", async () => {
    const long = (i: number) =>
      tool({ name: `old_${i}`, pathTemplate: `/old/${i}`, description: "o".repeat(1000) });
    const many = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`/new/${i}`, { get: { summary: "n".repeat(300) } }]),
    );
    const to = base({ tools: Array.from({ length: 150 }, (_, i) => long(i)) });
    const r = await add(doc(many), to);
    expect(r.definition.tools).toHaveLength(API_CONNECTOR_LIMITS.tools);
    expect(r.definition.tools.slice(0, 150)).toEqual(to.tools);
    expect(jsonBytes(r.definition)).toBeLessThanOrEqual(API_CONNECTOR_LIMITS.definitionBytes);
    expect(
      await openApiCandidate(doc(orders), { specUrl, include: "all", base: r.definition }),
    ).toMatchObject({ status: "refused", code: "connection_full" });
  });
});
