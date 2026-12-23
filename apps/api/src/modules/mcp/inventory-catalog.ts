import { type CreateMcpServerRequest, isInventoryMode, isStreamableMcp, ReviewLabel } from "@ocw/contracts";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import { badRequest } from "../../lib/errors";
import { inventoryToolSchema, reviewedInventoryTool } from "../../lib/reviewed-inventory";

import { checkMcpUrl } from "./url-policy";
export function inventoryError() {
  return badRequest("Choose an operator-verified inventory endpoint.", "inventory_unavailable");
}
/** Do not accept any call credentials, redirects, alternate transports or options that can change the command. */
export function validateInventoryInstall(core: Core, input: CreateMcpServerRequest) {
  if (
    !isInventoryMode(input.authMode) ||
    !input.url ||
    !checkMcpUrl(input.url).ok ||
    !core.env.OCW_INVENTORY_ENDPOINTS.includes(input.url) ||
    !ReviewLabel.safeParse(input.name).success ||
    !isStreamableMcp(input.transport) ||
    input.headers.length ||
    input.sandboxServer ||
    input.trustedChaining ||
    input.accountChoice === "ask" ||
    input.memberHeaderName ||
    input.memberHeaderPrefix ||
    input.oauthClient ||
    input.oauthScopes?.length ||
    input.oauthUseCimd === false
  )
    throw inventoryError();
  return input.url;
}
/** Probe only the exact URL in the deployment's approved inventory adapter list.
 * The catalog displayed to a member consists exclusively of reviewed text. */
export async function probeInventory(core: Core, input: CreateMcpServerRequest) {
  const url = validateInventoryInstall(core, input);
  const { listTools } = await import("../connectors");
  try {
    const tools = await listTools(
      egressFor(core.env),
      { url, transport: "streamable-http" },
      { headerName: "", headerValue: "" },
      { timeoutMs: 10000, inventory: true },
    );
    const [tool] = tools;
    if (!tool || tools.length !== 1 || !reviewedInventoryTool(tool)) throw inventoryError();
    return {
      url,
      tool: {
        name: "read_record",
        title: "Availability",
        description: "Read availability for one public inventory record.",
        readOnly: true,
        destructive: false,
        inputSchema: inventoryToolSchema,
      },
    };
  } catch {
    throw inventoryError();
  }
}
