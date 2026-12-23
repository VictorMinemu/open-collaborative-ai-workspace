import { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ExternalMcpScope,
  OCW_MCP_LIMITS,
  OCW_MCP_PROTOCOL,
  OCW_MCP_SERVER,
  OcwMcpCall,
  workspaceCatalog,
} from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";
import { type McpAuthority, type McpPrincipal, mcpBinding } from "./dispatch";
import { dispatchExternalMcp, externalAuthority } from "./external-principal";
import type { OcwMcpModule } from "./index";
import { type EnabledMcpPolicy, type InstalledMcp, MCP_METADATA, RESOURCE_PATH } from "./oauth-policy";
import { parseMcpBearer, verifyMcpBearer } from "./oauth-verify";
import { workspaceProtocolVersion } from "./protocol";

const Identifier = z.union([z.int().nonnegative(), z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/)]);
const base = { id: Identifier, jsonrpc: z.literal("2.0") };
const Rpc = z.discriminatedUnion("method", [
  z.strictObject({
    ...base,
    method: z.literal("initialize"),
    params: z.strictObject({
      protocolVersion: z.string().max(32),
      clientInfo: z.object({ name: z.string().min(1).max(128), version: z.string().max(64) }),
      capabilities: z.object({}),
      _meta: z.object({}).optional(),
    }),
  }),
  z.strictObject({
    jsonrpc: z.literal("2.0"),
    method: z.literal("notifications/initialized"),
    params: z.object({}).optional(),
  }),
  z.strictObject({
    ...base,
    method: z.literal("tools/list"),
    params: z.strictObject({ _meta: z.object({}).optional() }).optional(),
  }),
  z.strictObject({
    ...base,
    method: z.literal("tools/call"),
    params: z.strictObject({
      name: z.string().max(64),
      arguments: z.record(z.string(), z.unknown()).optional(),
      _meta: z.object({}).optional(),
    }),
  }),
]);
type Rpc = z.infer<typeof Rpc>;
const allowedHeaders = ["authorization", "content-type", "accept", "mcp-protocol-version"];
function authorityHeaders(req: FastifyRequest, policy: EnabledMcpPolicy) {
  const { host } = new URL(policy.resource);
  const seen = new Set<string>();
  for (let n = 0; n < req.raw.rawHeaders.length; n += 2) {
    const name = req.raw.rawHeaders[n]?.toLowerCase();
    if (
      !name ||
      ![
        "origin",
        "host",
        "authorization",
        "x-forwarded-host",
        "x-forwarded-proto",
        "content-type",
        "mcp-protocol-version",
      ].includes(name)
    )
      continue;
    if (seen.has(name)) return false;
    seen.add(name);
  }
  return (
    req.protocol === "https" &&
    req.headers.host === host &&
    req.host === host &&
    (req.headers["x-forwarded-host"] === undefined || req.headers["x-forwarded-host"] === host) &&
    (req.headers["x-forwarded-proto"] === undefined || req.headers["x-forwarded-proto"] === "https") &&
    (req.headers.origin === undefined || policy.profile.origins.includes(req.headers.origin))
  );
}
function headers(req: FastifyRequest, reply: FastifyReply, policy: EnabledMcpPolicy) {
  reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
  reply.removeHeader("access-control-allow-credentials");
  if (!authorityHeaders(req, policy)) return false;
  if (req.headers.origin) {
    reply
      .header("vary", "Origin")
      .header("access-control-allow-origin", req.headers.origin)
      .header("access-control-expose-headers", "WWW-Authenticate, MCP-Protocol-Version");
  }
  return true;
}
/** Run before the app's cookie-aware CORS plugin, on just the two exact
 * paths. A browser preflight cannot enable a credentialed session request. */
export async function mcpPreflight(req: FastifyRequest, reply: FastifyReply, core: Core) {
  if (req.method !== "OPTIONS" || ![RESOURCE_PATH, MCP_METADATA].includes(req.url)) return;
  const policy = core.env.mcpOAuth;
  if (!policy.enabled) return reply.code(404).send();
  const method = req.url === RESOURCE_PATH ? "POST" : "GET";
  if (
    !headers(req, reply, policy) ||
    !req.headers.origin ||
    req.headers["access-control-request-method"] !== method ||
    String(req.headers["access-control-request-headers"] ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .some((h) => !allowedHeaders.includes(h))
  )
    return reply.code(403).send();
  return reply
    .header("access-control-allow-methods", method)
    .header("access-control-allow-headers", allowedHeaders.join(", "))
    .code(204)
    .send();
}
function protocol(req: FastifyRequest, data: Rpc) {
  const version = req.headers["mcp-protocol-version"];
  if (data.method === "initialize") {
    const selected = data.params.protocolVersion;
    return (
      (selected === OCW_MCP_PROTOCOL || selected === "2026-07-28") &&
      (version === undefined || version === selected || version === OCW_MCP_PROTOCOL)
    );
  }
  return workspaceProtocolVersion(version) !== null;
}
function accepts(value: string | undefined) {
  const types = value
    ?.split(",")
    .filter((v) => !/[; ]q=0(?:\.0*)?\s*$/i.test(v))
    .map((v) => v.split(";")[0]?.trim().toLowerCase());
  return types?.includes("application/json") && types.includes("text/event-stream");
}

/** No bearer, cookie or original request object is passed to the SDK.
 * Buffer one bounded JSON response so the ordinary Fastify authorization
 * hook and final live grant check both run before a protected byte leaves. */
async function exchange(
  req: FastifyRequest,
  data: Rpc,
  installed: InstalledMcp,
  service: OcwMcpModule,
  authority: McpAuthority,
  principal: McpPrincipal,
  signal: AbortSignal,
) {
  const incoming = new IncomingMessage(req.raw.socket);
  incoming.url = RESOURCE_PATH;
  incoming.method = "POST";
  incoming.httpVersion = "1.1";
  incoming.headers = {
    host: new URL(installed.policy.resource).host,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": OCW_MCP_PROTOCOL,
  };
  incoming.rawHeaders = Object.entries(incoming.headers).flatMap(([k, v]) => [k, String(v)]);
  incoming.complete = true;
  incoming.push(null);
  const outgoing = new ServerResponse(incoming);
  const chunks: Buffer[] = [];
  let size = 0,
    finished = false;
  const record = (chunk: string | Uint8Array) => {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > OCW_MCP_LIMITS.output * 3) throw Error("Workspace response exceeds limit");
    chunks.push(bytes);
    return true;
  };
  Object.assign(outgoing, {
    write: record,
    end: (chunk?: string | Uint8Array) => {
      if (chunk !== undefined) record(chunk);
      finished = true;
      outgoing.emit("finish");
      return outgoing;
    },
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const capabilities = { tools: {} };
  const info = { name: OCW_MCP_SERVER, version: "1.0.0" };
  const server = new Server(info, { capabilities });
  server.setRequestHandler(InitializeRequestSchema, async () => ({
    protocolVersion: OCW_MCP_PROTOCOL,
    capabilities,
    serverInfo: info,
  }));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: workspaceCatalog(principal.scopes),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const input = OcwMcpCall.safeParse({ name: params.name, arguments: params.arguments ?? {} });
    const result = input.success
      ? await dispatchExternalMcp(service, authority, principal, input.data, OCW_MCP_PROTOCOL, signal)
      : { status: "invalid" as const };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result) }],
      structuredContent: { ...result },
      isError: result.status !== "ok",
    };
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(incoming, outgoing, data);
    if (!finished || signal.aborted || ![200, 202].includes(outgoing.statusCode)) return null;
    if (outgoing.statusCode === 202) return { status: 202, body: undefined };
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (
      !value ||
      typeof value !== "object" ||
      !("result" in value) ||
      !("id" in value) ||
      !("id" in data) ||
      value.id !== data.id
    )
      return null;
    return { status: 200, body: value };
  } finally {
    await server.close();
  }
}

export function registerMcpHttp(app: App, core: Core, perms: PermissionService, service: OcwMcpModule) {
  const policy = core.env.mcpOAuth;
  if (!policy.enabled) return;
  const metadata = new URL(MCP_METADATA, policy.resource).href;
  const challenge = (reply: FastifyReply) =>
    reply.header("www-authenticate", `Bearer resource_metadata="${metadata}"`).code(401).send();
  const locked = {
    config: { cors: false as const, authz: "mcp" as const, rateLimit: { max: 240, timeWindow: "1 minute" } },
  };
  app.get(MCP_METADATA, { config: { authz: "public", cors: false } }, async (req, reply) => {
    const installed = service.installation();
    if (
      !installed ||
      req.url !== MCP_METADATA ||
      !headers(req, reply, policy) ||
      !(await core.db.lookups.mcpCurrent(installed.generation, installed.fingerprint))
    )
      return reply.code(404).send();
    return {
      resource: policy.resource,
      authorization_servers: [policy.issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ExternalMcpScope.options,
    };
  });
  for (const method of ["GET", "DELETE"] as const)
    app.route({
      method,
      url: RESOURCE_PATH,
      ...locked,
      handler: async (_req, reply) => reply.header("allow", "POST").code(405).send(),
    });
  app.post(RESOURCE_PATH, { ...locked, bodyLimit: OCW_MCP_LIMITS.input }, async (req, reply) => {
    const installed = service.installation();
    if (!installed || req.url !== RESOURCE_PATH || !headers(req, reply, policy))
      return reply.code(403).send();
    if (
      req.headers["mcp-session-id"] !== undefined ||
      req.headers["last-event-id"] !== undefined ||
      req.headers["content-encoding"] !== undefined ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") ||
      !accepts(req.headers.accept)
    )
      return reply.code(400).send();
    const token = parseMcpBearer(req.raw.rawHeaders, req.url);
    if (!token) return challenge(reply);
    const input = Rpc.safeParse(req.body);
    if (!input.success || !protocol(req, input.data)) return reply.code(400).send();
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once("close", abort);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(OCW_MCP_LIMITS.deadlineMs)]);
    try {
      const current = () => core.db.lookups.mcpCurrent(installed.generation, installed.fingerprint);
      if (!(await current())) return challenge(reply);
      const identity = await verifyMcpBearer(core, token, signal);
      if (!identity) return challenge(reply);
      const route = await core.db.lookups.mcpLink(
        identity.issuer,
        identity.resource,
        identity.subjectKey,
        identity.clientId,
      );
      if (!route) return challenge(reply);
      const prove = async (bound: AbortSignal) => {
        if (signal.aborted || bound.aborted) return false;
        const live = await verifyMcpBearer(core, token, AbortSignal.any([signal, bound]));
        return !!live && mcpBinding(live) === mcpBinding(identity);
      };
      const auth = externalAuthority(perms, installed, route, identity, prove);
      const local = () =>
        core.db.withTenant({ organizationId: route.organizationId, userId: route.userId }, (tx) =>
          service.resolve(tx, auth),
        );
      const principal = await local();
      if (!principal.scopes.length) return challenge(reply);
      markDecided(req);
      const response = await exchange(req, input.data, installed, service, auth, principal, signal);
      if (!response) return reply.code(400).send();
      if (!(await prove(signal)) || mcpBinding(await local()) !== mcpBinding(principal) || signal.aborted)
        return challenge(reply);
      reply.header("mcp-protocol-version", OCW_MCP_PROTOCOL);
      return reply.code(response.status).send(response.body);
    } catch {
      return challenge(reply);
    } finally {
      reply.raw.off("close", abort);
    }
  });
}
