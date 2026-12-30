import type {
  AutomationModel,
  BoundedAssessment,
  CheckedReference,
  FollowUpTerms,
  HelperClaim,
  MissionPlan,
  PulsePending,
  PulsePlan,
  PulseSettings,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  agents,
  agentTurns,
  approvalRequests,
  appSchema,
  automationRuns,
  automations,
  botTasks,
  conversations,
  messages,
  orgMembers,
} from "./app";
import { organization } from "./auth";

// ADR-0068. All personal facts, including derived rows, require the active owner's transaction.
// Other people on a shared task receive an authorized projection through its owning service.
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const createdAt = () => ts("created_at").notNull().defaultNow();
const version = () => integer("version").notNull().default(1);
const micros = (name: string) => bigint(name, { mode: "number" }).notNull();
const owner = () => ({
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull(),
});
const actor = () => ({ ...owner(), agentId: uuid("agent_id").notNull() });
const conversation = () => ({ ...actor(), conversationId: uuid("conversation_id").notNull() });
type Owner = { organizationId: AnyPgColumn; userId: AnyPgColumn };
type Actor = Owner & { agentId: AnyPgColumn };
type Conversation = Actor & { conversationId: AnyPgColumn };
const ownerGuard = sql`user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)`;
const owned = (t: Owner, name: string) => [
  pgPolicy("background_owner", {
    as: "restrictive",
    for: "all",
    to: "ocw_app",
    using: ownerGuard,
    withCheck: ownerGuard,
  }),
  foreignKey({
    name: `${name}_owner_fk`,
    columns: [t.organizationId, t.userId],
    foreignColumns: [orgMembers.organizationId, orgMembers.userId],
  }).onDelete("cascade"),
];
const personal = (t: Actor, name: string) => [
  ...owned(t, name),
  // A team bot can also have an owner. The composite owner FK alone does
  // not distinguish it from a personal agent.
  pgPolicy("background_personal", {
    as: "restrictive",
    for: "all",
    to: "ocw_app",
    using: sql`true`,
    withCheck: sql`exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid)`,
  }),
  foreignKey({
    name: `${name}_personal_fk`,
    columns: [t.organizationId, t.agentId, t.userId],
    foreignColumns: [agents.organizationId, agents.id, agents.ownerUserId],
  }).onDelete("cascade"),
];
const chatFk = (t: Conversation, name: string) =>
  foreignKey({
    name: `${name}_conversation_fk`,
    columns: [t.organizationId, t.conversationId],
    foreignColumns: [conversations.organizationId, conversations.id],
  }).onDelete("cascade");
const taskFk = (t: Conversation & { taskId: AnyPgColumn }, name: string) =>
  foreignKey({
    name: `${name}_task_fk`,
    columns: [t.organizationId, t.taskId, t.agentId, t.userId, t.conversationId],
    foreignColumns: [
      botTasks.organizationId,
      botTasks.id,
      botTasks.agentId,
      botTasks.requesterUserId,
      botTasks.conversationId,
    ],
  }).onDelete("cascade");
const taskTurnFk = (t: Conversation & { taskId: AnyPgColumn }, event: AnyPgColumn, name: string) =>
  foreignKey({
    name: `${name}_task_turn_fk`,
    columns: [t.organizationId, t.agentId, t.userId, t.conversationId, t.taskId, event],
    foreignColumns: [
      agentTurns.organizationId,
      agentTurns.agentId,
      agentTurns.userId,
      agentTurns.conversationId,
      agentTurns.taskId,
      agentTurns.eventId,
    ],
  }).onDelete("cascade");
const approvalFk = (t: Actor, approvalId: AnyPgColumn, name: string) =>
  foreignKey({
    name: `${name}_approval_fk`,
    columns: [t.organizationId, approvalId, t.userId, t.agentId],
    foreignColumns: [
      approvalRequests.organizationId,
      approvalRequests.id,
      approvalRequests.requestedForUserId,
      approvalRequests.requestedByAgentId,
    ],
  }).onDelete("cascade");
const automationFk = (t: Actor & { automationId: AnyPgColumn }, name: string) =>
  foreignKey({
    name: `${name}_automation_fk`,
    columns: [t.organizationId, t.automationId, t.agentId, t.userId],
    foreignColumns: [
      automations.organizationId,
      automations.id,
      automations.agentId,
      automations.runAsUserId,
    ],
  }).onDelete("cascade");
const outcomes = [
  "checked",
  "no_change",
  "outside_hours",
  "unknown_cost",
  "limit",
  "held",
  "busy",
  "source_unavailable",
  "interrupted",
  "needs_review",
  "model_unavailable",
] as const;
const list = (choices: readonly string[]) => sql.raw(`(${choices.map((x) => `'${x}'`).join(",")})`);
const executionStates = ["queued", "claimed", "admitted", "completed", "cancelled", "uncertain"] as const;
const attempt = () => ({
  state: text("state", { enum: executionStates }).notNull().default("queued"),
  leaseId: uuid("lease_id"),
  leaseUntil: ts("lease_until"),
  admittedAt: ts("admitted_at"),
  finishedAt: ts("finished_at"),
  createdAt: createdAt(),
});
const stateCheck = (name: string) =>
  check(
    `${name}_state_ck`,
    sql`state in ${list(executionStates)}
 and ((state in ('completed','cancelled','uncertain'))=(finished_at is not null))
 and (state not in ('admitted','uncertain') or admitted_at is not null)
 and (state not in ('claimed','admitted') or (lease_id is not null and lease_until is not null))`,
  );

export const backgroundRequests = appSchema.table(
  "background_requests",
  {
    ...owner(),
    requestId: uuid("request_id").notNull(),
    actionHash: text("action_hash").notNull(),
    resourceId: uuid("resource_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    ...owned(t, "background_requests"),
    primaryKey({ columns: [t.organizationId, t.userId, t.requestId] }),
    check("background_requests_hash_ck", sql`action_hash ~ '^[a-f0-9]{64}$'`),
    index("background_requests_age_idx").on(t.createdAt),
  ],
);

export const pulseLimits = appSchema.table(
  "pulse_limits",
  {
    ...owner(),
    version: version(),
    dailyMicros: micros("daily_micros").default(0),
  },
  (t) => [
    ...owned(t, "pulse_limits"),
    primaryKey({ columns: [t.organizationId, t.userId] }),
    check("pulse_limits_bounds_ck", sql`version>0 and daily_micros between 0 and 9007199254740991`),
  ],
);

export const pulseEnrollments = appSchema.table(
  "pulse_enrollments",
  {
    id: id(),
    ...actor(),
    version: version(),
    settings: jsonb("settings").$type<Omit<PulseSettings, "dailyMicros">>().notNull(),
    meterHash: text("meter_hash"),
    enabled: boolean("enabled").notNull().default(false),
    nextDueAt: ts("next_due_at"),
    /**
     * ADR-0198: when its owner switched it off. Null while it is on, and null when it is off because the owner lost
     * access or the agent was disabled (`app.suspend_background`): that is not a no.
     */
    stoppedAt: ts("stopped_at"),
    lastSlot: text("last_slot"),
    lastCheckedAt: ts("last_checked_at"),
    lastResult: text("last_result", { enum: outcomes }),
    createdAt: createdAt(),
  },
  (t) => [
    ...personal(t, "pulse_enrollments"),
    foreignKey({
      name: "pulse_enrollments_limit_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [pulseLimits.organizationId, pulseLimits.userId],
    }).onDelete("cascade"),
    unique("pulse_enrollments_actor_uq").on(t.organizationId, t.userId, t.agentId),
    unique("pulse_enrollments_id_uq").on(t.organizationId, t.userId, t.agentId, t.id),
    check(
      "pulse_enrollments_version_ck",
      sql`version>0 and enabled=(next_due_at is not null) and (last_result is null or last_result in ${list(outcomes)})`,
    ),
    check(
      "pulse_enrollments_settings_ck",
      sql`jsonb_typeof(settings)='object' and settings ?& array['start','end','days','timeZone','intervalMinutes']
 and jsonb_typeof(settings->'days')='array' and jsonb_array_length(settings->'days') between 1 and 7
 and (settings->>'intervalMinutes')::int between 5 and 1440 and settings->>'start' <> settings->>'end'`,
    ),
    check("pulse_enrollments_stopped_ck", sql`not enabled or stopped_at is null`),
    index("pulse_enrollments_due_idx").on(t.nextDueAt, t.id).where(sql`enabled`),
  ],
);

// ADR-0198: a Pulse like a person. One row per person, whatever agents they have had, so that their "no" outlives the
// agent they said it to. The agent is a ledger id on purpose, never a cascade.
export const pulsePeople = appSchema.table(
  "pulse_people",
  {
    id: id(),
    ...owner(),
    agentId: uuid("agent_id"),
    /** `waiting` = signed up and not introduced yet; `off` = the person's own decision. */
    state: text("state", { enum: ["waiting", "on", "off"] }).notNull(),
    decidedBy: text("decided_by", { enum: ["default", "person"] }).notNull(),
    version: version(),
    plan: jsonb("plan").$type<PulsePlan>().notNull(),
    /** The one chat where it writes and its standing card; null until the first wake. */
    conversationId: uuid("conversation_id"),
    cardMessageId: uuid("card_message_id"),
    /** The first day it works again after a pause, on the person's own calendar. */
    pausedUntil: date("paused_until"),
    /** The next look for something new, which costs no model. */
    lookAt: ts("look_at"),
    /** The next moment to think even when nothing is new. */
    wakeAt: ts("wake_at"),
    /** What is newer than this was neither judged nor told to a wake yet. */
    newsAt: ts("news_at").notNull().defaultNow(),
    /** Small questions asked on `reads_day`, the person's own day. */
    readsDay: date("reads_day"),
    reads: integer("reads").notNull().default(0),
    /** Wakes that failed in a row. */
    failures: integer("failures").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    ...owned(t, "pulse_people"),
    pgPolicy("pulse_people_agent", {
      as: "restrictive",
      for: "all",
      to: "ocw_app",
      using: sql`true`,
      withCheck: sql`agent_id is null or exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid)`,
    }),
    unique("pulse_people_person_uq").on(t.organizationId, t.userId),
    unique("pulse_people_id_uq").on(t.organizationId, t.userId, t.id),
    check(
      "pulse_people_state_ck",
      sql`version>0 and decided_by in ('default','person') and case state
 when 'off' then decided_by='person' and look_at is null and wake_at is null
 when 'waiting' then agent_id is not null and look_at is not null
 when 'on' then agent_id is not null and look_at is not null
 else false end`,
    ),
    check(
      "pulse_people_plan_ck",
      sql`jsonb_typeof(plan)='object' and plan ?& array['days','start','end','timeZone','messagesPerDay','wakesPerDay']
 and (plan->>'messagesPerDay')::int between 1 and 10 and (plan->>'wakesPerDay')::int between 1 and 12`,
    ),
    index("pulse_people_look_idx").on(t.lookAt, t.id).where(sql`look_at is not null`),
  ],
);

const ofPulse = (t: Owner & { pulseId: AnyPgColumn }, name: string) =>
  foreignKey({
    name: `${name}_person_fk`,
    columns: [t.organizationId, t.userId, t.pulseId],
    foreignColumns: [pulsePeople.organizationId, pulsePeople.userId, pulsePeople.id],
  }).onDelete("cascade");

/**
 * One time the agent was woken to think. A look that finds nothing new leaves no row. `running`: its turn is at work;
 * `reported`: its message waits for the second look and the checks before it is posted.
 */
export const pulseWakes = appSchema.table(
  "pulse_wakes",
  {
    id: id(),
    ...actor(),
    pulseId: uuid("pulse_id").notNull(),
    cause: text("cause", { enum: ["introduction", "planned", "news"] }).notNull(),
    state: text("state", { enum: ["running", "reported", "done", "failed", "cancelled"] })
      .notNull()
      .default("running"),
    /** Why it ended as it did: a code, never words of the turn. */
    reason: text("reason"),
    eventId: uuid("event_id").notNull(),
    /** Its facts held words from outside, so what it wrote carries the mark too. */
    tainted: boolean("tainted").notNull(),
    /** The report's message, draft and keys. Kept a while after a refusal, for the next wakes to know. */
    pending: jsonb("pending").$type<PulsePending>(),
    /** The second look. `unchecked`: nobody could be asked and the agent's own judgement stands. */
    verdict: text("verdict", { enum: ["send", "wait", "unchecked"] }),
    messageId: uuid("message_id"),
    /** The person's own calendar day, which the daily limit counts. */
    day: date("day").notNull(),
    /** The latest time a matter had asked for when this wake started: what it was woken to look at again. */
    dueAt: ts("due_at"),
    leaseUntil: ts("lease_until").notNull(),
    createdAt: createdAt(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    ...personal(t, "pulse_wakes"),
    ofPulse(t, "pulse_wakes"),
    check(
      "pulse_wakes_state_ck",
      sql`cause in ('introduction','planned','news') and state in ('running','reported','done','failed','cancelled')
 and ((state in ('done','failed','cancelled'))=(finished_at is not null)) and (reason is null or reason ~ '^[a-z_]{1,40}$')
 and (state<>'reported' or pending is not null) and (verdict is null or verdict in ('send','wait','unchecked'))
 and (pending is null or octet_length(pending::text)<=32768)`,
    ),
    unique("pulse_wakes_event_uq").on(t.organizationId, t.eventId),
    /** Two ticks, or two replicas, open one wake. */
    uniqueIndex("pulse_wakes_open_uq")
      .on(t.organizationId, t.userId)
      .where(sql`state in ('running','reported')`),
    index("pulse_wakes_day_idx").on(t.organizationId, t.userId, t.day),
  ],
);

/** What was told, as keyed hashes: the same thing in the same state is never told twice, whatever the words. */
export const pulseTold = appSchema.table(
  "pulse_told",
  {
    id: id(),
    ...owner(),
    pulseId: uuid("pulse_id").notNull(),
    keyHash: text("key_hash").notNull(),
    stateHash: text("state_hash"),
    toldAt: ts("told_at").notNull().defaultNow(),
  },
  (t) => [
    ...owned(t, "pulse_told"),
    ofPulse(t, "pulse_told"),
    unique("pulse_told_key_uq").on(t.organizationId, t.userId, t.keyHash),
    check(
      "pulse_told_hash_ck",
      sql`key_hash ~ '^[0-9a-f]{64}$' and (state_hash is null or state_hash ~ '^[0-9a-f]{64}$')`,
    ),
  ],
);

/** What the agent has on its mind for this person. They see it and correct it by talking. */
export const pulseMatters = appSchema.table(
  "pulse_matters",
  {
    id: id(),
    ...owner(),
    pulseId: uuid("pulse_id").notNull(),
    what: text("what").notNull(),
    why: text("why"),
    lookAt: ts("look_at"),
    /** Written in a marked wake: every wake that reads it is marked. */
    tainted: boolean("tainted").notNull(),
    /** `done`: the agent closed it, or its time ran out. `dropped`: the person does not want to hear about it. */
    state: text("state", { enum: ["open", "done", "dropped"] })
      .notNull()
      .default("open"),
    expiresAt: ts("expires_at").notNull(),
    closedAt: ts("closed_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    ...owned(t, "pulse_matters"),
    ofPulse(t, "pulse_matters"),
    check(
      "pulse_matters_state_ck",
      sql`state in ('open','done','dropped') and (state='open')=(closed_at is null)
 and char_length(what) between 1 and 200 and (why is null or char_length(why) between 1 and 300)`,
    ),
    index("pulse_matters_open_idx").on(t.organizationId, t.userId, t.lookAt).where(sql`state='open'`),
  ],
);

export const pulseDays = appSchema.table(
  "pulse_days",
  {
    ...owner(),
    day: date("day").notNull(),
    heldMicros: micros("held_micros").default(0),
    spentMicros: micros("spent_micros").default(0),
  },
  (t) => [
    ...owned(t, "pulse_days"),
    primaryKey({ columns: [t.organizationId, t.userId, t.day] }),
    check(
      "pulse_days_balance_ck",
      sql`held_micros>=0 and spent_micros>=0 and held_micros+spent_micros<=9007199254740991`,
    ),
  ],
);

const templates = ["morning", "monday", "ideas"] as const;
export const routineBindings = appSchema.table(
  "routine_bindings",
  {
    id: id(),
    ...actor(),
    templateId: text("template_id", { enum: templates }).notNull(),
    sourceScope: text("source_scope", { enum: ["workspace", "memory"] })
      .default("workspace")
      .notNull(),
    notifyDone: boolean("notify_done").default(false).notNull(),
    version: version(),
    requestId: uuid("request_id").notNull(),
    pendingApprovalId: uuid("pending_approval_id"),
    automationId: uuid("automation_id"),
    createdAt: createdAt(),
  },
  (t) => [
    ...personal(t, "routine_bindings"),
    automationFk(t, "routine_bindings"),
    approvalFk(t, t.pendingApprovalId, "routine_bindings"),
    unique("routine_bindings_template_uq").on(t.organizationId, t.userId, t.agentId, t.templateId),
    unique("routine_bindings_request_uq").on(t.organizationId, t.userId, t.requestId),
    unique("routine_bindings_automation_uq").on(t.organizationId, t.automationId),
    unique("routine_bindings_approval_uq").on(t.organizationId, t.pendingApprovalId),
    check(
      "routine_bindings_template_ck",
      sql`version>0 and source_scope in ('workspace','memory') and template_id in ${list(templates)} and num_nonnulls(pending_approval_id,automation_id)=1`,
    ),
  ],
);

const followStates = ["draft", "active", "paused", "ready", "closed", "stopped"] as const;
const sources = ["date", "board", "mail", "webhook"] as const;
export const followUps = appSchema.table(
  "follow_ups",
  {
    id: id(),
    ...conversation(),
    version: version(),
    revision: integer("revision").notNull().default(1),
    status: text("status", { enum: followStates }).notNull().default("draft"),
    sourceKind: text("source_kind", { enum: sources }).notNull(),
    sourceId: uuid("source_id"),
    confirmedAt: ts("confirmed_at"),
    nextReviewAt: ts("next_review_at"),
    nextReminderAt: ts("next_reminder_at"),
    lastReminderAt: ts("last_reminder_at"),
    lastCursor: text("last_cursor"),
    pendingCursor: text("pending_cursor"),
    pendingAt: ts("pending_at"),
    lastResult: text("last_result", { enum: outcomes }),
    lastCheckedAt: ts("last_checked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    ...personal(t, "follow_ups"),
    chatFk(t, "follow_ups"),
    unique("follow_ups_actor_uq").on(t.organizationId, t.userId, t.agentId, t.id),
    check(
      "follow_ups_terms_ck",
      sql`version>=revision and revision>0 and status in ${list(followStates)}
 and source_kind in ${list(sources)} and (source_kind='date')=(source_id is null)
 and (status not in ('active','ready','closed','paused') or confirmed_at is not null)
 and (status <> 'draft' or confirmed_at is null)
 and (status in ('active','ready') or num_nonnulls(next_review_at,next_reminder_at,pending_at)=0)
 and (pending_cursor is null)=(pending_at is null) and (last_result is null or last_result in ${list(outcomes)})`,
    ),
    index("follow_ups_due_idx")
      .on(sql`(least(next_review_at,next_reminder_at,pending_at))`, t.id)
      .where(sql`status in ('active','ready')`),
    index("follow_ups_source_idx")
      .on(t.organizationId, t.sourceKind, t.sourceId, t.id)
      .where(sql`status in ('active','ready')`),
    index("follow_ups_list_idx").on(t.organizationId, t.userId, t.agentId, t.id),
  ],
);
const revision = () => ({
  ...actor(),
  revision: integer("revision").notNull(),
  actionHash: text("action_hash").notNull(),
  createdAt: createdAt(),
});
const revisionCheck = (name: string) =>
  check(`${name}_hash_ck`, sql`revision>0 and action_hash ~ '^[a-f0-9]{64}$'`);
export const followUpRevisions = appSchema.table(
  "follow_up_revisions",
  {
    ...revision(),
    followUpId: uuid("follow_up_id").notNull(),
    terms: jsonb("terms").$type<FollowUpTerms>().notNull(),
    model: jsonb("model").$type<AutomationModel>(),
  },
  (t) => [
    ...owned(t, "follow_up_revisions"),
    revisionCheck("follow_up_revisions"),
    primaryKey({ columns: [t.organizationId, t.userId, t.agentId, t.followUpId, t.revision] }),
    foreignKey({
      name: "follow_up_revisions_agreement_fk",
      columns: [t.organizationId, t.userId, t.agentId, t.followUpId],
      foreignColumns: [followUps.organizationId, followUps.userId, followUps.agentId, followUps.id],
    }).onDelete("cascade"),
    check(
      "follow_up_revisions_shape_ck",
      sql`terms ?& array['source','criteria','objective','actions','timeZone','assessment','reviewDays','reminderDays','requiresApproval']
 and jsonb_array_length(terms->'criteria') between 1 and 8 and terms->'source'->>'kind' in ${list(sources)}`,
    ),
  ],
);
const causes = ["calendar", "event", "reminder", "manual", "pulse"] as const;
export const backgroundOccurrences = appSchema.table(
  "background_occurrences",
  {
    id: id(),
    ...actor(),
    ...attempt(),
    eventId: uuid("event_id").notNull().default(sql`uuidv7()`),
    pulseId: uuid("pulse_id"),
    followUpId: uuid("follow_up_id"),
    revision: integer("revision").notNull(),
    limitVersion: integer("limit_version"),
    slot: text("slot").notNull(),
    cause: text("cause", { enum: causes }).notNull(),
    scheduledAt: ts("scheduled_at").notNull(),
    sourceVersion: text("source_version"),
    outcome: text("outcome", { enum: outcomes }),
    resultId: uuid("result_id"),
  },
  (t) => [
    ...owned(t, "background_occurrences"),
    stateCheck("background_occurrences"),
    foreignKey({
      name: "background_occurrences_pulse_fk",
      columns: [t.organizationId, t.userId, t.agentId, t.pulseId],
      foreignColumns: [
        pulseEnrollments.organizationId,
        pulseEnrollments.userId,
        pulseEnrollments.agentId,
        pulseEnrollments.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "background_occurrences_revision_fk",
      columns: [t.organizationId, t.userId, t.agentId, t.followUpId, t.revision],
      foreignColumns: [
        followUpRevisions.organizationId,
        followUpRevisions.userId,
        followUpRevisions.agentId,
        followUpRevisions.followUpId,
        followUpRevisions.revision,
      ],
    }).onDelete("cascade"),
    unique("background_occurrences_pulse_uq").on(t.organizationId, t.pulseId, t.revision, t.slot),
    unique("background_occurrences_review_uq").on(t.organizationId, t.followUpId, t.revision, t.slot),
    unique("background_occurrences_actor_uq").on(t.organizationId, t.userId, t.agentId, t.id),
    unique("background_occurrences_event_uq").on(t.eventId),
    uniqueIndex("background_occurrences_active_pulse_uq")
      .on(t.organizationId, t.pulseId)
      .where(sql`pulse_id is not null and state in ('queued','claimed','admitted')`),
    uniqueIndex("background_occurrences_active_uq")
      .on(t.organizationId, t.followUpId)
      .where(sql`state in ('queued','claimed','admitted')`),
    check(
      "background_occurrences_type_ck",
      sql`num_nonnulls(pulse_id,follow_up_id)=1 and revision>0 and (limit_version is null or limit_version>0)
 and (pulse_id is null or (cause='pulse' and limit_version is not null)) and cause in ${list(causes)} and char_length(slot) between 1 and 200
 and (outcome is null or outcome in ${list(outcomes)}) and (state<>'completed' or outcome is not null)`,
    ),
    index("background_occurrences_leases_idx")
      .on(t.leaseUntil, t.id)
      .where(sql`state in ('queued','claimed','admitted')`),
    index("background_occurrences_history_idx").on(t.organizationId, t.followUpId, t.finishedAt),
    index("background_occurrences_age_idx").on(t.finishedAt),
  ],
);
const occurrenceFk = (t: Actor & { occurrenceId: AnyPgColumn }, name: string) =>
  foreignKey({
    name: `${name}_occurrence_fk`,
    columns: [t.organizationId, t.userId, t.agentId, t.occurrenceId],
    foreignColumns: [
      backgroundOccurrences.organizationId,
      backgroundOccurrences.userId,
      backgroundOccurrences.agentId,
      backgroundOccurrences.id,
    ],
  }).onDelete("cascade");
const holds = ["held", "settled", "released", "uncertain"] as const;
export const pulseReservations = appSchema.table(
  "pulse_reservations",
  {
    ...actor(),
    generationId: uuid("generation_id").primaryKey(),
    occurrenceId: uuid("occurrence_id").notNull(),
    day: date("day").notNull(),
    priceRevision: text("price_revision").notNull(),
    modelRevision: text("model_revision").notNull(),
    limitVersion: integer("limit_version").notNull(),
    maximumMicros: micros("maximum_micros"),
    chargedMicros: micros("charged_micros").default(0),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    state: text("state", { enum: holds }).notNull().default("held"),
    createdAt: createdAt(),
    settledAt: ts("settled_at"),
  },
  (t) => [
    ...owned(t, "pulse_reservations"),
    occurrenceFk(t, "pulse_reservations"),
    foreignKey({
      name: "pulse_reservations_day_fk",
      columns: [t.organizationId, t.userId, t.day],
      foreignColumns: [pulseDays.organizationId, pulseDays.userId, pulseDays.day],
    }).onDelete("cascade"),
    unique("pulse_reservations_occurrence_uq").on(t.organizationId, t.occurrenceId),
    check(
      "pulse_reservations_amount_ck",
      sql`state in ${list(holds)} and limit_version>0 and maximum_micros between 1 and 9007199254740991
 and charged_micros between 0 and maximum_micros and (state='settled' or charged_micros=0)
 and (state in ('released','settled'))=(settled_at is not null)
 and ((state='settled' and num_nonnulls(input_tokens,output_tokens)=2 and input_tokens>=0 and output_tokens>=0) or (state<>'settled' and num_nonnulls(input_tokens,output_tokens)=0))`,
    ),
    index("pulse_reservations_reconcile_idx").on(t.organizationId, t.userId, t.day, t.state),
  ],
);

export const missions = appSchema.table(
  "missions",
  {
    id: id(),
    ...conversation(),
    version: version(),
    revision: integer("revision").notNull().default(1),
    step: integer("step").notNull().default(1),
    rootMessageId: uuid("root_message_id"),
    taskId: uuid("task_id"),
    proposedByEventId: uuid("proposed_by_event_id"),
    status: text("status", { enum: ["draft", "declined", "accepted"] })
      .notNull()
      .default("draft"),
    decidedAt: ts("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [
    ...owned(t, "missions"),
    chatFk(t, "missions"),
    taskFk(t, "missions"),
    foreignKey({
      name: "missions_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "missions_root_fk",
      columns: [t.organizationId, t.conversationId, t.rootMessageId],
      foreignColumns: [messages.organizationId, messages.conversationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "missions_proposer_fk",
      columns: [t.organizationId, t.agentId, t.userId, t.conversationId, t.proposedByEventId],
      foreignColumns: [
        agentTurns.organizationId,
        agentTurns.agentId,
        agentTurns.userId,
        agentTurns.conversationId,
        agentTurns.eventId,
      ],
    }).onDelete("cascade"),
    unique("missions_actor_uq").on(t.organizationId, t.userId, t.agentId, t.id),
    unique("missions_task_uq").on(t.organizationId, t.taskId),
    check(
      "missions_state_ck",
      sql`version>=revision and revision>0 and step between 1 and 12 and status in ('draft','declined','accepted')
 and (status='accepted')=(task_id is not null) and (status='draft')=(decided_at is null)`,
    ),
  ],
);
export const missionRevisions = appSchema.table(
  "mission_revisions",
  {
    ...revision(),
    missionId: uuid("mission_id").notNull(),
    plan: jsonb("plan").$type<MissionPlan>().notNull(),
    maxTurns: integer("max_turns").notNull(),
    maxHours: integer("max_hours").notNull(),
  },
  (t) => [
    ...owned(t, "mission_revisions"),
    revisionCheck("mission_revisions"),
    primaryKey({ columns: [t.organizationId, t.userId, t.agentId, t.missionId, t.revision] }),
    foreignKey({
      name: "mission_revisions_mission_fk",
      columns: [t.organizationId, t.userId, t.agentId, t.missionId],
      foreignColumns: [missions.organizationId, missions.userId, missions.agentId, missions.id],
    }).onDelete("cascade"),
    check(
      "mission_revisions_plan_ck",
      sql`max_turns>0 and max_hours>0 and plan ?& array['criteria','steps','objective','assumptions']
 and jsonb_array_length(plan->'criteria') between 3 and 5 and jsonb_array_length(plan->'steps') between 1 and 12 and jsonb_array_length(plan->'assumptions')<=8`,
    ),
  ],
);
export const backgroundEvidence = appSchema.table(
  "background_evidence",
  {
    id: id(),
    ...actor(),
    followUpId: uuid("follow_up_id"),
    missionId: uuid("mission_id"),
    criterionId: uuid("criterion_id").notNull(),
    version: version(),
    revision: integer("revision").notNull(),
    outcome: text("outcome", { enum: ["met", "pending", "review", "changed"] }).notNull(),
    references: jsonb("source_refs").$type<CheckedReference[]>().notNull().default([]),
    checkedAt: ts("checked_at").notNull().defaultNow(),
    sourceVersion: text("source_version"),
    humanConfirmed: boolean("human_confirmed").notNull().default(false),
  },
  (t) => [
    ...owned(t, "background_evidence"),
    foreignKey({
      name: "background_evidence_follow_fk",
      columns: [t.organizationId, t.userId, t.agentId, t.followUpId, t.revision],
      foreignColumns: [
        followUpRevisions.organizationId,
        followUpRevisions.userId,
        followUpRevisions.agentId,
        followUpRevisions.followUpId,
        followUpRevisions.revision,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "background_evidence_mission_fk",
      columns: [t.organizationId, t.userId, t.agentId, t.missionId, t.revision],
      foreignColumns: [
        missionRevisions.organizationId,
        missionRevisions.userId,
        missionRevisions.agentId,
        missionRevisions.missionId,
        missionRevisions.revision,
      ],
    }).onDelete("cascade"),
    unique("background_evidence_follow_uq").on(t.organizationId, t.followUpId, t.revision, t.criterionId),
    unique("background_evidence_mission_uq").on(t.organizationId, t.missionId, t.revision, t.criterionId),
    check(
      "background_evidence_refs_ck",
      sql`version>0 and revision>0 and num_nonnulls(follow_up_id,mission_id)=1 and outcome in ('met','pending','review','changed')
 and jsonb_array_length(source_refs)<=5 and (outcome<>'met' or jsonb_array_length(source_refs)>0)`,
    ),
  ],
);

// Every helper generation is bound to a real controlling event, including an approval return.
// Completing a batch marks the parent ready once, independently of any current process or timer wait.
const taskActor = () => ({
  ...conversation(),
  taskId: uuid("task_id").notNull(),
  parentEventId: uuid("parent_event_id").notNull(),
});
export const helperBatches = appSchema.table(
  "helper_batches",
  {
    id: id(),
    ...taskActor(),
    readyAt: ts("ready_at"),
    consumedAt: ts("consumed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    ...owned(t, "helper_batches"),
    taskFk(t, "helper_batches"),
    taskTurnFk(t, t.parentEventId, "helper_batches"),
    unique("helper_batches_task_uq").on(t.organizationId, t.taskId, t.parentEventId, t.id),
    uniqueIndex("helper_batches_pending_uq").on(t.organizationId, t.taskId).where(sql`consumed_at is null`),
    check("helper_batches_consumed_ck", sql`consumed_at is null or ready_at is not null`),
  ],
);
const helperStates = [
  "queued",
  "running",
  "waiting",
  "approval",
  "complete",
  "unresolved",
  "interrupted",
  "expired",
  "stopped",
] as const;
export const taskHelpers = appSchema.table(
  "task_helpers",
  {
    id: id(),
    ...taskActor(),
    batchId: uuid("batch_id").notNull(),
    slot: integer("slot").notNull(),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    assignment: text("assignment").notNull(),
    references: jsonb("source_refs").$type<CheckedReference[]>().notNull().default([]),
    status: text("status", { enum: helperStates }).notNull().default("queued"),
    recheckAt: ts("recheck_at").notNull().default(sql`now()+interval '1 minute'`),
    sequence: integer("sequence").notNull().default(0),
    mailbox: jsonb("mailbox").$type<string[]>().notNull().default([]),
    claims: jsonb("claims").$type<HelperClaim[]>().notNull().default([]),
    approvalId: uuid("approval_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    ...owned(t, "task_helpers"),
    taskFk(t, "task_helpers"),
    taskTurnFk(t, t.parentEventId, "task_helpers"),
    approvalFk(t, t.approvalId, "task_helpers"),
    foreignKey({
      name: "task_helpers_batch_fk",
      columns: [t.organizationId, t.taskId, t.parentEventId, t.batchId],
      foreignColumns: [
        helperBatches.organizationId,
        helperBatches.taskId,
        helperBatches.parentEventId,
        helperBatches.id,
      ],
    }).onDelete("cascade"),
    index("task_helpers_recheck_idx")
      .on(t.recheckAt, t.id)
      .where(sql`status in ('queued','running','approval','waiting')`),
    unique("task_helpers_slot_uq").on(t.organizationId, t.taskId, t.slot),
    unique("task_helpers_name_uq").on(t.organizationId, t.taskId, t.normalizedName),
    unique("task_helpers_parent_uq").on(t.organizationId, t.taskId, t.parentEventId, t.id),
    check(
      "task_helpers_limits_ck",
      sql`slot between 1 and 5 and sequence between 0 and 5 and status in ${list(helperStates)}
 and char_length(name) between 1 and 40 and char_length(normalized_name) between 1 and 120 and char_length(assignment) between 1 and 500
 and jsonb_array_length(source_refs)<=5 and jsonb_array_length(mailbox)<=8 and jsonb_array_length(claims)<=8
 and (status<>'complete' or jsonb_array_length(claims)>0) and (status<>'approval' or approval_id is not null)`,
    ),
  ],
);
export const backgroundExecutions = appSchema.table(
  "background_executions",
  {
    id: id(),
    ...conversation(),
    ...attempt(),
    taskId: uuid("task_id"),
    parentEventId: uuid("parent_event_id"),
    helperId: uuid("helper_id"),
    occurrenceId: uuid("occurrence_id"),
    eventId: uuid("event_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    approvalId: uuid("approval_id"),
    connectionId: uuid("connection_id").notNull(),
    laneId: uuid("lane_id").notNull(),
    modelRevision: text("model_revision").notNull(),
    assessment: jsonb("assessment").$type<BoundedAssessment>(),
  },
  (t) => [
    ...owned(t, "background_executions"),
    stateCheck("background_executions"),
    occurrenceFk(t, "background_executions"),
    taskFk(t, "background_executions"),
    taskTurnFk(t, t.eventId, "background_executions"),
    approvalFk(t, t.approvalId, "background_executions"),
    foreignKey({
      name: "background_executions_helper_fk",
      columns: [t.organizationId, t.taskId, t.parentEventId, t.helperId],
      foreignColumns: [
        taskHelpers.organizationId,
        taskHelpers.taskId,
        taskHelpers.parentEventId,
        taskHelpers.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "background_executions_event_fk",
      columns: [t.organizationId, t.agentId, t.userId, t.conversationId, t.eventId],
      foreignColumns: [
        agentTurns.organizationId,
        agentTurns.agentId,
        agentTurns.userId,
        agentTurns.conversationId,
        agentTurns.eventId,
      ],
    }).onDelete("cascade"),
    unique("background_executions_ordinal_uq").on(t.organizationId, t.taskId, t.helperId, t.ordinal),
    unique("background_executions_review_uq").on(t.organizationId, t.occurrenceId),
    unique("background_executions_event_uq").on(t.eventId),
    unique("background_executions_approval_uq").on(t.organizationId, t.approvalId),
    uniqueIndex("background_executions_active_uq")
      .on(t.organizationId, t.helperId)
      .where(sql`state in ('queued','claimed','admitted')`),
    check(
      "background_executions_binding_ck",
      sql`ordinal between 1 and 5 and
 ((helper_id is not null and task_id is not null and parent_event_id is not null and parent_event_id<>event_id and occurrence_id is null and assessment is null)
 or (occurrence_id is not null and ordinal=1 and num_nonnulls(helper_id,task_id,parent_event_id,approval_id)=0))`,
    ),
    index("background_executions_leases_idx")
      .on(t.leaseUntil, t.id)
      .where(sql`state in ('queued','claimed','admitted')`),
    index("background_executions_age_idx").on(t.finishedAt),
  ],
);

// The exact account is deliberately retained by ID, even if it is later removed.
// A guarded insert checks its original identity. Its label is never a stored recovery fact.
const failures = [
  "connection_lost",
  "managed_connection_lost",
  "source_unavailable",
  "model_not_allowed",
  "budget_exhausted",
  "timed_out",
  "outcome_unknown",
  "delivery_failed",
] as const;
export const backgroundFailures = appSchema.table(
  "background_failures",
  {
    id: id(),
    ...actor(),
    automationId: uuid("automation_id"),
    runId: uuid("run_id"),
    occurrenceId: uuid("occurrence_id"),
    cause: text("cause", { enum: failures }).notNull(),
    connectionKind: text("connection_kind", { enum: ["member", "organization", "bot"] }),
    serverId: uuid("server_id"),
    connectionId: uuid("connection_id"),
    repairedAt: ts("repaired_at"),
    createdAt: createdAt(),
  },
  (t) => [
    ...owned(t, "background_failures"),
    automationFk(t, "background_failures"),
    occurrenceFk(t, "background_failures"),
    foreignKey({
      name: "background_failures_run_fk",
      columns: [t.organizationId, t.automationId, t.runId],
      foreignColumns: [automationRuns.organizationId, automationRuns.automationId, automationRuns.id],
    }).onDelete("cascade"),
    unique("background_failures_run_uq").on(t.organizationId, t.runId),
    unique("background_failures_occurrence_uq").on(t.organizationId, t.occurrenceId),
    check(
      "background_failures_identity_ck",
      sql`num_nonnulls(run_id,occurrence_id)=1 and (run_id is null)=(automation_id is null)
 and cause in ${list(failures)} and
 ((cause='connection_lost' and connection_kind='member' and num_nonnulls(connection_id,server_id,connection_kind)=3)
 or (cause='managed_connection_lost' and connection_kind in ('organization','bot') and num_nonnulls(connection_id,server_id,connection_kind)=3)
 or (cause not in ('connection_lost','managed_connection_lost') and num_nonnulls(connection_id,server_id,connection_kind)=0))`,
    ),
    index("background_failures_history_idx").on(t.organizationId, t.automationId, t.createdAt),
  ],
);

/**
 * ADR-0157: what a watch already told its owner, and what waits to be told. The key is a keyed hash, never the source's
 * id in clear. A waiting item keeps its words until it is told; then the row keeps the hash only. A `service` row is a
 * source that could not be read, waiting or told; an `alert` or `summary` row is one message of that kind, or a summary
 * with nothing to say (its key is the run).
 */
export const automationWatchItems = appSchema.table(
  "automation_watch_items",
  {
    id: id(),
    ...actor(),
    automationId: uuid("automation_id").notNull(),
    kind: text("kind", { enum: ["item", "service", "alert", "summary"] }).notNull(),
    keyHash: text("key_hash").notNull(),
    /** The status an item had, as a keyed hash: another one is told again. */
    statusHash: text("status_hash"),
    heldTitle: text("held_title"),
    heldReason: text("held_reason"),
    /** The run that told it (counted for the daily cap); null while it waits. Not a reference: the memory outlives runs. */
    toldRunId: uuid("told_run_id"),
    toldAt: ts("told_at"),
    createdAt: createdAt(),
  },
  (t) => [
    ...personal(t, "automation_watch_items"),
    automationFk(t, "automation_watch_items"),
    unique("automation_watch_items_key_uq").on(t.automationId, t.kind, t.keyHash),
    check(
      "automation_watch_items_hash_ck",
      sql`key_hash ~ '^[0-9a-f]{64}$' and (status_hash is null or status_hash ~ '^[0-9a-f]{64}$')`,
    ),
    check(
      "automation_watch_items_state_ck",
      sql`kind in ('item','service','alert','summary') and (told_at is null)=(told_run_id is null) and
 (kind='item' or status_hash is null) and
 ((told_at is null and kind in ('item','service') and num_nonnulls(held_title,held_reason)=2 and char_length(held_title) between 1 and 160 and char_length(held_reason) between 1 and 300)
 or (told_at is not null and held_title is null and held_reason is null))`,
    ),
    index("automation_watch_items_told_idx").on(t.automationId, t.toldAt),
  ],
);

// Human decisions only. Private assistant threads have no foreign key or projection here.
const participants = sql`nullif(current_setting('app.user_id',true),'')::uuid in (sender_id,recipient_id)
 and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)`;
export const coordinationCases = appSchema.table(
  "coordination_cases",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull(),
    requestId: uuid("request_id").notNull(),
    senderId: uuid("sender_id").notNull(),
    recipientId: uuid("recipient_id").notNull(),
    subject: text("subject").notNull(),
    kind: text("kind").notNull(),
    dueAt: ts("due_at"),
    state: text("state").notNull(),
    events: jsonb("events").notNull().default([]),
    version: version(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    pgPolicy("case_participants", {
      as: "restrictive",
      for: "all",
      to: "ocw_app",
      using: participants,
      withCheck: participants,
    }),
    check("different_participants", sql`sender_id <> recipient_id`),
    unique("coordination_once").on(t.organizationId, t.senderId, t.requestId),
    unique("coordination_cases_org_id_uq").on(t.organizationId, t.id),
    ...(
      [
        ["sender", t.senderId],
        ["recipient", t.recipientId],
      ] as const
    ).flatMap(([name, col]) => [
      foreignKey({
        name: `coordination_${name}_fk`,
        columns: [t.organizationId, col],
        foreignColumns: [orgMembers.organizationId, orgMembers.userId],
      }).onDelete("cascade"),
      index(`coordination_${name}_recent`).on(t.organizationId, col, t.updatedAt),
    ]),
  ],
);
