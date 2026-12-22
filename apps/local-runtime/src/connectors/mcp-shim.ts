// `ocw-runtime connectors-mcp` (07.42 D-01, ADR-0117 §1): the `ocw_connectors` server as Codex starts it. It holds no
// tool, address or account: it reads its 0600 capability file and asks the daemon over the control socket. The daemon
// checks the live grant on every list and call, and the API decides each call. Never a listening socket, and never an
// argument, an answer or an exception's text in diagnostics.

import type { Readable, Writable } from "node:stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  BridgeTool,
  CONNECTOR_BRIDGE_LIMITS,
  CONNECTOR_BRIDGE_SERVER,
  ConnectorCallFrame,
  ConnectorCallResponse,
} from "@ocw/contracts";
import { z } from "zod";
import { ocwHome } from "../config.js";
import { controlSocketPath, toolControlClient } from "../control-socket.js";
import { readConnectorShim } from "../ocw-mcp/shim-token.js";
import { RUNTIME_VERSION } from "../version.js";
import { CONNECTOR_SERVER_INSTRUCTIONS, registerConnectorTools } from "./tools.js";

export const connectorControlCall = toolControlClient("connectors");

const Tools = z.array(BridgeTool).max(CONNECTOR_BRIDGE_LIMITS.tools);
const Call = ConnectorCallFrame.pick({ name: true, arguments: true });

export async function connectorsMcpShim(io: { env: NodeJS.ProcessEnv; stdin: Readable; stdout: Writable }) {
  const auth = await readConnectorShim(io.env);
  const socket = controlSocketPath(ocwHome(io.env));
  const server = new Server(
    { name: CONNECTOR_BRIDGE_SERVER, version: RUNTIME_VERSION },
    { instructions: CONNECTOR_SERVER_INSTRUCTIONS },
  );
  /** The tools seen here that only read: a failed call of any other may have run. */
  const readOnly = new Set<string>();
  registerConnectorTools(server, {
    list: async () => {
      const reply = await connectorControlCall(socket, { ...auth, cmd: "connectorToolList" }, 5000);
      if (!reply.ok) return [];
      const tools = Tools.parse(reply.result);
      for (const tool of tools) if (tool.readOnly) readOnly.add(tool.name);
      return tools;
    },
    invoke: async (name, args, signal) => {
      const call = Call.safeParse({ name, arguments: args });
      if (!call.success) return { status: "invalid" };
      try {
        const reply = await connectorControlCall(
          socket,
          { ...auth, cmd: "connectorToolCall", ...call.data },
          CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs,
          signal,
        );
        if (reply.ok) return ConnectorCallResponse.parse(reply.result);
      } catch {
        // The daemon may have sent it.
      }
      return { status: readOnly.has(name) ? "unavailable" : "unknown" };
    },
  });
  await server.connect(new StdioServerTransport(io.stdin, io.stdout));
}
