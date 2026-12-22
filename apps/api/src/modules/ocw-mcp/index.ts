import type { MemoryService } from "../memory";
import { registerMcpLinks } from "./link-routes";

export { createMcpAskAgent } from "./ask-agent";
export { createMcpConnect } from "./connect";
export { createMcpFiles } from "./files";
export { createMcpMemory } from "./memory";
export { createMcpPost } from "./post";
export { readWorkspace } from "./read";
export { createMcpSearch } from "./search";
export { retainsMcpSources } from "./sources";
export { createMcpTasks } from "./tasks";

import type { App, Core } from "../../core";
import { createMcpDispatcher, type McpDependencies } from "./dispatch";
import { checkIssuerCredentials, fenceMcpInstallation, type InstalledMcp } from "./oauth-policy";
import { registerMcpSettings } from "./settings";

export { createDeviceWorkspace } from "./device-calls";
export {
  type DeviceSource,
  type McpAuthority,
  type McpContext,
  type McpHandler,
  type McpPrincipal,
  type McpSource,
  mcpBinding,
  permitsTarget,
  refuseMcp,
} from "./dispatch";
export { mcpPreflight, registerMcpHttp } from "./http";
export { WORKSPACE_MCP_PROTOCOL, workspaceCatalog, workspaceProtocolVersion } from "./protocol";

/** Inbound workspace service only. Outbound servers retain their own catalog and permissions. */
export function createOcwMcpModule(core: Core, deps: McpDependencies & { memory?: MemoryService }) {
  const dispatcher = createMcpDispatcher(core, deps);
  let installed: InstalledMcp | null = null;
  const installation = () => installed;
  return {
    name: "ocw-mcp",
    ...dispatcher,
    installation,
    async start() {
      const state = await fenceMcpInstallation(core.db, core.env.mcpOAuth);
      checkIssuerCredentials(core);
      if (state.policy.enabled) installed = { ...state, policy: state.policy };
    },
    register(app: App) {
      app.addHook("onSend", async (_req, reply, payload) => {
        reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
        return payload;
      });
      registerMcpSettings(app, core, deps.perms, installation);
      if (deps.memory) registerMcpLinks(app, { core, perms: deps.perms, memory: deps.memory }, installation);
    },
  };
}
export type OcwMcpModule = ReturnType<typeof createOcwMcpModule>;
