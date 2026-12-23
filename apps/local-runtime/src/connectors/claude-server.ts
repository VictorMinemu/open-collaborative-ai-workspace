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
   * The grant digest this instance was built for. It covers the author too, so a call left from one author's prompt
   * never runs under another's grant, even when both have the very same tools.
   */
  digest: string;
  /** The live grant, or null: no turn holds one, or this instance is no longer the registered one. */
  current(): ConnectorBridgeSnapshot | null;
}

export function createClaudeConnectorsServer({
  version,
  digest,
  current,
}: ClaudeConnectorsServerOptions): McpSdkServerConfigWithInstance {
  const live = () => {
    const snapshot = current();
    return snapshot?.digest === digest ? snapshot : null;
  };
  const config = createSdkMcpServer({
    name: CONNECTOR_BRIDGE_SERVER,
    version,
    alwaysLoad: false,
    instructions: CONNECTOR_SERVER_INSTRUCTIONS,
    timeout: CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs,
    tools: [],
  });
  registerConnectorTools(config.instance.server, {
    list: async () => live()?.tools ?? [],
    invoke: async (name, args, signal) => {
      const snapshot = live();
      if (!snapshot) return { status: "unavailable" };
      const response = await snapshot.invoke(name, args, signal);
      if (live() === snapshot) return response;
      const readOnly = snapshot.tools.find((tool) => tool.name === name)?.readOnly;
      return { status: readOnly === false ? "unknown" : "unavailable" };
    },
  });
  return config;
}
