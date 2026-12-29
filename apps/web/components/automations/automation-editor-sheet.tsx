"use client";

import {
  type AppReviewChange,
  type AppReviewSettings,
  AUTOMATION_LIMITS,
  type Automation,
  type AutomationActionKind,
  type AutomationAppReview,
  type AutomationDmDelivery,
  type AutomationFanOutInput,
  type AutomationModel,
  type AutomationOptions,
  type AutomationTarget,
  type AutomationTargetOptions,
  type AutomationTriggerInput,
  type AutomationTriggerKind,
  type AutomationWatch,
  BOARD_DATE_CARDS_PER_RUN,
  type CreateAutomationRequest,
  type CreateAutomationResponse,
  CronExpression,
  type EscalationTarget,
  type EscalationTargetView,
  isCronSchedule,
  isKnownTimeZone,
  REMINDER_NOTE_MAX,
  type UpdateAutomationRequest,
} from "@ocw/contracts";
import { CircleAlert, Info, Pause, Play, Trash2, X, Zap } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { localDateOf } from "@/components/agent/time";
import { BotAvatar } from "@/components/bots/bot-bits";
import { SheetSection } from "@/components/bots/bot-form";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { EmptyState } from "@/components/common/empty-state";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, isApiError } from "@/lib/api";
import {
  type AutomationDraftDefaults,
  automationErrorText,
  baseVersionAfter,
  browserTimeZone,
  cronToSchedule,
  defaultSchedule,
  expectedTurnsPerDay,
  formatRunInstant,
  resumedText,
  runReasonSentence,
  runsPerDayPrefill,
  type ScheduleValue,
  scheduleOf,
  scheduleToCron,
  targetName,
  useAutomation,
  useAutomationDraft,
  useAutomationOptions,
  useDeleteAutomation,
  usePauseAutomation,
  useResumeAutomation,
  useRunNow,
  useSaveAutomation,
  useSchedulePreview,
  useTargetOptions,
} from "@/lib/automation-queries";
import {
  EMPTY_INBOUND,
  EMPTY_MAILBOX,
  type InboundErrors,
  type InboundValue,
  inboundErrors,
  inboundOf,
  inboundValueOf,
  type MailboxErrors,
  type MailboxValue,
  mailboxConfigOf,
  mailboxErrors,
  mailboxValueOf,
} from "@/lib/automation-trigger-queries";
import { useAgents, useModels } from "@/lib/bots-queries";
import { useUnits } from "@/lib/org-queries";
import { useMe, useMembers } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { ActionStep, type ActionValue } from "./action-step";
import {
  type BoardDateErrors,
  type BoardDateValue,
  boardDateErrors,
  boardDateScheduleOf,
  boardDateTargetOf,
  boardDateValueOf,
  defaultBoardDate,
} from "./board-date-fields";
import { endsOnError } from "./ends-on-field";
import { EscalationPicker, escalationForSave } from "./escalation-picker";
import {
  FAN_OUT_DEFAULT,
  type FanOutErrors,
  FanOutSection,
  type FanOutValue,
  fanOutAllowed,
  fanOutForSave,
  fanOutPerDayOf,
  fanOutValueOf,
} from "./fan-out-section";
import { ModelField, modelFieldStateOf } from "./model-field";
import {
  defaultOnce,
  ONCE_TOO_FAR,
  ONCE_TOO_SOON,
  type OnceErrors,
  type OnceValue,
  onceErrors,
  onceRunAt,
  onceValueOf,
} from "./once-fields";
import { ReviewFields, type ReviewValue, reviewOf, reviewValueOf } from "./review-fields";
import { RunHistory } from "./run-history";
import type { ScheduleErrors } from "./schedule-builder";
import { ScheduledTools } from "./scheduled-tool-options";
import { EMPTY_TARGET, type TargetErrors, TargetPicker, type TargetValue } from "./target-picker";
import { TriggerStep } from "./trigger-step";
import { WatchFields, type WatchValue, watchOf, watchValueOf } from "./watch-fields";
import type { WhenKindValue } from "./when-kind";

interface Values {
  preapprovedTools?: string[];
  name: string;
  agentId: string;
  instructions: string;
  /** 07.24 (D-16): Remind me or Have the agent do it; a team bot's is always an agent run. Fixed once created. */
  action: ActionValue;
  /** 07.24 (D-16): a reminder's note, in the place of the instructions. */
  reminderNote: string;
  triggerKind: AutomationTriggerKind;
  /** 07.24 (D-13, D-14): a schedule trigger runs once, or repeats with the schedule builder and an optional end day. */
  whenKind: WhenKindValue;
  once: OnceValue;
  /** Repeats' inclusive end day in the schedule's zone (`YYYY-MM-DD`), "" = none. */
  endsOn: string;
  /** 07.24 (D-17, D-34): Before a date's board, date field, days before and daily time. */
  boardDate: BoardDateValue;
  schedule: ScheduleValue;
  target: TargetValue;
  /** 07.23 (D-03, D-15): where a personal agent's runs go; offered and sent only for its `dm` target of a bot turn. */
  dmDelivery: AutomationDmDelivery;
  maxRunsPerDay: string;
  /** Webhook and mail triggers (07.6-18): What happens + mapping, and the mailbox. */
  inbound: InboundValue;
  mailbox: MailboxValue;
  /** 07.17 (D-02, PD-05): one conversation per new item, with its caps. */
  fanOut: FanOutValue;
  /** 07.17 (D-08, PD-15): people and teams the bot mentions when it finishes or needs help, in chip order. */
  escalation: EscalationTargetView[];
  /** 07.24 (D-15, D-24): the automation's own model from the bot catalog; null = the agent's (the bot's) model. */
  model: AutomationModel | null;
  /** ADR-0157: a watch's settings. The form never turns an automation into one, or one into something else. */
  watch: WatchValue | null;
  /** ADR-0173: a mini app's review; like a watch, never turned into anything else. */
  review: (ReviewValue & { of: AutomationAppReview }) | null;
  /**
   * 07.26 (D-18, § 4.11): an imported routine's schedule as its source wrote it, shown under When when the form could
   * not carry it over as a cron. Never sent; the person sets the schedule.
   */
  oldSchedule?: string | undefined;
}

type Errors = Partial<
  Record<
    | "name"
    | "agent"
    | "instructions"
    | "reminderNote"
    | "maxRunsPerDay"
    | "endsOn"
    | "model"
    | "watch"
    | "review",
    string
  >
> & {
  schedule?: ScheduleErrors;
  once?: OnceErrors;
  boardDate?: BoardDateErrors;
  target?: TargetErrors;
  inbound?: InboundErrors;
  mailbox?: MailboxErrors;
  fanOut?: FanOutErrors;
  escalation?: string;
};

type Mode = "new" | "edit" | "readonly";

const TOUCH = "max-md:h-11";
const COUNTER_FROM = 3200;
/** What a review's instructions say once its person clears them: the API takes no empty change. */
const REVIEW_INSTRUCTIONS = "Look for what is worth doing.";

function targetValueOf(t: Automation["target"]): TargetValue {
  return {
    kind: t.kind,
    conversationId: "conversationId" in t ? t.conversationId : "",
    columnId: t.kind === "board" ? (t.columnId ?? "") : "",
    threadRootMessageId: t.kind === "thread" ? t.threadRootMessageId : "",
    label: t.label,
  };
}

/**
 * The form's delivery choice (07.23 D-15, UI-SPEC § 9.5): a stored automation's own (absent from an older server reads
 * `same`, as the API stores every pre-07.23 row), else A new chat each run for a new one.
 */
export function dmDeliveryOf(a: { dmDelivery?: AutomationDmDelivery } | null): AutomationDmDelivery {
  return a ? (a.dmDelivery ?? "same") : "new_chat";
}

/**
 * The `dmDelivery` a save sends (R12, T-07.23-24-01): only for a personal agent's `dm` target of a bot turn, where the
 * API offers the choice (any other case is refused with `delivery_needs_dm`). A create sends it whenever it applies; an
 * update only when it changed or the bot or target did (the API keeps the stored choice otherwise).
 */
export function dmDeliveryForSave(p: {
  personal: boolean;
  agentTurn: boolean;
  targetKind: TargetValue["kind"];
  value: AutomationDmDelivery;
  /** An update's stored choice and whether its bot or target changes; null on create. */
  stored: { dmDelivery: AutomationDmDelivery; retargeted: boolean } | null;
}): AutomationDmDelivery | undefined {
  if (!p.personal || !p.agentTurn || p.targetKind !== "dm") return undefined;
  if (p.stored && !p.stored.retargeted && p.stored.dmDelivery === p.value) return undefined;
  return p.value;
}

function valuesOf(a: Automation): Values {
  const s = scheduleOf(a);
  return {
    name: a.name,
    agentId: a.agent.id,
    instructions: a.instructions,
    action: a.actionKind === "reminder" ? "reminder" : "agent_turn",
    reminderNote: a.reminderNote ?? "",
    triggerKind: a.trigger.kind,
    // An existing automation opens on its own kind (UI-SPEC § 8.2).
    whenKind: s?.kind === "once" ? "once" : s?.kind === "board_date" ? "board_date" : "repeats",
    once:
      s?.kind === "once" ? onceValueOf(s.runAt, s.timeZone) : defaultOnce(s?.timeZone ?? browserTimeZone()),
    endsOn: s && s.kind !== "once" ? (s.endsOn ?? "") : "",
    // A date trigger's board is its target (D-27): the board without a column.
    boardDate:
      s?.kind === "board_date"
        ? boardDateValueOf(s, "conversationId" in a.target ? a.target.conversationId : "")
        : defaultBoardDate(s?.timeZone ?? browserTimeZone()),
    schedule: s && isCronSchedule(s) ? cronToSchedule(s.cron, s.timeZone) : defaultSchedule(s?.timeZone),
    target: targetValueOf(a.target),
    dmDelivery: dmDeliveryOf(a),
    maxRunsPerDay: String(a.maxRunsPerDay),
    inbound: inboundValueOf(a.inbound),
    mailbox: mailboxValueOf(a.trigger.mailbox),
    fanOut: fanOutValueOf(a.fanOut),
    escalation: a.escalation ?? [],
    model: a.model ?? null,
    watch: a.watch ? watchValueOf(a.watch) : null,
    review: a.appReview ? { ...reviewValueOf(a.appReview), of: a.appReview } : null,
  };
}

function valuesOfDraft({ appReview, ...d }: AutomationDraftDefaults): Values {
  return {
    ...d,
    watch: d.watch ? watchValueOf(d.watch) : null,
    review: appReview ? { ...reviewValueOf(appReview), of: appReview } : null,
    once: d.once ?? defaultOnce(d.schedule.timeZone),
    boardDate: d.boardDate ?? defaultBoardDate(d.schedule.timeZone),
    dmDelivery: dmDeliveryOf(null),
    triggerKind: "schedule",
    inbound: EMPTY_INBOUND,
    mailbox: EMPTY_MAILBOX,
    fanOut: FAN_OUT_DEFAULT,
    escalation: [],
    model: null,
  };
}

/**
 * The form with the first usable bot when it has none yet (a personal bot also switches the target to its DM); a
 * form that already has a bot, such as a proposal's, comes back unchanged.
 */
export function withDefaultBot<V extends { agentId: string; target: { kind: string } }>(
  v: V,
  bots: readonly { id: string; ready: boolean; personal: boolean }[],
): V {
  if (v.agentId || bots.length === 0) return v;
  const first = bots.find((b) => b.ready) ?? bots[0];
  if (!first) return v;
  const target = first.personal ? { ...EMPTY_TARGET, kind: "dm" as const } : v.target;
  return { ...v, agentId: first.id, target };
}

/**
 * A personal agent delivers only to the person's DM and offers Remind me; a team bot delivers to a conversation and
 * always runs (D-16). The same values back when they already fit the bot.
 */
export function withBotKind<V extends { action: ActionValue; target: TargetValue }>(
  v: V,
  bot: { personal: boolean },
): V {
  if (bot.personal) return v.target.kind === "dm" ? v : { ...v, target: { ...EMPTY_TARGET, kind: "dm" } };
  if (v.action === "agent_turn" && v.target.kind !== "dm") return v;
  return { ...v, action: "agent_turn", target: v.target.kind === "dm" ? EMPTY_TARGET : v.target };
}

/** What a new form starts from (07.24 D-18, D-20): the person's zone, and the Scheduled page's presets. */
interface BlankPresets {
  zone: string;
  action?: ActionValue | undefined;
  whenKind?: WhenKindValue | undefined;
  agentId?: string | undefined;
}

/** A new form's values (exported for tests). */
export function blank(p: BlankPresets = { zone: browserTimeZone() }): Values {
  const reminder = p.action === "reminder";
  return {
    name: "",
    agentId: p.agentId ?? "",
    instructions: "",
    action: p.action ?? "agent_turn",
    reminderNote: "",
    triggerKind: "schedule",
    // Repeats for every new automation, as before 07.24, unless the opener says otherwise (Scheduled: Once).
    whenKind: p.whenKind ?? "repeats",
    once: defaultOnce(p.zone),
    endsOn: "",
    boardDate: defaultBoardDate(p.zone),
    schedule: defaultSchedule(p.zone),
    // A reminder is the person's own (their DM); a fixed agent's kind is applied once the bots load (`withBotKind`).
    target: reminder || p.agentId ? { ...EMPTY_TARGET, kind: "dm" } : EMPTY_TARGET,
    dmDelivery: dmDeliveryOf(null),
    maxRunsPerDay: String(AUTOMATION_LIMITS.maxRunsPerDayDefault),
    inbound: EMPTY_INBOUND,
    mailbox: EMPTY_MAILBOX,
    fanOut: FAN_OUT_DEFAULT,
    escalation: [],
    model: null,
    watch: null,
    review: null,
  };
}

/**
 * What an imported routine fills in (07.26 D-18, UI-SPEC § 4.11, R12): its name, its cron when the source gave one, else
 * its schedule as written, and its instructions as plain text. Only a new form takes it; the person reviews and saves.
 */
export interface AutomationPrefill {
  name: string;
  cron?: string | undefined;
  scheduleText?: string | undefined;
  instructions: string;
}

/** The longest name a prefill carries (§ 4.11: cut, never refused). */
const PREFILL_NAME_MAX = 80;

/**
 * A new form filled from a prefill: the name cut to 80, Have the agent do it, Repeats; a cron the form's own validator
 * accepts (`CronExpression`, what a save sends) becomes the schedule, otherwise the form keeps its default Repeats and
 * the routine's schedule text (or the refused cron) is kept as `oldSchedule` for the line under When.
 */
export function prefillValues(base: Values, prefill: AutomationPrefill): Values {
  const cron = prefill.cron?.trim() ?? "";
  const validCron = cron !== "" && CronExpression.safeParse(cron).success;
  const text = prefill.scheduleText?.trim() || (validCron ? "" : cron);
  return {
    ...base,
    name: prefill.name.slice(0, PREFILL_NAME_MAX),
    instructions: prefill.instructions,
    action: "agent_turn",
    triggerKind: "schedule",
    whenKind: "repeats",
    schedule: validCron ? cronToSchedule(cron, base.schedule.timeZone) : base.schedule,
    ...(text ? { oldSchedule: text } : {}),
  };
}

/** Where a new form starts: the opener's presets, then the prefill when there is one. */
export function newFormStart(p: {
  zone: string;
  presetAction?: ActionValue | undefined;
  presetWhen?: WhenKindValue | undefined;
  fixedAgentId?: string | undefined;
  prefill?: AutomationPrefill | undefined;
}): Values {
  const start = blank({
    zone: p.zone,
    action: p.presetAction,
    whenKind: p.presetWhen,
    agentId: p.fixedAgentId,
  });
  return p.prefill ? prefillValues(start, p.prefill) : start;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function targetOf(t: TargetValue): AutomationTarget | null {
  switch (t.kind) {
    case "dm":
      return { kind: "dm" };
    case "channel":
      return t.conversationId ? { kind: "channel", conversationId: t.conversationId } : null;
    case "thread":
      return t.conversationId && t.threadRootMessageId
        ? { kind: "thread", conversationId: t.conversationId, threadRootMessageId: t.threadRootMessageId }
        : null;
    case "board":
      return t.conversationId && t.columnId
        ? { kind: "board", conversationId: t.conversationId, columnId: t.columnId }
        : null;
  }
}

/**
 * The target a save sends (07.24 D-17, D-27, D-34): Before a date's board (no column) for every bot kind and action, a
 * reminder's person, else the chosen Deliver to. Null while a field it needs is missing.
 */
function formTargetOf(v: Values, reminder: boolean): AutomationTarget | null {
  if (v.triggerKind === "schedule" && v.whenKind === "board_date") return boardDateTargetOf(v.boardDate);
  if (reminder) return { kind: "dm" };
  return targetOf(v.target);
}

/**
 * The target the editor's copy names (the mention hint, error sentences): a team bot's Before a date posts on the
 * board's cards, so a mention reaches that board's readers, not the Deliver to left behind in the form (07.24-41).
 * A personal agent's cards open chats with you (D-34), so its DM stays the name.
 */
export function namedTargetOf(
  v: {
    triggerKind: AutomationTriggerKind;
    whenKind: WhenKindValue;
    boardDate: BoardDateValue;
    target: TargetValue;
  },
  personal: boolean,
): TargetValue {
  if (personal || v.triggerKind !== "schedule" || v.whenKind !== "board_date") return v.target;
  return {
    kind: "board",
    conversationId: v.boardDate.boardId,
    columnId: "",
    threadRootMessageId: "",
    label: "",
  };
}

/**
 * The target's names for the editor's copy (`#orders`, the board column `Backlog`): from the bot's target options, else
 * from the stored label (`#orders`, `Fleet · Backlog`, `Thread in #orders`) while they load or for a read-only viewer.
 */
export function targetNamesOf(
  t: TargetValue,
  conversations: AutomationTargetOptions["conversations"] | undefined,
): { conversation: string | null; column: string | null } {
  if (t.kind === "dm") return { conversation: "your DM", column: null };
  const c = conversations?.find((x) => x.conversationId === t.conversationId);
  const [first, second] = t.label ? t.label.replace(/^Thread in /, "").split(" · ") : [];
  const conversation = c ? (c.layout === "board" ? c.name : `#${c.name}`) : (first ?? null);
  const column =
    t.kind === "board" ? (c?.columns.find((x) => x.id === t.columnId)?.name ?? second ?? null) : null;
  return { conversation, column };
}

/** The form values `triggerOf` reads (`boardDate` only for Before a date). */
export type TriggerValues = Pick<
  Values,
  "triggerKind" | "whenKind" | "once" | "schedule" | "endsOn" | "mailbox"
> & { boardDate?: BoardDateValue | undefined };

/**
 * The trigger a save sends (07.24 D-13, D-14, D-17): Once → `{ kind: "once", runAt, timeZone }`; Before a date → the
 * `BoardDateSchedule`, with `endsOn` when set (its board travels as the target, `boardDateTargetOf`); Repeats → the
 * 07.6 `{ cron, timeZone }` (no `kind`), plus `endsOn` only when an end day is set, so an untouched form sends what it
 * sent before this phase. Null while a field it needs is missing.
 */
export function triggerOf(v: TriggerValues): AutomationTriggerInput | null {
  if (v.triggerKind === "schedule") {
    if (v.whenKind === "board_date") {
      const schedule = v.boardDate ? boardDateScheduleOf(v.boardDate) : null;
      if (!schedule) return null;
      return { kind: "schedule", schedule: v.endsOn ? { ...schedule, endsOn: v.endsOn } : schedule };
    }
    if (v.whenKind === "once") {
      return v.once.date && v.once.time
        ? {
            kind: "schedule",
            schedule: { kind: "once", runAt: onceRunAt(v.once), timeZone: v.once.timeZone },
          }
        : null;
    }
    const cron = scheduleToCron(v.schedule);
    if (!cron) return null;
    const timeZone = v.schedule.timeZone;
    return {
      kind: "schedule",
      schedule: v.endsOn ? { cron, timeZone, endsOn: v.endsOn } : { cron, timeZone },
    };
  }
  if (v.triggerKind === "webhook") return { kind: "webhook" };
  const mailbox = mailboxConfigOf(v.mailbox);
  return mailbox ? { kind: "mail", mailbox } : null;
}

/** The editor's sections, in order (UI-SPEC § 8.1, § 8.2). */
export type EditorSection =
  | "action"
  | "basics"
  | "when"
  | "deliver"
  | "board_date_line"
  | "model"
  | "fan_out"
  | "escalation"
  | "run_as"
  | "reminder_line"
  | "watch"
  | "review"
  | "limits";

/**
 * Which sections the editor shows (07.24 D-16, D-17, D-34, UI-SPEC § 8.1, § 8.2): Action first for a personal agent
 * only (a reminder is a per-person notice); a reminder then shows Basics, When and "Only you get this reminder." and hides Deliver to, For each new item, When it needs people, Runs as and Limits. Before a date replaces
 * Deliver to with one line (`boardDateLineOf`) and opens nothing per item (its cards are the items). Model (D-15,
 * D-24) follows Deliver to only while the server offers it (`modelPerAutomation`) and only where the API takes a model:
 * a personal agent's scheduled run into its chats (a new chat each run; 400 `model_needs_new_chat` anywhere else, so
 * team bots, reminders and Before a date never show it). Every other automation keeps its 07.23 sections.
 */
export function editorSectionsOf(i: {
  action: AutomationActionKind;
  personal: boolean;
  triggerKind: AutomationTriggerKind;
  whenKind: WhenKindValue;
  targetKind?: string | undefined;
  /** `GET /automations/options`' `modelPerAutomation` (absent = off). */
  modelPerAutomation?: boolean | undefined;
  /** ADR-0157: a watch has its own settings and one place to write, so nothing else is offered. */
  watch?: boolean | undefined;
  review?: boolean | undefined;
}): EditorSection[] {
  if (i.review) return ["basics", "when", "review", "run_as"];
  if (i.watch)
    return [
      "basics",
      "when",
      "watch",
      ...(modelAllowed({ ...i, boardDate: false }) ? ["model" as const] : []),
      "run_as",
    ];
  const sections: EditorSection[] = [];
  if (i.personal && i.action !== "digest") sections.push("action");
  sections.push("basics", "when");
  if (i.action === "reminder") {
    sections.push("reminder_line");
    return sections;
  }
  const boardDate = i.triggerKind === "schedule" && i.whenKind === "board_date";
  sections.push(boardDate ? "board_date_line" : "deliver");
  if (modelAllowed({ ...i, boardDate })) sections.push("model");
  if (
    !boardDate &&
    fanOutAllowed({ actionKind: i.action, triggerKind: i.triggerKind, targetKind: i.targetKind ?? "" })
  ) {
    sections.push("fan_out");
  }
  if (i.action === "agent_turn") sections.push("escalation");
  sections.push("run_as", "limits");
  return sections;
}

/** Where the API takes a model of its own (D-24): a personal agent's scheduled run into its chats, while on. */
function modelAllowed(i: {
  action: AutomationActionKind;
  personal: boolean;
  triggerKind: AutomationTriggerKind;
  targetKind?: string | undefined;
  boardDate: boolean;
  modelPerAutomation?: boolean | undefined;
}): boolean {
  return (
    i.modelPerAutomation === true &&
    i.action === "agent_turn" &&
    i.personal &&
    i.triggerKind === "schedule" &&
    !i.boardDate &&
    i.targetKind === "dm"
  );
}

/**
 * The line that replaces Deliver to with Before a date (D-17, D-34): a team bot runs in each card's thread; a personal
 * agent opens a new chat with its owner per card (the board is only the source, it never posts there). A reminder has
 * none: its preview already says it reminds the person once for each card.
 */
export function boardDateLineOf(i: { personal: boolean; action: AutomationActionKind }): string | null {
  if (i.action !== "agent_turn") return null;
  return i.personal ? "Each card opens a new chat with you." : "Each run posts in the card's thread.";
}

/** What `createRequestOf` builds a create body from: the validated trigger, target and limits, and the form's words. */
export interface CreateRequestInput {
  preapprovedTools?: string[] | undefined;
  name: string;
  agentId: string;
  instructions: string;
  action: ActionValue;
  reminderNote: string;
  trigger: AutomationTriggerInput;
  target: AutomationTarget;
  maxRunsPerDay: number;
  /** The form's What happens (webhook and mail triggers); null or ignored for a schedule. */
  inbound: InboundValue | null;
  fromApprovalId: string | null;
  fanOut?: AutomationFanOutInput | undefined;
  escalation?: EscalationTarget[] | undefined;
  personal: boolean;
  dmDelivery: AutomationDmDelivery;
  /** 07.24 (D-15, D-24): the form's model; null or absent = the agent's. */
  model?: AutomationModel | null | undefined;
  /** `GET /automations/options`' `modelPerAutomation`: without it no body carries a model. */
  modelPerAutomation?: boolean | undefined;
  /** ADR-0157: a watch's settings; its run limit follows its schedule. */
  watch?: AutomationWatch | undefined;
  appReview?: AppReviewSettings | undefined;
}

/**
 * The create body (`POST /automations`). An agent run sends the same keys in the same conditions as before 07.24 (a
 * team bot's untouched schedule form is the 07.23 body, key for key). A reminder (D-16) sends `actionKind` and its
 * trimmed note (when there is one), the person's DM (or, before a date, the board whose cards it reminds of) and its
 * schedule, and never instructions, a delivery choice, fan-out, people to mention or a model: it starts no agent run.
 * The API re-validates every field.
 */
export function createRequestOf(i: CreateRequestInput): CreateAutomationRequest {
  const name = i.name.trim();
  const fromApproval = i.fromApprovalId ? { fromApprovalId: i.fromApprovalId } : {};
  if (i.action === "reminder") {
    const note = i.reminderNote.trim();
    const boardDate = i.trigger.kind === "schedule" && i.trigger.schedule.kind === "board_date";
    return {
      name,
      agentId: i.agentId,
      instructions: "",
      actionKind: "reminder",
      ...(note ? { reminderNote: note } : {}),
      trigger: i.trigger,
      target: boardDate && i.target.kind === "board" ? i.target : { kind: "dm" },
      maxRunsPerDay: i.maxRunsPerDay,
      ...fromApproval,
    };
  }
  const body: CreateAutomationRequest = {
    name,
    agentId: i.agentId,
    instructions: i.instructions.trim(),
    trigger: i.trigger,
    target: i.target,
    maxRunsPerDay: i.maxRunsPerDay,
    ...(i.trigger.kind !== "schedule"
      ? { inbound: inboundOf(i.inbound ?? EMPTY_INBOUND, i.target.kind) }
      : {}),
    ...fromApproval,
    ...(!i.fromApprovalId && i.trigger.kind === "schedule" && i.preapprovedTools?.length
      ? { preapprovedTools: i.preapprovedTools }
      : {}),
    ...(i.fanOut ? { fanOut: i.fanOut } : {}),
    ...(i.escalation ? { escalation: i.escalation } : {}),
    ...(i.watch ? { watch: i.watch } : {}),
    ...(i.appReview ? { appReview: i.appReview } : {}),
  };
  const dmDelivery = dmDeliveryForSave({
    personal: i.personal,
    agentTurn: true,
    targetKind: i.target.kind,
    value: i.dmDelivery,
    stored: null,
  });
  if (dmDelivery) body.dmDelivery = dmDelivery;
  // A model of its own only where the API takes one (D-24); its run then opens a new chat each time.
  if (
    i.model &&
    modelAllowed({
      action: "agent_turn",
      personal: i.personal,
      triggerKind: i.trigger.kind,
      targetKind: i.target.kind,
      boardDate: i.trigger.kind === "schedule" && i.trigger.schedule.kind === "board_date",
      modelPerAutomation: i.modelPerAutomation,
    })
  ) {
    body.model = { provider: i.model.provider, modelId: i.model.modelId };
    body.dmDelivery = "new_chat";
  }
  return body;
}

/**
 * The automation editor (07.6-15, AUTO-01, D-07, R2, R5, R13, UI-SPEC Surface 2): one right sheet for `?new=1`,
 * `?edit=<id>` (Settings · Runs) and `?draft=<approvalId>` (a bot's proposal, prefilled). The person it runs as is
 * always the viewer who creates it (read-only line); a manager opening someone else's sees every control disabled and
 * only Pause and Delete (P-04). Validation happens in place before any request; API refusals become one blocking
 * notice with the fixed sentence of their code; a 409 version offers Reload. 07.24 (D-13, D-14, D-16, D-20): a personal
 * agent's form starts with Action (Remind me · Have the agent do it); a schedule runs Once or Repeats (with Ends on);
 * the Scheduled page opens it with `presetAction`, `presetWhen`, `fixedAgentId` and `titleOverride`. 07.26 (D-18): the
 * Import page opens a new form with `prefill` (an imported routine), filled from the first render; nothing is sent
 * until the person presses Create automation.
 */
export function AutomationEditorSheet({
  open,
  id,
  draftId,
  tab,
  runId,
  onTab,
  onClose,
  onCreated,
  onOpenRuns,
  presetAction,
  presetWhen,
  fixedAgentId,
  titleOverride,
  prefill,
}: {
  open: boolean;
  id: string | null;
  draftId: string | null;
  tab: "settings" | "runs";
  runId: string | null;
  onTab: (tab: "settings" | "runs") => void;
  onClose: () => void;
  /** `keepOpen`: a new webhook stays open on its edit view for the secret reveal (07.6-18). */
  onCreated: (a: Automation, opts?: { keepOpen?: boolean }) => void;
  onOpenRuns: (id: string) => void;
  /** 07.24 (D-20): a new form's action (the Scheduled page's New reminder / New task); absent = Have the agent do it. */
  presetAction?: ActionValue | undefined;
  /** 07.24 (D-20): a new form's When kind (the Scheduled page opens on Once); absent = Repeats. */
  presetWhen?: WhenKindValue | undefined;
  /** 07.24 (D-20): the bot a new form is for, shown read-only (the Scheduled page's agent). */
  fixedAgentId?: string | undefined;
  /** 07.24 (D-20): the new form's title ("New reminder", "New task") instead of "New automation". */
  titleOverride?: string | undefined;
  /** 07.26 (D-18, R12): a new form's first values (an imported routine); ignored for an edit or a proposal. */
  prefill?: AutomationPrefill | undefined;
}) {
  const meData = useMe({ enabled: false }).data;
  const me = meData?.user ?? null;
  // D-18: new schedules default to the person's zone (stored on their profile), else the browser's.
  const personZone =
    meData?.timeZone && isKnownTimeZone(meData.timeZone) ? meData.timeZone : browserTimeZone();
  const detail = useAutomation(open ? id : null);
  const draft = useAutomationDraft(open && !id ? draftId : null);
  const options = useAutomationOptions(open);
  const agents = useAgents().data?.agents;
  const save = useSaveAutomation();
  const pause = usePauseAutomation();
  const resume = useResumeAutomation();
  const runNow = useRunNow();

  const automation = id ? (detail.data ?? null) : null;
  const draftView = draft?.state === "ready" ? draft : null;
  const own = !!automation && automation.runAs.id === me?.id;
  const mode: Mode = !id
    ? "new"
    : automation && own && automation.viewerCan.includes("edit")
      ? "edit"
      : "readonly";
  const readonly = mode === "readonly";

  // A prefilled new form shows its values from the first render, and its initial equals them (nothing to discard).
  const firstValues = (): Values =>
    !id && !draftId && prefill
      ? newFormStart({ zone: personZone, presetAction, presetWhen, fixedAgentId, prefill })
      : blank();
  const [initial, setInitial] = useState<Values>(firstValues);
  const [values, setValues] = useState<Values>(firstValues);
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [lastSave, setLastSave] = useState<CreateAutomationResponse | null>(null);
  // The version the form was loaded from: a live refetch must never move it, or a save would overwrite a change made
  // meanwhile instead of answering 409 (the "changed while you were editing" banner).
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const keepRef = useRef<HTMLButtonElement>(null);
  const loadedFor = useRef<string | null>(null);
  // The proposal this sheet just saved: it closes as "no longer open" a moment before the sheet does; never show that.
  const savedDraft = useRef<string | null>(null);

  // A fresh form each time the sheet opens on something else (new, an automation, a draft).
  const key = open ? (id ? `edit:${id}` : draftId ? `draft:${draftId}` : "new") : null;
  useEffect(() => {
    if (!key) {
      loadedFor.current = null;
      savedDraft.current = null;
      return;
    }
    const source = id ? automation : draftId ? draftView : "blank";
    if (!source || loadedFor.current === key) return;
    loadedFor.current = key;
    const start =
      source === "blank"
        ? newFormStart({ zone: personZone, presetAction, presetWhen, fixedAgentId, prefill })
        : "defaults" in source
          ? valuesOfDraft(source.defaults)
          : valuesOf(source);
    setInitial(start);
    setValues(start);
    setErrors({});
    setFormError(null);
    setConflict(false);
    setLastSave(null);
    setBaseVersion(source !== "blank" && "version" in source ? source.version : null);
    setConfirmDiscard(false);
  }, [key, id, draftId, automation, draftView, personZone, presetAction, presetWhen, fixedAgentId, prefill]);

  // A new automation picks the first usable bot (personal bots first, as the API lists them). A proposal (`?draft=`)
  // always keeps its own bot, and the functional update never replaces a bot already set in the same render.
  const bots = options.data?.bots ?? [];
  // ADR-0157, ADR-0173: only a personal agent keeps a watch or a review.
  const fixedKind = !!values.watch || !!values.review;
  const offered = fixedKind ? bots.filter((b) => b.personal) : bots;
  useEffect(() => {
    if (mode !== "new" || draftId || values.agentId || bots.length === 0) return;
    const pick = (v: Values) => {
      const next = withDefaultBot(v, bots);
      const b = bots.find((x) => x.id === next.agentId);
      return b ? withBotKind(next, b) : next;
    };
    setValues(pick);
    setInitial(pick);
  }, [mode, draftId, values.agentId, bots]);
  // A fixed bot (the Scheduled page) gets its kind's target and actions once the bots load.
  useEffect(() => {
    const b = fixedAgentId && mode === "new" ? bots.find((x) => x.id === fixedAgentId) : undefined;
    if (!b) return;
    setValues((v) => (v.agentId === fixedAgentId ? withBotKind(v, b) : v));
    setInitial((v) => (v.agentId === fixedAgentId ? withBotKind(v, b) : v));
  }, [mode, fixedAgentId, bots]);

  const bot =
    bots.find((b) => b.id === values.agentId) ??
    (automation ? { ...automation.agent, unitName: null, ready: true } : null) ??
    (draftView
      ? {
          ...draftView.bot,
          personal: draftView.defaults.target.kind === "dm",
          unitName: null,
          ready: true,
        }
      : null);
  const botName = bot?.displayName ?? "The bot";
  const caps = options.data?.caps;
  const maxRuns = caps?.maxRunsPerDayCap ?? AUTOMATION_LIMITS.maxRunsPerDayCeiling;
  // A saved automation's action is fixed (a digest included); a new one is the form's choice (D-16).
  const action: AutomationActionKind = automation ? automation.actionKind : values.action;
  const agentTurn = action === "agent_turn";
  const reminder = action === "reminder";
  const boardDateWhen = values.triggerKind === "schedule" && values.whenKind === "board_date";
  // "For each new item" shows only where the API allows fan-out (PD-05; never before a date: its cards are the items).
  const fanOutOn =
    !boardDateWhen &&
    fanOutAllowed({
      actionKind: action,
      triggerKind: values.triggerKind,
      targetKind: values.target.kind,
    });
  // D-24: the server says whether a model per automation ships (the 07.24-05 spike); without it Model never renders.
  const modelPerAutomation = options.data?.modelPerAutomation === true;
  const sections = editorSectionsOf({
    action,
    personal: !!bot?.personal,
    triggerKind: values.triggerKind,
    whenKind: values.whenKind,
    targetKind: values.target.kind,
    modelPerAutomation,
    watch: !!values.watch,
    review: !!values.review,
  });
  const has = (s: EditorSection) => sections.includes(s);
  const catalog = useModels().data?.models;
  const agentRow = agents?.find((x) => x.id === values.agentId);
  const botModel = agentRow ? { provider: agentRow.modelProvider, modelId: agentRow.modelId } : null;
  const formModel = has("model") ? values.model : null;
  const modelState = modelFieldStateOf({
    model: formModel,
    targetKind: values.target.kind,
    whenKind: values.whenKind,
    catalog,
    personal: !!bot?.personal,
  });
  const targetOptions = useTargetOptions(open && !readonly && values.agentId ? values.agentId : null);
  const names = targetNamesOf(namedTargetOf(values, !!bot?.personal), targetOptions.data?.conversations);

  const cron =
    values.triggerKind === "schedule" && values.whenKind === "repeats"
      ? scheduleToCron(values.schedule)
      : null;
  const livePreview = useSchedulePreview(
    open && !readonly && tab === "settings" && cron ? { cron, timeZone: values.schedule.timeZone } : null,
  );
  // Read-only (a manager), nothing is edited: the stored next run is the preview (the preview route is a creator's).
  const preview: typeof livePreview =
    readonly && automation?.nextRunAt && automation.status === "active"
      ? { state: "ok", next: [automation.nextRunAt] }
      : livePreview;
  const dirty = !same(values, initial);

  function set(patch: Partial<Values>) {
    setValues((v) => {
      const next = { ...v, ...patch };
      if (next.agentId !== v.agentId || next.action !== v.action || next.triggerKind !== v.triggerKind)
        delete next.preapprovedTools;
      return next;
    });
    setErrors({});
    setFormError(null);
  }

  function pickBot(agentId: string) {
    const next = bots.find((b) => b.id === agentId);
    // A personal bot delivers only to the person's DM; any bot change re-picks the conversation.
    const target: TargetValue = next?.personal
      ? { ...EMPTY_TARGET, kind: "dm" }
      : values.target.kind === "dm"
        ? EMPTY_TARGET
        : { ...EMPTY_TARGET, kind: values.target.kind === "thread" ? "channel" : values.target.kind };
    // A team bot's automation moved to a personal agent starts like a new one: a new chat each run (D-15).
    const dmDelivery = next?.personal && !bot?.personal ? dmDeliveryOf(null) : values.dmDelivery;
    // Remind me is a personal agent's (D-16): a team bot's automation always runs it.
    set({
      agentId,
      target,
      dmDelivery,
      // Another bot lists other boards (a team bot only those it is a member of): Before a date re-picks its board.
      boardDate: { ...values.boardDate, boardId: "", fieldKey: "" },
      ...(next && !next.personal ? { action: "agent_turn" as const } : {}),
    });
  }

  /** A model of its own on a DM forces a new chat each run (D-24); back to the agent's model keeps the choice. */
  function pickModel(model: AutomationModel | null) {
    set(model && values.target.kind === "dm" ? { model, dmDelivery: "new_chat" } : { model });
  }

  /** Leaving Before a date, a personal agent's form goes back to its chats (its board was only the source, D-34). */
  function pickWhenKind(whenKind: WhenKindValue) {
    const back = bot?.personal && whenKind !== "board_date" && values.target.kind !== "dm";
    set(back ? { whenKind, target: { ...EMPTY_TARGET, kind: "dm" } } : { whenKind });
  }

  /** Remind me is always a schedule to the person (D-16); the other sections keep their values for Have the agent do it. */
  function pickAction(next: ActionValue) {
    set(next === "reminder" ? { action: next, triggerKind: "schedule" } : { action: next });
  }

  function requestClose() {
    if (!readonly && dirty && (mode !== "new" || values.name || values.instructions || values.reminderNote)) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }

  /** The first run's local day in the schedule's zone (the preview's first run, else today there), for Ends on. */
  function firstRunDay(): string | null {
    const zone = values.schedule.timeZone;
    if (!isKnownTimeZone(zone)) return null;
    const first = preview.state === "ok" ? preview.next[0] : undefined;
    return localDateOf(first ? new Date(first) : new Date(), zone);
  }

  function validate(): {
    trigger: AutomationTriggerInput;
    target: AutomationTarget;
    runs: number;
    fanOut: AutomationFanOutInput | undefined;
    escalation: EscalationTarget[] | undefined;
    watch: AutomationWatch | undefined;
    review: Required<AppReviewChange> | undefined;
  } | null {
    const e: Errors = {};
    const name = values.name.trim();
    if (!name) e.name = reminder ? "Give the reminder a name" : "Give the automation a name";
    else if (name.length > AUTOMATION_LIMITS.nameMax) e.name = "Keep it under 120 characters";
    if (!values.agentId) e.agent = "Pick a bot";
    if (reminder) {
      if (values.reminderNote.trim().length > REMINDER_NOTE_MAX)
        e.reminderNote = `Keep it under ${REMINDER_NOTE_MAX} characters`;
    } else {
      const instructions = values.instructions.trim();
      if (!instructions && !values.review) e.instructions = "Write the instructions";
      else if (instructions.length > AUTOMATION_LIMITS.instructionsMax)
        e.instructions = "Keep them under 4000 characters";
    }
    const s: ScheduleErrors = {};
    const boardDate = values.triggerKind === "schedule" && values.whenKind === "board_date";
    if (values.triggerKind === "schedule" && values.whenKind === "once") {
      const oe = onceErrors(values.once, new Date());
      if (Object.keys(oe).length > 0) e.once = oe;
    } else if (boardDate) {
      const be = boardDateErrors(values.boardDate);
      if (Object.keys(be).length > 0) e.boardDate = be;
      const zone = values.boardDate.timeZone;
      const ends = endsOnError(values.endsOn, isKnownTimeZone(zone) ? localDateOf(new Date(), zone) : null);
      if (ends) e.endsOn = ends;
    } else if (values.triggerKind === "schedule") {
      const v = values.schedule;
      if (v.preset === "weekly" && v.days.length === 0) s.days = "Pick at least one day";
      if (
        v.preset !== "hourly" &&
        v.preset !== "custom" &&
        v.preset !== "every_minutes" &&
        !/^\d{2}:\d{2}$/.test(v.time)
      )
        s.time = "Enter a time";
      if (!isKnownTimeZone(v.timeZone)) s.timeZone = "Pick a time zone from the list";
      if (v.preset === "custom" && !v.cron.trim()) s.cron = "That schedule isn't valid";
      if (preview.state === "error" && !s.timeZone && !s.cron) {
        if (preview.code === "invalid_cron") s.cron = "That schedule isn't valid";
        else if (preview.code === "invalid_time_zone") s.timeZone = "Pick a time zone from the list";
      }
      if (Object.keys(s).length > 0) e.schedule = s;
      const ends = endsOnError(values.endsOn, firstRunDay());
      if (ends) e.endsOn = ends;
    } else {
      const ie = inboundErrors(values.inbound);
      if (Object.keys(ie).length > 0) e.inbound = ie;
      const me = values.triggerKind === "mail" ? mailboxErrors(values.mailbox) : {};
      if (Object.keys(me).length > 0) e.mailbox = me;
    }
    const t: TargetErrors = {};
    // A reminder is the person's own: their DM, whatever the hidden Deliver to holds (D-16); before a date, the board.
    const target = formTargetOf(values, reminder);
    if (!target && !boardDate) {
      if (!values.target.conversationId)
        t.conversation = values.target.kind === "board" ? "Pick a board" : "Pick a channel";
      else t.column = "Pick a column";
      e.target = t;
    }
    // A saved model the organization removed: saving needs another choice (UI-SPEC § 8.3).
    if (modelState.error) e.model = modelState.error;
    const raw = values.maxRunsPerDay.trim();
    const typed = Number(raw);
    const runsOk = /^\d+$/.test(raw) && typed >= 1 && typed <= maxRuns;
    // Without the Limits section (a reminder) the hidden value is never the person's to fix: the default goes.
    if (!runsOk && has("limits")) e.maxRunsPerDay = `Use a whole number from 1 to ${maxRuns}`;
    const runs = runsOk ? typed : Math.min(AUTOMATION_LIMITS.maxRunsPerDayDefault, maxRuns);
    const fan = fanOutForSave({
      allowed: fanOutOn,
      value: values.fanOut,
      initial: mode === "new" ? null : initial.fanOut,
    });
    if (!fan.ok) e.fanOut = fan.errors;
    const watch = values.watch ? watchOf(values.watch) : undefined;
    if (typeof watch === "string") e.watch = watch;
    const review = values.review ? reviewOf(values.review) : undefined;
    if (typeof review === "string") e.review = review;
    setErrors(e);
    if (Object.keys(e).length > 0) return null;
    // A schedule the preview refused (too frequent) is refused by the save the same way: say it before asking.
    if (
      values.triggerKind === "schedule" &&
      values.whenKind === "repeats" &&
      preview.state === "error" &&
      preview.code === "schedule_too_frequent"
    ) {
      setFormError(
        `Runs can be at most every ${preview.minMinutes ?? caps?.minScheduleMinutes ?? AUTOMATION_LIMITS.minScheduleMinutesDefault} minutes in this workspace.`,
      );
      return null;
    }
    const trigger = triggerOf(values);
    if (!trigger || !target) {
      setFormError("Couldn't save the automation. Try again.");
      return null;
    }
    const escalation =
      agentTurn && !fixedKind
        ? escalationForSave({ value: values.escalation, initial: mode === "new" ? null : initial.escalation })
        : undefined;
    return {
      trigger,
      target,
      runs,
      fanOut: fan.ok ? fan.fanOut : undefined,
      escalation,
      watch: typeof watch === "string" ? undefined : watch,
      review: typeof review === "string" ? undefined : review,
    };
  }

  const errorCtx = () => ({
    bot: botName,
    conversation:
      names.conversation ||
      values.target.label ||
      (values.target.kind === "dm" ? "your DM" : "this conversation"),
    ...(caps ? { maxAutomations: caps.maxAutomationsPerUser, minMinutes: caps.minScheduleMinutes } : {}),
  });

  const newTitle = titleOverride
    ? // The Scheduled page's title follows the action if the person switches it in the sheet.
      presetAction && values.action !== presetAction
      ? reminder
        ? "New reminder"
        : "New task"
      : titleOverride
    : "New automation";
  const submitLabel =
    mode === "new"
      ? reminder
        ? "Create reminder"
        : titleOverride
          ? "Create task"
          : "Create automation"
      : reminder
        ? "Save reminder"
        : "Save changes";

  async function submit() {
    const ok = validate();
    if (!ok) return;
    const name = values.name.trim();
    try {
      if (mode === "new") {
        const body = createRequestOf({
          name,
          agentId: values.agentId,
          instructions: values.instructions,
          action: reminder ? "reminder" : "agent_turn",
          reminderNote: values.reminderNote,
          trigger: ok.trigger,
          target: ok.target,
          maxRunsPerDay: ok.runs,
          inbound: values.inbound,
          fromApprovalId: draftId && draftView ? draftId : null,
          preapprovedTools: values.preapprovedTools,
          fanOut: ok.fanOut,
          escalation: ok.escalation,
          personal: !!bot?.personal,
          dmDelivery: values.dmDelivery,
          model: formModel,
          modelPerAutomation,
          watch: ok.watch,
          appReview:
            values.review && ok.review
              ? {
                  appId: values.review.of.appId,
                  collection: values.review.of.collection,
                  projectId: values.review.of.projectId,
                  ...ok.review,
                }
              : undefined,
        });
        const res = await save.mutateAsync({ body });
        // A webhook's secret leaves the mutation cache at once (07.6-18): it lives only in this sheet's state.
        if (res.webhookSecret) save.reset();
        setLastSave(res);
        const a = res.automation;
        const zone = scheduleOf(a)?.timeZone;
        toast.success(
          a.nextRunAt && zone
            ? `Created “${a.name}”. First run ${formatRunInstant(a.nextRunAt, zone)}.`
            : `Created “${a.name}”.`,
        );
        if (body.fromApprovalId) savedDraft.current = body.fromApprovalId;
        if (res.webhookSecret) {
          // The sheet stays open on the new automation: the reveal dialog, then its endpoint panel.
          const next = valuesOf(a);
          loadedFor.current = `edit:${a.id}`;
          setBaseVersion(a.version);
          setInitial(next);
          setValues(next);
          onCreated(a, { keepOpen: true });
          return;
        }
        loadedFor.current = null;
        onCreated(a);
        return;
      }
      if (!automation) return;
      const body: UpdateAutomationRequest = {
        expectedVersion: baseVersion ?? automation.version,
      };
      if (agentTurn && ok.trigger.kind === "schedule" && values.preapprovedTools !== undefined)
        body.preapprovedTools = values.preapprovedTools;
      if (name !== initial.name.trim()) body.name = name;
      if (values.agentId !== initial.agentId) body.agentId = values.agentId;
      if (reminder) {
        if (values.reminderNote.trim() !== initial.reminderNote.trim())
          body.reminderNote = values.reminderNote.trim();
      } else if (values.instructions.trim() !== initial.instructions.trim()) {
        body.instructions = values.instructions.trim() || REVIEW_INSTRUCTIONS;
      }
      const scheduleChanged =
        values.whenKind !== initial.whenKind ||
        (values.whenKind === "once"
          ? !same(values.once, initial.once)
          : values.whenKind === "board_date"
            ? !same(values.boardDate, initial.boardDate) || values.endsOn !== initial.endsOn
            : !same(values.schedule, initial.schedule) || values.endsOn !== initial.endsOn);
      if (
        values.triggerKind !== initial.triggerKind ||
        (values.triggerKind === "schedule" && scheduleChanged) ||
        (values.triggerKind === "mail" && !same(values.mailbox, initial.mailbox))
      )
        body.trigger = ok.trigger;
      if (
        !same(formTargetOf(values, reminder), formTargetOf(initial, reminder)) ||
        (!reminder && !boardDateWhen && !same(values.target, initial.target)) ||
        body.agentId
      )
        body.target = ok.target;
      if (ok.trigger.kind === "schedule") {
        if (initial.triggerKind !== "schedule") body.inbound = null;
      } else if (body.trigger || body.target || !same(values.inbound, initial.inbound)) {
        body.inbound = inboundOf(values.inbound, ok.target.kind);
      }
      if (ok.watch && !same(values.watch, initial.watch)) body.watch = ok.watch;
      if (ok.review && !same(values.review, initial.review)) body.appReview = ok.review;
      if (values.maxRunsPerDay.trim() !== initial.maxRunsPerDay.trim()) body.maxRunsPerDay = ok.runs;
      if (ok.fanOut) body.fanOut = ok.fanOut;
      if (ok.escalation) body.escalation = ok.escalation;
      const dmDelivery = dmDeliveryForSave({
        personal: !!bot?.personal,
        agentTurn,
        targetKind: ok.target.kind,
        value: values.dmDelivery,
        stored: { dmDelivery: initial.dmDelivery, retargeted: !!body.agentId || !!body.target },
      });
      if (dmDelivery) body.dmDelivery = dmDelivery;
      // D-24: only while the server offers it; null goes back to the agent's model (also when Model no longer applies).
      if (modelPerAutomation && !same(formModel, initial.model)) body.model = formModel;
      const res = await save.mutateAsync({ id: automation.id, body });
      if (res.webhookSecret) save.reset();
      setLastSave(res);
      const next = valuesOf(res.automation);
      setBaseVersion(res.automation.version);
      setInitial(next);
      setValues(next);
      toast.success(`Saved “${res.automation.name}”.`);
    } catch (err) {
      if (isApiError(err, 409) && err.code === "version") {
        setConflict(true);
        return;
      }
      if (
        isApiError(err, 400) &&
        err.code === "bad_request" &&
        (err.details as { max?: number } | null)?.max
      ) {
        setErrors({ maxRunsPerDay: `Use a whole number from 1 to ${(err.details as { max: number }).max}` });
        return;
      }
      // Someone chosen can't read the target or left (PD-15): said under the picker, not as a form notice.
      if (isApiError(err, 400) && err.code === "escalation_not_allowed") {
        setErrors({ escalation: automationErrorText(err, errorCtx()) });
        return;
      }
      if (isApiError(err, 400) && (err.code === "watch_never_runs" || err.code === "watch_too_often")) {
        setErrors({ watch: automationErrorText(err, errorCtx()) });
        return;
      }
      // 07.24 (D-13, D-14): the server's clock decides the time limits; say it under the field it is about.
      if (isApiError(err, 400) && err.code === "once_too_soon") {
        setErrors({ once: { time: ONCE_TOO_SOON } });
        return;
      }
      if (isApiError(err, 400) && err.code === "once_too_far") {
        setErrors({ once: { date: ONCE_TOO_FAR } });
        return;
      }
      if (isApiError(err, 400) && err.code === "ends_before_first_run") {
        setErrors({ endsOn: automationErrorText(err, errorCtx()) });
        return;
      }
      // 07.24 (D-15, D-17): a removed model, an unreadable board or an unknown date field, under their field.
      if (isApiError(err, 400) && err.code === "model_not_allowed" && has("model")) {
        // Model shows only for a personal agent, so the sentence names the agent's model.
        setErrors({ model: automationErrorText(err, errorCtx()) });
        return;
      }
      if (isApiError(err, 400) && err.code === "board_not_readable" && boardDateWhen) {
        setErrors({ boardDate: { board: automationErrorText(err, errorCtx()) } });
        return;
      }
      if (isApiError(err, 400) && err.code === "board_date_field_unknown" && boardDateWhen) {
        setErrors({ boardDate: { field: automationErrorText(err, errorCtx()) } });
        return;
      }
      setFormError(automationErrorText(err, errorCtx()));
    }
  }

  async function reload() {
    const fresh = await detail.refetch();
    if (fresh.data) {
      const start = valuesOf(fresh.data);
      setBaseVersion(fresh.data.version);
      setInitial(start);
      setValues(start);
    }
    setConflict(false);
    setFormError(null);
    setErrors({});
  }

  // Pause and Resume bump the version: the form's base follows when it was loaded from the version they changed.
  const doPause = (a: Automation) =>
    pause.mutate(a.id, {
      onSuccess: (r) => {
        setBaseVersion((v) => baseVersionAfter(v, a.version, r.version));
        toast(`Paused “${a.name}”.`);
      },
      onError: (err) => toast.error(errorMessage(err)),
    });
  const doResume = (a: Automation) =>
    resume.mutate(a.id, {
      onSuccess: (r) => {
        setBaseVersion((v) => baseVersionAfter(v, a.version, r.version));
        toast(resumedText(r));
      },
      onError: (err) => toast.error(errorMessage(err)),
    });
  const doRun = (a: Automation) =>
    runNow.mutate(a.id, {
      onSuccess: () =>
        toast(`Running “${a.name}” now.`, {
          action: { label: "Open runs", onClick: () => onOpenRuns(a.id) },
        }),
      onError: (err) => toast.error(errorMessage(err)),
    });

  const title =
    mode === "new"
      ? newTitle
      : automation
        ? mode === "edit"
          ? `Edit “${automation.name}”`
          : `“${automation.name}”`
        : "Automation";
  const notFound = !!id && detail.isError;
  // A proposal that is no longer pending (decided, expired, not the viewer's) has nothing to edit.
  const draftGone = draft?.state === "gone" && savedDraft.current !== draftId ? draft : null;
  const loading = (!!id && detail.isPending) || draft?.state === "loading";
  const noBots = mode === "new" && options.isSuccess && bots.length === 0;
  const id_ = (k: string) => `automation-editor-${k}`;
  const instructionsLength = values.instructions.length;
  const ownerName = automation?.runAs.displayName ?? me?.name ?? "";
  const dailyLimit = values.agentId ? options.data?.botDailyLimit[values.agentId] : undefined;
  const runsRaw = values.maxRunsPerDay.trim();
  const expectedTurns = boardDateWhen
    ? // Before a date runs once a day on up to BOARD_DATE_CARDS_PER_RUN cards, one turn each (a reminder starts none).
      agentTurn
      ? BOARD_DATE_CARDS_PER_RUN
      : null
    : /^\d+$/.test(runsRaw) && Number(runsRaw) >= 1
      ? expectedTurnsPerDay({
          schedule: values.triggerKind === "schedule" ? values.schedule : null,
          maxRunsPerDay: Number(runsRaw),
          fanOutPerDay: fanOutPerDayOf(fanOutOn, values.fanOut),
        })
      : null;
  const showTabs = !!id && !!automation;

  return (
    <>
      <Sheet open={open} onOpenChange={(o) => !o && requestClose()}>
        <SheetContent
          side="right"
          showClose={false}
          className="w-full max-w-full sm:w-[40rem] sm:max-w-[92vw]"
          data-testid="automation-editor"
          data-mode={mode}
        >
          <div className="grid gap-3 border-b px-5 py-4">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <SheetTitle className="truncate" data-testid="automation-editor-title">
                  {title}
                </SheetTitle>
                <SheetDescription className="mt-0.5">
                  A standing order a bot carries out on a schedule or when something arrives.
                </SheetDescription>
              </div>
              <SheetClose
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Close"
                    className="-my-1 -mr-2 shrink-0 text-muted-foreground max-md:size-11"
                  />
                }
              >
                <X />
              </SheetClose>
            </div>
            {showTabs ? (
              <Tabs value={tab} onValueChange={(v) => onTab(v === "runs" ? "runs" : "settings")}>
                <TabsList aria-label="Automation" className="max-md:h-auto max-md:w-full">
                  <TabsTrigger
                    value="settings"
                    className="max-md:h-11 max-md:flex-1"
                    data-testid="automation-tab-settings"
                  >
                    Settings
                  </TabsTrigger>
                  <TabsTrigger
                    value="runs"
                    className="max-md:h-11 max-md:flex-1"
                    data-testid="automation-tab-runs"
                  >
                    Runs
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            ) : null}
          </div>

          {automation && automation.status !== "active" ? (
            <StatusBanner
              automation={automation}
              own={own}
              busy={resume.isPending}
              onResume={() => doResume(automation)}
            />
          ) : null}

          {/* Read-only, every control is disabled: the body itself takes the keyboard so it still scrolls (axe). */}
          <div
            className="scrollbar-thin grid min-h-0 flex-1 content-start gap-7 overflow-y-auto px-5 py-5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
            {...(readonly ? { tabIndex: 0, role: "region", "aria-label": "Automation settings" } : {})}
          >
            {notFound ? (
              <EmptyState
                icon={Zap}
                title="This automation doesn't exist or you can't open it"
                description="It may have been deleted."
                className="py-10"
              >
                <Button variant="outline" className={TOUCH} onClick={onClose}>
                  Back to automations
                </Button>
              </EmptyState>
            ) : draftGone ? (
              <DraftGone automationId={draftGone.automationId} onClose={onClose} />
            ) : loading ? (
              <EditorSkeleton />
            ) : tab === "runs" && automation ? (
              <RunHistory automation={automation} highlight={runId} />
            ) : (
              <>
                {draftView && mode === "new" ? (
                  <DraftBanner bot={draftView.botName} conversation={draftView.conversationName} />
                ) : null}
                {conflict ? (
                  <div
                    role="alert"
                    data-testid="automation-conflict"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800 text-sm dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300"
                  >
                    <span>This automation changed while you were editing.</span>
                    <Button size="sm" variant="outline" className={TOUCH} onClick={() => void reload()}>
                      Reload
                    </Button>
                  </div>
                ) : null}
                {formError ? (
                  <p
                    role="alert"
                    data-testid="automation-form-error"
                    className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800 text-sm dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300"
                  >
                    <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
                    <span className="min-w-0">{formError}</span>
                  </p>
                ) : null}
                {noBots ? (
                  <div
                    role="note"
                    className="grid justify-items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800 text-sm dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300"
                  >
                    <span>You have no bot that can run automations.</span>
                    <Link
                      href="/bots"
                      className={cn(buttonVariants({ size: "sm", variant: "outline" }), TOUCH)}
                    >
                      Create a personal bot
                    </Link>
                  </div>
                ) : null}

                {has("action") ? (
                  <SheetSection title="Action">
                    <ActionStep
                      value={values.action}
                      onChange={pickAction}
                      agentName={botName}
                      locked={mode !== "new"}
                      disabled={readonly}
                    />
                  </SheetSection>
                ) : null}

                <SheetSection title="Basics">
                  <div className="grid gap-4">
                    <FormField id={id_("name")} label={reminder ? "Reminder" : "Name"} error={errors.name}>
                      <Input
                        id={id_("name")}
                        data-testid="automation-name-input"
                        placeholder={reminder ? "e.g. Call the accountant" : "e.g. Weekly sales report"}
                        value={values.name}
                        maxLength={AUTOMATION_LIMITS.nameMax + 20}
                        disabled={readonly}
                        onChange={(e) => set({ name: e.target.value })}
                        aria-invalid={!!errors.name}
                        aria-describedby={describedBy(id_("name"), errors.name)}
                        className={TOUCH}
                      />
                    </FormField>
                    <FormField id={id_("bot")} label="Bot" error={errors.agent}>
                      <Select
                        items={offered.map((b) => ({ value: b.id, label: botLabel(b) }))}
                        value={bots.some((b) => b.id === values.agentId) ? values.agentId : null}
                        onValueChange={(v) => v && pickBot(String(v))}
                        // A fixed agent (the Scheduled page) and a reminder's own agent are shown read-only (D-16, D-20).
                        disabled={readonly || options.isPending || !!fixedAgentId || reminder}
                      >
                        <SelectTrigger
                          id={id_("bot")}
                          data-testid="automation-bot"
                          placeholder={readonly && automation ? automation.agent.displayName : "Pick a bot"}
                          aria-invalid={!!errors.agent}
                          aria-describedby={describedBy(id_("bot"), errors.agent)}
                          className={TOUCH}
                        />
                        <SelectContent>
                          {offered.map((b) => (
                            <SelectItem
                              key={b.id}
                              value={b.id}
                              disabled={!b.ready}
                              data-testid="automation-bot-option"
                              className="max-md:min-h-11"
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <BotAvatar
                                  name={b.displayName}
                                  avatar={agents?.find((x) => x.id === b.id)?.avatarUrl ?? null}
                                  seed={b.id}
                                  size="sm"
                                  className="size-5 rounded-md text-[9px]"
                                />
                                <span className="truncate">{botLabel(b)}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </FormField>
                    {reminder ? (
                      <FormField
                        id={id_("note")}
                        label="Note (optional)"
                        error={errors.reminderNote}
                        hint="Shown in the notice."
                      >
                        <Textarea
                          id={id_("note")}
                          data-testid="automation-reminder-note"
                          rows={3}
                          maxLength={REMINDER_NOTE_MAX}
                          value={values.reminderNote}
                          disabled={readonly}
                          onChange={(e) => set({ reminderNote: e.target.value })}
                          aria-invalid={!!errors.reminderNote}
                          aria-describedby={describedBy(id_("note"), errors.reminderNote, "hint")}
                          className="max-h-60 min-h-20 field-sizing-content"
                        />
                      </FormField>
                    ) : (
                      <FormField
                        id={id_("instructions")}
                        label={values.review ? "What matters most" : "Instructions"}
                        error={errors.instructions}
                        hint={
                          <span className="flex justify-between gap-3">
                            <span>
                              {values.review
                                ? `It reads “${values.review.of.appName}” and looks into it in ${values.review.of.projectName}, without changing anything.`
                                : `${botName} follows these each time it runs.`}
                            </span>
                            {instructionsLength >= COUNTER_FROM ? (
                              <span className="tabular-nums">
                                {instructionsLength} / {AUTOMATION_LIMITS.instructionsMax}
                              </span>
                            ) : null}
                          </span>
                        }
                      >
                        <Textarea
                          id={id_("instructions")}
                          data-testid="automation-instructions"
                          rows={6}
                          placeholder="What should the bot do each time?"
                          value={values.instructions}
                          disabled={readonly}
                          onChange={(e) => set({ instructions: e.target.value })}
                          aria-invalid={!!errors.instructions}
                          aria-describedby={describedBy(id_("instructions"), errors.instructions, "hint")}
                          className="max-h-[22rem] min-h-36 field-sizing-content"
                        />
                      </FormField>
                    )}
                  </div>
                </SheetSection>

                <SheetSection title="When">
                  <TriggerStep
                    form={{
                      triggerKind: values.triggerKind,
                      schedule: values.schedule,
                      setTriggerKind: (triggerKind) => set({ triggerKind }),
                      setSchedule: (schedule) => {
                        // Picking an interval pre-fills runs a day (PD-04); loading or other edits never do.
                        const runs = runsPerDayPrefill(values.schedule, schedule, maxRuns);
                        set(
                          runs === null || fixedKind
                            ? { schedule }
                            : { schedule, maxRunsPerDay: String(runs) },
                        );
                      },
                      scheduleErrors: errors.schedule ?? {},
                      preview,
                      disabled: readonly,
                      minMinutes: caps?.minScheduleMinutes,
                      automation: automation ?? lastSave?.automation ?? null,
                      inbound: values.inbound,
                      setInbound: (inbound) => set({ inbound }),
                      inboundErrors: errors.inbound ?? {},
                      mailbox: values.mailbox,
                      setMailbox: (mailbox) => set({ mailbox }),
                      mailboxErrors: errors.mailbox ?? {},
                      targetKind: values.target.kind,
                      botName,
                      dropSecret: () => setLastSave((s) => (s ? { automation: s.automation } : s)),
                      whenKind: values.whenKind,
                      setWhenKind: pickWhenKind,
                      once: values.once,
                      setOnce: (once) => set({ once }),
                      onceErrors: errors.once ?? {},
                      endsOn: values.endsOn,
                      setEndsOn: (endsOn) => set({ endsOn }),
                      endsOnError: errors.endsOn,
                      reminder,
                      watch: fixedKind,
                      boardDate: values.boardDate,
                      setBoardDate: (boardDate) => set({ boardDate }),
                      boardDateErrors: errors.boardDate ?? {},
                      agentId: readonly ? null : values.agentId || null,
                      personal: !!bot?.personal,
                    }}
                    canWebhook={options.data?.canWebhook ?? false}
                    lastSave={lastSave}
                    mode={mode}
                  />
                  {values.oldSchedule ? (
                    <p
                      className="mt-2 text-[12px] text-muted-foreground leading-4"
                      data-testid="automation-old-schedule"
                    >
                      {`The old schedule was: “${values.oldSchedule}”. Set it here.`}
                    </p>
                  ) : null}
                </SheetSection>

                {has("watch") && values.watch ? (
                  <SheetSection title="Alerts">
                    <div className="grid gap-2">
                      <WatchFields
                        value={values.watch}
                        onChange={(watch) => set({ watch })}
                        error={errors.watch}
                        disabled={readonly}
                      />
                      <DailyLimitWarning botName={botName} dailyLimit={dailyLimit} expected={expectedTurns} />
                    </div>
                  </SheetSection>
                ) : null}

                {has("review") && values.review ? (
                  <SheetSection title="In the morning">
                    <ReviewFields
                      value={values.review}
                      onChange={(next) =>
                        set({ review: values.review ? { ...next, of: values.review.of } : null })
                      }
                      error={errors.review}
                      disabled={readonly}
                    />
                  </SheetSection>
                ) : null}

                {has("reminder_line") ? (
                  <p className="text-[13px] text-muted-foreground" data-testid="automation-reminder-line">
                    Only you get this reminder.
                  </p>
                ) : null}

                {has("board_date_line") && boardDateLineOf({ personal: !!bot?.personal, action }) ? (
                  <p className="text-[13px] text-muted-foreground" data-testid="automation-board-date-line">
                    {boardDateLineOf({ personal: !!bot?.personal, action })}
                  </p>
                ) : null}

                {has("deliver") ? (
                  <SheetSection title="Deliver to">
                    <TargetPicker
                      agent={
                        bot ? { id: bot.id, displayName: bot.displayName, personal: bot.personal } : null
                      }
                      value={values.target}
                      onChange={(target) => set({ target })}
                      errors={errors.target ?? {}}
                      disabled={readonly}
                      automationName={values.name}
                      {...(agentTurn
                        ? {
                            dmDelivery: values.dmDelivery,
                            onDmDeliveryChange: (dmDelivery: AutomationDmDelivery) => set({ dmDelivery }),
                            forcedNewChat: modelState.forcedNewChat,
                          }
                        : {})}
                    />
                  </SheetSection>
                ) : null}

                {has("model") ? (
                  <SheetSection title="Model">
                    <ModelField
                      value={values.model}
                      onChange={pickModel}
                      bot={{ personal: !!bot?.personal, model: botModel }}
                      saved={initial.model}
                      targetKind={values.target.kind}
                      whenKind={values.whenKind}
                      error={errors.model}
                      disabled={readonly}
                    />
                  </SheetSection>
                ) : null}

                {!readonly &&
                !draftId &&
                agentTurn &&
                !fixedKind &&
                values.triggerKind === "schedule" &&
                values.agentId ? (
                  <ScheduledTools
                    key={values.agentId}
                    agentId={values.agentId}
                    previous={automation?.preapprovedTools}
                    selected={values.preapprovedTools}
                    onChange={(preapprovedTools) => set({ preapprovedTools })}
                  />
                ) : null}
                {has("fan_out") && (values.target.kind === "channel" || values.target.kind === "board") ? (
                  <SheetSection title="For each new item">
                    <FanOutSection
                      value={values.fanOut}
                      onChange={(fanOut) => set({ fanOut })}
                      targetKind={values.target.kind}
                      conversationName={names.conversation}
                      columnName={names.column}
                      automationName={values.name}
                      errors={errors.fanOut ?? {}}
                      disabled={readonly}
                    />
                  </SheetSection>
                ) : null}

                {has("escalation") ? (
                  <SheetSection title="When it needs people">
                    <EscalationField
                      value={values.escalation}
                      onChange={(escalation) => set({ escalation })}
                      targetName={names.conversation}
                      error={errors.escalation}
                      disabled={readonly}
                    />
                  </SheetSection>
                ) : null}

                {has("run_as") ? (
                  <SheetSection title="Runs as">
                    <div className="grid gap-1.5" data-testid="automation-run-as">
                      <p className="flex items-center gap-2 text-sm">
                        <PrincipalAvatar kind="user" name={ownerName || "You"} className="size-6" />
                        <span className="font-medium">
                          {ownerName}
                          {mode === "readonly" && !own ? "" : " (you)"}
                        </span>
                      </p>
                      <p className="text-muted-foreground text-xs">
                        {mode === "readonly" && !own && automation
                          ? `Runs as ${automation.runAs.displayName}. Admins can pause or delete it, not run it as someone else.`
                          : `${botName} acts with your permissions. Its usage counts against your limits. Nobody else can run it as you.`}
                      </p>
                    </div>
                  </SheetSection>
                ) : null}

                {has("limits") ? (
                  <SheetSection title="Limits">
                    <div className="grid gap-2">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <label htmlFor={id_("runs")} className="font-medium text-sm">
                          Runs per day
                        </label>
                        <Input
                          id={id_("runs")}
                          data-testid="automation-runs-per-day"
                          inputMode="numeric"
                          value={values.maxRunsPerDay}
                          disabled={readonly}
                          onChange={(e) => set({ maxRunsPerDay: e.target.value })}
                          aria-invalid={!!errors.maxRunsPerDay}
                          aria-describedby={
                            errors.maxRunsPerDay ? `${id_("runs")}-error` : `${id_("runs")}-hint`
                          }
                          className={cn("w-24 text-right", TOUCH)}
                        />
                        <span id={`${id_("runs")}-hint`} className="text-muted-foreground text-xs">
                          Up to {maxRuns} in this workspace.
                        </span>
                      </div>
                      {errors.maxRunsPerDay ? (
                        <p id={`${id_("runs")}-error`} role="alert" className="text-[13px] text-destructive">
                          {errors.maxRunsPerDay}
                        </p>
                      ) : null}
                      <DailyLimitWarning botName={botName} dailyLimit={dailyLimit} expected={expectedTurns} />
                      <ul
                        className="grid gap-1 text-muted-foreground text-xs"
                        data-testid="automation-limits"
                      >
                        {dailyLimit !== undefined ? (
                          <li>
                            {dailyLimit === null
                              ? `${botName} has no daily limit.`
                              : `${botName} answers up to ${dailyLimit} times a day in total; runs count toward it.`}
                          </li>
                        ) : null}
                        <li>Pauses itself after 3 failed runs in a row.</li>
                        {caps ? (
                          <li>
                            Workspace limits: at most every {caps.minScheduleMinutes} minutes ·{" "}
                            {caps.maxAutomationsPerUser} automations each · {caps.maxInboundPerHour} incoming
                            items an hour.
                          </li>
                        ) : null}
                      </ul>
                    </div>
                  </SheetSection>
                ) : null}
              </>
            )}
          </div>

          {notFound || draftGone || loading ? null : (
            <Footer
              mode={mode}
              tab={tab}
              automation={automation}
              own={own}
              dirty={dirty}
              pending={save.isPending}
              runPending={runNow.isPending}
              disabled={noBots}
              submitLabel={submitLabel}
              onCancel={requestClose}
              onSubmit={() => void submit()}
              onRun={() => automation && doRun(automation)}
              onPause={() => automation && doPause(automation)}
              onResume={() => automation && doResume(automation)}
              onDelete={() => setDeleting(true)}
            />
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={confirmDiscard} onOpenChange={(o) => !o && setConfirmDiscard(false)}>
        <DialogContent initialFocus={keepRef} data-testid="automation-discard">
          <DialogHeader>
            <DialogTitle>Discard changes?</DialogTitle>
            <DialogDescription>Your edits to this automation are not saved.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              ref={keepRef}
              variant="outline"
              onClick={() => setConfirmDiscard(false)}
              className={TOUCH}
            >
              Keep editing
            </Button>
            <Button
              variant="destructive"
              className={TOUCH}
              onClick={() => {
                setConfirmDiscard(false);
                onClose();
              }}
            >
              Discard
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DeleteAutomationDialog
        automation={deleting ? automation : null}
        onClose={() => setDeleting(false)}
        onDeleted={() => {
          loadedFor.current = null;
          onClose();
        }}
      />
    </>
  );
}

/** The picker with the organization's people and teams, fetched only while the section is on screen. */
function EscalationField(props: {
  value: EscalationTargetView[];
  onChange: (next: EscalationTargetView[]) => void;
  targetName: string | null;
  error: string | undefined;
  disabled: boolean;
}) {
  const members = useMembers().data?.members ?? [];
  const units = useUnits().data?.units ?? [];
  // WR-04: the handles team bots hold (personal bots are never @mentioned, so they shadow nothing).
  const agents = useAgents().data?.agents;
  const takenHandles = useMemo(
    () => new Set((agents ?? []).filter((a) => a.scope !== "personal").map((a) => a.username.toLowerCase())),
    [agents],
  );
  return <EscalationPicker {...props} members={members} units={units} takenHandles={takenHandles} />;
}

function botLabel(b: AutomationOptions["bots"][number]): string {
  const where = b.personal ? " · your personal bot" : b.unitName ? ` · ${b.unitName}` : "";
  return `${b.displayName}${where}${b.ready ? "" : " · not ready"}`;
}

function EditorSkeleton() {
  return (
    <div className="grid gap-5" aria-busy="true" role="status" aria-label="Loading automation">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="grid gap-2">
          <Skeleton className="h-3.5 w-24 motion-reduce:animate-none" />
          <Skeleton className="h-9 w-full motion-reduce:animate-none" />
        </div>
      ))}
    </div>
  );
}

/**
 * Under runs a day (07.17, D-11, PD-19): when the turns this automation can use a day exceed the bot's daily limit, a
 * non-blocking amber note says so before saving. Saving stays possible; the limit still stops runs server-side.
 */
export function DailyLimitWarning({
  botName,
  dailyLimit,
  expected,
}: {
  botName: string;
  dailyLimit: number | null | undefined;
  expected: number | null;
}) {
  if (dailyLimit === null || dailyLimit === undefined || expected === null || expected <= dailyLimit)
    return null;
  return (
    <p
      role="status"
      data-testid="automation-daily-limit-warning"
      className="flex w-full items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900 leading-5 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0">
        {botName} can take {dailyLimit} turns a day. This automation can use up to {expected}. Raise the bot's
        daily limit in its sheet, or runs stop when it is reached.
      </span>
    </p>
  );
}

/** `?draft=` (UI-SPEC § Copy › Editor banners, R5): whose proposal this is, and that saving closes it. */
export function DraftBanner({ bot, conversation }: { bot: string; conversation: string }) {
  return (
    <p
      data-testid="automation-draft-banner"
      className="flex items-start gap-2 rounded-lg bg-brand-soft px-3 py-2 text-brand-soft-foreground text-sm"
    >
      <Zap className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0">
        {`From ${bot}'s proposal in ${conversation}. Saving creates it and closes the proposal.`}
      </span>
    </p>
  );
}

/**
 * `?draft=` of a proposal that is no longer pending (confirmed, discarded, expired, failed, or not the viewer's): nothing
 * to edit. Once confirmed, it opens what it created.
 */
export function DraftGone({ automationId, onClose }: { automationId: string | null; onClose: () => void }) {
  return (
    <EmptyState
      icon={Zap}
      title="This proposal is no longer open"
      description="It was confirmed, discarded or it expired."
      className="py-10"
    >
      <div className="flex flex-wrap justify-center gap-2" data-testid="automation-draft-gone">
        {automationId ? (
          <Link
            href={`/bots/automations?edit=${encodeURIComponent(automationId)}`}
            className={cn(buttonVariants({ variant: "outline" }), TOUCH)}
          >
            Open automation
          </Link>
        ) : null}
        <Button variant="outline" className={TOUCH} onClick={onClose}>
          Back to automations
        </Button>
      </div>
    </EmptyState>
  );
}

/**
 * Under the header when the automation is not active (UI-SPEC Surface 2): who paused it and when, or why it paused
 * itself (amber), with Resume for its owner only (a manager reads the sentence without the button: P-04).
 */
function StatusBanner({
  automation: a,
  own,
  busy,
  onResume,
}: {
  automation: Automation;
  own: boolean;
  busy: boolean;
  onResume: () => void;
}) {
  const me = useMe({ enabled: false }).data?.user.id ?? null;
  const attention = a.status === "needs_attention";
  const reason = a.lastRun?.reason
    ? runReasonSentence(a.lastRun.reason, {
        bot: a.agent.displayName,
        conversation: targetName(a, me),
        maxRunsPerDay: a.maxRunsPerDay,
      }).replace(/\.$/, "")
    : null;
  const text = attention
    ? `Paused after 3 failed runs.${reason ? ` Last reason: ${reason}.` : ""}`
    : a.pausedBy && a.pausedAt
      ? `Paused by ${a.pausedBy.displayName} on ${new Date(a.pausedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}.`
      : "Paused.";
  return (
    <div
      role="note"
      data-testid="automation-status-banner"
      data-status={a.status}
      className={cn(
        "mx-5 mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm",
        attention
          ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
          : "bg-muted/40 text-muted-foreground",
      )}
    >
      <span className="flex min-w-0 items-start gap-2">
        {attention ? (
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        ) : (
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
        )}
        <span className="min-w-0">{text}</span>
      </span>
      {own ? (
        <Button
          size="sm"
          variant="outline"
          className={TOUCH}
          disabled={busy}
          onClick={onResume}
          data-testid="automation-banner-resume"
        >
          {busy ? <Spinner /> : null}
          Resume
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The sticky footer per mode (UI-SPEC Surface 2): new `Cancel · Create automation`; own `Run now` (left) `Cancel ·
 * Save changes`; read-only (a manager on someone else's) `Pause` and `Delete…` only. Stacked full width at 390 with
 * the primary action first (Run now first in edit mode).
 */
function Footer({
  mode,
  tab,
  automation: a,
  own,
  dirty,
  pending,
  runPending,
  disabled,
  submitLabel,
  onCancel,
  onSubmit,
  onRun,
  onPause,
  onResume,
  onDelete,
}: {
  mode: Mode;
  tab: "settings" | "runs";
  automation: Automation | null;
  own: boolean;
  dirty: boolean;
  pending: boolean;
  runPending: boolean;
  disabled: boolean;
  /** "Create automation" / "Save changes"; 07.24: "Create reminder" / "Save reminder" / "Create task". */
  submitLabel: string;
  onCancel: () => void;
  onSubmit: () => void;
  onRun: () => void;
  onPause: () => void;
  onResume: () => void;
  onDelete: () => void;
}) {
  const can = (x: Automation["viewerCan"][number]) => !!a?.viewerCan.includes(x);
  const hasLeft = mode === "edit" && !!a && (can("run") || can("delete"));
  const wrap =
    "flex flex-col gap-2 border-t bg-muted/30 px-5 py-3 pb-[max(env(safe-area-inset-bottom),12px)] sm:flex-row sm:items-center";
  if (mode === "readonly") {
    const active = a?.status === "active";
    if (!a || (!can("pause") && !can("delete") && !(own && !active))) return null;
    return (
      <div className={wrap} data-testid="automation-footer">
        {active && can("pause") ? (
          <Button variant="outline" className={TOUCH} onClick={onPause} data-testid="automation-pause">
            <Pause /> Pause
          </Button>
        ) : null}
        {!active && own ? (
          <Button variant="outline" className={TOUCH} onClick={onResume} data-testid="automation-resume">
            Resume
          </Button>
        ) : null}
        {can("delete") ? (
          <Button
            variant="ghost"
            className={cn(
              "text-destructive hover:bg-destructive/10 hover:text-destructive sm:ml-auto",
              TOUCH,
            )}
            onClick={onDelete}
            data-testid="automation-delete"
          >
            <Trash2 /> Delete…
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className={wrap} data-testid="automation-footer">
      {mode === "edit" && a && can("run") ? (
        <Button
          variant="outline"
          className={cn("sm:mr-auto", TOUCH)}
          onClick={onRun}
          disabled={runPending}
          data-testid="automation-run-now"
        >
          {runPending ? <Spinner /> : <Play />}
          Run now
        </Button>
      ) : mode === "edit" && can("delete") ? (
        <Button
          variant="ghost"
          className={cn("text-destructive hover:bg-destructive/10 hover:text-destructive sm:mr-auto", TOUCH)}
          onClick={onDelete}
          data-testid="automation-delete"
        >
          <Trash2 /> Delete…
        </Button>
      ) : null}
      <Button
        variant="outline"
        className={cn("max-sm:order-last", !hasLeft && "sm:ml-auto", TOUCH)}
        onClick={onCancel}
      >
        Cancel
      </Button>
      {tab === "settings" ? (
        <Button
          className={TOUCH}
          onClick={onSubmit}
          disabled={pending || disabled || (mode === "edit" && !dirty)}
          data-testid="automation-submit"
        >
          {pending ? <Spinner /> : null}
          {submitLabel}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Delete confirmation (UI-SPEC § Copy): the run history goes, posted messages stay; a webhook's URL stops working.
 * Focus starts on Cancel.
 */
export function DeleteAutomationDialog({
  automation: a,
  onClose,
  onDeleted,
}: {
  automation: Automation | null;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const del = useDeleteAutomation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState<Automation | null>(a);
  useEffect(() => {
    if (a) setShown(a);
  }, [a]);
  const target = a ?? shown;
  const body = useMemo(
    () =>
      `It stops running and its run history is deleted. Messages it already posted stay.${
        target?.trigger.kind === "webhook" ? " Its webhook URL stops working." : ""
      }`,
    [target],
  );
  return (
    <Dialog open={!!a} onOpenChange={(o) => !o && !del.isPending && onClose()}>
      <DialogContent initialFocus={cancelRef} data-testid="automation-delete-dialog">
        <DialogHeader>
          <DialogTitle>Delete “{target?.name}”?</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="outline"
            className={TOUCH}
            disabled={del.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            className={TOUCH}
            disabled={del.isPending}
            data-testid="automation-delete-confirm"
            onClick={() =>
              target &&
              del.mutate(target.id, {
                onSuccess: () => {
                  toast(`Deleted “${target.name}”.`);
                  onClose();
                  onDeleted?.();
                },
                onError: (err) => toast.error(errorMessage(err)),
              })
            }
          >
            {del.isPending ? <Spinner /> : null}
            Delete automation
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
