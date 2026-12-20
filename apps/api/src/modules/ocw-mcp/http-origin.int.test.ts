import { expect, it } from "vitest";
import {
  afterCutoff,
  apiMetadata,
  apiResource,
  fixtureAuthorization,
  fixtureHttp,
  fixtureRpc,
  initRpc,
} from "../../testing-mcp-client";
import { linkFixture } from "../../testing-mcp-links";

const setup = linkFixture();
it("keeps session cookies, mixed authority, invalid origins, methods, media and protocol outside MCP", async () => {
  const { f, server, read, consent, prepare } = setup();
  expect((await consent(await prepare())).status).toBe(200);
  await afterCutoff((await read()).grants[0]!.issuedAt);
  const token = (await fixtureAuthorization(server)).access_token;
  const ok = await fixtureRpc(f, token, initRpc, { origin: "https://client.ocw.test" });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("access-control-allow-origin")).toBe("https://client.ocw.test");
  expect(ok.headers.has("access-control-allow-credentials")).toBe(false);
  expect(ok.headers.get("cache-control")).toContain("no-store");
  expect(ok.headers.has("mcp-session-id")).toBe(false);
  const before = server.counts.introspection;
  const cases: Record<string, string | string[]>[] = [
    { origin: "https://other.ocw.test" },
    { origin: "null" },
    { host: "another.ocw.test" },
    { "x-forwarded-host": "another.ocw.test" },
    { "x-forwarded-proto": "http" },
    { cookie: f.sam.cookieHeader },
    { authorization: [`Bearer ${token}`, `Bearer ${token}`] },
    { "mcp-session-id": "unavailable" },
    { "mcp-protocol-version": "2001-01-01" },
    { "content-type": "text/plain" },
    { accept: "text/html" },
  ];
  for (const item of cases)
    expect((await fixtureRpc(f, token, initRpc, item)).status).toBeGreaterThanOrEqual(400);
  expect(
    (await fixtureHttp(f, `${apiMetadata}?different=true`, { method: "GET" })).status,
  ).toBeGreaterThanOrEqual(400);
  for (const method of ["GET", "DELETE", "PUT"])
    expect((await fixtureHttp(f, apiResource, { method })).status).toBeGreaterThanOrEqual(400);
  const marker = "synthetic-query-must-not-appear";
  const query = await fixtureHttp(f, `${apiResource}?access_token=${marker}`, {
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(query.status).toBeGreaterThanOrEqual(400);
  expect((await fixtureRpc(f, token, [initRpc])).status).toBe(400);
  expect((await fixtureRpc(f, token, { ...initRpc, extra: "x".repeat(70000) })).status).toBe(413);
  expect(server.counts.introspection).toBe(before);
  expect(f.stack.logs.some((line) => line.includes(marker) || line.includes(token))).toBe(false);
});
