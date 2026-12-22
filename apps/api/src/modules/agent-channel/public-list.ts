import { connectorAccounts, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { allowedAfterOutsideContent, serverSourceOf, unreviewedOf } from "./connect-pipeline";

/**
 * 07.41-15 review (J, K): the one gate every path that reaches a catalog server applies to a server a member installed
 * from the public list (`mcp_servers.registry_name`): `ocw_connect`'s stations (`connect.ts`) and `ocw_connector_find`
 * with the person's own find (`connector-find.ts`). It decides from the server itself, never from the path:
 * - such a server is shown with its host and "not reviewed" (`unreviewedOf`), or not at all when that cannot be
 *   composed (`undisclosed`);
 * - after outside content it is the public list until the person has connected it (`serverSourceOf`): `outside_content`.
 * A server without public-list provenance passes with no disclosure.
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
  server: { id: string; registryName: string | null; url: string | null },
  userId: string,
  tainted: boolean,
): Promise<PublicListGate> {
  if (server.registryName === null) return { ok: true, unreviewed: null };
  const unreviewed = server.url ? unreviewedOf(server.registryName, server.url) : null;
  if (!unreviewed) return { ok: false, reason: "undisclosed" };
  if (tainted) {
    const connected = await hasOwnConnection(tx, server.id, userId);
    if (!allowedAfterOutsideContent(serverSourceOf(server, connected)))
      return { ok: false, reason: "outside_content" };
  }
  return { ok: true, unreviewed };
}
