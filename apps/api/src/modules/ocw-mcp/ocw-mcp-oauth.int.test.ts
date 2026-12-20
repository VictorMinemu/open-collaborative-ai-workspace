import { expect, it } from "vitest";
import {
  afterCutoff,
  apiMetadata,
  fixtureAuthorization,
  fixtureHttp,
  fixtureRpc,
  sdkWorkspace,
} from "../../testing-mcp-client";
import { linkFixture } from "../../testing-mcp-links";

const setup = linkFixture();
it("serves only resource-based discovery and a canonical challenge, never public initialization", async () => {
  const { f, server } = setup();
  const meta = await fixtureHttp(f, apiMetadata, { method: "GET" });
  expect(meta.status).toBe(200);
  expect(await meta.json()).toMatchObject({
    resource: server.policy.resource,
    authorization_servers: [server.policy.issuer],
    bearer_methods_supported: ["header"],
  });
  const request = await fixtureRpc(f, null);
  expect(request.status).toBe(401);
  expect(request.headers.get("www-authenticate")).toContain(
    `resource_metadata="${new URL(apiMetadata, server.policy.resource).href}"`,
  );
  expect(server.counts.introspection).toBe(0);
});
it("a live, later-issued linked bearer negotiates with the installed stateless SDK and loses even listing on revocation", async () => {
  const { f, server, read, consent, prepare, revoke } = setup();
  const issue = async () => (await fixtureAuthorization(server)).access_token;
  const old = await issue();
  expect((await fixtureRpc(f, old)).status).toBe(401);
  expect((await consent(await prepare())).status).toBe(200);
  const grant = (await read()).grants[0]!;
  expect((await fixtureRpc(f, old)).status).toBe(401);
  await afterCutoff(grant.issuedAt);
  const token = await issue();
  const client = await sdkWorkspace(f, token);
  try {
    const result = await client.listTools();
    expect(result.tools.map((t) => t.name)).toEqual(["whoami"]);
    const identity = await client.callTool({ name: "whoami", arguments: {} });
    expect(identity.structuredContent).toMatchObject({
      status: "ok",
      name: "whoami",
      result: { memberId: f.samId, operations: ["identity:read"] },
    });
    expect((await revoke(grant.id)).status).toBe(200);
    expect(
      (await fixtureRpc(f, token, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })).status,
    ).toBe(401);
    expect((await fixtureRpc(f, token)).status).toBe(401);
    expect(f.stack.built.authz.undecided).toEqual([]);
    expect(f.stack.logs.some((line) => line.includes(token) || line.includes(server.subject))).toBe(false);
  } finally {
    await client.close();
  }
});
