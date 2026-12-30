import {
  type AgentChannelAutomationManage,
  type AgentChannelAutomationManageResponse,
  AutomationManagementChange,
  type AutomationSchedule,
  type AutomationWatch,
  applyWatchChange,
  BUILTIN_TOOLS,
  hasInvisible,
  isKnownTimeZone,
  redactSecrets,
  scheduleSummary,
  scheduleTimeCheck,
  UpdateAutomationRequest,
  watchWords,
} from "@ocw/contracts";
import { approvalRequests, automationDrafts, automations, messages, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError } from "../../lib/errors";
import { agentFacts, findAgent } from "../agent";
import type { ApprovalKind, ApprovalRow, ApprovalService } from "../approval";
import { agentResource, type PermissionService } from "../organization";
import { replaceScheduledConsent, scheduledSelections } from "../tool-approval";
import { canCreate } from "./access";
import type { AutomationRow } from "./actions";
import { closeDraft, type ProposingTurn } from "./approval-kind";
import { firstRunAt, gridOf, storedSchedule, validateSchedule } from "./schedule";
import type { AutomationService } from "./service";
import { watchPlan } from "./watch-clock";

const kind = "automation.change";
const unsafeText = (s: string | null | undefined) => !!s && (hasInvisible(s) || redactSecrets(s) !== s);
const page = 30;
const verbs = { update: "Update", pause: "Pause", resume: "Resume", run: "Run once" };
const stored = z.strictObject({
  change: AutomationManagementChange,
  preapprovedToolCount: z.int().nonnegative(),
});
type Deps = { core: Core; perms: PermissionService; service: AutomationService; approvals: ApprovalService };
type Result = AgentChannelAutomationManageResponse;
export type ManageAutomation = (
  tx: Tx,
  turn: ProposingTurn,
  input: AgentChannelAutomationManage,
) => Promise<Result>;
const denied = (code: string, sentence: string): Result => ({ ok: false, code, sentence });
const invalidSentences: Record<string, string> = {
  watch_not_allowed:
    "Watch settings only exist on a watch, and a watch has no maxRunsPerDay. To start watching something, propose a new watch.",
  app_review_not_allowed: "Review settings only exist on the review of an app. Set one up with ocw_apps.",
  watch_never_runs:
    "With that change it would never tell them anything. Keep some alerts or a summary time, outside the quiet hours.",
};
/** What a review's change may name, in the review's words. */
const REVIEW_WORDS = {
  tellAt: "Tells you from",
  perNight: "Investigates each time",
  runtime: "Works with",
} as const;
const missing = () => denied("not_found", "That scheduled item is not available to you.");
const stale = () =>
  denied("version_conflict", "The schedule changed. Read it again before proposing changes.");
const invalid = (code = "invalid_change") =>
  denied(code, invalidSentences[code] ?? "Check the action, schedule and daily limit before trying again.");

async function allowed(tx: Tx, deps: Deps, userId: string, agentId: string) {
  const bot = await findAgent(tx, agentId);
  if (bot?.scope !== "personal" || bot.ownerUserId !== userId || bot.status === "disabled" || bot.deletedAt)
    return false;
  const resource = agentResource(agentFacts(bot), userId);
  return (
    (await deps.perms.decide(tx, { kind: "user", userId }, "bot.read", resource)).allowed &&
    (
      await deps.perms.decide(tx, { kind: "agent", agentId, onBehalfOfUserId: userId }, "bot.tool.use", {
        ...resource,
        tool: BUILTIN_TOOLS.automationManage,
      })
    ).allowed
  );
}
function scope(userId: string, agentId: string) {
  return and(
    eq(automations.runAsUserId, userId),
    eq(automations.agentId, agentId),
    eq(automations.triggerKind, "schedule"),
    inArray(automations.actionKind, ["agent_turn", "reminder"]),
  );
}
function summary(row: AutomationRow) {
  const when = storedSchedule(row);
  if (!when || row.actionKind === "digest") throw new Error("Expected a personal scheduled item");
  return {
    automationId: row.id,
    name: unsafeText(row.name) ? "Private schedule" : row.name,
    status: row.status,
    version: row.version,
    when,
    nextRunAt: row.nextRunAt ? new Date(row.nextRunAt).toISOString() : null,
    endedAt: row.endedAt ? new Date(row.endedAt).toISOString() : null,
    actionKind: row.actionKind,
  };
}
function describe(s: AutomationSchedule) {
  const at =
    s.kind === "once"
      ? s.runAt
      : s.kind === "board_date"
        ? `${s.offsetDays} days before ${s.fieldKey} at ${s.time}`
        : scheduleSummary(s.cron);
  return `${at} · ${s.timeZone}${s.kind !== "once" && s.endsOn ? " through " + s.endsOn : ""}`;
}
async function load(tx: Tx, row: ApprovalRow) {
  const [d] = await tx.select().from(automationDrafts).where(eq(automationDrafts.id, row.resourceId));
  const parsed = stored.safeParse(d?.management);
  if (
    !d ||
    !parsed.success ||
    d.runAsUserId !== row.requestedForUserId ||
    d.agentId !== row.requestedByAgentId
  )
    return null;
  const { change, preapprovedToolCount } = parsed.data;
  if (change.agentId !== d.agentId || change.eventId !== d.eventId || change.automationId !== d.automationId)
    return null;
  const when = storedSchedule({ ...d, triggerKind: "schedule" });
  if (!when) return null;
  return { d, change, preapprovedToolCount, when, title: `${verbs[change.action]} “${d.name}”` };
}
/** ADR-0157: a watch's settings after the change, or null when nothing of them changes. */
function changedWatch(current: AutomationWatch | null, change: AutomationManagementChange) {
  return current && change.action === "update" && change.watch
    ? applyWatchChange(current, change.watch)
    : null;
}

function approval(deps: Deps): ApprovalKind {
  return {
    kind,
    mode: "server_apply",
    resourceType: "automation_draft",
    ttlMs: 3600000,
    async sameAction(tx, row) {
      const data = await load(tx, row);
      if (!data) return [row.id];
      const { eventId: _event, ...change } = data.change;
      return [change, data.d.name, data.d.instructions, data.d.reminderNote, data.when];
    },
    async hashInput(tx, row) {
      const data = await load(tx, row);
      if (!data) throw conflict("This proposal is no longer available", "proposal_gone");
      const { d, change, when, preapprovedToolCount } = data;
      return [
        d.id,
        d.runAsUserId,
        sha256Hex(
          JSON.stringify([
            change,
            when,
            preapprovedToolCount,
            d.name,
            d.instructions,
            d.reminderNote,
            d.maxRunsPerDay,
            d.actionKind,
            d.targetKind,
            d.conversationId,
            d.threadRootMessageId,
            // ADR-0157: only on a watch, so an older pending change keeps its hash.
            ...(d.watch ? [watchWords(d.watch)] : []),
            ...(d.appReview ? [d.appReview] : []),
          ]),
        ),
      ];
    },
    async canDecide(tx, userId, row) {
      if (row.requestedForUserId !== userId) return false;
      const data = await load(tx, row);
      return (
        !!data &&
        (await allowed(tx, deps, userId, data.d.agentId)) &&
        (await canCreate(deps.perms, tx, { userId }))
      );
    },
    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },
    async isPrivate() {
      return true;
    },
    async view(tx, row) {
      const data = await load(tx, row);
      if (!data) return { type: "fields", title: "This proposal is no longer available", fields: [] };
      const { d, change, when, title, preapprovedToolCount } = data;
      const edit = change.action === "update" ? change : null;
      const fields = [{ label: "Current schedule", value: describe(when) }];
      if (edit?.name) fields.push({ label: "New name", value: edit.name });
      if (edit?.when) fields.push({ label: "New schedule", value: describe(edit.when) });
      if (edit?.maxRunsPerDay)
        fields.push({ label: "Daily limit", value: `${d.maxRunsPerDay} → ${edit.maxRunsPerDay}` });
      const watch = changedWatch(d.watch, change);
      if (d.watch && watch)
        fields.push({ label: "Alerts", value: `${watchWords(d.watch)} → ${watchWords(watch)}` });
      if (d.appReview && edit?.appReview)
        for (const [key, label] of Object.entries(REVIEW_WORDS)) {
          const to = edit.appReview[key as keyof typeof REVIEW_WORDS];
          if (to !== undefined)
            fields.push({ label, value: `${d.appReview[key as keyof typeof REVIEW_WORDS]} → ${to}` });
        }
      if (edit && preapprovedToolCount)
        fields.push({
          label: "Tool permissions",
          value: `This edit removes ${preapprovedToolCount} automatic tool permissions. Review them again in the schedule editor.`,
        });
      if (change.action === "run")
        fields.push({
          label: "Run once",
          value:
            "Request one run now, subject to existing permissions and limits. Check run history for its result.",
        });
      const current = d.actionKind === "reminder" ? (d.reminderNote ?? "") : d.instructions;
      const proposed = edit?.instructions ?? edit?.reminderNote;
      return {
        type: "fields",
        title,
        fields,
        automationText: { action: change.action, current, ...(proposed !== undefined ? { proposed } : {}) },
      };
    },
    // ADR-0150: the title says the whole of a pause, a run or an end; an edit is only shown on the review.
    async answerable(tx, row, { outside }) {
      const data = await load(tx, row);
      return !!data && (!outside || data.change.action !== "update");
    },
    async headline(tx, row) {
      const data = await load(tx, row);
      return {
        title: data?.title ?? "Schedule change unavailable",
        context: data ? describe(data.when).slice(0, 120) : null,
        requester: "Personal agent",
        tags: [],
      };
    },
    async card(tx, row) {
      const data = await load(tx, row);
      if (!data) throw conflict("This proposal is no longer available", "proposal_gone");
      return {
        inlineDecision: false,
        card: {
          kind: "approval",
          title: data.title,
          status: "pending",
          summary: "Review this request before it takes effect.",
          fields: [{ label: "Current schedule", value: describe(data.when) }],
          actions: [{ kind: "open", label: "Review", target: `/approvals/${row.id}` }],
        },
      };
    },
    async apply(tx, row, { deciderUserId: userId }) {
      const data = await load(tx, row);
      if (!data || userId !== data.d.runAsUserId || data.d.status !== "pending")
        return { ok: false, code: "proposal_gone" };
      const { change: c, d } = data;
      const [live] = await tx
        .select()
        .from(automations)
        .where(and(scope(userId, c.agentId), eq(automations.id, c.automationId)))
        .for("update");
      if (!live || live.endedAt) return { ok: false, code: "automation_ended" };
      if (live.version !== c.expectedVersion) return { ok: false, code: "version_conflict" };
      const actor = { userId };
      try {
        if (c.action === "update") {
          const watch = changedWatch(live.watch, c);
          const input = UpdateAutomationRequest.parse({
            expectedVersion: c.expectedVersion,
            ...(c.instructions ? { instructions: c.instructions } : {}),
            ...(c.name ? { name: c.name } : {}),
            ...(c.reminderNote !== undefined ? { reminderNote: c.reminderNote } : {}),
            ...(c.when ? { trigger: { kind: "schedule", schedule: c.when } } : {}),
            ...(c.maxRunsPerDay ? { maxRunsPerDay: c.maxRunsPerDay } : {}),
            ...(watch ? { watch } : {}),
            ...(c.appReview ? { appReview: c.appReview } : {}),
          });
          // Only a direct editor request may grant tools. Revoke existing consent inside
          // the approval savepoint so a refused edit restores the original selections.
          const count = (await scheduledSelections(tx, [live.id])).get(live.id)?.length ?? 0;
          if (count !== data.preapprovedToolCount) return { ok: false, code: "version_conflict" };
          if (count) await replaceScheduledConsent(tx, deps.core.audit, live, [], []);
          await deps.service.update(tx, actor, live.id, input);
        } else if (c.action === "run") await deps.service.runNow(tx, actor, live.id);
        else await deps.service[c.action](tx, actor, live.id);
        await closeDraft(tx, { draftId: d.id, automationId: live.id, edited: false });
        return { ok: true };
      } catch (e) {
        if (e instanceof HttpError) return { ok: false, code: e.code };
        throw e;
      }
    },
    async settled(tx, row) {
      await tx
        .update(automationDrafts)
        .set({ status: "discarded", updatedAt: sql`now()` })
        .where(and(eq(automationDrafts.id, row.resourceId), eq(automationDrafts.status, "pending")));
    },
  };
}

export function registerManagement(deps: Deps): ManageAutomation {
  deps.approvals.register(approval(deps));
  return async (tx, turn, input) => {
    const { userId, agentId, eventId } = turn;
    const actor = { userId };
    if (
      input.agentId !== agentId ||
      input.eventId !== eventId ||
      tenantOf(tx).userId !== userId ||
      !(await allowed(tx, deps, userId, agentId))
    )
      return missing();
    const action = input.action;
    if (action === "list") {
      const rows = await tx
        .select()
        .from(automations)
        .where(and(scope(userId, agentId), input.before ? lt(automations.id, input.before) : undefined))
        .orderBy(desc(automations.id))
        .limit(page + 1);
      const items = rows.slice(0, page).map(summary);
      return {
        ok: true,
        action,
        items,
        nextCursor: rows.length > page ? (items.at(-1)?.automationId ?? null) : null,
      };
    }
    if (action === "preview") {
      if (!(await canCreate(deps.perms, tx, actor))) return invalid("not_allowed");
      const preview = await deps.service.preview(tx, input.when);
      return preview.ok ? { ok: true, action, next: preview.next } : invalid(preview.code);
    }
    const [row] = await tx
      .select()
      .from(automations)
      .where(and(scope(userId, agentId), eq(automations.id, input.automationId)));
    if (!row || row.actionKind === "digest" || !row.timeZone) return missing();
    if (action === "runs") {
      const result = await deps.service.runs(tx, actor, row.id, input.before ? { before: input.before } : {});
      return {
        ok: true,
        action,
        runs: result.runs.map(({ id, trigger, status, reason, createdAt, scheduledFor, answeredAt }) => ({
          id,
          trigger,
          status,
          reason,
          createdAt,
          scheduledFor,
          answeredAt,
        })),
        nextCursor: result.nextCursor,
      };
    }
    if (
      [row.name, row.instructions, row.reminderNote].some(unsafeText) ||
      (input.action === "update" && [input.name, input.instructions, input.reminderNote].some(unsafeText))
    )
      return denied(
        "protected_text",
        "Review this item in the schedule editor. Its text contains a potential secret or hidden character.",
      );
    const preapprovedToolCount = (await scheduledSelections(tx, [row.id])).get(row.id)?.length ?? 0;
    if (action === "get")
      return {
        ok: true,
        action,
        item: {
          ...summary(row),
          instructions: row.instructions,
          reminderNote: row.reminderNote,
          maxRunsPerDay: row.maxRunsPerDay,
          preapprovedToolCount,
          // Only on a watch: a cell older than ADR-0157 refuses a field it does not know.
          ...(row.watch ? { watch: row.watch } : {}),
          ...(row.appReview ? { appReview: row.appReview } : {}),
        },
      };
    if (!(await canCreate(deps.perms, tx, actor)))
      return denied("not_allowed", "You cannot change this schedule.");
    if (row.endedAt) return invalid("automation_ended");
    if (input.expectedVersion !== row.version) return stale();
    if (
      (action === "pause" && row.status === "paused") ||
      (action === "resume" && row.status === "active") ||
      (action === "run" && row.status !== "active")
    )
      return invalid("automation_inactive");
    if (action === "update") {
      if (
        (input.instructions !== undefined && row.actionKind !== "agent_turn") ||
        (input.reminderNote !== undefined && row.actionKind !== "reminder")
      )
        return invalid();
      const caps = await deps.service.caps(tx);
      if (input.maxRunsPerDay && input.maxRunsPerDay > caps.maxRunsPerDayCap) return invalid("runs_per_day");
      const s = input.when;
      if (
        (s?.kind === "once" || (!s && row.scheduleKind === "once")) &&
        input.maxRunsPerDay &&
        input.maxRunsPerDay !== 1
      )
        return invalid();
      if (s) {
        if ((s.kind === "board_date") !== (row.scheduleKind === "board_date")) return invalid();
        if (!isKnownTimeZone(s.timeZone)) return invalid("invalid_time_zone");
        const now = new Date();
        const grid = s.kind === "once" ? null : gridOf(s);
        if (grid) {
          const check = validateSchedule(grid, caps.minScheduleMinutes, now);
          if (!check.ok) return invalid(check.code);
        }
        const error = scheduleTimeCheck(s, now, grid ? firstRunAt(grid, now) : null);
        if (error) return invalid(error);
      }
      if (input.appReview && !row.appReview) return invalid("app_review_not_allowed");
      // ADR-0157: only a watch has watch settings, and its run limit follows from them.
      if (row.watch ? input.maxRunsPerDay !== undefined : input.watch !== undefined)
        return invalid("watch_not_allowed");
      if (row.watch && (input.watch || s)) {
        const watch = input.watch ? applyWatchChange(row.watch, input.watch) : row.watch;
        if (!watch) return invalid("watch_never_runs");
        const plan = watchPlan(
          s ?? storedSchedule(row),
          watch,
          await deps.service.watchRunsCap(tx, row.agentId, caps),
        );
        if (typeof plan === "string") return invalid(plan);
      }
    }
    const management = stored.parse({ change: input, preapprovedToolCount });
    // claimToolCall already serialized requests on this delivered turn. A lost
    // response may be retried even after a manual run (which needn't bump version).
    const [prior] = await tx
      .select({
        id: approvalRequests.id,
        status: approvalRequests.status,
        active: sql<boolean>`${approvalRequests.expiresAt} > now()`,
      })
      .from(automationDrafts)
      .innerJoin(
        approvalRequests,
        and(eq(approvalRequests.resourceId, automationDrafts.id), eq(approvalRequests.kind, kind)),
      )
      .where(and(eq(automationDrafts.eventId, eventId), eq(automationDrafts.management, management)));
    if (prior?.status === "pending" && prior.active) await deps.approvals.consentPending(tx, prior.id);
    if (prior)
      return prior.status === "pending" && prior.active
        ? { ok: true, action, status: "proposed", approvalId: prior.id }
        : denied(
            "already_decided",
            "This proposal is closed. Check the schedule and runs before requesting another action.",
          );
    const [draft] = await tx
      .insert(automationDrafts)
      .values({
        organizationId: tenantOf(tx).organizationId,
        agentId,
        runAsUserId: userId,
        eventId,
        automationId: row.id,
        management,
        name: row.name,
        instructions: row.instructions,
        actionKind: row.actionKind,
        reminderNote: row.reminderNote,
        scheduleKind: row.scheduleKind,
        scheduleCron: row.scheduleCron,
        runOnceAt: row.runOnceAt,
        timeZone: row.timeZone,
        endsOn: row.endsOn,
        boardDateField: row.boardDateField,
        boardDateOffsetDays: row.boardDateOffsetDays,
        targetKind: row.targetKind,
        conversationId: row.conversationId,
        threadRootMessageId: row.threadRootMessageId,
        maxRunsPerDay: row.maxRunsPerDay,
        watch: row.watch,
        appReview: row.appReview,
      })
      .returning({ id: automationDrafts.id });
    if (!draft) throw new Error("Missing schedule change");
    const [source] = turn.messageId
      ? await tx
          .select({ threadId: messages.threadId })
          .from(messages)
          .where(and(eq(messages.id, turn.messageId), eq(messages.conversationId, turn.conversationId)))
      : [];
    const request = await deps.approvals.request(tx, {
      kind,
      resourceId: draft.id,
      requestedByAgentId: agentId,
      requestedForUserId: userId,
      eventId,
      card: {
        agentId,
        conversationId: turn.conversationId,
        ...(turn.messageId ? { inReplyToMessageId: turn.messageId } : {}),
        threadRootMessageId: source?.threadId ?? null,
      },
    });
    return { ok: true, action, status: "proposed", approvalId: request.id };
  };
}
