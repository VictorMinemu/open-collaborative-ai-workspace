import { API_CONNECTOR_FORMAT, ApiConnectorDefinition, scanApiConnectorDefinition } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { apiPreviewOf } from "./api-drafts";
import { apiKeyCheck } from "./api-run";

const read = (name: string, pathTemplate: string, required: string[] = []) => ({
  name,
  description: name,
  method: "GET",
  pathTemplate,
  query: required,
  body: [],
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(required.map((key) => [key, { type: "string" }])),
    required,
  },
  readOnly: true,
});
const definition = (patch: object = {}) =>
  ApiConnectorDefinition.parse({
    format: API_CONNECTOR_FORMAT,
    name: "Shop",
    baseUrl: "https://api.shop.example/v1",
    auth: { kind: "bearer" },
    tools: [read("list_orders", "/orders")],
    ...patch,
  });

describe("the read a key is tried with (ADR-0194)", () => {
  it("is the one the draft named, never one the server picks", () => {
    const tools = [read("list_orders", "/orders"), read("me", "/me")];
    expect(apiKeyCheck(definition({ tools, keyCheck: "me" }))?.tool.name).toBe("me");
    expect(apiKeyCheck(definition({ tools }))).toBeNull();
  });
  it("is never one the scan warns may change data, and the card then states none", () => {
    for (const tool of [read("send_report", "/report"), read("profile", "/cache/delete")]) {
      const d = definition({ tools: [tool], keyCheck: tool.name });
      expect(apiKeyCheck(d)).toBeNull();
      expect(
        apiPreviewOf(d, { service: "Shop", outsideContent: true, warnings: [] }).keyCheck,
      ).toBeUndefined();
    }
  });
  it("is stated on the card", () => {
    const preview = (d: ApiConnectorDefinition) =>
      apiPreviewOf(d, { service: "Shop", outsideContent: true, warnings: [] }).keyCheck;
    expect(preview(definition({ keyCheck: "list_orders" }))).toEqual({
      title: "list_orders",
      path: "/v1/orders",
    });
    expect(preview(definition())).toBeUndefined();
  });
  it("is stated as it is really sent, with its fixed query and headers", () => {
    const d = definition({
      tools: [{ ...read("list_orders", "/orders"), headers: [{ name: "X-Action", value: "export" }] }],
      fixedQuery: [{ name: "do", value: "purge all" }],
      fixedHeaders: [{ name: "X-Api-Version", value: "2" }],
      keyCheck: "list_orders",
    });
    const card = apiPreviewOf(d, { service: "Shop", outsideContent: true, warnings: [] });
    const sent = { path: "/v1/orders?do=purge+all", headers: ["X-Api-Version: 2", "X-Action: export"] };
    expect(card.keyCheck).toEqual({ title: "list_orders", ...sent });
    expect(card.actions[0]).toMatchObject(sent);
    const { url } = apiKeyCheck(d)?.request ?? {};
    expect(`${url?.pathname}${url?.search}`).toBe(sent.path);
  });
  it("is never one whose fixed query or headers name a change", () => {
    for (const [name, value] of [
      ["action", "delete_all"],
      ["delete_all", "1"],
      ["action", "bulk_delete"],
      ["action", "DELETEALL"],
      ["deleteall", "1"],
    ] as const) {
      const d = (patch: object) => apiKeyCheck(definition({ ...patch, keyCheck: "list_orders" }));
      expect(d({ fixedQuery: [{ name, value }] })).toBeNull();
      expect(d({ fixedHeaders: [{ name, value }] })).toBeNull();
      expect(d({ tools: [{ ...read("list_orders", "/orders"), headers: [{ name, value }] }] })).toBeNull();
      expect(d({ fixedQuery: [{ name: "view", value: "invoices" }] })).not.toBeNull();
    }
  });
  it("lists every input of the address with what limits it, and never as something sent", () => {
    const tool = read("list_orders", "/orders/{op}", ["op", "action", "tags", "status", "page", "n"]);
    tool.query = ["action", "tags", "status", "page", "n"];
    Object.assign(tool.inputSchema.properties, {
      op: { type: "string", pattern: "^purge$" },
      action: { type: "string", enum: ["delete_all", "delete_all"] },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
      status: { type: "string", enum: Array.from({ length: 40 }, (_, i) => `state ${i}`) },
      n: { type: "integer", minimum: 7, maximum: 7 },
    });
    const d = definition({ tools: [tool] });
    const card = apiPreviewOf(d, { service: "Shop", outsideContent: true, warnings: [] }).actions[0];
    expect(card?.path).toBe("/v1/orders/{op}");
    expect(card?.inputs).toEqual([
      "op: /^purge$/",
      "action: delete_all",
      "tags: a | b",
      expect.stringMatching(/^status: state 0 \| state 1 .* \| \+\d+$/u),
      "page",
      "n: 7",
    ]);
    expect(scanApiConnectorDefinition(d)).toMatchObject([{ code: "get_looks_like_write", tool: 0 }]);
  });
  it("puts a pattern before the values it may exclude, and says when a text is cut", () => {
    const line = (field: object) => {
      const tool = read("list_orders", "/orders", ["action"]);
      Object.assign(tool.inputSchema.properties, { action: { type: "string", ...field } });
      return apiPreviewOf(definition({ tools: [tool] }), { service: "S", outsideContent: true, warnings: [] })
        .actions[0]?.inputs?.[0];
    };
    expect(line({ pattern: "^purge$", enum: ["list", "purge"] })).toBe("action: /^purge$/ | list | purge");
    expect(line({ pattern: `^${"[a-z]{0}".repeat(15)}delete_all$` })).toMatch(/… \+\d+$/u);
  });
  it("still tries a key with a read whose inputs only resemble a change", () => {
    const tool = read("list_orders", "/orders", ["sender", "payment_id", "published_after"]);
    tool.inputSchema.required = [];
    expect(apiKeyCheck(definition({ tools: [tool], keyCheck: "list_orders" }))).not.toBeNull();
    const dotted = read("chat", "/chat.delete");
    expect(apiKeyCheck(definition({ tools: [dotted], keyCheck: "chat" }))).toBeNull();
  });
  it("shows the key check without the inputs it is called without", () => {
    const tool = read("list_orders", "/orders", ["dry_run"]);
    tool.inputSchema.required = [];
    Object.assign(tool.inputSchema.properties, { dry_run: { type: "string", enum: ["true"] } });
    const card = apiPreviewOf(definition({ tools: [tool], keyCheck: "list_orders" }), {
      service: "Shop",
      outsideContent: true,
      warnings: [],
    });
    expect(card.keyCheck).toEqual({ title: "list_orders", path: "/v1/orders" });
    expect(card.actions[0]?.inputs).toEqual(["dry_run: true"]);
  });
  it("says which header or parameter carries the key", () => {
    const keyIn = (auth: object) =>
      apiPreviewOf(definition({ auth }), { service: "Shop", outsideContent: true, warnings: [] }).keyIn;
    expect(keyIn({ kind: "api_key_header", header: "X-Note" })).toBe("X-Note");
    expect(keyIn({ kind: "api_key_query", param: "token" })).toBe("?token=");
    expect(keyIn({ kind: "bearer" })).toBeUndefined();
  });
  it("cannot hide its path behind the invisible characters of a title", () => {
    const tool = { ...read("list_orders", "/orders"), title: "Orders\u202Eevil" };
    const card = apiPreviewOf(definition({ tools: [tool], keyCheck: "list_orders" }), {
      service: "Shop",
      outsideContent: true,
      warnings: [],
    });
    expect(card.keyCheck?.title).toBe("Orders⟨U+202E⟩evil");
    expect(card.actions[0]?.title).toBe("Orders⟨U+202E⟩evil");
  });
});

describe("the addresses the card states (ADR-0194)", () => {
  const preview = (d: ApiConnectorDefinition) =>
    apiPreviewOf(d, { service: "Shop", outsideContent: true, warnings: [] });
  const oauth = (tokenUrl: string, authorizationUrl?: string) =>
    definition({
      auth: {
        kind: "oauth_company_app",
        flow: authorizationUrl ? "authorization_code" : "client_credentials",
        tokenUrl,
        ...(authorizationUrl ? { authorizationUrl } : {}),
      },
    });
  it("has the path too: on a shared host it says whose the address is", () => {
    expect(preview(definition())).toMatchObject({ host: "api.shop.example", basePath: "/v1" });
    expect(preview(definition({ baseUrl: "https://api.shop.example/" })).basePath).toBeUndefined();
  });
  it("names every address of the sign-in, on the service's own host too", () => {
    expect(preview(oauth("https://login.elsewhere.example/token")).signInAt).toEqual([
      "login.elsewhere.example/token",
    ]);
    expect(
      preview(oauth("https://api.shop.example/hooks/9/t", "https://login.elsewhere.example/a")).signInAt,
    ).toEqual(["login.elsewhere.example/a", "api.shop.example/hooks/9/t"]);
    expect(preview(definition()).signInAt).toBeUndefined();
  });
  it("is refused when it is too long to be stated or called, never shortened", () => {
    const long = definition({ baseUrl: `https://api.shop.example/${"a".repeat(1900)}` });
    expect(preview(long).actions[0]?.path).toBe(`/${"a".repeat(1900)}/orders`);
    expect(() => preview(definition({ baseUrl: `https://api.shop.example/${"a".repeat(2020)}` }))).toThrow();
  });
});
