import {
  type AgentCardField,
  type AgentChannelAutomationPropose,
  type AgentChannelAutomationProposeResponse,
  type AppReviewSettings,
  type ApprovalHeadline,
  AUTOMATION_LIMITS,
  type AutomationAppReview,
  type AutomationDraftView,
  type AutomationSchedule,
  type AutomationTarget,
  type AutomationTargetView,
  type AutomationWatch,
  backgroundText,
  type CreateAutomationRequest,
  type CronSchedule,
  FAN_OUT_LIMITS,
  followUpEveryMinutes,
  isCronSchedule,
  isKnownTimeZone,
  isPrivateBotChat,
  onceInstant,
  REMINDER_CAP_PER_BOT,
  REMINDER_NOTE_MAX,
  REMINDER_TOOL_SENTENCES,
  ROUTINE_TEMPLATES,
  scheduleSummary,
  scheduleTimeCheck,
  watchWords,
} from "@ocw/contracts";
import {
  agents,
  type agentTurns,
  approvalRequests,
  automationDrafts,
  conversationMembers,
  conversations,
  messages,
  orgMembers,
  routineBindings,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError } from "../../lib/errors";
import {
  type ApplyResult,
  type ApprovalKind,
  type ApprovalRow,
  type ApprovalService,
  type HashAtom,
  wholeOnCard,
} from "../approval";
import { createConversationAccess } from "../chat";
import { loadPersonalLink, personalAccess } from "../messaging/personal-state";
import type { PermissionService } from "../organization";
import { canCreate, decideTarget, dmTargetLabel, type TargetCode } from "./access";
import type { AppReviewPort } from "./app-review";
import {
  automationReviewBinding,
  type ReviewAutomation,
  type ReviewOrigin,
  registerAutomationReviewView,
  reviewAutomationSource,
} from "./growth-drafts";
import { routineSlotFree } from "./routines";
import { firstRunAt, storedSchedule, validateSchedule } from "./schedule";
import type { AutomationService } from "./service";
import { boardDateFields } from "./targets";
import { nextFire, watchPlan, watchRunsPerDay } from "./watch-clock";

/**
 * Natural-language automations (07.6-12; AUTO-03, D-02, D-03, D-07, UI-SPEC Surface 5 and R5). A bot proposes with
 * `ocw_automation_propose`; the API stores the proposal as an `automation_drafts` row, requests the `automation.create`
 * approval for the person of the turn and posts its platform-owned `automation` card. Nothing runs until that person
 * confirms: Create automation applies the stored draft through `service.create` as them (the same caps, minimum
 * interval and target rules as the editor), Discard denies it, and Edit opens the editor, whose save
 * (`POST /automations {…, fromApprovalId}`) creates the person's own version and closes the proposal as applied with
 * `edited` ("Created with changes"). Only schedules, only this conversation (or its thread) or the person's DM: a
 * proposal never creates a webhook or a mailbox, and a tainted turn never gets here (the route refuses it first).
 * Phase 07.23 (D-03, D-16): a personal agent proposes from any of its owner's private chats with it (the DM or an agent
 * chat) exactly as from the DM; the draft's `dm` target becomes "a new chat each run" when it is created (the create
 * default for a personal agent's DM target), and the card says so ("Your chats with {Agent}").
 *
 * Hash tuple (ADR-0023): `[draft.id, agent_id, run_as_user_id, schedule_cron, time_zone, target_kind, conversation_id,
 * thread_root_message_id, sha256Hex(instructions), max_runs_per_day]`, read from the stored draft only. Phase 07.24
 * (D-16, D-19): a draft that is not a 07.6 one (a reminder, a once or "N days before a date" schedule, an end date) adds
 * `[schedule_kind, run_once_at, ends_on, board_date_field, board_date_offset_days, action_kind, sha256Hex(reminder_note)]`,
 * so a 07.6 proposal pending across the upgrade keeps its hash. ADR-0157: a watch adds its settings, so what the person
 * accepts is also how often it may interrupt them.
 * `canDecide`: the decider is the draft's run-as person (who is also the request's human), still holds
 * `automation.create`, and the target still passes `decideTarget` for them and the bot.
 */

export const AUTOMATION_CREATE_KIND = "automation.create";
const RESOURCE_TYPE = "automation_draft";
const TTL_MS = 24 * 3_600_000;
const GONE_TITLE = "This proposal is no longer available";
const FIELD_MAX = 500;

type DraftRow = typeof automationDrafts.$inferSelect;
/** The delivered turn a proposal comes from (`agent_turns`): its bot, its human, where and in reply to what. */
export type ProposingTurn = Pick<
  typeof agentTurns.$inferSelect,
  "eventId" | "agentId" | "userId" | "conversationId" | "messageId"
>;

/**
 * What a proposal carries: `ocw_automation_propose`'s body, or (07.24, D-16, D-19; the reminder tools of plan 07.24-31)
 * the same with its action (`agent_turn` by default, or `reminder`: a note and no instructions), and the board of a
 * "N days before a date" schedule. Every schedule kind is proposable: cron (with its end date), once and board date.
 */
export type AutomationProposeInput = Omit<AgentChannelAutomationPropose, "instructions"> & {
  /** Required for an agent turn; empty (or absent) for a reminder. */
  instructions?: string | undefined;
  action?: "agent_turn" | "reminder" | undefined;
  /** A reminder's note (plain text, at most `REMINDER_NOTE_MAX`). */
  note?: string | undefined;
  /** ADR-0186: the review of a mini app, from `ocw_apps`. */
  appReview?: AppReviewSettings | undefined;
  /** The board channel of a `board_date` schedule, and only then. */
  boardId?: string | undefined;
};

export interface AutomationProposals {
  /** Only memory-growth hands this method a persisted proof. No cell DTO accepts this origin. */
  proposeReview(
    tx: Tx,
    p: ReviewAutomation,
  ): Promise<{ approvalId: string; draftId: string; messageId: string } | null>;
  /**
   * Proposes an automation for the turn's human, inside a transaction opened as that human, after the route found the
   * live turn and claimed the call as side-effecting (so a tainted turn never gets here). Every refusal is an answer
   * with a code and the model-facing sentence (UI-SPEC), stores and posts nothing, and is audited.
   */
  propose(
    tx: Tx,
    p: { turn: ProposingTurn; input: AutomationProposeInput },
  ): Promise<AgentChannelAutomationProposeResponse>;
}

/** The refusal codes of a proposal (the route answers them with the REST create's statuses). */
export type ProposalRefusal =
  | "not_allowed"
  | "target_refused"
  | "agent_unavailable"
  | "invalid_cron"
  | "invalid_time_zone"
  | "schedule_too_frequent"
  | "runs_per_day"
  | "automation_cap"
  | "routine_exists"
  // 07.24 (D-16, D-23, D-13, D-14): reminders are personal agents' only, one-offs have their own cap and time limits.
  | "reminder_not_allowed"
  | "reminder_cap"
  | "once_too_soon"
  | "once_too_far"
  | "ends_before_first_run"
  // 07.24-30 (D-17): "N days before a date" needs a board the person reads and one of its template date fields.
  | "board_not_readable"
  | "board_date_field_unknown"
  // Phase 34 (D-04): a WhatsApp follow-up only from the member's own personal agent, in a private chat with them, with
  // personal WhatsApp allowed for them and linked.
  | "follow_up_not_personal"
  | "follow_up_unavailable"
  // ADR-0157: a watch is a personal agent's repeating schedule, and some check or summary must be able to run.
  | "watch_not_allowed"
  | "watch_never_runs"
  | "app_review_not_allowed"
  | "app_review_exists";

/** The model-facing sentences (UI-SPEC § Copy › Natural-language card, model-facing tool results). */
export const proposalSentences = {
  proposed: (name: string, person: string) =>
    `I posted a card proposing “${name}”. ${person} has to confirm it. Tell them in one short sentence, without repeating the details.`,
  watchProposed: (name: string, person: string) =>
    `I posted a card for the watch “${name}”. It starts when ${person} confirms it. Tell them in one or two sentences what you will look at, in which accounts and when.`,
  watchNotAllowed: (person: string) =>
    `Only a personal agent can watch its owner's services, on a repeating schedule. Tell ${person} to ask their own agent.`,
  watchNoSource:
    "A watch takes no source: propose the WhatsApp follow-up and the watch as two separate automations.",
  watchNeverRuns: (person: string) => `Those quiet hours cover every check. Ask ${person} for other hours.`,
  tainted: (person: string) =>
    `I can't propose an automation after reading outside content in this turn. Tell ${person} to ask again in a new message.`,
  schedule: (person: string, minMinutes: number) =>
    `That schedule isn't valid or runs more often than every ${minMinutes} minutes. Ask ${person} for a simpler schedule.`,
  cap: (person: string, max: number) =>
    `${person} already has ${max} automations. Ask them to delete one first.`,
  target: (person: string) =>
    `You can't deliver to that conversation. Propose this conversation or a DM with ${person} instead.`,
  notAllowed: (person: string) =>
    `${person} isn't allowed to create automations. Tell them an admin can change that.`,
  unavailable: (person: string, bot: string) =>
    `${person} can't use ${bot} for automations. Tell them to pick another bot in Bots › Automations.`,
  watchTooOften: (max: number) =>
    `You have ${max} turns a day at most and every check uses one. Propose it less often, or in fewer hours.`,
  runsPerDay: (person: string, max: number) =>
    `This workspace allows at most ${max} runs a day. Ask ${person} whether ${max} or fewer is enough.`,
  followUpNotPersonal: (person: string) =>
    `Only ${person}'s own personal agent can set a WhatsApp follow-up, in a private chat with them.`,
  followUpUnavailable: (person: string) =>
    `${person} has no WhatsApp linked that you can read. Tell them to link it first in their WhatsApp settings.`,
} as const;

/** Phase 34 (D-04, UI-SPEC § 5): the follow-up card lines, in the conversation's language. */
const FOLLOW_UP_WORDS = {
  es: {
    reads: "Lee",
    source: "tus chats de WhatsApp permitidos",
    every: (n: number) => `Cada ${n} min`,
    target: (bot: string) => `Un chat nuevo con ${bot} por cada mensaje que encaje`,
  },
  en: {
    reads: "Reads",
    source: "your allowed WhatsApp chats",
    every: (n: number) => `Every ${n} min`,
    target: (bot: string) => `A new chat with ${bot} for each matching message`,
  },
} as const;

/** The link states a follow-up can be proposed on: paired once and not disconnected. */
const FOLLOW_UP_LINK_STATES: ReadonlySet<string> = new Set(["syncing", "connected", "paused", "attention"]);

// ---------------------------------------------------------------- reading a draft

async function loadDraft(tx: Tx, id: string): Promise<DraftRow | null> {
  const [d] = await tx.select().from(automationDrafts).where(eq(automationDrafts.id, id)).limit(1);
  return d ?? null;
}

/** The request form of a stored draft's target (a board only for "N days before a date", D-27: no column). */
function draftTarget(d: DraftRow): AutomationTarget {
  if (d.targetKind === "dm") return { kind: "dm" };
  if (d.targetKind === "board") return { kind: "board", conversationId: d.conversationId as string };
  if (d.targetKind === "thread") {
    return {
      kind: "thread",
      conversationId: d.conversationId as string,
      threadRootMessageId: d.threadRootMessageId as string,
    };
  }
  return { kind: "channel", conversationId: d.conversationId as string };
}

/**
 * A draft's schedule, every kind (07.24, D-13, D-14, D-17): a once rendered back to its local wall time, a board-date
 * trigger from its daily time, an end date kept. A repeating one keeps the 07.6 request form (`{cron, timeZone}`, plus
 * its end date), which the editor's `?draft=` prefill reads. The database checks guarantee each kind's columns.
 */
export function draftSchedule(d: DraftRow): AutomationSchedule {
  const s = storedSchedule({ ...d, triggerKind: "schedule" });
  if (!s) throw new Error("automation draft without its schedule columns");
  if (!isCronSchedule(s)) return s;
  return { cron: s.cron, timeZone: s.timeZone, ...(s.endsOn !== undefined ? { endsOn: s.endsOn } : {}) };
}

/** The create request a confirmed draft becomes: exactly the stored proposal (its action and note), always a schedule. */
export function draftToRequest(d: DraftRow): CreateAutomationRequest {
  const reminder = d.actionKind === "reminder";
  return {
    name: d.name,
    agentId: d.agentId,
    instructions: reminder ? "" : d.instructions,
    ...(reminder
      ? { actionKind: "reminder" as const, ...(d.reminderNote ? { reminderNote: d.reminderNote } : {}) }
      : {}),
    trigger: { kind: "schedule", schedule: draftSchedule(d) },
    target: draftTarget(d),
    ...(d.routineTemplate ? { dmDelivery: "new_chat" as const } : {}),
    // Phase 34 (D-04): a follow-up is applied exactly as one: a new chat per matching message, fan-out on.
    ...(d.sourceKind
      ? {
          source: d.sourceKind,
          dmDelivery: "new_chat" as const,
          fanOut: {
            enabled: true,
            perRun: FAN_OUT_LIMITS.perRunDefault,
            perDay: FAN_OUT_LIMITS.perDayDefault,
          },
        }
      : {}),
    ...(d.watch ? { watch: d.watch } : {}),
    ...(d.appReview ? { appReview: d.appReview, dmDelivery: "new_chat" as const } : {}),
    maxRunsPerDay: d.maxRunsPerDay,
  };
}

interface DraftWords {
  bot: string;
  person: string;
  /** `#sales`, `This thread`, `Your DM with Scout` (the card's words). */
  deliverTo: string;
  /** The editor's target label (`#sales`, `Thread in #sales`, `Your DM with Scout`). */
  targetLabel: string;
  when: string;
  firstRun: string | null;
  /** ADR-0186: of a review. */
  appReview: AutomationAppReview | null;
}

/** ADR-0186: what a review reads, where it looks and when it speaks. */
function reviewFields(r: AutomationAppReview): AgentCardField[] {
  return [
    { label: "Reads", value: `New entries of ${r.appName}` },
    {
      label: "Investigates in",
      value: `${r.projectName}. It reads the project and changes nothing. Up to ${r.perNight} things each time.`,
    },
    {
      label: "Tells you",
      value: `From ${r.tellAt}, only if there is something. Work starts when you press Start.`,
    },
  ];
}

/** ADR-0157: what a watch's card says about its rhythm. The checks count, so nobody is surprised by what they use. */
function watchFields(s: AutomationSchedule, watch: AutomationWatch): AgentCardField[] {
  if (!isCronSchedule(s)) return [];
  const checks = watchRunsPerDay(s, watch, new Date());
  return [
    { label: "Alerts", value: watchWords(watch) },
    { label: "Checks", value: `Up to ${checks} a day. It only reads, and stays quiet when nothing matters.` },
  ];
}

const plural = (n: number) => `Up to ${n} ${n === 1 ? "run" : "runs"} a day`;

/** `Fri, Oct 9, 5:00 PM` in `timeZone`. */
function instantWords(at: Date, timeZone: string): string | null {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(at);
  } catch {
    return null;
  }
}

/** The repeating grid of a cron or board-date schedule (a board-date trigger fires daily at its time). */
function gridOf(s: Exclude<AutomationSchedule, { kind: "once" }>): CronSchedule {
  if (s.kind !== "board_date") return { cron: s.cron, timeZone: s.timeZone };
  const [hour, minute] = s.time.split(":").map(Number) as [number, number];
  return { cron: `${minute} ${hour} * * *`, timeZone: s.timeZone };
}

/** `Dec 31, 2026`: a local day (`YYYY-MM-DD`) as the card reads it. */
function dayWords(day: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(`${day}T12:00:00Z`));
}

/**
 * When a draft runs, in words (UI-SPEC § 7): the 07.6 sentence for a repeating schedule, "Once on …" for a once, "N days
 * before «field» at HH:mm" for a board date; then the zone and, when set, the end date. The first run, for the grids.
 */
export function scheduleWords(s: AutomationSchedule): { when: string; firstRun: string | null } {
  if (s.kind === "once") {
    const at = instantWords(onceInstant(s.runAt, s.timeZone), s.timeZone) ?? s.runAt.replace("T", " ");
    return { when: `Once on ${at} · ${s.timeZone}`, firstRun: null };
  }
  const grid = gridOf(s);
  const until = s.endsOn !== undefined ? ` · until ${dayWords(s.endsOn)}` : "";
  let first: string | null = null;
  try {
    first = instantWords(firstRunAt(grid), s.timeZone);
  } catch {
    first = null;
  }
  if (s.kind === "board_date") {
    const before =
      s.offsetDays === 0
        ? `On «${s.fieldKey}»`
        : `${s.offsetDays} ${s.offsetDays === 1 ? "day" : "days"} before «${s.fieldKey}»`;
    return { when: `${before} at ${s.time} · ${s.timeZone}${until}`, firstRun: first };
  }
  return { when: `${scheduleSummary(s.cron)} · ${s.timeZone}${until}`, firstRun: first };
}

type Names = Pick<AppReviewPort, "names">;

async function wordsOf(tx: Tx, d: DraftRow, reviews: Names): Promise<DraftWords> {
  const [bot] = await tx
    .select({ name: agents.name, scope: agents.scope })
    .from(agents)
    .where(eq(agents.id, d.agentId))
    .limit(1);
  const [person] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, d.runAsUserId))
    .limit(1);
  const botName = bot?.name ?? "Deleted bot";
  const reminder = d.actionKind === "reminder";
  let channel = "deleted conversation";
  if (d.conversationId) {
    const [c] = await tx
      .select({ name: conversations.name })
      .from(conversations)
      .where(eq(conversations.id, d.conversationId))
      .limit(1);
    if (c?.name) channel = c.name;
  }
  // A draft has no delivery choice: confirmed as proposed, a personal agent's DM target opens a chat each run (the
  // create default); the editor shows and keeps the person's own choice.
  const dm = dmTargetLabel({
    personal: bot?.scope === "personal",
    dmDelivery: "new_chat",
    bot: botName,
    whose: null,
  });
  const schedule = draftSchedule(d);
  const words = scheduleWords(schedule);
  if (d.watch) {
    const next = nextFire(schedule, d.watch, new Date());
    words.firstRun = next && d.timeZone ? instantWords(next, d.timeZone) : null;
  }
  let deliverTo: string;
  let targetLabel: string;
  // Phase 34 (D-04, UI-SPEC § 5): a follow-up's schedule and target in the conversation's words.
  const followUp = d.sourceKind ? FOLLOW_UP_WORDS[d.sourceLanguage ?? "en"] : null;
  const every = d.scheduleCron ? followUpEveryMinutes(d.scheduleCron) : null;
  if (followUp && every !== null) {
    words.when = `${followUp.every(every)} · ${d.timeZone}`;
    words.firstRun = null;
  }
  if (followUp) {
    deliverTo = followUp.target(botName);
    targetLabel = deliverTo;
  } else if (d.targetKind === "dm") {
    // 07.24 (D-16): a reminder lands in its owner's Notices, never in a chat.
    deliverTo = reminder ? "Your Notices" : d.watch || d.appReview ? `One chat with ${botName}` : dm;
    targetLabel = deliverTo;
  } else if (d.targetKind === "thread") {
    deliverTo = "This thread";
    targetLabel = `Thread in #${channel}`;
  } else if (d.targetKind === "board") {
    deliverTo = `${channel} board`;
    targetLabel = deliverTo;
  } else {
    deliverTo = `#${channel}`;
    targetLabel = deliverTo;
  }
  return {
    bot: botName,
    person: person?.name ?? "Former member",
    deliverTo,
    targetLabel,
    when: words.when,
    firstRun: words.firstRun,
    appReview: d.appReview && { ...d.appReview, ...(await reviews.names(tx, d.appReview)) },
  };
}

const clip = (v: string, max = FIELD_MAX) => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

/**
 * The card's and the review's fields. A 07.6 draft reads exactly as before; a once has no daily limit or first run (its
 * When says it), and a reminder (D-16) shows its note instead of instructions.
 */
function fieldsOf(d: DraftRow, w: DraftWords): AgentCardField[] {
  const reminder = d.actionKind === "reminder";
  const note = d.reminderNote?.trim() ?? "";
  const followUp = d.sourceKind ? FOLLOW_UP_WORDS[d.sourceLanguage ?? "en"] : null;
  return [
    { label: "Bot", value: clip(w.bot) },
    ...(followUp ? [{ label: followUp.reads, value: followUp.source }] : []),
    ...(d.routineTemplate
      ? [
          {
            label: "Routine",
            value: ROUTINE_TEMPLATES.find((t) => t.id === d.routineTemplate)?.name ?? "Private routine",
          },
          { label: "Scope", value: "Your current sources. A new private chat each run. No extra tools." },
        ]
      : []),
    { label: "When", value: clip(w.when) },
    { label: "Deliver to", value: clip(w.deliverTo) },
    { label: "Runs as", value: clip(w.person) },
    ...(d.watch
      ? watchFields(draftSchedule(d), d.watch)
      : w.appReview
        ? reviewFields(w.appReview)
        : reminder || d.scheduleKind === "once"
          ? []
          : [{ label: "Limit", value: plural(d.maxRunsPerDay) }]),
    ...(w.firstRun ? [{ label: "First run", value: w.firstRun }] : []),
    ...(reminder
      ? note === ""
        ? []
        : [{ label: "Note", value: clip(note) }]
      : [{ label: "Instructions", value: clip(d.instructions) }]),
  ];
}

const titleOf = (d: Pick<DraftRow, "name" | "actionKind">) =>
  d.actionKind === "reminder" ? `Create reminder “${d.name}”` : `Create “${d.name}”`;

/**
 * The draft's state as the approval decides it: the request is the one truth (a discard or an expiry never writes the
 * draft; only creating it does).
 */
function draftStatus(d: DraftRow, row: ApprovalRow): DraftRow["status"] {
  if (d.status !== "pending") return d.status;
  if (row.status === "denied") return "discarded";
  if (row.status === "pending" && new Date(row.expiresAt).getTime() <= Date.now()) return "expired";
  return "pending";
}

/** The automations route of an applied proposal ("Open automation"). */
const automationRoute = (automationId: string) => `/bots/automations?edit=${automationId}`;

/**
 * Marks a proposal's draft applied with the automation it became (in the transaction that created it). `edited`: the
 * person saved it from the editor with their own changes (R5). Only a pending draft changes.
 */
export async function closeDraft(
  tx: Tx,
  p: { draftId: string; automationId: string; edited: boolean },
): Promise<void> {
  const [closed] = await tx
    .update(automationDrafts)
    .set({ status: "applied", automationId: p.automationId, edited: p.edited, updatedAt: sql`now()` })
    .where(and(eq(automationDrafts.id, p.draftId), eq(automationDrafts.status, "pending")))
    .returning({ id: automationDrafts.id });
  if (!closed) throw conflict("This proposal was already closed", "approval_already_decided");
}

// ---------------------------------------------------------------- the approval kind

/** What `apply` reports when `service.create` refuses the stored draft (the card says it in words). */
function applyCode(code: string): string {
  switch (code) {
    case "agent_not_member":
    case "personal_bot_target":
    case "target_not_postable":
      return "target_not_postable";
    case "invalid_cron":
    case "invalid_time_zone":
    case "schedule_too_frequent":
      return "schedule_too_frequent";
    case "bad_request":
      return "runs_per_day";
    default:
      return code;
  }
}

const reviewAtoms = (r: AppReviewSettings) => [
  r.appId,
  r.collection,
  r.projectId,
  r.tellAt,
  r.perNight,
  r.runtime,
];

/**
 * The `automation.create` hash tuple of a draft (see the file comment). `binding`: the memory-growth review a suggested
 * draft came from, null for every other draft.
 */
export function draftHashTuple(d: DraftRow, binding: { runId: string; digest: string } | null): HashAtom[] {
  const tuple: HashAtom[] = [
    d.id,
    d.agentId,
    d.runAsUserId,
    d.scheduleCron,
    d.timeZone,
    d.targetKind,
    d.conversationId,
    d.threadRootMessageId,
    sha256Hex(d.instructions),
    d.maxRunsPerDay,
  ];
  // Phase 34 (D-04): a follow-up binds its source and its card's language (no draft before 34-13 has either).
  if (d.sourceKind) tuple.push("follow_up.v1", d.sourceKind, d.sourceLanguage);
  if (d.growthSuggestionId && binding)
    tuple.push("memory-growth-v1", d.growthSuggestionId, binding.runId, binding.digest, sha256Hex(d.name));
  if (d.routineTemplate)
    tuple.push(
      "routine.v1",
      d.routineTemplate,
      sha256Hex(d.name),
      "owner_access",
      "new_chat",
      "bot_model",
      "no_preapprovals",
    );
  if (d.watch)
    tuple.push(
      "watch.v1",
      d.watch.quiet?.from ?? null,
      d.watch.quiet?.to ?? null,
      d.watch.alertsPerDay,
      d.watch.summaryAt,
    );
  if (d.appReview) tuple.push("app_review.v1", ...reviewAtoms(d.appReview));
  // A 07.6 draft (a repeating agent turn without an end date) keeps its tuple; any 07.24 field extends it.
  if (d.actionKind === "agent_turn" && d.scheduleKind === "cron" && d.endsOn === null) return tuple;
  return [
    ...tuple,
    d.scheduleKind,
    d.runOnceAt === null ? null : new Date(d.runOnceAt).toISOString(),
    d.endsOn,
    d.boardDateField,
    d.boardDateOffsetDays,
    d.actionKind,
    d.reminderNote === null ? null : sha256Hex(d.reminderNote),
  ];
}

/**
 * ADR-0150: everything a draft does, every field `draftHashTuple` binds except the proposal's identity (its own id, and
 * the memory-growth suggestion whose drafts are never twins), so the same action proposed twice is equal and two
 * follow-ups that differ only in their source or their card's language are not. `approval-kind.test.ts` pins the two.
 */
export function draftAction(d: DraftRow): unknown[] {
  const { name, instructions, reminderNote, actionKind, maxRunsPerDay, routineTemplate } = d;
  const { scheduleKind, scheduleCron, timeZone, runOnceAt, endsOn, boardDateField, boardDateOffsetDays } = d;
  const when = [scheduleKind, scheduleCron, timeZone, runOnceAt, endsOn, boardDateField, boardDateOffsetDays];
  const where = [d.targetKind, d.conversationId, d.threadRootMessageId];
  return [
    name,
    instructions,
    reminderNote,
    actionKind,
    maxRunsPerDay,
    routineTemplate,
    when,
    where,
    d.watch,
    d.appReview && reviewAtoms(d.appReview),
    [d.agentId, d.runAsUserId],
    [d.sourceKind, d.sourceLanguage],
  ];
}

/**
 * `automation.create` (`server_apply`, 24 h): see the file comment for the hash tuple and the decider rule. `apply` creates
 * the automation as the decider (who is the run-as person) through `service.create`; a refusal there (the cap reached,
 * the target gone, the bot gone, the schedule now too frequent) fails the request with that code and creates nothing.
 */
export function automationCreateKind(deps: {
  core: Core;
  perms: PermissionService;
  service: AutomationService;
  appReview: Names;
}): ApprovalKind {
  const { core, perms, service, appReview } = deps;
  async function visibleDraft(tx: Tx, row: ApprovalRow, lock = false) {
    const draft = await loadDraft(tx, row.resourceId);
    if (!draft?.growthSuggestionId) return draft;
    return (await automationReviewBinding(tx, core, draft, row, lock)) ? draft : null;
  }
  /** The decider rule, also who may see the request besides its human. */
  async function mayDecide(tx: Tx, userId: string, d: DraftRow, row: ApprovalRow): Promise<boolean> {
    if (userId !== d.runAsUserId || userId !== row.requestedForUserId) return false;
    if (!(await canCreate(perms, tx, { userId }))) return false;
    return (
      await decideTarget(tx, perms, {
        agentId: d.agentId,
        userId,
        target: draftTarget(d),
        boardDateSource: d.scheduleKind === "board_date",
      })
    ).ok;
  }
  return {
    kind: AUTOMATION_CREATE_KIND,
    mode: "server_apply",
    resourceType: RESOURCE_TYPE,
    ttlMs: TTL_MS,

    async sameAction(tx, row) {
      const d = await visibleDraft(tx, row);
      if (!d || d.growthSuggestionId) return [row.id];
      return draftAction(d);
    },
    async hashInput(tx, row) {
      const d = await visibleDraft(tx, row);
      if (!d) throw conflict(GONE_TITLE, "proposal_gone");
      if (!d.growthSuggestionId) return draftHashTuple(d, null);
      const binding = await automationReviewBinding(tx, core, d, row);
      if (!binding) throw conflict(GONE_TITLE, "proposal_gone");
      return draftHashTuple(d, binding);
    },

    async canDecide(tx, deciderUserId, row) {
      const d = await visibleDraft(tx, row);
      return d ? mayDecide(tx, deciderUserId, d, row) : false;
    },

    async audience(tx, row) {
      const d = await loadDraft(tx, row.resourceId);
      return d ? [d.runAsUserId] : [];
    },

    async gone(tx, row) {
      if (await core.growthGuard?.closed(tx, row.id)) return "memory_review_closed";
      const d = await loadDraft(tx, row.resourceId);
      if (!d) return "proposal_gone";
      const [bot] = await tx
        .select({ deletedAt: agents.deletedAt })
        .from(agents)
        .where(eq(agents.id, d.agentId))
        .limit(1);
      return !bot || bot.deletedAt !== null ? "bot_deleted" : null;
    },

    async view(tx, row) {
      const d = await visibleDraft(tx, row);
      if (!d) return { type: "fields", title: GONE_TITLE, fields: [] };
      const w = await wordsOf(tx, d, appReview);
      const target = { ...draftTarget(d), label: w.targetLabel } as AutomationTargetView;
      const view: AutomationDraftView = {
        type: "automation_draft",
        title: titleOf(d),
        fields: fieldsOf(d, w),
        draft: {
          name: d.name,
          agent: { id: d.agentId, displayName: w.bot.slice(0, 200) },
          runAs: { id: d.runAsUserId, displayName: w.person.slice(0, 200) },
          instructions: d.instructions,
          schedule: draftSchedule(d),
          // 07.24 (D-16, D-19): the action and the note (a 07.6 draft has neither).
          ...(d.actionKind === "reminder"
            ? { actionKind: "reminder" as const, reminderNote: d.reminderNote }
            : {}),
          target,
          ...(d.watch ? { watch: d.watch } : {}),
          ...(w.appReview ? { appReview: w.appReview } : {}),
          maxRunsPerDay: d.maxRunsPerDay,
          status: draftStatus(d, row),
          automationId: d.automationId,
          edited: d.edited,
        },
      };
      return view;
    },

    async headline(tx, row): Promise<ApprovalHeadline> {
      const d = await visibleDraft(tx, row);
      if (!d) return { title: GONE_TITLE, context: null, requester: "", tags: [] };
      const w = await wordsOf(tx, d, appReview);
      return {
        title: titleOf(d).slice(0, 200),
        context: `${w.when} · ${w.targetLabel}`.slice(0, 120),
        requester: `${w.bot} for ${w.person}`.slice(0, 200),
        tags: [],
        agent: { id: d.agentId, displayName: w.bot.slice(0, 200) },
      };
    },

    async link(tx, row) {
      const d = await visibleDraft(tx, row);
      if (!d) return { display: "review_only" };
      return {
        display: "exact",
        resultRoute: row.status === "applied" && d?.automationId ? automationRoute(d.automationId) : null,
        edited: d?.edited ?? false,
      };
    },

    // ADR-0150: the chat card cuts long instructions.
    async answerable(tx, row, { outside }) {
      const d = await visibleDraft(tx, row);
      return !!d && (!outside || wholeOnCard(d.instructions ?? ""));
    },

    async card(tx, row) {
      const d = await visibleDraft(tx, row);
      if (!d) throw conflict(GONE_TITLE, "proposal_gone");
      if (d.growthSuggestionId)
        return {
          cardKind: "automation",
          card: {
            kind: "automation",
            title: "Automation suggestion",
            summary: "Review a suggested schedule. Nothing runs until you confirm.",
            fields: [],
            status: "pending",
            actions: [{ kind: "open", label: "Edit", target: `/bots/automations?draft=${row.id}` }],
          },
          labels: { approve: "Create automation", deny: "Discard", open: "Edit" },
        };
      const w = await wordsOf(tx, d, appReview);
      const reminder = d.actionKind === "reminder";
      return {
        cardKind: "automation",
        card: {
          kind: "automation",
          title: titleOf(d),
          fields: fieldsOf(d, w),
          status: "pending",
          actions: [{ kind: "open", label: "Edit", target: `/bots/automations?draft=${row.id}` }],
          // UI-SPEC: the screen-reader summary (also the message body search and notifications read).
          summary: clip(
            `${w.bot} proposes ${reminder ? "a reminder" : d.watch ? "a watch" : "an automation"} “${d.name}” for ${w.person}: ${w.when}, delivered to ${w.deliverTo}.`,
            2_000,
          ),
        },
        labels: {
          approve: reminder ? "Create reminder" : "Create automation",
          deny: "Discard",
          open: "Edit",
        },
      };
    },

    async isPrivate(tx, row) {
      return !!(await loadDraft(tx, row.resourceId))?.growthSuggestionId;
    },
    async settled(tx, row) {
      const d = await loadDraft(tx, row.resourceId);
      if (!d?.growthSuggestionId) return;
      if (row.status === "denied")
        await tx
          .update(automationDrafts)
          .set({ status: "discarded", updatedAt: sql`now()` })
          .where(and(eq(automationDrafts.id, d.id), eq(automationDrafts.status, "pending")));
      await core.growthGuard?.settle(
        tx,
        d.growthSuggestionId,
        row.id,
        row.status === "denied" ? "declined" : "stale",
      );
    },
    async apply(tx, row, ctx): Promise<ApplyResult> {
      const d = await visibleDraft(tx, row, true);
      if (d?.status !== "pending") return { ok: false, code: "proposal_gone" };
      // Defence in depth: `canDecide` already required the run-as person; the automation is theirs or nobody's (P-04).
      if (ctx.deciderUserId !== d.runAsUserId) return { ok: false, code: "not_allowed" };
      try {
        const created = await service.create(tx, { userId: ctx.deciderUserId }, draftToRequest(d), {
          fromApproval: { approvalId: row.id, edited: false },
        });
        await closeDraft(tx, { draftId: d.id, automationId: created.automation.id, edited: false });
        if (d.growthSuggestionId) await core.growthGuard?.settle(tx, d.growthSuggestionId, row.id, "applied");
        return { ok: true };
      } catch (err) {
        if (err instanceof HttpError) return { ok: false, code: applyCode(err.code) };
        throw err;
      }
    },
  };
}

// ---------------------------------------------------------------- proposing

/**
 * Registers `automation.create` on the approval service (once, from the module index) and returns the proposal entry
 * point the Agent Channel route calls.
 */
export function registerAutomationApprovalKind(
  approvals: ApprovalService,
  service: AutomationService,
  deps: { core: Core; perms: PermissionService; appReview: AppReviewPort },
): AutomationProposals {
  const kind = automationCreateKind({ ...deps, service });
  approvals.register(kind);
  registerAutomationReviewView(deps.core, kind);
  return {
    async proposeReview(tx, p) {
      const turn = await reviewAutomationSource(tx, deps.core, p);
      if (!turn) return null;
      const result = await proposeAutomation(
        tx,
        { ...deps, approvals, service },
        { turn, input: { ...p.draft, agentId: p.agentId } },
      );
      if (!result.ok) return null;
      const [row] = await tx
        .select({ messageId: approvalRequests.cardMessageId, draftId: approvalRequests.resourceId })
        .from(approvalRequests)
        .where(eq(approvalRequests.id, result.approvalId));
      return row?.messageId
        ? { approvalId: result.approvalId, draftId: row.draftId, messageId: row.messageId }
        : null;
    },
    propose: (tx, p) => proposeAutomation(tx, { ...deps, approvals, service }, p),
  };
}

/** The display name of a member ("Former member" once they left). */
async function personName(tx: Tx, userId: string): Promise<string> {
  const [m] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, userId))
    .limit(1);
  return m?.name ?? "Former member";
}

/**
 * The target of `here`: a top-level message in a channel → the channel; a message in a thread → that thread; the
 * person's own private chat with this bot (`isPrivateBotChat`: their DM, or one of their agent chats, 07.23 D-16) →
 * `dm`. Anything else (a group DM, a DM with other people, someone else's chat, an AI chat) cannot be proposed
 * (`target_refused`). `dm` is always the person's own chats with the bot (resolved per run).
 */
async function targetOfTurn(
  tx: Tx,
  turn: ProposingTurn,
  kind: AgentChannelAutomationPropose["target"]["kind"],
  asked: { threadId: string | null } | undefined,
): Promise<AutomationTarget | null> {
  if (kind === "dm") return { kind: "dm" };
  const [conv] = await tx
    .select({ id: conversations.id, kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, turn.conversationId))
    .limit(1);
  if (!conv) return null;
  if (conv.kind === "channel") {
    return asked?.threadId
      ? { kind: "thread", conversationId: conv.id, threadRootMessageId: asked.threadId }
      : { kind: "channel", conversationId: conv.id };
  }
  if (!isPrivateBotChat(conv.kind)) return null;
  const members = await tx
    .select({ kind: conversationMembers.memberKind, id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conv.id));
  const own =
    members.length === 2 &&
    members.some((m) => m.kind === "user" && m.id === turn.userId) &&
    members.some((m) => m.kind === "agent" && m.id === turn.agentId);
  return own ? { kind: "dm" } : null;
}

async function proposeAutomation(
  tx: Tx,
  deps: {
    core: Core;
    perms: PermissionService;
    approvals: ApprovalService;
    service: AutomationService;
    appReview: AppReviewPort;
  },
  p: { turn: ProposingTurn | ReviewOrigin; input: Omit<AutomationProposeInput, "eventId"> },
): Promise<AgentChannelAutomationProposeResponse> {
  const { core, perms, approvals, service } = deps;
  const { turn, input } = p;
  const human = turn.userId;
  const person = await personName(tx, human);
  const ids =
    turn.eventId === null
      ? { suggestionId: turn.suggestionId, targetKind: input.target.kind }
      : { eventId: turn.eventId, targetKind: input.target.kind };

  const refuse = async (
    code: ProposalRefusal,
    sentence: string,
  ): Promise<AgentChannelAutomationProposeResponse> => {
    // Ids and codes only: never the name, the instructions or the schedule.
    await core.audit.record(tx, {
      action: "automation.proposal_refused",
      resourceType: "agent",
      resourceId: turn.agentId,
      result: "denied",
      actorKind: "agent",
      actorId: turn.agentId,
      agentId: turn.agentId,
      userId: human,
      clientKind: "agent",
      metadata: { reason: code, ...ids },
    });
    return { ok: false, code, sentence: sentence.slice(0, 500) };
  };

  if (!(await canCreate(perms, tx, { userId: human }))) {
    return refuse("not_allowed", proposalSentences.notAllowed(person));
  }
  // 07.24 (D-16, D-19): a reminder is a note at a time for the owner of a personal agent (no instructions); an agent
  // turn has instructions and no note. Its bot is decided first, so a team bot's reminder is refused before any cap.
  const action = input.action ?? "agent_turn";
  const reminder = action === "reminder";
  const instructions = reminder ? "" : (input.instructions ?? "").trim();
  const note = reminder ? (input.note ?? "").trim() : "";
  if (reminder ? (input.instructions ?? "").trim() !== "" : instructions === "" || input.note !== undefined) {
    return refuse("reminder_not_allowed", REMINDER_TOOL_SENTENCES.not_personal);
  }
  if (note.length > REMINDER_NOTE_MAX) throw new HttpError(400, "bad_request", "That note is too long");
  if (reminder) {
    const bot = await decideTarget(tx, perms, {
      agentId: turn.agentId,
      userId: human,
      target: { kind: "dm" },
    });
    if (bot.ok && !bot.personal) return refuse("reminder_not_allowed", REMINDER_TOOL_SENTENCES.not_personal);
  }

  const caps = await service.caps(tx);
  const schedule = input.schedule;
  const now = new Date();
  // 07.24 (D-13, D-14, D-17): every schedule kind, with the editor's limits (a once 5 minutes to a year ahead, an end
  // date not before the first run, a grid no more often than the workspace allows).
  let timing: {
    scheduleKind: "cron" | "once" | "board_date";
    scheduleCron: string | null;
    runOnceAt: string | null;
    endsOn: string | null;
    boardDateField: string | null;
    boardDateOffsetDays: number | null;
  };
  if (schedule.kind === "once") {
    if (!isKnownTimeZone(schedule.timeZone)) {
      return refuse("invalid_time_zone", proposalSentences.schedule(person, caps.minScheduleMinutes));
    }
    const code = scheduleTimeCheck(schedule, now, null);
    if (code) return refuse(code, REMINDER_TOOL_SENTENCES[code]);
    timing = {
      scheduleKind: "once",
      scheduleCron: null,
      runOnceAt: onceInstant(schedule.runAt, schedule.timeZone).toISOString(),
      endsOn: null,
      boardDateField: null,
      boardDateOffsetDays: null,
    };
  } else {
    const grid = gridOf(schedule);
    const check = validateSchedule(grid, caps.minScheduleMinutes, now);
    if (!check.ok) return refuse(check.code, proposalSentences.schedule(person, caps.minScheduleMinutes));
    const code = scheduleTimeCheck(schedule, now, firstRunAt(grid, now));
    if (code) return refuse(code, REMINDER_TOOL_SENTENCES[code]);
    timing = {
      scheduleKind: schedule.kind === "board_date" ? "board_date" : "cron",
      scheduleCron: grid.cron.trim(),
      runOnceAt: null,
      endsOn: schedule.endsOn ?? null,
      boardDateField: schedule.kind === "board_date" ? schedule.fieldKey : null,
      boardDateOffsetDays: schedule.kind === "board_date" ? schedule.offsetDays : null,
    };
  }
  // ADR-0157: how often a watch runs follows from its schedule and settings, never from a limit the model names.
  const watch = input.watch ?? null;
  const checksCap = watch ? await service.watchRunsCap(tx, turn.agentId, caps) : caps.maxRunsPerDayCap;
  const plan = watch ? watchPlan(reminder ? null : schedule, watch, checksCap) : null;
  if (plan === "watch_not_allowed") return refuse(plan, proposalSentences.watchNotAllowed(person));
  if (plan === "watch_never_runs") return refuse(plan, proposalSentences.watchNeverRuns(person));
  if (plan === "runs_per_day") return refuse(plan, proposalSentences.watchTooOften(checksCap));
  // 07.24 (D-22): a one-off is one run of its own automation.
  // Phase 34 (D-04): a follow-up checks at every tick of its grid by default (every 5 minutes = 288 a day).
  const every = input.source && timing.scheduleCron ? followUpEveryMinutes(timing.scheduleCron) : null;
  const maxRunsPerDay =
    timing.scheduleKind === "once"
      ? 1
      : plan
        ? plan.maxRunsPerDay
        : (input.maxRunsPerDay ??
          Math.min(
            every === null ? AUTOMATION_LIMITS.maxRunsPerDayDefault : Math.floor(1440 / every),
            caps.maxRunsPerDayCap,
          ));
  if (maxRunsPerDay > caps.maxRunsPerDayCap) {
    return refuse("runs_per_day", proposalSentences.runsPerDay(person, caps.maxRunsPerDayCap));
  }
  // 07.24 (D-23): one-offs and reminders count per person × bot; everything else against the per-person count.
  if (reminder || timing.scheduleKind === "once") {
    if ((await service.oneOffCount(tx, human, turn.agentId)) >= REMINDER_CAP_PER_BOT) {
      return refuse("reminder_cap", REMINDER_TOOL_SENTENCES.reminder_cap);
    }
  } else if ((await service.ownCount(tx, human)) >= caps.maxAutomationsPerUser) {
    return refuse("automation_cap", proposalSentences.cap(person, caps.maxAutomationsPerUser));
  }

  const [asked] =
    turn.messageId === null
      ? []
      : await tx
          .select({ id: messages.id, threadId: messages.threadId })
          .from(messages)
          .where(eq(messages.id, turn.messageId))
          .limit(1);
  // A board only for "N days before a date" (D-17, D-27: the board's cards, no column), and that schedule only on one.
  let target: AutomationTarget | null;
  if (turn.eventId === null) {
    target =
      input.target.kind === "dm" && !reminder && timing.scheduleKind === "cron" && !input.boardId
        ? { kind: "dm" }
        : null;
  } else if (timing.scheduleKind === "board_date") {
    target = input.boardId ? { kind: "board", conversationId: input.boardId } : null;
  } else {
    target = input.boardId === undefined ? await targetOfTurn(tx, turn, input.target.kind, asked) : null;
  }
  if (!target) return refuse("target_refused", proposalSentences.target(person));
  // A reminder lands in its owner's Notices: the DM target (a board only with its date trigger, plan 07.24-30).
  if (reminder && target.kind !== "dm" && target.kind !== "board") {
    return refuse("reminder_not_allowed", REMINDER_TOOL_SENTENCES.target_refused);
  }
  // 07.24-30 (D-17, D-34): the board of a date trigger must be one the person reads (a missing or another
  // organization's board reads the same) and the field one of its template's date fields, before the bot is decided.
  if (timing.scheduleKind === "board_date" && target.kind === "board") {
    const boardId = target.conversationId;
    if (!(await createConversationAccess(core).isReadable(tx, human, boardId, { kinds: ["channel"] }))) {
      return refuse("board_not_readable", REMINDER_TOOL_SENTENCES.board_not_readable);
    }
    const fields = (await boardDateFields(tx, [boardId])).get(boardId) ?? [];
    if (!fields.some((f) => f.key === timing.boardDateField)) {
      return refuse("board_date_field_unknown", REMINDER_TOOL_SENTENCES.board_date_field_unknown);
    }
  }
  const decided = await decideTarget(tx, perms, {
    agentId: turn.agentId,
    userId: human,
    target,
    boardDateSource: timing.scheduleKind === "board_date",
  });
  if (!decided.ok) {
    const code: TargetCode = decided.code;
    if (code === "agent_unavailable" || code === "bot_not_readable") {
      const [bot] = await tx
        .select({ name: agents.name })
        .from(agents)
        .where(eq(agents.id, turn.agentId))
        .limit(1);
      return refuse("agent_unavailable", proposalSentences.unavailable(person, bot?.name ?? "this bot"));
    }
    return refuse("target_refused", proposalSentences.target(person));
  }
  if (reminder && !decided.personal)
    return refuse("reminder_not_allowed", REMINDER_TOOL_SENTENCES.not_personal);
  if (watch && (!decided.personal || target.kind !== "dm" || input.routineTemplate))
    return refuse("watch_not_allowed", proposalSentences.watchNotAllowed(person));
  // ADR-0186: read for the person who asked, in their own agent's chat, with what they may do today.
  const review = input.appReview ?? null;
  if (review) {
    const why =
      decided.personal &&
      target.kind === "dm" &&
      timing.scheduleKind === "cron" &&
      !reminder &&
      !watch &&
      !input.source
        ? await deps.appReview.refusal(tx, review)
        : "Only a personal agent reviews an app, on a repeating schedule.";
    if (why) return refuse("app_review_not_allowed", why);
    const kept = await service.reviewOf(tx, review.appId);
    if (kept)
      return refuse(
        "app_review_exists",
        kept.runAsUserId === human
          ? `This app already has a review: automation ${kept.id}, version ${kept.version}. Change, pause or run it with ocw_automation_manage.`
          : `Somebody else already keeps a review of this app. Tell ${person} to ask them.`,
      );
  }
  // A follow-up is never a watch (FOLLOW_UP_NOT_WATCH): the body schema refuses the pair first; this guards other callers.
  if (watch && input.source) return refuse("watch_not_allowed", proposalSentences.watchNoSource);

  // Phase 34 (D-04, T-34-13-01): a follow-up reads the member's own WhatsApp, so only their own personal agent
  // proposes it (decideTarget: a personal agent's owner is the turn's human), in a private chat with them, as a
  // repeating agent turn to the DM, and only while personal WhatsApp is allowed for them and linked.
  if (input.source) {
    const [origin] =
      turn.eventId === null
        ? []
        : await tx
            .select({ kind: conversations.kind })
            .from(conversations)
            .where(eq(conversations.id, turn.conversationId));
    if (
      !origin ||
      !isPrivateBotChat(origin.kind) ||
      !decided.personal ||
      reminder ||
      target.kind !== "dm" ||
      timing.scheduleKind !== "cron" ||
      every === null ||
      input.routineTemplate
    )
      return refuse("follow_up_not_personal", proposalSentences.followUpNotPersonal(person));
    const link = (await personalAccess({ core, perms }, tx, human)).ok
      ? await loadPersonalLink(tx, human)
      : null;
    if (!link || !FOLLOW_UP_LINK_STATES.has(link.status))
      return refuse("follow_up_unavailable", proposalSentences.followUpUnavailable(person));
  }

  if (input.routineTemplate) {
    const [origin] = await tx
      .select({ kind: conversations.kind })
      .from(conversations)
      .where(eq(conversations.id, turn.conversationId));
    if (
      !origin ||
      !isPrivateBotChat(origin.kind) ||
      !decided.personal ||
      reminder ||
      target.kind !== "dm" ||
      timing.scheduleKind !== "cron" ||
      timing.endsOn ||
      !backgroundText(4000, true).safeParse(instructions).success ||
      !backgroundText(120).safeParse(input.name).success
    )
      return refuse("target_refused", proposalSentences.target(person));
  }
  const name = input.name.trim();
  const columns = {
    routineTemplate: input.routineTemplate ?? null,
    agentId: turn.agentId,
    runAsUserId: human,
    eventId: turn.eventId,
    growthSuggestionId: turn.eventId === null ? turn.suggestionId : null,
    name,
    instructions,
    ...timing,
    timeZone: schedule.timeZone,
    targetKind: target.kind,
    conversationId: target.kind === "dm" ? null : target.conversationId,
    threadRootMessageId: target.kind === "thread" ? target.threadRootMessageId : null,
    maxRunsPerDay,
    actionKind: action,
    reminderNote: reminder && note !== "" ? note : null,
    sourceKind: input.source ?? null,
    sourceLanguage: input.source ? (input.language ?? "en") : null,
    watch,
    appReview: review,
  };
  const proposed = (watch ? proposalSentences.watchProposed : proposalSentences.proposed)(name, person);

  // The same proposal twice in one turn (a retried call) answers with the first one's approval, posting nothing.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`automation:proposals:${turn.eventId ?? turn.suggestionId}`}, 0))`,
  );
  const same = await tx
    .select({ approvalId: approvalRequests.id, d: automationDrafts })
    .from(automationDrafts)
    .innerJoin(
      approvalRequests,
      and(
        eq(approvalRequests.resourceId, automationDrafts.id),
        eq(approvalRequests.kind, AUTOMATION_CREATE_KIND),
      ),
    )
    .where(
      and(
        turn.eventId === null
          ? eq(automationDrafts.growthSuggestionId, turn.suggestionId)
          : eq(automationDrafts.eventId, turn.eventId),
        eq(automationDrafts.status, "pending"),
        eq(approvalRequests.status, "pending"),
        sql`${approvalRequests.expiresAt}>now()`,
      ),
    );
  const instant = (v: string | null) => (v === null ? null : new Date(v).getTime());
  const again = same.find(
    (r) =>
      r.d.routineTemplate === columns.routineTemplate &&
      r.d.name === columns.name &&
      r.d.instructions === columns.instructions &&
      r.d.scheduleKind === columns.scheduleKind &&
      r.d.scheduleCron === columns.scheduleCron &&
      instant(r.d.runOnceAt) === instant(columns.runOnceAt) &&
      r.d.endsOn === columns.endsOn &&
      r.d.boardDateField === columns.boardDateField &&
      r.d.boardDateOffsetDays === columns.boardDateOffsetDays &&
      r.d.timeZone === columns.timeZone &&
      r.d.targetKind === columns.targetKind &&
      r.d.conversationId === columns.conversationId &&
      r.d.threadRootMessageId === columns.threadRootMessageId &&
      r.d.maxRunsPerDay === columns.maxRunsPerDay &&
      r.d.actionKind === columns.actionKind &&
      r.d.reminderNote === columns.reminderNote &&
      r.d.sourceKind === columns.sourceKind &&
      r.d.sourceLanguage === columns.sourceLanguage &&
      (r.d.watch ? watchWords(r.d.watch) : null) === (watch ? watchWords(watch) : null) &&
      String(r.d.appReview && reviewAtoms(r.d.appReview)) === String(review && reviewAtoms(review)),
  );
  if (again) {
    await approvals.consentPending(tx, again.approvalId);
    return { ok: true, approvalId: again.approvalId, sentence: proposed };
  }

  if (input.routineTemplate && !(await routineSlotFree(tx, turn.agentId, input.routineTemplate)))
    return refuse(
      "routine_exists",
      "This routine is already scheduled or awaiting a decision. Check Tools → Jobs.",
    );
  const [draft] = await tx
    .insert(automationDrafts)
    .values({ organizationId: tenantOf(tx).organizationId, ...columns })
    .returning({ id: automationDrafts.id });
  if (!draft) throw new Error("automation draft insert returned no row");

  // The card replies to the person's message: in its thread in a channel (a new thread under a top-level message, as
  // every bot reply there), flat in a DM or an agent chat.
  const [conv] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, turn.conversationId))
    .limit(1);
  const threadRootMessageId =
    conv?.kind === "channel" ? (asked?.threadId ?? asked?.id ?? null) : (asked?.threadId ?? null);
  const { id: approvalId } = await approvals.request(tx, {
    kind: AUTOMATION_CREATE_KIND,
    resourceId: draft.id,
    requestedByAgentId: turn.agentId,
    requestedForUserId: human,
    eventId: turn.eventId,
    card: {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      ...(turn.messageId ? { inReplyToMessageId: turn.messageId } : {}),
      threadRootMessageId,
    },
    async linked(current, r) {
      if (input.routineTemplate)
        await current.insert(routineBindings).values({
          organizationId: tenantOf(current).organizationId,
          userId: human,
          agentId: turn.agentId,
          templateId: input.routineTemplate,
          requestId: draft.id,
          pendingApprovalId: r.id,
        });
    },
  });
  await core.audit.record(tx, {
    action: "automation.proposed",
    resourceType: RESOURCE_TYPE,
    resourceId: draft.id,
    actorKind: "agent",
    actorId: turn.agentId,
    agentId: turn.agentId,
    userId: human,
    clientKind: "agent",
    metadata: {
      draftId: draft.id,
      approvalId,
      ...(turn.eventId === null ? { suggestionId: turn.suggestionId } : { eventId: turn.eventId }),
      agentId: turn.agentId,
      targetKind: columns.targetKind,
      conversationId: columns.conversationId,
      // 07.24: the kinds only (never the note, the name or the schedule).
      actionKind: columns.actionKind,
      scheduleKind: columns.scheduleKind,
      ...(columns.sourceKind ? { sourceKind: columns.sourceKind } : {}),
    },
  });
  return { ok: true, approvalId, sentence: proposed };
}
