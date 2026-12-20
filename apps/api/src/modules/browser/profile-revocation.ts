import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { SandboxdClient } from "../sandbox";
import { auditClosed, closeContext, contextById } from "./contexts";
import { deliverPrivateClose } from "./private-close";

/** The narrow database operation can retire a recipient's derived state. It exposes only
 * context IDs to the owner transaction, never recipients' browser sessions or secrets. */
export async function revokeDerivedSessions(
  core: Core,
  tx: Tx,
  profileId: string,
  client: SandboxdClient | null,
) {
  const result = await tx.execute<{ context_id: string }>(
    sql`select * from app.retire_profile_state(${profileId}::uuid)`,
  );
  for (const { context_id: contextId } of result.rows) {
    // The session FK may have retired the page while removing its seal.
    const ctx = (await closeContext(tx, contextId, "access_lost")) ?? (await contextById(tx, contextId));
    if (!ctx?.closedAt) continue;
    await auditClosed(tx, core, ctx, "access_lost", { revoked: true });
    await deliverPrivateClose(tx, core, client, ctx);
  }
}
