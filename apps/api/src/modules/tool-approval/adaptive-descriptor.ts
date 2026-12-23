import { canonicalJson, InventoryArguments, isInventoryMode, isStreamableMcp } from "@ocw/contracts";
import type { mcpServers, mcpServerTools } from "@ocw/db";
import { sha256Hex } from "../../lib/crypto";
import { inventoryToolSchema, reviewedInventoryTool } from "../../lib/reviewed-inventory";
import { actionTypeFor, preapprovalBlock } from "./risk";

export { inventoryOutput, inventoryToolSchema } from "../../lib/reviewed-inventory";

type Installation = Pick<
  typeof mcpServers.$inferSelect,
  | "id"
  | "url"
  | "transport"
  | "authMode"
  | "headers"
  | "trustedChaining"
  | "status"
  | "orgEnabled"
  | "safeName"
  | "updatedAt"
  | "probedAt"
>;
type Tool = Pick<
  typeof mcpServerTools.$inferSelect,
  "serverId" | "name" | "openclawName" | "readOnly" | "destructive" | "inputSchema"
>;
const digest = (value: unknown) => sha256Hex(canonicalJson(value));

/** Requires an installed connector AND the operator's reviewed endpoint. A matching name or read-only hint cannot enroll it. */
export function inventoryBinding(allowed: readonly string[], server: Installation, tool: Tool) {
  if (
    !server.url ||
    !allowed.includes(server.url) ||
    !isStreamableMcp(server.transport) ||
    !isInventoryMode(server.authMode) ||
    server.headers.length !== 0 ||
    server.trustedChaining ||
    server.status !== "ready" ||
    !server.orgEnabled ||
    !server.probedAt ||
    server.id !== tool.serverId ||
    !/^m[a-f0-9]{8}$/.test(server.safeName) ||
    tool.openclawName !== `${server.safeName}__read_record` ||
    !reviewedInventoryTool(tool) ||
    actionTypeFor(tool.openclawName) !== "read"
  )
    return null;
  const endpoint = new URL(server.url);
  if (
    endpoint.href !== server.url ||
    !/^https?:$/.test(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    /[?#@]/.test(server.url)
  )
    return null;
  return {
    installationId: server.id,
    endpointDigest: digest([
      "inventory_availability",
      1,
      server.id,
      server.url,
      server.transport,
      server.safeName,
      server.probedAt,
      server.updatedAt,
    ]),
    accountDigest: digest(["credential-free", 1, server.id, server.authMode, server.updatedAt]),
    schemaDigest: digest(["read_record", 1, inventoryToolSchema, { available: "boolean" }]),
    destinationDigest: digest([server.id, endpoint.origin, endpoint.pathname]),
  };
}
export type InventoryBinding = NonNullable<ReturnType<typeof inventoryBinding>>;
export function inventoryCall({
  binding,
  server,
  tool,
  allowed,
  args,
  account,
  outside,
}: {
  binding: InventoryBinding;
  server: Installation;
  tool: Tool;
  allowed: readonly string[];
  args: unknown;
  account: string | null;
  outside: boolean;
}) {
  if (account !== null || outside !== false) return null;
  const input = InventoryArguments.safeParse(args);
  if (
    !input.success ||
    preapprovalBlock({
      tool: tool.openclawName,
      args: input.data,
      outside,
      destructive: tool.destructive,
      knownDestination: false,
    })
  )
    return null;
  const current = inventoryBinding(allowed, server, tool);
  if (!current || canonicalJson(current) !== canonicalJson(binding)) return null;
  return { name: "read_record" as const, arguments: input.data };
}
