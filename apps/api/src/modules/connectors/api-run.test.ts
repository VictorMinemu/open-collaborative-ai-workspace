import { API_CONNECTOR_FORMAT, ApiConnectorDefinition } from "@ocw/contracts";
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
  it("is never one whose fixed query names a change", () => {
    const d = definition({ fixedQuery: [{ name: "action", value: "delete_all" }], keyCheck: "list_orders" });
    expect(apiKeyCheck(d)).toBeNull();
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
