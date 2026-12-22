import type { ConnectorAccountAudience } from "@ocw/contracts";
import { connectRequests, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { canonicalHash } from "../../lib/canonical-json";
import type { ConnectWayIn } from "./connect-pipeline";

/**
 * Phase 07.41 (D-02, D-03; CC-11, CC-12): the store of connect requests (`app.connect_requests`), one row per connect
 * intent, readable and writable only by its asker (owner-only RLS on `asker_user_id`, on top of the tenant policy).
 * The row is the pipeline's state: the station reached, the widget the card shows and its state, the chosen server, the
 * label, the audience as stable ids and the hash the next decision must carry. Nothing secret is ever stored here.
 *
 * Every function runs in the caller's tenant transaction as the asker; a load or a transition for anyone else finds
 * no row (RLS) and answers null.
 */

export type ConnectRequestRow = typeof connectRequests.$inferSelect;
export type ConnectRequestInsert = typeof connectRequests.$inferInsert;

/** An audience with its ids sorted, so equal audiences hash the same whatever order they were chosen in. */
export function sortedAudience(audience: ConnectorAccountAudience): ConnectorAccountAudience {
  switch (audience.kind) {
    case "units":
      return { kind: "units", unitIds: [...audience.unitIds].sort() };
    case "people":
      return { kind: "people", userIds: [...audience.userIds].sort() };
    default:
      return audience;
  }
}

/**
 * The hash a sign-in (or the next decision) must carry (R-03): bound to the request, the server, the label, the
 * audience (ids sorted) and the way in, so a tap consents to exactly what the card showed. Computed by the API only.
 */
export function actionHashOf(p: {
  requestId: string;
  serverId: string | null;
  label: string | null;
  audience: ConnectorAccountAudience | null;
  wayIn: ConnectWayIn | null;
}): string {
  return canonicalHash({
    v: 1,
    requestId: p.requestId,
    serverId: p.serverId,
    label: p.label,
    audience: p.audience ? sortedAudience(p.audience) : null,
    wayIn: p.wayIn,
  });
}

/** Inserts one request for the transaction's user (the asker); the caller mints the id. */
export async function createConnectRequest(
  tx: Tx,
  values: Omit<ConnectRequestInsert, "organizationId" | "askerUserId"> & { id: string },
): Promise<ConnectRequestRow> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw new Error("createConnectRequest without an asker");
  const [row] = await tx
    .insert(connectRequests)
    .values({ ...values, organizationId, askerUserId: userId })
    .returning();
  if (!row) throw new Error("connect request not inserted");
  return row;
}

/** The request as its asker reads it (owner-only RLS; another person, an admin or no user reads null). */
export async function loadConnectRequest(
  tx: Tx,
  requestId: string,
  opts: { lock?: boolean } = {},
): Promise<ConnectRequestRow | null> {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const query = tx
    .select()
    .from(connectRequests)
    .where(and(eq(connectRequests.id, requestId), eq(connectRequests.askerUserId, userId)));
  const [row] = opts.lock ? await query.for("update") : await query;
  return row ?? null;
}

/** What a transition may change (never the asker, the agent, the turn, the conversation or the intent). */
export type ConnectRequestChange = Partial<
  Pick<
    ConnectRequestInsert,
    | "station"
    | "widget"
    | "state"
    | "serverId"
    | "candidate"
    | "label"
    | "audience"
    | "wayIn"
    | "options"
    | "change"
    | "outcome"
    | "actionHash"
    | "undoHash"
    | "undoUntil"
    | "accountId"
    | "providerLabel"
    | "resultCode"
    | "supersededBy"
    | "expiresAt"
    | "cardMessageId"
  >
>;

/**
 * Moves a request on, optimistically: only when its `updated_at` is still `expectedUpdatedAt` (the row the caller
 * decided from), so two decisions on the same card never both apply. Null = the row changed meanwhile, or is not the
 * caller's.
 */
export async function transitionConnectRequest(
  tx: Tx,
  p: { requestId: string; expectedUpdatedAt: string; set: ConnectRequestChange },
): Promise<ConnectRequestRow | null> {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const [row] = await tx
    .update(connectRequests)
    // clock_timestamp(): two transitions in one transaction still get distinct stamps.
    .set({ ...p.set, updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(connectRequests.id, p.requestId),
        eq(connectRequests.askerUserId, userId),
        eq(connectRequests.updatedAt, p.expectedUpdatedAt),
      ),
    )
    .returning();
  return row ?? null;
}
