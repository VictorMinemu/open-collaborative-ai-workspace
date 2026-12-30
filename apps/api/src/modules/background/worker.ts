import { backgroundOccurrences as Q, pulseReservations as R, backgroundExecutions as X } from "@ocw/db";
import { and, eq, inArray, lte } from "drizzle-orm";
import { cancelPrivateEvents, dispatchHelper, lockOrganizationTasks, recoverHelper } from "../agent-channel";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { tickHumanPulse } from "./human-pulse";
import { type BackgroundHandlers, registerBackgroundJobs } from "./jobs";
import { type BackgroundActor, reconcileOccurrence } from "./occurrences";
import { reconcilePulseCharge } from "./pulse-admission";
import { lookPulse } from "./pulse-look";
import { queuePulse } from "./pulse-worker";
import { reviewOccurrence } from "./review";
import { queueFollowUp, sourceEvent } from "./source-events";

export async function recoverReview(deps: BackgroundDeps, actor: BackgroundActor, id: string, now: Date) {
  const { core } = deps;
  const generation = await core.db.withTenant(actor, async (tx) => {
    await lockOrganizationTasks(tx);
    const [old] = await tx
      .select()
      .from(Q)
      .where(
        and(
          eq(Q.id, id),
          eq(Q.agentId, actor.agentId),
          lte(Q.leaseUntil, now.toISOString()),
          inArray(Q.state, ["queued", "claimed", "admitted"]),
        ),
      );
    if (!old) return;
    const [execution] = await tx.select().from(X).where(eq(X.occurrenceId, id));
    if (execution) {
      await cancelPrivateEvents(tx, core, [execution.eventId], now);
      await tx
        .update(Q)
        .set({
          state: old.state === "admitted" ? "uncertain" : "cancelled",
          outcome: "interrupted",
          finishedAt: now.toISOString(),
        })
        .where(and(eq(Q.id, id), eq(Q.state, old.state)));
      return;
    }
    if ((await reconcileOccurrence(tx, core, id, now)) === "uncertain" && old.pulseId) {
      const [hold] = await tx.select({ id: R.generationId }).from(R).where(eq(R.occurrenceId, id));
      return hold?.id;
    }
  });
  if (generation) await reconcilePulseCharge(core, actor, generation, now);
}
export function startBackground(deps: BackgroundDeps) {
  const { core } = deps;
  const handlers: BackgroundHandlers = {
    pulse: (actor, id, now) => queuePulse(deps, actor, id, backgroundNow(core, actor, now)),
    follow_up: async (actor, id, now) => {
      await core.db.withTenant(actor, (tx) =>
        queueFollowUp(tx, deps, id, backgroundNow(core, actor, now), { kind: "calendar" }),
      );
    },
    helper: (actor, id, now) => dispatchHelper(deps, actor, id, now),
    inspectHelper: (actor, id, now) => recoverHelper(deps, actor, { helperId: id }, now),
    source: (data, now) => sourceEvent(deps, data, now),
    review: (actor, id, now) => reviewOccurrence(deps, actor, id, backgroundNow(core, actor, now)),
    reconcile: (actor, id, now) => recoverReview(deps, actor, id, now),
    execution: async (actor, id, now) => {
      const [x] = await core.db.withTenant(actor, (tx) =>
        tx.select({ occurrenceId: X.occurrenceId }).from(X).where(eq(X.id, id)),
      );
      if (x?.occurrenceId) await recoverReview(deps, actor, x.occurrenceId, now);
      else if (x) await recoverHelper(deps, actor, { executionId: id }, now);
    },
  };
  handlers.humanPulse = {
    tick: (now) => tickHumanPulse(deps, now),
    look: (actor, id, now) => lookPulse(deps, actor, id, backgroundNow(core, actor, now)),
  };
  registerBackgroundJobs(core, handlers);
  return handlers;
}
