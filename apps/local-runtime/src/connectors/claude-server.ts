// The connected accounts as Claude Code sees them (07.42 D-01, R-05): one in-process SDK MCP server named
// `ocw_connectors` beside `ocw`, `ocw_browser` and `ocw_session`. It is deferred (`alwaysLoad` off): a member may have
// hundreds of third-party tools, which Claude Code finds through its tool search instead of carrying them all.

import { createSdkMcpServer, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { CONNECTOR_BRIDGE_LIMITS, CONNECTOR_BRIDGE_SERVER } from "@ocw/contracts";
import type { ConnectorBridgeSnapshot } from "../runtime.js";
import { CONNECTOR_SERVER_INSTRUCTIONS, registerConnectorTools } from "./tools.js";

export interface ClaudeConnectorsServerOptions {
  /** The server's version (the daemon's). */
  version: string;
  /**
   * The grant to list and call now, or null: no turn holds one, or this instance is no longer the registered one. The
   * adapter keeps one instance while the tool set is the same, so each call takes the grant of its own turn here.
   */
  current(): ConnectorBridgeSnapshot | null;
}

export function createClaudeConnectorsServer({
  version,
  current,
}: ClaudeConnectorsServerOptions): McpSdkServerConfigWithInstance {
  const config = createSdkMcpServer({
    name: CONNECTOR_BRIDGE_SERVER,
    version,
    alwaysLoad: false,
    instructions: CONNECTOR_SERVER_INSTRUCTIONS,
    timeout: CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs,
    tools: [],
  });
  registerConnectorTools(config.instance.server, {
    list: async () => current()?.tools ?? [],
    invoke: async (name, args, signal) => {
      const snapshot = current();
      if (!snapshot) return { status: "unavailable" };
      const response = await snapshot.invoke(name, args, signal);
      if (current() === snapshot) return response;
      const readOnly = snapshot.tools.find((tool) => tool.name === name)?.readOnly;
      return { status: readOnly === false ? "unknown" : "unavailable" };
    },
  });
  return config;
}
