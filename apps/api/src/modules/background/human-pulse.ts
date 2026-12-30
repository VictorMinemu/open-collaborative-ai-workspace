import { PULSE_PLAN_DEFAULTS, PulsePlan } from "@ocw/contracts";
import {
  agents,
  botPolicies,
  pulsePeople as P,
  personPreferences,
  pulseEnrollments,
  type Tx,
  tenantOf,
  pulseWakes as W,
} from "@ocw/db";
import { and, count, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { type BackgroundDeps, personalOwner } from "./access";
import type { BackgroundActor } from "./occurrences";
import { introduceAt, inWindow, localDay, nextOpening, nextPlanned } from "./pulse-plan";

/**
 * ADR-0198: who has Pulse and when their agent wakes. A look costs no model and leaves no row; only a wake does.
 * Not an automation: it would spend one of the person's ten and die with the agent, and their "no" with it.
 */

/** A wake nobody finished in this time is lost: the next look closes it. */
const WAKE_LEASE_MS = 30 * 60_000;
const SIGN_UPS_PER_TICK = 200;
const LOOKS_PER_TICK = 500;

/** The company's switch, off unless an administrator turned it on. Read again at every step. */
export async function companyPulseOn(tx: Tx) {
  const [policy] = await tx.select({ on: botPolicies.pulseEnabled }).from(botPolicies).limit(1);
  return policy?.on ?? false;
}

/** Whether this person's Pulse is this one, also when they stopped it. ADR-0068's then waits. */
export async function humanPulseRuns(tx: Tx) {
  const { userId } = tenantOf(tx);
  if (!userId || !(await companyPulseOn(tx))) return false;
  const [row] = await tx.select({ id: P.id }).from(P).where(eq(P.userId, userId));
  return !!row;
}

const agentLives = async (tx: Tx, agentId: string | null) => {
  if (!agentId) return false;
  const [row] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt), ne(agents.status, "disabled")));
  return !!row;
};

/** What the person's old Pulse says: the one that is on, or that they stopped it. A suspension is neither. */
async function oldPulse(tx: Tx, deps: BackgroundDeps, userId: string) {
  const rows = await tx
    .select()
    .from(pulseEnrollments)
    .where(eq(pulseEnrollments.userId, userId))
    .orderBy(pulseEnrollments.createdAt, pulseEnrollments.id);
  for (const row of rows)
    if (row.enabled && (await personalOwner(tx, deps, row.agentId))?.bot.status === "ready")
      return { on: row, stopped: false };
  return { on: null, stopped: rows.some((row) => row.stoppedAt) };
}

/** Signs one person up, or moves them to `agentId` because the agent they had is gone. Their "no" is never undone. */
export async function signUpForPulse(
  tx: Tx,
  deps: BackgroundDeps,
  { organizationId, userId, agentId }: BackgroundActor,
  now: Date,
  spread: number,
) {
  if (!(await companyPulseOn(tx))) return;
  const [current] = await tx.select().from(P).where(eq(P.userId, userId)).for("update");
  if (current && (current.state === "off" || (await agentLives(tx, current.agentId)))) return;
  const [preferences] = await tx
    .select({ timeZone: personPreferences.timeZone })
    .from(personPreferences)
    .where(eq(personPreferences.userId, userId));
  const old = await oldPulse(tx, deps, userId);
  const hours = old.on && {
    days: old.on.settings.days,
    start: old.on.settings.start,
    end: old.on.settings.end,
    timeZone: old.on.settings.timeZone,
  };
  const plan = PulsePlan.safeParse(
    current?.plan ?? { ...PULSE_PLAN_DEFAULTS, timeZone: preferences?.timeZone, ...hours },
  );
  if (!plan.success) return;
  const signedUp = {
    agentId: old.on?.agentId ?? agentId,
    state: "waiting" as const,
    lookAt: now.toISOString(),
    wakeAt: introduceAt(plan.data, now, spread).toISOString(),
  };
  const [row] = current
    ? await tx
        .update(P)
        .set({
          ...signedUp,
          conversationId: null,
          version: current.version + 1,
          updatedAt: now.toISOString(),
        })
        .where(eq(P.id, current.id))
        .returning()
    : await tx
        .insert(P)
        .values({
          organizationId,
          userId,
          plan: plan.data,
          ...(old.stopped
            ? { state: "off" as const, decidedBy: "person" as const, agentId }
            : { ...signedUp, decidedBy: "default" as const }),
        })
        .onConflictDoNothing()
        .returning();
  if (!row) return;
  await deps.core.audit.record(tx, {
    action: "background.pulse_signed_up",
    actorKind: "system",
    userId,
    agentId: row.agentId,
    resourceType: "pulse",
    resourceId: row.id,
    metadata: { state: row.state },
  });
}

/**
 * One look, as the person. Everything is read again under the row's lock, because the company, the person or an
 * administrator may have changed their mind since the clock queued it.
 */
export async function lookPulse(deps: BackgroundDeps, actor: BackgroundActor, id: string, now: Date) {
  await deps.core.db.withTenant(actor, async (tx) => {
    const { userId, agentId } = actor;
    const [person] = await tx
      .select()
      .from(P)
      .where(and(eq(P.id, id), eq(P.userId, userId)))
      .for("update");
    if (!person || person.state === "off" || person.agentId !== agentId) return;
    if (!(await companyPulseOn(tx))) return;
    if ((await personalOwner(tx, deps, agentId))?.bot.status !== "ready") return;

    const plan = PulsePlan.parse(person.plan);
    const day = localDay(plan, now);
    const move = (to: { lookAt?: Date; wakeAt?: Date }) =>
      tx
        .update(P)
        .set({
          ...(to.lookAt ? { lookAt: to.lookAt.toISOString() } : {}),
          ...(to.wakeAt ? { wakeAt: to.wakeAt.toISOString() } : {}),
        })
        .where(eq(P.id, id));
    if (!inWindow(plan, now) || (await deps.away?.(tx, userId, day))) {
      await move({ lookAt: nextOpening(plan, now) });
      return;
    }

    const [open] = await tx
      .select({ id: W.id, leaseUntil: W.leaseUntil })
      .from(W)
      .where(and(eq(W.pulseId, id), inArray(W.state, ["queued", "running"])))
      .for("update");
    if (open) {
      if (new Date(open.leaseUntil) > now) return;
      await tx
        .update(W)
        .set({ state: "failed", reason: "lost", finishedAt: now.toISOString() })
        .where(eq(W.id, open.id));
    }

    if (!person.wakeAt || new Date(person.wakeAt) > now) return;
    const [today] = await tx
      .select({ n: count() })
      .from(W)
      .where(and(eq(W.pulseId, id), eq(W.day, day), ne(W.state, "cancelled")));
    if ((today?.n ?? 0) >= plan.wakesPerDay) {
      await move({ wakeAt: nextOpening(plan, now) });
      return;
    }
    await tx.insert(W).values({
      organizationId: actor.organizationId,
      userId,
      agentId,
      pulseId: id,
      cause: person.state === "waiting" ? "introduction" : "planned",
      day,
      leaseUntil: new Date(now.getTime() + WAKE_LEASE_MS).toISOString(),
    });
    await move({ wakeAt: nextPlanned(plan, now) });
  });
}

const Candidates = z.array(
  z.strictObject({ organization_id: z.uuid(), user_id: z.uuid(), agent_id: z.uuid() }),
);
const Looks = z.array(z.strictObject({ organization_id: z.uuid(), id: z.uuid() }));

/** Every minute, before any tenant: who to sign up and whose look is due. The database answers ids only. */
export async function tickHumanPulse(deps: BackgroundDeps, now: Date, spread: () => number = Math.random) {
  const { core } = deps;
  const candidates = Candidates.parse(
    (await core.db.pool.query("select * from app.pulse_candidates($1)", [SIGN_UPS_PER_TICK])).rows,
  );
  for (const { organization_id: organizationId, user_id: userId, agent_id: agentId } of candidates) {
    const actor = { organizationId, userId, agentId };
    try {
      await core.db.withTenant(actor, (tx) => signUpForPulse(tx, deps, actor, now, spread()));
    } catch {
      // One person's failure never stops the others. They are a candidate again next minute.
      core.log.warn({ organizationId, agentId }, "Pulse sign-up failed");
    }
  }
  const looks = Looks.parse(
    (
      await core.db.pool.query("select * from app.claim_pulse_looks($1,$2)", [
        LOOKS_PER_TICK,
        now.toISOString(),
      ])
    ).rows,
  );
  for (const { organization_id: organizationId, id } of looks)
    await core.db.withTenant({ organizationId }, (tx) =>
      core.jobs.sendInTx(tx, "pulse.look", { organizationId, pulseId: id }),
    );
}

/** Whose Pulse `id` is, resolved inside its tenant: a job never says who it acts for. */
export async function pulseActor(
  core: Core,
  organizationId: string,
  id: string,
): Promise<BackgroundActor | null> {
  return core.db.withTenant({ organizationId }, async (tx) => {
    const [actor] = (
      await tx.execute<{ user_id: string; agent_id: string }>(sql`select * from app.pulse_actor(${id})`)
    ).rows;
    return actor ? { organizationId, userId: actor.user_id, agentId: actor.agent_id } : null;
  });
}
