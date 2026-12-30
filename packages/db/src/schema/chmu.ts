import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  aiUsageRecords,
  appSchema,
  connectorAccounts,
  dictationUsageRecords,
  messages,
  orgMembers,
  secrets,
} from "./app";
import { organization } from "./auth";

const time = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const owned = () => ({
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  ownerUserId: uuid("owner_user_id").notNull(),
  createdAt: time("created_at").notNull().defaultNow(),
});
type Owned = { organizationId: AnyPgColumn; ownerUserId: AnyPgColumn; id: AnyPgColumn };
const fences = (name: string, t: Owned) => [
  unique(`${name}_owner_uq`).on(t.organizationId, t.ownerUserId, t.id),
  foreignKey({
    name: `${name}_owner_fk`,
    columns: [t.organizationId, t.ownerUserId],
    foreignColumns: [orgMembers.organizationId, orgMembers.userId],
  }).onDelete("cascade"),
];
const parent = (name: string, t: Owned, key: AnyPgColumn, source: Owned) =>
  foreignKey({
    name,
    columns: [t.organizationId, t.ownerUserId, key],
    foreignColumns: [source.organizationId, source.ownerUserId, source.id],
  }).onDelete("cascade");

// ADR-0075. A login-bound control record has no content, recoverable request or conversation.
export const privateSessions = appSchema.table(
  "private_sessions",
  {
    ...owned(),
    loginId: text("login_id").notNull(),
    modelRef: text("model_ref").notNull(),
    reviewId: text("review_id").notNull(),
    openedAt: time("opened_at").notNull().defaultNow(),
    expiresAt: time("expires_at").notNull().default(sql`now()+interval '30 minutes'`),
    endedAt: time("ended_at"),
    activeAttemptId: uuid("active_attempt_id"),
    lastOrdinal: integer("last_ordinal").notNull().default(0),
  },
  (t) => [
    ...fences("private_sessions", t),
    index("private_sessions_expiry_idx").on(t.expiresAt).where(sql`ended_at is null`),
    check(
      "private_sessions_deadline_ck",
      sql`expires_at = opened_at + interval '30 minutes' and (ended_at is null or active_attempt_id is null) and last_ordinal>=0`,
    ),
  ],
);

// The existing immutable ledger alone stores money and tokens.
export const usageAttempts = appSchema.table(
  "usage_attempts",
  {
    ...owned(),
    producer: text("producer", {
      enum: [
        "chat",
        "title",
        "agent_chat_title",
        "session_summary",
        "digest",
        "agent_turn",
        "work_zone",
        "private",
        "meeting_minutes",
        "meeting_brief",
        "start_check",
        "pulse_check",
      ],
    }).notNull(),
    executionKey: uuid("execution_key").notNull(),
    ordinal: integer("ordinal").notNull(),
    grantId: uuid("grant_id").notNull(),
    requestKey: uuid("request_key"),
    backend: text("backend").notNull(),
    provider: text("provider").notNull(),
    modelId: text("model_id").notNull(),
    policyDay: date("policy_day", { mode: "string" }).notNull(),
    ledgerId: uuid("ledger_id"),
    settledAt: time("settled_at"),
    state: text("state", { enum: ["reserved", "dispatched", "settled", "in_doubt", "cancelled"] })
      .notNull()
      .default("reserved"),
    coverage: text("coverage", { enum: ["measured", "estimated", "partial", "unavailable", "aggregate"] }),
  },
  (t) => [
    ...fences("usage_attempts", t),
    unique("usage_attempts_origin_uq").on(t.organizationId, t.producer, t.executionKey, t.ordinal),
    uniqueIndex("usage_attempts_request_uq")
      .on(t.organizationId, t.producer, t.executionKey, t.requestKey)
      .where(sql`request_key is not null`),
    uniqueIndex("usage_attempts_record_uq").on(t.ledgerId).where(sql`ledger_id is not null`),
    foreignKey({
      name: "usage_attempts_record_fk",
      columns: [t.organizationId, t.ownerUserId, t.ledgerId],
      foreignColumns: [aiUsageRecords.organizationId, aiUsageRecords.requesterUserId, aiUsageRecords.id],
    }),
    index("usage_attempts_period_idx").on(t.organizationId, t.ownerUserId, t.createdAt),
    index("usage_attempts_pending_idx").on(t.createdAt).where(sql`state in ('reserved','dispatched')`),
    check(
      "usage_attempts_producer_ck",
      sql`producer in ('chat','title','agent_chat_title','session_summary','digest','agent_turn','work_zone','private','meeting_minutes','meeting_brief','start_check','pulse_check') and ordinal > 0 and char_length(model_id) between 1 and 256`,
    ),
    check(
      "usage_attempts_state_ck",
      sql`state in ('reserved','dispatched','settled','cancelled','in_doubt') and (state='settled')=(ledger_id is not null) and (state='settled')=(coverage is not null) and (coverage is null or coverage in ('measured','estimated','partial','unavailable','aggregate'))`,
    ),
  ],
);

export const usageBands = appSchema.table(
  "usage_bands",
  {
    ...owned(),
    policyDay: date("policy_day", { mode: "string" }).notNull(),
    budget: text("budget", { enum: ["org_key.cost", "org_key.requests", "chatgpt_plan.requests"] }).notNull(),
    band: smallint("band").notNull(),
  },
  (t) => [
    ...fences("usage_bands", t),
    unique("usage_bands_once_uq").on(t.organizationId, t.ownerUserId, t.policyDay, t.budget, t.band),
    check(
      "usage_bands_ck",
      sql`band in (80,95) and budget in ('org_key.cost','org_key.requests','chatgpt_plan.requests')`,
    ),
  ],
);

const binding = () => ({ serverId: uuid("server_id"), connectionId: uuid("connection_id") });
const account = (name: string, t: Owned & { serverId: AnyPgColumn; connectionId: AnyPgColumn }) =>
  foreignKey({
    name,
    columns: [t.organizationId, t.ownerUserId, t.serverId, t.connectionId],
    // 07.40 (D-05): a member's own account on that server, now in `connector_accounts` (ids preserved).
    foreignColumns: [
      connectorAccounts.organizationId,
      connectorAccounts.ownerUserId,
      connectorAccounts.serverId,
      connectorAccounts.id,
    ],
  }).onDelete("cascade");

export const meetingIntakes = appSchema.table(
  "meeting_intakes",
  {
    ...owned(),
    ...binding(),
    sourceVersion: text("source_version"),
    loginId: text("login_id").notNull(),
    source: text("source", { enum: ["recording", "audio"] }).notNull(),
    externalId: text("external_id"),
    revision: text("revision"),
    engine: text("engine"),
    frames: integer("frames").notNull().default(0),
    segments: smallint("segments").notNull().default(0),
    totalFrames: integer("total_frames"),
    state: text("state", { enum: ["open", "generating", "review", "saved", "cancelled"] })
      .notNull()
      .default("open"),
    expiresAt: time("expires_at").notNull(),
    reviewKey: uuid("review_key"),
    rangeCount: integer("range_count"),
    attemptId: uuid("attempt_id"),
  },
  (t) => [
    ...fences("meeting_intakes", t),
    account("meeting_intakes_account_fk", t),
    index("meeting_intakes_expiry_idx").on(t.expiresAt),
    check(
      "meeting_intakes_bounds_ck",
      sql`frames between 0 and 115200000 and segments between 0 and 24 and state in ('open','generating','review','saved','cancelled')`,
    ),
    check(
      "meeting_intakes_source_ck",
      sql`(source='audio' and source_version is null and engine is not null and connection_id is null and server_id is null and external_id is null and total_frames between 1 and 115200000 and total_frames is not null)
 or (source='recording' and source_version is not null and char_length(source_version)=64 and server_id is not null and connection_id is not null and external_id is not null and revision is not null and engine is null)`,
    ),
  ],
);

export const meetingSegments = appSchema.table(
  "meeting_segments",
  {
    ...owned(),
    intakeId: uuid("intake_id").notNull(),
    part: smallint("part").notNull(),
    attempt: smallint("attempt").notNull(),
    requestKey: uuid("request_key").notNull(),
    frames: integer("frames").notNull(),
    receiptId: uuid("receipt_id"),
    state: text("state", { enum: ["processing", "accepted", "failed", "uncertain", "replaced"] }).notNull(),
  },
  (t) => [
    ...fences("meeting_segments", t),
    parent("meeting_segments_intake_fk", t, t.intakeId, meetingIntakes),
    foreignKey({
      name: "meeting_segments_receipt_fk",
      columns: [t.organizationId, t.ownerUserId, t.receiptId],
      foreignColumns: [
        dictationUsageRecords.organizationId,
        dictationUsageRecords.userId,
        dictationUsageRecords.id,
      ],
    }),
    unique("meeting_segments_key_uq").on(t.organizationId, t.intakeId, t.requestKey),
    unique("meeting_segments_ordinal_uq").on(t.intakeId, t.part, t.attempt),
    unique("meeting_segments_receipt_uq").on(t.receiptId),
    check(
      "meeting_segments_ck",
      sql`frames between 1 and 4800000 and part between 0 and 23 and attempt>0 and state in ('processing','accepted','failed','uncertain','replaced')`,
    ),
  ],
);

export const meetingDrafts = appSchema.table(
  "meeting_drafts",
  {
    ...owned(),
    intakeId: uuid("intake_id").notNull(),
    document: jsonb("document").notNull(),
    revision: integer("revision").notNull().default(1),
    updatedAt: time("updated_at").notNull().defaultNow(),
    expiresAt: time("expires_at").notNull().default(sql`now()+interval '30 days'`),
  },
  (t) => [
    ...fences("meeting_drafts", t),
    parent("meeting_drafts_intake_fk", t, t.intakeId, meetingIntakes),
    unique("meeting_drafts_intake_uq").on(t.intakeId),
    index("meeting_drafts_expiry_idx").on(t.expiresAt),
    check(
      "meeting_drafts_ck",
      sql`revision > 0 and jsonb_typeof(document)='object' and pg_column_size(document)<=262144`,
    ),
  ],
);

export const meetingPublications = appSchema.table(
  "meeting_publications",
  {
    ...owned(),
    draftId: uuid("draft_id").notNull(),
    revision: integer("revision").notNull(),
    channelId: uuid("channel_id").notNull(),
    actionHash: text("action_hash").notNull(),
    expiresAt: time("expires_at").notNull(),
    messageId: uuid("message_id"),
  },
  (t) => [
    ...fences("meeting_publications", t),
    parent("meeting_publications_draft_fk", t, t.draftId, meetingDrafts),
    foreignKey({
      name: "meeting_publications_message_fk",
      columns: [t.organizationId, t.channelId, t.messageId],
      foreignColumns: [messages.organizationId, messages.conversationId, messages.id],
    }).onDelete("cascade"),
    unique("meeting_publications_key_uq").on(t.organizationId, t.ownerUserId, t.actionHash),
    unique("meeting_publications_message_uq").on(t.messageId),
  ],
);

export const meetingCalendars = appSchema.table(
  "meeting_calendars",
  {
    ...owned(),
    serverId: uuid("server_id").notNull(),
    connectionId: uuid("connection_id").notNull(),
    calendarId: text("calendar_id").notNull(),
    sourceVersion: text("source_version").notNull(),
    prepare: boolean("prepare").notNull().default(false),
    remind: boolean("remind").notNull().default(false),
    generation: integer("generation").notNull().default(1),
    cursor: text("cursor"),
    refreshAt: time("refresh_at").notNull().defaultNow(),
  },
  (t) => [
    ...fences("meeting_calendars", t),
    account("meeting_calendars_account_fk", t),
    unique("meeting_calendars_source_uq").on(t.organizationId, t.ownerUserId, t.connectionId, t.calendarId),
    index("meeting_calendars_refresh_idx").on(t.refreshAt),
    check(
      "meeting_calendars_ck",
      sql`generation>0 and char_length(source_version)=64 and char_length(calendar_id) between 1 and 256 and char_length(cursor)<=2048`,
    ),
  ],
);

export const meetingOccurrences = appSchema.table(
  "meeting_occurrences",
  {
    ...owned(),
    calendarId: uuid("calendar_id").notNull(),
    instanceKey: text("instance_key").notNull(),
    externalId: text("external_id").notNull(),
    revision: text("revision").notNull(),
    startsAt: time("starts_at"),
    endsAt: time("ends_at"),
    zone: text("zone").notNull(),
    cancelled: boolean("cancelled").notNull().default(false),
    prepare: boolean("prepare"),
    remind: boolean("remind"),
    prepareAt: time("prepare_at"),
    notifyAt: time("notify_at"),
    brief: jsonb("brief"),
    briefUntil: time("brief_until"),
    references: jsonb("source_refs"),
  },
  (t) => [
    ...fences("meeting_occurrences", t),
    parent("meeting_occurrences_calendar_fk", t, t.calendarId, meetingCalendars),
    unique("meeting_occurrences_stable_uq").on(t.calendarId, t.instanceKey),
    index("meeting_occurrences_prepare_idx").on(t.prepareAt).where(sql`prepare_at is not null`),
    index("meeting_occurrences_notify_idx").on(t.notifyAt).where(sql`notify_at is not null`),
    index("meeting_occurrences_expiry_idx").on(t.briefUntil).where(sql`brief_until is not null`),
    check(
      "meeting_occurrences_clock_ck",
      sql`(notify_at is null or (starts_at is not null and notify_at=starts_at-interval '10 minutes')) and (prepare_at is null or (starts_at is not null and prepare_at=starts_at-interval '15 minutes')) and (not cancelled or (brief is null and notify_at is null and prepare_at is null))`,
    ),
    check(
      "meeting_occurrences_brief_ck",
      sql`brief is null or (brief_until is not null and source_refs is not null and pg_column_size(brief)<=131072)`,
    ),
  ],
);

export const meetingClaims = appSchema.table(
  "meeting_claims",
  {
    ...owned(),
    occurrenceId: uuid("occurrence_id").notNull(),
    operation: text("operation", { enum: ["prepare", "notify"] }).notNull(),
    revision: text("revision").notNull(),
    dueAt: time("due_at").notNull(),
  },
  (t) => [
    ...fences("meeting_claims", t),
    parent("meeting_claims_occurrence_fk", t, t.occurrenceId, meetingOccurrences),
    check("meeting_claims_kind_ck", sql`operation in ('prepare','notify')`),
    uniqueIndex("meeting_claims_prepare_uq").on(t.occurrenceId, t.revision).where(sql`operation='prepare'`),
    uniqueIndex("meeting_claims_notify_uq").on(t.occurrenceId, t.dueAt).where(sql`operation='notify'`),
  ],
);

export const nativeInstallations = appSchema.table(
  "native_installations",
  {
    ...owned(),
    loginId: text("login_id").notNull(),
    generation: uuid("generation").notNull(),
    platform: text("platform", { enum: ["ios", "android"] }).notNull(),
    appId: text("app_id").notNull(),
    environment: text("environment", { enum: ["production", "sandbox"] }).notNull(),
    revision: integer("revision").notNull().default(1),
    consentedAt: time("consented_at").notNull(),
    expiresAt: time("expires_at").notNull(),
    tokenKey: text("token_key").notNull(),
    secretId: uuid("secret_id"),
    proofDigest: text("proof_digest"),
    retireDigest: text("retire_digest"),
    retireUntil: time("retire_until"),
    revokedAt: time("revoked_at"),
  },
  (t) => [
    ...fences("native_installations", t),
    foreignKey({
      name: "native_installations_secret_fk",
      columns: [t.organizationId, t.secretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }),
    uniqueIndex("native_installations_active_uq")
      .on(t.platform, t.appId, t.environment, t.tokenKey)
      .where(sql`revoked_at is null`),
    index("native_installations_login_idx").on(t.organizationId, t.loginId),
    index("native_installations_expiry_idx").on(t.expiresAt),
    check(
      "native_installations_ck",
      sql`platform in ('ios','android') and environment in ('production','sandbox') and revision>0 and ((revoked_at is not null and secret_id is null and proof_digest is null and retire_digest is null) or (revoked_at is null and secret_id is not null and proof_digest is not null and retire_digest is not null and retire_until is not null))`,
    ),
  ],
);
export const nativeDeliveries = appSchema.table(
  "native_deliveries",
  {
    ...owned(),
    installationId: uuid("installation_id").notNull(),
    revision: integer("revision").notNull(),
    noticeId: uuid("notice_id").notNull(),
    eventKey: text("event_key").notNull(),
    expiresAt: time("expires_at").notNull(),
    attempts: smallint("attempts").notNull().default(0),
    state: text("state", { enum: ["queued", "sending", "sent", "failed", "unknown", "skipped"] })
      .notNull()
      .default("queued"),
  },
  (t) => [
    ...fences("native_deliveries", t),
    parent("native_deliveries_installation_fk", t, t.installationId, nativeInstallations),
    unique("native_deliveries_event_uq").on(t.installationId, t.eventKey),
    check(
      "native_deliveries_ck",
      sql`revision>0 and attempts between 0 and 3 and state in ('queued','sending','sent','failed','unknown','skipped')`,
    ),
  ],
);
