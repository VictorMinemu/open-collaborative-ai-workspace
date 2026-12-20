import { randomUUID } from "node:crypto";
import type { ExternalClaim, ExternalClaimResult } from "@ocw/contracts";
import { messagingGenerations as turns } from "@ocw/db";
import { eq } from "drizzle-orm";
import { forbidden, notFound } from "../../lib/errors";
import type { Deps } from "./access";
import { holdForHuman } from "./contact-controls";
import { liveDecision } from "./decision";
import { notifyAssignment } from "./notices";
import { lockGeneration } from "./settlement";

export type ActiveCell = { organizationId: string; cellId: string; binding: string; active: () => boolean };
export async function claimExternal(
  d: Deps,
  cell: ActiveCell,
  claim: ExternalClaim,
): Promise<ExternalClaimResult> {
  return d.core.db.withTenant({ organizationId: cell.organizationId, userId: null }, async (tx) => {
    const { l, t, g } = await lockGeneration(tx, claim.generationId);
    if (g.agentId !== claim.agentId || g.eventId !== claim.eventId || g.cellId !== cell.cellId)
      throw notFound();
    if (!cell.active()) throw forbidden();
    if (g.state === "unknown") return { state: "unknown" };
    if (g.stoppedAt || g.state === "released") return { state: "stopped" };
    if (g.attemptedAt) return { state: g.state === "settled" ? "finished" : "busy" };
    if (!(await liveDecision(tx, d, l, t, g))) {
      await notifyAssignment(tx, d, await holdForHuman(tx, d.core, t, "expired"));
      return { state: "stopped" };
    }
    const now = Date.now();
    if (g.state === "claimed" && g.claimUntil && Date.parse(g.claimUntil) > now) {
      if (g.credentialId !== cell.binding || !g.operationId) return { state: "busy" };
      return {
        state: "claimed",
        operationId: g.operationId,
        expiresAt: new Date(g.claimUntil).toISOString(),
      };
    }
    if (!cell.active()) throw forbidden();
    const operationId = g.operationId ?? randomUUID(),
      expiresAt = new Date(Math.min(now + 30000, Date.parse(g.expiresAt))).toISOString();
    await tx
      .update(turns)
      .set({ operationId, state: "claimed", claimUntil: expiresAt, credentialId: cell.binding })
      .where(eq(turns.id, g.id));
    await d.core.audit.record(tx, {
      action: "messaging.turn_claimed",
      resourceType: "messaging_generation",
      resourceId: g.id,
      agentId: g.agentId,
    });
    return { state: "claimed", operationId, expiresAt };
  });
}
