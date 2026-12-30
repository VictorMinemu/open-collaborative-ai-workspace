import type { ApiModule, Core } from "../../core";
import type { ApprovalService } from "../approval";
import { createConversationAccess } from "../chat";
import type { MemoryService } from "../memory";
import type { ModelGateway } from "../model-gateway";
import type { PermissionService } from "../organization";
import { automationOriginNames } from "./access";
import type { AutomationSeamDeps } from "./actions";
import type { AppReviewPort } from "./app-review";
import { type AutomationProposals, registerAutomationApprovalKind } from "./approval-kind";
import { recordBackgroundFailure } from "./automation-failure";
import { type AutomationFanOut, createAutomationFanOut, registerFanOutWorker } from "./fan-out";
import { registerInbound } from "./inbound";
import { type ManageAutomation, registerManagement } from "./management";

export type { ManageAutomation } from "./management";

import { registerMailboxRoutes } from "./mailboxes";
import { type AutomationReminders, createReminder, reminderAction } from "./reminder";
import { registerAutomationRoutes } from "./routes";
import { registerRunner, settleBlockedRun } from "./runner";
import { type AutomationScheduled, createScheduled } from "./scheduled";
import { type AutomationService, createAutomationService } from "./service";
import { type AutomationWatches, createAutomationWatches } from "./watch";
import { registerWebhookRoutes } from "./webhook-routes";

/**
 * Phase 07.6 (AUTO-01 … AUTO-03, ADR-0028): standing orders that run as their creator on a schedule, a signed webhook or
 * a mailbox, delivered to a target by stable ids. Wired once in app.ts (07.6-03); 07.6-05 fills the service and routes,
 * 09 the runner on `core.jobs`, 10 webhooks, 11 mailboxes, 12 the approval kind, 21 inbound events.
 */

export type { AutomationActor, TargetDecision, UsableBot } from "./access";
export { canCreate, canManage, canWebhook, decideConversation, decideTarget, usableBots } from "./access";
export type {
  ActionKindHandler,
  AutomationRow,
  AutomationSeamDeps,
  FireResult,
  RunRow,
  SettledFireResult,
  TriggerAdapter,
  TriggerDeps,
} from "./actions";
export type { AppReviewPort } from "./app-review";
export {
  AUTOMATION_CREATE_KIND,
  type AutomationProposals,
  type AutomationProposeInput,
  type ProposalRefusal,
  type ProposingTurn,
} from "./approval-kind";
export { decideRunAuthority } from "./budget";
export {
  type AutomationFanOut,
  externalKeyHash,
  type FanOutOpenInput,
  itemEventId,
  itemKeySecret,
} from "./fan-out";
export { type FeedSource, followUpEvent, followUpFeed, followUpFeeds } from "./follow-up-source";
export { defuseMentions, inertMarkdown } from "./inbound-card";
export { checkAutomationModel } from "./model";
export { automationRecovery } from "./recovery";
export {
  type AutomationReminders,
  createReminder,
  type ReminderInput,
  reminderAction,
  reminderDedupeKey,
} from "./reminder";
export {
  firstRunAt,
  localWallTime,
  missedPolicy,
  nextInstant,
  nextRunAfter,
  nextRuns,
  storedSchedule,
  validateSchedule,
} from "./schedule";
export {
  type AutomationScheduled,
  cancelAutomation,
  createScheduled,
  listScheduled,
  type ScheduledDeps,
} from "./scheduled";
export {
  type AutomationCaps,
  type AutomationService,
  DEFAULT_AUTOMATION_CAPS,
  targetOf,
} from "./service";
export { createSignInMail, type SignInMail } from "./signin-mail";
export { privateChatFor, refusalReason } from "./targets";
export type { AutomationWatches } from "./watch";
export { recordBackgroundFailure };
export type AutomationFailurePort = {
  record: typeof recordBackgroundFailure;
  settle: (tx: Parameters<typeof settleBlockedRun>[0], runId: string) => Promise<boolean>;
};

export type AutomationActionKind = "agent_turn" | "digest" | "reminder";

export interface AutomationDeps {
  perms: PermissionService;
  approvals: ApprovalService;
  modelGateway: ModelGateway;
  /** The bot's memory in run turns (09's runner hands it to `deliverAutomationRun`). */
  memory?: MemoryService;
  /** ADR-0186: reads a mini app at night. */
  appReview: AppReviewPort;
}

export function createAutomationModule(
  core: Core,
  deps: AutomationDeps,
): {
  module: ApiModule;
  service: AutomationService;
  proposals: AutomationProposals;
  manage: ManageAutomation;
  /** 07.17 (PD-07): the open call of a fan-out run, served by the Agent Channel's `/conversations/open`. */
  fanOut: AutomationFanOut;
  /** ADR-0157: the report of a watch's run, served by the Agent Channel's `/watch-reports`. */
  watches: AutomationWatches;
  /** 07.24 (D-19, D-20, D-26): one person's scheduled items on one agent, listed and cancelled. */
  scheduled: AutomationScheduled;
  /** 07.24 (D-16, D-19): reminders created for a person (the reminder tools of plan 07.24-31). */
  reminders: AutomationReminders;
} {
  core.automationFailures = {
    record: recordBackgroundFailure,
    settle: (tx, id) => settleBlockedRun(tx, core, id),
  };
  const service = createAutomationService(
    core,
    deps.perms,
    createConversationAccess(core),
    deps.approvals,
    deps.appReview,
  );
  const seams: AutomationSeamDeps = { ...deps, service };
  // Each seam is wired here once; its plan fills its own file (09 runner, 10 webhooks, 11 mailboxes, 12 the approval
  // kind, 21 inbound) and never edits this index (P-01). 12 also returns the proposal entry point the Agent Channel serves.
  const proposals = registerAutomationApprovalKind(deps.approvals, service, {
    core,
    perms: deps.perms,
    appReview: deps.appReview,
  });
  const fanOut = createAutomationFanOut(core, { perms: deps.perms });
  // 07.24 (D-20, D-26): the Scheduled page's list and Cancel, also served to the reminder tools (plan 07.24-31).
  const scheduled = createScheduled({ core, perms: deps.perms, service });
  // 07.24 (D-16, D-25): a reminder's run lands one notice for its owner and starts no agent run.
  service.registerActionKind("reminder", reminderAction(core, service));
  const reminders = {
    create: (tx, actor, input) => createReminder(service, tx, actor, input),
  } satisfies AutomationReminders;
  return {
    service,
    manage: registerManagement({ core, service, perms: deps.perms, approvals: deps.approvals }),
    proposals,
    fanOut,
    watches: createAutomationWatches(core),
    scheduled,
    reminders,
    module: {
      name: "automation",
      register(app) {
        registerAutomationRoutes(app, core, service, deps.perms);
        registerWebhookRoutes(app, core, seams);
        registerMailboxRoutes(app, core, seams);
        // Workers and ticks register during module registration, before `core.jobs` starts (onReady).
        registerRunner(core, seams);
        registerInbound(core, seams);
        // 07.17 (D-04, PD-09): one bot turn per opened item.
        registerFanOutWorker(core, seams);
        // 07.23-20 (D-07, R8): origin chips of runs and fan-out items are named only for readers of the automation.
        const names = automationOriginNames(deps.perms);
        core.originNames?.register("automation", names);
        core.originNames?.register("automation_item", names);
      },
    },
  };
}

export { automationFiles } from "./files";
