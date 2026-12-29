import { randomBytes } from "node:crypto";
import {
  ComposioToolkitSlug,
  type ConnectorAuthMode,
  isProviderHostedMode,
  toolkitName,
} from "@ocw/contracts";
import { connectorAccounts, mcpServers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../../core";
import { conflict } from "../../../lib/errors";
import type { PermissionService } from "../../organization";
import { orgResource } from "../../organization";
import { memberRegistryInstallsOn } from "../connect-api";

/**
 * ADR-0174: a service of the provider's catalogue that a member brought in. Nobody of the company reviewed it, so until a
 * person has connected it, it counts as the public list. An admin's own request, or an admin's change of who may use it
 * (`updateMcpServer`), makes it the company's (`install_origin = 'admin'`).
 */
export const isUnreviewedProviderServer = (server: { authMode: ConnectorAuthMode; installOrigin: string }) =>
  isProviderHostedMode(server.authMode) && server.installOrigin === "member";

/** Whether the asker may use a service nobody of the company reviewed: the public list's switch, or an admin. */
export async function mayUseUnreviewed(tx: Tx, perms: PermissionService, userId: string): Promise<boolean> {
  return (
    (await memberRegistryInstallsOn(tx)) ||
    (await perms.decide(tx, { kind: "user", userId }, "mcp.manage", orgResource())).allowed
  );
}

/** Whether the person already has an account there, one that needs a new sign-in included. */
async function holdsAccount(tx: Tx, serverId: string, userId: string): Promise<boolean> {
  const [own] = await tx
    .select({ id: connectorAccounts.id })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.serverId, serverId),
        eq(connectorAccounts.custody, "member"),
        eq(connectorAccounts.ownerUserId, userId),
      ),
    )
    .limit(1);
  return own !== undefined;
}

/**
 * Whether the person may sign in to this service of the provider now. Every way to a sign-in asks it: the chat, the card,
 * Settings and the return from the provider's page.
 */
export async function mayConnectProviderServer(
  tx: Tx,
  perms: PermissionService,
  server: { id: string; authMode: ConnectorAuthMode; installOrigin: string },
  userId: string,
): Promise<boolean> {
  return (
    !isUnreviewedProviderServer(server) ||
    (await holdsAccount(tx, server.id, userId)) ||
    (await mayUseUnreviewed(tx, perms, userId))
  );
}

export async function ensureProviderServer(
  tx: Tx,
  core: Core,
  {
    toolkit,
    name,
    actorUserId,
    byAdmin = false,
  }: { toolkit: string; name: string; actorUserId: string; byAdmin?: boolean },
) {
  const { organizationId } = tenantOf(tx);
  const base = core.env.composioBaseUrl;
  if (!base || !ComposioToolkitSlug.safeParse(toolkit).success)
    throw conflict("Advanced connections unavailable", "provider_unavailable");
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:provider-server:${organizationId}`}))`);
  const [existing] = await tx
    .select({ id: mcpServers.id })
    .from(mcpServers)
    .where(and(eq(mcpServers.connectionProvider, "composio"), eq(mcpServers.providerToolkit, toolkit)));
  if (existing) return existing.id;
  const taken = new Set(
    (await tx.select({ name: mcpServers.name }).from(mcpServers)).map((r) => r.name.toLowerCase()),
  );
  let available = name;
  for (let i = 2; taken.has(available.toLowerCase()); i++) available = `${name} ${i}`;
  const [row] = await tx
    .insert(mcpServers)
    .values({
      organizationId,
      authMode: "provider_hosted",
      connectionProvider: "composio",
      providerToolkit: toolkit,
      name: available,
      safeName: `m${randomBytes(4).toString("hex")}`,
      transport: "streamable-http",
      url: base,
      createdBy: actorUserId,
      personalAllowed: true,
      installOrigin: byAdmin || toolkitName(toolkit) !== null ? "admin" : "member",
    })
    .returning({ id: mcpServers.id });
  if (!row) throw new Error("missing provider server");
  await core.audit.record(tx, {
    action: "mcp.server.created",
    resourceType: "mcp_server",
    resourceId: row.id,
    metadata: { provider: "composio", serverId: row.id },
  });
  return row.id;
}
