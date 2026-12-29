import type {
  AutomationCancelResponse,
  AutomationSchedule,
  ScheduledItem,
  ScheduledList,
  ScheduledListQuery,
} from "@ocw/contracts";
import { automations, type Tx } from "@ocw/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { agentFacts, findAgent, loadAgentUnit } from "../agent";
import { agentResource, type PermissionService } from "../organization";
import { type AutomationActor, allows, canManage } from "./access";
import type { AutomationRow } from "./actions";
import type { AutomationService } from "./service";
import { automationView } from "./service";

/**
 * Phase 07.24 (D-20, D-26; AGS2-04, AGS2-05): the Scheduled page of one agent — the person's own reminders and
 * scheduled agent runs, Upcoming and Done — and its Cancel, which ends an item instead of deleting it (kept, listed
 * under Done). Personal by design: only the person an automation runs as sees or cancels it here; managers keep
 * Bots › Automations. Webhook and mail automations (and the digest, which has its own settings) never appear.
 */

/** The Scheduled page's list and Cancel, bound to the module's dependencies (REST and the reminder tools). */
export interface AutomationScheduled {
  list(
    tx: Tx,
    actor: AutomationActor,
    agentId: string,
    tab: ScheduledListQuery["tab"],
  ): Promise<ScheduledList>;
  cancel(tx: Tx, actor: AutomationActor, automationId: string): Promise<AutomationCancelResponse>;
}

export interface ScheduledDeps {
  core: Core;
  perms: PermissionService;
  service: AutomationService;
}

/** What the Scheduled page lists: reminders and agent runs on a schedule trigger. */
const LISTED_ACTIONS = ["agent_turn", "reminder"] as const;
/** At most this many rows per tab (the contract's own bound is 200). */
const UPCOMING_MAX = 200;
const DONE_MAX = 100;

const AGENT_NOT_FOUND = "Agent not found";
const notFound = (message = "Automation not found") => new HttpError(404, "not_found", message);
const ended = () => new HttpError(409, "automation_ended", "That reminder or task has already ended.");

/**
 * The agent when `actor` may open its Scheduled page: it exists in this organization (RLS), it is not someone else's
 * personal agent and the resolver lets the actor read it (`bot.read`). Anything else reads exactly like missing (404).
 */
async function readableAgent(deps: ScheduledDeps, tx: Tx, actor: AutomationActor, agentId: string) {
  const agent = await findAgent(tx, agentId);
  if (!agent) throw notFound(AGENT_NOT_FOUND);
  if (agent.scope === "personal" && agent.ownerUserId !== actor.userId) throw notFound(AGENT_NOT_FOUND);
  const unit = await loadAgentUnit(tx, agent.unitId);
  const facts = agentFacts(agent, unit?.path ?? []);
  if (!(await allows(deps.perms, tx, actor, "bot.read", agentResource(facts, actor.userId)))) {
    throw notFound(AGENT_NOT_FOUND);
  }
  return agent;
}

/**
 * `GET /agents/:agentId/scheduled?tab=`: the actor's own schedule-triggered reminders and agent runs on this agent.
 * Upcoming = not ended, active ones by next run soonest first, then paused and needs-attention ones by name; Done =
 * ended, most recently ended first (UI-SPEC § 7.2).
 */
export async function listScheduled(
  deps: ScheduledDeps,
  tx: Tx,
  actor: AutomationActor,
  agentId: string,
  tab: ScheduledListQuery["tab"],
): Promise<ScheduledList> {
  await readableAgent(deps, tx, actor, agentId);
  const mine = and(
    eq(automations.agentId, agentId),
    eq(automations.runAsUserId, actor.userId),
    eq(automations.triggerKind, "schedule"),
    inArray(automations.actionKind, [...LISTED_ACTIONS]),
  );
  const rows: AutomationRow[] =
    tab === "done"
      ? await tx
          .select()
          .from(automations)
          .where(and(mine, isNotNull(automations.endedAt)))
          .orderBy(desc(automations.endedAt), desc(automations.id))
          .limit(DONE_MAX)
      : await tx
          .select()
          .from(automations)
          .where(and(mine, isNull(automations.endedAt)))
          .orderBy(
            sql`${automations.status} <> 'active'`,
            sql`case when ${automations.status} = 'active' then ${automations.nextRunAt} end asc nulls last`,
            asc(automations.name),
            asc(automations.id),
          )
          .limit(UPCOMING_MAX);
  // The target's label is the automation list's own (one batched read).
  const dtos = await deps.service.toDtos(tx, rows, actor);
  const items: ScheduledItem[] = [];
  rows.forEach((row, i) => {
    const dto = dtos[i];
    const schedule: AutomationSchedule | null = automationView(row).schedule ?? null;
    // A schedule trigger always has its schedule (`automations_schedule_check`); never list a half-read row.
    if (!dto || !schedule) return;
    items.push({
      id: row.id,
      actionKind: row.actionKind === "reminder" ? "reminder" : "agent_turn",
      name: row.name,
      reminderNote: row.reminderNote,
      schedule,
      target: dto.target,
      nextRunAt: dto.nextRunAt,
      endedAt: dto.endedAt ?? null,
      endReason: dto.endReason ?? null,
      status: row.status,
      canCancel: row.endedAt === null,
      watch: row.watch,
      appReview: dto.appReview ?? null,
      version: row.version,
      model: dto.model ?? null,
      lastRun: dto.lastRun,
    });
  });
  return { items };
}

/**
 * `POST /automations/:id/cancel` (D-26): the person it runs as ends it now: `ended_at`, `end_reason: "cancelled"`, no
 * next run, `version + 1`, under the row lock; the row and its status are kept (listed under Done). Anyone else — an
 * admin too: Scheduled is personal — and every other organization (RLS) get 404; an ended one 409 `automation_ended`.
 * Audited with ids only (never the name, the note or the instructions) and announced on the person's stream.
 */
export async function cancelAutomation(
  deps: ScheduledDeps,
  tx: Tx,
  actor: AutomationActor,
  automationId: string,
): Promise<AutomationCancelResponse> {
  // Decided for everyone, as `visible` does, so every answer carries a resolver decision; it grants nothing here.
  await canManage(deps.perms, tx, actor);
  const [row] = await tx
    .select()
    .from(automations)
    .where(and(eq(automations.id, automationId), eq(automations.runAsUserId, actor.userId)))
    .for("update");
  if (!row) throw notFound();
  if (row.endedAt !== null) throw ended();
  const [after] = await tx
    .update(automations)
    .set({
      endedAt: sql`now()`,
      endReason: "cancelled",
      nextRunAt: null,
      version: row.version + 1,
      updatedAt: sql`now()`,
    })
    .where(eq(automations.id, row.id))
    .returning();
  if (!after?.endedAt) throw notFound();
  await deps.core.audit.record(tx, {
    action: "automation.cancelled",
    resourceType: "automation",
    resourceId: row.id,
    userId: actor.userId,
    agentId: row.agentId,
    metadata: { automationId: row.id, agentId: row.agentId },
  });
  await deps.service.announce(tx, after);
  return { automationId: after.id, endedAt: new Date(after.endedAt).toISOString(), endReason: "cancelled" };
}

export function createScheduled(deps: ScheduledDeps): AutomationScheduled {
  return {
    list: (tx, actor, agentId, tab) => listScheduled(deps, tx, actor, agentId, tab),
    cancel: (tx, actor, automationId) => cancelAutomation(deps, tx, actor, automationId),
  };
}
