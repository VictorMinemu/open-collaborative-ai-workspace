import { z } from "zod";
import type { PoolProvider } from "./account-pool";
import { AUTOMATION_LIMITS, AutomationTimeZone, BackgroundFailureCause, ClockTime } from "./automations";
import { Id, IsoDateTime } from "./common";

// Phase 07.24 (D-05 … D-09, D-25, D-29, D-30): notices are per-person records, never chat messages. The server composes
// every title from a fixed sentence plus names; the only free text is the body of an agent or reminder notice (plain
// text, ≤ 500, never Markdown, never audited, never searchable).

// ---------------------------------------------------------------- kinds (D-06, UI-SPEC § 6.7)

export const NoticeSource = z.enum(["agent", "automation", "task", "reminder", "system", "follow_up"]);
export type NoticeSource = z.infer<typeof NoticeSource>;

/** The closed list of notice kinds (outline § 3.4). */
export const NoticeKind = z.enum([
  "agent.notice",
  "automation.run_failed",
  "automation.paused",
  "automation.budget_hit",
  "automation.model_refused",
  "automation.done",
  "task.finished",
  "task.stopped",
  "reminder",
  "system.account_needs_sign_in",
  "system.setup_token_expiring",
  "system.agent_chat_opened",
  "digest.daily",
  "follow_up.due",
  // Phase 07.26 (UI-SPEC § 7.6): appended, so every earlier position stays.
  "onboarding.paused",
  "connector.proposed",
  "connector.approved",
  "connector.rejected",
  "connector.expired",
  // Phase 07.27 (UI-SPEC § 13, CD-5): appended, so every earlier position stays.
  "skill.offered",
  "skill.required",
  "skill.review_requested",
  "skill.review_decided",
  "approval.waiting",
  "work_session.scratch_expiring",
  "messaging.assigned",
  "meeting.due",
  "usage.budget",
  "work_session.follow",
  "connections.advanced_requested",
  // ADR-0154: appended. Someone asks the owner of a device to allow a session on it.
  "work_session.host_request",
]);
export type NoticeKind = z.infer<typeof NoticeKind>;

/** Private session notices carry the occurrence to the owner. The subscription epoch stays on the server. */
export const WorkSessionFollowEvent = z.enum([
  "waiting_approval",
  "task_completed",
  "task_failed",
  "mention",
  "prompt_completed",
  "device_disconnected",
]);
export type WorkSessionFollowEvent = z.infer<typeof WorkSessionFollowEvent>;
export const WorkSessionFollowSource = z.strictObject({
  userId: Id,
  sessionId: Id,
  event: WorkSessionFollowEvent,
  sourceId: Id,
  epoch: Id,
});
export type WorkSessionFollowSource = z.infer<typeof WorkSessionFollowSource>;

/** The recipient and session are stored as user_id and link_ref_id. The source is also indexed independently of the epoch. */
export function workSessionFollowKey(source: WorkSessionFollowSource): string {
  const { event, sourceId, epoch } = WorkSessionFollowSource.parse(source);
  return `work_session.follow:${event}:${sourceId.toLowerCase()}:${epoch.toLowerCase()}`;
}

const FOLLOW_TITLE = "A session you follow has an update";

export interface NoticeKindTraits {
  readonly source: NoticeSource;
  /** Whether the person may mute it (D-07): reminders, security system kinds and the daily summary may not. */
  readonly mutable: boolean;
  /**
   * Whether a daily digest swallows it (D-08): non-digestible kinds always arrive live. A digestible kind is always
   * mutable; a mutable kind may still arrive live (07.26: a connector decision).
   */
  readonly digestible: boolean;
  /** The kind's name in the mute menu and the notice settings sheet. */
  readonly label: string;
}

/**
 * Every kind's source, flags and label (UI-SPEC § 6.7), the one table every other notice rule is derived from (the
 * database checks, the mute list, the digest filter).
 */
export const NOTICE_KINDS = {
  "agent.notice": { source: "agent", mutable: true, digestible: true, label: "Notes from agents" },
  "automation.run_failed": { source: "automation", mutable: true, digestible: true, label: "Failed runs" },
  "automation.paused": { source: "automation", mutable: true, digestible: true, label: "Paused automations" },
  "automation.budget_hit": {
    source: "automation",
    mutable: true,
    digestible: true,
    label: "Daily run limit reached",
  },
  "automation.model_refused": {
    source: "automation",
    mutable: true,
    digestible: true,
    label: "Model no longer allowed",
  },
  "automation.done": { source: "automation", mutable: true, digestible: true, label: "Finished automations" },
  "task.finished": { source: "task", mutable: true, digestible: true, label: "Finished tasks" },
  "task.stopped": { source: "task", mutable: true, digestible: true, label: "Stopped tasks" },
  reminder: { source: "reminder", mutable: false, digestible: false, label: "Reminders" },
  "system.account_needs_sign_in": {
    source: "system",
    mutable: false,
    digestible: false,
    label: "Account sign-in",
  },
  "system.setup_token_expiring": {
    source: "system",
    mutable: false,
    digestible: false,
    label: "Setup token expiry",
  },
  "system.agent_chat_opened": {
    source: "system",
    mutable: true,
    digestible: true,
    label: "Agent opened a chat",
  },
  "connections.advanced_requested": {
    source: "system",
    mutable: true,
    digestible: true,
    label: "Advanced connections",
  },
  "digest.daily": { source: "system", mutable: false, digestible: false, label: "Daily summary" },
  "follow_up.due": { source: "follow_up", mutable: false, digestible: false, label: "Follow-ups" },
  // Phase 07.26 (UI-SPEC § 7.6, D-03, D-28).
  "onboarding.paused": { source: "system", mutable: true, digestible: true, label: "Interview reminders" },
  "connector.proposed": { source: "system", mutable: true, digestible: true, label: "Connector proposals" },
  "connector.approved": { source: "system", mutable: true, digestible: false, label: "Connector decisions" },
  "connector.rejected": { source: "system", mutable: true, digestible: false, label: "Connector decisions" },
  "connector.expired": { source: "system", mutable: true, digestible: true, label: "Connector decisions" },
  // Phase 07.27 (UI-SPEC § 13, CD-5, D-45): an offer carries acts (Install, Reject) and a decision answers the author,
  // so both always arrive live; a required skill and a review request may wait for the daily summary.
  "skill.offered": { source: "system", mutable: true, digestible: false, label: "Skill offers" },
  "skill.required": { source: "system", mutable: true, digestible: true, label: "Required skills" },
  "skill.review_requested": { source: "system", mutable: true, digestible: true, label: "Skill reviews" },
  "approval.waiting": { source: "system", mutable: false, digestible: false, label: "Approval requests" },
  "meeting.due": { source: "system", mutable: true, digestible: true, label: "Upcoming meetings" },
  "usage.budget": { source: "system", mutable: true, digestible: true, label: "Daily usage warnings" },
  "work_session.scratch_expiring": {
    source: "system",
    mutable: true,
    digestible: true,
    label: "Temporary folders",
  },
  "skill.review_decided": { source: "system", mutable: true, digestible: false, label: "Skill reviews" },
  "messaging.assigned": {
    source: "system",
    mutable: true,
    digestible: true,
    label: "External inbox assignments",
  },
  "work_session.follow": { source: "system", mutable: true, digestible: true, label: "Followed sessions" },
  // A person is waiting for the answer, like an approval: never muted, never kept for the daily summary.
  "work_session.host_request": {
    source: "system",
    mutable: false,
    digestible: false,
    label: "Session requests",
  },
} as const satisfies Readonly<Record<NoticeKind, NoticeKindTraits>>;

/** A kind the person may mute, derived from `NOTICE_KINDS` (never typed by hand). */
export type MutableNoticeKind = {
  [K in NoticeKind]: (typeof NOTICE_KINDS)[K]["mutable"] extends true ? K : never;
}[NoticeKind];

/** The mutable kinds in `NoticeKind` order, filtered from `NOTICE_KINDS`. */
export const MUTABLE_NOTICE_KINDS = NoticeKind.options.filter(
  (kind): kind is MutableNoticeKind => NOTICE_KINDS[kind].mutable,
) as readonly MutableNoticeKind[];

export const MutableNoticeKind = z.enum(MUTABLE_NOTICE_KINDS as [MutableNoticeKind, ...MutableNoticeKind[]]);

export const NOTICE_LIMITS = {
  titleMax: 120,
  bodyMax: 500,
  /** `ocw_notice` notices a day per bot (D-06). */
  perBotPerDay: 20,
  pageSize: 50,
  /** Done notices are purged after this many days (D-07). */
  doneRetentionDays: 30,
  /** The furthest a snooze may reach (D-07). */
  snoozeMaxDays: 365,
} as const;

// ---------------------------------------------------------------- records (D-05, D-07)

export const NoticeState = z.enum(["open", "seen", "snoozed", "done"]);
export type NoticeState = z.infer<typeof NoticeState>;

/** The Notices page tabs: seen notices stay in Open, dimmed (UI-SPEC CD-1). */
export const NoticeTab = z.enum(["open", "snoozed", "done"]);
export type NoticeTab = z.infer<typeof NoticeTab>;

/**
 * Where a notice leads, by stable ids only; the web derives the route (outline § 3.4). 07.26 (D-28): a connector
 * proposal (the admins' review, or the proposer's list) and a registered MCP server, never its URL or host. 07.27
 * (D-46, D-58): a skill (its page) and a skill review (the review sheet), by id only, never a name, title or path.
 */
export const RecoveryTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("automation"), automationId: Id }),
  z.strictObject({ kind: z.literal("scheduled"), automationId: Id, agentId: Id }),
  z.strictObject({ kind: z.literal("follow_up"), agentId: Id, id: Id }),
]);
export type RecoveryTarget = z.infer<typeof RecoveryTarget>;
export const NoticeLink = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("meeting"), occurrenceId: Id }),
  z.strictObject({ kind: z.literal("usage") }),
  z.strictObject({ kind: z.literal("conversation"), conversationId: Id }),
  z.strictObject({ kind: z.literal("message"), conversationId: Id, messageId: Id }),
  ...RecoveryTarget.options,
  z.strictObject({ kind: z.literal("advanced_connections") }),
  z.strictObject({ kind: z.literal("account_pool") }),
  z.strictObject({ kind: z.literal("connector_proposal"), proposalId: Id }),
  z.strictObject({ kind: z.literal("connector"), serverId: Id }),
  z.strictObject({ kind: z.literal("skill"), skillId: Id }),
  z.strictObject({ kind: z.literal("work_session"), sessionId: Id }),
  z.strictObject({ kind: z.literal("skill_review"), reviewId: Id }),
  z.strictObject({ kind: z.literal("approval"), approvalId: Id }),
  z.strictObject({ kind: z.literal("messaging_thread"), threadId: Id }),
  z.strictObject({ kind: z.literal("messaging_queue") }),
  z.strictObject({ kind: z.literal("work_approval"), sessionId: Id }),
  z.strictObject({ kind: z.literal("device_requests"), deviceId: Id }),
]);
export type NoticeLink = z.infer<typeof NoticeLink>;

export const NoticeTitle = z.string().min(1).max(NOTICE_LIMITS.titleMax);
export const NoticeBody = z.string().min(1).max(NOTICE_LIMITS.bodyMax);

export const RecoveryAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reconnect"), serverId: Id }),
  z.strictObject({ kind: z.literal("manage_connection"), serverId: Id }),
  z.strictObject({ kind: z.enum(["choose_model", "history", "review_source", "resume"]) }),
  z.strictObject({ kind: z.literal("check_limit"), resetAt: IsoDateTime.nullable() }),
]);
export type RecoveryAction = z.infer<typeof RecoveryAction>;
export const NoticeRecovery = z.strictObject({
  cause: BackgroundFailureCause,
  target: RecoveryTarget,
  action: RecoveryAction,
  integration: NoticeTitle.nullable(),
  work: NoticeTitle.nullable(),
});
export type NoticeRecovery = z.infer<typeof NoticeRecovery>;

/** One notice as its owner reads it (`GET /me/notices`). Nobody else ever reads it (owner-only RLS, D-05). */
export const Notice = z
  .strictObject({
    id: Id,
    kind: NoticeKind,
    source: NoticeSource,
    agentId: Id.nullable(),
    title: NoticeTitle,
    /** Plain text (never Markdown) for agent and reminder notices; the daily summary's lines; else null. */
    body: NoticeBody.nullable(),
    link: NoticeLink.nullable(),
    /** Only an authorized owner read carries these coordinates. The subscription epoch stays on the server. */
    follow: z.strictObject({ recipientId: Id, sourceId: Id, event: WorkSessionFollowEvent }).optional(),
    recovery: NoticeRecovery.nullable().optional(),
    state: NoticeState,
    /** Arrived under the daily digest: no toast, no live badge bump (D-08). */
    silent: z.boolean(),
    snoozedUntil: IsoDateTime.nullable(),
    seenAt: IsoDateTime.nullable(),
    doneAt: IsoDateTime.nullable(),
    createdAt: IsoDateTime,
  })
  .superRefine((n, ctx) => {
    if (n.follow !== undefined && n.kind !== "work_session.follow")
      ctx.addIssue({
        code: "custom",
        path: ["follow"],
        message: "Only a follow notice can identify a session occurrence",
      });
    if (n.source !== NOTICE_KINDS[n.kind].source) {
      ctx.addIssue({ code: "custom", path: ["source"], message: "not the kind's source" });
    }
    if (
      n.kind === "work_session.follow" &&
      (n.agentId !== null ||
        n.body !== null ||
        n.title !== FOLLOW_TITLE ||
        n.link?.kind !== "work_session" ||
        n.recovery != null)
    ) {
      ctx.addIssue({ code: "custom", message: "A follow notice needs the fixed title and a session link" });
    }
    if ((n.state === "snoozed") !== (n.snoozedUntil !== null)) {
      ctx.addIssue({ code: "custom", path: ["snoozedUntil"], message: "set exactly when snoozed" });
    }
    if ((n.state === "done") !== (n.doneAt !== null)) {
      ctx.addIssue({ code: "custom", path: ["doneAt"], message: "set exactly when done" });
    }
  });
export type Notice = z.infer<typeof Notice>;

/** Opt in only on a single authenticated read. Lists and legacy clients still receive the strict Notice. */
export const NoticeReadQuery = z.strictObject({ workAlert: z.literal("1").optional() });
export const WorkAlertNotice = z
  .strictObject({
    notice: Notice,
    workApproval: z.strictObject({ recipientId: Id, approvalId: Id }).optional(),
  })
  .refine(({ notice, workApproval }) => {
    if (notice.state !== "open" || notice.silent || notice.recovery != null || notice.seenAt !== null)
      return false;
    if (notice.kind === "work_session.follow")
      return !workApproval && !!notice.follow && notice.follow.event !== "prompt_completed";
    return (
      notice.kind === "approval.waiting" &&
      notice.link?.kind === "work_approval" &&
      !!workApproval &&
      notice.agentId === null &&
      notice.body === null
    );
  });
export type WorkAlertNotice = z.infer<typeof WorkAlertNotice>;

export const BACKGROUND_ATTENTION = "An automated check needs attention.";

/** Derive both lines from a checked destination, including when an old row had a user-supplied title. */
export function modelRefusalText(link: NoticeLink | null) {
  if (link?.kind !== "scheduled" && link?.kind !== "automation")
    return { title: BACKGROUND_ATTENTION, body: null };
  return {
    title: "An automation didn't run because its model is no longer allowed.",
    body:
      link.kind === "scheduled"
        ? "Choose an allowed model in Tools → Jobs before the next run."
        : "Choose an allowed model in Automations before the next run.",
  };
}

export const NoticeList = z.object({
  items: z.array(Notice).max(NOTICE_LIMITS.pageSize),
  nextCursor: z.string().max(200).nullable(),
});
export type NoticeList = z.infer<typeof NoticeList>;

export const NoticeCount = z.object({ unseen: z.number().int().min(0) });
export type NoticeCount = z.infer<typeof NoticeCount>;

/** `POST /me/notices/clear-all`: how many of the caller's open and seen notices it marked done (D-07). */
export const NoticeClearAllResult = z.object({ count: z.number().int().min(0) });
export type NoticeClearAllResult = z.infer<typeof NoticeClearAllResult>;

const SNOOZE_MAX_MS = NOTICE_LIMITS.snoozeMaxDays * 24 * 60 * 60 * 1000;

/**
 * `PATCH /me/notices/:id`. A snooze lands strictly after now and at most `snoozeMaxDays` ahead, checked at parse time
 * on the server's clock (the web computes "Tomorrow 9:00" in the person's zone and sends the instant).
 */
export const NoticeStateUpdate = z.discriminatedUnion("state", [
  z.strictObject({ state: z.enum(["seen", "open", "done"]) }),
  z.strictObject({ state: z.literal("snoozed"), snoozedUntil: IsoDateTime }).refine(
    ({ snoozedUntil }) => {
      const at = Date.parse(snoozedUntil);
      const now = Date.now();
      return at > now && at <= now + SNOOZE_MAX_MS;
    },
    {
      path: ["snoozedUntil"],
      message: `must be in the future and at most ${NOTICE_LIMITS.snoozeMaxDays} days ahead`,
    },
  ),
]);
export type NoticeStateUpdate = z.infer<typeof NoticeStateUpdate>;

// ---------------------------------------------------------------- preferences and mutes (D-07, D-08, D-32)

/** `GET /me/notice-preferences`: the digest settings, the muted kinds and the person's zone they run in. */
export const NoticePreferences = z.object({
  digestEnabled: z.boolean(),
  digestTime: ClockTime,
  mutedKinds: z.array(MutableNoticeKind).max(MUTABLE_NOTICE_KINDS.length),
  timeZone: AutomationTimeZone.nullable(),
});
export type NoticePreferences = z.infer<typeof NoticePreferences>;

/** `PUT /me/notice-preferences`: at least one of the digest settings. Mutes have their own routes. */
export const NoticePreferencesUpdate = z
  .strictObject({ digestEnabled: z.boolean().optional(), digestTime: ClockTime.optional() })
  .refine((u) => u.digestEnabled !== undefined || u.digestTime !== undefined, {
    message: "change at least one setting",
  });
export type NoticePreferencesUpdate = z.infer<typeof NoticePreferencesUpdate>;

/** `POST /me/notice-mutes`: any kind parses; the route answers 409 `notice_kind_not_mutable` for the others. */
export const NoticeMuteRequest = z.strictObject({ kind: NoticeKind });
export type NoticeMuteRequest = z.infer<typeof NoticeMuteRequest>;

// ---------------------------------------------------------------- ocw_notice (D-06, D-25)

/**
 * `POST /agent-channel/v1/notices` (`ocw_notice`): a personal agent's note to its owner, on an owner turn only. The
 * owner comes from the turn, never from the body; the title is composed by the server ("Note from {Agent}").
 */
export const AgentChannelNotice = z.strictObject({
  eventId: Id,
  agentId: Id,
  text: z.string().trim().min(1).max(NOTICE_LIMITS.bodyMax),
});
export type AgentChannelNotice = z.infer<typeof AgentChannelNotice>;

export const NoticeRefusal = z.enum([
  "not_in_turn",
  "not_personal",
  "not_owner_turn",
  "agent_off",
  "notice_cap",
]);
export type NoticeRefusal = z.infer<typeof NoticeRefusal>;

/** The one fixed sentence per refusal the model reads (never the API's own text): no placeholders, no ids. */
export const NOTICE_SENTENCES: Readonly<Record<NoticeRefusal, string>> = {
  not_in_turn: "Sending a notice is not available on this turn.",
  not_personal: "Only a personal agent can send its owner a notice. Reply in this conversation instead.",
  not_owner_turn:
    "You can send a notice only while working for your owner. Reply in this conversation instead.",
  agent_off: "This agent is turned off, so it can't send a notice now.",
  notice_cap: `You already sent ${NOTICE_LIMITS.perBotPerDay} notices today. Reply in this conversation instead.`,
};

/**
 * `delivered: false` with `noticeId: null`: nothing was written (the owner muted agent notes, the notice was already
 * there, or the owner is no longer a member); the model is told only that it was not delivered, never why.
 */
export const AgentChannelNoticeResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), noticeId: Id.nullable(), delivered: z.boolean() }),
  z.object({ ok: z.literal(false), code: NoticeRefusal, sentence: z.string().max(300) }),
]);
export type AgentChannelNoticeResponse = z.infer<typeof AgentChannelNoticeResponse>;

// ---------------------------------------------------------------- realtime (D-09)

/** Durable `notice.created` on `user:<owner>` only: ids, kind and silent (no title or body). */
export const NoticeCreatedEvent = z.strictObject({ noticeId: Id, kind: NoticeKind, silent: z.boolean() });
export type NoticeCreatedEvent = z.infer<typeof NoticeCreatedEvent>;

/**
 * Durable `notice.updated` on `user:<owner>` only: the notice's new state. `returned` is set only by the
 * `notice.unsnooze` job when a snoozed notice comes back to Open at its time (never by a person's own move back), so the
 * web announces it again like a new arrival (07.24-36, UI-SPEC § 6.3, § 9.1).
 */
export const NoticeUpdatedEvent = z
  .strictObject({ noticeId: Id, state: NoticeState, returned: z.literal(true).optional() })
  .refine((e) => e.returned === undefined || e.state === "open", {
    path: ["returned"],
    message: "only a notice back in Open has returned",
  });
export type NoticeUpdatedEvent = z.infer<typeof NoticeUpdatedEvent>;

/** Durable `notices.cleared` on `user:<owner>` only: how many notices Clear all marked done. */
export const NoticesClearedEvent = z.strictObject({ count: z.number().int().min(0) });
export type NoticesClearedEvent = z.infer<typeof NoticesClearedEvent>;

// ---------------------------------------------------------------- titles (D-25, D-30, UI-SPEC § 6.7)

/** A fixed title exists for every producer. */
export type ComposableNoticeKind = NoticeKind;

/**
 * The names a title is composed from. Names are data, never markup: each is stripped of Markdown control characters,
 * invisible characters and line breaks before it is placed in its sentence. `account` is the pool provider (its label,
 * never the account's own label); `missed` picks the run-failed sentence for a one-off that missed its time.
 */
export interface NoticeTitleNames {
  agent?: string;
  automation?: string;
  /** A long task's goal. */
  goal?: string;
  /** A chat's title. */
  title?: string;
  /** A reminder's name. */
  name?: string;
  /** A person's display name (07.26: who proposed a connector). */
  person?: string;
  /** A connector's host name, never a URL or a path (07.26). */
  host?: string;
  /** A skill version's label (07.27), e.g. `v3`. */
  version?: string;
  /** Where a skill was published or made stable (07.27): a unit's name or "the company". A device (ADR-0154). */
  target?: string;
  /** Which `skill.review_decided` sentence (07.27, UI-SPEC § 6.5); without it the neutral one. */
  reviewOutcome?: "published" | "stable" | "rejected" | "expired";
  account?: PoolProvider;
  days?: number;
  count?: number;
  missed?: boolean;
}

type TitleTextKey =
  | "agent"
  | "automation"
  | "goal"
  | "title"
  | "name"
  | "person"
  | "host"
  | "version"
  | "target";
type TitleParts = Readonly<Record<TitleTextKey, string | null>>;

interface TitleSentence {
  /** The names this sentence shows, so an over-long title shortens them and never the sentence itself. */
  readonly uses: readonly TitleTextKey[];
  readonly compose: (parts: TitleParts, names: NoticeTitleNames) => string;
}

const PROVIDER_LABELS: Readonly<Record<PoolProvider, string>> = { claude: "Claude", chatgpt: "ChatGPT" };

const quoted = (name: string | null, fallback: string) => (name === null ? fallback : `«${name}»`);
const automationOr = (parts: TitleParts) => quoted(parts.automation, "An automation");
/** «{title}» {version}, or the fallback when the skill's title is missing (a version alone names nothing). */
const skillOr = (parts: TitleParts, fallback: string) =>
  parts.title === null ? fallback : `«${parts.title}»${parts.version === null ? "" : ` ${parts.version}`}`;
const wholeNumber = (n: unknown) => (typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null);

const NOTICE_TITLES: Readonly<Record<ComposableNoticeKind, TitleSentence>> = {
  "follow_up.due": { uses: [], compose: () => "A follow-up needs your attention." },
  "agent.notice": { uses: ["agent"], compose: (p) => `Note from ${p.agent ?? "your agent"}` },
  "automation.run_failed": {
    uses: ["automation"],
    compose: (p, n) => `${automationOr(p)} ${n.missed === true ? "missed its time and won't run" : "failed"}`,
  },
  "automation.paused": {
    uses: ["automation"],
    compose: (p) => `${automationOr(p)} was paused after ${AUTOMATION_LIMITS.breakerFailures} failed runs`,
  },
  "automation.budget_hit": {
    uses: ["automation"],
    compose: (p) => `${automationOr(p)} reached its runs for today`,
  },
  "automation.model_refused": {
    uses: ["automation"],
    compose: (p) => `${automationOr(p)} didn't run: its model is no longer allowed`,
  },
  "automation.done": { uses: ["automation"], compose: (p) => `${automationOr(p)} finished its last run` },
  "task.finished": {
    uses: ["agent", "goal"],
    compose: (p) => `${p.agent ?? "Your agent"} finished ${quoted(p.goal, "a task")}`,
  },
  "task.stopped": {
    uses: ["agent", "goal"],
    compose: (p) => `${p.agent ?? "Your agent"} stopped working on ${quoted(p.goal, "a task")}`,
  },
  reminder: { uses: ["name"], compose: (p) => (p.name === null ? "Reminder" : `Reminder «${p.name}»`) },
  "system.account_needs_sign_in": {
    uses: [],
    compose: (_p, n) =>
      n.account === undefined
        ? "An account needs to sign in again"
        : `A ${PROVIDER_LABELS[n.account]} account needs to sign in again`,
  },
  "system.setup_token_expiring": {
    uses: [],
    compose: (_p, n) => {
      const days = wholeNumber(n.days);
      if (days === null) return "A Claude setup token expires soon";
      if (days === 0) return "A Claude setup token expires today";
      return `A Claude setup token expires in ${days} ${days === 1 ? "day" : "days"}`;
    },
  },
  "system.agent_chat_opened": {
    uses: ["agent", "title"],
    compose: (p) => `${p.agent ?? "Your agent"} opened ${quoted(p.title, "a chat")}`,
  },
  "connections.advanced_requested": {
    uses: ["person"],
    compose: (p) => `${p.person ?? "Someone"} is waiting for advanced connections`,
  },
  "digest.daily": {
    uses: [],
    compose: (_p, n) => {
      const count = wholeNumber(n.count);
      return count === null
        ? "Daily summary"
        : `Daily summary: ${count} ${count === 1 ? "notice" : "notices"}`;
    },
  },
  // Phase 07.26 (UI-SPEC § 7.6).
  "onboarding.paused": {
    uses: ["agent"],
    compose: (p) => `Your interview with ${p.agent ?? "your agent"} is paused`,
  },
  "connector.proposed": {
    uses: ["person", "host"],
    // Without a host the sentence stops at "a connector" rather than repeating it.
    compose: (p) => `${p.person ?? "Someone"} proposed a connector${p.host === null ? "" : `: ${p.host}`}`,
  },
  "connector.approved": {
    uses: ["host"],
    compose: (p) => `${p.host ?? "A connector"} was added. You can connect it now.`,
  },
  "connector.rejected": {
    uses: ["host"],
    compose: (p) => `Your proposal for ${p.host ?? "a connector"} wasn't approved`,
  },
  "connector.expired": {
    uses: ["host"],
    compose: (p) => `Your proposal for ${p.host ?? "a connector"} expired without a decision`,
  },
  // Phase 07.27 (UI-SPEC § 13, § 6.5). `person` is who shared, asked or decided.
  "skill.offered": {
    uses: ["person", "title"],
    compose: (p) => `${p.person ?? "Someone"} shared ${quoted(p.title, "a skill")} with you`,
  },
  "skill.required": {
    uses: ["title"],
    compose: (p) => `${quoted(p.title, "A skill")} is now required for you`,
  },
  "skill.review_requested": {
    uses: ["person", "title", "version"],
    compose: (p) => `${p.person ?? "Someone"} asked you to review ${skillOr(p, "a skill")}`,
  },
  "messaging.assigned": { uses: [], compose: () => "A conversation needs your attention" },
  "approval.waiting": { uses: [], compose: () => "Your approval is needed" },
  "meeting.due": { uses: [], compose: () => "Your meeting starts soon" },
  "usage.budget": { uses: [], compose: () => "Check today's usage" },
  "work_session.scratch_expiring": { uses: [], compose: () => "Your temporary folder expires in 2 days" },
  "skill.review_decided": {
    uses: ["person", "title", "version", "target"],
    compose: (p, n) => {
      switch (n.reviewOutcome) {
        case "published":
          return `${skillOr(p, "Your skill")} was published${p.target === null ? "" : ` to ${p.target}`}`;
        case "stable":
          return `${skillOr(p, "Your skill")} is now stable${p.target === null ? "" : ` in ${p.target}`}`;
        case "rejected":
          return `${p.person ?? "A reviewer"} didn't approve ${skillOr(p, "your skill")}`;
        case "expired":
          return `Your review request for ${skillOr(p, "your skill")} expired`;
        default:
          return `The review of ${skillOr(p, "your skill")} was decided`;
      }
    },
  },
  "work_session.follow": { uses: [], compose: () => FOLLOW_TITLE },
  "work_session.host_request": {
    uses: ["person", "target"],
    compose: (p) => `${p.person ?? "Someone"} asks to start a session on ${p.target ?? "your device"}.`,
  },
};

/** Markdown and HTML control characters: a name never carries markup into a title. */
const MARKUP_CHARS = /[*_`~#[\]<>|\\]/g;
/** Control and format characters (line breaks, zero-width, bidi overrides, BOM) plus the Unicode line separators. */
const INVISIBLE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(INVISIBLE_CHARS, " ").replace(MARKUP_CHARS, " ").replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : null;
}

/** The first `units` UTF-16 units of `text`, never splitting a code point, without trailing spaces. */
function cut(text: string, units: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > units) break;
    out += ch;
  }
  return out.trimEnd();
}

/** `text` shortened to at most `units` units, ending in an ellipsis when it was shortened. */
function shorten(text: string, units: number): string {
  if (text.length <= units) return text;
  return `${cut(text, Math.max(0, units - 1))}…`;
}

/**
 * The title of a notice: the kind's fixed sentence (UI-SPEC § 6.7) with the names placed in it. Plain text on one line,
 * never Markdown, at most `NOTICE_LIMITS.titleMax` characters: when the names do not fit, they share the room left by
 * the sentence (shortest first, each ending in "…" when cut), so the sentence itself is always whole.
 */
export function composeNoticeTitle(kind: ComposableNoticeKind, names: NoticeTitleNames): string {
  const sentence: TitleSentence | undefined = NOTICE_TITLES[kind];
  if (sentence === undefined) throw new Error("notice kind has no title");
  const parts: Record<TitleTextKey, string | null> = {
    agent: cleanName(names.agent),
    automation: cleanName(names.automation),
    goal: cleanName(names.goal),
    title: cleanName(names.title),
    name: cleanName(names.name),
    person: cleanName(names.person),
    host: cleanName(names.host),
    version: cleanName(names.version),
    target: cleanName(names.target),
  };
  const max = NOTICE_LIMITS.titleMax;
  const shown = sentence.uses.filter((key) => parts[key] !== null);
  if (sentence.compose(parts, names).length > max && shown.length > 0) {
    // The sentence's own length, measured with every shown name empty (so no fallback phrase replaces it).
    const frame = sentence.compose(
      { ...parts, ...Object.fromEntries(shown.map((key) => [key, ""])) },
      names,
    ).length;
    let room = Math.max(0, max - frame);
    const byLength = [...shown].sort((a, b) => (parts[a]?.length ?? 0) - (parts[b]?.length ?? 0));
    byLength.forEach((key, i) => {
      const share = Math.floor(room / (byLength.length - i));
      const value = shorten(parts[key] ?? "", Math.max(1, share));
      parts[key] = value;
      room -= value.length;
    });
  }
  const title = sentence.compose(parts, names).replace(/\s+/g, " ").trim();
  return shorten(title, max);
}
