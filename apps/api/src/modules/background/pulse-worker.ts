import type { PulseOutcome } from "@ocw/contracts";
import {
  pulseEnrollments as E,
  backgroundEvidence as Evidence,
  followUps as F,
  pulseLimits as L,
  backgroundOccurrences as Q,
  type Tx,
} from "@ocw/db";
import { and, eq, gt, inArray } from "drizzle-orm";
import { activeTaskIn, lockOrganizationTasks } from "../agent-channel";
import { type BackgroundDeps, personalOwner } from "./access";
import { readAgreement } from "./follow-ups";
import { humanPulseRuns } from "./human-pulse";
import { type BackgroundActor, claimDuePulse, type OccurrenceLease } from "./occurrences";
import { finalizePulse, runBoundedCheck } from "./pulse-admission";
import { reservePulse } from "./pulse-ledger";
import { advancePulse, pulseAdmission } from "./pulse-window";
import { queueFollowUp } from "./source-events";

export async function queuePulse(deps: BackgroundDeps, actor: BackgroundActor, id: string, now: Date) {
  await deps.core.db.withTenant(actor, async (tx) => {
    if ((await personalOwner(tx, deps, actor.agentId))?.bot.status !== "ready") return;
    // ADR-0198: one Pulse at a time. This one keeps its clock and its settings, and goes on if the company turns the
    // other one off.
    const held = await humanPulseRuns(tx);
    await claimDuePulse(tx, deps.core, id, now, (enrollment, scheduled, at) => {
      const step = advancePulse(enrollment, scheduled, at);
      return held ? { slot: step.slot, next: step.next, held } : step;
    });
  });
}

/** A pulse-triggered review can only use a current enrollment, even after a queue delay.
 * A calendar or event review has independent consent and always keeps its own clock. */
export async function livePulse(tx: Tx, lease: OccurrenceLease, now: Date): Promise<PulseOutcome | null> {
  if (!lease.pulseId) return "interrupted";
  const [enrollment] = await tx.select().from(E).where(eq(E.id, lease.pulseId)).for("update");
  if (!enrollment?.enabled || enrollment.agentId !== lease.agentId || enrollment.version !== lease.revision)
    return "interrupted";
  const [limit] = await tx.select().from(L).where(eq(L.userId, lease.userId)).for("share");
  if (limit?.version !== lease.limitVersion) return "interrupted";
  return pulseAdmission(enrollment.settings, new Date(lease.scheduledAt), now) ? null : "outside_hours";
}

export async function runPulse(
  deps: BackgroundDeps,
  actor: BackgroundActor,
  lease: OccurrenceLease,
  now: Date,
) {
  if (
    !lease.pulseId ||
    actor.agentId !== lease.agentId ||
    actor.organizationId !== lease.organizationId ||
    actor.userId !== lease.userId
  )
    return;
  const { core } = deps;
  const authorized = await core.db.withTenant(actor, async (tx) => {
    await lockOrganizationTasks(tx);
    const reason = await livePulse(tx, lease, now);
    const [current] = await tx
      .select()
      .from(Q)
      .where(
        and(
          eq(Q.id, lease.id),
          eq(Q.eventId, lease.eventId),
          eq(Q.leaseId, lease.leaseId),
          eq(Q.state, "claimed"),
          gt(Q.leaseUntil, now.toISOString()),
        ),
      )
      .for("update");
    if (!current) return null;
    if (reason || (await personalOwner(tx, deps, lease.agentId))?.bot.status !== "ready") {
      await finalizePulse(tx, lease, reason ?? "model_unavailable", now);
      return null;
    }
    const agreements = await tx
      .select({ id: F.id, conversationId: F.conversationId })
      .from(F)
      .where(
        and(eq(F.agentId, actor.agentId), eq(F.userId, actor.userId), inArray(F.status, ["active", "ready"])),
      )
      .orderBy(F.id)
      .limit(100);
    let outcome: PulseOutcome = "no_change";
    let candidate: string | null = null;
    for (const { id, conversationId } of agreements) {
      if (await activeTaskIn(tx, { conversationId, agentId: actor.agentId, threadRootId: null })) {
        outcome = "busy";
        continue;
      }
      const { row, review, model } = await readAgreement(tx, deps, id, true);
      const child = await queueFollowUp(tx, deps, id, now, { kind: "pulse", pulseId: lease.id });
      if (!child) continue;
      outcome = "checked";
      if (
        candidate ||
        child.cause !== "pulse" ||
        review.terms.assessment !== "private" ||
        !child.sourceVersion
      )
        continue;
      if (review.model?.modelId !== model.modelId || review.model.provider !== model.provider) {
        outcome = "model_unavailable";
        continue;
      }
      const checked = await tx
        .select({ id: Evidence.criterionId })
        .from(Evidence)
        .where(
          and(
            eq(Evidence.followUpId, id),
            eq(Evidence.revision, row.revision),
            eq(Evidence.sourceVersion, child.sourceVersion),
          ),
        );
      if (review.terms.criteria.some((c) => c.test === "review" && !checked.some((x) => x.id === c.id)))
        candidate = child.id;
    }
    if (candidate) {
      const permit = await reservePulse(tx, core, lease, now);
      if (permit.ok) return { permit, child: candidate };
      outcome = permit.reason;
    }
    await finalizePulse(tx, lease, outcome, now);
    return null;
  });
  if (authorized) await runBoundedCheck(core, actor, lease, authorized.permit, authorized.child, now);
}
