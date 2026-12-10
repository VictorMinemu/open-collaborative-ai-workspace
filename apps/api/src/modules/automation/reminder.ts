import {
  AUTOMATION_LIMITS,
  type AutomationSchedule,
  CreateAutomationRequest,
  composeNoticeTitle,
} from "@ocw/contracts";
import { automationRuns, automations, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import type { AutomationActor } from "./access";
import type { ActionKindHandler } from "./actions";
import type { AutomationService } from "./service";

/**
 * Phase 07.24 (D-16, D-23, D-25, D-26; AGS2-05): reminders are automations with a `reminder` action: one scheduler, one
 * list, one set of caps. A reminder's run puts ONE `reminder` notice in its owner's Notices (title "Reminder «{name}»",
 * body = the note as plain text, never audited) and nothing else: no run card, no event for the cell, no turn, no
 * message. The run settles `answered` in the runner's transaction (no reply is ever awaited, so the no-reply sweep never
 * sees it); the notice's dedupe key `run:<runId>:reminder` keeps a retried fire from writing a second one. Who may have a
 * reminder (personal agents, their owner, the owner's DM, the one-off cap) is the service's create and update.
 */

/** What `createReminder` takes: the bot, the reminder's name, its optional note and when it fires. */
export interface ReminderInput {
  agentId: string;
  name: string;
  note?: string | undefined;
  schedule: AutomationSchedule;
}

/** The reminder entry point other modules use (`automation.reminders`, the reminder tools of plan 07.24-31). */
export interface AutomationReminders {
  create(tx: Tx, actor: AutomationActor, input: ReminderInput): Promise<{ automationId: string }>;
}

/** The dedupe key of a run's reminder notice: one per run, whatever retries. */
export const reminderDedupeKey = (runId: string) => `run:${runId}:reminder`;

/**
 * The `reminder` action kind: the notice for the automation's run-as person, then the run settled `answered` (the
 * breaker's streak reset, `automation.reminder_sent` audited with ids only, the person's run list told). A run that is
 * not `queued` any more is left as it is.
 */
export function reminderAction(
  core: Core,
  service: Pick<AutomationService, "announceRun">,
): ActionKindHandler {
  const notices = core.notices ?? createNoticeWriter(core);
  return {
    async fire(tx, { run, automation: a }) {
      const at = new Date().toISOString();
      const [settled] = await tx
        .update(automationRuns)
        .set({ status: "answered", deliveredAt: at, answeredAt: at, updatedAt: sql`now()` })
        .where(and(eq(automationRuns.id, run.id), eq(automationRuns.status, "queued")))
        .returning({ id: automationRuns.id });
      if (!settled) return { status: "answered" };
      const note = a.reminderNote?.trim() ?? "";
      const written = await notices.write(tx, {
        userId: a.runAsUserId,
        kind: "reminder",
        agentId: a.agentId,
        sourceRef: { type: "automation_run", id: run.id },
        title: composeNoticeTitle("reminder", { name: a.name }),
        body: note === "" ? null : note,
        link: null,
        dedupeKey: reminderDedupeKey(run.id),
      });
      // A landed reminder is a success for the breaker.
      await tx.update(automations).set({ consecutiveFailures: 0 }).where(eq(automations.id, a.id));
      await core.audit.record(tx, {
        action: "automation.reminder_sent",
        resourceType: "automation_run",
        resourceId: run.id,
        actorKind: run.trigger === "manual" ? "user" : "system",
        userId: a.runAsUserId,
        agentId: a.agentId,
        // Ids only: never the name or the note (D-25).
        metadata: { automationId: a.id, runId: run.id, trigger: run.trigger, noticeId: written?.id ?? null },
      });
      await service.announceRun(tx, a, run.id);
      return { status: "answered" };
    },
  };
}

/**
 * Creates a reminder for `actor` with `input.agentId` through the service's `create` (the same rules, caps and audit as
 * the form): the owner's DM, a note and no instructions. Answers the new automation's id.
 */
export async function createReminder(
  service: AutomationService,
  tx: Tx,
  actor: AutomationActor,
  input: ReminderInput,
): Promise<{ automationId: string }> {
  const parsed = CreateAutomationRequest.safeParse({
    name: input.name,
    agentId: input.agentId,
    instructions: "",
    actionKind: "reminder",
    ...(input.note !== undefined ? { reminderNote: input.note } : {}),
    trigger: { kind: "schedule", schedule: input.schedule },
    target: { kind: "dm" },
    maxRunsPerDay: AUTOMATION_LIMITS.maxRunsPerDayDefault,
  });
  if (!parsed.success) throw new HttpError(400, "bad_request", "That reminder isn't valid");
  const created = await service.create(tx, actor, parsed.data);
  return { automationId: created.automation.id };
}
