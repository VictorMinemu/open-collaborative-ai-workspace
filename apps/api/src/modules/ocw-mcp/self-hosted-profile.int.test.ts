import { expect, it } from "vitest";
import { buildApp } from "../../app";
import { adminPath } from "../../testing-external-mcp";
import {
  afterCutoff,
  apiMetadata,
  fixtureAuthorization,
  fixtureHttp,
  fixtureRpc,
  initRpc,
  sdkWorkspace,
} from "../../testing-mcp-client";
import { linkFixture } from "../../testing-mcp-links";
import { fenceMcpInstallation, readMcpOAuthPolicy } from "./oauth-policy";

const setup = linkFixture();
it("requires a fresh authorized exchange and refuses a stale completion from a former worker", async () => {
  const { f, server, read, consent, prepare, revoke } = setup();
  for (const change of [
    { authorizeResource: "" },
    { exchangeResource: "" },
    { authorizeResource: "https://other.ocw.test/" },
    { exchangeResource: "https://other.ocw.test/" },
    { responseIssuer: "https://other.ocw.test/" },
    { redirect: "https://other.ocw.test/" },
    { challenge: false },
  ])
    await expect(fixtureAuthorization(server, change)).rejects.toThrow("Local grant failed");
  const issue = async () => (await fixtureAuthorization(server)).access_token;
  expect((await consent(await prepare())).status).toBe(200);
  const first = (await read()).grants[0]!;
  await afterCutoff(first.issuedAt);
  const token = await issue();
  const worker = await buildApp(f.stack.env, { logger: false, secretStore: f.stack.built.core.secretStore });
  try {
    const baseUrl = await worker.app.listen({ host: "127.0.0.1", port: 0 });
    const client = await sdkWorkspace({ ...f, stack: { ...f.stack, baseUrl } }, token);
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["whoami"]);
    } finally {
      await client.close();
    }
  } finally {
    await worker.close();
  }
  expect(
    (await fixtureRpc(f, await server.issue({ claims: { aud: "https://other.ocw.test/user" } }))).status,
  ).toBe(401);
  server.revoke(token);
  expect((await fixtureRpc(f, token)).status).toBe(401);
  expect((await revoke(first.id)).status).toBe(200);
  const old = await issue();
  expect((await consent(await prepare())).status).toBe(200);
  const second = (await read()).grants[0]!;
  await afterCutoff(second.issuedAt);
  expect((await fixtureRpc(f, old)).status).toBe(401);
  const current = await issue();
  expect((await fixtureRpc(f, current)).status).toBe(200);
  // Initialization has finished but no response was released. The active
  // database epoch changes, independent of the worker holding the exchange.
  const barrier = server.delayInspection(2);
  const pending = fixtureRpc(f, current, initRpc);
  const db = f.stack.built.core.db;
  try {
    await Promise.race([
      barrier.entered,
      pending.then(() => {
        throw Error("No release check");
      }),
    ]);
    await fenceMcpInstallation(db, readMcpOAuthPolicy({}));
  } finally {
    barrier.release();
  }
  expect((await pending).status).toBe(401);
  const calls = server.counts.introspection;
  expect((await fixtureRpc(f, current)).status).toBe(401);
  expect((await fixtureHttp(f, apiMetadata, { method: "GET" })).status).toBe(404);
  expect((await f.victor.request("GET", adminPath)).status).not.toBe(200);
  expect(server.counts.introspection).toBe(calls);
  await expect(fenceMcpInstallation(db, server.policy)).rejects.toThrow(/generation/);
  const renewed = await fenceMcpInstallation(
    db,
    readMcpOAuthPolicy({ ...server.env, OCW_MCP_GENERATION: "2" }),
  );
  expect(renewed.generation).toBeGreaterThan(1);
  expect((await fixtureRpc(f, current)).status).toBe(401);
}, 60000);
