import { API_CONNECTOR_FORMAT, ApiConnectorDefinition } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { apiPreviewOf } from "./api-drafts";
import { apiKeyProbes } from "./api-run";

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
const names = (d: ApiConnectorDefinition, except?: string) => apiKeyProbes(d, except).map((p) => p.tool.name);

describe("the reads a key is tried with (ADR-0194)", () => {
  it("takes three at most, its own check first, never one that needs an input nor the refused one", () => {
    const d = definition({
      keyCheck: "me",
      tools: [
        read("a", "/a"),
        read("b", "/b"),
        read("search", "/search", ["q"]),
        read("c", "/c"),
        read("me", "/me"),
      ],
    });
    expect(names(d)).toEqual(["me", "a", "b"]);
    expect(names(d, "me")).toEqual(["a", "b", "c"]);
  });
  it("never runs a read that looks like a change, not even as the draft's own check", () => {
    const d = definition({
      keyCheck: "send_report",
      tools: [read("send_report", "/report"), read("purge", "/cache/delete"), read("ok", "/ok")],
    });
    expect(names(d)).toEqual(["ok"]);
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
