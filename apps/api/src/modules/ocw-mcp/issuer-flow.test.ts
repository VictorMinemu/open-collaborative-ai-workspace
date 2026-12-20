import { afterAll, beforeAll, expect, it } from "vitest";
import {
  beginFixtureAuthorization,
  completeFixtureAuthorization,
  fixtureAuthorization,
} from "../../testing-mcp-client";
import { startMcpIssuer } from "../../testing-mcp-issuer";

let server: Awaited<ReturnType<typeof startMcpIssuer>>;
beforeAll(async () => {
  server = await startMcpIssuer();
});
afterAll(() => server?.stop());
it("the installed SDK requests a resource at both steps, one explicit consent and a single-use code", async () => {
  const flow = await beginFixtureAuthorization(server);
  const result = await completeFixtureAuthorization(server, flow);
  expect(result.scope).toBe("identity:read");
  expect(server.counts.authorization).toBe(1);
  expect(server.counts.token).toBe(1);
  expect(server.counts.resourceAuthorizations).toBe(1);
  expect(server.counts.resourceExchanges).toBe(1);
  expect(await server.active(result.access_token)).toBe(true);
  await expect(completeFixtureAuthorization(server, flow)).rejects.toThrow("Local grant failed");
  server.revoke(result.access_token);
  expect(await server.active(result.access_token)).toBe(false);
});
it("separately requires both indicators, S256, the exact redirect, client, state, issuer and human approval", async () => {
  for (const change of [
    { authorizeResource: "" },
    { authorizeResource: "https://other.ocw.test/" },
    { challenge: false },
    { redirect: "https://client.ocw.test/different" },
    { approved: false },
    { responseIssuer: "https://others.ocw.test" },
    { state: "changed" },
    { verifier: "different" },
    { exchangeResource: "" },
    { exchangeResource: "https://other.ocw.test/" },
    { exchangeClient: "other" },
  ]) {
    await expect(fixtureAuthorization(server, change)).rejects.toThrow("Local grant failed");
    expect(!!(await fixtureAuthorization(server)).access_token).toBe(true);
  }
});
