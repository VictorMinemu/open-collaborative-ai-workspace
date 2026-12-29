import {
  ADVANCED_LIMITS,
  AdvancedKeySaveRequest,
  AdvancedKeySaveResponse,
  AdvancedStatusView,
  toolkitName,
} from "@ocw/contracts";
import { advancedConnectionRequests, connectionProviders, mcpServers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf, type Core, tenant } from "../../../core";
import { HttpError } from "../../../lib/errors";
import { orgResource, type PermissionService } from "../../organization";
import { lockProvider, sealComposioKey } from "../providers/composio";
import { clearProviderSessions, connectionProviderFor, providerState } from "../providers/registry";
import { ConnectionProviderError } from "../providers/types";
import { closeAdvancedRequest } from "./requests";

export const advancedLimit = (bucket: string) => ({
  max: 15,
  timeWindow: "1 minute",
  hook: "preHandler" as const,
  keyGenerator: (r: FastifyRequest) => `${bucket}:${r.auth?.userId ?? r.ip}`,
});
export async function requestSummary(tx: Tx, id?: string) {
  if (!id) {
    const [open] = await tx
      .select({ id: advancedConnectionRequests.id })
      .from(advancedConnectionRequests)
      .where(eq(advancedConnectionRequests.status, "open"));
    id = open?.id;
  }
  if (!id) return null;
  const query = await tx.execute<{
    waiting_count: number;
    user_ids: string[];
    toolkits: string[];
    opened_at: string;
    expires_at: string;
  }>(sql`select * from app.advanced_request_summary(${tenantOf(tx).organizationId}::uuid,${id}::uuid)`);
  return query.rows[0] ?? null;
}
/** The names people read for the services waited for: the usual one, else the one its server got from the provider. */
export async function serviceNames(tx: Tx, toolkits: string[]): Promise<string[]> {
  const unknown = toolkits.filter((slug) => toolkitName(slug) === null);
  const servers = unknown.length
    ? await tx
        .select({ slug: mcpServers.providerToolkit, name: mcpServers.name })
        .from(mcpServers)
        .where(
          and(eq(mcpServers.connectionProvider, "composio"), inArray(mcpServers.providerToolkit, unknown)),
        )
    : [];
  return toolkits
    .map((slug) => toolkitName(slug) ?? servers.find((s) => s.slug === slug)?.name ?? null)
    .filter((s): s is string => s !== null)
    .slice(0, ADVANCED_LIMITS.servicesShown);
}

export function registerAdvancedKeys(app: App, core: Core, perms: PermissionService) {
  const opts = () => ({
    logLevel: "info" as const,
    config: { authz: "user" as const, rateLimit: advancedLimit("advanced-key") },
    preHandler: [core.identity.requireUser, perms.requirePermission("mcp.manage")],
  });
  const tags = ["connectors"];
  const path = "/connectors/advanced";
  app.get(
    path,
    { ...opts(), schema: { tags, response: { 200: AdvancedStatusView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const [key] = await tx.select({ since: connectionProviders.setAt }).from(connectionProviders);
        const waiting = await requestSummary(tx);
        return {
          state: await providerState(tx, core),
          ...(key ? { since: new Date(key.since).toISOString() } : {}),
          waitingCount: waiting?.waiting_count ?? 0,
          services: await serviceNames(tx, waiting?.toolkits ?? []),
        };
      });
    },
  );
  app.put(
    `${path}/key`,
    { ...opts(), schema: { tags, body: AdvancedKeySaveRequest, response: { 200: AdvancedKeySaveResponse } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { organizationId, userId } = authOf(req);
      const provider = connectionProviderFor(core);
      if (!provider) throw new HttpError(409, "provider_unavailable", "Advanced connections unavailable");
      try {
        await provider.testKey(req.body.value);
      } catch (error) {
        const rejected = error instanceof ConnectionProviderError && error.code === "invalid_key";
        await core.db.withTenant(tenant(req), (tx) =>
          core.audit.record(tx, {
            action: "connections.advanced_key_rejected",
            resourceType: "organization",
            resourceId: organizationId,
            metadata: { provider: provider.id },
          }),
        );
        throw new HttpError(
          rejected ? 422 : 503,
          rejected ? "key_rejected" : "provider_unreachable",
          "Could not verify this key",
        );
      }
      await core.db.withTenant(tenant(req), async (tx) => {
        await lockProvider(tx, organizationId);
        if (!(await perms.decide(tx, { kind: "user", userId }, "mcp.manage", orgResource())).allowed)
          throw new HttpError(403, "forbidden", "Access denied");
        const [prev] = await tx
          .select()
          .from(connectionProviders)
          .where(eq(connectionProviders.provider, provider.id))
          .for("update");
        const secretId = await sealComposioKey(
          tx,
          core,
          organizationId,
          req.body.value,
          prev?.secretId ?? null,
        );
        const now = new Date().toISOString();
        const data = {
          status: "on" as const,
          testedAt: now,
          setBy: userId,
          setAt: now,
          updatedAt: now,
          secretId,
        };
        await tx
          .insert(connectionProviders)
          .values({ organizationId, provider: provider.id, ...data })
          .onConflictDoUpdate({
            target: [connectionProviders.organizationId, connectionProviders.provider],
            set: data,
          });
        await core.audit.record(tx, {
          action: "connections.advanced_key_saved",
          resourceType: "organization",
          resourceId: organizationId,
          metadata: { provider: provider.id, replaced: !!prev },
        });
        await closeAdvancedRequest(core, tx, { organizationId, userId }, prev?.status !== "on");
      });
      await clearProviderSessions(core, organizationId);
      return { state: "on" as const };
    },
  );
  app.delete(path, { ...opts(), schema: { tags } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { organizationId } = authOf(req);
    await core.db.withTenant(tenant(req), async (tx) => {
      await lockProvider(tx, organizationId);
      const [row] = await tx
        .delete(connectionProviders)
        .where(eq(connectionProviders.provider, "composio"))
        .returning();
      if (row) await core.secrets.remove(tx, row.secretId);
      await core.audit.record(tx, {
        action: "connections.advanced_turned_off",
        resourceType: "organization",
        resourceId: organizationId,
        metadata: { provider: "composio" },
      });
    });
    await clearProviderSessions(core, organizationId);
    return reply.code(204).send();
  });
}
