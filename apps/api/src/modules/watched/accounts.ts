import { isInventoryMode, isPerMemberMode, pickWatchAccount, type WatchAccount } from "@ocw/contracts";
import { connectorAccounts, memberAccountShares, type Tx } from "@ocw/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { mcpServerUsable } from "../mcp";
import type { ServerRow } from "./service";

/**
 * Read member labels only for the current viewer. A board share names one connection. 07.40 (CC-04): only the viewer's
 * own accounts (member custody, owner = the viewer) from `connector_accounts`, never a pooled company or team account;
 * account ids are those of the legacy rows, so a stored `check_connection_id` keeps resolving.
 */
export async function watchAccounts(
  tx: Tx,
  userId: string,
  conversationId: string,
  servers: readonly string[],
) {
  const result = new Map<string, WatchAccount[]>();
  if (!servers.length) return result;
  const c = connectorAccounts;
  const s = memberAccountShares;
  const rows = await tx
    .select({
      serverId: c.serverId,
      id: c.id,
      label: c.label,
      isDefault: c.isDefault,
      status: c.status,
      share: s.id,
    })
    .from(c)
    .leftJoin(
      s,
      and(
        eq(s.organizationId, c.organizationId),
        eq(s.userId, c.ownerUserId),
        eq(s.resourceKind, "connector"),
        eq(s.resourceId, c.id),
        eq(s.conversationId, conversationId),
        isNull(s.revokedAt),
      ),
    )
    .where(and(eq(c.custody, "member"), eq(c.ownerUserId, userId), inArray(c.serverId, [...servers])))
    .orderBy(asc(c.connectedAt), asc(c.id));
  for (const { serverId, share, status, ...account } of rows) {
    const list = result.get(serverId) ?? [];
    // A member account is never pending (a CHECK in the schema); anything but connected reads as needs_reconnect.
    list.push({
      ...account,
      status: status === "connected" ? status : "needs_reconnect",
      shared: share !== null,
    });
    result.set(serverId, list);
  }
  return result;
}

/** Scheduled reads are bound to the linker. A different writer must use their own account. */
export async function watchAuthority(
  tx: Tx,
  server: ServerRow,
  userId: string,
  conversationId: string,
  connectionId?: string | null,
) {
  if (isInventoryMode(server.authMode) || !(await mcpServerUsable(tx, server.id, userId)))
    return { code: "connector_error" } as const;
  if (!isPerMemberMode(server.authMode)) {
    if (connectionId != null || !server.orgEnabled) return { code: "connector_error" } as const;
    return { code: null, connectionId: null } as const;
  }
  // A legacy watch without its original account is paused. Only a new selection can choose a default.
  if (connectionId === null) return { code: "member_account" } as const;
  const accounts = (await watchAccounts(tx, userId, conversationId, [server.id])).get(server.id) ?? [];
  if (!accounts.length) return { code: "not_connected" } as const;
  const account = pickWatchAccount(accounts, server.accountChoice, connectionId);
  if (!account) return { code: "member_account" } as const;
  if (account.status !== "connected") return { code: "not_connected" } as const;
  if (!account.shared) return { code: "member_account" } as const;
  return { code: null, connectionId: account.id } as const;
}
