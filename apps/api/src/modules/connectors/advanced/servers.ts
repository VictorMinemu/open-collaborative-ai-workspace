import { randomBytes } from "node:crypto";
import { ComposioToolkitSlug } from "@ocw/contracts";
import { mcpServers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../../core";
import { conflict } from "../../../lib/errors";

export async function ensureProviderServer(
  tx: Tx,
  core: Core,
  { toolkit, name, actorUserId }: { toolkit: string; name: string; actorUserId: string },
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
