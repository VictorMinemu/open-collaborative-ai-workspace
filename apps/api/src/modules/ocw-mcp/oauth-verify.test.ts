import { afterAll, beforeAll, expect, it } from "vitest";
import { fixtureAuthorization } from "../../testing-mcp-client";
import { startMcpIssuer } from "../../testing-mcp-issuer";
import { parseMcpBearer, verifyMcpBearer } from "./oauth-verify";

let server: Awaited<ReturnType<typeof startMcpIssuer>>;
beforeAll(async () => {
  server = await startMcpIssuer();
});
afterAll(() => server?.stop());
it("accepts only one standard authorization header and no other credential", () => {
  const header = ["Authorization", "Bearer first.value.only"];
  expect(parseMcpBearer(header, "/api/v1/ocw-mcp") !== null).toBe(true);
  for (const supplied of [
    [...header, ...header],
    [...header, "Cookie", "anything"],
    [...header, "Proxy-Authorization", "anything"],
    ["authorization", "Basic unavailable"],
    ["authorization", "Bearer first, second"],
    [],
  ]) {
    expect(parseMcpBearer(supplied, "/api/v1/ocw-mcp") === null).toBe(true);
  }
  expect(parseMcpBearer(header, "/api/v1/ocw-mcp?access_token=invalid") === null).toBe(true);
});
it("returns a bounded identity fact for one active access token, refreshes keys on rotation", async () => {
  const issue = async () => (await fixtureAuthorization(server)).access_token;
  const valid = await issue();
  const proof = await verifyMcpBearer(server.core, valid);
  expect(proof?.scopes).toEqual(["identity:read"]);
  expect(proof?.clientId).toBe("desktop-1");
  expect(proof?.subjectKey).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(proof).includes(valid)).toBe(false);
  expect(JSON.stringify(proof).includes(server.subject)).toBe(false);
  await server.rotate();
  expect((await verifyMcpBearer(server.core, valid)) === null).toBe(true);
  expect(!!(await verifyMcpBearer(server.core, await issue()))).toBe(true);
});
it("refuses non-access classes, invalid lifetimes, unknown clients, ambiguous audience, scopes and keys", async () => {
  const now = Math.floor(Date.now() / 1000);
  const wrong = "https://other.ocw.test";
  for (const changes of [
    { iss: wrong },
    { aud: wrong },
    { aud: [server.policy.resource, wrong] },
    { sub: "" },
    { client_id: "unknown" },
    { client_id: "linker-1" },
    { azp: "other" },
    { iat: now + 20 },
    { exp: now - 1 },
    { exp: now + 86400 * 3 },
    { nbf: now + 30 },
    { scope: "admin" },
    { scope: "connectors:connect" },
    { scope: "identity:read connectors:manage" },
    { scope: "identity:read identity:read" },
    { scope: "" },
    { grant_type: "client_credentials" },
    { gty: "password" },
    { jti: "" },
  ]) {
    const signed = await server.issue({ claims: changes });
    expect((await verifyMcpBearer(server.core, signed)) === null).toBe(true);
  }
  for (const header of [
    { typ: "JWT" },
    { typ: "id_token" },
    { typ: "device" },
    { typ: "ocw" },
    { typ: "model-proxy" },
    { kid: "unknown" },
    { jku: wrong },
    { x5u: wrong },
  ] as Record<string, string>[]) {
    expect((await verifyMcpBearer(server.core, await server.issue({ header }))) === null).toBe(true);
  }
  for (const invalid of ["opaque", "e30.e30.e30", "x".repeat(18000)])
    expect((await verifyMcpBearer(server.core, invalid)) === null).toBe(true);
  expect(server.counts.unknown).toBe(0);
  expect(!!(await verifyMcpBearer(server.core, (await fixtureAuthorization(server)).access_token))).toBe(
    true,
  );
});
