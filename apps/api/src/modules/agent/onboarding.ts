import {
  EventTypes,
  ONBOARDING_LIMITS,
  type OnboardingTrigger,
  type OnboardingUpdatedEvent,
  type TurnOnboardingBlock,
} from "@ocw/contracts";
import { agentOnboarding, agents, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import { systemSkills } from "../skills";
import { buildPersonContext } from "./person-context";

/**
 * Phase 07.26 (D-01, D-02, D-03, D-13, D-37, D-43, D-44, D-57; AGS4-01): the onboarding interview of a personal agent,
 * the API side of its state. One owner-only `agent_onboarding` row per agent × owner (RLS: tenant AND owner, strict):
 * nobody but the owner reads or changes it, an admin and a user-less session included, so every read here runs as the
 * owner (the caller's own transaction, or `asOwner` for the one user-less caller, `applyCellStatus`).
 *
 * - `beginOnboarding` (create, later the offer and `/perfil`): the row `running`, one ids-only `agent.onboarding_start`
 *   job, the audit and the owner's event, all in the caller's transaction (D-01: no message is fabricated here).
 * - `queueStartOnReady`: the cell reported the agent `ready`; the start job is queued again at once when the running row
 *   has no turn yet (D-44).
 * - `onboardingBlocksFor`: the interview blocks of one owner turn, only in the row's conversation while it runs (D-03,
 *   Pitfall 14), counting the turn.
 * - `completeOnboarding`: the owner saved the profile; the row is `done`.
 *
 * This file imports neither `memory`, `identity` nor `agent-channel` (each of them imports `agent`). Audits and events
 * carry ids only, never the skill, the person's context or a message.
 */

/** The provisioning wait's backoff step (D-44: about ten tries over five minutes). */
export const ONBOARDING_RETRY_SECONDS = 30;

type OnboardingRow = typeof agentOnboarding.$inferSelect;

/**
 * Runs `fn` with `app.user_id` set to `ownerUserId` (transaction-local), then restores the previous value: the
 * `withPersonalOwner` lens of memory/access.ts, copied because `agent` must not import `memory`. Used only where a
 * user-less transaction must read that one owner's own interview row (`queueStartOnReady`).
 */
async function asOwner<T>(tx: Tx, ownerUserId: string, fn: () => Promise<T>): Promise<T> {
  const res = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
  const previous = ((res.rows[0] as { uid: string | null } | undefined)?.uid ?? "") as string;
  if (previous === ownerUserId) return fn();
  await tx.execute(sql`select set_config('app.user_id', ${ownerUserId}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${previous}, true)`);
  }
}

/** The start job's key for a run (D-44): the same run never has two different base keys. */
export const onboardingStartKey = (rowId: string, runs: number): string => `onboarding:${rowId}:${runs}`;

/** `onboarding.updated { agentId }` on the owner's own stream only (never `org:`): ids only, the client refetches. */
export async function publishOnboarding(
  tx: Tx,
  core: Core,
  ownerUserId: string,
  agentId: string,
): Promise<void> {
  const ev: OnboardingUpdatedEvent = { agentId };
  await core.realtime.appendEvent(tx, `user:${ownerUserId}`, EventTypes.onboardingUpdated, ev);
}

/**
 * Starts (or restarts) the interview of `agentId` with its owner, in the caller's transaction, which runs as that owner
 * (RLS shows the owner's row only). A new row is `running`, run 1; an existing one is set `running` again with one more
 * run, no turn yet, the given conversation, a new `started_at` and no `last_turn_at` / `completed_at`. Then one ids-only
 * `agent.onboarding_start` job (`singletonKey onboarding:<row>:<runs>`, about 5 s later), the audit
 * `onboarding.started { agentId, trigger }` and `onboarding.updated` for the owner. A failure rolls the caller back.
 */
export async function beginOnboarding(
  tx: Tx,
  core: Core,
  p: {
    agentId: string;
    ownerUserId: string;
    conversationId: string;
    locale: string | null;
    trigger: OnboardingTrigger;
  },
): Promise<{ id: string; runs: number }> {
  const { organizationId } = tenantOf(tx);
  const [row] = await tx
    .insert(agentOnboarding)
    .values({
      organizationId,
      agentId: p.agentId,
      ownerUserId: p.ownerUserId,
      status: "running",
      conversationId: p.conversationId,
      locale: p.locale,
      runs: 1,
      turns: 0,
    })
    .onConflictDoUpdate({
      target: [agentOnboarding.organizationId, agentOnboarding.agentId, agentOnboarding.ownerUserId],
      set: {
        status: "running",
        runs: sql`${agentOnboarding.runs} + 1`,
        turns: 0,
        conversationId: p.conversationId,
        locale: p.locale,
        startedAt: sql`now()`,
        lastTurnAt: null,
        completedAt: null,
        updatedAt: sql`now()`,
      },
    })
    .returning({ id: agentOnboarding.id, runs: agentOnboarding.runs });
  if (!row) throw new Error("onboarding row upsert returned no row");
  await core.jobs.sendInTx(
    tx,
    "agent.onboarding_start",
    { organizationId, onboardingId: row.id, userId: p.ownerUserId },
    {
      singletonKey: onboardingStartKey(row.id, row.runs),
      startAfter: new Date(Date.now() + ONBOARDING_LIMITS.startDelaySeconds * 1000),
    },
  );
  await core.audit.record(tx, {
    action: "onboarding.started",
    resourceType: "agent",
    resourceId: p.agentId,
    actorKind: "user",
    actorId: p.ownerUserId,
    userId: p.ownerUserId,
    agentId: p.agentId,
    metadata: { agentId: p.agentId, trigger: p.trigger },
  });
  await publishOnboarding(tx, core, p.ownerUserId, p.agentId);
  return row;
}

/**
 * From `applyCellStatus` on a real transition to `ready` (D-44, Pitfall 1): for a personal agent, through its owner's
 * lens (the cell's transaction is user-less), the start job is queued again with the run's own key and no delay when
 * the running row has had no turn yet, so the provisioning wait ends as soon as the cell knows the agent. The handler
 * decides everything again under the row's lock, so an extra job delivers nothing.
 */
export async function queueStartOnReady(
  tx: Tx,
  core: Core,
  agent: { id: string; scope: string; ownerUserId: string | null },
): Promise<boolean> {
  const owner = agent.ownerUserId;
  if (agent.scope !== "personal" || !owner) return false;
  const row = await asOwner(tx, owner, async () => {
    const [r] = await tx
      .select({ id: agentOnboarding.id, runs: agentOnboarding.runs })
      .from(agentOnboarding)
      .where(
        and(
          eq(agentOnboarding.agentId, agent.id),
          eq(agentOnboarding.ownerUserId, owner),
          eq(agentOnboarding.status, "running"),
          eq(agentOnboarding.turns, 0),
        ),
      )
      .limit(1);
    return r ?? null;
  });
  if (!row) return false;
  await core.jobs.sendInTx(
    tx,
    "agent.onboarding_start",
    { organizationId: tenantOf(tx).organizationId, onboardingId: row.id, userId: owner },
    { singletonKey: onboardingStartKey(row.id, row.runs) },
  );
  return true;
}

/** The (agent, owner) row through the transaction's own lens, locked; null when it is not visible. */
async function lockRow(tx: Tx, agentId: string, ownerUserId: string): Promise<OnboardingRow | null> {
  const [row] = await tx
    .select()
    .from(agentOnboarding)
    .where(and(eq(agentOnboarding.agentId, agentId), eq(agentOnboarding.ownerUserId, ownerUserId)))
    .for("update")
    .limit(1);
  return row ?? null;
}

/**
 * The interview blocks of one turn of `agentId` for `ownerId` (D-03): only when the agent is a live personal agent of
 * `ownerId` and its row (read through the transaction's own lens: the turn's human is the owner here, anyone else sees
 * no row) is `running`, below `ONBOARDING_LIMITS.maxTurns` interview turns, in this very conversation (an agent chat
 * the owner opens mid-interview carries none, Pitfall 14). The turn is counted (`turns + 1`, `last_turn_at`); a turn the
 * daily limit later refuses still counts (the 40-turn stop is a bound, not a bill). `messageBody` is the seam of the
 * `/perfil` restart (07.26-22). The person's context is built as the owner; without one there is no block.
 */
export async function onboardingBlocksFor(
  tx: Tx,
  p: {
    agentId: string;
    ownerId: string;
    conversationId: string;
    messageBody: string;
    perms: Pick<PermissionService, "decide">;
  },
): Promise<TurnOnboardingBlock | null> {
  void p.messageBody;
  const [agent] = await tx
    .select({ scope: agents.scope, ownerUserId: agents.ownerUserId })
    .from(agents)
    .where(and(eq(agents.id, p.agentId), isNull(agents.deletedAt)))
    .limit(1);
  if (agent?.scope !== "personal" || agent.ownerUserId !== p.ownerId) return null;
  const row = await lockRow(tx, p.agentId, p.ownerId);
  if (row?.status !== "running" || row.conversationId !== p.conversationId) return null;
  if (row.turns >= ONBOARDING_LIMITS.maxTurns) return null;
  const skill = (await systemSkills()).internal("onboarding");
  if (!skill) return null;
  const personContext = await buildPersonContext(tx, {
    userId: p.ownerId,
    agentId: p.agentId,
    locale: row.locale,
    perms: p.perms,
  });
  if (!personContext) return null;
  await tx
    .update(agentOnboarding)
    .set({ turns: sql`${agentOnboarding.turns} + 1`, lastTurnAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(agentOnboarding.id, row.id));
  return { skill: { name: skill.name, version: skill.version, text: skill.text }, personContext };
}

/**
 * The owner saved the profile (D-07, D-13): the running row of (agent, owner) becomes `done` with `completed_at`, audited
 * `onboarding.completed { agentId }` and announced to the owner. No row, or a row not running: nothing. Runs as the
 * owner (the save route's transaction, or the owner's approved decision).
 */
export async function completeOnboarding(
  tx: Tx,
  core: Core,
  p: { agentId: string; ownerUserId: string },
): Promise<boolean> {
  const row = await lockRow(tx, p.agentId, p.ownerUserId);
  if (row?.status !== "running") return false;
  await tx
    .update(agentOnboarding)
    .set({ status: "done", completedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(agentOnboarding.id, row.id));
  await core.audit.record(tx, {
    action: "onboarding.completed",
    resourceType: "agent",
    resourceId: p.agentId,
    actorKind: "user",
    actorId: p.ownerUserId,
    userId: p.ownerUserId,
    agentId: p.agentId,
    metadata: { agentId: p.agentId },
  });
  await publishOnboarding(tx, core, p.ownerUserId, p.agentId);
  return true;
}
