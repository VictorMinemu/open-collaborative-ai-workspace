import { canonicalJson } from "@ocw/contracts";
import type { TenantDb, Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { EnabledMcpPolicy, McpOAuthPolicy } from "../../config/mcp-oauth";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";

export {
  type EnabledMcpPolicy,
  MCP_CALLBACK,
  MCP_METADATA,
  type McpOAuthPolicy,
  RESOURCE_PATH,
  readMcpOAuthPolicy,
} from "../../config/mcp-oauth";

type SecretName = "OCW_MCP_LINK_SECRET" | "OCW_MCP_INTROSPECTION_SECRET";
export function issuerSecret(core: Pick<Core, "secretStore">, key: SecretName) {
  try {
    const secret = core.secretStore.resolveSync({ provider: "env", key });
    if (/^[!-~]{16,1024}$/.test(secret)) return secret;
  } catch {
    /* Never report the reference, path, contents or filesystem error. */
  }
  throw new Error("External MCP credentials unavailable");
}
export function checkIssuerCredentials(core: Pick<Core, "secretStore" | "env">) {
  const policy = core.env.mcpOAuth;
  if (
    policy.enabled &&
    issuerSecret(core, policy.profile.linking.secretRef) ===
      issuerSecret(core, policy.profile.inspector.secretRef)
  )
    throw new Error("External MCP credentials must be distinct");
}

export type InstalledMcp = { generation: number; fingerprint: string; policy: EnabledMcpPolicy };
export async function fenceMcpInstallation(db: TenantDb, policy: McpOAuthPolicy) {
  const fingerprint = sha256Hex(canonicalJson(policy.enabled ? policy : { enabled: false }));
  const generation = await db.lookups.fenceMcpInstallation(
    policy.enabled,
    policy.operatorGeneration,
    fingerprint,
  );
  if (!generation) throw new Error("External MCP generation is stale. Review the operator configuration.");
  return { generation, fingerprint, policy };
}
export async function currentInstallation(tx: Tx, installed: InstalledMcp) {
  const result = await tx.execute(
    sql`select app.mcp_current_installation(${installed.generation},${installed.fingerprint}) as ok`,
  );
  return result.rows[0]?.ok === true;
}
