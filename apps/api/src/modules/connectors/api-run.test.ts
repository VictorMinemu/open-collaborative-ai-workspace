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
  it("names every other host a credential goes to", () => {
    expect(preview(oauth("https://login.elsewhere.example/token"))).toMatchObject({
      host: "api.shop.example",
      signInHosts: ["login.elsewhere.example"],
    });
    expect(
      preview(oauth("https://token.elsewhere.example/t", "https://login.elsewhere.example/a")).signInHosts,
    ).toEqual(["token.elsewhere.example", "login.elsewhere.example"]);
  });
  it("adds nothing when the key only goes to the service", () => {
    expect(preview(definition()).signInHosts).toBeUndefined();
    expect(preview(oauth("https://api.shop.example/token")).signInHosts).toBeUndefined();
  });
});
