import { AgentChannelEventTypes, AgentTurnStopCellEvent, cellTopic } from "@ocw/contracts";
import {
  messagingGenerations as generations,
  messagingDays,
  messagingOutbox as outbox,
  type Tx,
  tenantOf,
  messagingThreads as threads,
} from "@ocw/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { releaseExternalTurn } from "../bot-capabilities";

// All callers already hold the link lock. A stop never reclaims an attempted generation or submission.
export async function invalidate(tx: Tx, core: Core, linkId: string, threadId?: string) {
  const pending = await tx
    .select()
    .from(generations)
    .where(
      and(
        eq(generations.linkId, linkId),
        threadId ? eq(generations.threadId, threadId) : undefined,
        isNull(generations.stoppedAt),
        inArray(generations.state, ["reserved", "claimed", "attempted"]),
      ),
    )
    .for("update");
  for (const g of pending) {
    if (!g.attemptedAt)
      await tx
        .update(messagingDays)
        .set({ held: sql`held-${g.maximum}`, admitted: sql`admitted-1` })
        .where(
          and(
            eq(messagingDays.linkId, linkId),
            eq(messagingDays.day, g.localDay),
            or(isNull(messagingDays.threadId), eq(messagingDays.threadId, g.threadId)),
          ),
        );
    if (!g.attemptedAt) await releaseExternalTurn(tx, g.agentId, g.botDay);
    await tx
      .update(generations)
      .set({ stoppedAt: sql`now()`, state: g.attemptedAt ? "unknown" : "released" })
      .where(eq(generations.id, g.id));
    await core.realtime.appendEvent(
      tx,
      cellTopic(tenantOf(tx).organizationId),
      AgentChannelEventTypes.turnStop,
      AgentTurnStopCellEvent.parse({ eventId: g.eventId, agentId: g.agentId }),
      { actorUserId: tenantOf(tx).userId ?? null },
    );
    await core.audit.record(tx, {
      action: "messaging.turn_stopped",
      resourceType: "messaging_generation",
      resourceId: g.id,
      agentId: g.agentId,
    });
  }
  const cancelled = await tx
    .update(outbox)
    .set({ state: "cancelled" })
    .where(
      and(
        eq(outbox.linkId, linkId),
        threadId ? eq(outbox.threadId, threadId) : undefined,
        eq(outbox.state, "queued"),
      ),
    )
    .returning({ id: outbox.id });
  if (cancelled.length)
    await tx
      .update(threads)
      .set({ disclosureId: null })
      .where(
        inArray(
          threads.disclosureId,
          cancelled.map((c) => c.id),
        ),
      );
}
