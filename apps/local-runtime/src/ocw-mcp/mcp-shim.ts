import type { Readable, Writable } from "node:stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isMcpWrite, OCW_MCP_LIMITS, OCW_MCP_SERVER, OcwMcpScope, parseMcpResponse } from "@ocw/contracts";
import { z } from "zod";
import { ocwHome } from "../config.js";
import { controlSocketPath, toolControlClient } from "../control-socket.js";
import { RUNTIME_VERSION } from "../version.js";
import { readWorkspaceShim } from "./shim-token.js";
import { registerWorkspaceTools } from "./tools.js";

export const workspaceControlCall = toolControlClient("workspace");

/** No listening socket, tool arguments or SDK exception text in diagnostics. */
export async function workspaceMcpShim(io: { env: NodeJS.ProcessEnv; stdin: Readable; stdout: Writable }) {
  const auth = await readWorkspaceShim(io.env);
  const socket = controlSocketPath(ocwHome(io.env));
  const server = new Server({ name: OCW_MCP_SERVER, version: RUNTIME_VERSION });
  registerWorkspaceTools(server, RUNTIME_VERSION, {
    list: async () => {
      const r = await workspaceControlCall(socket, { ...auth, cmd: "workspaceToolList" }, 3000);
      return r.ok ? z.array(OcwMcpScope).max(OcwMcpScope.options.length).parse(r.result) : [];
    },
    invoke: async (call, signal) => {
      try {
        const r = await workspaceControlCall(
          socket,
          { ...auth, cmd: "workspaceToolCall", call },
          OCW_MCP_LIMITS.deadlineMs + 2000,
          signal,
        );
        if (r.ok) return parseMcpResponse(call.name, r.result);
      } catch {
        /* A write may have reached the server. */
      }
      return { status: isMcpWrite(call) ? "unknown" : "unavailable" };
    },
  });
  await server.connect(new StdioServerTransport(io.stdin, io.stdout));
}
