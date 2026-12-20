import { BackgroundFailureCause } from "@ocw/contracts";
import {
  agentTurns,
  automationRuns,
  automations,
  backgroundFailures,
  backgroundOccurrences,
  orgMembers,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

export type ConnectionFailure = {
  serverId: string;
  connectionId: string;
} & (
  | { cause: "connection_lost"; connectionKind: "member" }
  | { cause: "managed_connection_lost"; connectionKind: "organization" | "bot" }
);
export type Blocker =
  | ConnectionFailure
  | { cause: Exclude<BackgroundFailureCause, "connection_lost" | "managed_connection_lost"> };
export type FailureSource =
  | { kind: "run"; eventId: string; agentId: string }
  | { kind: "follow_up"; occurrenceId: string; agentId: string };

type FailureInsert = typeof backgroundFailures.$inferInsert;

/** Store only the first decisive failure. All IDs come from the affected execution and the
 * account selected by the connector. The DB also verifies the account against this actor. */
export async function saveFailure(
  tx: Tx,
  attempt: Pick<FailureInsert, "agentId" | "automationId" | "runId" | "occurrenceId">,
  failure: Blocker,
): Promise<boolean> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId || !BackgroundFailureCause.safeParse(failure.cause).success) return false;
  const [active] = await tx
    .select({ id: orgMembers.id })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, userId), isNull(orgMembers.deactivatedAt)))
    .limit(1);
  if (!active) return false;
  const inserted = await tx
    .insert(backgroundFailures)
    .values({
      organizationId,
      userId,
      agentId: attempt.agentId,
      runId: attempt.runId ?? null,
      automationId: attempt.automationId ?? null,
      occurrenceId: attempt.occurrenceId ?? null,
      cause: failure.cause,
      ...("connectionId" in failure
        ? {
            connectionId: failure.connectionId,
            connectionKind: failure.connectionKind,
            serverId: failure.serverId,
          }
        : {}),
    })
    .onConflictDoNothing()
    .returning({ id: backgroundFailures.id });
  return inserted.length === 1;
}

/** Transaction-bound seam used by Agent Channel. Lock the run before it can be answered.
 * Its public reason stays available even to a late completion with no private-row visibility. */
export async function recordBackgroundFailure(
  tx: Tx,
  source: FailureSource,
  failure: Blocker,
): Promise<boolean> {
  const { userId } = tenantOf(tx);
  if (!userId) return false;
  if (source.kind === "follow_up") {
    const [row] = await tx
      .select({ id: backgroundOccurrences.id, followUpId: backgroundOccurrences.followUpId })
      .from(backgroundOccurrences)
      .where(
        and(
          eq(backgroundOccurrences.id, source.occurrenceId),
          eq(backgroundOccurrences.agentId, source.agentId),
          inArray(backgroundOccurrences.state, ["claimed", "admitted"]),
        ),
      )
      .for("update");
    if (!row?.followUpId) return false;
    return saveFailure(tx, { occurrenceId: row.id, agentId: source.agentId }, failure);
  }
  const [run] = await tx
    .select({
      runId: automationRuns.id,
      automationId: automationRuns.automationId,
      agentId: automations.agentId,
    })
    .from(automationRuns)
    .innerJoin(automations, eq(automationRuns.automationId, automations.id))
    .innerJoin(agentTurns, eq(agentTurns.eventId, automationRuns.agentEventId))
    .where(
      and(
        eq(automationRuns.agentEventId, source.eventId),
        eq(automationRuns.status, "delivered"),
        eq(automations.agentId, source.agentId),
        eq(automations.runAsUserId, userId),
        eq(agentTurns.userId, userId),
        eq(agentTurns.agentId, source.agentId),
        isNull(agentTurns.stoppedAt),
        isNull(agentTurns.privateKind),
        isNull(agentTurns.doneAt),
      ),
    )
    .for("update", { of: automationRuns });
  if (!run || !(await saveFailure(tx, run, failure))) return false;
  await tx
    .update(automationRuns)
    .set({ reason: failure.cause, updatedAt: sql`now()` })
    .where(eq(automationRuns.id, run.runId));
  return true;
}
