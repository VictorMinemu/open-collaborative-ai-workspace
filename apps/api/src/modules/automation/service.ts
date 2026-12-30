import {
  AUTOMATION_LIMITS,
  type Automation,
  type AutomationActionKind,
  type AutomationFanOutInput,
  type AutomationInbound,
  type AutomationList,
  type AutomationListQuery,
  type AutomationModel,
  type AutomationOptions,
  type AutomationRun,
  type AutomationRunList,
  type AutomationRunListQuery,
  type AutomationRunReason,
  type AutomationSchedule,
  type AutomationTarget,
  type AutomationTargetKind,
  type AutomationTargetOptions,
  type AutomationTargetView,
  type AutomationViewerAction,
  type AutomationWatch,
  type CreateAutomationRequest,
  type CreateAutomationResponse,
  type CronSchedule,
  EventTypes,
  followUpIssues,
  type InboundConfig,
  isCronSchedule,
  isKnownTimeZone,
  MODEL_PER_AUTOMATION_ENABLED,
  onceInstant,
  REMINDER_CAP_PER_BOT,
  type ScheduledToolChoices,
  type SchedulePreviewRequest,
  type SchedulePreviewResponse,
  scheduleTimeCheck,
  type UpdateAutomationRequest,
} from "@ocw/contracts";
import {
  agents,
  automationConversations,
  automationRuns,
  automations,
  boardColumns,
  botPolicies,
  conversations,
  messages,
  orgMembers,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, count, desc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import { findAgent } from "../agent";
import type { ApprovalService } from "../approval";
import { currentTurnTools, effectiveDailyLimit, loadPolicy, readCapabilities } from "../bot-capabilities";
import type { ConversationAccess } from "../chat";
import type { PermissionService } from "../organization";
import { replaceScheduledConsent, scheduledChoices, scheduledSelections } from "../tool-approval";
import {
  type AutomationActor,
  canCreate,
  canManage,
  canWebhook,
  decideConversation,
  decideTarget,
  dmDeliveryFor,
  dmTargetLabel,
  type TargetCode,
  usableBots,
} from "./access";
import {
  type ActionKindHandler,
  type AutomationRow,
  createActionRegistry,
  type TriggerAdapter,
  type TriggerDeps,
} from "./actions";
import type { AppReviewPort } from "./app-review";
import { AUTOMATION_CREATE_KIND, automationCreateKind, closeDraft } from "./approval-kind";
import { escalationFor, escalationNotAllowed, validateEscalation } from "./escalation";
import { checkEditedAutomation } from "./growth-drafts";
import { mailTrigger } from "./mailboxes";
import { checkAutomationModel, storedModel } from "./model";
import { bindReviewedRoutine, checkRoutineEdit, reviewedRoutine } from "./routines";
import { endReasonOf, firstRunAt, gridOf, nextRuns, storedSchedule, validateSchedule } from "./schedule";
import { boardDateFields } from "./targets";
import { forgetWatch } from "./watch";
import { nextFire, watchPlan } from "./watch-clock";
import { webhookTrigger } from "./webhooks";

/**
 * The automation entity (D-01, D-07; PRD §73-75): a standing order run as its creator, with a trigger, a target by
 * stable ids and a daily budget. Every mutation bumps `version`, writes one audit row (ids, kinds and codes only:
 * never the name, the instructions or a payload) and announces `automation.updated` on the run-as person's `user:`
 * stream. The runner (09), the digest (13), the approval kind (12) and the triggers (10, 11) reuse this service.
 */

export interface AutomationCaps {
  maxAutomationsPerUser: number;
  minScheduleMinutes: number;
  maxInboundPerHour: number;
  maxRunsPerDayCap: number;
}

/**
 * The `bot_policies` column defaults: an organization without a policy row gets these. Phase 07.17 (D-01, D-11): every 5
 * minutes and 288 runs a day, as the database default and the 07.17 migration's update of default-valued rows say.
 */
export const DEFAULT_AUTOMATION_CAPS: AutomationCaps = {
  maxAutomationsPerUser: 10,
  minScheduleMinutes: 5,
  maxInboundPerHour: 30,
  maxRunsPerDayCap: 288,
};

export interface AutomationService {
  /** Each action kind registers once: `agent_turn` (09), `digest` (13). */
  registerActionKind(kind: AutomationActionKind, handler: ActionKindHandler): void;
  actionKind(kind: AutomationActionKind): ActionKindHandler | null;
  /**
   * Creates an automation run as `actor`. With `input.fromApprovalId` (R5, 07.6-12) the form was opened from a bot's
   * proposal: it must be a pending `automation.create` request made for the caller (400 `approval_not_found` for anyone
   * else's, 409 once decided or expired); the automation is created from the body (the person's edits) and the proposal
   * closes as applied with `edited` in the same transaction. `fromApproval` is the approval kind's own apply.
   */
  create(
    tx: Tx,
    actor: AutomationActor,
    input: CreateAutomationRequest,
    opts?: {
      actionKind?: AutomationActionKind;
      config?: Record<string, unknown>;
      fromApproval?: { approvalId: string; edited: boolean };
    },
  ): Promise<CreateAutomationResponse>;
  /** The person's own automations against the cap (digests excluded, P-14). */
  ownCount(tx: Tx, userId: string): Promise<number>;
  /** 07.24 (D-23): the person's active one-offs and reminders with one bot, against `REMINDER_CAP_PER_BOT`. */
  oneOffCount(tx: Tx, userId: string, agentId: string): Promise<number>;
  /** The owner only (a manager gets 403, P-04); re-decides the target and the trigger entity in the same tx. */
  update(
    tx: Tx,
    actor: AutomationActor,
    id: string,
    input: UpdateAutomationRequest,
  ): Promise<CreateAutomationResponse>;
  /** The owner or an `automation.manage` holder; the trigger entity goes first (R3). */
  remove(tx: Tx, actor: AutomationActor, id: string): Promise<void>;
  /** The owner or an `automation.manage` holder (`pausedBy` records who). */
  pause(tx: Tx, actor: AutomationActor, id: string): Promise<Automation>;
  /** The owner only: resuming restarts runs as them (P-04, D-09). Resets the breaker. */
  resume(tx: Tx, actor: AutomationActor, id: string): Promise<Automation>;
  /** "Run now" (owner only, active only): a `manual` run and its `automation.fire` job in this transaction. */
  runNow(tx: Tx, actor: AutomationActor, id: string): Promise<{ runId: string }>;
  get(tx: Tx, actor: AutomationActor, id: string): Promise<Automation>;
  list(tx: Tx, actor: AutomationActor, q: AutomationListQuery): Promise<AutomationList>;
  runs(tx: Tx, actor: AutomationActor, id: string, q: AutomationRunListQuery): Promise<AutomationRunList>;
  options(tx: Tx, actor: AutomationActor): Promise<AutomationOptions>;
  toolChoices(tx: Tx, actor: AutomationActor, agentId: string): Promise<ScheduledToolChoices>;
  targetOptions(tx: Tx, actor: AutomationActor, agentId: string): Promise<AutomationTargetOptions>;
  preview(tx: Tx, input: SchedulePreviewRequest): Promise<SchedulePreviewResponse>;
  caps(tx: Tx): Promise<AutomationCaps>;
  /** ADR-0157: the most runs a day a watch of this agent may plan: never more than the turns the agent has. */
  watchRunsCap(tx: Tx, agentId: string, caps: AutomationCaps): Promise<number>;
  /** ADR-0186: the review an app has, whoever keeps it. */
  reviewOf(tx: Tx, appId: string): Promise<AutomationRow | null>;
  toDto(tx: Tx, row: AutomationRow, viewer: AutomationActor): Promise<Automation>;
  /** `toDto` for many rows in one batched read, in their order (07.24-18: the Scheduled page). */
  toDtos(tx: Tx, rows: readonly AutomationRow[], viewer: AutomationActor): Promise<Automation[]>;
  /** `automation.updated {automationId}` on `user:<runAs>` (ids only). */
  announce(tx: Tx, row: Pick<AutomationRow, "id" | "runAsUserId">): Promise<void>;
  /** `automation_run.updated {automationId, runId}` on `user:<runAs>` (ids only): a run an action kind settled. */
  announceRun(tx: Tx, row: Pick<AutomationRow, "id" | "runAsUserId">, runId: string): Promise<void>;
}

const NOT_FOUND = "Automation not found";

const TARGET_MESSAGES: Record<TargetCode, [string, string]> = {
  agent_not_member: ["agent_not_member", "The bot isn't a member of that conversation"],
  target_not_postable: ["target_not_postable", "You can't post in that conversation"],
  personal_bot_target: ["personal_bot_target", "Personal bots deliver only to your DMs"],
  // A bot the creator may not see reads exactly like one that is not available.
  bot_not_readable: ["agent_unavailable", "That bot isn't available"],
  agent_unavailable: ["agent_unavailable", "That bot isn't available"],
};

export function targetError(code: TargetCode): HttpError {
  const [httpCode, message] = TARGET_MESSAGES[code];
  return new HttpError(400, httpCode, message);
}

/**
 * True when a write was refused because its board column was deleted after the target was decided (the column's FK,
 * 07.6 review A HI-03): the target is not postable any more, not a server error. Drizzle wraps the driver's error.
 */
const columnGone = (err: unknown) => broke(err, "23503", "automations_board_column_fk");

function broke(err: unknown, code: string, constraint: string): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === "object" && depth < 3; depth++) {
    const pg = e as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (pg.code === code && pg.constraint === constraint) return true;
    e = pg.cause;
  }
  return false;
}

/** Runs a write, turning a board column that disappeared meanwhile into `target_not_postable` (400). */
async function writingTarget<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (columnGone(err)) throw targetError("target_not_postable");
    if (broke(err, "23505", "automations_app_review_uq")) throw appReviewExists();
    throw err;
  }
}

const notAllowed = () => new HttpError(403, "not_allowed", "You can't create automations. Ask an admin.");
const notFound = () => new HttpError(404, "not_found", NOT_FOUND);
const runsPerDayError = (max: number) =>
  new HttpError(400, "bad_request", `Use a whole number from 1 to ${max}`, { max });
/** ADR-0157: more checks a day than the agent has turns. */
const watchTooOften = (max: number) =>
  new HttpError(400, "watch_too_often", `This agent can check at most ${max} times a day`, { max });
const versionConflict = () =>
  new HttpError(409, "version", "This automation changed while you were editing. Reload it.");
/** 07.23 (D-15): "A new chat each run" asked for off a personal agent's DM target (or `same` off any DM target). */
const deliveryNeedsDm = () =>
  new HttpError(400, "delivery_needs_dm", "A new chat each run is only for a personal agent's chats");
/** 07.24 (D-26): an ended automation is kept (listed under Done) but never edited back to life. */
const automationEnded = () =>
  new HttpError(409, "automation_ended", "This automation has ended. Create a new one to run it again.");

/** 07.24 (D-15, D-24): the model is not (or no longer) in the bot's catalog. */
const modelNotAllowed = () =>
  new HttpError(400, "model_not_allowed", "Pick another model or use the agent's model.");
/** 07.24 (D-24; T-0724-17-E2): a model of its own only for runs that own their session (a DM, a new chat each run). */
const modelNeedsNewChat = () =>
  new HttpError(400, "model_needs_new_chat", "Not with a model of its own: each run needs its own chat.");

/** 07.24 (D-23): `REMINDER_CAP_PER_BOT` active reminders and one-offs for one person and one bot. */
const reminderCap = () =>
  new HttpError(
    409,
    "reminder_cap",
    `You have ${REMINDER_CAP_PER_BOT} active reminders and tasks for this agent. Cancel one to add another.`,
    { max: REMINDER_CAP_PER_BOT },
  );

/**
 * 07.24 (D-16): a reminder is a personal agent's notice for its owner: no prompt, no model, no fan-out, nobody mentioned,
 * a schedule trigger and the owner's DM (the notice lands in Notices). Anything else, at create or as the state an update
 * would leave, is refused with this one answer.
 */
export const reminderNotAllowed = () =>
  new HttpError(
    400,
    "reminder_not_allowed",
    "Reminders are only for your personal agents: a note at a time, without instructions, a model or another target.",
  );

/**
 * The fields a reminder may not carry (D-16), as a create or the state after an update has them. Its target is the
 * owner's DM, or (D-17) a board without a column when its schedule is "N days before a date".
 */
function reminderShapeAllowed(p: {
  instructions: string;
  model: AutomationModel | null | undefined;
  fanOutEnabled: boolean;
  escalationCount: number;
  triggerKind: AutomationRow["triggerKind"];
  targetKind: AutomationTargetKind;
  scheduleKind: AutomationRow["scheduleKind"] | undefined;
}): boolean {
  return (
    p.instructions === "" &&
    !p.model &&
    !p.fanOutEnabled &&
    p.escalationCount === 0 &&
    p.triggerKind === "schedule" &&
    (p.targetKind === "dm" || (p.targetKind === "board" && p.scheduleKind === "board_date"))
  );
}

/** 07.24 (D-17): the creator can't read the board (also a missing one, or another organization's). */
const boardNotReadable = () =>
  new HttpError(400, "board_not_readable", "You can't read that board. Pick a board you can open.");
/** 07.24 (D-17): the board's record template has no date field with that key. */
const boardDateFieldUnknown = () =>
  new HttpError(
    400,
    "board_date_field_unknown",
    "That board has no date field with that key. Pick one of its date fields.",
  );

/** 07.24 (D-13, D-14): the save-time limits of a schedule, in its own zone (`scheduleTimeCheck`). */
const TIME_MESSAGES = {
  once_too_soon: "Pick a time at least 5 minutes from now.",
  once_too_far: "Pick a date within a year.",
  ends_before_first_run: "Pick a day after the first run.",
} as const;

/**
 * 07.24 (D-22, D-23): one-offs (a once schedule) and reminders count against their own cap per person × bot, never
 * against the per-person automation count.
 */
function isOneOff(p: {
  actionKind: AutomationActionKind;
  scheduleKind: AutomationRow["scheduleKind"];
}): boolean {
  return p.actionKind === "reminder" || p.scheduleKind === "once";
}

/** The stored schedule columns of a trigger (D-13, D-14, D-27): a webhook or mail trigger has none. */
interface ScheduleColumns {
  scheduleKind: AutomationRow["scheduleKind"];
  scheduleCron: string | null;
  timeZone: string | null;
  runOnceAt: string | null;
  endsOn: string | null;
  nextRunAt: string | null;
  /** 07.24 (D-17, D-27): the date field and the offset of a `board_date` schedule, and only of one. */
  boardDateField: string | null;
  boardDateOffsetDays: number | null;
}

const NO_SCHEDULE: ScheduleColumns = {
  scheduleKind: "cron",
  scheduleCron: null,
  timeZone: null,
  runOnceAt: null,
  endsOn: null,
  nextRunAt: null,
  boardDateField: null,
  boardDateOffsetDays: null,
};

/** The DTO fields `automationView` reads from the stored columns. */
type AutomationViewFields = Pick<Automation, "schedule" | "endedAt" | "endReason" | "model">;

/**
 * 07.24 (D-13, D-14, D-26): the schedule fields of an automation's DTO, from its stored columns. `triggerSchedule` is
 * the repeating (cron) variant 07.6 clients read in `trigger.schedule` (null for a once or board-date schedule and for
 * other triggers); `schedule` is the full schedule; `endedAt`/`endReason` say whether and why it ended;
 * `model` (D-15, D-24) is the automation's own model (null = the agent's).
 */
export function automationView(
  row: AutomationRow,
): AutomationViewFields & { triggerSchedule: CronSchedule | null } {
  const schedule = storedSchedule(row);
  let triggerSchedule: CronSchedule | null = null;
  if (schedule && isCronSchedule(schedule)) {
    triggerSchedule = {
      cron: schedule.cron,
      timeZone: schedule.timeZone,
      ...(schedule.endsOn !== undefined ? { endsOn: schedule.endsOn } : {}),
    };
  }
  return {
    triggerSchedule,
    schedule,
    endedAt: row.endedAt === null ? null : new Date(row.endedAt).toISOString(),
    endReason: row.endReason,
    // 07.24 (D-15, D-24): the automation's own model; null = the agent's.
    model: storedModel(row),
  };
}

/**
 * 07.24 (D-15, D-24): what this server does not serve: a model of its own only while `MODEL_PER_AUTOMATION_ENABLED` (the
 * D-24 spike's verdict; `decideModel` checks the rest). `model: null` (back to the bot's) is always accepted.
 */
function refuseUnserved(input: { model?: unknown }): void {
  if (input.model !== undefined && input.model !== null && !MODEL_PER_AUTOMATION_ENABLED) {
    throw new HttpError(
      400,
      "model_per_automation_off",
      "A model per automation isn't available on this server. Runs use the bot's model.",
    );
  }
}

/**
 * 07.24 (D-27): a board target names its column (the run's card lands there), except for "N days before a date", whose
 * items are the board's existing cards: that schedule needs a board and no column.
 */
function boardColumnFits(target: AutomationTarget, scheduleKind: AutomationRow["scheduleKind"]): void {
  if (scheduleKind === "board_date") {
    if (target.kind !== "board" || target.columnId !== undefined) {
      throw new HttpError(
        400,
        "bad_request",
        "A date trigger acts on a board's cards: pick a board, no column",
      );
    }
    return;
  }
  if (target.kind === "board" && target.columnId === undefined) {
    throw new HttpError(400, "bad_request", "A board target needs a column");
  }
}

/** ADR-0157: a watch looks at its owner's own sources, so it is a repeating schedule of their personal agent. */
const watchNotAllowed = () =>
  new HttpError(400, "watch_not_allowed", "A watch repeats in the chat of your own agent");
const watchNeverRuns = () =>
  new HttpError(400, "watch_never_runs", "Its quiet hours cover every check. Change them or the schedule");

const appReviewNotAllowed = (why = "A review of an app repeats in the chat of your own agent") =>
  new HttpError(400, "app_review_not_allowed", why);
const appReviewExists = () =>
  conflict("This app already has a nightly review. Change that one instead.", "app_review_exists");

const fanOutNotAllowed = () =>
  new HttpError(
    400,
    "fan_out_not_allowed",
    "Only scheduled automations that post in a channel or a board can open a conversation for each item",
  );

/**
 * Phase 07.17 (D-02, D-16, PD-05): fan-out only where no outside content arrives with the trigger: an agent turn on a
 * schedule (Run now included) into a channel or a board. The database check `automations_fan_out_check` says the same.
 * 07.24 (D-17, D-27): never on "N days before a date", whose items are the board's own cards (no run turn opens any).
 */
export function fanOutAllowed(p: {
  actionKind: AutomationActionKind;
  triggerKind: AutomationRow["triggerKind"];
  targetKind: AutomationTargetKind;
  scheduleKind?: AutomationRow["scheduleKind"] | undefined;
  /** Phase 34 (D-04): a follow-up opens its new chats with its owner (`dm`). */
  sourceKind?: AutomationRow["sourceKind"] | undefined;
}): boolean {
  return (
    p.actionKind === "agent_turn" &&
    p.triggerKind === "schedule" &&
    p.scheduleKind !== "board_date" &&
    (p.targetKind === "channel" ||
      p.targetKind === "board" ||
      (p.targetKind === "dm" && p.sourceKind === "personal_whatsapp"))
  );
}

/** Phase 34 (D-04): a follow-up exists only by its owner's confirmation of their personal agent's proposal. */
const followUpNeedsProposal = () =>
  new HttpError(
    400,
    "follow_up_needs_proposal",
    "Ask your personal agent for a WhatsApp follow-up; it shows you a card to confirm.",
  );
/** Phase 34 (D-04): a follow-up keeps its shape (every 5 to 15 minutes, a new chat per matching message). */
const followUpShape = () =>
  new HttpError(
    400,
    "follow_up_shape",
    "A WhatsApp follow-up checks every 5 to 15 minutes and opens a new chat for each matching message.",
  );

/**
 * The settings as audit metadata (07.17 PD-17): the switch, the two caps and how many escalation targets: counts only,
 * never a target's id, handle or name.
 */
const fanOutAudit = (row: AutomationRow) => ({
  fanOut: row.fanOutEnabled,
  perRun: row.fanOutPerRun,
  perDay: row.fanOutPerDay,
  escalationCount: row.escalationTargets.length,
});

/** The stored columns of the owner's fan-out settings. */
const fanOutColumns = (f: AutomationFanOutInput) => ({
  fanOutEnabled: f.enabled,
  fanOutPerRun: f.perRun,
  fanOutPerDay: f.perDay,
});

/** The columns of a target (stable ids only, principle 11). */
export function targetColumns(target: AutomationTarget, conversationId: string | null) {
  return {
    targetKind: target.kind,
    conversationId,
    threadRootMessageId: target.kind === "thread" ? target.threadRootMessageId : null,
    boardColumnId: target.kind === "board" ? (target.columnId ?? null) : null,
  };
}

/** The request form of a stored target. */
export function targetOf(row: AutomationRow): AutomationTarget {
  switch (row.targetKind) {
    case "dm":
      return { kind: "dm" };
    case "channel":
      return { kind: "channel", conversationId: row.conversationId as string };
    case "thread":
      return {
        kind: "thread",
        conversationId: row.conversationId as string,
        threadRootMessageId: row.threadRootMessageId as string,
      };
    default:
      // 07.24 (D-27): a date trigger's board has no column.
      return {
        kind: "board",
        conversationId: row.conversationId as string,
        ...(row.boardColumnId ? { columnId: row.boardColumnId } : {}),
      };
  }
}

const iso = (v: string | null) => (v === null ? null : new Date(v).toISOString());

/** The stored inbound rule in its request form (null for a schedule). */
function inboundOf(row: AutomationRow): AutomationInbound | null {
  if (row.inboundAction === null) return null;
  return { action: row.inboundAction, askBot: row.inboundAskBot, config: row.inboundConfig as InboundConfig };
}

const utcMidnight = (now = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();

import { checkResume } from "./recovery";
export function createAutomationService(
  core: Core,
  perms: PermissionService,
  access: ConversationAccess,
  /** The proposals an edited form closes (R5, 07.6-12); absent = `fromApprovalId` is always `approval_not_found`. */
  approvals: ApprovalService,
  appReview: AppReviewPort,
): AutomationService {
  const kinds = createActionRegistry();
  const triggerDeps: TriggerDeps = { core, perms };
  const escalationDeps = { core, perms };
  /** R3: the endpoint or mailbox behind a webhook or mail trigger lives and dies with its automation, in its tx. */
  const adapterOf = (kind: "webhook" | "mail"): TriggerAdapter<unknown> =>
    kind === "webhook" ? webhookTrigger : mailTrigger;

  async function offeredTools(
    tx: Tx,
    actor: AutomationActor,
    agentId: string,
    conversationId: string | null = null,
  ) {
    const turn = await currentTurnTools(
      tx,
      perms,
      {
        agentId,
        humanUserId: actor.userId,
        conversationId,
        conversationKind: conversationId ? "channel" : "dm",
      },
      core.env,
    );
    return scheduledChoices(tx, { agentId, userId: actor.userId }, turn.tools);
  }

  async function saveSelections(
    tx: Tx,
    actor: AutomationActor,
    row: AutomationRow,
    names: readonly string[],
  ) {
    if (!actor.req || actor.userId !== row.runAsUserId)
      throw new HttpError(400, "invalid_preapproval", "Choose tools directly when you edit a schedule");
    const choices = names.length ? await offeredTools(tx, actor, row.agentId, row.conversationId) : [];
    await replaceScheduledConsent(tx, core.audit, row, names, choices);
  }

  async function loadCaps(tx: Tx): Promise<AutomationCaps> {
    const [row] = await tx
      .select({
        maxAutomationsPerUser: botPolicies.maxAutomationsPerUser,
        minScheduleMinutes: botPolicies.minScheduleMinutes,
        maxInboundPerHour: botPolicies.maxInboundPerHour,
        maxRunsPerDayCap: botPolicies.maxRunsPerDayCap,
      })
      .from(botPolicies)
      .limit(1);
    return row ?? DEFAULT_AUTOMATION_CAPS;
  }

  /**
   * The creator's own automations against the cap: neither the digest (P-14) nor, 07.24 (D-23), reminders, one-offs and
   * ended automations, which keep the cap's meaning for recurring agent runs.
   */
  async function ownCount(tx: Tx, userId: string): Promise<number> {
    const [r] = await tx
      .select({ n: count() })
      .from(automations)
      .where(
        and(
          eq(automations.runAsUserId, userId),
          ne(automations.actionKind, "digest"),
          ne(automations.actionKind, "reminder"),
          ne(automations.scheduleKind, "once"),
          isNull(automations.endedAt),
        ),
      );
    return Number(r?.n ?? 0);
  }

  /** 07.24 (D-23): the person's active (not ended) one-offs and reminders with one bot, against `REMINDER_CAP_PER_BOT`. */
  async function oneOffCount(tx: Tx, userId: string, agentId: string): Promise<number> {
    const [r] = await tx
      .select({ n: count() })
      .from(automations)
      .where(
        and(
          eq(automations.runAsUserId, userId),
          eq(automations.agentId, agentId),
          isNull(automations.endedAt),
          or(eq(automations.scheduleKind, "once"), eq(automations.actionKind, "reminder")),
        ),
      );
    return Number(r?.n ?? 0);
  }

  /**
   * The cap a new (or re-kinded) automation counts against, after the creator's advisory lock so concurrent saves count
   * one after the other: one-offs and reminders per person × bot (D-23), everything else per person.
   */
  async function checkCap(
    tx: Tx,
    caps: AutomationCaps,
    p: { userId: string; agentId: string; oneOff: boolean },
  ): Promise<void> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`automations:cap:${p.userId}`}, 0))`,
    );
    if (p.oneOff) {
      if ((await oneOffCount(tx, p.userId, p.agentId)) >= REMINDER_CAP_PER_BOT) throw reminderCap();
      return;
    }
    if ((await ownCount(tx, p.userId)) >= caps.maxAutomationsPerUser) {
      throw new HttpError(
        409,
        "automation_cap",
        `You've reached ${caps.maxAutomationsPerUser} automations. Delete one to add another.`,
        { max: caps.maxAutomationsPerUser },
      );
    }
  }

  async function loadRow(tx: Tx, id: string): Promise<AutomationRow | null> {
    const [row] = await tx.select().from(automations).where(eq(automations.id, id)).limit(1);
    return row ?? null;
  }

  /**
   * The row when the actor may see it: its owner (the run-as person) or an `automation.manage` holder. Anyone else,
   * and every other organization (RLS), gets 404: hidden reads exactly like missing.
   */
  async function visible(tx: Tx, actor: AutomationActor, id: string) {
    const row = await loadRow(tx, id);
    if (!row) throw notFound();
    const owner = row.runAsUserId === actor.userId;
    // Decided for everyone (the owner too), so every answer carries a resolver decision.
    const manage = await canManage(perms, tx, actor);
    if (!owner && !manage) throw notFound();
    return { row, owner };
  }

  /** `visible`, then the owner alone: a manager is told 403 (they govern, never act as someone else, P-04). */
  async function owned(tx: Tx, actor: AutomationActor, id: string, message: string) {
    const { row, owner } = await visible(tx, actor, id);
    if (!owner) throw new HttpError(403, "not_allowed", message);
    if (!(await canCreate(perms, tx, actor))) throw notAllowed();
    return row;
  }

  /** The row locked for this transaction (every mutation serialises on it). */
  async function locked(tx: Tx, id: string): Promise<AutomationRow> {
    const [row] = await tx.select().from(automations).where(eq(automations.id, id)).for("update");
    if (!row) throw notFound();
    return row;
  }

  /** Writes `changes` with `version + 1` and returns the new row. */
  async function bump(tx: Tx, row: AutomationRow, changes: Partial<typeof automations.$inferInsert>) {
    const [after] = await writingTarget(() =>
      tx
        .update(automations)
        .set({ ...changes, version: row.version + 1, updatedAt: sql`now()` })
        .where(and(eq(automations.id, row.id), eq(automations.version, row.version)))
        .returning(),
    );
    if (!after) throw versionConflict();
    return after;
  }

  async function announceRun(tx: Tx, row: Pick<AutomationRow, "id" | "runAsUserId">, runId: string) {
    await core.realtime.appendEvent(tx, `user:${row.runAsUserId}`, EventTypes.automationRunUpdated, {
      automationId: row.id,
      runId,
    });
  }

  async function announce(tx: Tx, row: Pick<AutomationRow, "id" | "runAsUserId">) {
    await core.realtime.appendEvent(tx, `user:${row.runAsUserId}`, EventTypes.automationUpdated, {
      automationId: row.id,
    });
  }

  /**
   * 07.24 (D-15, D-24): the model a save results in (null = the agent's). Only for a run that owns its session, a DM
   * delivered as a new chat each run (T-0724-17-E2), and only from the bot's catalog as the saving person decides it
   * (T-0724-17-E, -T). A kept model is checked again, so a model the organization removed must change before a save.
   */
  async function decideModel(
    tx: Tx,
    p: {
      agentId: string;
      model: AutomationModel | null;
      targetKind: AutomationTargetKind;
      dmDelivery: AutomationRow["dmDelivery"];
    },
  ): Promise<AutomationModel | null> {
    if (!p.model) return null;
    if (p.targetKind !== "dm" || p.dmDelivery !== "new_chat") throw modelNeedsNewChat();
    const check = await checkAutomationModel(core, tx, { agentId: p.agentId, model: p.model });
    if (!check.ok) throw modelNotAllowed();
    return p.model;
  }

  /**
   * 07.24 (D-17): the board of "N days before a date", decided at every save for its creator: a board they read (a
   * missing board, a hidden one and another organization's read the same, 400 `board_not_readable`, so nothing about
   * it leaks), whose record template has the named date field (400 `board_date_field_unknown`). Other schedules: none.
   */
  async function decideBoardSource(
    tx: Tx,
    userId: string,
    target: AutomationTarget,
    timing: Pick<ScheduleColumns, "scheduleKind" | "boardDateField">,
  ): Promise<void> {
    if (timing.scheduleKind !== "board_date" || target.kind !== "board") return;
    if (!(await access.isReadable(tx, userId, target.conversationId, { kinds: ["channel"] }))) {
      throw boardNotReadable();
    }
    const fields = (await boardDateFields(tx, [target.conversationId])).get(target.conversationId) ?? [];
    if (!fields.some((f) => f.key === timing.boardDateField)) throw boardDateFieldUnknown();
  }

  function scheduleError(code: "invalid_cron" | "invalid_time_zone" | "schedule_too_frequent", min: number) {
    if (code === "schedule_too_frequent") {
      return new HttpError(400, code, `Runs can be at most every ${min} minutes in this workspace`, {
        minMinutes: min,
      });
    }
    return new HttpError(
      400,
      code,
      code === "invalid_cron" ? "That schedule isn't valid" : "Pick a time zone from the list",
    );
  }

  /**
   * The stored columns of a schedule trigger, decided at save (D-13, D-14): a cron in a known zone at most as often as
   * the organization allows, with an optional inclusive end date not before its first run; a once 5 minutes to a year
   * ahead (its next run is its instant). `keep` = the same schedule as stored: its next run (the grid, or the once's
   * instant) is kept and a once is not re-checked against now. 07.24 (D-17, D-27): "N days before a date" runs on the
   * daily grid of its time (`M H * * *` in its zone, an optional end date) and stores its date field and offset.
   */
  function scheduleColumns(
    s: AutomationSchedule,
    min: number,
    keep: { nextRunAt: string | null } | null = null,
  ): ScheduleColumns {
    const now = new Date();
    if (s.kind === "board_date") {
      const grid = gridOf(s);
      const check = validateSchedule(grid, min, now);
      if (!check.ok) throw scheduleError(check.code, min);
      const first = keep?.nextRunAt ? new Date(keep.nextRunAt) : firstRunAt(grid, now);
      const code = scheduleTimeCheck(s, now, first);
      if (code) throw new HttpError(400, code, TIME_MESSAGES[code]);
      return {
        scheduleKind: "board_date",
        scheduleCron: grid.cron,
        timeZone: s.timeZone,
        runOnceAt: null,
        endsOn: s.endsOn ?? null,
        nextRunAt: first.toISOString(),
        boardDateField: s.fieldKey,
        boardDateOffsetDays: s.offsetDays,
      };
    }
    if (s.kind === "once") {
      if (!isKnownTimeZone(s.timeZone)) throw scheduleError("invalid_time_zone", min);
      const runOnceAt = onceInstant(s.runAt, s.timeZone).toISOString();
      if (!keep) {
        const code = scheduleTimeCheck(s, now, null);
        if (code) throw new HttpError(400, code, TIME_MESSAGES[code]);
      }
      return {
        scheduleKind: "once",
        scheduleCron: null,
        timeZone: s.timeZone,
        runOnceAt,
        endsOn: null,
        nextRunAt: keep ? keep.nextRunAt : runOnceAt,
        boardDateField: null,
        boardDateOffsetDays: null,
      };
    }
    const check = validateSchedule(s, min, now);
    if (!check.ok) throw scheduleError(check.code, min);
    const first = keep?.nextRunAt ? new Date(keep.nextRunAt) : firstRunAt(s, now);
    const code = scheduleTimeCheck(s, now, first);
    if (code) throw new HttpError(400, code, TIME_MESSAGES[code]);
    return {
      scheduleKind: "cron",
      scheduleCron: s.cron,
      timeZone: s.timeZone,
      runOnceAt: null,
      endsOn: s.endsOn ?? null,
      nextRunAt: first.toISOString(),
      boardDateField: null,
      boardDateOffsetDays: null,
    };
  }

  async function watchRunsCap(tx: Tx, agentId: string, caps: AutomationCaps): Promise<number> {
    const agent = await findAgent(tx, agentId);
    if (!agent) return caps.maxRunsPerDayCap;
    const turns = effectiveDailyLimit(agent.scope, readCapabilities(agent), await loadPolicy(tx));
    return Math.min(caps.maxRunsPerDayCap, turns);
  }

  /** ADR-0157: a watch's next run and run limit, or the refusal of its settings. */
  async function watchColumns(
    tx: Tx,
    agentId: string,
    s: AutomationSchedule | null,
    watch: AutomationWatch,
    caps: AutomationCaps,
  ) {
    const cap = await watchRunsCap(tx, agentId, caps);
    const plan = watchPlan(s, watch, cap);
    if (plan === "watch_not_allowed") throw watchNotAllowed();
    if (plan === "watch_never_runs") throw watchNeverRuns();
    if (plan === "runs_per_day") throw watchTooOften(cap);
    return { nextRunAt: plan.next.toISOString(), maxRunsPerDay: plan.maxRunsPerDay };
  }

  /** The person's display names, by user id ("Former member" once they left). */
  async function names(tx: Tx, ids: readonly string[]) {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map<string, string>();
    const rows = await tx
      .select({ id: orgMembers.userId, name: orgMembers.displayName })
      .from(orgMembers)
      .where(inArray(orgMembers.userId, unique));
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  async function toDtos(tx: Tx, rows: readonly AutomationRow[], viewer: AutomationActor) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const people = await names(tx, [
      ...rows.map((r) => r.runAsUserId),
      ...rows.flatMap((r) => (r.pausedBy ? [r.pausedBy] : [])),
    ]);
    const bots = new Map(
      (
        await tx
          .select({ id: agents.id, name: agents.name, scope: agents.scope })
          .from(agents)
          .where(inArray(agents.id, [...new Set(rows.map((r) => r.agentId))]))
      ).map((b) => [b.id, b]),
    );
    const convIds = [...new Set(rows.flatMap((r) => (r.conversationId ? [r.conversationId] : [])))];
    const convs = new Map(
      convIds.length === 0
        ? []
        : (
            await tx
              .select({
                id: conversations.id,
                name: conversations.name,
                visibility: conversations.visibility,
              })
              .from(conversations)
              .where(inArray(conversations.id, convIds))
          ).map((c) => [c.id, c]),
    );
    const columnIds = [...new Set(rows.flatMap((r) => (r.boardColumnId ? [r.boardColumnId] : [])))];
    const columns = new Map(
      columnIds.length === 0
        ? []
        : (
            await tx
              .select({ id: boardColumns.id, name: boardColumns.name })
              .from(boardColumns)
              .where(inArray(boardColumns.id, columnIds))
          ).map((c) => [c.id, c.name]),
    );
    const lastRuns = new Map(
      (
        await tx
          .selectDistinctOn([automationRuns.automationId], {
            automationId: automationRuns.automationId,
            status: automationRuns.status,
            reason: automationRuns.reason,
            at: automationRuns.createdAt,
          })
          .from(automationRuns)
          .where(inArray(automationRuns.automationId, ids))
          .orderBy(automationRuns.automationId, desc(automationRuns.createdAt), desc(automationRuns.id))
      ).map((r) => [r.automationId, r]),
    );
    const inbound = new Map(
      (
        await tx
          .select({ automationId: automationRuns.automationId, n: count() })
          .from(automationRuns)
          .where(
            and(
              inArray(automationRuns.automationId, ids),
              inArray(automationRuns.trigger, ["webhook", "mail"]),
              gte(automationRuns.createdAt, utcMidnight()),
            ),
          )
          .groupBy(automationRuns.automationId)
      ).map((r) => [r.automationId, Number(r.n)]),
    );
    const selections = await scheduledSelections(
      tx,
      rows.filter((row) => row.runAsUserId === viewer.userId).map((row) => row.id),
    );
    const creates = rows.some((r) => r.runAsUserId === viewer.userId) && (await canCreate(perms, tx, viewer));
    const readable = new Map<string, boolean>();

    const out: Automation[] = [];
    for (const row of rows) {
      const bot = bots.get(row.agentId);
      const botName = bot?.name ?? "Deleted bot";
      const runAsName = people.get(row.runAsUserId) ?? "Former member";
      const owner = row.runAsUserId === viewer.userId;
      const conv = row.conversationId ? convs.get(row.conversationId) : undefined;
      // A manager sees the target of someone's automation by name only when they could read it themselves.
      let convName = conv?.name ?? "deleted conversation";
      if (conv && !owner && conv.visibility === "private") {
        if (!readable.has(conv.id))
          readable.set(conv.id, await access.isReadable(tx, viewer.userId, conv.id));
        if (!readable.get(conv.id)) convName = "private channel";
      }
      const target = targetOf(row);
      let label: string;
      switch (target.kind) {
        case "dm":
          label = dmTargetLabel({
            personal: bot?.scope === "personal",
            dmDelivery: row.dmDelivery,
            bot: botName,
            whose: owner ? null : runAsName,
          });
          break;
        case "channel":
          label = `#${convName}`;
          break;
        case "thread":
          label = `Thread in #${convName}`;
          break;
        default:
          label = target.columnId
            ? `${convName} board · ${columns.get(target.columnId) ?? "deleted column"}`
            : `${convName} board`;
      }
      const { triggerSchedule, ...scheduleView } = automationView(row);
      const viewerCan: AutomationViewerAction[] = owner
        ? [
            // 07.24 (D-26): an ended automation is not edited (409 `automation_ended`).
            ...(creates && row.actionKind === "agent_turn" && row.endedAt === null
              ? (["edit"] as const)
              : []),
            ...(creates && row.status === "active" ? (["run"] as const) : []),
            "pause",
            "delete",
          ]
        : ["pause", "delete"];
      const last = lastRuns.get(row.id);
      out.push({
        id: row.id,
        ...(owner && selections.has(row.id) ? { preapprovedTools: selections.get(row.id) } : {}),
        name: row.name,
        actionKind: row.actionKind,
        agent: { id: row.agentId, displayName: botName, personal: bot?.scope === "personal" },
        runAs: { id: row.runAsUserId, displayName: runAsName },
        instructions: row.instructions,
        trigger: {
          kind: row.triggerKind,
          schedule: triggerSchedule,
          webhook: row.triggerKind === "webhook" ? await webhookTrigger.view(tx, row, triggerDeps) : null,
          mailbox: row.triggerKind === "mail" ? await mailTrigger.view(tx, row, triggerDeps) : null,
        },
        target: { ...target, label } as AutomationTargetView,
        inbound: inboundOf(row),
        maxRunsPerDay: row.maxRunsPerDay,
        status: row.status,
        pausedBy: row.pausedBy
          ? { id: row.pausedBy, displayName: people.get(row.pausedBy) ?? "Former member" }
          : null,
        pausedAt: iso(row.pausedAt),
        consecutiveFailures: row.consecutiveFailures,
        nextRunAt: iso(row.nextRunAt),
        lastRun: last
          ? {
              status: last.status,
              reason: (last.reason as AutomationRunReason | null) ?? null,
              at: new Date(last.at).toISOString(),
            }
          : null,
        inboundToday: inbound.get(row.id) ?? 0,
        fanOut: { enabled: row.fanOutEnabled, perRun: row.fanOutPerRun, perDay: row.fanOutPerDay },
        escalation: await escalationFor(tx, escalationDeps, row),
        dmDelivery: row.dmDelivery,
        ...scheduleView,
        // 07.24 (D-16): a reminder's note (its owner's own words); null for every other action.
        reminderNote: row.actionKind === "reminder" ? row.reminderNote : null,
        // Phase 34 (D-04): a follow-up of the owner's personal WhatsApp; null for every other automation.
        source: row.sourceKind ?? null,
        watch: row.watch,
        appReview: row.appReview ? { ...row.appReview, ...(await appReview.names(tx, row.appReview)) } : null,
        version: row.version,
        createdAt: new Date(row.createdAt).toISOString(),
        updatedAt: new Date(row.updatedAt).toISOString(),
        viewerCan,
      });
    }
    return out;
  }

  const service: AutomationService = {
    registerActionKind(kind, handler) {
      kinds.register(kind, handler);
    },
    actionKind(kind) {
      return kinds.get(kind);
    },
    async reviewOf(tx, appId) {
      const [row] = await tx
        .select()
        .from(automations)
        .where(and(sql`${automations.appReview}->>'appId'=${appId}`, isNull(automations.endedAt)))
        .limit(1);
      return row ?? null;
    },

    caps: loadCaps,
    watchRunsCap,
    announce,
    announceRun,
    ownCount,
    oneOffCount,

    async toDto(tx, row, viewer) {
      const [dto] = await toDtos(tx, [row], viewer);
      return dto as Automation;
    },

    toDtos,

    async preview(tx, input) {
      const caps = await loadCaps(tx);
      const check = validateSchedule(input, caps.minScheduleMinutes);
      if (!check.ok) {
        return check.code === "schedule_too_frequent"
          ? { ok: false, code: check.code, minMinutes: caps.minScheduleMinutes }
          : { ok: false, code: check.code };
      }
      return { ok: true, next: nextRuns(input, new Date(), 3).map((d) => d.toISOString()) };
    },

    async toolChoices(tx, actor, agentId) {
      if (!(await canCreate(perms, tx, actor))) throw notAllowed();
      const target = await decideTarget(tx, perms, { userId: actor.userId, agentId, target: { kind: "dm" } });
      if (!target.ok) throw notFound();
      const choices = await offeredTools(tx, actor, agentId);
      return { tools: choices.map(({ tool, connector }) => ({ tool, connector })) };
    },

    async create(tx, actor, input, opts = {}) {
      if (input.preapprovedTools?.length && (opts.fromApproval || input.fromApprovalId || !actor.req))
        throw new HttpError(400, "invalid_preapproval", "Choose tools directly when you edit a schedule");
      // 07.24 (D-16): the request's action (a reminder), unless the caller's own kind decides it (the digest).
      const actionKind = opts.actionKind ?? input.actionKind ?? "agent_turn";
      if (!(await canCreate(perms, tx, actor))) throw notAllowed();
      refuseUnserved(input);
      if (actionKind === "reminder") {
        // 07.24 (D-16): the shape first, then the bot: a personal agent of the caller (someone else's reads as any
        // bot they can't use), before any cap is counted.
        if (
          !reminderShapeAllowed({
            instructions: input.instructions,
            model: input.model,
            fanOutEnabled: input.fanOut?.enabled ?? false,
            escalationCount: input.escalation?.length ?? 0,
            triggerKind: input.trigger.kind,
            targetKind: input.target.kind,
            scheduleKind:
              input.trigger.kind === "schedule" ? (input.trigger.schedule.kind ?? "cron") : undefined,
          })
        ) {
          throw reminderNotAllowed();
        }
        const bot = await decideTarget(tx, perms, {
          agentId: input.agentId,
          userId: actor.userId,
          target: { kind: "dm" },
        });
        if (!bot.ok) throw targetError(bot.code);
        if (!bot.personal) throw reminderNotAllowed();
      } else if (input.reminderNote !== undefined) {
        throw reminderNotAllowed();
      }
      // "Created with changes" (R5, T-07.6-12-04): the proposal must be the caller's own and still pending; it closes as
      // applied with `edited` only once the automation (the caller's edits, under every rule below) exists.
      if (input.fromApprovalId) {
        const { fromApprovalId, ...edited } = input;
        if (!approvals || actionKind === "digest" || opts.fromApproval) {
          throw new HttpError(400, "approval_not_found", "That proposal was not found");
        }
        return approvals.applyOwn(
          tx,
          { id: fromApprovalId, kind: AUTOMATION_CREATE_KIND, userId: actor.userId },
          async (row) => {
            const suggestionId = await checkEditedAutomation(
              tx,
              core,
              automationCreateKind({ core, perms, service, appReview }),
              row,
              edited,
            );
            const created = await service.create(tx, actor, edited, {
              fromApproval: { approvalId: row.id, edited: true },
            });
            await closeDraft(tx, {
              draftId: row.resourceId,
              automationId: created.automation.id,
              edited: true,
            });
            if (suggestionId) await core.growthGuard?.settle(tx, suggestionId, row.id, "applied");
            return created;
          },
        );
      }
      // Phase 34 (D-04, T-34-13-02): only the `automation.create` kind's own apply of a stored proposal creates a
      // follow-up (never a form, an edited proposal or any other caller), and only in its exact shape.
      const sourceKind = input.source ?? null;
      if (sourceKind) {
        if (!opts.fromApproval || opts.fromApproval.edited || actionKind !== "agent_turn")
          throw followUpNeedsProposal();
        if (followUpIssues({ ...input, actionKind }).length > 0) throw followUpShape();
      }
      const routine = opts.fromApproval
        ? await reviewedRoutine(tx, core, opts.fromApproval.approvalId, input)
        : null;
      const trigger = input.trigger;
      if (
        input.fanOut?.enabled &&
        !fanOutAllowed({
          actionKind,
          triggerKind: trigger.kind,
          targetKind: input.target.kind,
          scheduleKind: trigger.kind === "schedule" ? trigger.schedule.kind : undefined,
          sourceKind,
        })
      ) {
        throw fanOutNotAllowed();
      }
      if (trigger.kind === "webhook" && !(await canWebhook(perms, tx, actor))) {
        throw new HttpError(403, "webhook_not_allowed", "Only team leads and admins can create webhooks.");
      }
      const caps = await loadCaps(tx);
      if (actionKind !== "digest") {
        // One creator's concurrent saves count one after the other (07.24 D-23: one-offs against their own cap).
        const scheduleKind = trigger.kind === "schedule" ? (trigger.schedule.kind ?? "cron") : "cron";
        await checkCap(tx, caps, {
          userId: actor.userId,
          agentId: input.agentId,
          oneOff: isOneOff({ actionKind, scheduleKind }),
        });
      }
      if (input.maxRunsPerDay > caps.maxRunsPerDayCap) throw runsPerDayError(caps.maxRunsPerDayCap);
      const timing =
        trigger.kind === "schedule"
          ? scheduleColumns(trigger.schedule, caps.minScheduleMinutes)
          : NO_SCHEDULE;
      boardColumnFits(input.target, timing.scheduleKind);
      if (input.inbound?.action === "board_card" && input.target.kind !== "board") {
        throw new HttpError(400, "bad_request", "A board card needs a board target");
      }
      // 07.24 (D-17, D-34): a date trigger's board is checked first (readable, a date field of its template); for a
      // personal bot it is then its date source, never a place its runs land.
      await decideBoardSource(tx, actor.userId, input.target, timing);
      const decided = await decideTarget(tx, perms, {
        agentId: input.agentId,
        userId: actor.userId,
        target: input.target,
        boardDateSource: timing.scheduleKind === "board_date",
      });
      if (!decided.ok) throw targetError(decided.code);
      // 07.23 (D-03, D-15, R12): a new personal agent's DM automation opens a chat each run unless asked otherwise.
      const delivery = dmDeliveryFor({
        requested: input.dmDelivery,
        targetKind: input.target.kind,
        personal: decided.personal,
        actionKind,
      });
      if (!delivery.ok) throw deliveryNeedsDm();
      const watch = input.watch ?? null;
      if (watch && (!decided.personal || delivery.dmDelivery !== "new_chat" || trigger.kind !== "schedule"))
        throw watchNotAllowed();
      if (watch && input.preapprovedTools?.length) throw watchNotAllowed();
      const review = input.appReview ?? null;
      if (review) {
        if (!decided.personal || delivery.dmDelivery !== "new_chat") throw appReviewNotAllowed();
        const why = await appReview.refusal(tx, review);
        if (why) throw appReviewNotAllowed(why);
        if (await service.reviewOf(tx, review.appId)) throw appReviewExists();
      }
      const watched =
        watch && trigger.kind === "schedule"
          ? await watchColumns(tx, input.agentId, trigger.schedule, watch, caps)
          : null;
      const model = await decideModel(tx, {
        agentId: input.agentId,
        model: input.model ?? null,
        targetKind: input.target.kind,
        dmDelivery: delivery.dmDelivery,
      });
      // 07.17 (D-08, PD-15): whom the bot may mention, decided against this target and the caller.
      if (input.escalation && input.escalation.length > 0) {
        if (actionKind !== "agent_turn") throw escalationNotAllowed();
        await validateEscalation(tx, escalationDeps, {
          runAsUserId: actor.userId,
          targetKind: input.target.kind,
          conversationId: decided.conversationId,
          targets: input.escalation,
        });
      }

      const [row] = await writingTarget(() =>
        tx
          .insert(automations)
          .values({
            organizationId: tenantOf(tx).organizationId,
            name: input.name,
            agentId: input.agentId,
            // P-04, T-07.6-05-01: always the caller (the CHECK in the schema refuses anything else).
            runAsUserId: actor.userId,
            createdBy: actor.userId,
            actionKind,
            instructions: actionKind === "agent_turn" ? input.instructions : "",
            // 07.24 (D-16, D-25): a reminder's own words, shown as its notice's body; never audited.
            reminderNote: actionKind === "reminder" ? input.reminderNote || null : null,
            triggerKind: trigger.kind,
            ...timing,
            ...targetColumns(input.target, decided.conversationId),
            inboundAction: input.inbound?.action ?? null,
            inboundAskBot: input.inbound?.askBot ?? true,
            inboundConfig: input.inbound?.config ?? {},
            config: opts.config ?? {},
            // 07.24 (D-22): a one-off is one run of its own automation.
            maxRunsPerDay: timing.scheduleKind === "once" ? 1 : input.maxRunsPerDay,
            // 07.17 (PD-05): absent = off, the column defaults.
            ...(input.fanOut ? fanOutColumns(input.fanOut) : {}),
            ...(input.escalation ? { escalationTargets: input.escalation } : {}),
            dmDelivery: delivery.dmDelivery,
            modelProvider: model?.provider ?? null,
            modelId: model?.modelId ?? null,
            sourceKind,
            ...(watched ? { watch, ...watched } : {}),
            appReview: review,
          })
          .returning(),
      );
      const created = row as AutomationRow;
      if (input.preapprovedTools?.length) await saveSelections(tx, actor, created, input.preapprovedTools);
      if (routine) await bindReviewedRoutine(tx, routine, created.id);
      // The trigger's own entity, in this transaction: a refusal there leaves no automation behind.
      const made =
        trigger.kind === "schedule"
          ? {}
          : await adapterOf(trigger.kind).onCreate(tx, created, trigger, triggerDeps);
      await core.audit.record(tx, {
        action: "automation.created",
        resourceType: "automation",
        resourceId: created.id,
        userId: actor.userId,
        agentId: created.agentId,
        metadata: {
          automationId: created.id,
          agentId: created.agentId,
          actionKind: created.actionKind,
          triggerKind: created.triggerKind,
          targetKind: created.targetKind,
          conversationId: created.conversationId,
          ...fanOutAudit(created),
          // A bot's proposal it came from (07.6-12): confirmed as proposed, or saved with the person's changes.
          ...(opts.fromApproval
            ? { approvalId: opts.fromApproval.approvalId, edited: opts.fromApproval.edited }
            : {}),
        },
      });
      await announce(tx, created);
      return {
        automation: await service.toDto(tx, created, actor),
        ...(made.webhookSecret ? { webhookSecret: made.webhookSecret } : {}),
      };
    },

    async get(tx, actor, id) {
      const { row } = await visible(tx, actor, id);
      return service.toDto(tx, row, actor);
    },

    async list(tx, actor, q) {
      const manage = await canManage(perms, tx, actor);
      if (q.scope === "all" && !manage) {
        throw new HttpError(403, "not_allowed", "Only admins can see everyone's automations");
      }
      const rows = await tx
        .select()
        .from(automations)
        .where(q.scope === "all" ? undefined : eq(automations.runAsUserId, actor.userId))
        .orderBy(automations.createdAt, automations.id);
      const caps = await loadCaps(tx);
      return {
        automations: await toDtos(tx, rows, actor),
        usage: { used: await ownCount(tx, actor.userId), max: caps.maxAutomationsPerUser },
        canManage: manage,
      };
    },

    async update(tx, actor, id, input) {
      await owned(tx, actor, id, "Only its owner can edit an automation");
      const before = await locked(tx, id);
      // 07.24 (D-26): before any change; pause, resume and delete still work on an ended automation.
      if (before.endedAt !== null) throw automationEnded();
      if (before.version !== input.expectedVersion) throw versionConflict();
      await checkRoutineEdit(tx, id, input);
      // 07.17 (PD-05): the resulting row decides, so a fan-out automation never moves to a trigger or a target where
      // outside content arrives with the run (and the database check is never the one to refuse). 07.24 (D-16): a
      // reminder's own refusal says why first.
      if (
        before.actionKind !== "reminder" &&
        (input.fanOut?.enabled ?? before.fanOutEnabled) &&
        !fanOutAllowed({
          actionKind: before.actionKind,
          triggerKind: input.trigger?.kind ?? before.triggerKind,
          targetKind: input.target?.kind ?? before.targetKind,
          scheduleKind:
            input.trigger === undefined
              ? before.scheduleKind
              : input.trigger.kind === "schedule"
                ? (input.trigger.schedule.kind ?? "cron")
                : undefined,
          sourceKind: before.sourceKind,
        })
      ) {
        throw fanOutNotAllowed();
      }
      // Phase 34 (D-04): a follow-up stays one (its source is fixed at creation): the resulting row is re-checked.
      if (before.sourceKind === "personal_whatsapp") {
        const stored = storedSchedule(before);
        const issues = followUpIssues({
          actionKind: before.actionKind,
          trigger:
            input.trigger ??
            (stored ? { kind: "schedule", schedule: stored } : { kind: before.triggerKind as "webhook" }),
          target: input.target ?? { kind: before.targetKind },
          dmDelivery: input.dmDelivery ?? before.dmDelivery,
          fanOut: { enabled: input.fanOut?.enabled ?? before.fanOutEnabled },
          // A follow-up never becomes a watch (the contracts refuse a source on an edit, so no watch gains one).
          watch: input.watch ?? before.watch,
        });
        if (issues.length > 0) throw followUpShape();
      }
      if (before.actionKind === "digest") {
        throw new HttpError(400, "bad_request", "Change the digest in its own settings");
      }
      refuseUnserved(input);
      // 07.24 (D-16): the action is fixed at creation, a note is a reminder's, and a reminder stays a notice.
      if (input.actionKind !== undefined && input.actionKind !== before.actionKind)
        throw reminderNotAllowed();
      const reminder = before.actionKind === "reminder";
      if (!reminder && input.reminderNote !== undefined) throw reminderNotAllowed();
      if (
        reminder &&
        !reminderShapeAllowed({
          instructions: input.instructions ?? before.instructions,
          model: input.model !== undefined ? input.model : storedModel(before),
          fanOutEnabled: input.fanOut?.enabled ?? before.fanOutEnabled,
          escalationCount: input.escalation?.length ?? before.escalationTargets.length,
          triggerKind: input.trigger?.kind ?? before.triggerKind,
          targetKind: input.target?.kind ?? before.targetKind,
          scheduleKind:
            input.trigger === undefined
              ? before.scheduleKind
              : input.trigger.kind === "schedule"
                ? (input.trigger.schedule.kind ?? "cron")
                : undefined,
        })
      ) {
        throw reminderNotAllowed();
      }
      // Code review WR-08: a cap left out keeps its stored value; the merged caps are checked here (the database check
      // would answer a 500).
      const fanOut: AutomationFanOutInput | null = input.fanOut
        ? {
            enabled: input.fanOut.enabled,
            perRun: input.fanOut.perRun ?? before.fanOutPerRun,
            perDay: input.fanOut.perDay ?? before.fanOutPerDay,
          }
        : null;
      if (fanOut && fanOut.perRun > fanOut.perDay) {
        throw new HttpError(400, "bad_request", "The per-run cap can't exceed the per-day cap");
      }
      const trigger = input.trigger;
      const kind = trigger?.kind ?? before.triggerKind;
      if (
        trigger?.kind === "webhook" &&
        before.triggerKind !== "webhook" &&
        !(await canWebhook(perms, tx, actor))
      ) {
        throw new HttpError(403, "webhook_not_allowed", "Only team leads and admins can create webhooks.");
      }
      const caps = await loadCaps(tx);
      if (input.maxRunsPerDay !== undefined && input.maxRunsPerDay > caps.maxRunsPerDayCap) {
        throw runsPerDayError(caps.maxRunsPerDayCap);
      }
      let timing: ScheduleColumns = {
        scheduleKind: before.scheduleKind,
        scheduleCron: before.scheduleCron,
        timeZone: before.timeZone,
        runOnceAt: before.runOnceAt,
        endsOn: before.endsOn,
        nextRunAt: before.nextRunAt,
        boardDateField: before.boardDateField,
        boardDateOffsetDays: before.boardDateOffsetDays,
      };
      if (trigger?.kind === "schedule") {
        const s = trigger.schedule;
        // A changed schedule starts from now; an unchanged one keeps its grid (or its once instant).
        const same =
          before.triggerKind === "schedule" &&
          before.timeZone === s.timeZone &&
          (s.kind === "once"
            ? before.scheduleKind === "once" &&
              before.runOnceAt !== null &&
              isKnownTimeZone(s.timeZone) &&
              new Date(before.runOnceAt).getTime() === onceInstant(s.runAt, s.timeZone).getTime()
            : s.kind === "board_date"
              ? before.scheduleKind === "board_date" && before.scheduleCron === gridOf(s).cron
              : isCronSchedule(s) && before.scheduleKind === "cron" && before.scheduleCron === s.cron);
        timing = scheduleColumns(s, caps.minScheduleMinutes, same ? { nextRunAt: before.nextRunAt } : null);
      } else if (trigger) {
        timing = NO_SCHEDULE;
      }
      // The inbound rule follows the trigger: kept while the kind stays, required for webhook and mail, none otherwise.
      const inbound =
        input.inbound !== undefined ? input.inbound : kind === before.triggerKind ? inboundOf(before) : null;
      if (kind === "schedule" && inbound)
        throw new HttpError(400, "bad_request", "A schedule has no inbound rule");
      if (kind !== "schedule" && !inbound) {
        throw new HttpError(400, "bad_request", "A webhook or mail trigger needs an inbound rule");
      }
      const target = input.target ?? targetOf(before);
      boardColumnFits(target, timing.scheduleKind);
      if (inbound?.action === "board_card" && target.kind !== "board") {
        throw new HttpError(400, "bad_request", "A board card needs a board target");
      }
      const agentId = input.agentId ?? before.agentId;
      // 07.24 (D-23): a save that moves the automation into the other cap (once ↔ repeating) or a one-off to another bot
      // counts it there first, so the caps are never bypassed by creating one kind and editing it into the other.
      const wasOneOff = isOneOff(before);
      const oneOff = isOneOff({ actionKind: before.actionKind, scheduleKind: timing.scheduleKind });
      if (oneOff !== wasOneOff || (oneOff && agentId !== before.agentId)) {
        await checkCap(tx, caps, { userId: before.runAsUserId, agentId, oneOff });
      }
      // Every save re-decides the target for the owner and the bot (P-08), whatever changed.
      await decideBoardSource(tx, actor.userId, target, timing);
      const decided = await decideTarget(tx, perms, {
        agentId,
        userId: actor.userId,
        target,
        boardDateSource: timing.scheduleKind === "board_date",
      });
      if (!decided.ok) throw targetError(decided.code);
      // 07.24 (D-16): a reminder stays with one of its owner's personal agents.
      if (reminder && !decided.personal) throw reminderNotAllowed();
      // 07.23 (D-15): applies from the next run; kept while the automation stays a personal agent's DM automation.
      const delivery = dmDeliveryFor({
        requested: input.dmDelivery,
        stored: before.dmDelivery,
        targetKind: target.kind,
        personal: decided.personal,
        actionKind: before.actionKind,
      });
      if (!delivery.ok) throw deliveryNeedsDm();
      // ADR-0157: a watch stays one (its own agent, repeating, in its own chat), and nothing else becomes one.
      const watch = input.watch ?? before.watch;
      if (
        watch &&
        (!before.watch ||
          !decided.personal ||
          kind !== "schedule" ||
          delivery.dmDelivery !== "new_chat" ||
          !!input.preapprovedTools?.length)
      )
        throw watchNotAllowed();
      const watched =
        watch && (input.watch || trigger)
          ? await watchColumns(
              tx,
              agentId,
              trigger?.kind === "schedule" ? trigger.schedule : storedSchedule(before),
              watch,
              caps,
            )
          : null;
      // ADR-0186: a review stays one, of the same app in the same project.
      const review = before.appReview ? { ...before.appReview, ...input.appReview } : null;
      if (input.appReview && !review) throw appReviewNotAllowed();
      if (
        review &&
        (!decided.personal ||
          kind !== "schedule" ||
          timing.scheduleKind !== "cron" ||
          delivery.dmDelivery !== "new_chat" ||
          fanOut?.enabled ||
          !!input.model ||
          !!input.preapprovedTools?.length)
      )
        throw appReviewNotAllowed();
      // What it told, and its chat, belong to the agent it had.
      const moved = before.watch !== null && agentId !== before.agentId;
      if (moved) await forgetWatch(tx, before.id);
      // 07.24 (D-15, D-24): absent = kept, and decided again for the resulting bot, target and delivery; null = the
      // agent's model.
      const model = await decideModel(tx, {
        agentId,
        model: input.model !== undefined ? input.model : storedModel(before),
        targetKind: target.kind,
        dmDelivery: delivery.dmDelivery,
      });
      // 07.17 (PD-15): new targets are decided against the resulting target; absent = kept (and re-checked at delivery).
      if (input.escalation && input.escalation.length > 0) {
        await validateEscalation(tx, escalationDeps, {
          runAsUserId: before.runAsUserId,
          targetKind: target.kind,
          conversationId: decided.conversationId,
          targets: input.escalation,
        });
      }

      const after = await bump(tx, before, {
        name: input.name ?? before.name,
        agentId,
        instructions: input.instructions ?? before.instructions,
        // 07.24 (D-16, D-25): absent = kept; an empty note clears it.
        reminderNote: reminder
          ? input.reminderNote !== undefined
            ? input.reminderNote || null
            : before.reminderNote
          : null,
        triggerKind: kind,
        ...timing,
        ...targetColumns(target, decided.conversationId),
        inboundAction: inbound?.action ?? null,
        inboundAskBot: inbound?.askBot ?? true,
        inboundConfig: inbound?.config ?? {},
        // 07.24 (D-22): a one-off is one run of its own automation.
        maxRunsPerDay:
          timing.scheduleKind === "once"
            ? 1
            : watch
              ? before.maxRunsPerDay
              : (input.maxRunsPerDay ?? before.maxRunsPerDay),
        ...(watched ? { watch, ...watched } : {}),
        ...(review ? { appReview: review } : {}),
        ...(fanOut ? fanOutColumns(fanOut) : {}),
        ...(input.escalation ? { escalationTargets: input.escalation } : {}),
        dmDelivery: delivery.dmDelivery,
        modelProvider: model?.provider ?? null,
        modelId: model?.modelId ?? null,
        // The run log root is a message of the target conversation (its key carries both): another conversation
        // starts a new thread on its next fan-out run. Turning fan-out off and on again keeps it (PD-05).
        ...(moved || decided.conversationId !== before.conversationId ? { runLogMessageId: null } : {}),
      });
      // R3: the trigger's entity changes with the automation, in this transaction.
      // An edit invalidates the previous standing order. A human may choose the tools again here.
      if (input.preapprovedTools !== undefined || (await scheduledSelections(tx, [after.id])).has(after.id)) {
        await saveSelections(tx, actor, after, input.preapprovedTools ?? []);
      }
      let made: { webhookSecret?: string } = {};
      if (trigger && trigger.kind !== before.triggerKind) {
        if (before.triggerKind !== "schedule")
          await adapterOf(before.triggerKind).onDelete(tx, before, triggerDeps);
        if (trigger.kind !== "schedule")
          made = await adapterOf(trigger.kind).onCreate(tx, after, trigger, triggerDeps);
      } else if (trigger && trigger.kind !== "schedule") {
        made = await adapterOf(trigger.kind).onUpdate(tx, before, after, trigger, triggerDeps);
      }
      const { expectedVersion: _version, ...changes } = input;
      await core.audit.record(tx, {
        action: "automation.updated",
        resourceType: "automation",
        resourceId: after.id,
        userId: actor.userId,
        agentId: after.agentId,
        metadata: {
          automationId: after.id,
          agentId: after.agentId,
          triggerKind: after.triggerKind,
          targetKind: after.targetKind,
          conversationId: after.conversationId,
          ...fanOutAudit(after),
          // Which fields changed (their names only, never their values).
          changed: Object.keys(changes)
            .filter((k) => changes[k as keyof typeof changes] !== undefined)
            .sort(),
          version: after.version,
        },
      });
      await announce(tx, after);
      return {
        automation: await service.toDto(tx, after, actor),
        ...(made.webhookSecret ? { webhookSecret: made.webhookSecret } : {}),
      };
    },

    async remove(tx, actor, id) {
      await visible(tx, actor, id);
      const row = await locked(tx, id);
      // R3: the endpoint (tombstoned, 410) or mailbox goes with it, first, in this transaction.
      if (row.triggerKind !== "schedule") await adapterOf(row.triggerKind).onDelete(tx, row, triggerDeps);
      await core.audit.record(tx, {
        action: "automation.deleted",
        resourceType: "automation",
        resourceId: row.id,
        userId: actor.userId,
        agentId: row.agentId,
        metadata: {
          automationId: row.id,
          runAsUserId: row.runAsUserId,
          agentId: row.agentId,
          actionKind: row.actionKind,
          triggerKind: row.triggerKind,
        },
      });
      await tx.delete(automations).where(eq(automations.id, row.id));
      await announce(tx, row);
    },

    async pause(tx, actor, id) {
      await visible(tx, actor, id);
      const row = await locked(tx, id);
      if (row.status === "paused") return service.toDto(tx, row, actor);
      // Pausing changes nothing else: `due_automations` returns active automations only.
      const after = await bump(tx, row, {
        status: "paused",
        pausedBy: actor.userId,
        pausedAt: new Date().toISOString(),
        pausedReason: null,
      });
      await core.audit.record(tx, {
        action: "automation.paused",
        resourceType: "automation",
        resourceId: row.id,
        userId: actor.userId,
        agentId: row.agentId,
        metadata: { automationId: row.id, runAsUserId: row.runAsUserId, previousStatus: row.status },
      });
      await announce(tx, after);
      return service.toDto(tx, after, actor);
    },

    async resume(tx, actor, id) {
      await owned(tx, actor, id, "Only its owner can resume an automation");
      const row = await locked(tx, id);
      if (row.status === "active") return service.toDto(tx, row, actor);
      await checkResume(tx, core, perms, row);
      // The instants missed while paused are not run: the next one is after now. 07.24 (D-26): an ended automation
      // stays ended (no next run); one whose schedule has no instant left (a once whose time passed while paused, an
      // end date gone by) ends now, like the tick would.
      const schedule = row.endedAt === null ? storedSchedule(row) : null;
      const next = schedule ? nextFire(schedule, row.watch, new Date()) : null;
      const endReason = schedule && !next ? endReasonOf(schedule, true) : null;
      const after = await bump(tx, row, {
        status: "active",
        pausedBy: null,
        pausedAt: null,
        pausedReason: null,
        consecutiveFailures: 0,
        nextRunAt: next ? next.toISOString() : null,
        ...(endReason ? { endedAt: new Date().toISOString(), endReason } : {}),
      });
      if (endReason) {
        await core.audit.record(tx, {
          action: "automation.ended",
          resourceType: "automation",
          resourceId: row.id,
          userId: actor.userId,
          agentId: row.agentId,
          metadata: { automationId: row.id, endReason },
        });
      }
      await core.audit.record(tx, {
        action: "automation.resumed",
        resourceType: "automation",
        resourceId: row.id,
        userId: actor.userId,
        agentId: row.agentId,
        metadata: { automationId: row.id, previousStatus: row.status },
      });
      await announce(tx, after);
      return service.toDto(tx, after, actor);
    },

    async runNow(tx, actor, id) {
      await owned(tx, actor, id, "Only its owner can run an automation");
      const row = await locked(tx, id);
      if (row.status !== "active") {
        throw new HttpError(409, "automation_inactive", "Resume the automation to run it");
      }
      // The same daily budget as scheduled runs (P-09), counted under the row lock.
      const [today] = await tx
        .select({ n: count() })
        .from(automationRuns)
        .where(
          and(
            eq(automationRuns.automationId, row.id),
            ne(automationRuns.status, "skipped"),
            gte(automationRuns.createdAt, utcMidnight()),
          ),
        );
      const overBudget = Number(today?.n ?? 0) >= row.maxRunsPerDay;
      const [run] = await tx
        .insert(automationRuns)
        .values({
          organizationId: row.organizationId,
          automationId: row.id,
          trigger: "manual",
          status: overBudget ? "skipped" : "queued",
          reason: overBudget ? "runs_per_day" : null,
        })
        .returning({ id: automationRuns.id });
      const runId = (run as { id: string }).id;
      if (overBudget) {
        await core.audit.record(tx, {
          action: "automation.run_skipped",
          resourceType: "automation",
          resourceId: row.id,
          userId: actor.userId,
          agentId: row.agentId,
          metadata: { automationId: row.id, runId, trigger: "manual", reason: "runs_per_day" },
        });
      } else {
        // Ids only (Pitfall 7); the job exists only if this transaction commits.
        await core.jobs.sendInTx(tx, "automation.fire", { organizationId: row.organizationId, runId });
        await core.audit.record(tx, {
          action: "automation.run_started",
          resourceType: "automation",
          resourceId: row.id,
          userId: actor.userId,
          agentId: row.agentId,
          metadata: { automationId: row.id, runId, trigger: "manual" },
        });
      }
      await announceRun(tx, row, runId);
      return { runId };
    },

    async runs(tx, actor, id, q) {
      const { row } = await visible(tx, actor, id);
      let cursor: { createdAt: string; id: string } | undefined;
      if (q.before) {
        const [c] = await tx
          .select({ createdAt: automationRuns.createdAt, id: automationRuns.id })
          .from(automationRuns)
          .where(and(eq(automationRuns.id, q.before), eq(automationRuns.automationId, row.id)))
          .limit(1);
        if (!c) throw new HttpError(400, "bad_request", "Unknown cursor");
        cursor = c;
      }
      const page = AUTOMATION_LIMITS.runsPage;
      const rows = await tx
        .select({
          run: automationRuns,
          anchorConversationId: messages.conversationId,
          anchorThreadId: messages.threadId,
        })
        .from(automationRuns)
        .leftJoin(messages, eq(messages.id, automationRuns.anchorMessageId))
        .where(
          and(
            eq(automationRuns.automationId, row.id),
            cursor
              ? sql`(${automationRuns.createdAt}, ${automationRuns.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(automationRuns.createdAt), desc(automationRuns.id))
        .limit(page + 1);
      const shown = rows.slice(0, page);
      // 07.17 (D-10): how many conversations each fan-out run opened, one grouped read over the page (null otherwise).
      const opened = new Map<string, number>();
      // WR-02: of those, the items waiting for a free session or the bot's next day.
      const waiting = new Map<string, number>();
      if (row.fanOutEnabled && shown.length > 0) {
        const counts = await tx
          .select({
            runId: automationConversations.runId,
            n: count(),
            waiting: sql<number>`count(*) filter (where ${automationConversations.status} = 'waiting')`,
          })
          .from(automationConversations)
          .where(
            inArray(
              automationConversations.runId,
              shown.map((r) => r.run.id),
            ),
          )
          .groupBy(automationConversations.runId);
        for (const c of counts) {
          opened.set(c.runId, Number(c.n));
          waiting.set(c.runId, Number(c.waiting));
        }
      }
      return {
        runs: shown.map(
          ({ run, anchorConversationId, anchorThreadId }): AutomationRun => ({
            id: run.id,
            trigger: run.trigger,
            status: run.status,
            reason: (run.reason as AutomationRunReason | null) ?? null,
            scheduledFor: iso(run.scheduledFor),
            createdAt: new Date(run.createdAt).toISOString(),
            answeredAt: iso(run.answeredAt),
            tainted: run.tainted,
            opened: row.fanOutEnabled ? (opened.get(run.id) ?? 0) : null,
            waiting: row.fanOutEnabled ? (waiting.get(run.id) ?? 0) : null,
            anchor:
              run.anchorMessageId && anchorConversationId
                ? {
                    conversationId: anchorConversationId,
                    messageId: run.anchorMessageId,
                    threadRootId: anchorThreadId ?? run.anchorMessageId,
                  }
                : null,
          }),
        ),
        nextCursor: rows.length > page ? (shown[shown.length - 1]?.run.id ?? null) : null,
      };
    },

    async options(tx, actor) {
      const create = await canCreate(perms, tx, actor);
      const webhook = create && (await canWebhook(perms, tx, actor));
      const caps = await loadCaps(tx);
      const bots = create ? await usableBots(tx, perms, actor.userId) : [];
      const policy = await loadPolicy(tx);
      return {
        canCreate: create,
        canWebhook: webhook,
        bots: bots.map(({ row: _row, ...b }) => b),
        caps: {
          maxAutomationsPerUser: caps.maxAutomationsPerUser,
          used: await ownCount(tx, actor.userId),
          minScheduleMinutes: caps.minScheduleMinutes,
          maxInboundPerHour: caps.maxInboundPerHour,
          maxRunsPerDayCap: caps.maxRunsPerDayCap,
        },
        botDailyLimit: Object.fromEntries(
          bots.map((b) => [b.id, effectiveDailyLimit(b.row.scope, readCapabilities(b.row), policy)]),
        ),
        // 07.24 (D-24): the form shows the Model field only when the spike proved the switch.
        modelPerAutomation: MODEL_PER_AUTOMATION_ENABLED,
      };
    },

    async targetOptions(tx, actor, agentId) {
      if (!(await canCreate(perms, tx, actor))) throw notAllowed();
      const bot = (await usableBots(tx, perms, actor.userId)).find((b) => b.id === agentId);
      if (!bot) throw new HttpError(404, "not_found", "Bot not found");
      const ids = await access.readableIds(tx, actor.userId, { kinds: ["channel"] });
      if (ids.length === 0) return { conversations: [] };
      const convs = await tx
        .select()
        .from(conversations)
        .where(inArray(conversations.id, ids))
        .orderBy(asc(conversations.name), asc(conversations.id));
      const boardIds = convs.filter((c) => c.layout === "board").map((c) => c.id);
      // 07.24-30 (D-17): each board's template date fields, for "N days before a date".
      const dateFields = await boardDateFields(tx, boardIds);
      // A personal bot delivers only to its owner's DM (P-08); a board its owner reads is offered only as a date
      // source (D-34): live boards with date fields, never disabled (nothing is posted there), no columns.
      if (bot.personal) {
        return {
          conversations: convs
            .filter(
              (c) => c.layout === "board" && c.archivedAt === null && (dateFields.get(c.id)?.length ?? 0) > 0,
            )
            .map((c) => ({
              conversationId: c.id,
              name: c.name ?? "",
              layout: c.layout,
              disabledReason: null,
              columns: [],
              dateFields: dateFields.get(c.id) ?? [],
            })),
        };
      }
      const columns =
        boardIds.length === 0
          ? []
          : await tx
              .select({
                id: boardColumns.id,
                conversationId: boardColumns.conversationId,
                name: boardColumns.name,
                category: boardColumns.category,
              })
              .from(boardColumns)
              .where(inArray(boardColumns.conversationId, boardIds))
              .orderBy(sql`${boardColumns.rank} collate "C"`, asc(boardColumns.id));
      const out: AutomationTargetOptions["conversations"] = [];
      for (const conv of convs) {
        out.push({
          conversationId: conv.id,
          name: conv.name ?? "",
          layout: conv.layout,
          disabledReason: await decideConversation(tx, perms, { agentId, userId: actor.userId, conv }),
          columns: columns
            .filter((c) => c.conversationId === conv.id)
            .map(({ id, name, category }) => ({ id, name, category })),
          ...((dateFields.get(conv.id)?.length ?? 0) > 0 ? { dateFields: dateFields.get(conv.id) } : {}),
        });
      }
      return { conversations: out };
    },
  };
  return service;
}
