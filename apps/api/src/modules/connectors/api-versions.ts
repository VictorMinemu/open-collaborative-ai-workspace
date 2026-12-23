import { randomUUID } from "node:crypto";
import {
  API_CONNECTOR_LIMITS,
  ApiConnectorDefinition,
  type ConnectorAuthMode,
  canonicalJson,
  hasBlockingApiFinding,
  isApiConnector,
  isApiDestructive,
  scanApiConnectorDefinition,
} from "@ocw/contracts";
import {
  apiConnectorVersions,
  connectorAccounts,
  mcpServers,
  mcpServerTools,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { HttpError, notFound } from "../../lib/errors";
import { mcpServerUsable, safeServerName } from "../mcp";
import { orgResource } from "../organization";
import { decideAccountAudience, decideAccountManage } from "./account-rights";
import { accountAudienceOf } from "./account-store";
import { apiHostFindings } from "./api-host";
import { proposalDepsOf } from "./proposals";

export async function createApiConnectorServer(
  tx: Tx,
  input: {
    name: string;
    baseUrl: string;
    authMode: ConnectorAuthMode;
    createdBy: string;
    installOrigin?: "member" | "admin";
  },
) {
  const id = randomUUID();
  const taken = new Set((await tx.select({ name: mcpServers.safeName }).from(mcpServers)).map((r) => r.name));
  const [server] = await tx
    .insert(mcpServers)
    .values({
      id,
      organizationId: tenantOf(tx).organizationId,
      safeName: safeServerName(id, taken),
      name: input.name,
      url: input.baseUrl,
      transport: "http-api",
      authMode: input.authMode,
      createdBy: input.createdBy,
      installOrigin: input.installOrigin ?? "admin",
      status: "ready",
      personalAllowed: true,
    })
    .returning();
  if (!server) throw new Error("Missing API connector server");
  return server;
}

type VersionInput = {
  serverId: string;
  definition: unknown;
  origin: "agent" | "import" | "editor";
  outsideContent: boolean;
  source: Record<string, unknown> | null;
  authorUserId: string;
  authorAgentId: string | null;
};

export async function latestApiVersion(tx: Tx, serverId: string) {
  const [version] = await tx
    .select()
    .from(apiConnectorVersions)
    .where(eq(apiConnectorVersions.serverId, serverId))
    .orderBy(desc(apiConnectorVersions.seq))
    .limit(1);
  return version ?? null;
}

export function refusedDefinition(...codes: string[]): never {
  throw new HttpError(422, "api_definition_refused", "Cannot use this API definition.", {
    codes: [...new Set(codes)],
  });
}

/** Both table checks measure octet_length(jsonb::text). PostgreSQL adds a
 * space after each separator and prints numeric values without exponents.
 * Only visit the bounded, parsed definition. Punctuation inside strings is data. */
function jsonbBytes(value: unknown): number {
  if (value !== null && typeof value === "object") {
    const array = Array.isArray(value);
    let bytes = 2; // brackets or braces
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (bytes > 2) bytes += 2; // comma and space
      if (!array) bytes += Buffer.byteLength(JSON.stringify(key)) + 2; // colon and space
      bytes += jsonbBytes(item);
    }
    return bytes;
  }
  if (typeof value === "number") {
    const [mantissa, exponent] = Math.abs(value).toString().split("e");
    if (mantissa && exponent) {
      const power = Number(exponent);
      const digits = mantissa.replace(".", "").length;
      return (value < 0 ? 1 : 0) + (power < 0 ? 1 - power + digits : power + 1);
    }
  }
  return Buffer.byteLength(JSON.stringify(value));
}

/** Static checks only. DNS belongs outside the saving transaction. */
export function checkApiDefinition(core: Core, value: unknown) {
  const parsed = ApiConnectorDefinition.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path
        .map((p) => (typeof p === "number" ? p : /^[A-Za-z_]{1,32}$/.test(String(p)) ? String(p) : "*"))
        .join(".")
        .slice(0, 512),
      code: issue.message,
    }));
    throw new HttpError(422, "api_definition_invalid", "Invalid API definition.", { issues });
  }
  const definition = parsed.data;
  if (jsonbBytes(definition) > API_CONNECTOR_LIMITS.definitionBytes)
    throw new HttpError(422, "api_definition_invalid", "Invalid API definition.", {
      issues: [{ path: "", code: "too_large" }],
    });
  const scan = [...scanApiConnectorDefinition(definition), ...apiHostFindings(definition.baseUrl, core)];
  if (definition.auth.kind === "oauth_company_app") {
    const { authorizationUrl, tokenUrl } = definition.auth;
    if (authorizationUrl) scan.push(...apiHostFindings(authorizationUrl, core));
    scan.push(...apiHostFindings(tokenUrl, core));
  }
  if (hasBlockingApiFinding(scan))
    refusedDefinition(...scan.filter((f) => f.severity === "block").map((f) => f.code));
  return { definition, scan };
}

export function checkApiEdit(previous: unknown, definition: ApiConnectorDefinition) {
  const base = ApiConnectorDefinition.parse(previous);
  const previousUrl = new URL(base.baseUrl);
  const nextUrl = new URL(definition.baseUrl);
  if (previousUrl.origin !== nextUrl.origin) refusedDefinition("host_changed");
  // The base URL is the OAuth resource, including its path. Existing grants
  // are bound to that resource, issuer, flow and scope set.
  if (
    base.auth.kind !== definition.auth.kind ||
    (base.auth.kind === "oauth_company_app" &&
      (previousUrl.href !== nextUrl.href || canonicalJson(base.auth) !== canonicalJson(definition.auth)))
  )
    refusedDefinition("auth_changed");
}

/** Serialize publication by server. Reusing an older digest never rewinds the catalog. */
export async function createApiConnectorVersion(tx: Tx, input: VersionInput, core: Core) {
  const { definition, scan } = checkApiDefinition(core, input.definition);
  const { serverId } = input;
  const { organizationId } = tenantOf(tx);
  const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).for("update");
  if (!server || !isApiConnector(server.transport)) throw notFound();
  const latest = await latestApiVersion(tx, serverId);
  if (latest) checkApiEdit(latest.definition, definition);
  const definitionSha256 = sha256Hex(canonicalJson(definition));
  const [existing] = await tx
    .select()
    .from(apiConnectorVersions)
    .where(
      and(
        eq(apiConnectorVersions.serverId, serverId),
        eq(apiConnectorVersions.definitionSha256, definitionSha256),
      ),
    );
  if (existing) return existing;
  const [version] = await tx
    .insert(apiConnectorVersions)
    .values({
      organizationId,
      serverId,
      origin: input.origin,
      outsideContent: input.outsideContent,
      source: input.source,
      authorUserId: input.authorUserId,
      authorAgentId: input.authorAgentId,
      scan,
      definition,
      definitionSha256,
      seq: (latest?.seq ?? 0) + 1,
    })
    .returning();
  if (!version) throw new Error("Missing API connector version");
  if (server.url !== definition.baseUrl)
    await tx.update(mcpServers).set({ url: definition.baseUrl }).where(eq(mcpServers.id, serverId));
  await tx.delete(mcpServerTools).where(eq(mcpServerTools.serverId, serverId));
  await tx.insert(mcpServerTools).values(
    definition.tools.map((tool) => ({
      organizationId,
      serverId,
      name: tool.name,
      openclawName: `${server.safeName}__${tool.name}`,
      title: tool.title ?? null,
      description: tool.description,
      readOnly: tool.readOnly,
      destructive: isApiDestructive(tool),
      inputSchema: tool.inputSchema,
    })),
  );
  return version;
}

function toolOf(version: typeof apiConnectorVersions.$inferSelect | null, name: string) {
  if (!version) return null;
  const tool = ApiConnectorDefinition.parse(version.definition).tools.find((t) => t.name === name);
  return tool ? { versionId: version.id, sha256: version.definitionSha256, tool } : null;
}

export async function pinnedApiToolOf(
  tx: Tx,
  { accountId, toolName }: { accountId: string; toolName: string },
) {
  const [row] = await tx
    .select({ version: apiConnectorVersions })
    .from(connectorAccounts)
    .innerJoin(apiConnectorVersions, eq(apiConnectorVersions.id, connectorAccounts.apiVersionId))
    .where(eq(connectorAccounts.id, accountId));
  return toolOf(row?.version ?? null, toolName);
}

export async function apiToolFingerprint(
  tx: Tx,
  { serverId, toolName }: { serverId: string; toolName: string },
) {
  const value = toolOf(await latestApiVersion(tx, serverId), toolName);
  return value
    ? {
        versionId: value.versionId,
        sha256: value.sha256,
        method: value.tool.method,
        pathTemplate: value.tool.pathTemplate,
      }
    : null;
}

/** A lead may change the shared catalog only if every account belongs to
 * units they can manage. A private account can be hidden by RLS, so check
 * the existing tenant count without reading any owner's identity. */
export async function mayEditApiConnector(
  tx: Tx,
  { userId, serverId }: { userId: string; serverId: string },
  core: Core,
) {
  if (tenantOf(tx).userId !== userId) return false;
  const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId));
  if (
    !server?.orgEnabled ||
    !isApiConnector(server.transport) ||
    !(await mcpServerUsable(tx, serverId, userId))
  )
    return false;
  const { perms } = proposalDepsOf(core);
  const actor = { kind: "user" as const, userId };
  if (!(await perms.decide(tx, actor, "connector.connect", orgResource())).allowed) return false;
  if (server.createdBy === userId || (await perms.decide(tx, actor, "mcp.manage", orgResource())).allowed)
    return true;
  const privateAccounts = await tx.execute(
    sql`select 1 from app.connector_connection_counts(${serverId}::uuid) where connections>0`,
  );
  if (privateAccounts.rows.length) return false;
  const accounts = await tx
    .select({
      id: connectorAccounts.id,
      audienceKind: connectorAccounts.audienceKind,
      agentId: connectorAccounts.agentId,
    })
    .from(connectorAccounts)
    .where(eq(connectorAccounts.serverId, serverId));
  for (const account of accounts) {
    if (account.audienceKind !== "units" && account.audienceKind !== "people") return false;
    const audience = await accountAudienceOf(tx, account);
    if (
      !(await decideAccountAudience(tx, perms, actor, audience)).allowed ||
      !(await decideAccountManage(tx, perms, actor, audience)).allowed
    )
      return false;
  }
  return accounts.length > 0;
}

export async function moveAccountsToVersion(
  tx: Tx,
  { serverId, versionId, accountIds }: { serverId: string; versionId: string; accountIds: readonly string[] },
  core: Core,
) {
  const { userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const [version] = await tx
    .select({ id: apiConnectorVersions.id })
    .from(apiConnectorVersions)
    .where(and(eq(apiConnectorVersions.id, versionId), eq(apiConnectorVersions.serverId, serverId)));
  if (!version) throw notFound();
  const actor = { kind: "user" as const, userId };
  const { perms } = proposalDepsOf(core);
  for (const accountId of [...new Set(accountIds)].sort()) {
    const [account] = await tx
      .select({
        id: connectorAccounts.id,
        owner: connectorAccounts.ownerUserId,
        audienceKind: connectorAccounts.audienceKind,
        agentId: connectorAccounts.agentId,
      })
      .from(connectorAccounts)
      .where(eq(connectorAccounts.id, accountId))
      .for("update");
    if (!account) throw notFound();
    const audience = await accountAudienceOf(tx, account);
    if (
      (audience.kind === "owner" && account.owner !== userId) ||
      !(await decideAccountAudience(tx, perms, actor, audience)).allowed ||
      (audience.kind !== "owner" &&
        audience.kind !== "bot" &&
        !(await decideAccountManage(tx, perms, actor, audience)).allowed)
    )
      throw new HttpError(403, "not_editor", "You cannot move this account.");
    await pinAccountVersion(tx, { accountId, versionId }, core);
  }
}

/** The composite FK additionally enforces the account's server and organization. */
export async function pinAccountVersion(
  tx: Tx,
  { accountId, versionId }: { accountId: string; versionId: string },
  core: Core,
) {
  const [version] = await tx
    .select({ id: apiConnectorVersions.id })
    .from(apiConnectorVersions)
    .where(eq(apiConnectorVersions.id, versionId));
  if (!version) throw notFound();
  const [account] = await tx
    .update(connectorAccounts)
    .set({ apiVersionId: versionId })
    .where(eq(connectorAccounts.id, accountId))
    .returning({ serverId: connectorAccounts.serverId });
  if (!account) throw notFound();
  await core.audit.record(tx, {
    action: "connector.api_version_pinned",
    resourceType: "connector_account",
    resourceId: accountId,
    metadata: { serverId: account.serverId, accountId, versionId },
  });
}
