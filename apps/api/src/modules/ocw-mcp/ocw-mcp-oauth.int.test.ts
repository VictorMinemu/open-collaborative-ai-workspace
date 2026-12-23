import { ExternalMcpScope } from "@ocw/contracts";
import { expect, it } from "vitest";
import { ownerPath } from "../../testing-external-mcp";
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
    scopes_supported: ExternalMcpScope.options,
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
it("never gives a client a workspace-only scope: not by consent, by bearer or by an altered stored row", async () => {
  const { f, server, read, consent, prepare } = setup();
  const list = (token: string) =>
    fixtureRpc(f, token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const body = await prepare();
  // Straight to the route: the shared consent helper already refuses to sign a body like this one.
  const ask = (scopes: string[]) => f.sam.request("POST", `${ownerPath}/consent`, { ...body, scopes });
  expect((await ask([...body.scopes, "connectors:connect"])).status).toBe(400);
  expect((await ask(body.scopes)).status).toBe(403);
  expect((await consent(body)).status).toBe(200);
  const grant = (await read()).grants[0]!;
  await afterCutoff(grant.issuedAt);
  const issue = async (scope: string) => (await fixtureAuthorization(server, { scope })).access_token;
  const token = await issue("identity:read");
  expect((await list(token)).status).toBe(200);
  expect((await list(await issue("identity:read connectors:connect"))).status).toBe(401);
  const altered = "set scopes=array['identity:read','connectors:connect','connectors:manage']";
  const consents = await f.su.query(`update app.mcp_user_consents ${altered} where link_id=$1`, [grant.id]);
  const clients = await f.su.query(
    `update app.mcp_client_policies ${altered} where organization_id=$1 and client_id=$2`,
    [f.orgA, body.clientId],
  );
  expect([consents.rowCount, clients.rowCount]).toEqual([1, 1]);
  const answer = await list(token);
  expect(answer.status).not.toBe(200);
  expect(await answer.text()).not.toContain("connect");
});
