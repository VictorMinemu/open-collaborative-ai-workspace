import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListToolsRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import {
  fitsMcpBytes,
  mcpScope,
  OCW_MCP_LIMITS,
  OCW_MCP_PROTOCOL,
  OCW_MCP_SERVER,
  OcwMcpCall,
  OcwMcpName,
  type OcwMcpResponse,
  type OcwMcpScope,
  parseMcpResponse,
  workspaceCatalog,
} from "@ocw/contracts";

/** One SDK edge for the Claude server and the stdio shim. The shim only
 * exposes the live daemon's operation set, never a local project catalog. */
export interface WorkspaceToolTarget {
  list(): Promise<readonly OcwMcpScope[]>;
  invoke(call: OcwMcpCall, signal: AbortSignal): Promise<OcwMcpResponse>;
}
function result(value: OcwMcpResponse) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: { ...value },
    isError: value.status !== "ok",
  };
}
export function registerWorkspaceTools(server: Server, version: string, target: WorkspaceToolTarget) {
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(OCW_MCP_PROTOCOL))
    throw Error("Workspace tools are unavailable.");
  const capabilities = { tools: {} };
  server.registerCapabilities(capabilities);
  let offered = false,
    ready = false;
  // Counter-offer the pinned revision even when a newer client starts the handshake.
  // A tool call is valid only after the client acknowledges it with notifications/initialized.
  server.setRequestHandler(InitializeRequestSchema, async () => {
    ready = false;
    offered = true;
    return { protocolVersion: OCW_MCP_PROTOCOL, capabilities, serverInfo: { name: OCW_MCP_SERVER, version } };
  });
  server.oninitialized = () => {
    if (offered) ready = true;
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      return { tools: ready ? workspaceCatalog(await target.list()) : [] };
    } catch {
      return { tools: [] };
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    if (!ready || signal.aborted) return result({ status: "unavailable" });
    const raw = { name: params.name, arguments: params.arguments ?? {} };
    if (!fitsMcpBytes(raw, OCW_MCP_LIMITS.input)) return result({ status: "invalid" });
    const parsed = OcwMcpCall.safeParse(raw);
    if (!parsed.success) return result({ status: "invalid" });
    const call = parsed.data;
    try {
      if (!(await target.list()).includes(mcpScope(call))) return result({ status: "denied" });
      return result(parseMcpResponse(call.name, await target.invoke(call, signal)));
    } catch {
      return result({ status: "unavailable" });
    }
  });
}
export function workspaceToolLabel(name: string): string | null {
  if (!name.startsWith("mcp__ocw__")) return null;
  const parsed = OcwMcpName.safeParse(name.slice("mcp__ocw__".length));
  return parsed.success ? `mcp__ocw__${parsed.data}` : "mcp__ocw__unknown";
}
export function workspaceToolState(ok: boolean, value: unknown) {
  let payload: unknown = value;
  if (typeof value === "string" && value.length < OCW_MCP_LIMITS.output + 1)
    try {
      payload = JSON.parse(value);
    } catch {
      payload = null;
    }
  if (typeof payload === "object" && payload !== null && "status" in payload) {
    const { status } = payload;
    if (
      !ok &&
      (status === "denied" ||
        status === "conflict" ||
        status === "unavailable" ||
        status === "invalid" ||
        status === "unknown")
    )
      return status;
    if (
      ok &&
      status === "ok" &&
      "result" in payload &&
      typeof payload.result === "object" &&
      payload.result !== null &&
      "state" in payload.result &&
      payload.result.state === "pending"
    )
      return "pending";
  }
  return ok ? "ok" : "unavailable";
}
