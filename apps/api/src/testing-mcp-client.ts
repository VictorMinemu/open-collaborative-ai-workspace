/** Installed SDK client against one disposable, explicitly approved issuer. */
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { exchangeAuthorization, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { OCW_MCP_PROTOCOL } from "@ocw/contracts";
import type { McpIssuerFixture } from "./testing-mcp-issuer";
import type { Fixture } from "./testing-tool-approvals";

interface Options {
  authorizeResource?: string;
  exchangeResource?: string;
  exchangeClient?: string;
  verifier?: string;
  redirect?: string;
  approved?: boolean;
  challenge?: boolean;
  responseIssuer?: string;
  state?: string;
  subject?: string;
  scope?: string;
}
const failed = () => new Error("Local grant failed");
export async function beginFixtureAuthorization(server: McpIssuerFixture, change: Options = {}) {
  try {
    const { issuer, profile, resource } = server.policy;
    const client = profile.clients[0]!;
    const redirect = change.redirect ?? client.redirects[0]!;
    const metadata = OAuthMetadataSchema.parse(server.metadata);
    const state = randomBytes(32).toString("base64url");
    const start = await startAuthorization(issuer, {
      metadata,
      clientInformation: { client_id: client.id },
      state,
      resource,
      redirectUrl: redirect,
      scope: change.scope ?? "identity:read",
    });
    const q = start.authorizationUrl.searchParams;
    if (change.challenge === false) q.delete("code_challenge_method");
    if (change.authorizeResource !== undefined) {
      if (change.authorizeResource) q.set("resource", change.authorizeResource);
      else q.delete("resource");
    }
    const result = await server.authorize(start.authorizationUrl, change.subject, change.approved);
    const location = result.headers.get("location");
    await result.body?.cancel();
    if (result.status !== 302 || !location) throw failed();
    const returned = new URL(location);
    if (
      returned.origin + returned.pathname !== redirect ||
      (change.responseIssuer ?? returned.searchParams.get("iss")) !== issuer ||
      (change.state ?? returned.searchParams.get("state")) !== state
    )
      throw failed();
    const code = returned.searchParams.get("code");
    if (!code) throw failed();
    return { code, verifier: start.codeVerifier, metadata, redirect, clientId: client.id };
  } catch {
    throw failed();
  }
}
export async function completeFixtureAuthorization(
  server: McpIssuerFixture,
  flow: Awaited<ReturnType<typeof beginFixtureAuthorization>>,
  change: Options = {},
) {
  try {
    const resource = change.exchangeResource ?? server.policy.resource;
    return await exchangeAuthorization(server.policy.issuer, {
      metadata: flow.metadata,
      clientInformation: { client_id: change.exchangeClient ?? flow.clientId },
      authorizationCode: flow.code,
      codeVerifier: change.verifier ?? flow.verifier,
      redirectUri: flow.redirect,
      ...(resource ? { resource } : {}),
      fetchFn: server.request,
    });
  } catch {
    throw failed();
  }
}
export async function fixtureAuthorization(server: McpIssuerFixture, change: Options = {}) {
  return completeFixtureAuthorization(server, await beginFixtureAuthorization(server, change), change);
}

export const apiResource = "/api/v1/ocw-mcp";
export const apiMetadata = `/.well-known/oauth-protected-resource${apiResource}`;
export const initRpc = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: OCW_MCP_PROTOCOL,
    capabilities: {},
    clientInfo: { name: "fixture", version: "1" },
  },
};

/** The disposable API receives the same authority headers as it would behind
 * Caddy. The only network destination is the test server's loopback socket. */
export function fixtureHttp(
  f: Fixture,
  url: string,
  init: { body?: string; method?: string; headers?: Record<string, string | string[]> } = {},
): Promise<Response> {
  const local = new URL(f.stack.baseUrl);
  if (local.hostname !== "127.0.0.1" || !local.port || !url.startsWith("/"))
    throw Error("Expected the disposable API");
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: Number(local.port),
        path: url,
        method: init.method ?? "POST",
        headers: {
          host: new URL(f.stack.env.OCW_PUBLIC_API_URL).host,
          "x-forwarded-proto": "https",
          ...init.headers,
        },
      },
      (res) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) if (value) headers.set(key, String(value));
        const data: Buffer[] = [];
        res.on("data", (chunk) => data.push(Buffer.from(chunk)));
        res.on("end", () => {
          const body = Buffer.concat(data);
          resolve(new Response(body.length ? body : null, { status: res.statusCode ?? 500, headers }));
        });
        res.on("error", () => reject(Error("Test response unavailable")));
      },
    );
    req.setTimeout(25000, () => req.destroy());
    req.on("error", () => reject(Error("Test request unavailable")));
    req.end(init.body);
  });
}
export function fixtureRpc(
  f: Fixture,
  token: string | null,
  data: unknown = initRpc,
  extra: Record<string, string | string[]> = {},
) {
  return fixtureHttp(f, apiResource, {
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": OCW_MCP_PROTOCOL,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: JSON.stringify(data),
  });
}
export async function sdkWorkspace(f: Fixture, token: string) {
  const url = new URL(apiResource, f.stack.env.OCW_PUBLIC_API_URL);
  const client = new Client({ name: "ocw-integration", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (input, init) => {
      if (String(input) !== url.href || (typeof init?.body !== "string" && init?.body != null))
        throw Error("Invalid test transport");
      return fixtureHttp(f, url.pathname, {
        method: init?.method ?? "GET",
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
    },
  });
  try {
    await client.connect(transport);
  } catch {
    await client.close();
    throw Error("Workspace SDK connection refused");
  }
  return client;
}
export async function afterCutoff(iso: string) {
  // Issue in the following UTC second. No rounding an older token upwards.
  const next = (Math.floor(Date.parse(iso) / 1000) + 1) * 1000;
  if (Date.now() < next) await new Promise((resolve) => setTimeout(resolve, next - Date.now() + 5));
}
