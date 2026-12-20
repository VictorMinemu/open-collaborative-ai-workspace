import { createSdkMcpServer, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { isMcpWrite, OCW_MCP_LIMITS, OCW_MCP_SERVER } from "@ocw/contracts";
import type { WorkspaceMcpSnapshot } from "../runtime.js";
import { registerWorkspaceTools } from "./tools.js";

export function createClaudeOcwServer(
  snapshot: WorkspaceMcpSnapshot,
  opts: { version: string; current?: () => boolean; readOnly?: () => boolean },
): McpSdkServerConfigWithInstance {
  const config = createSdkMcpServer({
    name: OCW_MCP_SERVER,
    version: opts.version,
    alwaysLoad: true,
    timeout: OCW_MCP_LIMITS.deadlineMs + 5000,
    tools: [],
  });
  // The high-level tool helper accepts object shapes only. Use the public Server
  // handlers to preserve strict discriminated parameter and result unions.
  const live = () => opts.current?.() ?? true;
  registerWorkspaceTools(config.instance.server, opts.version, {
    list: async () => (live() ? snapshot.scopes : []),
    invoke: async (call, signal) => {
      if (!live()) return { status: "unavailable" };
      if (opts.readOnly?.() && isMcpWrite(call)) return { status: "denied" };
      const result = await snapshot.invoke(call, signal);
      if (!live()) return { status: isMcpWrite(call) ? "unknown" : "unavailable" };
      return result;
    },
  });
  return config;
}
