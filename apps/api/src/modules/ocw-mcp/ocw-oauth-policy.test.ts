import { expect, it } from "vitest";
import { reviewedMcp } from "../../testing-mcp-profile";
import { readMcpOAuthPolicy } from "./oauth-policy";

const { env, profile } = reviewedMcp();
const client = profile.clients[0]!;
it("requires explicit enablement and binds only reviewed metadata, endpoints and secret references", () => {
  expect(readMcpOAuthPolicy({})).toEqual({ enabled: false, operatorGeneration: 0 });
  expect(readMcpOAuthPolicy({ ...env, OCW_MCP_EXTERNAL: "off", OCW_MCP_PROFILE: "invalid" })).toEqual({
    enabled: false,
    operatorGeneration: 1,
  });
  const policy = readMcpOAuthPolicy(env);
  expect(policy).toMatchObject({
    enabled: true,
    issuer: env.OCW_MCP_ISSUER,
    resource: env.OCW_MCP_RESOURCE,
    operatorGeneration: 1,
    profile,
  });
  expect(Object.isFrozen(policy)).toBe(true);
  if (policy.enabled) expect(Object.isFrozen(policy.profile.clients[0])).toBe(true);
});
it("rejects an incomplete or ambiguous public identity before making a request", () => {
  for (const override of [
    { OCW_MCP_GENERATION: "" },
    { OCW_MCP_GENERATION: "0" },
    { OCW_MCP_GENERATION: "2.0" },
    { OCW_MCP_ISSUER: "" },
    { OCW_MCP_PROFILE: "{" },
    { OCW_MCP_ISSUER: `${env.OCW_MCP_ISSUER}/` },
    { OCW_MCP_ISSUER: "https://a:b@issuer.ocw.test" },
    { OCW_MCP_ISSUER: "http://issuer.ocw.test" },
    { OCW_MCP_RESOURCE: "https://workspace.ocw.test/x/../api/v1/ocw-mcp" },
    { OCW_MCP_RESOURCE: "https://different.ocw.test/api/v1/ocw-mcp" },
    { OCW_MCP_RESOURCE: `${env.OCW_MCP_RESOURCE}?a=b` },
    { OCW_MCP_RESOURCE: `${env.OCW_MCP_RESOURCE}/` },
    { OCW_PUBLIC_WEB_URL: "http://workspace.ocw.test" },
  ])
    expect(() => readMcpOAuthPolicy({ ...env, ...override })).toThrow(/invalid/i);
});
it("refuses extra registrations, arbitrary credential references and endpoints selected outside the issuer", () => {
  for (const override of [
    { credentials: "not-permitted" },
    { secret: "not-permitted" },
    { subjectType: "pairwise" },
    { grant: "password" },
    { tokenClass: "id_token" },
    { algorithm: "HS256" },
    { clients: [client, client] },
    { clients: [{ ...client, id: profile.linking.id }] },
    { clients: [{ ...client, redirects: ["https://client.ocw.test/*"] }] },
    { clients: [{ ...client, redirects: ["http://127.0.0.1:1234/cb"] }] },
    { clients: [{ ...client, redirects: ["https://client.ocw.test/return?next=other"] }] },
    { origins: ["*"] },
    { origins: ["https://client.ocw.test/"] },
    { origins: ["https://client.ocw.test/x"] },
    { token: profile.discovery },
    { keys: `${profile.keys}#x` },
    { introspection: "https://elsewhere.ocw.test/introspection" },
    { authorization: profile.authorization.replace("/local/", "/local-other/") },
    { linking: { ...profile.linking, redirect: "https://elsewhere.ocw.test/return" } },
    { inspector: { ...profile.inspector, secretRef: "BETTER_AUTH_SECRET" } },
  ])
    expect(() =>
      readMcpOAuthPolicy({ ...env, OCW_MCP_PROFILE: JSON.stringify({ ...profile, ...override }) }),
    ).toThrow(/invalid/i);
});

it("confines a provider's URI-shaped introspection registration to the exact canonical resource", () => {
  const configured =
    (id: string, tokenClass = "keycloak") =>
    () =>
      readMcpOAuthPolicy({
        ...env,
        OCW_MCP_PROFILE: JSON.stringify({ ...profile, tokenClass, inspector: { ...profile.inspector, id } }),
      });
  expect(configured(env.OCW_MCP_RESOURCE)()).toMatchObject({ enabled: true });
  expect(configured(env.OCW_MCP_RESOURCE, "at+jwt")).toThrow(/invalid/i);
  expect(configured(`${env.OCW_MCP_RESOURCE}/extra`)).toThrow(/invalid/i);
  expect(configured("https://other.ocw.test/api/v1/ocw-mcp")).toThrow(/invalid/i);
});
it("parses the documented public profile and fails closed when its resource changes", async () => {
  const { readFileSync } = await import("node:fs");
  const { parseEnv } = await import("node:util");
  const guide = readFileSync(new URL("../../../../../docs/keys-mcp-and-quorum.md", import.meta.url), "utf8");
  const block = (name: "dotenv" | "json") => {
    const body = guide.split(["```", name, "\n"].join(""))[1]?.split("\n```")[0];
    if (!body) throw Error("Public configuration example missing");
    return body;
  };
  const input = { ...parseEnv(block("dotenv")), OCW_MCP_PROFILE: block("json") };
  const policy = readMcpOAuthPolicy(input);
  expect(policy).toMatchObject({
    enabled: true,
    operatorGeneration: 1,
    profile: {
      tokenClass: "keycloak",
      subjectType: "public",
      grant: "authorization_code",
      algorithm: "RS256",
    },
  });
  expect(() =>
    readMcpOAuthPolicy({ ...input, OCW_MCP_RESOURCE: "https://other.example.org/api/v1/ocw-mcp" }),
  ).toThrow("Invalid external MCP configuration");
});
