import { composioToolkitFor } from "@ocw/contracts";
import {
  connectorAccounts,
  mcpServers,
  type Tx,
  tenantOf,
  advancedConnectionWaiters as waiters,
} from "@ocw/db";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Core } from "../../../core";
import { mcpServerUsable } from "../../mcp";
import { orgResource } from "../../organization";
import { nameRestricted, ruleRowsOf } from "../catalog-rules";
import { askerCatalog } from "../connect-api";
import { proposalDepsOf } from "../proposals";
import { providerState } from "../providers/registry";
import type { ProviderToolkit } from "../providers/types";
import { ensureAdvancedRequest } from "./requests";
import { ensureProviderServer, isUnreviewedProviderServer, mayUseUnreviewed } from "./servers";

export async function advancedWayIn(
  core: Core,
  tx: Tx,
  p: {
    organizationId: string;
    userId: string;
    entryId: string;
    said: string;
    serverId?: string;
    toolkit?: ProviderToolkit;
  },
) {
  const { userId, organizationId } = tenantOf(tx);
  if (!userId || p.userId !== userId || organizationId !== p.organizationId)
    return { kind: "unavailable" } as const;
  const state = await providerState(tx, core);
  if (state === "unavailable") return { kind: "unavailable" } as const;
  let toolkit = p.toolkit ?? composioToolkitFor(p.entryId, p.said);
  if (p.serverId) {
    const [s] = await tx.select().from(mcpServers).where(eq(mcpServers.id, p.serverId));
    const slug = s?.providerToolkit;
    if (!slug || s?.connectionProvider !== "composio") return { kind: "unavailable" } as const;
    toolkit = { slug, name: s.name };
  }
  if (!toolkit) return { kind: "unavailable" } as const;
  const { perms } = proposalDepsOf(core);
  const isAdmin = async () =>
    (await perms.decide(tx, { kind: "user", userId }, "mcp.manage", orgResource())).allowed;
  // ADR-0174: decided where the server is created, on every path to it: a card may be tapped long after it was posted.
  if (
    p.toolkit &&
    (!(await mayUseUnreviewed(tx, perms, userId)) ||
      nameRestricted(ruleRowsOf(await askerCatalog(tx, userId)), [p.toolkit.name, p.said]))
  )
    return { kind: "refused" } as const;
  const serverId =
    p.serverId ??
    (await ensureProviderServer(tx, core, {
      toolkit: toolkit.slug,
      name: toolkit.name,
      actorUserId: userId,
      byAdmin: await isAdmin(),
    }));
  const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId));
  if (!server?.orgEnabled || !(await mcpServerUsable(tx, serverId, userId)))
    return { kind: "refused" } as const;
  if (
    isUnreviewedProviderServer(server) &&
    !(await holdsAccount(tx, serverId, userId)) &&
    !(await mayUseUnreviewed(tx, perms, userId))
  )
    return { kind: "refused" } as const;
  const kind = state === "on" ? "ready" : (await isAdmin()) ? "turn_on" : "waiting_admin";
  return { kind, toolkit, server } as const;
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

export async function attachAdvancedWaiter(
  core: Core,
  tx: Tx,
  row: { widget: string; serverId: string | null; id: string },
) {
  if (row.widget !== "waiting_admin") return;
  const { userId, organizationId } = tenantOf(tx);
  if (!row.serverId || !userId) throw new Error("Missing advanced request owner");
  const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, row.serverId));
  if (!server?.providerToolkit) throw new Error("Missing advanced service");
  await ensureAdvancedRequest(core, tx, {
    organizationId,
    userId,
    toolkit: server.providerToolkit,
    connectRequestId: row.id,
  });
}

// A member may tap between the key commit and the worker's wake. Never wait for
// a worker holding this waiter while we hold the card it is about to update.
export async function releaseAtTap(tx: Tx, core: Core, requestId: string) {
  const { userId } = tenantOf(tx);
  if (!userId) return false;
  const [row] = await tx
    .select({ id: waiters.id })
    .from(waiters)
    .where(
      and(
        eq(waiters.connectRequestId, requestId),
        eq(waiters.userId, userId),
        eq(waiters.status, "waiting"),
        gt(waiters.createdAt, sql`now()-interval '14 days'`),
      ),
    )
    .for("update", { skipLocked: true });
  if (!row) return false;
  await tx.update(waiters).set({ status: "released", endedAt: sql`now()` }).where(eq(waiters.id, row.id));
  await core.audit.record(tx, {
    action: "connector.advanced_released",
    resourceType: "advanced_connection_waiter",
    resourceId: row.id,
    metadata: { requestId },
  });
  return true;
}
