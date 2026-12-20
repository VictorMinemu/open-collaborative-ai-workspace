import { afterAll, beforeAll, expect, it } from "vitest";
import { startMcpIssuer } from "../../testing-mcp-issuer";
import { discoverMcpIssuer } from "./oauth-discovery";

let server: Awaited<ReturnType<typeof startMcpIssuer>>;
beforeAll(async () => {
  server = await startMcpIssuer();
});
afterAll(() => server?.stop());
it("loads only the exact pinned discovery endpoint over checked TLS", async () => {
  expect(server.counts.discovery).toBe(0);
  const discovery = await discoverMcpIssuer(server.core);
  expect(discovery?.issuer).toBe(server.policy.issuer);
  expect(server.counts.discovery).toBe(1);
  expect(server.counts.keys + server.counts.introspection + server.counts.token).toBe(0);
});
it("rejects endpoint drift, incompatible capabilities, redirects, invalid media, excess and outages", async () => {
  const wrong = "https://elsewhere.ocw.test/other";
  for (const key of [
    "issuer",
    "authorization_endpoint",
    "token_endpoint",
    "introspection_endpoint",
    "jwks_uri",
  ]) {
    server.controls.metadata = { [key]: wrong };
    expect(await discoverMcpIssuer(server.core)).toBeNull();
  }
  for (const value of [
    { subject_types_supported: ["pairwise"] },
    { grant_types_supported: ["password"] },
    { response_types_supported: ["id_token"] },
    { authorization_response_iss_parameter_supported: false },
    { code_challenge_methods_supported: ["plain"] },
    { id_token_signing_alg_values_supported: ["none"] },
    { introspection_endpoint_auth_methods_supported: ["none"] },
  ]) {
    server.controls.metadata = value;
    expect(await discoverMcpIssuer(server.core)).toBeNull();
  }
  server.controls.metadata = {};
  for (const mode of ["redirect", "oversize", "text", "outage"] as const) {
    server.controls.discovery = mode;
    expect(await discoverMcpIssuer(server.core)).toBeNull();
  }
  expect(server.counts.unknown).toBe(0);
  server.controls.discovery = "ok";
  expect((await discoverMcpIssuer(server.core)) !== null).toBe(true);
});
