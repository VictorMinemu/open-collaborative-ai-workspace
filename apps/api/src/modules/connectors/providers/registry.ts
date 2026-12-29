import type { AdvancedProviderState } from "@ocw/contracts";
import { connectionProviders, type Tx } from "@ocw/db";
import { and, eq, lte } from "drizzle-orm";
import type { Core } from "../../../core";
import { egressFor } from "../../../lib/egress";
import { createComposioProvider, lockProvider, SESSION_PREFIX } from "./composio";
import type { ConnectionProvider, ProviderContext } from "./types";

/** The copy of the provider's catalogue (`catalog.ts`), one per organization. */
export const TOOLKITS_PREFIX = "ocw:advanced:toolkits:";
const providers = new WeakMap<Core["env"], ConnectionProvider>();

export function connectionProviderFor(core: Core): ConnectionProvider | null {
  const baseUrl = core.env.composioBaseUrl;
  if (!baseUrl) return null;
  let provider = providers.get(core.env);
  if (!provider) {
    provider = createComposioProvider({ core, baseUrl, egress: egressFor(core.env) });
    providers.set(core.env, provider);
  }
  return provider;
}

export async function providerState(tx: Tx, core: Core): Promise<AdvancedProviderState> {
  if (!core.env.composioBaseUrl) return "unavailable";
  const [row] = await tx
    .select({ status: connectionProviders.status })
    .from(connectionProviders)
    .where(eq(connectionProviders.provider, "composio"))
    .limit(1);
  return row?.status ?? "off";
}

export async function markNeedsKey(core: Core, ctx: ProviderContext, attemptedAt: Date) {
  await core.db.withTenant(ctx, async (tx) => {
    await lockProvider(tx, ctx.organizationId);
    const [changed] = await tx
      .update(connectionProviders)
      .set({ status: "needs_key", updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(connectionProviders.organizationId, ctx.organizationId),
          eq(connectionProviders.provider, "composio"),
          eq(connectionProviders.status, "on"),
          // A late rejection for a previous key must not disable a newly saved one.
          lte(connectionProviders.testedAt, attemptedAt.toISOString()),
        ),
      )
      .returning({ organizationId: connectionProviders.organizationId });
    if (changed)
      await core.audit.record(tx, {
        action: "connections.advanced_key_failed",
        result: "error",
        resourceType: "connection_provider",
        resourceId: changed.organizationId,
      });
  });
}

/** A tenant DB transaction cannot enumerate members' private accounts. Evict only this tenant's Redis prefix. */
export async function clearProviderSessions(core: Core, organizationId: string) {
  const redis = core.bus.pub;
  await redis.del(`${TOOLKITS_PREFIX}${organizationId}`);
  const prefix = `${SESSION_PREFIX}${organizationId}:`;
  for await (const batch of redis.scanIterator({ MATCH: `${prefix}*`, COUNT: 100 })) {
    const keys = batch.filter((key) => key.startsWith(prefix));
    if (keys.length) await redis.del(keys);
  }
}
