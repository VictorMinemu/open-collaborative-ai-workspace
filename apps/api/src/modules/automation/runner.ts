import {
  AUTOMATION_LIMITS,
  type AutomationRunReason,
  BackgroundFailureCause,
  EventTypes,
  ONCE_MISSED_HOURS,
} from "@ocw/contracts";
import { automationConversations, automationRuns, automations, messageCards, type Tx } from "@ocw/db";
import { and, count, eq, gte, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { type JobContext, type JobData, lastAttempt } from "../../lib/jobs";
import { deliverAutomationRun, updatePlatformCardNotified } from "../agent-channel";
import { hasNewSince } from "../messaging/personal-read";
import { loadPersonalLink, personalLinkAllowed } from "../messaging/personal-state";
import type {
  ActionKindHandler,
  AutomationRow,
  AutomationSeamDeps,
  FireResult,
  RunRow,
  SettledFireResult,
} from "./actions";
import { saveFailure } from "./automation-failure";
import { boardDateFire, decideBoardDate } from "./board-date";
import {
  decideFire,
  localDate,
  localDayStart,
  outcomeOf,
  recordOutcome,
  writeAutomationNotice,
} from "./budget";
import { escalationFor } from "./escalation";
import { classifyFailure } from "./failure-action";
import { requeueDayWaitingItem } from "./fan-out";
import { inboundDelivery } from "./inbound";
import { checkAutomationModel, noticeModelRefused, storedModel } from "./model";
import { routineDefaultAllowed } from "./routines";
import { endReasonOf, missedPolicy, storedSchedule } from "./schedule";
import { isRefusal, postAnchor, reasonSentence, refusalReason, runCardFields, runPeople } from "./targets";
import { watchAnchor, watchFacts } from "./watch";
import { nextFireLate } from "./watch-clock";

/**
 * The runner (07.6-09; AUTO-01, D-01, D-03, D-07, D-12, P-07, P-09; Pitfalls 1 and 6). Scheduled automations run
 * outside the cell, on `core.jobs`:
 *
 * - `automation.tick` (every minute, once across replicas): `app.due_automations` gives ids only; each due automation is
 *   handled in its own organization's transaction under its row lock: re-checked (still active, still due), a missed
 *   instant older than 6 hours is recorded `skipped`/`missed`, a newer one becomes one `queued` run (unique per
 *   scheduled instant), `next_run_at` advances in the automation's zone past now (no catch-up burst), and one ids-only
 *   `automation.fire` job is enqueued in that same transaction. 07.24 (D-26): when the schedule has no next instant (a
 *   once fired, an end date passed, a one-off missed by more than 6 hours, which then gets no run) the same update ends
 *   the automation (`ended_at`, `end_reason`, `next_run_at` null; `status` untouched), audited `automation.ended`.
 *   The same tick turns runs still unanswered after 15 minutes (`app.stale_automation_runs`) into `no_reply`.
 * - `automation.fire` (one job per run, scheduled or Run now): opens the run-as person's transaction, locks the run
 *   (a run that is no longer `queued` is a no-op, so a retried job never posts twice), re-decides everything
 *   (`decideFire`; 07.24: an own model no longer allowed skips it `model_not_allowed`, no other model tried), then
 *   runs the action kind (`agent_turn`: the run card, then 06's `deliverAutomationRun`, whose turn is unattended:
 *   sandbox under 07.8's limits, never a browser). A skip posts nothing.
 *
 * Every settled run is audited with ids and codes only, its person hears `automation_run.updated`, and its outcome feeds
 * the breaker.
 */

/** How many due automations and stale runs one tick handles (the rest wait for the next minute). */
const TICK_BATCH = 500;
const NO_REPLY_MS = AUTOMATION_LIMITS.noReplyMinutes * 60_000;
/**
 * Fires one worker runs at once (07.6 review A MD-06): a slow fire (a digest's summary, a slow post) no longer holds
 * every other organization's runs; each fire still locks its run and automation, so one run never fires twice. Kept
 * small: a fire holds one of the tenant pool's 10 connections for its transaction.
 */
const FIRE_CONCURRENCY = 3;

export interface TickResult {
  /** Runs queued (fire jobs enqueued). */
  fired: number;
  /** Missed instants: recorded as skipped runs, or a one-off missed by more than 6 hours ended without a run. */
  skipped: number;
  /** Delivered runs turned `no_reply`. */
  noReply: number;
}

async function announceRun(core: Core, tx: Tx, a: Pick<AutomationRow, "id" | "runAsUserId">, runId: string) {
  await core.realtime.appendEvent(tx, `user:${a.runAsUserId}`, EventTypes.automationRunUpdated, {
    automationId: a.id,
    runId,
  });
}

/**
 * One due automation, in its organization's transaction (no person: the tick acts for nobody, and reads nothing but
 * this row and its runs). Returns what it did.
 */
async function tickAutomation(
  core: Core,
  organizationId: string,
  automationId: string,
  now: Date,
): Promise<"fired" | "skipped" | null> {
  return core.db.withTenant({ organizationId }, async (tx) => {
    // Serialises with a concurrent tick (another replica), a save, a pause and Run now on the same automation.
    const [a] = await tx.select().from(automations).where(eq(automations.id, automationId)).for("update");
    if (a?.status !== "active" || a.triggerKind !== "schedule" || !a.nextRunAt) return null;
    const scheduledFor = new Date(a.nextRunAt);
    if (scheduledFor.getTime() > now.getTime()) return null; // Another tick already advanced it.
    const schedule = storedSchedule(a);
    if (!schedule) return null;
    // 07.24 (D-13, D-26): a one-off missed by more than 6 hours (the server was down) never runs; it ends `missed`.
    const onceMissed =
      schedule.kind === "once" && now.getTime() - scheduledFor.getTime() > ONCE_MISSED_HOURS * 3_600_000;
    // The grid is kept (next from the scheduled instant, never from now); a late tick jumps past now once.
    const next = nextFireLate(schedule, a.watch, scheduledFor, now);
    // 07.24 (D-26): no next instant (a once fired or missed, an end date passed) ends the automation in this same row
    // lock; `status` keeps its value, so every existing query (lists, pause, due_automations) works unchanged.
    const endReason = next === null ? endReasonOf(schedule, onceMissed) : null;
    await tx
      .update(automations)
      .set({
        nextRunAt: next ? next.toISOString() : null,
        ...(endReason ? { endedAt: sql`now()`, endReason, version: sql`${automations.version} + 1` } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(automations.id, a.id));
    if (endReason) {
      await core.audit.record(tx, {
        action: "automation.ended",
        resourceType: "automation",
        resourceId: a.id,
        actorKind: "system",
        userId: a.runAsUserId,
        agentId: a.agentId,
        // The automation id and the reason code only.
        metadata: { automationId: a.id, endReason },
      });
      await core.realtime.appendEvent(tx, `user:${a.runAsUserId}`, EventTypes.automationUpdated, {
        automationId: a.id,
      });
    }
    if (endReason === "missed") {
      // 07.24 (D-06, D-26): the one-off that will never run tells its person, once.
      await writeAutomationNotice(tx, core, a, {
        kind: "automation.run_failed",
        dedupeKey: `automation:${a.id}:missed`,
        missed: true,
      });
    }
    if (onceMissed) return "skipped";

    const missed = missedPolicy(scheduledFor, now) === "skip";
    const [run] = await tx
      .insert(automationRuns)
      .values({
        organizationId,
        automationId: a.id,
        trigger: "schedule",
        scheduledFor: scheduledFor.toISOString(),
        status: missed ? "skipped" : "queued",
        reason: missed ? "missed" : null,
      })
      .onConflictDoNothing()
      .returning({ id: automationRuns.id });
    if (!run) return null; // This instant already has its run (unique per scheduled instant).

    const meta = {
      automationId: a.id,
      runId: run.id,
      trigger: "schedule",
      scheduledFor: scheduledFor.toISOString(),
    };
    if (missed) {
      await core.audit.record(tx, {
        action: "automation.run_skipped",
        resourceType: "automation_run",
        resourceId: run.id,
        actorKind: "system",
        userId: a.runAsUserId,
        agentId: a.agentId,
        metadata: { ...meta, reason: "missed" },
      });
    } else {
      // Ids only (Pitfall 7); the job exists only if this transaction commits.
      await core.jobs.sendInTx(tx, "automation.fire", { organizationId, runId: run.id });
      await core.audit.record(tx, {
        action: "automation.run_started",
        resourceType: "automation_run",
        resourceId: run.id,
        actorKind: "system",
        userId: a.runAsUserId,
        agentId: a.agentId,
        metadata: meta,
      });
    }
    await announceRun(core, tx, a, run.id);
    return missed ? "skipped" : "fired";
  });
}

/**
 * A delivered run nobody answered within 15 minutes: `no_reply`, its card says so (neutral notice), its person hears
 * it, it is audited, and it counts toward the breaker. Re-checked under the run's lock (an answer may have just landed).
 */
async function markNoReply(
  core: Core,
  organizationId: string,
  runId: string,
  before: Date,
): Promise<boolean> {
  const [actor] = await core.db.withTenant({ organizationId }, (tx) =>
    tx
      .select({ userId: automations.runAsUserId })
      .from(automationRuns)
      .innerJoin(automations, eq(automationRuns.automationId, automations.id))
      .where(eq(automationRuns.id, runId)),
  );
  if (!actor) return false;
  return core.db.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
    const [run] = await tx.select().from(automationRuns).where(eq(automationRuns.id, runId)).for("update");
    if (run?.status !== "delivered" || !run.deliveredAt) return false;
    if (new Date(run.deliveredAt).getTime() >= before.getTime()) return false;
    if (await settleBlockedRun(tx, core, runId)) return true;
    // Run, then its automation, then any stream: the one lock order of every writer (fire, tick, reply), so the
    // breaker's update below never waits on a fire while this holds the conversation's stream (07.6 review A MD-01).
    const [a] = await tx.select().from(automations).where(eq(automations.id, run.automationId)).for("update");
    if (!a) return false;
    await saveFailure(tx, { agentId: a.agentId, runId, automationId: a.id }, { cause: "timed_out" });
    const [settled] = await tx
      .update(automationRuns)
      .set({ status: "no_reply", reason: "no_reply", updatedAt: sql`now()` })
      .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, "delivered")))
      .returning({ id: automationRuns.id });
    if (!settled) return false;
    if (run.anchorMessageId) {
      const people = await runPeople(tx, a);
      await settleCard(
        core,
        tx,
        run.anchorMessageId,
        "No reply",
        "no_reply",
        people.bot,
        people.conversation,
        a,
      );
    }
    await core.audit.record(tx, {
      action: "automation.run_no_reply",
      resourceType: "automation_run",
      resourceId: run.id,
      actorKind: "system",
      userId: a.runAsUserId,
      agentId: a.agentId,
      metadata: { automationId: a.id, runId: run.id, agentId: a.agentId, reason: "no_reply" },
    });
    await announceRun(core, tx, a, run.id);
    // 07.24 (D-06): an unanswered run is a failed run for its person.
    await writeAutomationNotice(tx, core, a, {
      kind: "automation.run_failed",
      dedupeKey: failedKey(a, run.id, new Date()),
      runId: run.id,
    });
    await recordOutcome(tx, { core }, a, "failure", "no_reply", run.id);
    return true;
  });
}

/** One failure notice per run; a watch that checks every hour says it once a day (ADR-0157). */
const failedKey = (a: Pick<AutomationRow, "id" | "watch" | "timeZone">, runId: string, now: Date): string =>
  a.watch ? `automation:${a.id}:failed:${localDate(now, a.timeZone ?? "UTC")}` : `run:${runId}:failed`;

/** The run card's closing state: `failed` with its label and the reason sentence as a neutral notice. */
async function settleCard(
  core: Core,
  tx: Tx,
  anchorMessageId: string,
  label: string,
  reason: AutomationRunReason,
  bot: string,
  conversation: string | null,
  a: Pick<AutomationRow, "maxRunsPerDay">,
) {
  const [card] = await tx
    .select({ platformOwned: messageCards.platformOwned, notices: messageCards.notices })
    .from(messageCards)
    .where(eq(messageCards.messageId, anchorMessageId))
    .limit(1);
  if (!card?.platformOwned) return;
  const notice = {
    tone: "neutral" as const,
    text: reasonSentence(reason, { bot, conversation, maxRunsPerDay: a.maxRunsPerDay }),
  };
  // An outside-content warning stays first (UI-SPEC: the amber notice is always first).
  const kept = ((card.notices ?? []) as Array<{ tone: "warning" | "neutral"; text: string }>).filter(
    (n) => n.tone === "warning",
  );
  await updatePlatformCardNotified(tx, core, {
    messageId: anchorMessageId,
    status: "failed",
    statusLabel: label,
    notices: [...kept, notice].slice(0, 3),
  });
}

/**
 * One minute of the scheduler: every due automation (ids only, `app.due_automations`), then the no-reply sweep
 * (`app.stale_automation_runs`). Safe to run on several replicas at once and twice in the same minute: the row lock and
 * the re-check leave one run per scheduled instant. A failure on one automation is logged and never stops the others.
 */
export async function tickOnce(core: Core, now: Date = new Date()): Promise<TickResult> {
  const out: TickResult = { fired: 0, skipped: 0, noReply: 0 };
  const due = await core.db.pool.query<{ id: string; organization_id: string }>(
    "select id, organization_id from app.due_automations($1, $2)",
    [TICK_BATCH, now.toISOString()],
  );
  for (const row of due.rows) {
    try {
      const did = await tickAutomation(core, row.organization_id, row.id, now);
      if (did === "fired") out.fired++;
      else if (did === "skipped") out.skipped++;
    } catch (err) {
      core.log.warn(
        { automationId: row.id, err: { name: (err as Error)?.name, message: (err as Error)?.message } },
        "automation tick failed",
      );
    }
  }
  // 07.17 code review WR-02: items that waited for the bot's daily limit, once their automation's day has changed.
  const waiting = await core.db.pool.query<{ id: string; organization_id: string }>(
    "select id, organization_id from app.day_waiting_automation_items($1, $2)",
    [TICK_BATCH, now.toISOString()],
  );
  for (const row of waiting.rows) {
    try {
      await requeueDayWaitingItem(core, row.organization_id, row.id, now);
    } catch (err) {
      core.log.warn(
        { itemId: row.id, err: { name: (err as Error)?.name, message: (err as Error)?.message } },
        "automation item re-queue failed",
      );
    }
  }
  const before = new Date(now.getTime() - NO_REPLY_MS);
  const stale = await core.db.pool.query<{ id: string; organization_id: string }>(
    "select id, organization_id from app.stale_automation_runs($1, $2)",
    [TICK_BATCH, before.toISOString()],
  );
  for (const row of stale.rows) {
    try {
      if (await markNoReply(core, row.organization_id, row.id, before)) out.noReply++;
    } catch (err) {
      core.log.warn(
        { runId: row.id, err: { name: (err as Error)?.name, message: (err as Error)?.message } },
        "automation no-reply sweep failed",
      );
    }
  }
  return out;
}

/**
 * Settles a run that did not reach the cell: `skipped` (decided before anything was posted: no card) or `failed` (the
 * card was posted; it now says Failed with the reason). Audited with ids and the code, announced, fed to the breaker.
 * 07.24 (D-06): a failed run and the daily run limit (once per local day of `now` in the automation's zone) tell the
 * person it runs as, after everything else about the run is settled.
 */
async function settleRun(
  core: Core,
  tx: Tx,
  a: AutomationRow,
  run: RunRow,
  result: { status: "skipped" | "failed"; reason: AutomationRunReason; anchorMessageId?: string },
  now: Date = new Date(),
) {
  const [settled] = await tx
    .update(automationRuns)
    .set({
      status: result.status,
      reason: result.reason,
      ...(result.anchorMessageId
        ? {
            anchorMessageId: sql`coalesce(${automationRuns.anchorMessageId}, ${result.anchorMessageId}::uuid)`,
          }
        : {}),
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(automationRuns.id, run.id),
        eq(automationRuns.status, run.status === "delivered" ? "delivered" : "queued"),
      ),
    )
    .returning({ id: automationRuns.id });
  if (!settled) return;
  if (
    result.status === "failed" ||
    ["model_not_allowed", "runs_per_day", "board_not_readable", "agent_daily_limit"].includes(result.reason)
  ) {
    const cause = classifyFailure(result.reason);
    if (cause !== "connection_lost" && cause !== "managed_connection_lost") {
      await saveFailure(tx, { agentId: a.agentId, runId: run.id, automationId: a.id }, { cause });
    }
  }
  if (result.status === "failed" && result.anchorMessageId) {
    const people = await runPeople(tx, a);
    await settleCard(
      core,
      tx,
      result.anchorMessageId,
      "Failed",
      result.reason,
      people.bot,
      people.conversation,
      a,
    );
  }
  await core.audit.record(tx, {
    action: result.status === "skipped" ? "automation.run_skipped" : "automation.run_failed",
    resourceType: "automation_run",
    resourceId: run.id,
    actorKind: "system",
    userId: a.runAsUserId,
    agentId: a.agentId,
    metadata: { automationId: a.id, runId: run.id, trigger: run.trigger, reason: result.reason },
  });
  await announceRun(core, tx, a, run.id);
  if (result.status === "failed") {
    await writeAutomationNotice(tx, core, a, {
      kind: "automation.run_failed",
      dedupeKey: failedKey(a, run.id, now),
      runId: run.id,
    });
  } else if (result.reason === "runs_per_day" || (a.watch && result.reason === "agent_daily_limit")) {
    await writeAutomationNotice(tx, core, a, {
      kind: "automation.budget_hit",
      dedupeKey: `automation:${a.id}:budget:${localDate(now, a.timeZone ?? "UTC")}`,
      runId: run.id,
    });
  }
  await recordOutcome(tx, { core }, a, outcomeOf(result.status, result.reason), result.reason, run.id);
}

/** The durable refusal wins over both a later post and the timeout worker. An ordinary
 * answer cannot verify a repair, reset this streak or claim the same outcome twice. */
export async function settleBlockedRun(tx: Tx, core: Core, runId: string): Promise<boolean> {
  const [run] = await tx.select().from(automationRuns).where(eq(automationRuns.id, runId)).for("update");
  if (!run || (run.status !== "queued" && run.status !== "delivered")) return true;
  const parsed = BackgroundFailureCause.safeParse(run.reason);
  if (!parsed.success) return false;
  const [a] = await tx.select().from(automations).where(eq(automations.id, run.automationId)).for("update");
  if (a)
    await settleRun(core, tx, a, run, {
      status: "failed",
      reason: parsed.data,
      ...(run.anchorMessageId ? { anchorMessageId: run.anchorMessageId } : {}),
    });
  return true;
}

/** The link states a follow-up reads in: paired and syncing or connected (paused, attention, disconnected: not). */
const FOLLOW_UP_READABLE: ReadonlySet<string> = new Set(["syncing", "connected"]);

/**
 * Phase 34 (D-04, T-34-13-03): a follow-up's pre-check, in the fire transaction (which runs as the automation's
 * run-as member, so the owner-only personal tables are theirs), before any card, turn or model call. The switch, the
 * `messaging.personal` grain, the link's owner and its state are decided again (`source_unavailable` otherwise), then
 * one indexed query asks whether an incoming message of an allowed chat is newer than this automation's cursors and
 * its creation (`nothing_new` otherwise). Null = something is new: the run becomes its turn.
 */
async function followUpSkip(
  core: Core,
  deps: AutomationSeamDeps,
  tx: Tx,
  a: AutomationRow,
): Promise<AutomationRunReason | null> {
  const link = await loadPersonalLink(tx, a.runAsUserId);
  if (
    !link ||
    link.ownerUserId !== a.runAsUserId ||
    !FOLLOW_UP_READABLE.has(link.status) ||
    !(await personalLinkAllowed({ core, perms: deps.perms }, tx, link))
  )
    return "source_unavailable";
  const fresh = await hasNewSince(tx, {
    automationId: a.id,
    linkId: link.id,
    createdAt: new Date(a.createdAt).toISOString(),
  });
  return fresh ? null : "nothing_new";
}

/**
 * Fires one run (the `automation.fire` job): re-decides it as its person, then runs its action kind. Idempotent: a run
 * that is not `queued` any more (already fired, skipped, or gone with its automation) is left as it is. Only ids come
 * in, and every read is the job organization's (`withTenant`): a forged cross-tenant id finds nothing.
 */
export async function fireRun(
  core: Core,
  deps: AutomationSeamDeps,
  data: JobData<"automation.fire">,
  now: Date = new Date(),
  attempt?: Pick<JobContext, "retryCount" | "retryLimit">,
): Promise<void> {
  const { organizationId, runId } = data;
  const head = await core.db.withTenant({ organizationId }, async (tx) => {
    const [r] = await tx
      .select({ status: automationRuns.status, runAs: automations.runAsUserId })
      .from(automationRuns)
      .innerJoin(automations, eq(automations.id, automationRuns.automationId))
      .where(eq(automationRuns.id, runId))
      .limit(1);
    return r ?? null;
  });
  if (head?.status !== "queued") return;

  /** Settles the run (still queued) in a fresh transaction: a refusal after the fire transaction, or a late result. */
  const settleQueued = (result: { status: "skipped" | "failed"; reason: AutomationRunReason }) =>
    core.db.withTenant({ organizationId, userId: head.runAs }, async (tx) => {
      const [run] = await tx.select().from(automationRuns).where(eq(automationRuns.id, runId)).for("update");
      if (run?.status !== "queued") return;
      const [a] = await tx
        .select()
        .from(automations)
        .where(eq(automations.id, run.automationId))
        .for("update");
      if (!a) return;
      await settleRun(core, tx, a, run, result);
    });

  let afterStarted = false;
  try {
    const after = await core.db.withTenant({ organizationId, userId: head.runAs }, async (tx) => {
      // Run first, then its automation: the order of every other writer of both rows (the reply, the no-reply sweep).
      const [run] = await tx.select().from(automationRuns).where(eq(automationRuns.id, runId)).for("update");
      if (run?.status !== "queued") return null;
      const [a] = await tx
        .select()
        .from(automations)
        .where(eq(automations.id, run.automationId))
        .for("update");
      if (!a) return null;
      // 07.24 (D-17, D-22): a board-date run re-decides its board's readability too, before any card is read.
      const boardDate = a.scheduleKind === "board_date";
      const decision = boardDate
        ? await decideBoardDate(tx, { core, perms: deps.perms }, { automation: a, run, now })
        : await decideFire(tx, deps.perms, a, run, now);
      if (!decision.ok) {
        await settleRun(core, tx, a, run, { status: "skipped", reason: decision.reason }, now);
        // 07.24 (D-06, D-34): a date run that could not read its board (the person lost it) read nothing from it and
        // tells the person it runs as, once per run.
        if (boardDate && decision.reason === "board_not_readable") {
          await writeAutomationNotice(tx, core, a, {
            kind: "automation.run_failed",
            dedupeKey: `run:${run.id}:failed`,
            runId: run.id,
          });
        }
        return null;
      }
      // Phase 34 (D-04): a follow-up starts no turn while its source is unavailable or nothing is new.
      if (a.sourceKind === "personal_whatsapp") {
        const skip = await followUpSkip(core, deps, tx, a);
        if (skip) {
          await settleRun(core, tx, a, run, { status: "skipped", reason: skip }, now);
          return null;
        }
      }
      // ADR-0173: no agent takes a turn. What people wrote is read by a session that can only read.
      if (a.appReview) {
        await tx.update(automations).set({ lastRunAt: sql`now()` }).where(eq(automations.id, a.id));
        const reason = await deps.appReview.fire(tx, { run, automation: a }, now);
        if (reason) await settleRun(core, tx, a, run, { status: "skipped", reason }, now);
        return null;
      }
      // 07.24 (D-15; T-0724-17-E): the automation's own model, re-checked as the run-as person at every fire. A model the
      // organization (or the personal bot policy) no longer allows stops the run: no other model is tried.
      const model = storedModel(a);
      if (
        model
          ? !(await checkAutomationModel(core, tx, { agentId: a.agentId, model })).ok
          : !(await routineDefaultAllowed(tx, core, a.id))
      ) {
        await settleRun(core, tx, a, run, { status: "skipped", reason: "model_not_allowed" });
        await noticeModelRefused(tx, core, a, run.id);
        return null;
      }
      await tx.update(automations).set({ lastRunAt: sql`now()` }).where(eq(automations.id, a.id));
      // 07.24 (D-17, D-27): "N days before a date" acts on the board's due cards instead of the action kind's run.
      const handler = boardDate ? null : deps.service.actionKind(a.actionKind);
      const result: FireResult = boardDate
        ? await boardDateFire(
            tx,
            { core, perms: deps.perms, service: deps.service },
            { run, automation: a, now },
          )
        : handler
          ? await handler.fire(tx, { run, automation: a })
          : { status: "failed", reason: "delivery_failed" };
      if (result.status === "continue") return result.after;
      if (result.status === "skipped" || result.status === "failed") {
        await settleRun(core, tx, a, run, result);
      }
      return null;
    });
    // The kind's work outside any transaction (HI-01): the fire transaction has committed and released both rows.
    if (after) {
      afterStarted = true;
      const late: SettledFireResult | null = await after();
      if (late && (late.status === "skipped" || late.status === "failed")) await settleQueued(late);
    }
  } catch (err) {
    // Nothing of that transaction stays. A refusal (chat's own checks, decided again in the post) is the run's real
    // outcome: settled failed with its reason. Anything else (a deadlock, a serialization failure, a dropped
    // connection) is the database's, not the automation's: the job is retried, and only its last attempt settles the
    // run `delivery_failed` for the breaker (07.6 review A MD-02). The run fires only while it is still queued.
    core.log.warn(
      { runId, err: { name: (err as Error)?.name, code: (err as { code?: unknown })?.code } },
      "automation fire failed",
    );
    // Once the kind's outside work has started (a billed model call), a retry would repeat it: settle instead.
    if (!afterStarted && !isRefusal(err) && !lastAttempt(attempt)) throw err;
    await settleQueued({ status: "failed", reason: refusalReason(err) });
  }
}

/**
 * Phase 07.17 (D-02, PD-07, PD-08): what a run of a fan-out automation may still open, for the turn's offer and the run
 * event (`automationRun.fanOut`). Null unless fan-out is on. `remainingDay` = the daily cap minus the conversations
 * the automation opened since its local midnight; `remainingRun` = the per-run cap within what is left of the day. The
 * offer is informative: the open route counts both again under the automation lock (T-07.17-11-02).
 */
export async function fanOutOffer(
  tx: Tx,
  a: AutomationRow,
  now: Date,
): Promise<{ perRun: number; remainingRun: number; remainingDay: number } | null> {
  if (!a.fanOutEnabled) return null;
  const since = localDayStart(now, a.timeZone ?? "UTC").toISOString();
  const [r] = await tx
    .select({ n: count() })
    .from(automationConversations)
    .where(
      and(eq(automationConversations.automationId, a.id), gte(automationConversations.createdAt, since)),
    );
  const remainingDay = Math.max(0, a.fanOutPerDay - Number(r?.n ?? 0));
  return { perRun: a.fanOutPerRun, remainingRun: Math.min(a.fanOutPerRun, remainingDay), remainingDay };
}

/**
 * The built-in `agent_turn` action (D-01, D-03, D-12): the run card at the target, then the run delivered to the cell as
 * the bot's turn for the person (06's primitive: unattended, so the turn has the sandbox under 07.8's decision and
 * 40-call cap and never a browser; the person pays, the bot's daily limit applies). The runner never builds a turn or a
 * tool list itself. A delivery refused after the card was posted fails the run, and the card says why.
 */
export function agentTurnAction(core: Core, deps: AutomationSeamDeps): ActionKindHandler {
  return {
    async fire(tx, { run, automation: a }) {
      // A webhook or mail run (07.6-21): its anchor is the inbound card the platform already posted, and its turn is
      // tainted from the first call with the item only in `automationRun.inbound`. Without its item it never runs.
      const inbound =
        run.trigger === "webhook" || run.trigger === "mail" ? await inboundDelivery(tx, a, run) : null;
      if ((run.trigger === "webhook" || run.trigger === "mail") && !inbound) {
        return { status: "failed", reason: "target_not_postable" };
      }
      const watch = a.watch ? await watchFacts(tx, a, a.watch, run, new Date()) : null;
      const anchor =
        inbound?.anchor ??
        (watch ? await watchAnchor(tx, { core, perms: deps.perms }, a, run) : null) ??
        (await postAnchor(
          tx,
          { core, perms: deps.perms },
          a,
          run,
          runCardFields(a, run, await runPeople(tx, a)),
        ));
      const out = await deliverAutomationRun(
        tx,
        {
          core,
          perms: deps.perms,
          modelLabel: (ref) => deps.modelGateway.labelOf(ref),
          memory: deps.memory,
        },
        {
          runId: run.id,
          agentId: a.agentId,
          runAsUserId: a.runAsUserId,
          anchorMessageId: anchor.anchorMessageId,
          conversationId: anchor.conversationId,
          threadRootId: anchor.threadRootId,
          delivery: anchor.delivery,
          automation: { id: a.id, name: a.name, instructions: a.instructions, model: storedModel(a) },
          trigger: run.trigger,
          inbound: inbound?.inbound ?? null,
          taintedAtStart: inbound?.taintedAtStart ?? false,
          timeZone: a.timeZone,
          fanOut: await fanOutOffer(tx, a, new Date()),
          watch,
          // D-08, PD-15: whom the bot names when done or stuck, re-validated at this delivery (T-07.17-11-03).
          escalation: await escalationFor(tx, { core, perms: deps.perms }, a),
        },
      );
      // ADR-0157: a watch out of turns for today goes on tomorrow. It is not broken, so it neither fails nor pauses.
      if (!out.delivered && watch && out.reason === "agent_daily_limit")
        return { status: "skipped", reason: out.reason };
      if (!out.delivered)
        return { status: "failed", reason: out.reason, anchorMessageId: anchor.anchorMessageId };
      return { status: "delivered", anchorMessageId: anchor.anchorMessageId };
    },
  };
}

/**
 * Wires the runner once (from the module index, before `core.jobs` starts): the `agent_turn` action kind, the
 * one-minute tick (UTC cron, evaluated once across replicas) and the two workers. Workers run only with
 * `OCW_JOBS_WORKER=on`; tests drive `tickOnce` and `core.jobs.drain("automation.fire")`.
 */
export function registerRunner(core: Core, deps: AutomationSeamDeps): void {
  deps.service.registerActionKind("agent_turn", agentTurnAction(core, deps));
  core.jobs.schedule("automation.tick", "* * * * *");
  core.jobs.work("automation.tick", async () => {
    const out = await tickOnce(core);
    if (out.fired + out.skipped + out.noReply > 0) core.log.info(out, "automation tick");
  });
  core.jobs.work("automation.fire", (data, ctx) => fireRun(core, deps, data, new Date(), ctx), {
    localConcurrency: FIRE_CONCURRENCY,
  });
}
