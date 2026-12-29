import type { ConnectorAuthMode } from "@ocw/contracts";
import { connectorAccounts, mcpServers, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { isUnreviewedProviderServer } from "../connectors";
import { allowedAfterOutsideContent, serverSourceOf, unreviewedOf } from "./connect-pipeline";

/**
 * 07.41-15 review (J, K): the one gate every path that reaches a catalog server applies to a server a member installed
 * from the public list (`mcp_servers.registry_name`): `ocw_connect`'s stations (`connect.ts`) and `ocw_connector_find`
 * with the person's own find (`connector-find.ts`). It decides from the server itself, never from the path:
 * - such a server is shown with its host and "not reviewed" (`unreviewedOf`), or not at all when that cannot be
 *   composed (`undisclosed`);
 * - after outside content it is the public list until the person has connected it (`serverSourceOf`): `outside_content`.
 * A service of the connection provider that a member brought in (ADR-0174) follows the same rule after outside content;
 * its address is the provider the company chose, so it needs no disclosure.
 * Any other server passes with no disclosure.
 */

/** The member's custody (`connector_accounts.custody`). */
const MEMBER_CUSTODY = "member" as const;

export type PublicListGate =
  | { ok: true; unreviewed: { host: string; publisher: string } | null }
  | { ok: false; reason: "outside_content" | "undisclosed" };

/** Whether `userId` has their own connected account on the server (any label). */
export async function hasOwnConnection(tx: Tx, serverId: string, userId: string): Promise<boolean> {
  const [own] = await tx
    .select({ id: connectorAccounts.id })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.serverId, serverId),
        eq(connectorAccounts.custody, MEMBER_CUSTODY),
        eq(connectorAccounts.ownerUserId, userId),
        eq(connectorAccounts.status, "connected"),
      ),
    )
    .limit(1);
  return own !== undefined;
}

/** The gate for `server` and `userId` in a turn that is (`tainted`) or is not after outside content. */
export async function publicListGate(
  tx: Tx,
  server: {
    id: string;
    registryName: string | null;
    url: string | null;
    authMode: ConnectorAuthMode;
    installOrigin: string;
  },
  userId: string,
  tainted: boolean,
): Promise<PublicListGate> {
  if (server.registryName === null)
    return tainted && isUnreviewedProviderServer(server) && !(await hasOwnConnection(tx, server.id, userId))
      ? { ok: false, reason: "outside_content" }
      : { ok: true, unreviewed: null };
  const unreviewed = server.url ? unreviewedOf(server.registryName, server.url) : null;
  if (!unreviewed) return { ok: false, reason: "undisclosed" };
  if (tainted) {
    const connected = await hasOwnConnection(tx, server.id, userId);
    if (!allowedAfterOutsideContent(serverSourceOf(server, connected)))
      return { ok: false, reason: "outside_content" };
  }
  return { ok: true, unreviewed };
}

/**
 * 07.41 review ME-04: whether the server a card names still answers at the host the card disclosed. A tap (the sign-in,
 * the key) reaches the server's address as it is NOW, while the card's hash binds the host it showed when it was
 * posted (`candidate.unreviewed`): an address edited since (an admin's edit, a template re-filled) must never receive
 * the person's grant or key. The public-list disclosure is recomputed from the live row (`unreviewedOf`) and must equal
 * the stated one, host and namespace; a server that now has a disclosure the card never showed, or lost one, fails too.
 * Read in the tap's transaction, as the asker.
 */
export async function statedHostHolds(
  tx: Tx,
  serverId: string,
  stated: { host: string; publisher: string } | null,
): Promise<boolean> {
  const [server] = await tx
    .select({ registryName: mcpServers.registryName, url: mcpServers.url })
    .from(mcpServers)
    .where(eq(mcpServers.id, serverId))
    .limit(1);
  if (!server) return false;
  const live =
    server.registryName !== null && server.url ? unreviewedOf(server.registryName, server.url) : null;
  if (server.registryName !== null && live === null) return false;
  if (live === null || stated === null) return live === stated;
  return live.host === stated.host && live.publisher === stated.publisher;
}
