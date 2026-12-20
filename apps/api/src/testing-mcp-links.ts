import {
  McpAccess,
  McpBeginResponse,
  type McpConsent,
  type McpPolicyUpdate,
  mcpConsentAction,
  mcpPolicyAction,
} from "@ocw/contracts";
import { afterAll, beforeAll } from "vitest";
import type { TestClient } from "./testing";
import { adminPath, identityAccess, ownerPath, setMcpAccess } from "./testing-external-mcp";
import { type McpIssuerFixture, startMcpIssuer } from "./testing-mcp-issuer";
import type { Fixture } from "./testing-tool-approvals";
import { ok, startToolApprovalFixture, stopToolApprovalFixture } from "./testing-tool-approvals";
import { privateProof } from "./testing-vault";

export function linkFixture(
  config: (f: Fixture) => McpPolicyUpdate | Promise<McpPolicyUpdate> = () => identityAccess(),
  env: Record<string, string> = {},
) {
  let f: Fixture;
  let server: McpIssuerFixture;
  beforeAll(async () => {
    server = await startMcpIssuer();
    f = await startToolApprovalFixture(undefined, { ...env, ...server.env });
    const initial = await setMcpAccess(f, await config(f));
    if (initial.status !== 200) throw Error(`Client policy fixture failed (${initial.status})`);
  });
  afterAll(async () => {
    await stopToolApprovalFixture(f);
    await server?.stop();
  });
  return () => {
    const read = async (client = f.sam) => {
      const result = McpAccess.parse(await ok(client.request("GET", ownerPath)));
      if (result.status !== "configured") throw Error("Installation unavailable");
      return result;
    };
    const begin = async (client = f.sam) => {
      const view = await read(client);
      const item = view.clients[0];
      if (!item) throw Error("No client available");
      const body = { clientId: item.id, generation: view.generation, expectedRevision: item.revision };
      const response = await client.request("POST", `${ownerPath}/link`, body);
      if (response.status !== 200) throw Error(`Link start failed (${response.status})`);
      return new URL(McpBeginResponse.parse(response.body).url);
    };
    const approve = async (url: URL, user = server.subject) => {
      const response = await server.authorize(url, user);
      const callback = response.headers.get("location");
      await response.body?.cancel();
      if (!callback || response.status !== 302) throw Error("Missing issuer response");
      return new URL(callback);
    };
    const finish = async (url: URL, client = f.sam) => {
      if (url.pathname !== "/api/v1/me/external-mcp/callback") throw Error("Wrong callback");
      const response = await fetch(f.stack.baseUrl + url.pathname + url.search, {
        headers: { cookie: client.cookieHeader, "sec-fetch-site": "cross-site" },
        redirect: "manual",
      });
      await response.body?.cancel();
      if (
        response.status !== 303 ||
        response.headers.get("location") !== `${server.env.OCW_PUBLIC_WEB_URL}/settings/security` ||
        response.headers.get("referrer-policy") !== "no-referrer" ||
        response.headers.get("cache-control") !== "no-store"
      )
        throw Error("Callback did not return to the clean security page");
    };
    const prepare = async (client = f.sam, user = server.subject): Promise<McpConsent> => {
      await finish(await approve(await begin(client), user), client);
      const { pending } = await read(client);
      if (pending?.status !== "verified") throw Error("Link was not verified");
      return {
        pendingId: pending.id,
        clientId: pending.clientId,
        generation: pending.generation,
        expectedRevision: pending.revision,
        scopes: ["identity:read"],
        resources: [],
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      };
    };
    const consent = async (body: McpConsent, client = f.sam) => {
      const proof = await privateProof(client, "yet-another-long-password", await mcpConsentAction(body));
      return client.request("POST", `${ownerPath}/consent`, body, proof);
    };
    const enableOther = async () => {
      const body = identityAccess();
      const proof = await privateProof(
        f.eve,
        "yet-another-long-password",
        await mcpPolicyAction(f.orgB, body),
      );
      return f.eve.request("PUT", adminPath, body, proof);
    };
    const revoke = (grantId: string, client: TestClient = f.sam) =>
      client.request("DELETE", `${ownerPath}/grants/${grantId}`);
    return { f, server, read, begin, approve, finish, prepare, consent, revoke, enableOther };
  };
}
