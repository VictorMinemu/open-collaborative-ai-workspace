import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { OCW_MCP_PROTOCOL } from "@ocw/contracts";

export { workspaceCatalog } from "@ocw/contracts";

/** The SDK may counter-offer a supported revision. Only a mutually accepted, reviewed version can dispatch. */
export const WORKSPACE_MCP_PROTOCOL = OCW_MCP_PROTOCOL;
export function workspaceProtocolVersion(
  selected: unknown,
  accepted: readonly string[] = [WORKSPACE_MCP_PROTOCOL],
): typeof WORKSPACE_MCP_PROTOCOL | null {
  return selected === WORKSPACE_MCP_PROTOCOL &&
    SUPPORTED_PROTOCOL_VERSIONS.includes(selected) &&
    accepted.includes(selected)
    ? selected
    : null;
}
