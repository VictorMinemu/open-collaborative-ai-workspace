import type {
  AppReviewSettings,
  AutomationWatch,
  CheckoutAdmission,
  RuntimeUsageCapability,
  SessionArtifactFailure,
  SessionArtifactManifest,
  SessionFileSelection,
  StoredSignInStep,
  WorkFinding,
} from "@ocw/contracts";
import {
  APPEARANCE_CHAT_STYLES,
  APPEARANCE_CLOCKS,
  APPEARANCE_FONTS,
  APPEARANCE_TEXT_SIZES,
  APPEARANCE_THEMES,
  isOrgCredentialMode,
  isPerMemberMode,
  SIDEBAR_ORDER_ITEMS_MAX,
  SIDEBAR_ORDER_ITEMS_PATTERN,
  SIDEBAR_ORDER_KEY_PATTERN,
  SIDEBAR_SECTION_KEY_PATTERN,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  halfvec,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { organization, user } from "./auth";

/**
 * Domain plane. EVERY table here that has `organization_id` gets ENABLE + FORCE RLS and the
 * `tenant_isolation` policy automatically from `sql/post-migrate.sql` (run by `migrate` every time), and
 * is covered by the cross-tenant enumerator test. Add new tables here; never bypass `withTenant()`.
 */
export const appSchema = pgSchema("app");

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const orgId = () =>
  uuid("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const createdAt = () => ts("created_at").notNull().defaultNow();

/**
 * Phase 07.23 (D-07; ADR-0059): what started a bot turn, the same eight values as `@ocw/contracts` `TurnOriginKind`.
 * `mention` (a person's message, a DM, a card action), `reply_mode` (a channel in reply mode), `automation` (a run),
 * `automation_item` (a fan-out or inbound item), `consult` (another agent asked), `work_session` (a bot-started session
 * woke it), `task` (a long task continued) and `chat_open` (reserved: `ocw_chat_open` starts no turn in v1, D-12).
 * Phase 07.24 (D-12; ADR-0060): `question_answer` (a person's answer to the agent's question card, delivered as that
 * person's turn; its ref is the question).
 * Phase 07.26 (D-37): `onboarding` (an interview turn) and `import` (the import review turn).
 * ADR-0151: `person_request` (a colleague's request reached this agent; its ref is the request).
 */
const TURN_ORIGIN_KINDS = [
  "mention",
  "reply_mode",
  "automation",
  "automation_item",
  "consult",
  "work_session",
  "workspace_mcp",
  "task",
  "chat_open",
  "question_answer",
  "onboarding",
  "import",
  "person_request",
] as const;
const TURN_ORIGIN_KINDS_SQL = sql.raw(`(${TURN_ORIGIN_KINDS.map((k) => `'${k}'`).join(",")})`);
/** Phase 07.23 (D-08): the closed palette of agent colours, the eight keys of `@ocw/contracts` `AGENT_COLORS`. */
const AGENT_COLORS = ["indigo", "violet", "fuchsia", "rose", "amber", "emerald", "sky", "slate"] as const;
const AGENT_COLORS_SQL = sql.raw(`(${AGENT_COLORS.map((k) => `'${k}'`).join(",")})`);

// ---------------------------------------------------------------- organization

/** Projection of auth.member + auth.user maintained by identity in the same transaction. */
export const orgMembers = appSchema.table(
  "org_members",
  {
    /** Surrogate id (better-auth's adapter requires an `id` on every model it writes). */
    id: uuid("id").notNull().unique().default(sql`uuidv7()`),
    organizationId: orgId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    displayName: text("display_name").notNull(),
    email: text("email"),
    avatarUrl: text("avatar_url"),
    /** The four PRD roles (D-06); the single source of truth for a member's organization role. */
    role: text("role", { enum: ["standard", "developer", "lead", "admin"] }).notNull(),
    /** Profile status (ORG-06): optional emoji + short text, clearable. */
    statusEmoji: text("status_emoji"),
    statusText: text("status_text"),
    /** Set when an admin deactivates the member: no sign-in, every permission denied. */
    deactivatedAt: ts("deactivated_at"),
    joinedAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    unique("launch_reader_member_uq").on(t.organizationId, t.userId, t.id),
    check("org_members_role_check", sql`${t.role} in ('standard','developer','lead','admin')`),
  ],
);

/**
 * Organization hierarchy (D-07): departments, teams and hierarchy projects. `app.projects` keeps meaning
 * "a repository registered on a device"; hierarchy projects are `kind = 'project'` rows here.
 */
export const orgUnits = appSchema.table(
  "org_units",
  {
    id: id(),
    organizationId: orgId(),
    /** null = top level (child of the organization root). */
    parentId: uuid("parent_id").references((): AnyPgColumn => orgUnits.id, { onDelete: "restrict" }),
    kind: text("kind", { enum: ["department", "team", "project"] }).notNull(),
    name: text("name").notNull(),
    /** Ancestor ids root→self (self last). Maintained only by organization/units.ts under the org lock. */
    path: uuid("path").array().notNull(),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /**
     * Phase 07.17 (D-14, PD-12): the unit's `@handle`, generated ONCE from its name (`unitHandle`, then "-2", "-3", …
     * with the base trimmed so the handle stays at most 40 characters, until it differs from every other unit handle and
     * every live bot username of the organization) and never changed by a rename or a move. An insert that omits it
     * (N-1 code, raw inserts) gets it from the `org_units_fill_handle` trigger, the same SQL allocator the migration's
     * backfill ran (`app.org_unit_handle`), so the column is NOT NULL for every writer.
     */
    handle: text("handle")
      .notNull()
      .$defaultFn(() => sql`null`),
  },
  (t) => [
    index("org_units_parent_idx").on(t.organizationId, t.parentId),
    index("org_units_path_gin").using("gin", t.path),
    // NULLS NOT DISTINCT (top-level siblings collide too) is hand-added in the identity_org migration:
    // drizzle 1.0.0-rc.4 has no builder for it.
    uniqueIndex("org_units_sibling_name_uq").on(t.organizationId, t.parentId, sql`lower(${t.name})`),
    check("org_units_kind_check", sql`${t.kind} in ('department','team','project')`),
    /** Phase 07.5: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("org_units_org_id_uq").on(t.organizationId, t.id),
    /** Phase 07.17 (D-14): one unit per handle in an organization, in the `UNIT_HANDLE_RE` grammar. */
    uniqueIndex("org_units_handle_uq").on(t.organizationId, t.handle),
    check("org_units_handle_check", sql`${t.handle} ~ '^[a-z0-9]([a-z0-9._-]{0,46}[a-z0-9])?$'`),
  ],
);

/** Unit membership (D-06): `lead` grants unit.members.manage on the unit subtree. */
export const unitMemberships = appSchema.table(
  "unit_memberships",
  {
    organizationId: orgId(),
    unitId: uuid("unit_id")
      .notNull()
      .references(() => orgUnits.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["member", "lead"] })
      .notNull()
      .default("member"),
    addedBy: uuid("added_by"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.unitId, t.userId] }),
    index("unit_memberships_user_idx").on(t.organizationId, t.userId),
    check("unit_memberships_role_check", sql`${t.role} in ('member','lead')`),
  ],
);

/**
 * Phase 07.22 (D-14; ADR-0058): the unit an invitation sent from the Teams page joins, one per invitation. The
 * invitation itself is an auth-plane row (`auth.invitation`), so `invitation_id` carries no foreign key; the API writes
 * this row after its own resolver decision on the unit (`unit.members.manage`) and, on acceptance, re-decides whether
 * the inviter may still staff the unit. Tenant isolation only (the generic `tenant_isolation`).
 */
export const invitationUnits = appSchema.table(
  "invitation_units",
  {
    organizationId: orgId(),
    invitationId: uuid("invitation_id").notNull(),
    unitId: uuid("unit_id").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    /** One unit per invitation. */
    primaryKey({ name: "invitation_units_pkey", columns: [t.organizationId, t.invitationId] }),
    foreignKey({
      name: "invitation_units_unit_fk",
      columns: [t.organizationId, t.unitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    index("invitation_units_unit_idx").on(t.organizationId, t.unitId),
  ],
);

/** Explicit allow/deny rules (D-02). Deny beats allow; allow never grants a non-delegable permission. */
export const permissionRules = appSchema.table(
  "permission_rules",
  {
    id: id(),
    organizationId: orgId(),
    /** null = the whole organization; otherwise the unit subtree. */
    scopeUnitId: uuid("scope_unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    subjectKind: text("subject_kind", { enum: ["everyone", "role", "user", "agent"] }).notNull(),
    /** Role name, user id or agent id; null for `everyone`. */
    subjectId: text("subject_id"),
    /** Exact permission or `prefix.*`. */
    permission: text("permission").notNull(),
    /** Tool layer: restricts the rule to one tool (e.g. a Work Zone tool name); null = any. */
    tool: text("tool"),
    effect: text("effect", { enum: ["allow", "deny"] }).notNull(),
    /**
     * Phase 07.2 (D-04): restricts a `memory.*` rule to one folder of a scope, in folder form (`hr/`, always ending
     * with `/`, matched on segment boundaries by the resolver); null = every path.
     */
    pathPrefix: text("path_prefix"),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    index("permission_rules_org_idx").on(t.organizationId),
    check("permission_rules_subject_kind_check", sql`${t.subjectKind} in ('everyone','role','user','agent')`),
    check("permission_rules_effect_check", sql`${t.effect} in ('allow','deny')`),
    check(
      "permission_rules_path_prefix_check",
      sql`${t.pathPrefix} is null or (${t.permission} like 'memory.%' and ${t.pathPrefix} like '%/')`,
    ),
  ],
);

// ---------------------------------------------------------------- audit

/** Append-only (no UPDATE/DELETE grants). PRD field list maps 1:1. */
export const auditEvents = appSchema.table(
  "audit_events",
  {
    id: id(),
    organizationId: orgId(),
    occurredAt: ts("occurred_at").notNull().defaultNow(),
    actorKind: text("actor_kind", { enum: ["user", "agent", "system", "device"] }).notNull(),
    actorId: uuid("actor_id"),
    agentId: uuid("agent_id"),
    userId: uuid("user_id"),
    deviceId: uuid("device_id"),
    sessionId: text("session_id"),
    clientKind: text("client_kind"),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    action: text("action").notNull(),
    result: text("result", { enum: ["success", "denied", "error"] }).notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    traceId: text("trace_id"),
  },
  (t) => [
    index("audit_events_org_time_idx").on(t.organizationId, t.occurredAt),
    /** ADR-0140: the two append-only marks that decide whether a session predates its device's signed identity. */
    index("audit_events_consent_marks_idx")
      .on(t.organizationId, t.action, t.resourceId)
      .where(sql`action in ('device.identity_bound', 'work_session.assigned')`),
  ],
);

// ---------------------------------------------------------------- realtime

export const streams = appSchema.table(
  "streams",
  {
    id: text("id").primaryKey(), // 'conv:<id>' | 'user:<id>' | 'org:<id>' | 'ws:<id>'
    organizationId: orgId(),
    lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
  },
  (t) => [index("streams_org_idx").on(t.organizationId)],
);

export const streamEvents = appSchema.table(
  "stream_events",
  {
    streamId: text("stream_id").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    organizationId: orgId(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    actorUserId: uuid("actor_user_id"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.streamId, t.seq] }), index("stream_events_org_idx").on(t.organizationId)],
);

// ---------------------------------------------------------------- chat

export const conversations = appSchema.table(
  "conversations",
  {
    id: id(),
    organizationId: orgId(),
    /**
     * Phase 07.23 (D-02; ADR-0059): `agent_chat` is one of a person's several chats with one of their personal agents
     * (its row in `agent_chats`); always `layout = 'text'`, members exactly the owner and the agent (the
     * `agent_chat_members_guard` trigger), visible only to the owner (`conversations_agent_chat_owner_backstop`). No
     * DDL: the column has no CHECK, the enum is the code's.
     */
    kind: text("kind", {
      enum: ["channel", "dm", "group", "ai_chat", "thread", "work_session", "agent_chat"],
    }).notNull(),
    name: text("name"),
    slug: text("slug"),
    topic: text("topic"),
    visibility: text("visibility", { enum: ["public", "private"] })
      .notNull()
      .default("public"),
    parentConversationId: uuid("parent_conversation_id"),
    rootMessageId: uuid("root_message_id"),
    createdBy: uuid("created_by"),
    archivedAt: ts("archived_at"),
    createdAt: createdAt(),
    /**
     * Direct conversations only (P-06, `dmKeyOf`): every member's `<kind>:<id>` sorted and joined by `|`, ids
     * only. A bot DM keeps the 3.1 form `agent:<botId>|user:<userId>`; a human pair is `user:<a>|user:<b>`; a
     * group lists every member. Unique per organization and kind (`dm` and `group` separately).
     */
    dmKey: text("dm_key"),
    /** Channels only: the department, team or project the sidebar groups it under (CHAT-02); null = org. */
    unitId: uuid("unit_id").references(() => orgUnits.id, { onDelete: "set null" }),
    /**
     * Phase 07.1 (D-01): `board` turns a channel into a board of cards (`boards`, `board_columns`, `board_cards`);
     * every other conversation, and every channel created before, is `text`. Only a `channel` can be a board.
     */
    layout: text("layout", { enum: ["text", "board"] })
      .notNull()
      .default("text"),
  },
  (t) => [
    check("conversations_layout_check", sql`${t.layout} in ('text','board')`),
    check("conversations_layout_kind_check", sql`${t.layout} = 'text' or ${t.kind} = 'channel'`),
    index("conversations_org_kind_idx").on(t.organizationId, t.kind),
    index("conversations_org_unit_idx").on(t.organizationId, t.unitId),
    uniqueIndex("conversations_org_dm_key_uq").on(t.organizationId, t.dmKey).where(sql`kind = 'dm'`),
    uniqueIndex("conversations_org_group_key_uq").on(t.organizationId, t.dmKey).where(sql`kind = 'group'`),
    uniqueIndex("conversations_org_slug_uq")
      .on(t.organizationId, t.slug)
      .where(sql`kind = 'channel' and slug is not null`),
    uniqueIndex("conversations_thread_root_uq")
      .on(t.organizationId, t.rootMessageId)
      .where(sql`root_message_id is not null`),
    /** Phase 07.8: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("conversations_org_id_uq").on(t.organizationId, t.id),
  ],
);

export const conversationMembers = appSchema.table(
  "conversation_members",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    organizationId: orgId(),
    memberKind: text("member_kind", { enum: ["user", "agent"] }).notNull(),
    memberId: uuid("member_id").notNull(),
    role: text("role", { enum: ["owner", "member"] })
      .notNull()
      .default("member"),
    joinedAt: createdAt(),
    lastReadSeq: bigint("last_read_seq", { mode: "number" }).notNull().default(0),
    /** Per-conversation notification level (CHAT-10); `default` follows the user's prefs and the kind. */
    notifyLevel: text("notify_level", { enum: ["default", "all", "mentions", "nothing"] })
      .notNull()
      .default("default"),
    muted: boolean("muted").notNull().default(false),
    /**
     * Phase 07.23 (D-05): when this member pinned the conversation to the top of their list; null = not pinned. Per
     * member and generic for every kind (only the Agent section offers it for now).
     */
    pinnedAt: ts("pinned_at"),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.memberKind, t.memberId] }),
    index("conversation_members_member_idx").on(t.organizationId, t.memberKind, t.memberId),
    check(
      "conversation_members_notify_level_check",
      sql`${t.notifyLevel} in ('default','all','mentions','nothing')`,
    ),
  ],
);

/**
 * Messages. `search_tsv` (a STORED generated tsvector over `body`, three unaccented text search configurations)
 * is hand-written in the chat_workspace migration and deliberately kept OUT of this schema: drizzle has no
 * builder for it, and only the search module reads it, with raw SQL (D-04, ADR-0016).
 */
export const messages = appSchema.table(
  "messages",
  {
    id: id(),
    /** ADR-0065. NULL is unknown. Only an eligible original send may be typed. */
    learningInput: text("learning_input", { enum: ["typed", "excluded"] }),
    learningFeedback: text("learning_feedback", { enum: ["correction", "instruction"] }),
    learningInvocationId: uuid("learning_invocation_id"),
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** seq of the `message.created` event on the conversation stream. */
    seq: bigint("seq", { mode: "number" }).notNull(),
    authorKind: text("author_kind", { enum: ["user", "agent", "system"] }).notNull(),
    authorId: uuid("author_id"),
    body: text("body").notNull(),
    mentions: jsonb("mentions")
      .$type<Array<{ kind: "user" | "agent" | "unit"; id: string }>>()
      .notNull()
      .default([]),
    status: text("status", { enum: ["sent", "streaming", "completed", "failed"] })
      .notNull()
      .default("sent"),
    /** Root message id when this is a thread reply. */
    threadId: uuid("thread_id"),
    quotedMessageId: uuid("quoted_message_id"),
    replyCount: integer("reply_count").notNull().default(0),
    lastReplyAt: ts("last_reply_at"),
    clientKind: text("client_kind"),
    sessionId: text("session_id"),
    clientMessageId: text("client_message_id"),
    createdAt: createdAt(),
    editedAt: ts("edited_at"),
    /** Tombstone (P-05): body '' and mentions [] once set; the prior body lives in message_versions. */
    deletedAt: ts("deleted_at"),
    deletedBy: uuid("deleted_by"),
    /**
     * Phase 07.23 (D-07, UI-SPEC R8): what made a bot post this message, written once at insert and never changed: the
     * origin kind of its turn (`agent_turns.origin_kind`, or set directly by a platform post such as a run anchor) and
     * the stable id of its source (automation, task, consult chain, bot work session). Null for people's messages and
     * for every message stored before 07.23. Plain ledger ids (no foreign keys): the origin outlives its source.
     */
    originKind: text("origin_kind", { enum: TURN_ORIGIN_KINDS }),
    originRef: uuid("origin_ref"),
    /** Phase 07.23 (D-07, D-09): the bot turn that posted this message (`agent_turns.event_id`), when one did. */
    turnEventId: uuid("turn_event_id"),
    /**
     * Phase 07.24 (D-11, D-12; ADR-0060): the question (`agent_questions.id`) this message answers, a structural
     * reference written once at insert (never a text prefix). One answer message per question. A plain ledger id (no
     * foreign key): the answer outlives its question.
     */
    answersQuestionId: uuid("answers_question_id"),
    /**
     * Phase 07.27 (D-31; UI-SPEC R17): the skill a person invoked with `/name` in this message, written once at insert:
     * `{ skillId | null, name, version?, state }` (a null `skillId` is a system skill; the title is resolved per viewer
     * at read time, never stored). Null for every other message and every message stored before 07.27.
     */
    invokedSkill: jsonb("invoked_skill").$type<{
      skillId: string | null;
      name: string;
      version?: string;
      state: string;
    }>(),
    /**
     * Phase 07.27 (D-32, D-53; UI-SPEC R17): a platform event shown as a divider instead of a message body, from a closed
     * list (`context_compacted`: `/compact` summarised the agent's context). Null for every ordinary message.
     */
    systemEvent: text("system_event", { enum: ["context_compacted"] }),
  },
  (t) => [
    foreignKey({
      name: "messages_learning_invocation_fk",
      columns: [t.organizationId, t.learningInvocationId],
      foreignColumns: [t.organizationId, t.id],
    }),
    check(
      "messages_learning_ck",
      sql`(${t.learningInput} is null or ${t.learningInput} in ('typed','excluded')) and ((${t.learningFeedback} is null and ${t.learningInvocationId} is null) or (${t.learningInput} is not distinct from 'typed' and ${t.learningFeedback} is not null and ${t.learningFeedback} in ('correction','instruction') and ${t.learningInvocationId} is not null))`,
    ),
    index("messages_conv_seq_idx").on(t.organizationId, t.conversationId, t.seq),
    /** Target of `board_cards_message_fk` (Phase 07.1): a card's root message lives in the card's board channel. */
    unique("messages_id_conversation_uq").on(t.id, t.conversationId),
    /** Target of composite keys that carry the organization (FKs bypass RLS), e.g. `agent_chain_hops_question_fk`. */
    unique("messages_org_id_uq").on(t.organizationId, t.id),
    unique("messages_background_anchor_uq").on(t.organizationId, t.conversationId, t.id),
    unique("messages_quote_target_uq").on(t.organizationId, t.conversationId, t.id),
    foreignKey({
      name: "messages_quote_fk",
      columns: [t.organizationId, t.conversationId, t.quotedMessageId],
      foreignColumns: [t.organizationId, t.conversationId, t.id],
    }),
    check("messages_quote_not_self", sql`${t.quotedMessageId} is distinct from ${t.id}`),
    index("messages_quoted_idx")
      .on(t.organizationId, t.quotedMessageId)
      .where(sql`quoted_message_id is not null`),
    index("messages_thread_idx").on(t.organizationId, t.threadId),
    /** Idempotent posts: the same author + client key (agent idempotencyKey, web clientMessageId) never duplicates. */
    uniqueIndex("messages_author_client_msg_uq")
      .on(t.organizationId, t.authorKind, t.authorId, t.clientMessageId)
      .where(sql`client_message_id is not null`),
    check(
      "messages_origin_kind_check",
      sql`${t.originKind} is null or ${t.originKind} in ${TURN_ORIGIN_KINDS_SQL}`,
    ),
    /** Phase 07.24 (D-11): the first answer wins; a question never gets a second answer message. */
    uniqueIndex("messages_answers_question_uq")
      .on(t.answersQuestionId)
      .where(sql`answers_question_id is not null`),
    /** Phase 07.27 (D-53): the closed list of platform events a message can carry. */
    check(
      "messages_system_event_check",
      sql`${t.systemEvent} is null or ${t.systemEvent} in ('context_compacted')`,
    ),
  ],
);

// ---------------------------------------------------------------- chat workspace (Phase 4)

/**
 * Append-only history of message edits and deletes (CHAT-06): the body BEFORE each change. `post-migrate.sql`
 * revokes UPDATE, DELETE and TRUNCATE from the app role, so history can only grow.
 */
export const messageVersions = appSchema.table(
  "message_versions",
  {
    id: id(),
    organizationId: orgId(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    /** `regenerate` (Phase 5): the assistant answer replaced by a regeneration, kept append-only. */
    kind: text("kind", { enum: ["edit", "delete", "regenerate"] }).notNull(),
    body: text("body").notNull(),
    mentions: jsonb("mentions")
      .$type<Array<{ kind: "user" | "agent" | "unit"; id: string }>>()
      .notNull()
      .default([]),
    editedByKind: text("edited_by_kind", { enum: ["user", "agent", "system"] }).notNull(),
    editedBy: uuid("edited_by"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("message_versions_message_version_uq").on(t.messageId, t.version),
    index("message_versions_org_message_idx").on(t.organizationId, t.messageId),
    check("message_versions_kind_check", sql`${t.kind} in ('edit','delete','regenerate')`),
    check("message_versions_edited_by_kind_check", sql`${t.editedByKind} in ('user','agent','system')`),
  ],
);

/** One row per (message, emoji, reactor) (CHAT-07). */
export const messageReactions = appSchema.table(
  "message_reactions",
  {
    organizationId: orgId(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").notNull(),
    emoji: text("emoji").notNull(),
    memberKind: text("member_kind", { enum: ["user", "agent"] }).notNull(),
    memberId: uuid("member_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.emoji, t.memberKind, t.memberId] }),
    index("message_reactions_org_conv_idx").on(t.organizationId, t.conversationId),
    check("message_reactions_emoji_len_check", sql`char_length(${t.emoji}) <= 32`),
    check("message_reactions_member_kind_check", sql`${t.memberKind} in ('user','agent')`),
  ],
);

/** Pinned messages of a conversation (CHAT-13). */
export const messagePins = appSchema.table(
  "message_pins",
  {
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    pinnedBy: uuid("pinned_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.messageId] })],
);

/** Personal saved messages (CHAT-13). */
export const messageSaves = appSchema.table(
  "message_saves",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.messageId] }),
    index("message_saves_org_user_idx").on(t.organizationId, t.userId, t.createdAt),
  ],
);

/**
 * In-app notifications (CHAT-08/09/10). Ids and the actor only, never a body or snippet (Pitfall 9): the inbox
 * re-checks access and computes snippets at read time. One per (user, message): the strongest kind wins.
 */
export const notifications = appSchema.table(
  "notifications",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    kind: text("kind", {
      enum: [
        "mention",
        "channel",
        "here",
        "dm",
        "group_dm",
        "thread_reply",
        "ai_chat_shared",
        "card_updated",
        "team_mention",
        "agent_chat_opened",
      ],
    }).notNull(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    threadRootId: uuid("thread_root_id"),
    actorKind: text("actor_kind", { enum: ["user", "agent", "system"] }).notNull(),
    actorId: uuid("actor_id"),
    createdAt: createdAt(),
    readAt: ts("read_at"),
    /**
     * Phase 07.17 (D-07): the team a `team_mention` names (an id, never its name). Deleting the unit only unlinks it
     * (`ON DELETE SET NULL ("unit_id")`, hand-narrowed in the migration so `organization_id` is never cleared).
     */
    unitId: uuid("unit_id"),
  },
  (t) => [
    foreignKey({
      name: "notifications_unit_fk",
      columns: [t.organizationId, t.unitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("set null"),
    uniqueIndex("notifications_user_message_uq").on(t.userId, t.messageId),
    index("notifications_org_user_created_idx").on(t.organizationId, t.userId, t.createdAt),
    index("notifications_unread_idx")
      .on(t.organizationId, t.userId, t.conversationId)
      .where(sql`read_at is null`),
    /** Phase 07.23 (D-13): `agent_chat_opened` = "Your agent opened «title»", the first message of a bot-opened chat. */
    check(
      "notifications_kind_check",
      sql`${t.kind} in ('mention','channel','here','dm','group_dm','thread_reply','ai_chat_shared','card_updated','team_mention','agent_chat_opened')`,
    ),
    check("notifications_actor_kind_check", sql`${t.actorKind} in ('user','agent','system')`),
  ],
);

/** A user's notification preferences in one organization (CHAT-10); no row = DEFAULT_NOTIFICATION_PREFS. */
export const notificationPrefs = appSchema.table(
  "notification_prefs",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    dndUntil: ts("dnd_until"),
    desktopEnabled: boolean("desktop_enabled").notNull().default(true),
    webEnabled: boolean("web_enabled").notNull().default(true),
    defaultLevel: text("default_level", { enum: ["all", "mentions", "nothing"] })
      .notNull()
      .default("mentions"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    check("notification_prefs_default_level_check", sql`${t.defaultLevel} in ('all','mentions','nothing')`),
  ],
);

/** Per-user read cursor of a thread (Threads view, CHAT-02). */
export const threadReads = appSchema.table(
  "thread_reads",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    rootMessageId: uuid("root_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    lastReadSeq: bigint("last_read_seq", { mode: "number" }).notNull().default(0),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.rootMessageId] })],
);

/**
 * Message attachments (CHAT-12, D-03). Object keys derive from ids only (`org/<org>/conv/<conv>/att/<id>/…`);
 * `filename` is sanitized display text. `pending` until the API verified the upload; swept when abandoned.
 */
export const attachments = appSchema.table(
  "attachments",
  {
    id: id(),
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
    /** Phase 06.1 (P-05): the Work Zone prompt the image was sent with; never set together with `messageId`. */
    workPromptId: uuid("work_prompt_id").references((): AnyPgColumn => workPrompts.id, {
      onDelete: "set null",
    }),
    /** 06.1-02: the image's place in its prompt's request order (0-based); what the device receives and lists show. */
    workPromptPosition: smallint("work_prompt_position"),
    /** A session output belongs to the turn but must never enter its input list on dispatch or replay. */
    workResult: boolean("work_result").notNull().default(false),
    uploaderId: uuid("uploader_id").notNull(),
    filename: text("filename").notNull(),
    /** What the browser declared (and the presigned PUT signed). */
    declaredType: text("declared_type").notNull(),
    /** What the API sniffed from the bytes. */
    contentType: text("content_type"),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256"),
    status: text("status", { enum: ["pending", "ready", "rejected", "deleted"] })
      .notNull()
      .default("pending"),
    /** Antivirus scanning is deferred (CONTEXT); the column keeps room for it. */
    scanStatus: text("scan_status", { enum: ["not_scanned"] })
      .notNull()
      .default("not_scanned"),
    width: integer("width"),
    height: integer("height"),
    hasRenditions: boolean("has_renditions").notNull().default(false),
    /** Byte size of the stored `large.webp` rendition, recorded by `complete` (06.1: the prompt budget, no storage call). */
    largeBytes: integer("large_bytes"),
    /**
     * Phase 07.8 (07.8-10, SBX-02): the bot turn (`agent_turns.event_id`) whose `ocw_sandbox_share` stored this file.
     * The row stays `pending` (uploader = the bot) until that turn's reply links it, and is swept like any abandoned
     * upload when no reply comes. Null for every upload made by a person.
     */
    eventId: uuid("event_id"),
    /**
     * Phase 07.25 (D-05, D-33): what a server-made copy was copied from (`attachment` = another attachment, `saved` = a
     * Saved file); null for every browser upload and every bot share. Set only on server-made copies; the sweep removes
     * a copy never sent (ready, no message, no work prompt) after 24 h.
     */
    copiedFromKind: text("copied_from_kind", { enum: ["attachment", "saved"] }),
    createdAt: createdAt(),
    completedAt: ts("completed_at"),
    deletedAt: ts("deleted_at"),
    purgedAt: ts("purged_at"),
  },
  (t) => [
    unique("attachments_org_id_conv_uq").on(t.organizationId, t.id, t.conversationId),
    index("attachments_org_conv_idx").on(t.organizationId, t.conversationId),
    /** Phase 07.25 (D-03): a conversation's sent files, newest first (the uploads listing; keyset on created_at, id). */
    index("attachments_org_conv_ready_idx")
      .on(t.organizationId, t.conversationId, t.createdAt.desc(), t.id.desc())
      .where(sql`status = 'ready' and message_id is not null`),
    /** Phase 07.25 (D-33): the sweep's arm for copies never sent. */
    index("attachments_copy_sweep_idx")
      .on(t.createdAt)
      .where(
        sql`status = 'ready' and copied_from_kind is not null and message_id is null and work_prompt_id is null`,
      ),
    index("attachments_org_message_idx").on(t.organizationId, t.messageId),
    index("attachments_org_work_prompt_idx").on(t.organizationId, t.workPromptId),
    index("attachments_org_event_idx").on(t.organizationId, t.eventId).where(sql`event_id is not null`),
    index("attachments_sweep_idx")
      .on(t.status, t.createdAt)
      .where(sql`purged_at is null and status in ('pending','rejected','deleted')`),
    check("attachments_status_check", sql`${t.status} in ('pending','ready','rejected','deleted')`),
    check("attachments_scan_status_check", sql`${t.scanStatus} in ('not_scanned')`),
    check("attachments_one_link_check", sql`${t.messageId} is null or ${t.workPromptId} is null`),
    check(
      "attachments_copied_from_kind_check",
      sql`${t.copiedFromKind} is null or ${t.copiedFromKind} in ('attachment','saved')`,
    ),
  ],
);

// ---------------------------------------------------------------- agents & models

export const agents = appSchema.table(
  "agents",
  {
    id: id(),
    organizationId: orgId(),
    name: text("name").notNull(),
    username: text("username").notNull(),
    avatarUrl: text("avatar_url"),
    description: text("description"),
    instructions: text("instructions").notNull(),
    modelProvider: text("model_provider", {
      enum: ["anthropic", "openai", "openrouter", "openai-compatible", "openai-codex", "mock"],
    }).notNull(),
    modelId: text("model_id").notNull(),
    /** Team-bot options in addition to the default, intersected with live policy at dispatch. */
    chatModels: text("chat_models").array().notNull().default(sql`'{}'::text[]`),
    runtime: text("runtime", { enum: ["openclaw"] })
      .notNull()
      .default("openclaw"),
    status: text("status", { enum: ["provisioning", "ready", "error", "disabled"] })
      .notNull()
      .default("provisioning"),
    statusMessage: text("status_message"),
    runtimeRef: jsonb("runtime_ref").$type<Record<string, unknown>>().notNull().default({}),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /** Soft delete: authored messages keep resolving the agent's name; the username becomes reusable. */
    deletedAt: ts("deleted_at"),
    /** D-01: `team` bots belong to the organization; `personal` bots to `owner_user_id` only. */
    scope: text("scope", { enum: ["team", "personal"] })
      .notNull()
      .default("team"),
    ownerUserId: uuid("owner_user_id"),
    /** D-06 per-bot capability toggles (partial; defaults are filled in code by the capability model). */
    capabilities: jsonb("capabilities").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Phase 6 (AGENT-01): the department, team or project a shared bot belongs to; null = the organization.
     * RESTRICT: a unit with bots cannot be deleted, so a unit bot never silently widens to the whole organization.
     */
    unitId: uuid("unit_id").references(() => orgUnits.id, { onDelete: "restrict" }),
    /**
     * Phase 07.4 (D-05, CONN-06): the template and version a personal bot was started from (a fork, never a live link:
     * the owner applies a newer version explicitly). Null for bots not made from a template; a deleted template only
     * unlinks its bots.
     */
    templateId: uuid("template_id").references((): AnyPgColumn => agentTemplates.id, {
      onDelete: "set null",
    }),
    templateVersion: integer("template_version"),
    /**
     * Phase 07.23 (D-08): the agent's colour in the Agent section (switcher, chat header, right dock), one key of the
     * closed palette. Null = derived from the id (`@ocw/contracts` `defaultAgentColor`), so existing agents keep a stable
     * colour without a backfill.
     */
    color: text("color", { enum: AGENT_COLORS }),
  },
  (t) => [
    check("agents_chat_models_max", sql`cardinality(${t.chatModels})<=20`),
    unique("agents_growth_owner_uq").on(t.organizationId, t.id, t.ownerUserId),
    uniqueIndex("agents_org_username_uq").on(t.organizationId, t.username).where(sql`deleted_at is null`),
    index("agents_owner_idx")
      .on(t.organizationId, t.ownerUserId)
      .where(sql`scope = 'personal' and deleted_at is null`),
    index("agents_unit_idx").on(t.organizationId, t.unitId).where(sql`deleted_at is null`),
    check("agents_scope_check", sql`${t.scope} in ('team','personal')`),
    // Phase 6 (AGENT-01): a personal bot must have an owner; a shared bot may have one (its accountable owner).
    check("agents_owner_scope_check", sql`(${t.scope} <> 'personal' or ${t.ownerUserId} is not null)`),
    index("agents_template_idx").on(t.organizationId, t.templateId).where(sql`template_id is not null`),
    check("agents_template_version_check", sql`${t.templateVersion} is null or ${t.templateVersion} >= 1`),
    /** Phase 07.5: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("agents_org_id_uq").on(t.organizationId, t.id),
    unique("agents_background_owner_uq").on(t.organizationId, t.id, t.ownerUserId),
    check("agents_color_check", sql`${t.color} is null or ${t.color} in ${AGENT_COLORS_SQL}`),
  ],
);

// ---------------------------------------------------------------- bot capabilities (Phase 3.1, D-05 … D-14)

/** Organization bot policy (D-06): one row per org; an absent row means the defaults (allow everything). */
export const botPolicies = appSchema.table(
  "bot_policies",
  {
    organizationId: orgId().primaryKey(),
    /** Per built-in capability `{ orgWide, personal }` (partial; defaults in code). */
    capabilities: jsonb("capabilities").$type<Record<string, unknown>>().notNull().default({}),
    searchProvider: text("search_provider").notNull().default("duckduckgo"),
    maxPersonalBotsPerUser: integer("max_personal_bots_per_user").notNull().default(3),
    personalDailyLimitMax: integer("personal_daily_limit_max").notNull().default(100),
    /** Empty = every allowed model of the organization. Entries are `provider/modelId`. */
    personalAllowedModels: text("personal_allowed_models").array().notNull().default(sql`'{}'::text[]`),
    /**
     * Phase 07.4 (D-07): private / LAN hosts (`host` or `host:port`) the admin lets keychain requests reach (e.g. an
     * on-premise ERP). Empty = none; personal keys never widen it; platform hosts stay refused by the egress guard.
     */
    egressPrivateHosts: text("egress_private_hosts").array().notNull().default(sql`'{}'::text[]`),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /**
     * Phase 07.6 (Pitfall 1, D-07): the organization's automation caps. How many automations one person may own, the
     * shortest schedule interval, how many inbound items (webhook or mail) one automation may run per hour, and the
     * ceiling of every automation's own `max_runs_per_day`. Phase 07.17 (D-01, D-11, PD-04): every 5 minutes and 288
     * runs a day by default (the migration moved rows still holding the 07.6 defaults 15 / 96; other values stay).
     */
    maxAutomationsPerUser: integer("max_automations_per_user").notNull().default(10),
    minScheduleMinutes: integer("min_schedule_minutes").notNull().default(5),
    maxInboundPerHour: integer("max_inbound_per_hour").notNull().default(30),
    maxRunsPerDayCap: integer("max_runs_per_day_cap").notNull().default(288),
    /**
     * Phase 07.17.1.1.2 (D-04, PD-09; ADR-0042): the organization's long-task limits. A task snapshots the turns and
     * hours at its start (`bot_tasks.max_turns`, `deadline_at`); `max_running_tasks` bounds the organization's active
     * tasks at a start (0 = none may start).
     */
    taskMaxTurns: integer("task_max_turns").notNull().default(40),
    taskMaxHours: integer("task_max_hours").notNull().default(8),
    maxRunningTasks: integer("max_running_tasks").notNull().default(10),
    /**
     * Quick 261113-id6: how long bot conversations are summarized (`BotPolicy.conversations`; OpenClaw's
     * `agents.defaults.compaction`). Lenient by default: OpenClaw's summary quality guard off, identifiers not forced,
     * 20 000 recent tokens kept, and a fresh session (once per turn) when a summary still fails.
     */
    conversationStrictSummaries: boolean("conversation_strict_summaries").notNull().default(false),
    conversationKeepIdentifiers: boolean("conversation_keep_identifiers").notNull().default(false),
    conversationKeepRecentTokens: integer("conversation_keep_recent_tokens").notNull().default(20000),
    conversationFreshSessionOnFailure: boolean("conversation_fresh_session_on_failure")
      .notNull()
      .default(true),
    /**
     * Phase 07.41 (R-02, ADR-0115): members may add services from the public registry mirror by talking. On by
     * default for every organization; an admin turns it off in Settings.
     */
    memberRegistryInstalls: boolean("member_registry_installs").notNull().default(true),
    /** ADR-0151: the most a member may let a colleague's request do through their agent (`off` = none is relayed). */
    personMessages: text("person_messages", { enum: ["always", "ask", "notify", "off"] })
      .notNull()
      .default("always"),
  },
  (t) => [
    check("bot_policies_person_messages_check", sql`${t.personMessages} in ('always','ask','notify','off')`),
    check("bot_policies_egress_private_hosts_check", sql`cardinality(${t.egressPrivateHosts}) <= 64`),
    check("bot_policies_max_automations_per_user_check", sql`${t.maxAutomationsPerUser} between 0 and 1000`),
    check("bot_policies_min_schedule_minutes_check", sql`${t.minScheduleMinutes} between 1 and 1440`),
    check("bot_policies_max_inbound_per_hour_check", sql`${t.maxInboundPerHour} between 1 and 3600`),
    check("bot_policies_max_runs_per_day_cap_check", sql`${t.maxRunsPerDayCap} between 1 and 288`),
    check("bot_policies_task_max_turns_check", sql`${t.taskMaxTurns} between 1 and 200`),
    check("bot_policies_task_max_hours_check", sql`${t.taskMaxHours} between 1 and 24`),
    check("bot_policies_max_running_tasks_check", sql`${t.maxRunningTasks} between 0 and 100`),
    check(
      "bot_policies_conversation_keep_recent_tokens_check",
      sql`${t.conversationKeepRecentTokens} between 2000 and 100000`,
    ),
  ],
);

/** One row per delivered bot turn (D-07): the effective tool set the API shipped in `agent.mention.v1`. */
export const agentTurns = appSchema.table(
  "agent_turns",
  {
    eventId: uuid("event_id").primaryKey(),
    /** ADR-0068. A private delivery cannot post, type, or control a parent task. */
    // Pins the model and original audience of a parent that can delegate.
    backgroundScopeHash: text("background_scope_hash"),
    privateKind: text("private_kind", { enum: ["helper", "review"] }),
    organizationId: orgId(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    conversationKind: text("conversation_kind").notNull(),
    messageId: uuid("message_id").notNull(),
    tools: text("tools").array().notNull().default(sql`'{}'::text[]`),
    toolFlags: jsonb("tool_flags").$type<Record<string, unknown>>().notNull().default({}),
    toolCalls: integer("tool_calls").notNull().default(0),
    webCalls: integer("web_calls").notNull().default(0),
    /** 07.28: independent budgets claimed atomically alongside the stop and taint checks. */
    webSearches: integer("web_searches").notNull().default(0),
    webPages: integer("web_pages").notNull().default(0),
    searchCalls: integer("search_calls").notNull().default(0),
    tainted: boolean("tainted").notNull().default(false),
    createdAt: createdAt(),
    /**
     * Phase 07.8 (P-06): confined sandbox and browser tool calls of this turn, counted against their own per-turn
     * budget (`SANDBOX_LIMITS.callsPerTurn`), separately from `tool_calls`.
     */
    sandboxCalls: integer("sandbox_calls").notNull().default(0),
    /**
     * Phase 07.15 (D-17): the `ocw_attachment_read` reads of this turn and the UTF-16 characters they returned, counted
     * by the read route against `ATTACHMENT_READ_LIMITS` under a conditional update, separately from `tool_calls` and
     * `sandbox_calls` (attachment reads never consume the confined-tool cap).
     */
    attachmentReads: integer("attachment_reads").notNull().default(0),
    attachmentChars: integer("attachment_chars").notNull().default(0),
    /** ADR-0069. Conditional increment under the turn lock, independent of the attachment budget. */
    contextReads: smallint("context_reads").notNull().default(0),
    modelRef: text("model_ref"),
    effort: text("effort", { enum: ["low", "medium", "high"] }),
    modelChoice: text("model_choice", { enum: ["auto", "fixed", "fallback"] }),
    /**
     * Phase 07.8 (P-11, P-18, D-13): a member's sealed browser session was loaded in this turn. From then on the turn's
     * cross-site opens and navigations and its egress-capable execs need the requester's approval, and a team bot's
     * workspace writes are refused.
     */
    memberData: boolean("member_data").notNull().default(false),
    /**
     * Phase 07.7 (A2A-01, D-04, D-14, ADR-0027): the turn's place in an agent-to-agent chain. Plain ledger ids like
     * `message_id` (no foreign key: the ledger outlives a cancelled or deleted chain row). `chain_depth` is 0 for a turn
     * outside any chain and for the root's own turns (its first turn and its return turns), 1 or 2 for a consulted bot's
     * turns. `answering_hop_id` is the hop this turn answers (the target's question turn and its return turns);
     * `returning_hop_id` the hop whose answer, failure or timeout this turn receives; `reply_message_id` this turn's first
     * post (the hop's answer when the turn answers one).
     */
    chainId: uuid("chain_id"),
    chainDepth: smallint("chain_depth").notNull().default(0),
    answeringHopId: uuid("answering_hop_id"),
    returningHopId: uuid("returning_hop_id"),
    replyMessageId: uuid("reply_message_id"),
    /**
     * Phase 07.7 (CR-A-07): when the cell reported this chain turn done (`POST /turns/:eventId/done`, first report
     * only). A chain completes only once no hop is pending and none of its turns still runs (no `done_at`, younger than
     * the hop timeout: an older one is taken as lost). Null for every turn outside a chain.
     */
    doneAt: ts("done_at"),
    /**
     * Phase 07.16 (D-20): this turn read a Work Zone session's output (`ocw_work_session_read`), so what it does next
     * may carry outside content into a session.
     */
    sessionOutputRead: boolean("session_output_read").notNull().default(false),
    /**
     * Phase 07.17.1.1.2 (D-01, PD-07; ADR-0042): the long task this turn belongs to (its start turn, a continuation or
     * a person's control turn). A plain ledger id like `chain_id` (no foreign key: the ledger outlives the task).
     */
    taskId: uuid("task_id"),
    /**
     * Phase 07.23 (D-07; ADR-0059): what started this turn and the stable id of its source (null for `mention` and
     * `reply_mode`; the automation for `automation` and `automation_item`, the consult chain, the bot work session, the
     * task). Every turn stored before 07.23 reads `mention`. A plain ledger id like `task_id` (no foreign key).
     */
    originKind: text("origin_kind", { enum: TURN_ORIGIN_KINDS }).notNull().default("mention"),
    originRef: uuid("origin_ref"),
    /**
     * Phase 07.23 (D-09, D-17): when the turn was stopped (platform-authoritative: from then on the Agent Channel API
     * refuses every tool call and post of this turn, `turn_stopped`) and the person who stopped it (null = the platform,
     * e.g. its long task was stopped). A stopper always comes with a time.
     */
    stoppedAt: ts("stopped_at"),
    stoppedByUserId: uuid("stopped_by_user_id"),
    /**
     * ADR-0156: a private chat's turn whose cell went silent (no typing for minutes, no done). It no longer counts as
     * running and the person may try again; cleared if the cell speaks for it again before that.
     */
    lostAt: ts("lost_at"),
    /**
     * ADR-0181: every mark this turn has came with it (its chat, history or question), so the turn itself read nothing
     * from outside. True only at insert; naming any mark in an update makes it false for good (trigger).
     */
    taintInherited: boolean("taint_inherited").notNull().default(false),
  },
  (t) => [
    unique("agent_turns_org_event_uq").on(t.organizationId, t.eventId),
    index("agent_turns_running_idx")
      .on(t.conversationId, t.agentId)
      .where(sql`done_at is null and stopped_at is null`),
    /** ADR-0156: the minute sweep's candidates, whatever the organization. */
    index("agent_turns_open_idx")
      .on(t.createdAt)
      .where(sql`done_at is null and stopped_at is null and lost_at is null`),
    check("agent_turns_context_reads_check", sql`${t.contextReads} between 0 and 10`),
    check("agent_turns_effort_check", sql`${t.effort} in ('low','medium','high')`),
    check("agent_turns_model_choice_check", sql`${t.modelChoice} in ('auto','fixed','fallback')`),
    unique("agent_turns_background_uq").on(
      t.organizationId,
      t.agentId,
      t.userId,
      t.conversationId,
      t.eventId,
    ),
    unique("agent_turns_helper_task_uq").on(
      t.organizationId,
      t.agentId,
      t.userId,
      t.conversationId,
      t.taskId,
      t.eventId,
    ),
    check(
      "agent_turns_private_ck",
      sql`${t.privateKind} is null or (${t.privateKind}='helper' and ${t.taskId} is not null) or (${t.privateKind}='review' and ${t.taskId} is null)`,
    ),
    unique("agent_turn_folder_uq").on(t.organizationId, t.agentId, t.userId, t.eventId),
    index("agent_turns_org_agent_time_idx").on(t.organizationId, t.agentId, t.createdAt),
    /** The turns of one chain (07.7 completion rule). */
    index("agent_turns_chain_idx").on(t.chainId).where(sql`chain_id is not null`),
    /** The turns of one long task (07.17.1.1.2). */
    index("agent_turns_task_idx").on(t.taskId).where(sql`task_id is not null`),
    check("agent_turns_sandbox_calls_check", sql`${t.sandboxCalls} >= 0`),
    check("agent_turns_attachment_reads_check", sql`${t.attachmentReads} >= 0`),
    check("agent_turns_attachment_chars_check", sql`${t.attachmentChars} >= 0`),
    check("agent_turns_chain_depth_check", sql`${t.chainDepth} between 0 and 2`),
    check("agent_turns_origin_kind_check", sql`${t.originKind} in ${TURN_ORIGIN_KINDS_SQL}`),
    check("agent_turns_stopped_check", sql`${t.stoppedByUserId} is null or ${t.stoppedAt} is not null`),
  ],
);

/**
 * Phase 07.7 (A2A-01, A2A-03, D-03, D-04, D-14, ADR-0027): an agent-to-agent chain, opened by the first consult of a
 * root turn (`root_event_id`, unique) in a channel thread. `human_user_id` is the root turn's human (the run-as person
 * for an automation root): every hop runs and pays as that person. The hop budget is consumed only by the conditional
 * `UPDATE … SET hops_used = hops_used + 1 WHERE status = 'active' AND hops_used < hop_budget`, and the check keeps it
 * from ever going over. `(organization_id, id, root_agent_id)` is the target of the hops' chain key, so a hop's
 * not-root check compares against the chain's real root.
 */
export const agentChains = appSchema.table(
  "agent_chains",
  {
    id: id(),
    organizationId: orgId(),
    conversationId: uuid("conversation_id").notNull(),
    threadRootId: uuid("thread_root_id").notNull(),
    rootEventId: uuid("root_event_id").notNull(),
    rootAgentId: uuid("root_agent_id").notNull(),
    humanUserId: uuid("human_user_id").notNull(),
    status: text("status", { enum: ["active", "completed", "cancelled"] })
      .notNull()
      .default("active"),
    hopBudget: smallint("hop_budget").notNull().default(3),
    hopsUsed: smallint("hops_used").notNull().default(0),
    cancelReason: text("cancel_reason", { enum: ["user", "auto"] }),
    cancelledByUserId: uuid("cancelled_by_user_id"),
    closedAt: ts("closed_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("agent_chains_root_event_uq").on(t.rootEventId),
    unique("agent_chains_org_id_root_uq").on(t.organizationId, t.id, t.rootAgentId),
    foreignKey({
      name: "agent_chains_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_chains_root_agent_fk",
      columns: [t.organizationId, t.rootAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    index("agent_chains_conversation_idx").on(t.organizationId, t.conversationId, t.threadRootId),
    /** The `consult.tick` idle sweep (CR-A-06): active chains, least recently touched first. */
    index("agent_chains_active_idx").on(t.updatedAt).where(sql`status = 'active'`),
    check("agent_chains_status_check", sql`${t.status} in ('active','completed','cancelled')`),
    check(
      "agent_chains_cancel_reason_check",
      sql`${t.cancelReason} is null or ${t.cancelReason} in ('user','auto')`,
    ),
    check(
      "agent_chains_budget_check",
      sql`${t.hopBudget} between 1 and 10 and ${t.hopsUsed} between 0 and ${t.hopBudget}`,
    ),
  ],
);

/**
 * Phase 07.7 (A2A-01, A2A-03, D-03, D-04, D-14, ADR-0027): one consult (or handoff) from `source_agent_id` to
 * `target_agent_id`, posted as `question_message_id` in the chain's thread. The loop guards are constraints, never
 * read-then-write: an agent is a target at most once per chain and never the chain's root or itself; depth is 1 (asked
 * by the root, no parent) or 2 (asked by the target of its parent hop, in the same chain); one pending consult per source
 * per chain; one hop per (source, idempotency key). `pending` hops past `deadline_at` are timed out by the one-minute
 * `consult.tick` (`app.expired_agent_chain_hops`, D-11).
 */
export const agentChainHops = appSchema.table(
  "agent_chain_hops",
  {
    id: id(),
    organizationId: orgId(),
    chainId: uuid("chain_id").notNull(),
    rootAgentId: uuid("root_agent_id").notNull(),
    parentHopId: uuid("parent_hop_id"),
    sourceAgentId: uuid("source_agent_id").notNull(),
    targetAgentId: uuid("target_agent_id").notNull(),
    depth: smallint("depth").notNull(),
    mode: text("mode", { enum: ["consult", "handoff"] }).notNull(),
    status: text("status", { enum: ["pending", "answered", "failed", "timed_out", "cancelled", "refused"] })
      .notNull()
      .default("pending"),
    refusalReason: text("refusal_reason"),
    sourceEventId: uuid("source_event_id").notNull(),
    targetEventId: uuid("target_event_id"),
    /** The question message, in the hop's organization (`agent_chain_hops_question_fk`, CR-B-04). */
    questionMessageId: uuid("question_message_id").notNull(),
    answerMessageId: uuid("answer_message_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    deadlineAt: ts("deadline_at").notNull(),
    /**
     * CR-A-08: how many times the `consult.tick` failed to time this hop out. Each failure pushes `deadline_at` out
     * (backoff, so newer expired hops are reached first); after the last attempt the hop ends `failed` (`tick_error`).
     */
    tickAttempts: smallint("tick_attempts").notNull().default(0),
    closedAt: ts("closed_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("agent_chain_hops_question_uq").on(t.questionMessageId),
    /**
     * Target of `agent_chain_hops_parent_fk`: a depth-2 hop's parent is in its chain, targeted its source, and was asked
     * by the chain's root, so the parent is at depth 1 (`agent_chain_hops_source_depth_check`) and depth ≤ 2 holds in
     * the database (CR-B-01).
     */
    unique("agent_chain_hops_parent_root_key_uq").on(
      t.organizationId,
      t.chainId,
      t.id,
      t.targetAgentId,
      t.sourceAgentId,
    ),
    foreignKey({
      name: "agent_chain_hops_chain_fk",
      columns: [t.organizationId, t.chainId, t.rootAgentId],
      foreignColumns: [agentChains.organizationId, agentChains.id, agentChains.rootAgentId],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_chain_hops_parent_fk",
      columns: [t.organizationId, t.chainId, t.parentHopId, t.sourceAgentId, t.rootAgentId],
      foreignColumns: [t.organizationId, t.chainId, t.id, t.targetAgentId, t.sourceAgentId],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_chain_hops_question_fk",
      columns: [t.organizationId, t.questionMessageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_chain_hops_source_fk",
      columns: [t.organizationId, t.sourceAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_chain_hops_target_fk",
      columns: [t.organizationId, t.targetAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    unique("agent_chain_hops_target_once").on(t.chainId, t.targetAgentId),
    uniqueIndex("agent_chain_hops_one_pending").on(t.chainId, t.sourceAgentId).where(sql`status = 'pending'`),
    unique("agent_chain_hops_idempotency").on(t.sourceAgentId, t.idempotencyKey),
    index("agent_chain_hops_pending_deadline_idx").on(t.deadlineAt).where(sql`status = 'pending'`),
    index("agent_chain_hops_answer_idx").on(t.answerMessageId).where(sql`answer_message_id is not null`),
    check("agent_chain_hops_not_self", sql`${t.targetAgentId} <> ${t.sourceAgentId}`),
    check("agent_chain_hops_not_root", sql`${t.targetAgentId} <> ${t.rootAgentId}`),
    check("agent_chain_hops_depth_check", sql`${t.depth} between 1 and 2`),
    check("agent_chain_hops_parent_depth_check", sql`(${t.depth} = 1) = (${t.parentHopId} is null)`),
    check(
      "agent_chain_hops_source_depth_check",
      sql`(${t.depth} = 1) = (${t.sourceAgentId} = ${t.rootAgentId})`,
    ),
    check("agent_chain_hops_mode_check", sql`${t.mode} in ('consult','handoff')`),
    check(
      "agent_chain_hops_status_check",
      sql`${t.status} in ('pending','answered','failed','timed_out','cancelled','refused')`,
    ),
    check(
      "agent_chain_hops_refusal_reason_len_check",
      sql`${t.refusalReason} is null or char_length(${t.refusalReason}) <= 64`,
    ),
    check("agent_chain_hops_idempotency_len_check", sql`char_length(${t.idempotencyKey}) between 1 and 200`),
  ],
);

/**
 * Phase 07.8 (07.8-28, WINDOWS #292, ADR-0029): member data is sticky per (bot, conversation). Once a member's sealed
 * browser session was loaded in a turn of this bot in this conversation, the bot's history there (its OpenClaw
 * transcript, its replies in the chat window) may hold what it read signed in, so every later turn of that bot in that
 * conversation starts with `agent_turns.member_data` (the D-11/D-13 floors, download routing, import refusal, P-11).
 * One row per pair; `sites` are the site keys (hosts only) whose sessions were loaded there: the hosts a later turn may
 * open without the requester's cross-site approval. The row goes with the bot or the conversation (the bot's history
 * goes with them); no route reads or lists it.
 */
export const agentMemberData = appSchema.table(
  "agent_member_data",
  {
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    sites: text("sites").array().notNull().default(sql`'{}'::text[]`),
    /** The turn that first loaded a member's session here (`agent_turns.event_id`). */
    firstEventId: uuid("first_event_id").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.agentId, t.conversationId] }),
    // Composite with the organization (FKs bypass RLS, 07.4 #169).
    foreignKey({
      name: "agent_member_data_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_member_data_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    check("agent_member_data_sites_check", sql`cardinality(${t.sites}) <= 64`),
  ],
);

/** Every gated tool call the cell asked about (D-08): decision + outcome, never arguments or results. */
export const agentToolCalls = appSchema.table(
  "agent_tool_calls",
  {
    id: id(),
    organizationId: orgId(),
    eventId: uuid("event_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    userId: uuid("user_id").notNull(),
    tool: text("tool").notNull(),
    /** `vault` (Phase 07.4, D-04): an `ocw_http_request` made with a keychain item; `source_id` = the item. */
    sourceKind: text("source_kind", { enum: ["builtin", "mcp", "plugin", "vault"] }).notNull(),
    sourceId: uuid("source_id"),
    /** Domain (web) or MCP server safe name; never a full URL with query. */
    target: text("target"),
    decision: text("decision", { enum: ["allowed", "denied"] }).notNull(),
    reason: text("reason"),
    status: text("status", { enum: ["ok", "error", "blocked"] }),
    resultCount: integer("result_count"),
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
    completedAt: ts("completed_at"),
    /**
     * Phase 07.5 (D-02, APPROVE-02): the `tool.call` approval whose one-use grant this call consumed (the call ran with
     * the human's approval, taint lifted for it alone). No foreign key: the ledger outlives requests, like its other ids.
     */
    approvalId: uuid("approval_id"),
  },
  (t) => [
    unique("agent_tool_calls_org_id_uq").on(t.organizationId, t.id),
    index("agent_tool_calls_approval_idx")
      .on(t.organizationId, t.approvalId)
      .where(sql`approval_id is not null`),
    index("agent_tool_calls_org_event_idx").on(t.organizationId, t.eventId),
    check(
      "agent_tool_calls_mini_app_ck",
      sql`${t.tool} not in ('ocw_app_change','ocw_app_query','ocw_app_draft') or ${t.sourceKind}='builtin'`,
    ),
    check("agent_tool_calls_source_kind_check", sql`${t.sourceKind} in ('builtin','mcp','plugin','vault')`),
    check("agent_tool_calls_decision_check", sql`${t.decision} in ('allowed','denied')`),
    check(
      "agent_tool_calls_status_check",
      sql`${t.status} is null or ${t.status} in ('ok','error','blocked')`,
    ),
  ],
);

/** Daily turn counter per bot (D-11, UTC day), incremented atomically at delivery. */
export const agentUsageDaily = appSchema.table(
  "agent_usage_daily",
  {
    organizationId: orgId(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    day: date("day", { mode: "string" }).notNull(),
    turns: integer("turns").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.agentId, t.day] })],
);

/** Channel limit notices already posted today (D-11: once per conversation per day). */
export const agentLimitNotices = appSchema.table(
  "agent_limit_notices",
  {
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.conversationId, t.day] })],
);

/** Per-(bot, human) memory (D-10), read and written only in that human's DM with the bot. */
export const agentMemories = appSchema.table(
  "agent_memories",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    text: text("text").notNull(),
    sourceEventId: uuid("source_event_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("agent_memories_owner_idx").on(t.organizationId, t.agentId, t.userId, t.createdAt),
    check("agent_memories_text_len_check", sql`char_length(${t.text}) <= 500`),
  ],
);

/** Whose credential an MCP server call uses (`mcp_servers_auth_mode_check`; `ConnectorAuthMode` in contracts). */
const MCP_AUTH_MODES = [
  "provider_hosted",
  "org_secret",
  "per_member_oauth",
  "per_member_secret",
  "org_oauth",
  "org_client_credentials",
  "inventory_public",
] as const;

/** 07.14 D-10: the closed organization sign-in failure codes (`ConnectorAuthFailure` in contracts, same order). */
const MCP_AUTH_FAILURES = [
  "https_required",
  "discovery_failed",
  "issuer_mismatch",
  "token_endpoint_untrusted",
  "pkce_unsupported",
  "client_registration_unavailable",
  "scope_rejected",
  "token_exchange_failed",
] as const;

/** A fixed literal list declared in this file as SQL (`'a','b'`), for the checks over its `const` enums. */
const sqlList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(","));

/**
 * Admin MCP server registry (D-13). Header values live in `secrets` (kind `mcp_credential`).
 * Phase 07.4 (D-01): `auth_mode` says whose credential a call uses. `org_secret` = the admin-registered headers (every
 * server before 07.4); `per_member_oauth` / `per_member_secret` = each member's own account (`connector_accounts`,
 * custody member), called only through the API's connector proxy and never rendered into the cell, so the
 * stdio sandbox (which only gets org headers) can never be per-member.
 * Phase 07.14 (D-01): `org_oauth` / `org_client_credentials` = an account the organization connects
 * (`connector_accounts`, custody org), also called only through the proxy, so the stdio sandbox refuses them too.
 */
export const mcpServers = appSchema.table(
  "mcp_servers",
  {
    id: id(),
    organizationId: orgId(),
    accountChoice: text("account_choice", { enum: ["default", "ask"] })
      .notNull()
      .default("default"),
    name: text("name").notNull(),
    /** Immutable OpenClaw server name `m` + 8 hex chars (tool names are `<safe>__<tool>`). */
    safeName: text("safe_name").notNull(),
    transport: text("transport", {
      enum: ["streamable-http", "sse", "sandboxed-stdio", "http-api"],
    }).notNull(),
    url: text("url"),
    sandboxServer: text("sandbox_server"),
    /** `[{ name, secretId }]`: header names with SecretReferences, never values. */
    headers: jsonb("headers").$type<Array<{ name: string; secretId: string }>>().notNull().default([]),
    orgEnabled: boolean("org_enabled").notNull().default(true),
    personalAllowed: boolean("personal_allowed").notNull().default(false),
    trustedChaining: boolean("trusted_chaining").notNull().default(false),
    status: text("status", { enum: ["pending", "probing", "ready", "error"] })
      .notNull()
      .default("pending"),
    statusDetail: text("status_detail"),
    probedAt: ts("probed_at"),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    authMode: text("auth_mode", { enum: MCP_AUTH_MODES }).notNull().default("org_secret"),
    connectionProvider: text("connection_provider", { enum: ["composio"] }),
    providerToolkit: text("provider_toolkit"),
    /** `per_member_secret`: the header each member's own key is sent in, and an optional value prefix (`Bearer `). */
    memberHeaderName: text("member_header_name"),
    memberHeaderPrefix: text("member_header_prefix"),
    /** `per_member_oauth`: admin override of the scopes to request; null = the server's challenge / metadata. */
    oauthScopes: text("oauth_scopes").array(),
    /** `per_member_oauth`: whether members can connect (`needs_client` / `https_required` explain why not). */
    oauthStatus: text("oauth_status", { enum: ["ready", "needs_client", "https_required", "error"] }),
    /**
     * `per_member_oauth`: whether OCW identifies itself with its client ID metadata document (an https instance and a
     * supporting authorization server). An admin turns it off when that server cannot read the instance's URL (a
     * private CA, WINDOWS #179); a pre-registered client or dynamic registration is used instead.
     */
    oauthUseCimd: boolean("oauth_use_cimd").notNull().default(true),
    /**
     * 07.14 D-15: the last organization sign-in failure, a closed code, never provider text; cleared on success.
     * Null = no failure recorded (every server before 07.14).
     */
    authFailure: text("auth_failure", { enum: MCP_AUTH_FAILURES }),
    /**
     * 07.41-15 review: who decided this server exists. `admin` = every server an admin added (and every server before
     * 07.41-15); `member` = a member's own install through `ocw_connect` (`installForAsker`). A member's personal install
     * (still `member` and still audience user{created_by}) never restricts anyone else; an admin's server does.
     */
    /**
     * 07.41-15 review (J): the public-list row a member installed this server from (`namespace/name`), or null for an
     * admin's server or a reviewed directory install. Its cards always show the host and "not reviewed", and after
     * outside content it is treated as the public list until the person has connected it.
     */
    registryName: text("registry_name"),
    installOrigin: text("install_origin", { enum: ["admin", "member"] })
      .notNull()
      .default("admin"),
  },
  (t) => [
    check("mcp_servers_account_choice_ck", sql`${t.accountChoice} in ('default','ask')`),
    check("mcp_servers_install_origin_ck", sql`${t.installOrigin} in ('admin','member')`),
    check(
      "mcp_servers_registry_name_ck",
      sql`${t.registryName} is null or char_length(${t.registryName}) between 1 and 200`,
    ),
    uniqueIndex("mcp_servers_org_safe_name_uq").on(t.organizationId, t.safeName),
    /** Phase 07.6: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("mcp_servers_org_id_uq").on(t.organizationId, t.id),
    check(
      "mcp_servers_transport_check",
      sql`${t.transport} in ('streamable-http','sse','sandboxed-stdio','http-api')`,
    ),
    check(
      "mcp_servers_api_ck",
      sql`${t.transport} <> 'http-api' or (
      ${t.url} is not null and ${t.headers} = '[]'::jsonb and ${t.sandboxServer} is null
      and ${t.authMode} in (${sqlList(MCP_AUTH_MODES.filter((mode) => isPerMemberMode(mode) || isOrgCredentialMode(mode)))})
    )`,
    ),
    check("mcp_servers_status_check", sql`${t.status} in ('pending','probing','ready','error')`),
    check("mcp_servers_auth_mode_check", sql`${t.authMode} in (${sqlList(MCP_AUTH_MODES)})`),
    check(
      "mcp_servers_provider_ck",
      sql`case when ${t.authMode} = 'provider_hosted'
        then coalesce(${t.connectionProvider} = 'composio' and ${t.providerToolkit} ~ '^[a-z0-9_]{1,64}$', false)
        else ${t.connectionProvider} is null and ${t.providerToolkit} is null end`,
    ),
    uniqueIndex("mcp_servers_provider_uq")
      .on(t.organizationId, t.connectionProvider, t.providerToolkit)
      .where(sql`connection_provider is not null`),
    check(
      "mcp_servers_auth_mode_transport_check",
      sql`${t.authMode} = 'org_secret' or ${t.transport} <> 'sandboxed-stdio'`,
    ),
    check(
      "mcp_servers_oauth_status_check",
      sql`${t.oauthStatus} is null or ${t.oauthStatus} in ('ready','needs_client','https_required','error')`,
    ),
    check(
      "mcp_servers_auth_failure_check",
      sql`${t.authFailure} is null or ${t.authFailure} in (${sqlList(MCP_AUTH_FAILURES)})`,
    ),
  ],
);

/** Declarative API definitions are append-only. Accounts pin one version of their own server. */
export const apiConnectorVersions = appSchema.table(
  "api_connector_versions",
  {
    id: id(),
    organizationId: orgId(),
    serverId: uuid("server_id").notNull(),
    seq: integer("seq").notNull(),
    definition: jsonb("definition").notNull(),
    definitionSha256: text("definition_sha256").notNull(),
    scan: jsonb("scan").notNull().default([]),
    origin: text("origin", { enum: ["agent", "import", "editor"] }).notNull(),
    outsideContent: boolean("outside_content").notNull().default(false),
    source: jsonb("source"),
    authorUserId: uuid("author_user_id").notNull(),
    authorAgentId: uuid("author_agent_id"),
    createdAt: createdAt(),
  },
  (t) => [
    check("api_connector_versions_hash_ck", sql`${t.definitionSha256} ~ '^[0-9a-f]{64}$'`),
    check("api_connector_versions_definition_ck", sql`octet_length(${t.definition}::text)<=262144`),
    check("api_connector_versions_origin_ck", sql`${t.origin} in ('agent','import','editor')`),
    check("api_connector_versions_seq_ck", sql`${t.seq}>0`),
    unique("api_connector_versions_org_id_uq").on(t.organizationId, t.id),
    unique("api_connector_versions_server_id_uq").on(t.organizationId, t.serverId, t.id),
    unique("api_connector_versions_hash_uq").on(t.serverId, t.definitionSha256),
    unique("api_connector_versions_seq_uq").on(t.serverId, t.seq),
    foreignKey({
      name: "api_connector_versions_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
  ],
);

/** Tools discovered on an MCP server by the cell probe. */
export const mcpServerTools = appSchema.table(
  "mcp_server_tools",
  {
    organizationId: orgId(),
    serverId: uuid("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    openclawName: text("openclaw_name").notNull(),
    title: text("title"),
    description: text("description"),
    readOnly: boolean("read_only").notNull().default(false),
    destructive: boolean("destructive").notNull().default(false),
    /** Phase 07.4: the tool's JSON input schema from the API-side probe, for `ocw_connector_list` (capped at 16 KB). */
    inputSchema: jsonb("input_schema").$type<Record<string, unknown>>(),
  },
  (t) => [
    primaryKey({ columns: [t.serverId, t.name] }),
    check(
      "mcp_server_tools_input_schema_size_check",
      sql`${t.inputSchema} is null or octet_length(${t.inputSchema}::text) <= 16384`,
    ),
  ],
);

/** Marketplace plugins approved for (and installed in) the org's OpenClaw cell (D-14). */
export const cellPlugins = appSchema.table(
  "cell_plugins",
  {
    id: id(),
    organizationId: orgId(),
    packageName: text("package_name").notNull(),
    pluginId: text("plugin_id"),
    version: text("version").notNull(),
    channel: text("channel", { enum: ["official", "community"] }).notNull(),
    publisher: text("publisher"),
    artifactSha256: text("artifact_sha256").notNull(),
    npmIntegrity: text("npm_integrity"),
    artifactUrl: text("artifact_url"),
    risk: text("risk", { enum: ["low", "medium", "high", "refuse"] }).notNull(),
    riskReasons: jsonb("risk_reasons").$type<unknown[]>().notNull().default([]),
    declared: jsonb("declared").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status", {
      enum: ["approved", "installing", "installed", "failed", "uninstalling", "uninstalled"],
    }).notNull(),
    statusDetail: text("status_detail"),
    orgEnabled: boolean("org_enabled").notNull().default(true),
    personalAllowed: boolean("personal_allowed").notNull().default(false),
    trustedChaining: boolean("trusted_chaining").notNull().default(false),
    flowId: uuid("flow_id"),
    approvedBy: uuid("approved_by"),
    approvedAt: ts("approved_at"),
    installedAt: ts("installed_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("cell_plugins_org_package_uq")
      .on(t.organizationId, t.packageName)
      .where(sql`status <> 'uninstalled'`),
    check("cell_plugins_channel_check", sql`${t.channel} in ('official','community')`),
    check("cell_plugins_risk_check", sql`${t.risk} in ('low','medium','high','refuse')`),
    check(
      "cell_plugins_status_check",
      sql`${t.status} in ('approved','installing','installed','failed','uninstalling','uninstalled')`,
    ),
  ],
);

/** Tools an installed plugin declared. */
export const cellPluginTools = appSchema.table(
  "cell_plugin_tools",
  {
    organizationId: orgId(),
    pluginRowId: uuid("plugin_row_id")
      .notNull()
      .references(() => cellPlugins.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    sideEffecting: boolean("side_effecting").notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.pluginRowId, t.name] })],
);

/** MCP / plugin tools a bot manager enabled on one bot (BOT-10). */
export const botToolGrants = appSchema.table(
  "bot_tool_grants",
  {
    organizationId: orgId(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    sourceKind: text("source_kind", { enum: ["mcp", "plugin"] }).notNull(),
    sourceId: uuid("source_id").notNull(),
    toolName: text("tool_name").notNull(),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.agentId, t.sourceKind, t.sourceId, t.toolName] }),
    check("bot_tool_grants_source_kind_check", sql`${t.sourceKind} in ('mcp','plugin')`),
  ],
);

/** Agent Channel API service tokens (sha256 only). */
export const agentCredentials = appSchema.table(
  "agent_credentials",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["channel_plugin"] }).notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [index("agent_credentials_org_idx").on(t.organizationId)],
);

/** What a sealed `app.secrets` row holds (the `secrets_kind_check` list). */
const SECRET_KINDS = [
  "connection_provider_key",
  "provider_api_key",
  "mcp_credential",
  "user_model_credential",
  "connector_credential",
  "vault_item",
  "browser_session",
  "webhook_secret",
  "pool_token",
  "approval_push",
  "messaging_credential",
  "messaging_address",
  "signin_profile",
  "native_push",
  "session_artifact_key",
] as const;

/** Encrypted (AES-256-GCM, OCW_ENCRYPTION_KEY) secrets. Never selected into API responses. */
export const secrets = appSchema.table(
  "secrets",
  {
    id: id(),
    organizationId: orgId(),
    name: text("name").notNull(),
    /**
     * `user_model_credential` (Phase 5): a member's ChatGPT plan token bundle, sealed with AAD
     * `<orgId>:<userId>:chatgpt_plan` and referenced by `user_model_credentials.secret_id` (never pooled, D-01).
     * `connector_credential` (Phase 07.4, D-01): a member's connector token bundle or key, sealed with AAD
     * `<orgId>:<userId>:connector:<serverId>` and referenced by `connector_accounts.secret_id`. Phase 07.14 (D-06):
     * also the organization's own connector account, sealed with AAD `<orgId>:org:connector:<serverId>` and referenced
     * by `connector_accounts.secret_id` (a member AAD's second segment is a user UUID, never the literal `org`).
     * `vault_item` (Phase 07.4, D-04): a keychain item's value, sealed with AAD `<orgId>:vault:<itemId>` and referenced
     * by `vault_items.secret_ref`.
     * `browser_session` (Phase 07.8, D-08, P-09): a member's browser storage state for one site and bot, sealed with AAD
     * `<orgId>:<userId>:browser:<agentId>:<siteKey>` and referenced by `browser_sessions.secret_id` (owner-only).
     * `webhook_secret` (Phase 07.6, D-02, D-07): an inbound webhook endpoint's Standard Webhooks signing secret,
     * referenced by `webhook_endpoints.secret_id` / `previous_secret_id` (never returned after creation or rotation).
     * `pool_token` (Phase 07.18, PD-21): a Claude setup-token of the organization's account pool, sealed with AAD
     * `<orgId>:account_pool:<accountId>` and referenced by `account_pool_accounts.secret_id`; sealed and opened only by
     * `account-pool/tokens.ts`.
     */
    kind: text("kind", { enum: SECRET_KINDS }).notNull(),
    provider: text("provider"),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    tag: text("tag").notNull(),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    index("secrets_org_idx").on(t.organizationId),
    /** Phase 07.8: the kinds are a database check too (until then only this enum held them). */
    check("secrets_kind_check", sql`${t.kind} in (${sql.raw(SECRET_KINDS.map((k) => `'${k}'`).join(","))})`),
    /** Phase 07.8: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("secrets_org_id_uq").on(t.organizationId, t.id),
  ],
);

/** One sealed key per organization and provider. Absence means off. */
export const connectionProviders = appSchema.table(
  "connection_providers",
  {
    organizationId: orgId(),
    provider: text("provider", { enum: ["composio"] }).notNull(),
    secretId: uuid("secret_id").notNull(),
    status: text("status", { enum: ["on", "needs_key"] }).notNull(),
    testedAt: ts("tested_at").notNull(),
    setBy: uuid("set_by").notNull(),
    setAt: ts("set_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.provider] }),
    check("connection_providers_provider_ck", sql`${t.provider} = 'composio'`),
    check("connection_providers_status_ck", sql`${t.status} in ('on','needs_key')`),
    foreignKey({
      name: "connection_providers_secret_fk",
      columns: [t.organizationId, t.secretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }),
  ],
);

export const modelProviders = appSchema.table(
  "model_providers",
  {
    id: id(),
    organizationId: orgId(),
    provider: text("provider", {
      enum: ["anthropic", "openai", "openrouter", "openai-compatible", "openai-codex", "mock"],
    }).notNull(),
    /**
     * Legacy pointer to the sealed key. Kept through Phase 5 so the `provider_secret_refs` backfill can be rolled
     * back; dropped by the follow-up in .planning/todos/pending/2026-10-06-drop-model-providers-secret-id.md.
     */
    secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
    /**
     * Where the provider key lives (D-07, AGENTS principle 8): a `SecretReference`. UI-entered keys are
     * `{provider: "db", secretId, organizationId}` (the sealed row in app.secrets); operators may point at `env`
     * or `file`. Keys are resolved only through the secrets module. Null = no key.
     */
    secretRef: jsonb("secret_ref").$type<
      | { provider: "env"; key: string }
      | { provider: "file"; path: string }
      | { provider: "db"; secretId: string; organizationId: string }
    >(),
    /** Last 4 chars of the API key, for display only. */
    keyHint: text("key_hint"),
    /** Required for openai-compatible; optional override otherwise. */
    baseUrl: text("base_url"),
    allowedModels: text("allowed_models").array().notNull().default(sql`'{}'::text[]`),
    enabled: boolean("enabled").notNull().default(true),
    /**
     * Subscription providers (`openai-codex`) only: who is signed in, as reported by the OpenClaw cell.
     * Identity metadata, never tokens (those stay in the cell's own auth store). Null for API-key rows.
     */
    account: jsonb("account").$type<{
      email: string | null;
      planType: string | null;
      connectedAt: string;
      needsReconnect: boolean;
    }>(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("model_providers_org_provider_uq").on(t.organizationId, t.provider)],
);

/**
 * What each provider of an organization listed at its last good check (ADR-0187): models with the facts it declares.
 * No row in `model_providers` is needed (Claude may serve bots through the account pool alone). Never a key, never a
 * prompt: ids, names, limits and dates.
 */
export const providerModelLists = appSchema.table(
  "provider_model_lists",
  {
    organizationId: orgId(),
    provider: text("provider", { enum: ["anthropic", "openai", "openrouter", "openai-codex"] }).notNull(),
    /** `ProviderModel[]` (contracts), validated on every read. */
    models: jsonb("models").$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
    /** New models are turned on by themselves. */
    autoAdd: boolean("auto_add").notNull().default(true),
    lastOkAt: ts("last_ok_at"),
    lastTryAt: ts("last_try_at"),
    /** Why the last try failed (`ModelCheckError`); null after a good one. */
    error: text("error"),
    /** ChatGPT plan: the question the bots' runtime has to answer. */
    requestId: uuid("request_id"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.provider] }),
    check("provider_model_lists_models_ck", sql`jsonb_typeof(${t.models}) = 'array'`),
  ],
);

// ---------------------------------------------------------------- devices & projects

/** The permission mode ladder (P-03); every mode column carries this check. */
const PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto", "fullAccess"] as const;
const modeCheck = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} in ('default','acceptEdits','plan','auto','fullAccess')`);

export const devices = appSchema.table(
  "devices",
  {
    /** Last negotiated folder support is informational. The active DeviceHub decides actual capability. */
    folderCapabilities: jsonb("folder_capabilities").$type<unknown>(),
    id: id(),
    organizationId: orgId(),
    scratchEnabled: boolean("scratch_enabled").notNull().default(false),
    supportsScratch: boolean("supports_scratch").notNull().default(false),
    ownerUserId: uuid("owner_user_id").notNull(),
    name: text("name").notNull(),
    platform: text("platform").notNull(),
    /** ADR-0078. Only the historical unbound state may carry a legacy credential hash. */
    tokenHash: text("token_hash").unique(),
    identityState: text("identity_state", { enum: ["unbound", "bound"] })
      .notNull()
      .default("unbound"),
    publicKey: text("public_key"),
    keyFingerprint: text("key_fingerprint").unique(),
    keyGeneration: integer("key_generation").notNull().default(0),
    currentConnectionId: uuid("current_connection_id").unique(),
    /** Current committed approval, usable for same-key reply recovery only. Rotation may retire it. */
    enrollmentRecoveryId: uuid("enrollment_recovery_id").unique(),
    status: text("status", { enum: ["online", "offline"] })
      .notNull()
      .default("offline"),
    lastSeenAt: ts("last_seen_at"),
    runtimeInfo: jsonb("runtime_info").$type<unknown[]>().notNull().default([]),
    daemonVersion: text("daemon_version"),
    /** The owner lets other org members start sessions on this device. */
    shared: boolean("shared").notNull().default(false),
    /** The owner's LOCAL full-access opt-in, written only from the device's own hello/capabilities (ADR-0012). */
    fullAccessOptIn: boolean("full_access_opt_in").notNull().default(false),
    /** Cap for everyone when `shared`, and the controller floor bound (P-06, P-07). */
    shareMaxMode: text("share_max_mode", { enum: PERMISSION_MODES }).notNull().default("acceptEdits"),
    /** `RuntimeCatalog[]` from the device's last `capabilities` frame (P-05). */
    runtimeCatalog: jsonb("runtime_catalog").$type<unknown[]>().notNull().default([]),
    /**
     * The device's last `runtime.maintenance` snapshot, written only from the device socket (07.11 PD-04); null =
     * never reported.
     */
    runtimeMaintenance: jsonb("runtime_maintenance").$type<unknown>(),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
    /**
     * Phase 07.16 (D-03, D-19, PD-18): how the daemon runs, `desktop` (beside the desktop app) or `service` (a headless
     * systemd/launchd service); null = an older daemon that never said. Written only from the device's own
     * hello/capabilities frames, never from a web route (as `full_access_opt_in`).
     */
    hostKind: text("host_kind", { enum: ["desktop", "service"] }),
    /**
     * Phase 07.16 (D-08, D-19, PD-18): the owner marked this host as an isolated server on the device itself. Written
     * only from the device's own frames; honoured only when `host_kind = 'service'`.
     */
    isolatedServer: boolean("isolated_server").notNull().default(false),
    /**
     * Phase 07.18 (PD-04): the account pool version the daemon supports (`hello.accountPool`); null = a daemon without
     * pool support, which never gets a pool account. Written only from the device's own hello, never from a web route.
     */
    accountPoolVersion: integer("account_pool_version"),
    /**
     * Phase 07.13 (D-10, D-19, PD-20): the owner turned the Work Zone browser on for this device, on the device itself
     * (`hello.browser.optIn`, `capabilities.browser`). Written only from the device's own hello/capabilities, never from a
     * web route (as `full_access_opt_in`).
     */
    browserOptIn: boolean("browser_opt_in").notNull().default(false),
    /**
     * Phase 07.13 (D-19, PD-20): the Work Zone browser version the daemon supports (`hello.browser.version`); null = a
     * daemon without the browser, which never gets a browser frame or grant. Written only from the device's own
     * hello/capabilities.
     */
    browserVersion: integer("browser_version"),
    /**
     * ADR-0203: terminals on this device: the version its daemon speaks (null = none), whether its terminal component
     * loads, and the owner's local switch. Written only from the device's own hello/capabilities, never from a web route.
     */
    terminalVersion: integer("terminal_version"),
    terminalAvailable: boolean("terminal_available").notNull().default(false),
    terminalOptIn: boolean("terminal_opt_in").notNull().default(false),
    /**
     * ADR-0045: the prompt-files version the daemon supports (`hello.promptFiles`); null = a daemon that would drop a
     * prompt's `files`, so it never gets one ("Update this device to attach files"). Written only from the device's
     * own hello.
     */
    promptFilesVersion: integer("prompt_files_version"),
    /**
     * Phase 07.22 (D-04; ADR-0058): the project creation version the daemon supports (`hello.projectCreate`); null = a
     * daemon that cannot create projects, which never gets a `project.create` command. Written only from the device's
     * own hello, never from a web route. The managed root itself never leaves the device (principle 7).
     */
    projectCreateVersion: integer("project_create_version"),
    /** Phase 07.22 (D-04): the device said its managed root is configured. Written only from the device's own hello. */
    projectRootConfigured: boolean("project_root_configured").notNull().default(false),
    /** Phase 07.22 (D-06): the device said it can clone (git present, hardened). Written only from its own hello. */
    projectCloneSupported: boolean("project_clone_supported").notNull().default(false),
    /** ADR-0128: its owner can choose a folder that already exists there. Written only from the device's own hello. */
    projectFoldersSupported: boolean("project_folders_supported").notNull().default(false),
    /**
     * Phase 07.22 (D-04, discretion): the per-device "Members can create projects here" switch, set by whoever manages
     * the device. The device is a creation target only where it announced the capability AND this switch is on.
     */
    projectCreateEnabled: boolean("project_create_enabled").notNull().default(true),
    /**
     * Phase 07.18.1 (D-02, ADR-0057): the model proxy version the daemon supports (`hello.modelProxy`); null = a daemon
     * on the 07.18 path, which never gets a proxy account or a `server_chatgpt` account. Written only from the device's
     * own hello, never from a web route.
     */
    modelProxyVersion: integer("model_proxy_version"),
    usageReceipts: jsonb("usage_receipts").$type<RuntimeUsageCapability>(),
    /**
     * Phase 07.27 (D-23; UI-SPEC R17): the skills bundle version the daemon supports (`hello.skills`); null = a daemon
     * that cannot load a bundle, so its sessions show "Update the runtime to use skills". Written only from the
     * device's own hello, never from a web route.
     */
    skillsVersion: integer("skills_version"),
    /** ADR-0186: `hello.readOnly`; null = the daemon runs no session that can only read. Written only from its hello. */
    readOnlyVersion: integer("read_only_version"),
  },
  (t) => [
    index("devices_org_idx").on(t.organizationId),
    // CHECK accepts SQL NULL. Require the complete branch to evaluate to TRUE. A 32-byte canonical
    // base64url key has 43 characters and only four significant bits in the final character.
    check(
      "devices_identity_ck",
      sql`(
      (${t.identityState} = 'unbound' and ${t.tokenHash} is not null and ${t.keyGeneration} = 0
        and ${t.publicKey} is null and ${t.keyFingerprint} is null
        and ${t.currentConnectionId} is null and ${t.enrollmentRecoveryId} is null)
      or
      (${t.identityState} = 'bound' and ${t.tokenHash} is null and ${t.keyGeneration} > 0
        and ${t.publicKey} ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
        and ${t.keyFingerprint} = encode(sha256(decode(translate(${t.publicKey}, '-_', '+/') || '=', 'base64')), 'hex'))
    ) is true`,
    ),
    check(
      "devices_account_pool_version_ck",
      sql`${t.accountPoolVersion} is null or ${t.accountPoolVersion} between 1 and 100`,
    ),
    check(
      "devices_browser_version_ck",
      sql`${t.browserVersion} is null or ${t.browserVersion} between 1 and 100`,
    ),
    check(
      "devices_prompt_files_version_ck",
      sql`${t.promptFilesVersion} is null or ${t.promptFilesVersion} between 1 and 100`,
    ),
    check(
      "devices_project_create_version_ck",
      sql`${t.projectCreateVersion} is null or ${t.projectCreateVersion} between 1 and 100`,
    ),
    check(
      "devices_model_proxy_version_ck",
      sql`${t.modelProxyVersion} is null or ${t.modelProxyVersion} between 1 and 100`,
    ),
    check(
      "devices_skills_version_ck",
      sql`${t.skillsVersion} is null or ${t.skillsVersion} between 1 and 100`,
    ),
    check(
      "devices_read_only_version_ck",
      sql`${t.readOnlyVersion} is null or ${t.readOnlyVersion} between 1 and 100`,
    ),
    modeCheck("devices_share_max_mode_ck", t.shareMaxMode),
    check("devices_host_kind_ck", sql`${t.hostKind} in ('desktop','service')`),
    /** Phase 07.5: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("devices_org_owner_id_uq").on(t.organizationId, t.ownerUserId, t.id),
    unique("devices_org_id_uq").on(t.organizationId, t.id),
  ],
);

/**
 * Who a device is shared with, each with a max permission mode (P-06, ADR-0012). Removing a grant sets
 * `revoked_at` (soft revocation) so a revoked principal can be told apart from one never listed (P-07).
 */
export const deviceGrants = appSchema.table(
  "device_grants",
  {
    organizationId: orgId(),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    principalKind: text("principal_kind", { enum: ["user", "unit"] }).notNull(),
    principalId: uuid("principal_id").notNull(),
    maxMode: text("max_mode", { enum: PERMISSION_MODES }).notNull(),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by"),
  },
  (t) => [
    primaryKey({ columns: [t.deviceId, t.principalKind, t.principalId] }),
    index("device_grants_principal_idx").on(t.organizationId, t.principalKind, t.principalId),
    check("device_grants_principal_kind_ck", sql`${t.principalKind} in ('user','unit')`),
    modeCheck("device_grants_max_mode_ck", t.maxMode),
  ],
);

/** Organization Work Zone policy (D-02, D-11): one row per org; an absent row means the defaults. */
export const workZonePolicies = appSchema.table(
  "work_zone_policies",
  {
    organizationId: orgId().primaryKey(),
    scratchRetentionDays: smallint("scratch_retention_days").notNull().default(14),
    /** ADR-0200: a turn cut by a restart goes on by itself. Off: it waits for a person's message. */
    continueAfterRestart: boolean("continue_after_restart").notNull().default(true),
    /** Null leaves completed sessions open indefinitely. Only a recorded completion starts the clock. */
    completedArchiveDays: smallint("completed_archive_days"),
    /** ADR-0095. Existing tenants must explicitly opt into protected persistence. */
    artifactStorageMode: text("artifact_storage_mode", { enum: ["disabled", "enabled", "encrypted_only"] })
      .notNull()
      .default("disabled"),
    artifactRetentionDays: smallint("artifact_retention_days").notNull().default(30),
    artifactPolicyRevision: integer("artifact_policy_revision").notNull().default(1),
    /** Last transition to disabled. A subsequent opt-in cannot restore prior generations. */
    artifactDisabledRevision: integer("artifact_disabled_revision").notNull().default(0),
    allowedPermissionModes: text("allowed_permission_modes")
      .array()
      .notNull()
      .default(sql`'{plan,default,acceptEdits,auto}'::text[]`),
    allowFullAccess: boolean("allow_full_access").notNull().default(false),
    /** `{ "claude-code": string[], codex: string[] }` (partial; `[]` = every reported model). */
    allowedModels: jsonb("allowed_models").$type<Record<string, unknown>>().notNull().default({}),
    /** `{ "claude-code": effort | null, codex: effort | null }` (partial; absent = no cap). */
    maxEffort: jsonb("max_effort").$type<Record<string, unknown>>().notNull().default({}),
    allowFastMode: boolean("allow_fast_mode").notNull().default(false),
    /** Phase 07.11 (D-02): the devices' runtime CLI updates level; a device can only lower it. */
    runtimeUpdates: text("runtime_updates", { enum: ["automatic", "notify", "off"] })
      .notNull()
      .default("automatic"),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /**
     * Phase 07.16 (D-15, PD-22): the most bot-started sessions active at once in the organization; 0 = bots never start
     * sessions (the admin's kill switch).
     */
    botSessionsMax: integer("bot_sessions_max").notNull().default(10),
    /**
     * Phase 07.17.1.1 (D-07): the largest file a bot moves into or out of its Work Zone sessions, 1 MiB … 1 GiB (25 MiB
     * by default). Never above `OCW_ATTACHMENT_MAX_BYTES`, which only the API knows and enforces.
     */
    botFileMaxBytes: bigint("bot_file_max_bytes", { mode: "number" }).notNull().default(26214400),
    /**
     * Phase 07.13 (D-10): the organization lets Work Zone sessions use the device's local browser. Off by default; a
     * session gets it only where this and the device's own opt-in (`devices.browser_opt_in`) both allow it.
     */
    allowBrowser: boolean("allow_browser").notNull().default(false),
    /** ADR-0203: people may open terminals on their own computers, where the computer's own switch allows it too. */
    allowTerminals: boolean("allow_terminals").notNull().default(false),
    /**
     * Phase 07.13.1.1 (D-08, PD-16; ADR-0047): the organization's session naming rule (at most 600 characters), used by
     * the automatic title call and shown to every session's agent with its rename tool, before a project's rule.
     * Untrusted wording data, never logged or audited as text. null = none.
     */
    sessionNamingRule: text("session_naming_rule"),
    /**
     * Phase 07.22 (D-06; ADR-0058): the hosts a member may clone a new project from (https only, public repositories,
     * checked again by the shared egress policy and on the device). At most 50; the four public Git hosts by default.
     */
    allowedCloneHosts: text("allowed_clone_hosts")
      .array()
      .notNull()
      .default(sql`'{github.com,gitlab.com,bitbucket.org,codeberg.org}'::text[]`),
  },
  (t) => [
    check("work_zone_policies_scratch_retention_ck", sql`${t.scratchRetentionDays} between 1 and 90`),
    check("work_zone_policies_completed_archive_ck", sql`${t.completedArchiveDays} between 1 and 3650`),
    check(
      "work_zone_policies_artifact_mode_ck",
      sql`${t.artifactStorageMode} in ('disabled','enabled','encrypted_only')`,
    ),
    check("work_zone_policies_artifact_retention_ck", sql`${t.artifactRetentionDays} between 1 and 3650`),
    check(
      "work_zone_policies_artifact_revision_ck",
      sql`${t.artifactPolicyRevision} > 0 and ${t.artifactDisabledRevision} between 0 and ${t.artifactPolicyRevision}`,
    ),
    check("work_zone_policies_runtime_updates_ck", sql`${t.runtimeUpdates} in ('automatic','notify','off')`),
    check("work_zone_policies_bot_sessions_max_ck", sql`${t.botSessionsMax} between 0 and 1000`),
    check(
      "work_zone_policies_bot_file_max_bytes_ck",
      sql`${t.botFileMaxBytes} between 1048576 and 1073741824`,
    ),
    check("work_zone_policies_session_naming_rule_ck", sql`char_length(${t.sessionNamingRule}) <= 600`),
    check("work_zone_policies_allowed_clone_hosts_ck", sql`cardinality(${t.allowedCloneHosts}) <= 50`),
  ],
);

/**
 * ADR-0203: a terminal its owner has open on their own computer. Their own row only (RESTRICTIVE `personal_owner_only` in
 * post-migrate.sql). Ids, the name they typed, the state and the exit code: never output, input, a path or a title a
 * program announced. A closed terminal has no row; the audit log keeps that it existed.
 */
export const workTerminals = appSchema.table(
  "work_terminals",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The session whose folder it opened in; the terminal outlives it. */
    workSessionId: uuid("work_session_id").references(() => workSessions.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    state: text("state", { enum: ["starting", "running", "exited"] })
      .notNull()
      .default("starting"),
    exitCode: bigint("exit_code", { mode: "number" }),
    /** A program is running in it, never which one. */
    busy: boolean("busy").notNull().default(false),
    createdAt: createdAt(),
    /** When it was last asked to start: an unanswered start is given up after `startTimeoutMs`. */
    startedAt: ts("started_at").notNull().defaultNow(),
  },
  (t) => [
    index("work_terminals_owner_idx").on(t.organizationId, t.userId, t.createdAt),
    index("work_terminals_device_idx").on(t.deviceId),
    check("work_terminals_state_ck", sql`${t.state} in ('starting','running','exited')`),
    check("work_terminals_name_ck", sql`char_length(${t.name}) between 1 and 60`),
  ],
);

/**
 * Phase 07.13.1.1.3 (D-01, D-03; ADR-0050): a member's own Work Zone start preference, one row per member and
 * organization; an absent row means the defaults. The member's own row only (RESTRICTIVE `personal_owner_only` in
 * post-migrate.sql). `last_permission_mode` is written only by the API, on the person's own start and accepted mode
 * change. It only preselects the New session dialog; the start mode is still decided by the API (ADR-0012).
 */
export const workZoneUserPreferences = appSchema.table(
  "work_zone_user_preferences",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    defaultPermissionMode: text("default_permission_mode", { enum: PERMISSION_MODES })
      .notNull()
      .default("default"),
    rememberLastMode: boolean("remember_last_mode").notNull().default(true),
    lastPermissionMode: text("last_permission_mode", { enum: PERMISSION_MODES }),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    modeCheck("work_zone_user_preferences_default_mode_ck", t.defaultPermissionMode),
    modeCheck("work_zone_user_preferences_last_mode_ck", t.lastPermissionMode),
  ],
);

/**
 * ADR-0159: which sidebar sections a person has open, one row per section they touched (an absent row means the default
 * of `sidebarOpenByDefault`). `key` is a fixed word or a stable id, never a name. The person's own rows only
 * (RESTRICTIVE `personal_owner_only` in post-migrate.sql), like the two tables below.
 */
export const sidebarSections = appSchema.table(
  "sidebar_sections",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    key: text("key").notNull(),
    open: boolean("open").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId, t.key] }),
    check("sidebar_sections_key_ck", sql`${t.key} ~ ${sql.raw(`'${SIDEBAR_SECTION_KEY_PATTERN}'`)}`),
  ],
);

/**
 * ADR-0159: a person's own groups of chats. `agent_id` names the personal agent whose chats an `agent` group holds.
 * `position` orders the groups of one area; the API renumbers it under the person's lock.
 */
export const sidebarGroups = appSchema.table(
  "sidebar_groups",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    area: text("area", { enum: ["chats", "agent"] }).notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    position: integer("position").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("sidebar_groups_owner_uq").on(t.organizationId, t.userId, t.id),
    check("sidebar_groups_area_ck", sql`${t.area} in ('chats','agent')`),
    check("sidebar_groups_agent_ck", sql`(${t.area} = 'agent') = (${t.agentId} is not null)`),
    check("sidebar_groups_name_ck", sql`char_length(${t.name}) between 1 and 60`),
  ],
);

/**
 * ADR-0159: the chats in those groups: one group per chat and person. Ids only; whether the person may still read the
 * chat is decided when the groups are read. The composite key keeps a chat inside a group of the same person.
 */
export const sidebarGroupItems = appSchema.table(
  "sidebar_group_items",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    groupId: uuid("group_id").notNull(),
    addedAt: ts("added_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId, t.conversationId] }),
    foreignKey({
      name: "sidebar_group_items_group_fk",
      columns: [t.organizationId, t.userId, t.groupId],
      foreignColumns: [sidebarGroups.organizationId, sidebarGroups.userId, sidebarGroups.id],
    }).onDelete("cascade"),
    index("sidebar_group_items_group_idx").on(t.organizationId, t.userId, t.groupId),
  ],
);

/**
 * ADR-0177: a person's own order of one list of the Work Zone sidebar (`key`: the sections, a department's projects, a
 * project's sessions, …): its items by stable id, first to last. An absent row means the automatic order.
 */
export const sidebarOrders = appSchema.table(
  "sidebar_orders",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    key: text("key").notNull(),
    items: text("items").array().notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId, t.key] }),
    check("sidebar_orders_key_ck", sql`${t.key} ~ ${sql.raw(`'${SIDEBAR_ORDER_KEY_PATTERN}'`)}`),
    check(
      "sidebar_orders_items_ck",
      sql`cardinality(${t.items}) between 1 and ${sql.raw(String(SIDEBAR_ORDER_ITEMS_MAX))} and array_position(${t.items}, null) is null and array_to_string(${t.items}, ',') ~ ${sql.raw(`'${SIDEBAR_ORDER_ITEMS_PATTERN}'`)}`,
    ),
  ],
);

export const deviceEnrollments = appSchema.table(
  "device_enrollments",
  {
    codeHash: text("code_hash").primaryKey(),
    /** Legacy requests are isolated from every signed intent, including an in-flight request on deployment. */
    intent: text("intent", { enum: ["legacy", "new", "upgrade", "replace_lost_key"] })
      .notNull()
      .default("legacy"),
    approvalId: uuid("approval_id").unique(),
    clientId: text("client_id"),
    candidateFingerprint: text("candidate_fingerprint"),
    targetDeviceId: uuid("target_device_id"),
    expectedGeneration: integer("expected_generation"),
    currentFingerprint: text("current_fingerprint"),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("device_enrollments_org_idx").on(t.organizationId),
    // The target is never inferred from the credential. Foreign keys bypass RLS, so carry tenant and owner.
    foreignKey({
      name: "device_enrollments_target_owner_fk",
      columns: [t.organizationId, t.userId, t.targetDeviceId],
      foreignColumns: [devices.organizationId, devices.ownerUserId, devices.id],
    }).onDelete("cascade"),
    check(
      "device_enrollments_intent_ck",
      sql`(
      (${t.intent} = 'legacy' and ${t.approvalId} is null and ${t.clientId} is null
        and ${t.candidateFingerprint} is null and ${t.targetDeviceId} is null
        and ${t.expectedGeneration} is null and ${t.currentFingerprint} is null)
      or
      (${t.approvalId} is not null and ${t.clientId} ~ '^[A-Za-z0-9._-]{1,128}$'
        and ${t.candidateFingerprint} ~ '^[0-9a-f]{64}$' and isfinite(${t.expiresAt}) and (
          (${t.intent} = 'new' and ${t.targetDeviceId} is null
            and ${t.expectedGeneration} is null and ${t.currentFingerprint} is null)
          or (${t.intent} = 'upgrade' and ${t.targetDeviceId} is not null
            and ${t.expectedGeneration} = 0 and ${t.currentFingerprint} is null)
          or (${t.intent} = 'replace_lost_key' and ${t.targetDeviceId} is not null
            and ${t.expectedGeneration} between 1 and 2147483646
            and ${t.currentFingerprint} ~ '^[0-9a-f]{64}$' and ${t.currentFingerprint} <> ${t.candidateFingerprint})
        ))
    ) is true`,
    ),
  ],
);

/** NO absolute path column, ever (AGENTS principle 7). `local_id` is the daemon's opaque id. */
export const projects = appSchema.table(
  "projects",
  {
    /** A permanent, server-only marker. A missing owner-filtered reservation is never evidence of an ordinary project. */
    folderPreparationId: uuid("folder_preparation_id"),
    id: id(),
    organizationId: orgId(),
    kind: text("kind", { enum: ["folder", "scratch"] })
      .notNull()
      .default("folder"),
    expiresAt: ts("expires_at"),
    scratchNotifiedAt: ts("scratch_notified_at"),
    scratchReady: boolean("scratch_ready").notNull().default(false),
    scratchRemovedAt: ts("scratch_removed_at"),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    localId: text("local_id").notNull(),
    name: text("name").notNull(),
    gitRemote: text("git_remote"),
    defaultBranch: text("default_branch"),
    /**
     * Whether the device said the project folder is in a git repository (`DeviceProjectAnnouncement.git`); null = the
     * device did not say (older daemons). A bot start uses an isolated worktree only where this is not false.
     */
    git: boolean("git"),
    createdBy: uuid("created_by"),
    /**
     * ADR-0106: a personal project created by its device's owner. Private to `created_by` (RESTRICTIVE
     * `projects_personal_owner_only`, `app.work_session_access`), even on a shared device.
     */
    personal: boolean("personal").notNull().default(false),
    createdAt: createdAt(),
    /** Set when the device stops announcing the project; sessions keep their history. */
    removedAt: ts("removed_at"),
    /** ADR-0132: its owner removed it from OCW. Never cleared: a device that still announces it is told to forget it. */
    forgottenAt: ts("forgotten_at"),
  },
  (t) => [
    check(
      "projects_scratch_expiry_check",
      sql`(${t.kind} = 'scratch' and ${t.expiresAt} is not null and ${t.git} is false and ${t.createdBy} is not null) or (${t.kind}='folder' and ${t.expiresAt} is null)`,
    ),
    index("projects_scratch_expiry_idx").on(t.expiresAt).where(sql`kind='scratch'`),
    check(
      "projects_personal_check",
      sql`not ${t.personal} or (${t.kind} = 'folder' and ${t.createdBy} is not null)`,
    ),
    unique("project_folder_uq").on(t.organizationId, t.id, t.deviceId, t.folderPreparationId),
    uniqueIndex("project_folder_reserved_uq")
      .on(t.folderPreparationId)
      .where(sql`folder_preparation_id is not null`),
    uniqueIndex("projects_device_local_uq").on(t.deviceId, t.localId),
    /** Phase 07.5: target of composite foreign keys that carry the organization and the project's device. */
    unique("projects_org_id_device_uq").on(t.organizationId, t.id, t.deviceId),
  ],
);

/**
 * ADR-0127: people and org units a device's owner shares one folder with, each capped at a permission mode. The twin of
 * `device_grants` for a single folder: it never opens the rest of the device. Only a folder outside team projects has
 * rows (linking deletes them, the team project then decides). Removal is soft, so a removed person's turns stay refused.
 */
export const projectGrants = appSchema.table(
  "project_grants",
  {
    organizationId: orgId(),
    projectId: uuid("project_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    principalKind: text("principal_kind", { enum: ["user", "unit"] }).notNull(),
    principalId: uuid("principal_id").notNull(),
    maxMode: text("max_mode", { enum: PERMISSION_MODES }).notNull(),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.principalKind, t.principalId] }),
    foreignKey({
      name: "project_grants_project_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }).onDelete("cascade"),
    index("project_grants_principal_idx").on(t.organizationId, t.principalKind, t.principalId),
    check("project_grants_principal_kind_ck", sql`${t.principalKind} in ('user','unit')`),
    modeCheck("project_grants_max_mode_ck", t.maxMode),
  ],
);

// ---------------------------------------------------------------- subscription account pool (Phase 07.18)
//
// ADR-0044 (D-01, D-03, D-04, D-06, D-13): the organization's pool of subscription accounts, per provider, used by the
// Work Zone and the bots. A Claude `token` account holds only a `secret_id` to a sealed `pool_token` secret (PD-21, never
// a token column); a ChatGPT `device_slot` is a sign-in the daemon keeps in its own Codex home on one device; a ChatGPT
// `cell_profile` is a sign-in in the OpenClaw cell. Removal is soft (`removed_at`, PD-25). Every reference is composite
// with the organization (FKs bypass RLS); tenant isolation and the TRUNCATE revoke come from post-migrate.

const POOL_PROVIDERS = ["claude", "chatgpt"] as const;
const POOL_LIMIT_REASONS = [
  "five_hour",
  "seven_day",
  "weekly_model",
  "usage_limit",
  "rate_limit",
  "billing",
  "auth_failed",
  "unknown",
] as const;

/** `@ocw/contracts` `PoolCredentialReason` (07.13.1.1.1 D-08): why a pool account needs a new sign-in. */
const POOL_CREDENTIAL_REASONS = [
  "auth_failed",
  "refresh_failed",
  "expired",
  "signed_out",
  "plan_usage_disabled",
] as const;

/** The stored shape of `@ocw/contracts` `AccountUsageSnapshot` (the contract parses it at the API boundary). */
type StoredAccountUsage = {
  windows: Array<{ kind: string; usedPercent: number | null; resetsAt: string | null }>;
  at: string;
};

export const accountPoolAccounts = appSchema.table(
  "account_pool_accounts",
  {
    id: id(),
    organizationId: orgId(),
    provider: text("provider", { enum: POOL_PROVIDERS }).notNull(),
    kind: text("kind", { enum: ["token", "device_slot", "cell_profile", "server_chatgpt"] }).notNull(),
    label: text("label").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** The admin's order (ascending); ties by `created_at`, then id (PD-07). */
    priority: integer("priority").notNull().default(0),
    weight: integer("weight").notNull().default(1),
    /**
     * `token` and `server_chatgpt`: the sealed `pool_token` secret; for `server_chatgpt` (07.18.1 D-03, D-08) it holds the
     * Sign in with ChatGPT token bundle sealed with the pool AAD. Deleted with the account's removal (PD-25).
     */
    secretId: uuid("secret_id"),
    /** `device_slot` only: the device whose Codex home holds the sign-in; deleting the device deletes the row. */
    deviceId: uuid("device_id"),
    /** `device_slot` only: the slot's id on its device (`<ocw home>/accounts/codex/<slotId>/`, PD-10). */
    slotId: uuid("slot_id"),
    /** `cell_profile` only: the OpenClaw auth profile id (`openai:pool-<accountId>` or the one the flow returned, PD-12). */
    cellProfileId: text("cell_profile_id"),
    /** `admin` added it; `device_cli` a device reported a slot no admin started (PD-11); `adopted` from the cell. */
    origin: text("origin", { enum: ["admin", "device_cli", "adopted"] })
      .notNull()
      .default("admin"),
    credentialState: text("credential_state", { enum: ["ok", "needs_sign_in"] })
      .notNull()
      .default("ok"),
    planType: text("plan_type"),
    cooldownUntil: ts("cooldown_until"),
    limitReason: text("limit_reason", { enum: POOL_LIMIT_REASONS }),
    lastUsedAt: ts("last_used_at"),
    /** Smooth weighted round-robin state (`weighted`), written with the pick (PD-07). */
    wrrCurrent: integer("wrr_current").notNull().default(0),
    /** The last usage the runtime reported (PD-09); never polled. */
    usage: jsonb("usage").$type<StoredAccountUsage>(),
    usageAt: ts("usage_at"),
    // 07.13.1.1.1 (D-06, D-07, D-08; ADR-0048): the credential's real health.
    /**
     * When the credential expires. Claude token: sealing time + its lifetime; ChatGPT cell profile: OpenClaw's stored
     * expiry as the cell reports it; server-held ChatGPT (07.18.1): the access token's expiry; device slot: null. A token
     * row without it is read as `created_at + 365 days`.
     */
    credentialExpiresAt: ts("credential_expires_at"),
    /**
     * The last refresh that succeeded, as its holder (the cell, the device) reported it; for a server-held ChatGPT
     * account (07.18.1), the server's own last refresh.
     */
    lastRefreshAt: ts("last_refresh_at"),
    /** Consecutive transient refresh failures; reset by any success. */
    refreshFailures: integer("refresh_failures").notNull().default(0),
    /** `PoolCredentialReason`: why it needs a new sign-in, set together with `credential_state = 'needs_sign_in'`. */
    needsSignInReason: text("needs_sign_in_reason", { enum: POOL_CREDENTIAL_REASONS }),
    /** The last expiry warning sent to admins (30 or 7 days); reset when a token is replaced. */
    expiryWarnedDays: integer("expiry_warned_days"),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    removedAt: ts("removed_at"),
  },
  (t) => [
    foreignKey({
      name: "account_pool_accounts_device_fk",
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete("cascade"),
    // Narrowed to `SET NULL ("secret_id")` in the migration (PostgreSQL 15+; no drizzle builder for the column list),
    // so a deleted secret never nulls `organization_id`.
    foreignKey({
      name: "account_pool_accounts_secret_fk",
      columns: [t.organizationId, t.secretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }).onDelete("set null"),
    /** Target of the sessions' composite foreign key (FKs bypass RLS). */
    unique("account_pool_accounts_org_id_uq").on(t.organizationId, t.id),
    uniqueIndex("account_pool_accounts_slot_uq")
      .on(t.organizationId, t.deviceId, t.slotId)
      .where(sql`removed_at is null`),
    uniqueIndex("account_pool_accounts_profile_uq")
      .on(t.organizationId, t.cellProfileId)
      .where(sql`removed_at is null`),
    index("account_pool_accounts_org_provider_idx").on(t.organizationId, t.provider, t.priority),
    check("account_pool_accounts_provider_ck", sql`${t.provider} in (${sqlList(POOL_PROVIDERS)})`),
    check(
      "account_pool_accounts_kind_ck",
      sql`${t.kind} in ('token','device_slot','cell_profile','server_chatgpt')`,
    ),
    check("account_pool_accounts_origin_ck", sql`${t.origin} in ('admin','device_cli','adopted')`),
    check("account_pool_accounts_credential_state_ck", sql`${t.credentialState} in ('ok','needs_sign_in')`),
    check(
      "account_pool_accounts_limit_reason_ck",
      sql`${t.limitReason} is null or ${t.limitReason} in (${sqlList(POOL_LIMIT_REASONS)})`,
    ),
    check("account_pool_accounts_label_ck", sql`char_length(${t.label}) between 1 and 120`),
    check("account_pool_accounts_weight_ck", sql`${t.weight} between 1 and 100`),
    check("account_pool_accounts_priority_ck", sql`${t.priority} >= 0`),
    check(
      "account_pool_accounts_plan_type_ck",
      sql`${t.planType} is null or char_length(${t.planType}) <= 64`,
    ),
    check(
      "account_pool_accounts_cell_profile_id_ck",
      sql`${t.cellProfileId} is null or char_length(${t.cellProfileId}) between 1 and 120`,
    ),
    check("account_pool_accounts_refresh_failures_ck", sql`${t.refreshFailures} between 0 and 1000`),
    check(
      "account_pool_accounts_needs_sign_in_reason_ck",
      sql`${t.needsSignInReason} is null or ${t.needsSignInReason} in (${sqlList(POOL_CREDENTIAL_REASONS)})`,
    ),
    check(
      "account_pool_accounts_expiry_warned_days_ck",
      sql`${t.expiryWarnedDays} is null or ${t.expiryWarnedDays} in (30, 7)`,
    ),
    // Kind ↔ provider ↔ columns. A removed token or server-held ChatGPT account may have lost its secret (PD-25).
    check(
      "account_pool_accounts_shape_ck",
      sql`case ${t.kind}
        when 'token' then ${t.provider} = 'claude' and ${t.deviceId} is null and ${t.cellProfileId} is null and (${t.secretId} is not null or ${t.removedAt} is not null)
        when 'device_slot' then ${t.provider} = 'chatgpt' and ${t.deviceId} is not null and ${t.slotId} is not null
        when 'cell_profile' then ${t.provider} = 'chatgpt' and ${t.cellProfileId} is not null
        when 'server_chatgpt' then ${t.provider} = 'chatgpt' and ${t.deviceId} is null and ${t.slotId} is null and ${t.cellProfileId} is null and (${t.secretId} is not null or ${t.removedAt} is not null)
        else false end`,
    ),
  ],
);

/** One pool strategy per (organization, provider); an absent row means the defaults (D-04, D-06). */
export const accountPoolPolicies = appSchema.table(
  "account_pool_policies",
  {
    organizationId: orgId(),
    provider: text("provider", { enum: POOL_PROVIDERS }).notNull(),
    strategy: text("strategy", { enum: ["failover", "round_robin", "weighted"] })
      .notNull()
      .default("failover"),
    /** Claude token accounts only (PD-18): who they serve. */
    scope: text("scope", { enum: ["all", "work_zone", "bots"] })
      .notNull()
      .default("all"),
    /** No usable account: run on the device's own login when it has one (PD-16). */
    fallbackToDeviceLogin: boolean("fallback_to_device_login").notNull().default(true),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "account_pool_policies_pkey", columns: [t.organizationId, t.provider] }),
    check("account_pool_policies_provider_ck", sql`${t.provider} in (${sqlList(POOL_PROVIDERS)})`),
    check("account_pool_policies_strategy_ck", sql`${t.strategy} in ('failover','round_robin','weighted')`),
    check("account_pool_policies_scope_ck", sql`${t.scope} in ('all','work_zone','bots')`),
  ],
);

// ---------------------------------------------------------------- work sessions

const WORK_SESSION_LIFECYCLE = [
  "draft",
  "provisioning",
  "idle",
  "running",
  "waiting_approval",
  "host_offline",
  "completed",
  "failed",
  "archived",
] as const;
export type StoredWorkSessionStatus = (typeof WORK_SESSION_LIFECYCLE)[number];

// 10-11. The typing client is independent of the execution host and runtime permission mode.
const PROMPT_MODES = ["queue", "steer", "interrupt"] as const;
const PROMPT_PRIORITIES = ["low", "normal", "high"] as const;
const PROMPT_ORIGINS = [
  "unknown",
  "web",
  "mobile",
  "unpaired",
  "verified_device",
  "agent",
  "system",
] as const;
const promptOrigin = () => ({
  originSource: text("origin_source", { enum: PROMPT_ORIGINS }).notNull().default("unknown"),
  clientKind: text("client_kind", { enum: ["web", "desktop", "mobile", "agent", "system"] }),
  originDeviceId: uuid("origin_device_id"),
});

export const workSessions = appSchema.table(
  "work_sessions",
  {
    queueRevision: integer("queue_revision").notNull().default(1),
    /** A permanent, server-only marker. A missing owner-filtered reservation is never evidence of an ordinary project. */
    folderPreparationId: uuid("folder_preparation_id"),
    mcpTainted: boolean("mcp_tainted").notNull().default(false),
    mcpBound: boolean("mcp_bound").notNull().default(false),
    mcpGeneration: uuid("mcp_generation"),
    /** 07.42 (ADR-0117 §1): the lease of the `ocw_connectors` bridge, new per prompt; never shared with `mcpGeneration`. */
    connectorGeneration: uuid("connector_generation"),
    id: id(),
    /** Reassignment invalidates previously minted proxy credentials, even if assigned back. */
    proxyEpoch: uuid("proxy_epoch"),
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    runtime: text("runtime", { enum: ["claude-code", "codex"] })
      .notNull()
      .default("claude-code"),
    model: text("model"),
    /** Requested (authorized) session mode (P-04). */
    permissionMode: text("permission_mode", { enum: PERMISSION_MODES }).notNull().default("default"),
    // Only the private admission can be a draft. An actual row is always an activated session.
    status: text("status", { enum: WORK_SESSION_LIFECYCLE })
      .$type<Exclude<StoredWorkSessionStatus, "draft">>()
      .notNull()
      .default("provisioning"),
    offlineSince: ts("offline_since"),
    completedAt: ts("completed_at"),
    title: text("title").notNull(),
    /**
     * Where the title came from (D-19, P-14): `user` typed it (never replaced), `heuristic` is the prompt's first
     * line (an automatic title may replace it once), `auto` was generated on the device. The default is the
     * protected value, so rows created before this column are never retitled.
     */
    titleSource: text("title_source", { enum: ["user", "heuristic", "auto"] })
      .notNull()
      .default("user"),
    /**
     * The session's owner (07.13.1.1 D-02, D-11; ADR-0047): its creator until an Assign to me on a service host moves
     * it (an UPDATE under the session lock, so every owner rule in `app.work_session_access`, the RLS backstop and the
     * resolver's `creator` relation moves at once); the creator is kept in the `work_session.created` audit. A
     * bot-started session's owner is the bot's sponsor (07.16).
     */
    createdBy: uuid("created_by").notNull(),
    runtimeSessionId: text("runtime_session_id"),
    worktree: boolean("worktree").notNull().default(false),
    branch: text("branch"),
    /** The first admitted revision is immutable. Null means no verified history, including pre-upgrade sessions. */
    checkoutAdmission: jsonb("checkout_admission").$type<
      { kind: "commit"; baseSha: string } | { kind: "unborn" } | { kind: "non_git" }
    >(),
    /** Server-only recovery choices for the failed start, independently clearable without touching the base. */
    checkoutConflict: jsonb("checkout_conflict").$type<{
      startCommandId: string;
      choices: ["retry", "cancel"] | ["copy", "retry", "cancel"];
    }>(),
    /** Highest device localSeq stored for this session (Device Link replay de-duplication). */
    lastLocalSeq: bigint("last_local_seq", { mode: "number" }).notNull().default(0),
    lastError: text("last_error"),
    /** Other requested settings: `{ effort?, contextWindow?, fastMode? }` (P-04). */
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    /** What the device last reported (`EffectiveSessionSettings`). */
    effectiveSettings: jsonb("effective_settings").$type<Record<string, unknown>>(),
    /** A change was accepted and the device has not reported it yet (D-14). */
    settingsPending: boolean("settings_pending").notNull().default(false),
    /** `DiffStat` of the last `diff.result`. */
    diffStat: jsonb("diff_stat").$type<{ files: number; additions: number; deletions: number }>(),
    /**
     * Phase 07.9 (D-04): who sees and follows the session, always within project access. `owner` = its owner
     * (`created_by`) only; `project` = everyone with access to its project; `teams` / `people` = the active
     * `work_session_grants` rows (plus the owner). The device owner always sees it (D-11). The rule lives only in
     * `app.work_session_access` (post-migrate.sql), never in a copy.
     */
    visibility: text("visibility", { enum: ["owner", "project", "teams", "people"] })
      .notNull()
      .default("project"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /**
     * Phase 07.16 (D-06): the bot that started this session for its sponsor (`created_by`); null for every session a
     * person started. A bot controls only the sessions it started; a deleted bot only unlinks.
     */
    startedByAgentId: uuid("started_by_agent_id"),
    /**
     * Phase 07.16 (D-08): when outside content first entered the runtime's context. Sticky (never cleared), so later
     * Full access turns need an isolated server.
     */
    taintedAt: ts("tainted_at"),
    /**
     * Phase 07.18 (D-01, PD-03, PD-06): the pool account the session runs on; null = the device's own login. Sticky,
     * replaced at the next dispatch when the account stops being usable; a deleted account only unlinks.
     */
    poolAccountId: uuid("pool_account_id"),
    /**
     * Phase 07.13.1.1.2 (D-01, D-03; ADR-0049): when the session was marked settled (its work is done), by a person
     * (`POST /work-sessions/:id/settle`) or the session's agent (`ocw_session` › `settle`); null = not settled. Cleared
     * by a new prompt, a queued prompt that starts and Move back to active. Shared by every viewer; never archives.
     */
    settledAt: ts("settled_at"),
    /**
     * Phase 07.27 (D-23, D-47; UI-SPEC R17): the skills bundle the API computed for the session's next start or resume
     * (`skill_bundles.id`), and the one the device last acknowledged it applied. The session view derives `loaded` |
     * `none` | `runtime_too_old` from these and `devices.skills_version`. Plain ledger ids (a bundle is a cache row).
     */
    skillBundleId: uuid("skill_bundle_id"),
    skillBundleAppliedId: uuid("skill_bundle_applied_id"),
    /** ADR-0158: the agent (runtime and settings) a person chose for the next turn; null = none waiting. */
    pendingRuntime: jsonb("pending_runtime").$type<Record<string, unknown>>(),
    /** ADR-0158: the session whose agent started this one for the author of its turn; null = nobody's child. */
    parentSessionId: uuid("parent_session_id"),
    /**
     * ADR-0186: the session looks into its project and changes nothing. Set only by the server, at the start; it takes one
     * prompt, no grant and no change of settings.
     */
    readOnly: boolean("read_only").notNull().default(false),
    /**
     * ADR-0178: the process on the device holds a proxy credential that is not good any more. `due` = replace it before
     * the next turn; a uuid = the `session.stop` that retires it now; null = nothing to replace. Never a credential.
     */
    relaunch: text("relaunch"),
    /**
     * ADR-0200, only while `provisioning`: this session's start is not on its way yet. `at` = when it may be sent, `code`
     * = why the last one failed (null = it only waits for its turn), `count` = failed starts in a row. With `at` null the
     * start was sent and the count is kept for its answer.
     */
    startWait: jsonb("start_wait").$type<{ count: number; at: string | null; code: string | null }>(),
  },
  (t) => [
    check(
      "work_sessions_start_wait_ck",
      sql`start_wait is null or (jsonb_typeof(start_wait)='object' and jsonb_typeof(start_wait->'count')='number') is true`,
    ),
    index("work_sessions_start_wait_idx").on(t.organizationId, t.deviceId).where(sql`start_wait is not null`),
    check(
      "work_sessions_read_only_ck",
      sql`not ${t.readOnly} or (${t.runtime} = 'claude-code' and ${t.permissionMode} = 'plan' and not ${t.worktree})`,
    ),
    unique("session_folder_uq").on(t.organizationId, t.id, t.deviceId, t.createdBy, t.folderPreparationId),
    uniqueIndex("session_folder_reserved_uq")
      .on(t.folderPreparationId)
      .where(sql`folder_preparation_id is not null`),
    index("work_sessions_org_idx").on(t.organizationId, t.projectId),
    index("work_sessions_archive_due_idx")
      .on(t.organizationId, t.completedAt, t.id)
      .where(sql`status = 'completed' and completed_at is not null`),
    // 06.1: attachment routes find the session of a `work_session` conversation on every preview.
    index("work_sessions_conversation_idx").on(t.organizationId, t.conversationId),
    modeCheck("work_sessions_permission_mode_ck", t.permissionMode),
    check(
      "work_sessions_checkout_admission_ck",
      sql`(${t.checkoutAdmission} is null
        or ${t.checkoutAdmission} in ('{"kind":"unborn"}'::jsonb, '{"kind":"non_git"}'::jsonb)
        or (jsonb_typeof(${t.checkoutAdmission}->'baseSha') = 'string'
          and ${t.checkoutAdmission}->>'baseSha' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
          and ${t.checkoutAdmission} = jsonb_build_object('kind','commit','baseSha',${t.checkoutAdmission}->>'baseSha'))
        ) is true`,
    ),
    check(
      "work_sessions_checkout_conflict_ck",
      sql`(${t.checkoutConflict} is null
        or (${t.checkoutConflict}->>'startCommandId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          and ${t.checkoutConflict}->'choices' in ('["retry","cancel"]'::jsonb, '["copy","retry","cancel"]'::jsonb)
          and ${t.checkoutConflict} = jsonb_build_object('startCommandId',${t.checkoutConflict}->>'startCommandId',
            'choices',${t.checkoutConflict}->'choices'))
        ) is true`,
    ),
    check("work_sessions_activated_ck", sql`status <> 'draft'`),
    check("work_sessions_title_source_ck", sql`${t.titleSource} in ('user','heuristic','auto')`),
    check("work_sessions_visibility_ck", sql`${t.visibility} in ('owner','project','teams','people')`),
    /** Phase 07.5: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("work_sessions_org_id_uq").on(t.organizationId, t.id),
    unique("work_sessions_org_host_uq").on(t.organizationId, t.id, t.deviceId),
    unique("work_sessions_artifact_scope_uq").on(t.organizationId, t.id, t.deviceId, t.projectId),
    check("work_queue_revision_ck", sql`queue_revision >= 1`),
    // Phase 07.16: composite with the organization (FKs bypass RLS). The migration narrows the action to
    // `SET NULL ("started_by_agent_id")` (no drizzle builder for the column list), so a deleted bot never nulls
    // `organization_id`.
    foreignKey({
      name: "work_sessions_started_by_agent_fk",
      columns: [t.organizationId, t.startedByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("set null"),
    index("work_sessions_started_by_agent_idx")
      .on(t.organizationId, t.startedByAgentId)
      .where(sql`started_by_agent_id is not null`),
    // Phase 07.18: narrowed to `SET NULL ("pool_account_id")` in the migration, as the bot key above.
    foreignKey({
      name: "work_sessions_pool_account_fk",
      columns: [t.organizationId, t.poolAccountId],
      foreignColumns: [accountPoolAccounts.organizationId, accountPoolAccounts.id],
    }).onDelete("set null"),
    index("work_sessions_pool_account_idx")
      .on(t.organizationId, t.poolAccountId)
      .where(sql`pool_account_id is not null`),
    check(
      "work_sessions_pending_runtime_ck",
      sql`pending_runtime is null or (pending_runtime->>'runtime' in ('claude-code','codex')) is true`,
    ),
    check("work_sessions_parent_ck", sql`parent_session_id is distinct from id`),
    // ADR-0158: narrowed to `SET NULL ("parent_session_id")` in the migration, as the bot key above.
    foreignKey({
      name: "work_sessions_parent_fk",
      columns: [t.organizationId, t.parentSessionId],
      foreignColumns: [t.organizationId, t.id],
    }).onDelete("set null"),
    index("work_sessions_parent_idx")
      .on(t.organizationId, t.parentSessionId)
      .where(sql`parent_session_id is not null`),
  ],
);

// ADR-0085. A pre-authorization supplements device.use. A team scope always names a repository too.
export const workHostGrants = appSchema.table(
  "work_host_grants",
  {
    id: id(),
    organizationId: orgId(),
    ownerUserId: uuid("owner_user_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    keyGeneration: integer("key_generation").notNull(),
    projectId: uuid("project_id").notNull(),
    teamUnitId: uuid("team_unit_id"),
    runtime: text("runtime", { enum: ["claude-code", "codex"] }).notNull(),
    maxMode: text("max_mode", { enum: PERMISSION_MODES }).notNull(),
    revision: integer("revision").notNull().default(1),
    /** ADR-0168: `shared_server` was written because the owner shared the server, and ends with that reason. */
    source: text("source", { enum: ["owner", "shared_server"] })
      .notNull()
      .default("owner"),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    unique("host_grant_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "host_grant_owner_fk",
      columns: [t.organizationId, t.ownerUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "host_grant_repo_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }),
    foreignKey({
      name: "host_grant_team_fk",
      columns: [t.organizationId, t.teamUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }),
    uniqueIndex("host_grant_project_live_uq")
      .on(t.organizationId, t.deviceId, t.ownerUserId, t.keyGeneration, t.projectId, t.runtime)
      .where(sql`revoked_at is null and team_unit_id is null`),
    uniqueIndex("host_grant_team_live_uq")
      .on(t.organizationId, t.deviceId, t.ownerUserId, t.keyGeneration, t.projectId, t.teamUnitId, t.runtime)
      .where(sql`revoked_at is null and team_unit_id is not null`),
    modeCheck("host_grant_mode_ck", t.maxMode),
    check("host_grant_source_ck", sql`source in ('owner','shared_server')`),
    check(
      "host_grant_scope_ck",
      sql`key_generation > 0 and revision > 0 and runtime in ('claude-code','codex')`,
    ),
  ],
);

// Drafts reserve their permanent session ID here, before a conversation or executable session exists.
// intent is the bounded normalized request (including settings, audience and optional prompt). It is
// requester-only and erased on a terminal decision. The keyed fingerprint survives for safe retries.
export const workSessionAdmissions = appSchema.table(
  "work_session_admissions",
  {
    ...promptOrigin(),
    organizationId: orgId(),
    sessionId: uuid("session_id").notNull().default(sql`uuidv7()`),
    id: uuid("id").notNull().default(sql`uuidv7()`),
    requesterId: uuid("requester_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    keyGeneration: integer("key_generation").notNull(),
    projectId: uuid("project_id").notNull(),
    runtime: text("runtime", { enum: ["claude-code", "codex"] }).notNull(),
    permissionMode: text("permission_mode", { enum: PERMISSION_MODES }).notNull(),
    version: integer("version").notNull().default(1),
    revision: integer("revision").notNull().default(1),
    operationId: uuid("operation_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    firstPromptId: uuid("first_prompt_id"),
    intent: jsonb("intent").$type<Record<string, unknown>>(),
    state: text("state", {
      enum: ["pending", "accepted", "promoting", "activated", "rejected", "withdrawn", "expired", "failed"],
    })
      .notNull()
      .default("pending"),
    grantId: uuid("grant_id"),
    grantRevision: integer("grant_revision"),
    decidedBy: uuid("decided_by"),
    decidedAt: ts("decided_at"),
    activatedSessionId: uuid("activated_session_id"),
    /**
     * ADR-0140: a teammate's session older than its device's first signed identity, admitted by
     * `app.grandfather_work_session` on the owner's standing authority and recorded as an acceptance.
     */
    grandfatheredAt: ts("grandfathered_at"),
    expiresAt: ts("expires_at").notNull().default(sql`statement_timestamp() + interval '24 hours'`),
    createdAt: ts("created_at").notNull().default(sql`statement_timestamp()`),
    updatedAt: ts("updated_at").notNull().default(sql`statement_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.sessionId] }),
    unique("admission_request_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "admission_prompt_origin_fk",
      columns: [t.organizationId, t.originDeviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }),
    unique("admission_operation_uq").on(t.organizationId, t.requesterId, t.operationId),
    index("admission_pending_host_idx")
      .on(t.organizationId, t.ownerUserId, t.expiresAt, t.id)
      .where(sql`state='pending'`),
    index("admission_grant_idx").on(t.organizationId, t.grantId).where(sql`grant_id is not null`),
    foreignKey({
      name: "admission_requester_fk",
      columns: [t.organizationId, t.requesterId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "admission_owner_fk",
      columns: [t.organizationId, t.ownerUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "admission_decider_fk",
      columns: [t.organizationId, t.decidedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "admission_repo_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }),
    foreignKey({
      name: "admission_grant_fk",
      columns: [t.organizationId, t.grantId],
      foreignColumns: [workHostGrants.organizationId, workHostGrants.id],
    }),
    foreignKey({
      name: "admission_activation_fk",
      columns: [t.organizationId, t.activatedSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }),
    modeCheck("admission_mode_ck", t.permissionMode),
    check(
      "admission_scope_ck",
      sql`version=1 and revision>0 and key_generation>0 and runtime in ('claude-code','codex')
      and owner_user_id <> requester_id and fingerprint ~ '^[0-9a-f]{64}$'
      and expires_at <= created_at + interval '24 hours'`,
    ),
    check(
      "admission_state_ck",
      sql`state in ('pending','accepted','promoting','activated','rejected','withdrawn','expired','failed')
      and (state='activated') = (activated_session_id is not null)
      and (activated_session_id is null or activated_session_id=session_id)
      and (grant_id is null)=(grant_revision is null) and (grant_revision is null or grant_revision>0)
      and (state='pending')=(decided_at is null)
      and (state<>'pending' or (decided_by is null and grant_id is null))
      and (state not in ('accepted','promoting','activated','rejected') or decided_by is not distinct from owner_user_id)
      and (state<>'withdrawn' or decided_by is not distinct from requester_id)`,
    ),
    check(
      "admission_intent_ck",
      sql`(state in ('pending','accepted','promoting'))=(intent is not null)
      and (intent is null or (jsonb_typeof(intent)='object' and octet_length(intent::text)<=393216
        and ((intent ? 'prompt')=(first_prompt_id is not null))))`,
    ),
    check(
      "admission_grandfathered_ck",
      sql`grandfathered_at is null or (state='activated' and revision=4 and grant_id is null
      and first_prompt_id is null and decided_by=owner_user_id and decided_at=grandfathered_at)`,
    ),
  ],
);

// ---------------------------------------------------------------- team projects and session audiences (Phase 07.9)
//
// A team project is an `org_units` row of kind `project` (D-01): its direct members are `unit_memberships`, its
// assigned teams are `work_project_teams`, and device repos (`projects`) link to it through `work_project_repos`. A repo
// with no link stays a personal project of its device. Every reference is composite with the organization (FKs bypass
// RLS, 07.4 #169); tenant isolation comes from post-migrate. Who may see what is decided only by the SQL functions in
// post-migrate.sql (`app.work_project_access`, `app.work_session_access`, …), never by reading these rows directly.

/** D-03: the project's default audience for new sessions. An absent row means `project` (on). */
export const workProjectSettings = appSchema.table(
  "work_project_settings",
  {
    organizationId: orgId(),
    unitId: uuid("unit_id").primaryKey(),
    defaultVisibility: text("default_visibility", { enum: ["project", "owner"] })
      .notNull()
      .default("project"),
    updatedBy: uuid("updated_by").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /**
     * Phase 07.13.1.1 (D-08, PD-16; ADR-0047): the project's session naming rule (at most 600 characters), added after
     * the organization's. Editable by `work_project.manage`; untrusted wording data. null = none.
     */
    namingRule: text("naming_rule"),
    /**
     * Phase 07.22 (D-01, D-17; ADR-0058): the project is archived: hidden from lists, no new session and no new folder;
     * existing sessions stay readable and no folder is deleted or unlinked. Set and cleared by a lead or an admin.
     */
    archivedAt: ts("archived_at"),
    archivedBy: uuid("archived_by"),
  },
  (t) => [
    foreignKey({
      name: "work_project_settings_unit_fk",
      columns: [t.organizationId, t.unitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    check("work_project_settings_default_ck", sql`${t.defaultVisibility} in ('project','owner')`),
    check("work_project_settings_naming_rule_ck", sql`char_length(${t.namingRule}) <= 600`),
    check("work_project_settings_archived_ck", sql`${t.archivedBy} is null or ${t.archivedAt} is not null`),
  ],
);

/**
 * D-01, D-02: the teams (or departments, and so their subtrees) assigned to a team project; their members have project
 * access. Unassigning deletes the row (audited by the API); `teams` grants of a team no longer assigned grant nothing.
 */
export const workProjectTeams = appSchema.table(
  "work_project_teams",
  {
    organizationId: orgId(),
    projectUnitId: uuid("project_unit_id").notNull(),
    teamUnitId: uuid("team_unit_id").notNull(),
    assignedBy: uuid("assigned_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectUnitId, t.teamUnitId] }),
    foreignKey({
      name: "work_project_teams_project_fk",
      columns: [t.organizationId, t.projectUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_project_teams_team_fk",
      columns: [t.organizationId, t.teamUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    index("work_project_teams_team_idx").on(t.organizationId, t.teamUnitId),
    check("work_project_teams_not_self_ck", sql`${t.projectUnitId} <> ${t.teamUnitId}`),
  ],
);

/**
 * D-01: a device repo linked to a team project (one team project per repo). The link is the Control Plane's, the repo
 * row stays the device's (`syncProjects`): a removed device or repo takes its link with it, while a project unit with a
 * linked repo cannot be deleted (RESTRICT; the API answers `unit_has_repositories`).
 */
export const workProjectRepos = appSchema.table(
  "work_project_repos",
  {
    organizationId: orgId(),
    projectId: uuid("project_id").primaryKey(),
    deviceId: uuid("device_id").notNull(),
    unitId: uuid("unit_id").notNull(),
    linkedBy: uuid("linked_by").notNull(),
    linkedAt: ts("linked_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "work_project_repos_project_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_project_repos_unit_fk",
      columns: [t.organizationId, t.unitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("restrict"),
    index("work_project_repos_unit_idx").on(t.organizationId, t.unitId),
  ],
);

/**
 * Phase 07.22 (D-04, D-06, D-07, D-08, D-21; ADR-0058): a project a member asked a device to create, the name
 * reservation until the device answers. Its id is the `project.create` device command's id. The team project
 * (`org_units` kind `project`) is created only when the device reports success (D-21): a pending or failed creation
 * leaves no unit. At most one PENDING creation per (organization, parent unit, lower(name)); a failed one frees the
 * name. It stores the clone host only, never a URL (credentials, query), and the device's repo-relative `folder`, never
 * an absolute path (principle 7). A creation is its requester's business: the RESTRICTIVE `requester_only` policy in
 * post-migrate.sql lets a member read and write only their own (user-less jobs, such as the expiry, see all).
 * `unit_id` and `project_id` are set only on a done creation, which goes with the created unit or folder row.
 */
export const workProjectCreations = appSchema.table(
  "work_project_creations",
  {
    id: id(),
    organizationId: orgId(),
    approvalId: uuid("approval_id"),
    cardMessageId: uuid("card_message_id"),
    firstPrompt: text("first_prompt"),
    extraTeamUnitIds: uuid("extra_team_unit_ids").array().notNull().default(sql`'{}'::uuid[]`),
    firstSessionId: uuid("first_session_id"),
    scratchSessionId: uuid("scratch_session_id"),
    requestedBy: uuid("requested_by").notNull(),
    /** The team or department the project is created in; null = a personal project (ADR-0106). */
    parentUnitId: uuid("parent_unit_id"),
    deviceId: uuid("device_id").notNull(),
    name: text("name").notNull(),
    /** The project folder's slug (`folderSlug` grammar); the device may suffix it on collision (`suffixed`). */
    slug: text("slug").notNull(),
    source: text("source", { enum: ["empty", "clone", "folder"] }).notNull(),
    /** The clone URL's host only (null unless `source = 'clone'`). */
    cloneHost: text("clone_host"),
    state: text("state", { enum: ["pending", "done", "failed"] })
      .notNull()
      .default("pending"),
    /** A fixed error code on a failed creation (never free text from the device). */
    errorCode: text("error_code"),
    /** The created team project (done only). */
    unitId: uuid("unit_id"),
    /** The created folder row on the device (done only). */
    projectId: uuid("project_id"),
    /** The repo-relative folder under the device's managed root, `<team>/<slug>` (done only). */
    folder: text("folder"),
    suffixed: boolean("suffixed").notNull().default(false),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    check("work_project_creations_extra_teams_ck", sql`cardinality(${t.extraTeamUnitIds}) <= 5`),
    uniqueIndex("work_project_creations_scratch_uq").on(t.scratchSessionId).where(sql`state='pending'`),
    foreignKey({
      name: "work_project_creations_parent_fk",
      columns: [t.organizationId, t.parentUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_project_creations_device_fk",
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_project_creations_unit_fk",
      columns: [t.organizationId, t.unitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    /** The folder row is on the creation's own device. */
    foreignKey({
      name: "work_project_creations_project_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }).onDelete("cascade"),
    uniqueIndex("work_project_creations_pending_name_uq")
      .on(t.organizationId, t.parentUnitId, sql`lower(${t.name})`)
      .where(sql`state = 'pending'`),
    index("work_project_creations_requester_idx").on(t.organizationId, t.requestedBy, t.state),
    index("work_project_creations_device_idx").on(t.organizationId, t.deviceId, t.state),
    check("work_project_creations_name_ck", sql`char_length(${t.name}) between 1 and 120`),
    check("work_project_creations_slug_ck", sql`${t.slug} ~ '^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$'`),
    check("work_project_creations_source_ck", sql`${t.source} in ('empty','clone','folder')`),
    check(
      "work_project_creations_clone_host_ck",
      sql`(${t.source} = 'clone') = (${t.cloneHost} is not null) and char_length(${t.cloneHost}) <= 253`,
    ),
    check("work_project_creations_state_ck", sql`${t.state} in ('pending','done','failed')`),
    check("work_project_creations_error_code_ck", sql`char_length(${t.errorCode}) <= 40`),
    check(
      "work_project_creations_done_ck",
      sql`${t.state} <> 'done' or ((${t.unitId} is not null or ${t.parentUnitId} is null) and ${t.projectId} is not null)`,
    ),
    check("work_project_creations_failed_ck", sql`${t.state} <> 'failed' or ${t.errorCode} is not null`),
    check(
      "work_project_creations_folder_ck",
      sql`char_length(${t.folder}) <= 200 and left(${t.folder}, 1) not in ('/', '~') and strpos(${t.folder}, '..') = 0`,
    ),
  ],
);

/**
 * D-04: the selected teams (`unit`) or people (`user`) of a `teams` / `people` audience, stored like `ai_chat_grants`:
 * at most one active row per (session, subject); a revoked row keeps the history and frees the slot. Rows grant
 * nothing outside project access (a person who left, a team no longer assigned), although they stay.
 */
export const workSessionGrants = appSchema.table(
  "work_session_grants",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    subjectKind: text("subject_kind", { enum: ["user", "unit"] }).notNull(),
    subjectId: uuid("subject_id").notNull(),
    grantedBy: uuid("granted_by").notNull(),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by"),
  },
  (t) => [
    foreignKey({
      name: "work_session_grants_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    uniqueIndex("work_session_grants_active_uq")
      .on(t.workSessionId, t.subjectKind, t.subjectId)
      .where(sql`revoked_at is null`),
    index("work_session_grants_session_idx")
      .on(t.organizationId, t.workSessionId)
      .where(sql`revoked_at is null`),
    index("work_session_grants_subject_idx")
      .on(t.organizationId, t.subjectKind, t.subjectId)
      .where(sql`revoked_at is null`),
    check("work_session_grants_subject_kind_ck", sql`${t.subjectKind} in ('user','unit')`),
  ],
);

/** A private preference. A new subscription gets a different epoch even if it replaces a revoked row. */
export const workSessionFollows = appSchema.table(
  "work_session_follows",
  {
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    userId: uuid("user_id").notNull(),
    epoch: uuid("epoch").notNull().default(sql`uuidv7()`),
    revision: integer("revision").notNull().default(1),
    startedAt: ts("started_at").notNull().default(sql`clock_timestamp()`),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    unique("launch_follow_epoch_uq").on(t.organizationId, t.workSessionId, t.userId, t.epoch),
    primaryKey({ name: "work_follow_pk", columns: [t.organizationId, t.workSessionId, t.userId] }),
    foreignKey({
      name: "work_follow_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_follow_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    index("work_follow_member_idx").on(t.organizationId, t.userId),
    index("work_follow_live_idx")
      .on(t.organizationId, t.workSessionId, t.userId)
      .where(sql`revoked_at is null`),
    check("work_follow_history_ck", sql`revision > 0 and (revoked_at is null or revoked_at >= started_at)`),
  ],
);

/** A ceiling on an independently authorized principal. Never a membership or a visibility grant. */
export const workSessionParticipants = appSchema.table(
  "work_session_participants",
  {
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    principalKind: text("principal_kind", { enum: ["user", "agent"] }).notNull(),
    principalId: uuid("principal_id").notNull(),
    // Each discriminated subject gets its own composite FK, including on retired revisions.
    memberId: uuid("member_id").generatedAlwaysAs(
      sql`case when principal_kind = 'user' then principal_id end`,
    ),
    agentId: uuid("agent_id").generatedAlwaysAs(
      sql`case when principal_kind = 'agent' then principal_id end`,
    ),
    template: text("template", { enum: ["owner", "collaborator", "reviewer", "viewer"] }).notNull(),
    revision: integer("revision").notNull(),
    assignedBy: uuid("assigned_by").notNull(),
    assignedAt: ts("assigned_at").notNull().default(sql`clock_timestamp()`),
    retiredAt: ts("retired_at"),
  },
  (t) => [
    primaryKey({
      name: "work_participant_pk",
      columns: [t.organizationId, t.workSessionId, t.principalKind, t.principalId, t.revision],
    }),
    foreignKey({
      name: "work_participant_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_participant_member_fk",
      columns: [t.organizationId, t.memberId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "work_participant_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      name: "work_participant_assigner_fk",
      columns: [t.organizationId, t.assignedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    uniqueIndex("work_participant_current_uq")
      .on(t.organizationId, t.workSessionId, t.principalKind, t.principalId)
      .where(sql`retired_at is null`),
    index("work_participant_subject_idx").on(t.organizationId, t.principalKind, t.principalId),
    check("work_participant_subject_ck", sql`principal_kind in ('user', 'agent')`),
    check("work_participant_template_ck", sql`template in ('owner', 'collaborator', 'reviewer', 'viewer')`),
    check(
      "work_participant_history_ck",
      sql`revision > 0 and (retired_at is null or retired_at >= assigned_at)`,
    ),
  ],
);

// PostgreSQL CHECK constraints cannot contain a subquery. Expand the bounded positions so
// every item is checked, including duplicate identities or paths under a different name.
const hostFileRefsCheck = (refs: AnyPgColumn) => {
  const limit = 10;
  const slots = Array.from({ length: limit }, (_, position) => {
    const index = sql.raw(String(position));
    const file = sql`(${refs}->'files'->${index})`;
    const path = sql`(${file}->>'path')`;
    const expiry = sql`(${file}->>'expiresAt')`;
    return sql`(${file} is null or (
      ${file}=jsonb_build_object('path',${path},'identity',${file}->>'identity','expiresAt',${expiry})
      and char_length(${path}) between 1 and 1024
      and ${path} !~ '(^[~/]|(^|/)[.]|//|[ .](/|$)|/$|[[:cntrl:]:]|~[0-9])'
      and strpos(${path},chr(92))=0
      and ${file}->>'identity' ~ '^[a-zA-Z0-9_-]{43}$'
      and ${expiry} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,11})?Z$'
      and pg_input_is_valid(${expiry},'timestamp with time zone')
      and not ((jsonb_path_query_array(${refs},'$.files[*].path')-${index}) ? ${path})
      and not ((jsonb_path_query_array(${refs},'$.files[*].identity')-${index}) ? (${file}->>'identity'))
    ))`;
  });
  return check(
    "work_prompt_host_file_refs_ck",
    sql`(${refs} is null or
    case when jsonb_typeof(${refs}->'files')='array' then
      ${refs}=jsonb_build_object('checkoutGeneration',${refs}->>'checkoutGeneration','files',${refs}->'files')
      and ${refs}->>'checkoutGeneration' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      and jsonb_array_length(${refs}->'files') between 1 and ${sql.raw(String(limit))}
      and octet_length(${refs}::text)<=65536
      and ${sql.join(slots, sql` and `)}
    else false end) is true`,
  );
};

export const workPrompts = appSchema.table(
  "work_prompts",
  {
    id: id(),
    /** ADR-0065. NULL is unknown. Only an eligible original send may be typed. */
    learningInput: text("learning_input", { enum: ["typed", "excluded"] }),
    learningFeedback: text("learning_feedback", { enum: ["correction", "instruction"] }),
    learningSkillVersionId: uuid("learning_skill_version_id"),
    appliedSkillVersionId: uuid("applied_skill_version_id"),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id")
      .notNull()
      .references(() => workSessions.id, { onDelete: "cascade" }),
    authorUserId: uuid("author_user_id").notNull(),
    ...promptOrigin(),
    operationId: uuid("operation_id"),
    executionDeviceId: uuid("execution_device_id"),
    requestedMode: text("requested_mode", { enum: PROMPT_MODES }),
    executionMode: text("execution_mode", { enum: PROMPT_MODES }),
    version: integer("version").notNull().default(1),
    priority: text("priority", { enum: PROMPT_PRIORITIES }).notNull().default("normal"),
    runNext: boolean("run_next").notNull().default(false),
    /** Immutable evidence of a chosen host file. No handle, authority, attachment or file contents. */
    hostFileRefs: jsonb("host_file_refs").$type<{
      checkoutGeneration: string;
      files: SessionFileSelection[];
    }>(),
    body: text("body").notNull(),
    status: text("status", { enum: ["queued", "dispatched", "running", "completed", "failed", "cancelled"] })
      .notNull()
      .default("queued"),
    position: integer("position").notNull(),
    /**
     * The authorized mode this turn was dispatched with (P-04, P-07); null before its first dispatch. A requeue keeps it,
     * so a non-null value on a queued prompt means it was sent before (ADR-0049 § 4: only a first dispatch reopens).
     */
    permissionMode: text("permission_mode", { enum: PERMISSION_MODES }),
    createdAt: createdAt(),
    dispatchedAt: ts("dispatched_at"),
    completedAt: ts("completed_at"),
    /**
     * Phase 07.5 (D-03, APPROVE-03): the bot whose Work Zone proposal this prompt started ("Ana · proposed by @bot");
     * `author_user_id` is the person who started it. Null for every prompt a person wrote; a deleted bot only unlinks.
     */
    proposedByAgentId: uuid("proposed_by_agent_id"),
    /**
     * Phase 07.16 (D-06): the bot that wrote this prompt itself ("@bot for Ana"); `author_user_id` stays its sponsor.
     * Null for every prompt a person wrote; never set together with `proposed_by_agent_id`; a deleted bot only unlinks.
     */
    authorAgentId: uuid("author_agent_id"),
    /** Phase 07.16 (D-08): the prompt carried outside content into the session (shown to people in its history). */
    tainted: boolean("tainted").notNull().default(false),
    /** Phase 07.18 (PD-05, PD-15): how many times a limit moved this prompt to another pool account (at most 3). */
    accountSwitches: integer("account_switches").notNull().default(0),
    /**
     * 07.13.1.1 (D-07, PD-11): set once when the turn's agent renamed its session; the API claims it with a conditional
     * update, so one rename per turn.
     */
    titleRenamedAt: ts("title_renamed_at"),
    /**
     * 07.13.1.1.4 (D-01, D-03, ADR-0051): the in-flight prompt of the same session this one was steered into; set with
     * `dispatched` by the steer route, kept when the device confirms the join (`prompt.steered`), cleared when it starts
     * as its own turn or goes back to the queue. Written only by the API; no FK (removed with the session's prompts).
     */
    steeredInto: uuid("steered_into"),
    /** ADR-0158: the session whose agent wrote this text (a parent's task, a child's result); null = not relayed. */
    sourceSessionId: uuid("source_session_id"),
    /** The dispatch decision, replaced only when the arbiter genuinely dispatches another attempt. */
    executionGrant: jsonb("execution_grant").$type<{
      id: string;
      organizationId: string;
      promptId: string;
      sessionId: string;
      deviceId: string;
      ownerId: string;
      payerId: string;
      actorId: string;
      model: string;
      runtime: "claude-code" | "codex";
      authority: "proxy" | "direct";
      precision: "aggregate" | "partial" | null;
    }>(),
    /**
     * ADR-0178: why this prompt could not finish and how it goes on. In flight: what the model proxy (or the device's
     * limit report) just refused it for, read when the device says the turn failed. Queued: the prompt waits, and is sent
     * again from `retryAt` on. `continues` = its text already reached the runtime, so only the continuation is sent.
     *
     * ADR-0200, `restart`: the process that ran it is gone. `lost` = that is what cut it last, `cuts` = when, `fresh` =
     * the new process does not know the conversation, `free` = a person said to go on now, whatever else runs there,
     * `ran` = the device reported its end as an error, so the end of its process may be what cut it, `stopped` = the
     * platform asked the device to stop it. ADR-0210: `unsure` = the device never said that it began, so the runtime gets
     * the request again and is told so.
     */
    pause: jsonb("pause").$type<{
      reason: "usage" | "account" | "access" | "restart" | null;
      until: string | null;
      retryAt: string | null;
      count: number;
      continues: boolean;
      lost?: boolean;
      cuts?: string[];
      fresh?: boolean;
      free?: boolean;
      ran?: boolean;
      stopped?: boolean;
      unsure?: boolean;
    }>(),
  },
  (t) => [
    foreignKey({
      name: "work_prompts_learning_version_fk",
      columns: [t.organizationId, t.learningSkillVersionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.id],
    }),
    foreignKey({
      name: "work_prompts_applied_version_fk",
      columns: [t.organizationId, t.appliedSkillVersionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.id],
    }),
    check(
      "work_prompts_applied_ck",
      sql`${t.appliedSkillVersionId} is null or (${t.learningSkillVersionId} is not null and ${t.learningSkillVersionId}=${t.appliedSkillVersionId})`,
    ),
    check(
      "work_prompts_learning_ck",
      sql`(${t.learningInput} is null or ${t.learningInput} in ('typed','excluded')) and ((${t.learningFeedback} is null and ${t.learningSkillVersionId} is null) or (${t.learningInput} is not distinct from 'typed' and ${t.learningFeedback} is not null and ${t.learningFeedback} in ('correction','instruction') and ${t.learningSkillVersionId} is not null))`,
    ),
    unique("work_prompts_org_id_uq").on(t.organizationId, t.id),
    unique("work_prompt_session_id_uq").on(t.organizationId, t.workSessionId, t.id),
    foreignKey({
      name: "work_prompt_execution_fk",
      columns: [t.organizationId, t.workSessionId, t.executionDeviceId],
      foreignColumns: [workSessions.organizationId, workSessions.id, workSessions.deviceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_prompt_origin_fk",
      columns: [t.organizationId, t.originDeviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }),
    hostFileRefsCheck(t.hostFileRefs),
    check("work_prompt_version_ck", sql`version >= 1`),
    check("work_prompt_priority_ck", sql`priority in ('low','normal','high')`),
    check(
      "work_prompt_delivery_ck",
      sql`(requested_mode is null or requested_mode in ('queue','steer','interrupt')) and (execution_mode is null or execution_mode in ('queue','steer','interrupt'))`,
    ),
    check(
      "work_prompt_identity_ck",
      sql`(operation_id is null and origin_source='unknown' and client_kind is null and execution_device_id is null and requested_mode is null)
      or (operation_id is not null and requested_mode is not null and execution_device_id is not null and client_kind is not null
      and ((origin_source='verified_device' and client_kind='desktop' and origin_device_id is not null)
       or (origin_device_id is null and ((origin_source='unpaired' and client_kind='desktop') or
         (origin_source in ('web','mobile','agent','system') and client_kind=origin_source)))))`,
    ),
    uniqueIndex("work_prompt_run_next_uq")
      .on(t.organizationId, t.workSessionId)
      .where(sql`status='queued' and run_next`),
    index("work_prompt_waiting_idx")
      .on(t.organizationId, t.workSessionId, t.priority, t.position, t.createdAt, t.id)
      .where(sql`status='queued'`),
    index("work_prompts_paused_idx")
      .on(t.organizationId, t.workSessionId)
      .where(sql`status='queued' and pause is not null`),
    check(
      "work_prompts_pause_ck",
      sql`pause is null or (jsonb_typeof(pause)='object' and jsonb_typeof(pause->'count')='number' and jsonb_typeof(pause->'continues')='boolean' and coalesce(pause->>'reason','usage') in ('usage','account','access','restart')) is true`,
    ),
    index("work_prompts_session_idx").on(t.organizationId, t.workSessionId, t.position),
    check("work_prompts_account_switches_ck", sql`${t.accountSwitches} between 0 and 3`),
    modeCheck("work_prompts_permission_mode_ck", t.permissionMode),
    // Composite with the organization (FKs bypass RLS). The migration narrows the action to
    // `SET NULL ("proposed_by_agent_id")` (PostgreSQL 15+; drizzle 1.0.0-rc.4 has no builder for the column list), so a
    // deleted bot never nulls `organization_id`.
    foreignKey({
      name: "work_prompts_proposed_by_agent_fk",
      columns: [t.organizationId, t.proposedByAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("set null"),
    index("work_prompts_proposed_by_idx")
      .on(t.organizationId, t.proposedByAgentId)
      .where(sql`proposed_by_agent_id is not null`),
    // Phase 07.16: narrowed to `SET NULL ("author_agent_id")` in the migration, as the proposer key above.
    foreignKey({
      name: "work_prompts_author_agent_fk",
      columns: [t.organizationId, t.authorAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("set null"),
    index("work_prompts_author_agent_idx")
      .on(t.organizationId, t.authorAgentId)
      .where(sql`author_agent_id is not null`),
    check("work_prompts_agent_author_ck", sql`${t.authorAgentId} is null or ${t.proposedByAgentId} is null`),
  ],
);

/** A successful operation is immutable. Compare the keyed fingerprint after a fresh permission decision. */
export const workPromptOperations = appSchema.table(
  "work_prompt_operations",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    actorKind: text("actor_kind", { enum: ["user", "agent"] }).notNull(),
    actorId: uuid("actor_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    verb: text("verb").notNull(),
    targetId: uuid("target_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    workSessionId: uuid("work_session_id").notNull(),
    promptId: uuid("prompt_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({
      name: "work_prompt_operations_pk",
      columns: [t.organizationId, t.userId, t.actorKind, t.actorId, t.operationId],
    }),
    foreignKey({
      name: "work_operation_prompt_fk",
      columns: [t.organizationId, t.workSessionId, t.promptId],
      foreignColumns: [workPrompts.organizationId, workPrompts.workSessionId, workPrompts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_operation_requester_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    index("work_operation_prompt_idx").on(t.organizationId, t.workSessionId, t.promptId),
    check("work_operation_actor_ck", sql`(actor_kind='user' and actor_id=user_id) or actor_kind='agent'`),
    check(
      "work_operation_action_ck",
      sql`verb in ('submit','start','edit','cancel','move','reorder','priority','run_next','steer','interrupt') and fingerprint ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);

/** Only the session audience may read the previous version. Keep text out of operation receipts. */
export const workPromptRevisions = appSchema.table(
  "work_prompt_revisions",
  {
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    promptId: uuid("prompt_id").notNull(),
    version: integer("version").notNull(),
    queueRevision: integer("queue_revision").notNull(),
    actorUserId: uuid("actor_user_id").notNull(),
    body: text("body").notNull(),
    priority: text("priority", { enum: PROMPT_PRIORITIES }).notNull(),
    position: integer("position").notNull(),
    runNext: boolean("run_next").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({
      name: "work_prompt_revisions_pk",
      columns: [t.organizationId, t.workSessionId, t.promptId, t.version],
    }),
    foreignKey({
      name: "work_revision_prompt_fk",
      columns: [t.organizationId, t.workSessionId, t.promptId],
      foreignColumns: [workPrompts.organizationId, workPrompts.workSessionId, workPrompts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_revision_actor_fk",
      columns: [t.organizationId, t.actorUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check(
      "work_revision_ck",
      sql`version>=1 and queue_revision>=1 and priority in ('low','normal','high') and length(body) between 1 and 50000`,
    ),
  ],
);

export const workApprovals = appSchema.table(
  "work_approvals",
  {
    // A historical approval has no evidenced attempt and cannot back a reusable allowance.
    attemptId: uuid("attempt_id"),
    deviceId: uuid("device_id"),
    deviceGeneration: integer("device_generation"),
    tool: text("tool"),
    deadline: ts("deadline"),
    decisionCommandId: uuid("decision_command_id"),
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id")
      .notNull()
      .references(() => workSessions.id, { onDelete: "cascade" }),
    promptId: uuid("prompt_id"),
    request: jsonb("request").$type<{ tool: string; summary: string; paths: string[] }>().notNull(),
    status: text("status", { enum: ["pending", "approved", "denied", "expired"] })
      .notNull()
      .default("pending"),
    decidedBy: uuid("decided_by"),
    decision: text("decision", { enum: ["once", "session", "deny", "expired"] }),
    comment: text("comment"),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    index("work_approvals_session_idx").on(t.organizationId, t.workSessionId),
    unique("work_approval_identity_uq").on(
      t.organizationId,
      t.workSessionId,
      t.deviceId,
      t.deviceGeneration,
      t.id,
    ),
    foreignKey({
      name: "work_approval_device_fk",
      columns: [t.organizationId, t.workSessionId, t.deviceId],
      foreignColumns: [workSessions.organizationId, workSessions.id, workSessions.deviceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_approval_command_fk",
      columns: [t.organizationId, t.workSessionId, t.deviceId, t.decisionCommandId],
      foreignColumns: [
        deviceCommands.organizationId,
        deviceCommands.workSessionId,
        deviceCommands.deviceId,
        deviceCommands.id,
      ],
    }),
    uniqueIndex("work_approval_command_uq")
      .on(t.organizationId, t.decisionCommandId)
      .where(sql`decision_command_id is not null`),
    index("work_approval_deadline_idx")
      .on(t.organizationId, t.deadline, t.id)
      .where(sql`status='pending' and deadline is not null`),
    check(
      "work_approval_attempt_ck",
      sql`(attempt_id is null and device_id is null and device_generation is null and tool is null and deadline is null and decision_command_id is null)
      or (attempt_id is not null and prompt_id is not null and device_id is not null and device_generation is not null and device_generation>=0 and tool is not null and length(tool) between 1 and 512 and deadline is not null)`,
    ),
  ],
);

// ---------------------------------------------------------------- bot Work Zone orchestration (Phase 07.16)
//
// A bot with a Work Zone profile starts and drives sessions for its sponsor on one consented device. Bots without a
// profile behave exactly as before (D-16). Every reference is composite with the organization (FKs bypass RLS, 07.4
// #169); tenant isolation comes from post-migrate, `bot_work_sessions` also follows its session's audience there. No
// column holds prompt text, output, a title or a path (ids, flags, limits and counters only).

/**
 * D-01, D-02, D-15, PD-22: a bot's Work Zone profile, at most one per bot. The sponsor is the member the bot works for
 * (`work_sessions.created_by` of what it starts); the device is the one machine it may use. Allowed lists empty = every
 * value the runtime reports within the member's own controls. The limits are per bot; the org cap is
 * `work_zone_policies.bot_sessions_max`. `act_on_outside_content` is the sponsor's explicit opt-in (D-07), with who set it.
 */
export const botWorkZoneProfiles = appSchema.table(
  "bot_work_zone_profiles",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    sponsorUserId: uuid("sponsor_user_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    runtime: text("runtime", { enum: ["claude-code", "codex"] }).notNull(),
    defaultModel: text("default_model"),
    allowedModels: text("allowed_models").array().notNull().default(sql`'{}'::text[]`),
    defaultEffort: text("default_effort"),
    allowedEfforts: text("allowed_efforts").array().notNull().default(sql`'{}'::text[]`),
    defaultContextWindow: text("default_context_window"),
    allowedContextWindows: text("allowed_context_windows").array().notNull().default(sql`'{}'::text[]`),
    fastMode: text("fast_mode", { enum: ["off", "allowed", "on"] })
      .notNull()
      .default("off"),
    defaultMode: text("default_mode", { enum: PERMISSION_MODES }).notNull().default("default"),
    maxMode: text("max_mode", { enum: PERMISSION_MODES }).notNull().default("default"),
    worktree: boolean("worktree").notNull().default(true),
    maxConcurrent: smallint("max_concurrent").notNull().default(2),
    promptsPerHour: smallint("prompts_per_hour").notNull().default(30),
    wakesPerSessionDay: smallint("wakes_per_session_day").notNull().default(20),
    /**
     * Phase 07.17.1.1 (D-07): this bot's largest file, 1 MiB … 1 GiB; null = the organization's value. The lowest of
     * the bot's, the organization's and the server's applies.
     */
    fileMaxBytes: bigint("file_max_bytes", { mode: "number" }),
    actOnOutsideContent: boolean("act_on_outside_content").notNull().default(false),
    actOnOutsideContentBy: uuid("act_on_outside_content_by"),
    actOnOutsideContentAt: ts("act_on_outside_content_at"),
    enabled: boolean("enabled").notNull().default(true),
    updatedBy: uuid("updated_by").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("bot_work_zone_profiles_agent_uq").on(t.organizationId, t.agentId),
    /** Target of the bot session's profile key. */
    unique("bot_work_zone_profiles_org_id_uq").on(t.organizationId, t.id),
    /** Target of the profile projects' key: pins every allowed project to the profile's device. */
    unique("bot_work_zone_profiles_org_id_device_uq").on(t.organizationId, t.id, t.deviceId),
    foreignKey({
      name: "bot_work_zone_profiles_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_work_zone_profiles_device_fk",
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete("cascade"),
    index("bot_work_zone_profiles_device_idx").on(t.organizationId, t.deviceId),
    check("bot_work_zone_profiles_runtime_ck", sql`${t.runtime} in ('claude-code','codex')`),
    check("bot_work_zone_profiles_fast_mode_ck", sql`${t.fastMode} in ('off','allowed','on')`),
    modeCheck("bot_work_zone_profiles_default_mode_ck", t.defaultMode),
    modeCheck("bot_work_zone_profiles_max_mode_ck", t.maxMode),
    check("bot_work_zone_profiles_max_concurrent_ck", sql`${t.maxConcurrent} between 1 and 10`),
    check("bot_work_zone_profiles_prompts_per_hour_ck", sql`${t.promptsPerHour} between 1 and 120`),
    check("bot_work_zone_profiles_wakes_per_session_day_ck", sql`${t.wakesPerSessionDay} between 0 and 100`),
    check(
      "bot_work_zone_profiles_file_max_bytes_ck",
      sql`${t.fileMaxBytes} is null or ${t.fileMaxBytes} between 1048576 and 1073741824`,
    ),
  ],
);

/**
 * D-01: the projects (device repos) a profile may open. Both keys carry the profile's device, so a repo of another
 * device is unrepresentable; a removed repo, device or profile takes its rows with it. At most 50 per profile (API).
 */
export const botWorkZoneProfileProjects = appSchema.table(
  "bot_work_zone_profile_projects",
  {
    organizationId: orgId(),
    profileId: uuid("profile_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    projectId: uuid("project_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.profileId, t.projectId] }),
    foreignKey({
      name: "bot_work_zone_profile_projects_profile_fk",
      columns: [t.organizationId, t.profileId, t.deviceId],
      foreignColumns: [
        botWorkZoneProfiles.organizationId,
        botWorkZoneProfiles.id,
        botWorkZoneProfiles.deviceId,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_work_zone_profile_projects_project_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }).onDelete("cascade"),
    index("bot_work_zone_profile_projects_project_idx").on(t.organizationId, t.projectId),
  ],
);

/**
 * D-03, D-04: the device owner's consent that a bot may run sessions on the device, and whether it may use Full access
 * there. Soft revocation like `device_grants`: revoking sets `revoked_at`, so at most one live consent per (device, bot)
 * and the history stays.
 */
export const deviceBotConsents = appSchema.table(
  "device_bot_consents",
  {
    id: id(),
    organizationId: orgId(),
    deviceId: uuid("device_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    allowFullAccess: boolean("allow_full_access").notNull().default(false),
    grantedBy: uuid("granted_by").notNull(),
    grantedAt: ts("granted_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by"),
  },
  (t) => [
    foreignKey({
      name: "device_bot_consents_device_fk",
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "device_bot_consents_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    uniqueIndex("device_bot_consents_live_uq")
      .on(t.organizationId, t.deviceId, t.agentId)
      .where(sql`revoked_at is null`),
    index("device_bot_consents_agent_idx").on(t.organizationId, t.agentId).where(sql`revoked_at is null`),
  ],
);

/**
 * D-05, D-09, D-10, D-17: the bot side of a bot-started session, kept off the hot `work_sessions` row and its DTO. Where
 * it was asked for (the origin conversation, thread, message and turn: the card and the back link), who asked
 * (`requester_user_id`) and for whom it runs (`sponsor_user_id`), the live card, and the wake state (pending flag, the
 * day's budget, the last status and prompt a wake was sent for). Follows its session's audience (post-migrate backstop).
 * A deleted profile only unlinks; a deleted bot, session or origin conversation removes the row.
 */
export const botWorkSessions = appSchema.table(
  "bot_work_sessions",
  {
    workSessionId: uuid("work_session_id").primaryKey(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    profileId: uuid("profile_id"),
    sponsorUserId: uuid("sponsor_user_id").notNull(),
    requesterUserId: uuid("requester_user_id").notNull(),
    originConversationId: uuid("origin_conversation_id").notNull(),
    originThreadRootId: uuid("origin_thread_root_id"),
    originMessageId: uuid("origin_message_id").notNull(),
    originEventId: uuid("origin_event_id").notNull(),
    cardMessageId: uuid("card_message_id"),
    wakePending: boolean("wake_pending").notNull().default(false),
    wakesDay: date("wakes_day", { mode: "string" }),
    wakesUsed: smallint("wakes_used").notNull().default(0),
    lastWokenStatus: text("last_woken_status"),
    lastWokenPromptId: uuid("last_woken_prompt_id"),
    stoppedByAgent: boolean("stopped_by_agent").notNull().default(false),
    createdAt: createdAt(),
    /**
     * Phase 07.17.1.1.2 (D-03, PD-05; ADR-0042): the long task that started this session, so its end can wake the task
     * (`waitFor: { workSessionId }`). Null for a session started outside a task; no foreign key, like
     * `agent_turns.task_id`.
     */
    taskId: uuid("task_id"),
  },
  (t) => [
    foreignKey({
      name: "bot_work_sessions_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_work_sessions_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    // Narrowed to `SET NULL ("profile_id")` in the migration (no drizzle builder for the column list).
    foreignKey({
      name: "bot_work_sessions_profile_fk",
      columns: [t.organizationId, t.profileId],
      foreignColumns: [botWorkZoneProfiles.organizationId, botWorkZoneProfiles.id],
    }).onDelete("set null"),
    foreignKey({
      name: "bot_work_sessions_origin_conversation_fk",
      columns: [t.organizationId, t.originConversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    index("bot_work_sessions_agent_idx").on(t.organizationId, t.agentId),
    index("bot_work_sessions_task_idx").on(t.organizationId, t.taskId).where(sql`task_id is not null`),
    check("bot_work_sessions_wakes_used_ck", sql`${t.wakesUsed} >= 0`),
  ],
);

/**
 * Phase 07.17.1.1 (D-05, D-06, D-08; ADR-0041): one row per file transfer the API enqueued between a bot and a session it
 * started, either way (`to_device` = an attachment written into the session's tree, `from_device` = a session file
 * stored as a new attachment of the turn). The id IS the device command's id (no default: the API sets it), which the
 * daemon's one `GET` / `PUT /runtime/files/<id>` names. Every row counts as one unit of the bot's hourly prompt budget,
 * whatever its outcome (`app.bot_work_session_load`), and (event, direction) bounds the moves per turn. `attachment_id`
 * is the source attachment of an upload, or the pre-allocated id of a download's attachment. No column ever holds a
 * path, a file name or content (only `path_length`, P1): the path travels only in the command's own payload. Deleting the
 * session deletes its rows; tenant isolation comes from post-migrate.
 */
export const botWorkSessionFiles = appSchema.table(
  "bot_work_session_files",
  {
    id: uuid("id").primaryKey(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    /** The bot that asked for the move; null for a person's prompt file (ADR-0045, `work_prompt_id` set). */
    agentId: uuid("agent_id"),
    /** The bot turn that asked for the move; null for a person's prompt file (ADR-0045). */
    eventId: uuid("event_id"),
    /**
     * ADR-0045: the Work Zone prompt this file is copied in for (the transfer is listed in that prompt command's
     * `files`); null for a bot's move. Exactly one of the two owners is set (`bot_work_session_files_owner_ck`).
     */
    workPromptId: uuid("work_prompt_id"),
    deviceId: uuid("device_id").notNull(),
    /** The turn's conversation (the session's origin conversation, PD-14). */
    conversationId: uuid("conversation_id").notNull(),
    direction: text("direction", { enum: ["to_device", "from_device"] }).notNull(),
    attachmentId: uuid("attachment_id").notNull(),
    /** The limit that applied when the move was enqueued, and whose limit it was. */
    maxBytes: bigint("max_bytes", { mode: "number" }).notNull(),
    limitSource: text("limit_source", { enum: ["bot", "organization", "server"] }).notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    /** Lowercase hex sha256 of the bytes moved, once known. */
    sha256: text("sha256"),
    /** The length of the repo-relative path in characters; the path itself is never stored here. */
    pathLength: smallint("path_length").notNull(),
    status: text("status", { enum: ["pending", "streaming", "streamed", "done", "failed"] })
      .notNull()
      .default("pending"),
    /** A `SessionFileFailure` code (or `timeout`) of a failed move; never a path or file content. */
    failure: text("failure"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    completedAt: ts("completed_at"),
  },
  (t) => [
    foreignKey({
      name: "bot_work_session_files_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    index("bot_work_session_files_agent_idx").on(t.organizationId, t.agentId, t.createdAt),
    index("bot_work_session_files_turn_idx").on(t.organizationId, t.eventId, t.direction),
    index("bot_work_session_files_prompt_idx").on(t.organizationId, t.workPromptId),
    check(
      "bot_work_session_files_owner_ck",
      sql`(${t.workPromptId} is null and ${t.agentId} is not null and ${t.eventId} is not null) or (${t.workPromptId} is not null and ${t.agentId} is null and ${t.eventId} is null)`,
    ),
    check("bot_work_session_files_direction_ck", sql`${t.direction} in ('to_device','from_device')`),
    check(
      "bot_work_session_files_status_ck",
      sql`${t.status} in ('pending','streaming','streamed','done','failed')`,
    ),
    check("bot_work_session_files_limit_source_ck", sql`${t.limitSource} in ('bot','organization','server')`),
    check("bot_work_session_files_sha256_ck", sql`${t.sha256} is null or ${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check(
      "bot_work_session_files_sizes_ck",
      sql`${t.maxBytes} > 0 and (${t.sizeBytes} is null or ${t.sizeBytes} >= 0) and ${t.pathLength} between 1 and 1024`,
    ),
  ],
);

/**
 * Server → device command queue (Device Link). At-least-once: every command not yet acked is redelivered,
 * in order, when the device reconnects; the daemon treats a repeated id as done.
 */
export const deviceCommands = appSchema.table(
  "device_commands",
  {
    id: id(),
    organizationId: orgId(),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    workSessionId: uuid("work_session_id").references(() => workSessions.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: [
        "session.start",
        "prompt",
        "interrupt",
        "approval.resolve",
        "session.stop",
        "diff.request",
        "session.configure",
        "session.title",
        "runtime.update",
        // 07.17.1.1 (D-04): type-level only, like the kinds above (the column has no check constraint).
        "session.file.write",
        "session.file.read",
        "session.artifact.publish",
        // 07.18 (D-02, PD-10): Codex slot sign-in and sign-out; type-level only, as above.
        "account.login",
        "account.logout",
        // 07.22 (D-07): device-level project folder creation; type-level only, as above.
        "project.create",
        // ADR-0128: the folders on the owner's computer; the row holds a reference, never a name.
        "folders.list",
        "scratch.create",
        "scratch.convert",
        "scratch.delete",
        "folder.command",
      ],
    }).notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status", { enum: ["pending", "sent", "acked", "failed"] })
      .notNull()
      .default("pending"),
    error: text("error"),
    createdAt: createdAt(),
    sentAt: ts("sent_at"),
    ackedAt: ts("acked_at"),
  },
  (t) => [
    index("device_commands_device_status_idx").on(t.organizationId, t.deviceId, t.status, t.createdAt),
    unique("device_commands_scope_uq").on(t.organizationId, t.workSessionId, t.deviceId, t.id),
  ],
);

/** One authenticated stop can fence multiple allowances, or a legacy runtime with no recorded allowance. */
export const workSessionRetirements = appSchema.table(
  "work_session_retirements",
  {
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    deviceGeneration: integer("device_generation").notNull(),
    commandId: uuid("command_id").notNull(),
    createdAt: createdAt(),
    confirmedAt: ts("confirmed_at"),
  },
  (t) => [
    primaryKey({
      name: "work_retirement_pk",
      columns: [t.organizationId, t.workSessionId, t.deviceId, t.deviceGeneration, t.commandId],
    }),
    unique("work_retirement_command_uq").on(t.organizationId, t.commandId),
    foreignKey({
      name: "work_retirement_host_fk",
      columns: [t.organizationId, t.workSessionId, t.deviceId],
      foreignColumns: [workSessions.organizationId, workSessions.id, workSessions.deviceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_retirement_command_fk",
      columns: [t.organizationId, t.workSessionId, t.deviceId, t.commandId],
      foreignColumns: [
        deviceCommands.organizationId,
        deviceCommands.workSessionId,
        deviceCommands.deviceId,
        deviceCommands.id,
      ],
    }).onDelete("cascade"),
    check("work_retirement_generation_ck", sql`device_generation>0`),
    uniqueIndex("work_retirement_pending_uq")
      .on(t.organizationId, t.workSessionId, t.deviceId, t.deviceGeneration)
      .where(sql`confirmed_at is null`),
  ],
);

export const workSessionAllowances = appSchema.table(
  "work_session_allowances",
  {
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    deviceGeneration: integer("device_generation").notNull(),
    approvalId: uuid("approval_id").notNull(),
    grantedBy: uuid("granted_by").notNull(),
    tool: text("tool").notNull(),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by"),
    retirementCommandId: uuid("retirement_command_id"),
  },
  (t) => [
    primaryKey({ name: "work_allowance_pk", columns: [t.organizationId, t.approvalId] }),
    foreignKey({
      name: "work_allowance_source_fk",
      columns: [t.organizationId, t.workSessionId, t.deviceId, t.deviceGeneration, t.approvalId],
      foreignColumns: [
        workApprovals.organizationId,
        workApprovals.workSessionId,
        workApprovals.deviceId,
        workApprovals.deviceGeneration,
        workApprovals.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_allowance_actor_fk",
      columns: [t.organizationId, t.grantedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "work_allowance_revoker_fk",
      columns: [t.organizationId, t.revokedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "work_allowance_retirement_fk",
      columns: [t.organizationId, t.workSessionId, t.deviceId, t.deviceGeneration, t.retirementCommandId],
      foreignColumns: [
        workSessionRetirements.organizationId,
        workSessionRetirements.workSessionId,
        workSessionRetirements.deviceId,
        workSessionRetirements.deviceGeneration,
        workSessionRetirements.commandId,
      ],
    }),
    check(
      "work_allowance_revocation_ck",
      sql`(revoked_at is null and revoked_by is null and retirement_command_id is null) or (revoked_at is not null and retirement_command_id is not null)`,
    ),
    index("work_allowance_live_idx")
      .on(t.organizationId, t.workSessionId, t.tool)
      .where(sql`revoked_at is null`),
  ],
);

/**
 * Runtime CLI update history (Phase 07.11, D-06, PD-04): one row per "Update now" request and per run a device
 * reports. "Update now" inserts a `requested` row (`command_id`, `requested_by`); the device's `started` frame carrying
 * that command id adopts it (`run_id`); runs without a command id insert their own row; replays are idempotent by
 * `run_id`. Rows are written only by the device module. No column ever holds a host path (principle 7).
 */
export const deviceRuntimeUpdates = appSchema.table(
  "device_runtime_updates",
  {
    id: id(),
    organizationId: orgId(),
    deviceId: uuid("device_id").notNull(),
    /** The maintenance target: a CLI the daemon drives, or the OCW runtime itself (07.17.1, ADR-0040). */
    runtime: text("runtime", { enum: ["claude-code", "codex", "ocw-runtime"] }).notNull(),
    /** Device-generated run id; null while only requested. */
    runId: uuid("run_id"),
    /** The `runtime.update` command of an "Update now" request. */
    commandId: uuid("command_id"),
    trigger: text("trigger", { enum: ["automatic", "manual", "local"] }).notNull(),
    requestedBy: uuid("requested_by"),
    state: text("state", {
      enum: [
        "requested",
        "started",
        "succeeded",
        "unchanged",
        "failed",
        "skipped_broken",
        "refused",
        "expired",
      ],
    }).notNull(),
    fromVersion: text("from_version"),
    toVersion: text("to_version"),
    candidate: text("candidate"),
    method: text("method"),
    /** 07.17.1: the 12-hex build an `ocw-runtime` run started from (never a full sha256); null for CLI runs. */
    fromBuild: text("from_build"),
    /** 07.17.1: the 12-hex build an `ocw-runtime` run targets (the build the workspace serves); null for CLI runs. */
    toBuild: text("to_build"),
    output: text("output"),
    error: text("error"),
    requestedAt: ts("requested_at"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "device_runtime_updates_device_fk",
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete("cascade"),
    unique("device_runtime_updates_run_uq").on(t.organizationId, t.deviceId, t.runId),
    /** One pending "Update now" per device and runtime (T-07.11-02-03). */
    uniqueIndex("device_runtime_updates_requested_uq")
      .on(t.organizationId, t.deviceId, t.runtime)
      .where(sql`state = 'requested'`),
    index("device_runtime_updates_device_idx").on(t.organizationId, t.deviceId, t.createdAt),
    check("device_runtime_updates_runtime_ck", sql`${t.runtime} in ('claude-code','codex','ocw-runtime')`),
    check(
      "device_runtime_updates_build_ck",
      sql`(${t.fromBuild} is null or ${t.fromBuild} ~ '^[0-9a-f]{12}$') and (${t.toBuild} is null or ${t.toBuild} ~ '^[0-9a-f]{12}$')`,
    ),
    check("device_runtime_updates_trigger_ck", sql`${t.trigger} in ('automatic','manual','local')`),
    check(
      "device_runtime_updates_state_ck",
      sql`${t.state} in ('requested','started','succeeded','unchanged','failed','skipped_broken','refused','expired')`,
    ),
    check(
      "device_runtime_updates_output_len_ck",
      sql`${t.output} is null or char_length(${t.output}) <= 4096`,
    ),
    check("device_runtime_updates_error_len_ck", sql`${t.error} is null or char_length(${t.error}) <= 500`),
  ],
);

// ---------------------------------------------------------------- direct AI chat (Phase 5)

/**
 * One row per AI chat (1:1 with an `ai_chat` conversation: private, exactly one `conversation_members` row with
 * role `owner`). Title and archive state live on the conversation (`name`, `archived_at`).
 */
export const aiChats = appSchema.table(
  "ai_chats",
  {
    conversationId: uuid("conversation_id")
      .primaryKey()
      .references(() => conversations.id, { onDelete: "cascade" }),
    organizationId: orgId(),
    ownerUserId: uuid("owner_user_id").notNull(),
    /** ADR-0014 semantics: `user` (renamed), `heuristic` (first words), `auto` (model-generated). */
    titleSource: text("title_source", { enum: ["user", "heuristic", "auto"] })
      .notNull()
      .default("heuristic"),
    instructions: text("instructions").notNull().default(""),
    usePersonalInstructions: boolean("use_personal_instructions").notNull().default(true),
    tools: jsonb("tools").$type<{ web: boolean }>().notNull().default({ web: false }),
    /** The `ModelRef` of the last turn. */
    lastModel: jsonb("last_model").$type<{ backend: string; provider: string; modelId: string }>(),
    lastActivityAt: ts("last_activity_at").notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("ai_chats_owner_activity_idx").on(t.organizationId, t.ownerUserId, t.lastActivityAt),
    check("ai_chats_title_source_check", sql`${t.titleSource} in ('user','heuristic','auto')`),
    check("ai_chats_instructions_len_check", sql`char_length(${t.instructions}) <= 8000`),
  ],
);

// ---------------------------------------------------------------- agent chats (Phase 07.23)

/**
 * Phase 07.23 (D-02 … D-05, D-13 … D-15; ADR-0059): one row per chat a person has with one of their personal agents,
 * keyed by its conversation. Many per (agent, owner), each its own OpenClaw session, all sharing the agent's memory and
 * tools. The conversation is an `agent_chat`, except the agent's first chat: its existing DM stays `kind = 'dm'` with its
 * `dm_key` (D-02: the DM is not migrated) and gets its row here by the migration's backfill, so the list, pin, rename
 * and archive work on it like on any other chat. RLS: `tenant_isolation` plus the RESTRICTIVE `agent_chats_owner_backstop`
 * (only the owner, or a user-less transaction such as the cell or a job; admins get no read path). Membership is fixed
 * to the owner and the agent by the `agent_chat_members_guard` trigger (post-migrate.sql).
 */
export const agentChats = appSchema.table(
  "agent_chats",
  {
    conversationId: uuid("conversation_id").primaryKey(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    /** 1-80 characters (`AGENT_CHAT_TITLE_MAX`). */
    title: text("title").notNull(),
    /**
     * D-04: `pending` = a person-started chat waiting for its first exchange; `auto` = the titler or its fallback (and
     * the backfilled first chat); `agent` = the bot or an automation named it; `user` = the owner renamed it, which no
     * automatic title ever overwrites.
     */
    titleSource: text("title_source", { enum: ["pending", "auto", "agent", "user"] }).notNull(),
    /** D-04: a key of the closed emoji list (`AGENT_CHAT_EMOJI`, enforced by the API); the database keeps the shape. */
    emoji: text("emoji").notNull(),
    /**
     * How the chat started: `human` (the owner's "New chat"), `dm` (the backfilled first chat), `chat_open` (the agent
     * opened it, `ocw_chat_open`, D-03), `automation` ("A new chat each run", D-15). Phase 07.26 (D-52): `import` (the
     * chat an import from another assistant opened for its review; its ref is the import). ADR-0151: `person` (the
     * standing chat about one colleague; its ref is their user id).
     */
    originKind: text("origin_kind", {
      enum: ["human", "dm", "chat_open", "automation", "import", "person"],
    }).notNull(),
    /**
     * The opening turn's event id for `chat_open`, the automation id for `automation`, the import id
     * (`assistant_imports.id`) for `import`; a plain ledger id.
     */
    originRef: uuid("origin_ref"),
    /** D-03: the idempotency key of a bot-opened chat (`<eventId>:<key>`), unique per agent; null otherwise. */
    openKey: text("open_key"),
    /** D-14: the opening turn had read outside content, so the chat starts tainted. */
    tainted: boolean("tainted").notNull().default(false),
    /**
     * ADR-0156: the chat still carries the rule-based title because no model could be asked. When to ask again; null =
     * nothing to do. `title_attempts` counts the calls a model did answer (or failed), so a bad answer is never bought
     * again and again.
     */
    titleRetryAt: ts("title_retry_at"),
    titleAttempts: smallint("title_attempts").notNull().default(0),
    /** D-05: the owner's archive. Never `conversations.archived_at`, which is the system's lock on posting. */
    archivedAt: ts("archived_at"),
    /** The newest message time, for the date groups and the order of the list. */
    lastActivityAt: ts("last_activity_at").notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "agent_chats_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_chats_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    /** D-03 (T-07.23-03-04): a retried `ocw_chat_open` returns the same chat. */
    uniqueIndex("agent_chats_open_key_uq")
      .on(t.organizationId, t.agentId, t.openKey)
      .where(sql`open_key is not null`),
    /** The owner's list of one agent's chats, newest first. */
    index("agent_chats_owner_activity_idx").on(t.organizationId, t.ownerUserId, t.agentId, t.lastActivityAt),
    /** ADR-0156: the titles still owed. */
    index("agent_chats_title_retry_idx").on(t.titleRetryAt).where(sql`title_retry_at is not null`),
    /** D-03: the daily count of chats an agent opened (`AGENT_CHAT_OPEN_DAILY_CAP`). */
    index("agent_chats_chat_open_day_idx")
      .on(t.organizationId, t.agentId, t.createdAt)
      .where(sql`origin_kind = 'chat_open'`),
    check("agent_chats_title_check", sql`char_length(${t.title}) between 1 and 80`),
    check("agent_chats_title_source_check", sql`${t.titleSource} in ('pending','auto','agent','user')`),
    check("agent_chats_emoji_check", sql`${t.emoji} ~ '^[a-z_]{1,32}$'`),
    check(
      "agent_chats_origin_kind_check",
      sql`${t.originKind} in ('human','dm','chat_open','automation','import','person')`,
    ),
    check(
      "agent_chats_origin_ref_check",
      sql`${t.originKind} not in ('chat_open','automation','import','person') or ${t.originRef} is not null`,
    ),
    check(
      "agent_chats_open_key_check",
      sql`${t.openKey} is null or char_length(${t.openKey}) between 1 and 200`,
    ),
  ],
);

// ---------------------------------------------------------------- approvals, notices and questions (Phase 07.24)
//
// ADR-0060. The closed lists below mirror `@ocw/contracts` (`NOTICE_KINDS`, `MUTABLE_NOTICE_KINDS`, `NoticeSource`,
// `NoticeLink`; outline § 3.4). RLS: the generic `tenant_isolation` loop covers the four tables; the owner and audience
// policies, the INSERT revoke on `notices` and the SECURITY DEFINER writers (`app.insert_notice`, …) are
// post-migrate.sql's (07.24-07).

/** The notice kinds (§ 3.4): what happened, by source. */
const NOTICE_KINDS = [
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
  "connections.advanced_requested",
  "digest.daily",
  "follow_up.due",
  // Phase 07.26 (D-03, D-27, D-28): the interview paused after 14 idle days; a proposal proposed, approved, rejected or
  // expired.
  "onboarding.paused",
  "connector.proposed",
  "connector.approved",
  "connector.rejected",
  "connector.expired",
  // Phase 07.27 (D-18, D-19, D-27, D-46): a skill shared with the person, a skill required for them, a review to
  // decide, a review decided.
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
  // ADR-0154: someone asks the owner of a device to allow a session on it. Never muted: the person waits for it.
  "work_session.host_request",
] as const;
const NOTICE_KINDS_SQL = sql.raw(`(${NOTICE_KINDS.map((k) => `'${k}'`).join(",")})`);
/**
 * The kinds a person may mute (D-07): never reminders, the digest, security-relevant system kinds or the reserved
 * `follow_up.due`. Phase 07.26 (UI-SPEC § 7.6): all five 07.26 kinds are mutable. Phase 07.27 (UI-SPEC § 13): all four
 * skill kinds are mutable.
 */
const MUTABLE_NOTICE_KINDS = [
  "agent.notice",
  "automation.run_failed",
  "automation.paused",
  "automation.budget_hit",
  "automation.model_refused",
  "automation.done",
  "task.finished",
  "task.stopped",
  "system.agent_chat_opened",
  "connections.advanced_requested",
  "onboarding.paused",
  "connector.proposed",
  "connector.approved",
  "connector.rejected",
  "connector.expired",
  "skill.offered",
  "skill.required",
  "skill.review_requested",
  "skill.review_decided",
  "work_session.scratch_expiring",
  "messaging.assigned",
  "meeting.due",
  "usage.budget",
  "work_session.follow",
] as const;
const MUTABLE_NOTICE_KINDS_SQL = sql.raw(`(${MUTABLE_NOTICE_KINDS.map((k) => `'${k}'`).join(",")})`);
/** Notice sources, including owner-only follow-up decisions and reminders. */
const NOTICE_SOURCES_SQL = sql.raw(`('agent','automation','task','reminder','system','follow_up')`);
/** What a notice's source reference names, by stable id. */
const NOTICE_SOURCE_REF_TYPES_SQL = sql.raw(
  `('agent_turn','automation','automation_run','bot_task','pool_account','conversation','follow_up','meeting_occurrence','usage_band','work_session_event')`,
);

/**
 * Phase 07.24 (D-05 … D-09, D-25, D-29; ADR-0060): one notice for one person. A record, never a chat message: never in
 * search, never visible to admins. The title is composed by the server from fixed sentences plus names (1-120); the
 * body is plain text (≤ 500, an agent's or a reminder's own words), never audited. The link is a closed shape by stable
 * ids (`conversation` ⇒ the conversation; `message` ⇒ conversation and message; `automation`/`scheduled` ⇒ the
 * automation; `account_pool` ⇒ none; Phase 07.26: `connector_proposal` ⇒ the proposal, `connector` ⇒ the MCP server; Phase 07.27:
 * `skill` ⇒ the skill, `skill_review` ⇒ the review). State: `open` → `seen` / `snoozed` (with its instant) / `done` (with its time,
 * purged 30 days later). `silent` = it arrived while the person's daily digest was on (no live event). `dedupe_key`
 * makes producers idempotent per person. The agent is a single-column reference that a deleted agent clears (a
 * composite `set null` would clear the organization); link and source references carry no foreign key (a notice
 * outlives what it points at).
 */
export const notices = appSchema.table(
  "notices",
  {
    id: id(),
    organizationId: orgId(),
    /** The owner: the only person who ever reads, updates or deletes this notice. */
    userId: uuid("user_id").notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    kind: text("kind", { enum: NOTICE_KINDS }).notNull(),
    source: text("source", {
      enum: ["agent", "automation", "task", "reminder", "system", "follow_up"],
    }).notNull(),
    sourceRefType: text("source_ref_type", {
      enum: [
        "agent_turn",
        "automation",
        "automation_run",
        "bot_task",
        "pool_account",
        "conversation",
        "follow_up",
        "meeting_occurrence",
        "usage_band",
        "work_session_event",
      ],
    }),
    sourceRefId: uuid("source_ref_id"),
    title: text("title").notNull(),
    body: text("body"),
    linkKind: text("link_kind", {
      enum: [
        "meeting",
        "usage",
        "conversation",
        "message",
        "automation",
        "scheduled",
        "account_pool",
        "connector_proposal",
        "advanced_connections",
        "connector",
        "skill",
        "skill_review",
        "approval",
        "work_approval",
        "work_session",
        "follow_up",
        "messaging_queue",
        "messaging_thread",
        "device_requests",
      ],
    }),
    linkConversationId: uuid("link_conversation_id"),
    linkRefId: uuid("link_ref_id"),
    state: text("state", { enum: ["open", "seen", "snoozed", "done"] })
      .notNull()
      .default("open"),
    silent: boolean("silent").notNull().default(false),
    snoozedUntil: ts("snoozed_until"),
    seenAt: ts("seen_at"),
    doneAt: ts("done_at"),
    dedupeKey: text("dedupe_key"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    /** A producer writes a notice at most once per person and key (a retried tick or job adds nothing). */
    uniqueIndex("notices_dedupe_uq")
      .on(t.organizationId, t.userId, t.dedupeKey)
      .where(sql`dedupe_key is not null`),
    // Regranting or changing the selected session cannot replay a source (including a host episode).
    uniqueIndex("notices_follow_source_uq")
      .on(t.organizationId, t.userId, t.sourceRefId, sql`split_part(dedupe_key, ':', 2)`)
      .where(sql`kind = 'work_session.follow'`),
    /** The owner's tabs (open / snoozed / done), newest first. */
    index("notices_owner_state_idx").on(t.organizationId, t.userId, t.state, t.createdAt.desc()),
    /** The unsnooze job's instant. */
    index("notices_snoozed_idx").on(t.snoozedUntil).where(sql`state = 'snoozed'`),
    /** The 30-day purge of done notices. */
    index("notices_done_idx").on(t.doneAt).where(sql`state = 'done'`),
    check("notices_kind_check", sql`${t.kind} in ${NOTICE_KINDS_SQL}`),
    check("notices_source_check", sql`${t.source} in ${NOTICE_SOURCES_SQL}`),
    check(
      "notices_source_ref_check",
      sql`(${t.sourceRefType} is null) = (${t.sourceRefId} is null)
        and (${t.sourceRefType} is null or ${t.sourceRefType} in ${NOTICE_SOURCE_REF_TYPES_SQL})`,
    ),
    check(
      "notices_follow_check",
      sql`case when kind = 'work_session.follow' then
        source = 'system' and agent_id is null and body is null and title = 'A session you follow has an update'
        and link_kind is not distinct from 'work_session' and link_ref_id is not null
        and source_ref_type is not distinct from 'work_session_event' and source_ref_id is not null
        and dedupe_key is not null and split_part(dedupe_key, ':', 3) = source_ref_id::text
        and dedupe_key ~ '^work_session[.]follow:(waiting_approval|task_completed|task_failed|mention|prompt_completed|device_disconnected):[0-9a-f-]{36}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        else source_ref_type is distinct from 'work_session_event' end`,
    ),
    check("notices_title_len_check", sql`char_length(${t.title}) between 1 and 120`),
    check("notices_body_len_check", sql`${t.body} is null or char_length(${t.body}) <= 500`),
    // NULL-safe: a null `link_kind` matches only the first branch (no ids), never an unknown comparison.
    check(
      "notices_link_check",
      sql`(${t.linkKind} is null and ${t.linkConversationId} is null and ${t.linkRefId} is null)
        or (${t.linkKind} is not null
          and ((${t.linkKind} = 'conversation' and ${t.linkConversationId} is not null and ${t.linkRefId} is null)
            or (${t.linkKind} = 'message' and ${t.linkConversationId} is not null and ${t.linkRefId} is not null)
            or (${t.linkKind} in ('automation','scheduled','connector_proposal','connector','skill','skill_review','follow_up','approval','work_approval','work_session','messaging_thread','meeting','device_requests')
              and ${t.linkConversationId} is null and ${t.linkRefId} is not null)
            or (${t.linkKind} in ('account_pool','messaging_queue','usage','advanced_connections') and ${t.linkConversationId} is null and ${t.linkRefId} is null)))`,
    ),
    check("notices_state_check", sql`${t.state} in ('open','seen','snoozed','done')`),
    check("notices_snooze_check", sql`(${t.state} = 'snoozed') = (${t.snoozedUntil} is not null)`),
    check("notices_done_check", sql`(${t.state} = 'done') = (${t.doneAt} is not null)`),
    check(
      "notices_dedupe_len_check",
      sql`${t.dedupeKey} is null or char_length(${t.dedupeKey}) between 1 and 200`,
    ),
  ],
);

/** ADR-0163: the six values of an appearance layer. The accent is one lower-case `#rrggbb`, checked here too. */
const appearanceColumns = () => ({
  theme: text("theme", { enum: APPEARANCE_THEMES }),
  accent: text("accent"),
  font: text("font", { enum: APPEARANCE_FONTS }),
  textSize: text("text_size", { enum: APPEARANCE_TEXT_SIZES }),
  chatStyle: text("chat_style", { enum: APPEARANCE_CHAT_STYLES }),
  clock: text("clock", { enum: APPEARANCE_CLOCKS }),
});
const appearanceChecks = (
  table: string,
  t: Record<"theme" | "accent" | "font" | "textSize" | "chatStyle" | "clock", AnyPgColumn>,
) => [
  check(`${table}_theme_ck`, sql`${t.theme} in (${sqlList(APPEARANCE_THEMES)})`),
  check(`${table}_accent_ck`, sql`${t.accent} ~ '^#[0-9a-f]{6}$'`),
  check(`${table}_font_ck`, sql`${t.font} in (${sqlList(APPEARANCE_FONTS)})`),
  check(`${table}_text_size_ck`, sql`${t.textSize} in (${sqlList(APPEARANCE_TEXT_SIZES)})`),
  check(`${table}_chat_style_ck`, sql`${t.chatStyle} in (${sqlList(APPEARANCE_CHAT_STYLES)})`),
  check(`${table}_clock_ck`, sql`${t.clock} in (${sqlList(APPEARANCE_CLOCKS)})`),
];

/**
 * Phase 07.24 (D-08, D-18, D-32; ADR-0060): a person's own preferences in one organization. `time_zone` is the IANA
 * zone every schedule, reminder, snooze and digest of the person uses (validated by the API with `isKnownTimeZone`;
 * null = not set yet, the web sets it from the browser on first use). The daily digest is off by default, at 09:00 in
 * that zone; `last_digest_on` is the local date of the last digest composed (the sweep's idempotency). Phase 35 (D-11):
 * `tour_state` and `tour_at` say how and when the person left the guided tour (both null until then, set together).
 */
export const personPreferences = appSchema.table(
  "person_preferences",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    timeZone: text("time_zone"),
    digestEnabled: boolean("digest_enabled").notNull().default(false),
    /** `HH:MM`, 24-hour, in the person's zone. */
    digestTime: text("digest_time").notNull().default("09:00"),
    lastDigestOn: date("last_digest_on", { mode: "string" }),
    /** Phase 35 (D-11): how the person left the guided tour; null until they finish or skip it. */
    tourState: text("tour_state", { enum: ["done", "skipped"] }),
    tourAt: ts("tour_at"),
    /** ADR-0163: how the app looks for this person; null = the company's default. */
    ...appearanceColumns(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    ...appearanceChecks("person_preferences", t),
    check(
      "person_preferences_time_zone_len_check",
      sql`${t.timeZone} is null or char_length(${t.timeZone}) between 1 and 64`,
    ),
    check("person_preferences_digest_time_check", sql`${t.digestTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
    check(
      "person_preferences_tour_state_check",
      sql`${t.tourState} is null or ${t.tourState} in ('done', 'skipped')`,
    ),
    check("person_preferences_tour_pair_check", sql`(${t.tourState} is null) = (${t.tourAt} is null)`),
  ],
);

/**
 * ADR-0163: how the app looks by default for everyone in the company. One row per organization, absent until an admin
 * sets something; null = the app's own. Every member reads it (`GET /me`); only an admin's route writes it, audited.
 */
export const organizationAppearance = appSchema.table(
  "organization_appearance",
  {
    organizationId: orgId().primaryKey(),
    ...appearanceColumns(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => appearanceChecks("organization_appearance", t),
);

/**
 * Phase 07.24 (D-07; ADR-0060): "Mute this kind", per person and kind. A muted kind is never created for that person
 * (`app.insert_notice`); only the mutable kinds can be muted.
 */
export const noticeMutes = appSchema.table(
  "notice_mutes",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    kind: text("kind", { enum: MUTABLE_NOTICE_KINDS }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId, t.kind] }),
    check("notice_mutes_kind_check", sql`${t.kind} in ${MUTABLE_NOTICE_KINDS_SQL}`),
  ],
);

/**
 * Phase 07.24 (D-10, D-11, D-12, D-31, D-35; ADR-0060): a question an agent asked with buttons (`ocw_ask`), shown as a
 * platform-owned `question` card. The person asked is the turn's human, decided by the server. At most one open
 * question per turn (`event_id`, the asking turn's `agent_turns.event_id`); the first answer wins (a conditional update
 * on `answered_at is null`), by the person asked, with one of the 2-6 options or, where allowed, free text ("Other…",
 * no option: the text is the answer message). Expires after 7 days; never both answered and expired. `card_message_id`
 * is set in the same transaction as the insert, right after the card is posted (null only inside it), and unique.
 * `outside_content` records that the asking turn had read outside content, so the answer turn inherits the taint.
 * Composite keys to the agent and the conversation (foreign keys bypass RLS), both ON DELETE CASCADE like
 * `agent_chats`; the card, thread root, answerer and answer message are plain ledger ids.
 */
export const agentQuestions = appSchema.table(
  "agent_questions",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    askedUserId: uuid("asked_user_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    /** The thread the card was posted in (channels); null in a DM or an agent chat. */
    threadRootMessageId: uuid("thread_root_message_id"),
    cardMessageId: uuid("card_message_id"),
    eventId: uuid("event_id").notNull(),
    question: text("question").notNull(),
    /** The option labels, a JSON array of 2-6 strings (labels validated by `@ocw/contracts` `AgentChannelAsk`). */
    options: jsonb("options").$type<string[]>().notNull(),
    allowOther: boolean("allow_other").notNull().default(false),
    outsideContent: boolean("outside_content").notNull().default(false),
    answeredAt: ts("answered_at"),
    answeredBy: uuid("answered_by"),
    /** The chosen option (0-based); null for an "Other…" answer. */
    answerOption: integer("answer_option"),
    answerMessageId: uuid("answer_message_id"),
    expiresAt: ts("expires_at").notNull(),
    expiredAt: ts("expired_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "agent_questions_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_questions_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    unique("agent_questions_card_message_uq").on(t.cardMessageId),
    /** One open question per turn (D-31). */
    uniqueIndex("agent_questions_open_per_turn_uq")
      .on(t.organizationId, t.agentId, t.eventId)
      .where(sql`answered_at is null and expired_at is null`),
    /** The person's pending questions (Approvals). */
    index("agent_questions_pending_idx")
      .on(t.organizationId, t.askedUserId)
      .where(sql`answered_at is null and expired_at is null`),
    /** The open questions of one conversation (the per-conversation cap, "Needs you"). */
    index("agent_questions_conversation_open_idx")
      .on(t.organizationId, t.conversationId)
      .where(sql`answered_at is null and expired_at is null`),
    check("agent_questions_question_len_check", sql`char_length(${t.question}) between 1 and 500`),
    check(
      "agent_questions_options_check",
      sql`jsonb_typeof(${t.options}) = 'array' and jsonb_array_length(${t.options}) between 2 and 6`,
    ),
    check(
      "agent_questions_answer_check",
      sql`(${t.answeredAt} is null) = (${t.answeredBy} is null)
        and (${t.answerOption} is null or (${t.answeredAt} is not null and ${t.answerOption} >= 0
          and ${t.answerOption} <= 5 and ${t.answerOption} < jsonb_array_length(${t.options})))
        and (${t.answeredAt} is null or ${t.answerOption} is not null or ${t.allowOther})
        and (${t.answerMessageId} is null or ${t.answeredAt} is not null)`,
    ),
    check(
      "agent_questions_closed_check",
      sql`not (${t.answeredAt} is not null and ${t.expiredAt} is not null)`,
    ),
  ],
);

// ---------------------------------------------------------------- files (Phase 07.25)

/**
 * Phase 07.25 (D-07, D-38): one person's Saved files. "Save to Files" copies a readable file's bytes server-side into
 * an object of its own (`org/<org>/saved/<ownerUserId>/<savedFileId>/v<version>`), so deleting the source never deletes
 * the copy and the reverse. A place is a folder (`''` = the top folder, else 1-7 `segment/` parts of 1-64 characters,
 * never `.` or `..`, never `\`) and a name (1-255, no `/` or `\`), unique per (organization, owner, folder, name); the
 * contracts parser (`parseSavedPath`) is the grammar, these checks are its backstop. `version` is the optimistic
 * concurrency counter of an edit. Owner-only (`saved_files_owner_only` in post-migrate, on top of the tenant policy):
 * another member, an admin and a user-less session read 0 rows; a departed member's rows go through
 * `app.purge_saved_files_of`.
 */
export const savedFiles = appSchema.table(
  "saved_files",
  {
    id: id(),
    exportKey: uuid("export_key"),
    exportIdentity: text("export_identity"),
    organizationId: orgId(),
    /** The owner: the only person who ever reads, changes or deletes this file. */
    ownerUserId: uuid("owner_user_id").notNull(),
    folder: text("folder").notNull().default(""),
    name: text("name").notNull(),
    objectKey: text("object_key").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    contentType: text("content_type").notNull(),
    sha256: text("sha256").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("saved_files_export_uq")
      .on(t.organizationId, t.ownerUserId, t.exportKey)
      .where(sql`export_key is not null`),
    check("saved_files_export_ck", sql`(${t.exportKey} is null)=(${t.exportIdentity} is null)`),
    unique("saved_files_org_id_owner_uq").on(t.organizationId, t.id, t.ownerUserId),
    unique("saved_files_org_owner_id_uq").on(t.organizationId, t.ownerUserId, t.id),
    unique("saved_files_owner_folder_name_uq").on(t.organizationId, t.ownerUserId, t.folder, t.name),
    /** The owner's list, most recently changed first. */
    index("saved_files_owner_updated_idx").on(t.organizationId, t.ownerUserId, t.updatedAt.desc()),
    check(
      "saved_files_folder_check",
      sql`${t.folder} = '' or (${t.folder} ~ '^([^/]{1,64}/){1,7}$' and ${t.folder} !~ '(^|/)[.]{1,2}/'
        and strpos(${t.folder}, chr(92)) = 0)`,
    ),
    check(
      "saved_files_name_check",
      sql`char_length(${t.name}) between 1 and 255 and strpos(${t.name}, '/') = 0 and strpos(${t.name}, chr(92)) = 0`,
    ),
    check("saved_files_size_check", sql`${t.sizeBytes} >= 0`),
    check("saved_files_sha256_check", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("saved_files_version_check", sql`${t.version} >= 1`),
  ],
);

/**
 * Phase 07.25 (D-20, D-30): the one file a message asks about, as a structural reference (never a host path, never
 * content). `root` says where the file lives and the row carries exactly the locator that root needs: `memory` = file +
 * scope + root-relative path; `sandbox` = the agent + root-relative path; `attachment` = the attachment the bot reads;
 * `saved` = the Saved file it came from + the attachment copied from it (what the bot reads). `name` is display text
 * (untrusted). At most one per message; it goes with its message (composite key: foreign keys bypass RLS). The other
 * ids are plain references with no foreign key: a reference outlives what it names, and readers resolve it per viewer
 * ("not readable"). Tenant policy only, like the message it belongs to.
 */
export const messageFileRefs = appSchema.table(
  "message_file_refs",
  {
    id: id(),
    organizationId: orgId(),
    messageId: uuid("message_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    root: text("root", { enum: ["memory", "sandbox", "attachment", "saved", "shared"] }).notNull(),
    // A Shared reference never carries an owner locator, name, path or Garage key.
    sharedItemId: uuid("shared_item_id"),
    sharedGeneration: integer("shared_generation"),
    sharedVersion: integer("shared_version"),
    memoryFileId: uuid("memory_file_id"),
    memoryScopeId: uuid("memory_scope_id"),
    agentId: uuid("agent_id"),
    /** Root-relative (memory or sandbox); never absolute. */
    path: text("path"),
    attachmentId: uuid("attachment_id"),
    savedFileId: uuid("saved_file_id"),
    name: text("name").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "message_file_refs_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    unique("message_file_refs_message_uq").on(t.messageId),
    check(
      "message_file_refs_root_check",
      sql`${t.root} in ('memory','sandbox','attachment','saved','shared')`,
    ),
    check(
      "message_file_refs_shared_check",
      sql`case when ${t.root}='shared' then
     ${t.sharedItemId} is not null and ${t.sharedGeneration} is not null and ${t.sharedGeneration}>0
     and ${t.sharedVersion} is not null and ${t.sharedVersion}>0 and ${t.name}='Shared file'
     else ${t.sharedItemId} is null and ${t.sharedGeneration} is null and ${t.sharedVersion} is null end`,
    ),
    check(
      "message_file_refs_locator_check",
      sql`(${t.root} = 'shared' and ${t.memoryFileId} is null and ${t.memoryScopeId} is null
          and ${t.path} is null and ${t.agentId} is null and ${t.attachmentId} is null and ${t.savedFileId} is null)
        or (${t.root} = 'memory' and ${t.memoryFileId} is not null and ${t.memoryScopeId} is not null
          and ${t.path} is not null and ${t.agentId} is null and ${t.attachmentId} is null and ${t.savedFileId} is null)
        or (${t.root} = 'sandbox' and ${t.agentId} is not null and ${t.path} is not null and ${t.memoryFileId} is null
          and ${t.memoryScopeId} is null and ${t.attachmentId} is null and ${t.savedFileId} is null)
        or (${t.root} = 'attachment' and ${t.attachmentId} is not null and ${t.memoryFileId} is null
          and ${t.memoryScopeId} is null and ${t.agentId} is null and ${t.path} is null and ${t.savedFileId} is null)
        or (${t.root} = 'saved' and ${t.savedFileId} is not null and ${t.attachmentId} is not null
          and ${t.memoryFileId} is null and ${t.memoryScopeId} is null and ${t.agentId} is null and ${t.path} is null)`,
    ),
    check(
      "message_file_refs_path_check",
      sql`${t.path} is null or (char_length(${t.path}) between 1 and 1024 and left(${t.path}, 1) <> '/')`,
    ),
    check("message_file_refs_name_check", sql`char_length(${t.name}) between 1 and 255`),
  ],
);

/** Private queue and permanent delivery marks. The message remains the sole source of its text. */
export const botChatQueue = appSchema.table(
  "bot_chat_queue",
  {
    id: id(),
    organizationId: orgId(),
    conversationId: uuid("conversation_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    messageId: uuid("message_id").notNull().unique(),
    authorUserId: uuid("author_user_id").notNull(),
    position: integer("position").notNull(),
    state: text("state", {
      enum: ["queued", "dispatched", "steering", "steered", "removed", "expired"],
    }).notNull(),
    hasContext: boolean("has_context").notNull().default(false),
    steerEventId: uuid("steer_event_id").unique(),
    intoEventId: uuid("into_event_id"),
    steerRequestedAt: ts("steer_requested_at"),
    dispatchedEventId: uuid("dispatched_event_id"),
    shownAfterSeq: bigint("shown_after_seq", { mode: "number" }),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "bot_chat_queue_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_chat_queue_conversation_fk",
      columns: [t.messageId, t.conversationId],
      foreignColumns: [messages.id, messages.conversationId],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_chat_queue_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    check("bot_chat_queue_position_check", sql`${t.position}>=1`),
    check(
      "bot_chat_queue_state_check",
      sql`${t.state} in ('queued','dispatched','steering','steered','removed','expired')`,
    ),
    check(
      "bot_chat_queue_steer_ids",
      sql`${t.state} not in ('steering','steered') or (${t.steerEventId} is not null and ${t.intoEventId} is not null and ${t.steerRequestedAt} is not null)`,
    ),
    index("bot_chat_queue_live_idx")
      .on(t.conversationId, t.agentId, t.position)
      .where(sql`state in ('queued','steering')`),
    index("bot_chat_queue_due_idx").on(t.state, t.updatedAt).where(sql`state in ('queued','steering')`),
    index("bot_chat_queue_recent_idx").on(t.conversationId, t.updatedAt),
  ],
);

/** One human per private bot chat. Absence keeps the bot's normal default. */
export const botChatSettings = appSchema.table(
  "bot_chat_settings",
  {
    conversationId: uuid("conversation_id").primaryKey(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    userId: uuid("user_id").notNull(),
    modelMode: text("model_mode", { enum: ["auto", "fixed"] }).notNull(),
    autoPreference: text("auto_preference", { enum: ["cost", "balanced", "smartest"] })
      .notNull()
      .default("balanced"),
    modelProvider: text("model_provider"),
    modelId: text("model_id"),
    effort: text("effort", { enum: ["low", "medium", "high"] }),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "bot_chat_settings_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_chat_settings_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    check(
      "bot_chat_settings_fixed_model",
      sql`(${t.modelMode}='fixed' and ${t.modelProvider} is not null and ${t.modelId} is not null) or (${t.modelMode}='auto' and ${t.modelProvider} is null and ${t.modelId} is null)`,
    ),
    check("bot_chat_settings_preference_check", sql`${t.autoPreference} in ('cost','balanced','smartest')`),
    check("bot_chat_settings_effort_check", sql`${t.effort} in ('low','medium','high')`),
  ],
);

/** The target may disappear or become unreadable. Never copy its content or label onto the question. */
export const messageContextRefs = appSchema.table(
  "message_context_refs",
  {
    organizationId: orgId(),
    messageId: uuid("message_id").notNull(),
    authorUserId: uuid("author_user_id").notNull(),
    ordinal: smallint("ordinal").notNull(),
    kind: text("kind", { enum: ["channel", "thread", "work_session"] }).notNull(),
    conversationId: uuid("conversation_id"),
    rootMessageId: uuid("root_message_id"),
    workSessionId: uuid("work_session_id"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.ordinal] }),
    foreignKey({
      name: "message_context_refs_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    check("message_context_refs_ordinal_check", sql`${t.ordinal} between 1 and 3`),
    check(
      "message_context_refs_kind_shape",
      sql`(${t.kind}='channel' and ${t.conversationId} is not null and ${t.rootMessageId} is null and ${t.workSessionId} is null)
 or (${t.kind}='thread' and ${t.conversationId} is not null and ${t.rootMessageId} is not null and ${t.workSessionId} is null)
 or (${t.kind}='work_session' and ${t.conversationId} is null and ${t.rootMessageId} is null and ${t.workSessionId} is not null)`,
    ),
  ],
);

/** A member's personal AI chat preferences (instructions, default model, web search default). */
export const aiUserPreferences = appSchema.table(
  "ai_user_preferences",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    instructions: text("instructions").notNull().default(""),
    defaultModel: jsonb("default_model").$type<{ backend: string; provider: string; modelId: string }>(),
    webDefault: boolean("web_default").notNull().default(false),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    check("ai_user_preferences_instructions_len_check", sql`char_length(${t.instructions}) <= 8000`),
  ],
);

/**
 * One row per assistant answer attempt (P-07). At most one `running` generation per conversation
 * (`ai_generations_one_running_uq`, inserted in the send transaction → 409). Partial text is flushed here, never
 * to `messages.body`; `instance_id` names the API process holding the AbortController.
 */
export const aiGenerations = appSchema.table(
  "ai_generations",
  {
    id: id(),
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userMessageId: uuid("user_message_id"),
    assistantMessageId: uuid("assistant_message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    requesterUserId: uuid("requester_user_id").notNull(),
    backend: text("backend", { enum: ["chatgpt_plan", "org_key", "mock"] }).notNull(),
    provider: text("provider").notNull(),
    modelId: text("model_id").notNull(),
    attempt: integer("attempt").notNull().default(1),
    status: text("status", { enum: ["running", "completed", "stopped", "failed", "interrupted"] })
      .notNull()
      .default("running"),
    errorCode: text("error_code"),
    errorParam: text("error_param"),
    finishReason: text("finish_reason"),
    partialText: text("partial_text").notNull().default(""),
    instanceId: text("instance_id").notNull(),
    heartbeatAt: ts("heartbeat_at").notNull().defaultNow(),
    webUsed: boolean("web_used").notNull().default(false),
    /** 07.28: read chips validated by the AI chat module. URLs stay on the private generation record. */
    readSources: jsonb("read_sources").$type<Array<Record<string, unknown>>>(),
    sourceDomains: text("source_domains").array().notNull().default(sql`'{}'::text[]`),
    truncated: boolean("truncated").notNull().default(false),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    uniqueIndex("ai_generations_one_running_uq").on(t.conversationId).where(sql`status = 'running'`),
    index("ai_generations_requester_started_idx").on(t.organizationId, t.requesterUserId, t.startedAt),
    index("ai_generations_assistant_message_idx").on(t.organizationId, t.assistantMessageId),
    index("ai_generations_heartbeat_idx").on(t.heartbeatAt).where(sql`status = 'running'`),
    check(
      "ai_generations_read_sources_check",
      sql`${t.readSources} is null or (jsonb_typeof(${t.readSources}) = 'array' and jsonb_array_length(${t.readSources}) <= 20)`,
    ),
    check("ai_generations_backend_check", sql`${t.backend} in ('chatgpt_plan','org_key','mock')`),
    check(
      "ai_generations_status_check",
      sql`${t.status} in ('running','completed','stopped','failed','interrupted')`,
    ),
  ],
);

/**
 * Append-only usage store (D-06, AICHAT-07): one immutable record per generation and kind. Ids only, like
 * audit_events (no foreign key but the organization), so usage survives deleted chats. `post-migrate.sql` revokes
 * UPDATE, DELETE and TRUNCATE from the app role. Never holds prompt or answer text.
 */
export const aiUsageRecords = appSchema.table(
  "ai_usage_records",
  {
    id: id(),
    organizationId: orgId(),
    /** Set for `chat` and `title` (one record per generation and kind); null for the Phase 07.6 kinds. */
    generationId: uuid("generation_id"),
    /**
     * Phase 07.6 (D-05, D-06, P-16): `digest` (a digest's optional summary, paid by its person) and `session_summary`
     * (a Work Zone session's memory summary, paid by the session's owner) are not chat generations: they carry the
     * `subject_id` they were made for (the automation run, the work session) instead of a generation and conversation.
     */
    /**
     * Phase 07.18.1 (D-10, ADR-0057): `work_zone` is one record per upstream generation of a proxied Work Zone request
     * (recorded, not billed). Its `subject_id` is a server-minted id per upstream request, it carries the work session
     * and the pool account it ran on, and never any content.
     */
    /**
     * Phase 07.23 (D-04, research Q5): `agent_chat_title` is the one titling call of an agent chat (title and emoji),
     * paid by its owner. The bot runs in OpenClaw, so there is no generation: its `subject_id` is the conversation id,
     * which also makes it one record per chat.
     */
    kind: text("kind", {
      enum: [
        "chat",
        "title",
        "digest",
        "session_summary",
        "work_zone",
        "agent_chat_title",
        "memory_review",
        "skill_evaluation",
        "agent_turn",
        "invocation",
        "start_check",
      ],
    }).notNull(),
    requesterUserId: uuid("requester_user_id").notNull(),
    /** Set for `chat` and `title`; null for the Phase 07.6 kinds. */
    conversationId: uuid("conversation_id"),
    messageId: uuid("message_id"),
    backend: text("backend").notNull(),
    provider: text("provider").notNull(),
    modelId: text("model_id").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cachedInputTokens: integer("cached_input_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    estimated: boolean("estimated").notNull().default(false),
    costMicrosUsd: bigint("cost_micros_usd", { mode: "number" }),
    priceRef: text("price_ref"),
    createdAt: createdAt(),
    /** Phase 07.6: what a `digest` / `session_summary` record was made for (an automation run, a work session). */
    subjectId: uuid("subject_id"),
    /** Phase 07.18.1 (D-10): `work_zone` only, the work session the proxied request served (an id, no foreign key). */
    workSessionId: uuid("work_session_id"),
    /** Phase 07.18.1 (D-10): `work_zone` only, the pool account the upstream request ran on (an id, no foreign key). */
    poolAccountId: uuid("pool_account_id"),
  },
  (t) => [
    unique("ai_usage_records_payer_id_uq").on(t.organizationId, t.requesterUserId, t.id),
    uniqueIndex("ai_usage_records_generation_kind_uq").on(t.generationId, t.kind),
    /** Phase 07.6: one record per subject and kind, so a retried job never double-counts. */
    uniqueIndex("ai_usage_records_subject_kind_uq")
      .on(t.subjectId, t.kind)
      .where(sql`subject_id is not null`),
    index("ai_usage_records_org_time_idx").on(t.organizationId, t.createdAt),
    index("ai_usage_records_requester_time_idx").on(t.organizationId, t.requesterUserId, t.createdAt),
    /** Phase 07.18.1 (D-10): a work session's proxied usage, in time order. */
    index("ai_usage_records_work_session_idx").on(t.organizationId, t.workSessionId, t.createdAt),
    /**
     * Phase 07.6 (P-16): two shapes. Chat and title records keep their generation and conversation (unchanged); the
     * new kinds carry a subject and no generation. Phase 07.18.1 (D-10): a third, `work_zone`, carries a subject and a
     * work session and no generation or conversation. Phase 07.23 (D-04): a fourth, `agent_chat_title`, carries its
     * chat as the subject and no generation. ADR-0115: a growth review on the subscription pool is `pool_chatgpt` with its
     * pool account.
     */
    check(
      "ai_usage_records_kind_check",
      sql`(${t.kind} in ('chat','title') and ${t.generationId} is not null and ${t.conversationId} is not null)
        or (${t.kind} in ('memory_review','skill_evaluation') and ${t.subjectId} is not null and ${t.generationId} is null and ${t.conversationId} is null and (${t.backend} in ('org_key','mock') or (${t.backend} = 'pool_chatgpt' and ${t.poolAccountId} is not null)))
        or (${t.kind} in ('digest','session_summary','invocation','start_check') and ${t.subjectId} is not null and ${t.generationId} is null)
        or (${t.kind} = 'work_zone' and ${t.subjectId} is not null and ${t.workSessionId} is not null and ${t.generationId} is null and ${t.conversationId} is null)
        or (${t.kind} = 'agent_turn' and ${t.subjectId} is not null and ${t.generationId} is null and ${t.conversationId} is not null)
        or (${t.kind} = 'agent_chat_title' and ${t.subjectId} is not null and ${t.generationId} is null)`,
    ),
  ],
);

/** Per member, UTC day and backend class: the counters daily caps are enforced on (Phase 3.1 pattern). */
export const aiUsageDaily = appSchema.table(
  "ai_usage_daily",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    backendClass: text("backend_class", { enum: ["org_key", "chatgpt_plan"] }).notNull(),
    generations: integer("generations").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    costMicrosUsd: bigint("cost_micros_usd", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId, t.day, t.backendClass] }),
    check("ai_usage_daily_backend_class_check", sql`${t.backendClass} in ('org_key','chatgpt_plan')`),
  ],
);

/** One row per organization (absent = `DEFAULT_AI_CHAT_POLICY`); columns mirror `AiChatPolicy`. */
export const aiChatPolicies = appSchema.table("ai_chat_policies", {
  organizationId: orgId().primaryKey(),
  chatgptPlanEnabled: boolean("chatgpt_plan_enabled").notNull().default(true),
  orgKeysEnabled: boolean("org_keys_enabled").notNull().default(true),
  /** Empty = every model the plan offers. */
  planAllowedModels: text("plan_allowed_models").array().notNull().default(sql`'{}'::text[]`),
  orgKeyDailyGenerations: integer("org_key_daily_generations").default(200),
  orgKeyDailyCostMicros: bigint("org_key_daily_cost_micros", { mode: "number" }),
  planDailyGenerations: integer("plan_daily_generations"),
  concurrentGenerationsPerUser: integer("concurrent_generations_per_user").notNull().default(3),
  maxContextTokens: integer("max_context_tokens").notNull().default(64_000),
  webEnabled: boolean("web_enabled").notNull().default(true),
  titleModels: jsonb("title_models").$type<Record<string, string>>().notNull().default({}),
  /** The opaque `ext_agent_host_id` sent with ChatGPT plan requests, generated once (05-05). */
  chatgptHostId: text("chatgpt_host_id"),
  updatedBy: uuid("updated_by"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

// ---------------------------------------------------------------- dictation (Phase 07.13.1.1.5)

/** A cloud dictation engine's key: a `SecretReference`, typed exactly like `model_providers.secret_ref`. */
type DictationSecretRef = NonNullable<(typeof modelProviders.$inferSelect)["secretRef"]>;

/**
 * 07.13.1.1.5 (D-02, ADR-0052): the organization's dictation engine, one row per organization; an absent row (or a
 * null `engine`) = dictation is off. Keys are kept per engine so switching engines never loses the other one's key, and
 * only as a `SecretReference` (a sealed `app.secrets` row of kind `provider_api_key`) or `models` (the key already in
 * Settings › Models), never plaintext; the hint is the key's last 4 characters, for display only.
 */
export const dictationSettings = appSchema.table(
  "dictation_settings",
  {
    organizationId: orgId().primaryKey(),
    engine: text("engine", { enum: ["groq", "openai", "self_hosted"] }),
    model: text("model"),
    defaultLanguage: text("default_language").notNull().default("es"),
    dailyMinutesCap: integer("daily_minutes_cap").notNull().default(60),
    groqKeySource: text("groq_key_source", { enum: ["own", "models"] })
      .notNull()
      .default("own"),
    openaiKeySource: text("openai_key_source", { enum: ["own", "models"] })
      .notNull()
      .default("own"),
    groqSecretRef: jsonb("groq_secret_ref").$type<DictationSecretRef>(),
    openaiSecretRef: jsonb("openai_secret_ref").$type<DictationSecretRef>(),
    groqKeyHint: text("groq_key_hint"),
    openaiKeyHint: text("openai_key_hint"),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("dictation_settings_engine_ck", sql`${t.engine} in ('groq','openai','self_hosted')`),
    check("dictation_settings_language_ck", sql`${t.defaultLanguage} ~ '^[a-z]{2}$'`),
    check("dictation_settings_cap_ck", sql`${t.dailyMinutesCap} between 1 and 1440`),
    check("dictation_settings_groq_source_ck", sql`${t.groqKeySource} in ('own','models')`),
    check("dictation_settings_openai_source_ck", sql`${t.openaiKeySource} in ('own','models')`),
  ],
);

/**
 * 07.13.1.1.5 (D-03, ADR-0052): a member's own dictation language; null = the organization default, `auto` = detect
 * automatically (opt-in only). The member's own row only (RESTRICTIVE `personal_owner_only` in post-migrate.sql).
 */
export const dictationUserPreferences = appSchema.table(
  "dictation_user_preferences",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    language: text("language"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    check(
      "dictation_user_preferences_language_ck",
      sql`${t.language} ~ '^[a-z]{2}$' or ${t.language} = 'auto'`,
    ),
  ],
);

/**
 * 07.13.1.1.5 (D-05, ADR-0052): one immutable record per transcription the engine processed: the length of the audio,
 * the engine and whether it is metered; never text or audio. Ids only, like `ai_usage_records` (no foreign key but the
 * organization). The member's daily cap is counted from it. `post-migrate.sql` revokes UPDATE, DELETE and TRUNCATE from
 * the app role.
 */
export const dictationUsageRecords = appSchema.table(
  "dictation_usage_records",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    engine: text("engine", { enum: ["groq", "openai", "self_hosted"] }).notNull(),
    model: text("model").notNull(),
    audioMs: integer("audio_ms").notNull(),
    metered: boolean("metered").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("dictation_usage_payer_id_uq").on(t.organizationId, t.userId, t.id),
    index("dictation_usage_records_user_time_idx").on(t.organizationId, t.userId, t.createdAt),
    check("dictation_usage_records_engine_ck", sql`${t.engine} in ('groq','openai','self_hosted')`),
    check("dictation_usage_records_audio_ms_ck", sql`${t.audioMs} > 0`),
  ],
);

/**
 * A member's own model sign-in (D-01: never pooled). Tokens live sealed in app.secrets (kind
 * `user_model_credential`); this row holds identity metadata and status only.
 */
export const userModelCredentials = appSchema.table(
  "user_model_credentials",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    provider: text("provider", { enum: ["chatgpt_plan"] }).notNull(),
    secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
    issuedClientId: text("issued_client_id"),
    subject: text("subject"),
    email: text("email"),
    planType: text("plan_type"),
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
    accessExpiresAt: ts("access_expires_at"),
    status: text("status", {
      enum: ["connected", "needs_reconnect", "not_eligible", "plan_usage_disabled"],
    }).notNull(),
    lastError: text("last_error"),
    welcomeSeenAt: ts("welcome_seen_at"),
    connectedAt: ts("connected_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("user_model_credentials_org_user_provider_uq").on(t.organizationId, t.userId, t.provider),
    check("user_model_credentials_provider_check", sql`${t.provider} in ('chatgpt_plan')`),
    check(
      "user_model_credentials_status_check",
      sql`${t.status} in ('connected','needs_reconnect','not_eligible','plan_usage_disabled')`,
    ),
  ],
);

/** Read-only snapshot share links of an AI chat (AICHAT-09): the snapshot is frozen at creation. */
export const aiChatShares = appSchema.table(
  "ai_chat_shares",
  {
    id: id(),
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").notNull(),
    title: text("title").notNull(),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    attachmentIds: uuid("attachment_ids").array().notNull().default(sql`'{}'::uuid[]`),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [index("ai_chat_shares_conversation_idx").on(t.organizationId, t.conversationId)],
);

// ---------------------------------------------------------------- multiplayer AI chat (Phase 6)

/**
 * Sharing an AI chat in place (D-03, MULTI-01): one row per subject (a user, a unit and so its subtree, or the
 * whole organization). Grants decide access; `conversation_members` rows are participation only (P-03). Nothing is
 * copied: the chat's messages, files and settings stay where they are. At most one active grant per (chat, subject);
 * a revoked row keeps the history and frees the slot.
 */
export const aiChatGrants = appSchema.table(
  "ai_chat_grants",
  {
    id: id(),
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    subjectKind: text("subject_kind", { enum: ["user", "unit", "org"] }).notNull(),
    /** The user or unit id; null exactly when `subject_kind = 'org'`. */
    subjectId: uuid("subject_id"),
    level: text("level", { enum: ["chat", "view"] }).notNull(),
    grantedBy: uuid("granted_by").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by"),
  },
  (t) => [
    uniqueIndex("ai_chat_grants_active_uq")
      .on(
        t.conversationId,
        t.subjectKind,
        sql`coalesce(${t.subjectId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      )
      .where(sql`revoked_at is null`),
    index("ai_chat_grants_subject_idx")
      .on(t.organizationId, t.subjectKind, t.subjectId)
      .where(sql`revoked_at is null`),
    index("ai_chat_grants_conv_idx").on(t.organizationId, t.conversationId).where(sql`revoked_at is null`),
    check("ai_chat_grants_subject_kind_check", sql`${t.subjectKind} in ('user','unit','org')`),
    check("ai_chat_grants_subject_check", sql`(${t.subjectKind} = 'org') = (${t.subjectId} is null)`),
    check("ai_chat_grants_level_check", sql`${t.level} in ('chat','view')`),
  ],
);

/**
 * Per-message record of a human or persona message in an AI chat (MULTI-02, P-07, P-08): how its author had access,
 * whether it asks the model, the author's own model (who pays), and which generation answered it. The queue is
 * derived from these rows (addressed, unanswered, not skipped), never a separate store.
 */
export const aiMessageContext = appSchema.table(
  "ai_message_context",
  {
    messageId: uuid("message_id")
      .primaryKey()
      .references(() => messages.id, { onDelete: "cascade" }),
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    authorKind: text("author_kind", { enum: ["user", "agent"] }).notNull(),
    access: text("access", { enum: ["owner", "grant", "agent_member"] }).notNull(),
    grantId: uuid("grant_id").references(() => aiChatGrants.id, { onDelete: "set null" }),
    level: text("level", { enum: ["owner", "chat"] }),
    addressed: boolean("addressed").notNull().default(false),
    answeredByGenerationId: uuid("answered_by_generation_id").references(() => aiGenerations.id, {
      onDelete: "set null",
    }),
    skipReason: text("skip_reason"),
    /** The author's `ModelRef` for this message (P-07: the requester's own model). */
    model: jsonb("model").$type<{ backend: string; provider: string; modelId: string }>(),
    tools: jsonb("tools").$type<Record<string, unknown>>().notNull().default({}),
    shared: boolean("shared").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index("ai_message_context_queue_idx")
      .on(t.organizationId, t.conversationId, t.createdAt)
      .where(sql`addressed and answered_by_generation_id is null and skip_reason is null`),
    index("ai_message_context_answered_idx").on(t.answeredByGenerationId),
    check("ai_message_context_author_kind_check", sql`${t.authorKind} in ('user','agent')`),
    check("ai_message_context_access_check", sql`${t.access} in ('owner','grant','agent_member')`),
    check("ai_message_context_level_check", sql`${t.level} is null or ${t.level} in ('owner','chat')`),
  ],
);

/**
 * Phase 07.17.1.1.2 (D-01, D-02, D-04, D-12, PD-05, PD-09; ADR-0042): a bot's long task, the platform entity that keeps
 * a bot working across turns in one conversation thread. The platform schedules every continuation, never the cell: a
 * `running` task has a turn in flight (`current_event_id`), a `waiting` one waits for its next turn (`wait_kind`,
 * `wait_ref`, `wake_at`; `wait_seq` is bumped on every wait and every terminal transition, so a stale job finds nothing
 * to deliver). At most one active task per bot and thread (`bot_tasks_one_active_idx`; `thread_root_id` is null in a
 * `dm` or `group`, where the conversation is the thread). Budgets are snapshotted at the start (`max_turns`,
 * `deadline_at`). Short, bounded text only (goal, progress, next step, summary), never audit or log text (P1). Deleting
 * the bot or its conversation deletes its tasks; tenant isolation comes from post-migrate.
 */
export const botTasks = appSchema.table(
  "bot_tasks",
  {
    // The shared card receives only a detail pointer. A mission can never
    // finish through an ordinary path after its private evidence disappears.
    missionAttached: boolean("mission_attached").notNull().default(false),
    helpersAttached: boolean("helpers_attached").notNull().default(false),
    id: id(),
    kind: text("kind", { enum: ["task", "research"] })
      .notNull()
      .default("task"),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    /** The thread the task lives in; null in a `dm` or `group` (the conversation is the thread). */
    threadRootId: uuid("thread_root_id"),
    /** The platform-owned live `task` card's message (null until posted). */
    cardMessageId: uuid("card_message_id"),
    /** The person the task runs for: every continuation is re-decided as them. */
    requesterUserId: uuid("requester_user_id").notNull(),
    startedEventId: uuid("started_event_id").notNull(),
    /** The turn that may control the task now (its one execution authority, PD-05). */
    currentEventId: uuid("current_event_id").notNull(),
    status: text("status", { enum: ["running", "waiting", "done", "failed", "stopped"] })
      .notNull()
      .default("running"),
    outcome: text("outcome", {
      enum: [
        "done",
        "blocked",
        "budget_turns",
        "budget_time",
        "daily_limit",
        "access_lost",
        "bot_unavailable",
        "policy_off",
        "stopped_by_person",
        "no_progress",
        "error",
      ],
    }),
    goal: text("goal").notNull(),
    progress: text("progress"),
    nextStep: text("next_step"),
    summary: text("summary"),
    turnsUsed: integer("turns_used").notNull().default(1),
    maxTurns: integer("max_turns").notNull(),
    startedAt: ts("started_at").notNull().defaultNow(),
    deadlineAt: ts("deadline_at").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
    waitKind: text("wait_kind", { enum: ["turn", "timer", "process", "session", "nudge"] }),
    /** The awaited process or Work Zone session id, as text; never a command, a path or output. */
    waitRef: text("wait_ref"),
    wakeAt: ts("wake_at"),
    waitSeq: integer("wait_seq").notNull().default(0),
    /** Sticky: a turn of this task read outside content (D-08). */
    tainted: boolean("tainted").notNull().default(false),
    /** D-12: the task already got its one nudge after a turn that neither continued nor finished. */
    nudged: boolean("nudged").notNull().default(false),
    lastPostTurn: integer("last_post_turn").notNull().default(1),
    lastPostAt: ts("last_post_at"),
    stoppedByUserId: uuid("stopped_by_user_id"),
  },
  (t) => [
    foreignKey({
      name: "bot_tasks_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "bot_tasks_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    /** Target of the processes' composite foreign key (FKs bypass RLS). */
    unique("bot_tasks_org_id_uq").on(t.organizationId, t.id),
    unique("bot_tasks_background_uq").on(
      t.organizationId,
      t.id,
      t.agentId,
      t.requesterUserId,
      t.conversationId,
    ),
    uniqueIndex("bot_tasks_one_active_idx")
      .on(
        t.organizationId,
        t.agentId,
        t.conversationId,
        sql`coalesce(${t.threadRootId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      )
      .where(sql`status in ('running','waiting')`),
    /** The tick's waiting scan (`app.due_bot_tasks`). */
    index("bot_tasks_due_idx").on(t.status, t.wakeAt).where(sql`status = 'waiting'`),
    /** The organization's active count at a start (PD-09). */
    index("bot_tasks_org_active_idx").on(t.organizationId).where(sql`status in ('running','waiting')`),
    check("bot_tasks_kind_check", sql`${t.kind} in ('task','research')`),
    check("bot_tasks_status_ck", sql`${t.status} in ('running','waiting','done','failed','stopped')`),
    // Every finished task has an outcome; an active one has none.
    check(
      "bot_tasks_outcome_ck",
      sql`(${t.outcome} is null) = (${t.status} in ('running','waiting')) and (${t.outcome} is null or ${t.outcome} in ('done','blocked','budget_turns','budget_time','daily_limit','access_lost','bot_unavailable','policy_off','stopped_by_person','no_progress','error'))`,
    ),
    check(
      "bot_tasks_wait_kind_ck",
      sql`${t.waitKind} is null or ${t.waitKind} in ('turn','timer','process','session','nudge')`,
    ),
    check("bot_tasks_goal_ck", sql`char_length(${t.goal}) between 1 and 200`),
    check(
      "bot_tasks_progress_ck",
      sql`${t.progress} is null or char_length(${t.progress}) between 1 and 500`,
    ),
    check(
      "bot_tasks_next_step_ck",
      sql`${t.nextStep} is null or char_length(${t.nextStep}) between 1 and 500`,
    ),
    check("bot_tasks_summary_ck", sql`${t.summary} is null or char_length(${t.summary}) between 1 and 1000`),
    check("bot_tasks_wait_ref_ck", sql`${t.waitRef} is null or char_length(${t.waitRef}) between 1 and 64`),
    check("bot_tasks_turns_used_ck", sql`${t.turnsUsed} >= 0`),
    check("bot_tasks_max_turns_ck", sql`${t.maxTurns} between 1 and 200`),
    check("bot_tasks_wait_seq_ck", sql`${t.waitSeq} >= 0`),
    check("bot_tasks_last_post_turn_ck", sql`${t.lastPostTurn} >= 0`),
    check(
      "bot_tasks_finished_at_ck",
      sql`(${t.finishedAt} is null) = (${t.status} in ('running','waiting'))`,
    ),
  ],
);

/**
 * Phase 07.17.1.1.2 (D-03, PD-05, PD-06; ADR-0042): a background sandbox process a task may wait for, linked when the
 * bot's `/sandbox/exec` started it in a task turn. sandboxd's `process` event ends it (`exited | killed | timed_out`,
 * ids and numbers only: never argv, a path or output); one still running past `deadline_at` is taken as `lost`.
 * Deleting the task deletes its rows; tenant isolation comes from post-migrate. Code review WR-02: an end that came
 * before its link (the command ended within milliseconds of its yield) is kept unlinked (`task_id` and `event_id`
 * null, never `running`) for the link to take; an unclaimed one is pruned after an hour.
 */
export const botTaskProcesses = appSchema.table(
  "bot_task_processes",
  {
    id: id(),
    organizationId: orgId(),
    /** Null only on an end not linked yet (code review WR-02). */
    taskId: uuid("task_id"),
    agentId: uuid("agent_id").notNull(),
    /** sandboxd's process id (`SandboxProcessId`). */
    processId: text("process_id").notNull(),
    /** The task turn whose exec started the process (null while unlinked). */
    eventId: uuid("event_id"),
    status: text("status", { enum: ["running", "exited", "killed", "timed_out", "lost"] })
      .notNull()
      .default("running"),
    exitCode: integer("exit_code"),
    durationMs: integer("duration_ms"),
    /** The exec's timeout plus a grace period: past it, a still-running row is taken as lost. */
    deadlineAt: ts("deadline_at").notNull(),
    createdAt: createdAt(),
    endedAt: ts("ended_at"),
    /** When the end was listed to the task's next turn (`finishedProcesses`). */
    reportedAt: ts("reported_at"),
  },
  (t) => [
    foreignKey({
      name: "bot_task_processes_task_fk",
      columns: [t.organizationId, t.taskId],
      foreignColumns: [botTasks.organizationId, botTasks.id],
    }).onDelete("cascade"),
    unique("bot_task_processes_process_uq").on(t.organizationId, t.agentId, t.processId),
    index("bot_task_processes_task_idx").on(t.organizationId, t.taskId),
    check(
      "bot_task_processes_status_ck",
      sql`${t.status} in ('running','exited','killed','timed_out','lost')`,
    ),
    check("bot_task_processes_process_id_ck", sql`char_length(${t.processId}) between 1 and 64`),
    check("bot_task_processes_duration_ms_ck", sql`${t.durationMs} is null or ${t.durationMs} >= 0`),
    // Code review WR-02: an unlinked row is an end waiting for its link: both ids or neither, and never running.
    check(
      "bot_task_processes_link_ck",
      sql`(${t.taskId} is null) = (${t.eventId} is null) and (${t.taskId} is not null or ${t.status} <> 'running')`,
    ),
    index("bot_task_processes_unlinked_idx").on(t.organizationId, t.endedAt).where(sql`task_id is null`),
  ],
);

/**
 * Agent Cards (AGENT-04, P-11), keyed by their message: the message body is the plain-text summary (search and
 * notifications keep working; card JSON never enters `search_tsv`). Only the posting agent updates a card, with
 * optimistic `version`; one decision per card.
 */
export const messageCards = appSchema.table(
  "message_cards",
  {
    messageId: uuid("message_id")
      .primaryKey()
      .references(() => messages.id, { onDelete: "cascade" }),
    organizationId: orgId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    /**
     * Phase 07.8 (UI-SPEC R1): `browser` is the platform-owned sign-in card (never an agent's own post). Phase
     * 07.17.1.1.2 (D-05): `task` is the platform-owned live card of a long bot task, likewise. Phase 07.19 (D-26,
     * D-39): `hr` is the platform-owned card of one HR route step (its rows are payouts and fundings), likewise. Phase
     * 07.24 (D-10): `question` is the platform-owned card of an agent's question (`agent_questions`), likewise. Phase
     * 07.26 (D-34, D-55): `profile` (the interview's profile the person confirms), `connector_offer` (a connector to
     * connect, propose or add) and `connector_setup` (a connector's setup steps), all platform-owned, likewise. Phase
     * 07.27 (D-12): `skill_draft` (a skill an agent drafted for the person to save), platform-owned, likewise.
     */
    kind: text("kind", {
      enum: [
        "work_zone",
        "approval",
        "report",
        "artifact",
        "automation",
        "deployment",
        "pr",
        "generic",
        "browser",
        "task",
        "hr",
        "question",
        "profile",
        "connector_offer",
        "connector_setup",
        "skill_draft",
        "work_project",
        "work_project_update",
        "mini_app_draft",
        "mini_app",
        // Phase 07.41 (D-03): the platform-owned connect card (`ocw_connect` / `ocw_connections`), one kind for its
        // five widgets; its state lives in `connect_requests`.
        "connect",
        // Phase 07.45 (D-25, D-36): the platform-owned skill suggestion card (`ocw_skill_find`); the DB check below
        // admits it since the 07.45 migration.
        "skill_suggestion",
        // Phase 34 (D-03, D-05): the platform-owned personal WhatsApp card (link, chat picker, draft to send).
        "whatsapp",
        // ADR-0151: a colleague's request.
        "person_request",
        // ADR-0151: the receipt of a trust level set by chat.
        "person_trust",
        // ADR-0185: the platform-owned card where the owner connects a computer or chooses a folder on it.
        "computer",
      ],
    }).notNull(),
    title: text("title").notNull(),
    fields: jsonb("fields").$type<Array<{ label: string; value: string }>>().notNull().default([]),
    status: text("status", {
      enum: ["info", "pending", "running", "succeeded", "failed", "cancelled"],
    }).notNull(),
    actions: jsonb("actions").$type<Array<Record<string, unknown>>>().notNull().default([]),
    version: integer("version").notNull().default(1),
    decision: text("decision", { enum: ["approved", "denied"] }),
    decidedBy: uuid("decided_by"),
    decidedAt: ts("decided_at"),
    /** Phase 07.2 (UI-SPEC R4): the decider's optional note, shown on the decision line (≤ 280). */
    decisionNote: text("decision_note"),
    /**
     * Phase 07.2 (D-08): composed and updated by the server (approval proposal cards); the posting agent may not
     * PATCH it.
     */
    platformOwned: boolean("platform_owned").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /**
     * Phase 07.6 (UI-SPEC R1, P-12): a short label shown instead of the status word ("Received") and up to three
     * notices (`{ tone: "warning" | "neutral", text }`), honoured by the API only on platform-owned cards.
     */
    statusLabel: text("status_label"),
    notices: jsonb("notices")
      .$type<Array<{ tone: "warning" | "neutral"; text: string }>>()
      .notNull()
      .default([]),
  },
  (t) => [
    index("message_cards_conv_idx").on(t.organizationId, t.conversationId),
    // ADR-0185: a computer that connects looks for its owner's waiting cards; almost no card is one.
    index("message_cards_computer_open_idx")
      .on(t.organizationId)
      .where(sql`${t.kind} = 'computer' and ${t.status} in ('pending','running')`),
    check(
      "message_cards_status_label_len_check",
      sql`${t.statusLabel} is null or char_length(${t.statusLabel}) between 1 and 24`,
    ),
    check(
      "message_cards_notices_check",
      sql`jsonb_typeof(${t.notices}) = 'array' and jsonb_array_length(${t.notices}) <= 3`,
    ),
    check(
      "message_cards_decision_note_len_check",
      sql`${t.decisionNote} is null or char_length(${t.decisionNote}) <= 280`,
    ),
    check(
      "message_cards_kind_check",
      sql`${t.kind} in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft','work_project','work_project_update','mini_app_draft','mini_app','connect','skill_suggestion','whatsapp','person_request','person_trust','computer')`,
    ),
    check(
      "message_cards_status_check",
      sql`${t.status} in ('info','pending','running','succeeded','failed','cancelled')`,
    ),
    check("message_cards_title_len_check", sql`char_length(${t.title}) <= 200`),
    check(
      "message_cards_decision_check",
      sql`${t.decision} is null or ${t.decision} in ('approved','denied')`,
    ),
  ],
);

/** Who follows a card (P-11): followers get a `card_updated` notification when its status changes. */
export const messageCardFollows = appSchema.table(
  "message_card_follows",
  {
    organizationId: orgId(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messageCards.messageId, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.userId] }),
    index("message_card_follows_user_idx").on(t.organizationId, t.userId),
  ],
);

// ---------------------------------------------------------------- board channels (Phase 07.1)

/** Board column categories (D-02): what a column means, whatever its name. */
const BOARD_COLUMN_CATEGORIES = sql`('backlog','started','done','cancelled')`;
/** Who a card is waiting on (D-02). */
const WAITING_ON = sql`('none','us','customer','both')`;

/**
 * Record templates (D-06, BOARD-06): typed fields, default columns and a naming rule for the boards created from them.
 * `unit_id` null = organization-wide. Names are unique per (organization, unit), case-insensitively; the index is
 * NULLS NOT DISTINCT (hand-added in the board_channels migration, drizzle 1.0.0-rc.4 has no builder for it), so two
 * organization-wide templates collide too. Template edits affect new boards only (`boards` keeps a snapshot).
 */
export const recordTemplates = appSchema.table(
  "record_templates",
  {
    id: id(),
    organizationId: orgId(),
    unitId: uuid("unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    prefix: text("prefix"),
    namingRule: text("naming_rule"),
    fields: jsonb("fields").$type<Array<Record<string, unknown>>>().notNull().default([]),
    columns: jsonb("columns").$type<Array<Record<string, unknown>>>().notNull().default([]),
    version: integer("version").notNull().default(1),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("record_templates_unit_idx").on(t.organizationId, t.unitId),
    uniqueIndex("record_templates_name_uq").on(t.organizationId, t.unitId, sql`lower(${t.name})`),
    check("record_templates_name_len_check", sql`char_length(${t.name}) between 1 and 80`),
    check("record_templates_prefix_check", sql`${t.prefix} is null or ${t.prefix} ~ '^[A-Z0-9]{1,8}$'`),
    check(
      "record_templates_naming_rule_len_check",
      sql`${t.namingRule} is null or char_length(${t.namingRule}) <= 120`,
    ),
  ],
);

/**
 * Board settings, one row per board channel (D-02, D-06, P-07): a SNAPSHOT of the template it was created from
 * (prefix, naming rule, fields), and the per-board card counter `last_number`, incremented by the card-create path.
 */
export const boards = appSchema.table(
  "boards",
  {
    conversationId: uuid("conversation_id")
      .primaryKey()
      .references(() => conversations.id, { onDelete: "cascade" }),
    organizationId: orgId(),
    templateId: uuid("template_id").references(() => recordTemplates.id, { onDelete: "set null" }),
    /** null = cards are not numbered with a prefix. */
    prefix: text("prefix"),
    /** null = titles are typed, or the description's first line. */
    namingRule: text("naming_rule"),
    fields: jsonb("fields").$type<Array<Record<string, unknown>>>().notNull().default([]),
    lastNumber: integer("last_number").notNull().default(0),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("boards_prefix_check", sql`${t.prefix} is null or ${t.prefix} ~ '^[A-Z0-9]{1,8}$'`),
    check(
      "boards_naming_rule_len_check",
      sql`${t.namingRule} is null or char_length(${t.namingRule}) <= 120`,
    ),
    check("boards_last_number_check", sql`${t.lastNumber} >= 0`),
  ],
);

/**
 * Board columns (D-02, BOARD-01). `rank` is a fractional-indexing key and is `COLLATE "C"` (hand-added in the
 * board_channels migration: drizzle 1.0.0-rc.4 has no collation builder), so SQL orders keys exactly as JavaScript's
 * default sort does (D-05). `default_waiting_on` applies when a card ENTERS the column; null keeps the card's state.
 * `external_state_id` is reserved for external sync (OPS-BL-04) and never written in 07.1.
 */
export const boardColumns = appSchema.table(
  "board_columns",
  {
    id: id(),
    organizationId: orgId(),
    /** The board channel; a column exists only on a board (`board_columns_board_fk` → `boards`). */
    conversationId: uuid("conversation_id").notNull(),
    name: text("name").notNull(),
    rank: text("rank").notNull(),
    category: text("category", { enum: ["backlog", "started", "done", "cancelled"] }).notNull(),
    defaultWaitingOn: text("default_waiting_on", { enum: ["none", "us", "customer", "both"] }),
    externalStateId: text("external_state_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "board_columns_board_fk",
      columns: [t.conversationId],
      foreignColumns: [boards.conversationId],
    }).onDelete("cascade"),
    /** Target of `board_cards_column_fk`: a card's column belongs to the card's board. */
    unique("board_columns_id_conversation_uq").on(t.id, t.conversationId),
    index("board_columns_conv_idx").on(t.organizationId, t.conversationId),
    uniqueIndex("board_columns_conv_name_uq").on(t.conversationId, sql`lower(${t.name})`),
    check("board_columns_category_check", sql`${t.category} in ${BOARD_COLUMN_CATEGORIES}`),
    check(
      "board_columns_default_waiting_on_check",
      sql`${t.defaultWaitingOn} is null or ${t.defaultWaitingOn} in ${WAITING_ON}`,
    ),
    check("board_columns_name_len_check", sql`char_length(${t.name}) between 1 and 60`),
    check("board_columns_rank_len_check", sql`char_length(${t.rank}) between 1 and 128`),
  ],
);

/**
 * Board cards (D-02, BOARD-02), keyed by their root message: a card IS the root of a normal thread and dies with it.
 * The message body is the plain-text summary, so search works unchanged. `rank` is `COLLATE "C"` (hand-added, see
 * `board_columns`), and so is the column order index. A column with cards cannot be deleted (restrict): its cards
 * move first (P-09). `number` comes from `boards.last_number` and is unique per board. `external_ref` is reserved.
 */
export const boardCards = appSchema.table(
  "board_cards",
  {
    messageId: uuid("message_id").primaryKey(),
    organizationId: orgId(),
    /** The board channel. Its root message, its column and its board all share it (composite FKs below). */
    conversationId: uuid("conversation_id").notNull(),
    columnId: uuid("column_id").notNull(),
    rank: text("rank").notNull(),
    waitingOn: text("waiting_on", { enum: ["none", "us", "customer", "both"] })
      .notNull()
      .default("none"),
    title: text("title").notNull(),
    titleSource: text("title_source", { enum: ["user", "heuristic", "auto"] })
      .notNull()
      .default("heuristic"),
    description: text("description").notNull().default(""),
    number: integer("number"),
    fields: jsonb("fields").$type<Record<string, unknown>>().notNull().default({}),
    externalRef: text("external_ref"),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    movedAt: ts("moved_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "board_cards_message_fk",
      columns: [t.messageId, t.conversationId],
      foreignColumns: [messages.id, messages.conversationId],
    }).onDelete("cascade"),
    foreignKey({
      name: "board_cards_column_fk",
      columns: [t.columnId, t.conversationId],
      foreignColumns: [boardColumns.id, boardColumns.conversationId],
    }).onDelete("restrict"),
    foreignKey({
      name: "board_cards_board_fk",
      columns: [t.conversationId],
      foreignColumns: [boards.conversationId],
    }).onDelete("cascade"),
    index("board_cards_column_rank_idx").on(
      t.organizationId,
      t.conversationId,
      t.columnId,
      sql`${t.rank} COLLATE "C"`,
    ),
    uniqueIndex("board_cards_number_uq").on(t.conversationId, t.number).where(sql`number is not null`),
    /** Phase 07.6: target of `watched_records_card_fk` (a watched card belongs to the record's board channel). */
    unique("board_cards_org_message_conv_uq").on(t.organizationId, t.messageId, t.conversationId),
    unique("board_cards_message_conversation_uq").on(t.messageId, t.conversationId),
    check("board_cards_waiting_on_check", sql`${t.waitingOn} in ${WAITING_ON}`),
    check("board_cards_title_source_check", sql`${t.titleSource} in ('user','heuristic','auto')`),
    check("board_cards_title_len_check", sql`char_length(${t.title}) between 1 and 200`),
    check("board_cards_rank_len_check", sql`char_length(${t.rank}) between 1 and 128`),
    check("board_cards_number_check", sql`${t.number} is null or ${t.number} > 0`),
  ],
);

// ---------------------------------------------------------------- memory and approvals (Phase 07.2)

/** Who wrote a memory file or revision (D-01). */
const MEMORY_AUTHOR_KINDS = sql`('user','agent','system')`;
/** File size limit (D-01, research A1): 256 KiB of UTF-8. */
const MEMORY_FILE_MAX_BYTES = 262_144;

/**
 * Memory scopes (D-01, D-08, MEM-01): `personal` = one (bot, human) pair, `agent` = a bot's notebook, `unit` = a
 * department, team or project, `org` = the organization; one scope per anchor (partial unique indexes).
 * `personal_owner_user_id` is set by a SECURITY DEFINER trigger in `sql/post-migrate.sql` (never by the application:
 * personal → `owner_user_id`; a personal bot's notebook → the bot's owner; otherwise NULL) and the RESTRICTIVE
 * `personal_owner_only` policy there hides the row from every session whose `app.user_id` is not that owner, admins
 * included (ADR-0010). A scope's identity (kind and anchors) is immutable. A unit with memory is not deleted by the API
 * (`unit_has_memory`); the FK cascades for the database's own consistency. `origin = legacy_notes` marks the scopes
 * the `memory_notes_backfill` migration created from `agent_memories`.
 */
export const memoryScopes = appSchema.table(
  "memory_scopes",
  {
    id: id(),
    organizationId: orgId(),
    kind: text("kind", { enum: ["personal", "agent", "unit", "org"] }).notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    ownerUserId: uuid("owner_user_id"),
    unitId: uuid("unit_id").references(() => orgUnits.id, { onDelete: "cascade" }),
    personalOwnerUserId: uuid("personal_owner_user_id"),
    origin: text("origin", { enum: ["app", "legacy_notes"] })
      .notNull()
      .default("app"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("memory_scopes_org_id_uq").on(t.organizationId, t.id),
    uniqueIndex("memory_scopes_personal_uq")
      .on(t.organizationId, t.agentId, t.ownerUserId)
      .where(sql`kind = 'personal'`),
    uniqueIndex("memory_scopes_agent_uq").on(t.organizationId, t.agentId).where(sql`kind = 'agent'`),
    uniqueIndex("memory_scopes_unit_uq").on(t.organizationId, t.unitId).where(sql`kind = 'unit'`),
    uniqueIndex("memory_scopes_org_uq").on(t.organizationId).where(sql`kind = 'org'`),
    check("memory_scopes_kind_check", sql`${t.kind} in ('personal','agent','unit','org')`),
    check(
      "memory_scopes_shape_check",
      sql`(${t.kind} = 'personal' and ${t.agentId} is not null and ${t.ownerUserId} is not null and ${t.unitId} is null)
        or (${t.kind} = 'agent' and ${t.agentId} is not null and ${t.ownerUserId} is null and ${t.unitId} is null)
        or (${t.kind} = 'unit' and ${t.unitId} is not null and ${t.agentId} is null and ${t.ownerUserId} is null)
        or (${t.kind} = 'org' and ${t.agentId} is null and ${t.ownerUserId} is null and ${t.unitId} is null)`,
    ),
    check("memory_scopes_origin_check", sql`${t.origin} in ('app','legacy_notes')`),
  ],
);

/**
 * Memory files (D-01, MEM-01): virtual Markdown files with repo-style relative paths (the grammar lives in contracts,
 * `parseMemoryPath`); folders derive from paths. One LIVE file per case-insensitive path per scope; deletes are soft.
 * `version` is the optimistic-concurrency counter, matching the latest revision. `personal_owner_user_id` is copied
 * from the scope by the post-migrate trigger. `search_tsv` (a STORED generated tsvector over the path words and the
 * content, the three ADR-0016 configurations) is hand-written in the memory_files migration and kept OUT of this
 * schema like `messages.search_tsv`.
 */
export const memoryFiles = appSchema.table(
  "memory_files",
  {
    id: id(),
    organizationId: orgId(),
    scopeId: uuid("scope_id")
      .notNull()
      .references(() => memoryScopes.id, { onDelete: "cascade" }),
    personalOwnerUserId: uuid("personal_owner_user_id"),
    path: text("path").notNull(),
    content: text("content").notNull(),
    version: integer("version").notNull().default(1),
    bytes: integer("bytes").notNull(),
    deletedAt: ts("deleted_at"),
    updatedByKind: text("updated_by_kind", { enum: ["user", "agent", "system"] }).notNull(),
    updatedById: uuid("updated_by_id"),
    onBehalfOfUserId: uuid("on_behalf_of_user_id"),
    /**
     * Phase 07.26 (D-17, D-57): the file holds content from outside (an import from another assistant): reading it
     * taints the turn. Set by imports, sticky across update, rename and restore by any actor; only the person's Mark as
     * reviewed clears it (plan 24). False for every file stored before 07.26.
     */
    outsideContent: boolean("outside_content").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("memory_files_org_id_scope_uq").on(t.organizationId, t.id, t.scopeId),
    uniqueIndex("memory_files_scope_path_uq")
      .on(t.scopeId, sql`lower(${t.path})`)
      .where(sql`deleted_at is null`),
    index("memory_files_scope_idx").on(t.organizationId, t.scopeId).where(sql`deleted_at is null`),
    check(
      "memory_files_content_size_check",
      sql`octet_length(${t.content}) <= ${sql.raw(String(MEMORY_FILE_MAX_BYTES))}`,
    ),
    check("memory_files_path_len_check", sql`char_length(${t.path}) <= 255`),
    check("memory_files_updated_by_kind_check", sql`${t.updatedByKind} in ${MEMORY_AUTHOR_KINDS}`),
  ],
);

/**
 * Approval requests (D-05, D-08, MEM-06): the generic approve-and-apply primitive. `server_apply` = the server applies
 * the approved action itself (memory proposals); `grant` = a one-use grant consumed later (07.5). `action_hash` is the
 * SHA-256 of the exact action the approver saw; the decision must present it. Kinds are dotted ids registered by the
 * approval module (`memory.write`). One approval per card message.
 */
export const approvalRequests = appSchema.table(
  "approval_requests",
  {
    id: id(),
    organizationId: orgId(),
    kind: text("kind").notNull(),
    mode: text("mode", { enum: ["server_apply", "grant"] }).notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: uuid("resource_id").notNull(),
    actionHash: text("action_hash").notNull(),
    status: text("status", { enum: ["pending", "approved", "denied", "applied", "failed", "expired"] })
      .notNull()
      .default("pending"),
    requestedByAgentId: uuid("requested_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    requestedForUserId: uuid("requested_for_user_id"),
    eventId: uuid("event_id"),
    cardMessageId: uuid("card_message_id").references(() => messages.id, { onDelete: "set null" }),
    decidedBy: uuid("decided_by"),
    decidedAt: ts("decided_at"),
    decisionNote: text("decision_note"),
    /** 07.31 predictions are observations only. Null identifies a request predating shadow. */
    shadowReason: text("shadow_reason", { enum: ["eligible", "excluded", "incidents", "external_feedback"] }),
    reportedEditedAt: ts("reported_edited_at"),
    undoneAt: ts("undone_at"),
    cardWarnings: text("card_warnings").array().notNull().default(sql`'{}'::text[]`),
    consumedAt: ts("consumed_at"),
    appliedAt: ts("applied_at"),
    resultCode: text("result_code"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    /**
     * ADR-0150: the requester's own message that approved this request in the chat, and what it covered. `answer` is a
     * reply to the waiting card. A plain ledger id (no foreign key): the record outlives a deleted message.
     */
    consentMessageId: uuid("consent_message_id"),
    consentScope: text("consent_scope", { enum: ["once", "ongoing", "answer"] }),
    /** The action without its row ids, so one message never approves the same action twice. */
    consentDigest: text("consent_digest"),
  },
  (t) => [
    check(
      "approval_requests_consent_ck",
      sql`(${t.consentMessageId} is null) = (${t.consentScope} is null) and (${t.consentMessageId} is null) = (${t.consentDigest} is null) and (${t.consentScope} is null or ${t.consentScope} in ('once','ongoing','answer'))`,
    ),
    uniqueIndex("approval_requests_consent_uq")
      .on(t.organizationId, t.consentMessageId, t.kind, t.consentDigest)
      .where(sql`consent_message_id is not null`),
    unique("approval_requests_org_id_uq").on(t.organizationId, t.id),
    index("approval_requests_decisions_idx")
      .on(t.organizationId, t.requestedForUserId, t.decidedAt)
      .where(sql`decided_at is not null`),
    check(
      "approval_requests_shadow_ck",
      sql`${t.shadowReason} is null or ${t.shadowReason} in ('eligible','excluded','incidents','external_feedback')`,
    ),
    unique("approval_requests_background_uq").on(
      t.organizationId,
      t.id,
      t.requestedForUserId,
      t.requestedByAgentId,
    ),
    index("approval_requests_status_idx").on(t.organizationId, t.status, t.expiresAt),
    index("approval_requests_resource_idx").on(t.organizationId, t.kind, t.resourceId),
    uniqueIndex("approval_requests_card_message_uq")
      .on(t.cardMessageId)
      .where(sql`card_message_id is not null`),
    check("approval_requests_mode_check", sql`${t.mode} in ('server_apply','grant')`),
    check(
      "approval_requests_status_check",
      sql`${t.status} in ('pending','approved','denied','applied','failed','expired')`,
    ),
    check("approval_requests_action_hash_check", sql`${t.actionHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "approval_requests_decision_note_len_check",
      sql`${t.decisionNote} is null or char_length(${t.decisionNote}) <= 280`,
    ),
    check("approval_requests_card_warnings_check", sql`cardinality(${t.cardWarnings}) <= 3`),
  ],
);

/**
 * Memory file revisions (D-01, MEM-01): append-only history, one row per change (UPDATE and TRUNCATE revoked from the
 * app role in post-migrate; DELETE stays for cascades and a personal "forget"). `personal_owner_user_id` is copied
 * from the file by the post-migrate trigger, which also refuses a `scope_id` other than the file's.
 */
export const memoryFileRevisions = appSchema.table(
  "memory_file_revisions",
  {
    id: id(),
    organizationId: orgId(),
    fileId: uuid("file_id")
      .notNull()
      .references(() => memoryFiles.id, { onDelete: "cascade" }),
    scopeId: uuid("scope_id").notNull(),
    personalOwnerUserId: uuid("personal_owner_user_id"),
    version: integer("version").notNull(),
    op: text("op", { enum: ["create", "update", "append", "rename", "delete", "restore"] }).notNull(),
    path: text("path").notNull(),
    content: text("content").notNull(),
    linesAdded: integer("lines_added").notNull().default(0),
    linesRemoved: integer("lines_removed").notNull().default(0),
    authorKind: text("author_kind", { enum: ["user", "agent", "system"] }).notNull(),
    authorId: uuid("author_id"),
    onBehalfOfUserId: uuid("on_behalf_of_user_id"),
    approvalRequestId: uuid("approval_request_id"),
    /** Phase 07.26 (D-17, D-57): the file's `outside_content` flag as of this revision (kept on every revision). */
    outsideContent: boolean("outside_content").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    // Named by hand: drizzle's generated name for this pair exceeds 63 bytes and gets a hash.
    foreignKey({
      name: "memory_file_revisions_approval_fk",
      columns: [t.approvalRequestId],
      foreignColumns: [approvalRequests.id],
    }).onDelete("set null"),
    unique("memory_file_revisions_file_version_uq").on(t.fileId, t.version),
    index("memory_file_revisions_scope_idx").on(t.organizationId, t.scopeId),
    check(
      "memory_file_revisions_op_check",
      sql`${t.op} in ('create','update','append','rename','delete','restore')`,
    ),
    check("memory_file_revisions_author_kind_check", sql`${t.authorKind} in ${MEMORY_AUTHOR_KINDS}`),
  ],
);

/**
 * Memory proposals (D-08, MEM-05/06): what an agent asked to write into a shared scope, immutable once stored (UPDATE
 * and TRUNCATE revoked); its approval request points at it (`resource_id`). `findings` are the detector's masked
 * findings; `reader_count` is how many people could read the change; `tainted` = the turn read untrusted content.
 */
export const memoryProposals = appSchema.table(
  "memory_proposals",
  {
    id: id(),
    growthSuggestionId: uuid("growth_suggestion_id"),
    organizationId: orgId(),
    scopeId: uuid("scope_id")
      .notNull()
      .references(() => memoryScopes.id, { onDelete: "cascade" }),
    personalOwnerUserId: uuid("personal_owner_user_id"),
    fileId: uuid("file_id").references(() => memoryFiles.id, { onDelete: "set null" }),
    spill: jsonb("spill").$type<{ path: string; content: string }>(),
    path: text("path").notNull(),
    op: text("op", { enum: ["create", "replace", "append"] }).notNull(),
    baseVersion: integer("base_version"),
    content: text("content").notNull(),
    contentSha256: text("content_sha256").notNull(),
    findings: jsonb("findings").$type<Array<Record<string, unknown>>>().notNull().default([]),
    readerCount: integer("reader_count").notNull(),
    tainted: boolean("tainted").notNull(),
    /** ID-only authorizing context for a delayed workspace review. Never a grant in itself. */
    workspaceReview: jsonb("workspace_review").$type<Record<string, unknown>>(),
    reason: text("reason"),
    requestedByAgentId: uuid("requested_by_agent_id").references(() => agents.id, { onDelete: "cascade" }),
    requestedForUserId: uuid("requested_for_user_id"),
    eventId: uuid("event_id"),
    conversationId: uuid("conversation_id"),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "memory_proposals_spill_ck",
      sql`${t.spill} is null or coalesce((lower(${t.path})='memory.md' and jsonb_typeof(${t.spill})='object' and (${t.spill}->>'path') ~ '^topics/main-[0-9a-f-]{36}[.]md$' and octet_length(${t.content})<=8192 and octet_length(${t.spill}->>'content') between 1 and 262144),false)`,
    ),
    foreignKey({
      name: "memory_proposals_growth_fk",
      columns: [t.organizationId, t.growthSuggestionId],
      foreignColumns: [memoryGrowthSuggestions.organizationId, memoryGrowthSuggestions.id],
    }),
    uniqueIndex("memory_proposals_growth_uq")
      .on(t.organizationId, t.growthSuggestionId)
      .where(sql`growth_suggestion_id is not null`),
    index("memory_proposals_scope_idx").on(t.organizationId, t.scopeId),
    check("memory_proposals_op_check", sql`${t.op} in ('create','replace','append')`),
    check(
      "memory_proposals_content_size_check",
      sql`octet_length(${t.content}) <= ${sql.raw(String(MEMORY_FILE_MAX_BYTES))}`,
    ),
    check("memory_proposals_reason_len_check", sql`${t.reason} is null or char_length(${t.reason}) <= 280`),
  ],
);

// ---------------------------------------------------------------- per-member connectors, keychain, templates (07.4)

/**
 * The OAuth client OCW uses towards one authorization server of a `per_member_oauth` connector (D-02), keyed by the
 * AS `issuer` as the MCP authorization spec requires. `client_id` is public; a confidential client's secret is the
 * sealed `client_secret_id` row (kind `mcp_credential`), never a value here. `method` = how the client was obtained.
 * Deleting the connector cascades here; its secret row stays for the API to delete (it does, in the same tx).
 */
export const connectorOAuthClients = appSchema.table(
  "connector_oauth_clients",
  {
    id: id(),
    organizationId: orgId(),
    serverId: uuid("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    issuer: text("issuer").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretId: uuid("client_secret_id").references(() => secrets.id, { onDelete: "set null" }),
    method: text("method", { enum: ["pre_registered", "cimd", "dcr"] }).notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("connector_oauth_clients_server_issuer_uq").on(t.serverId, t.issuer),
    index("connector_oauth_clients_org_idx").on(t.organizationId),
    check("connector_oauth_clients_method_check", sql`${t.method} in ('pre_registered','cimd','dcr')`),
  ],
);

/**
 * A member's explicit, audited choice to let a bot use their account (a connector or a personal key) in one shared
 * conversation (D-03, CONN-03). `readers_at_grant` = how many people could read the results when they chose. One
 * ACTIVE share per (member, conversation, resource); a revoke frees the slot. `resource_id` is the member's own
 * `connector_accounts` id (custody member) or a `vault_items` id per `resource_kind` (checked by the API; deleting the
 * resource leaves an inert row).
 */
export const memberAccountShares = appSchema.table(
  "member_account_shares",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    resourceKind: text("resource_kind", { enum: ["connector", "vault_item"] }).notNull(),
    resourceId: uuid("resource_id").notNull(),
    readersAtGrant: integer("readers_at_grant").notNull(),
    grantedAt: ts("granted_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    uniqueIndex("member_account_shares_active_uq")
      .on(t.userId, t.conversationId, t.resourceKind, t.resourceId)
      .where(sql`revoked_at is null`),
    index("member_account_shares_conversation_idx").on(t.organizationId, t.conversationId),
    check("member_account_shares_resource_kind_check", sql`${t.resourceKind} in ('connector','vault_item')`),
    check("member_account_shares_readers_check", sql`${t.readersAtGrant} >= 0`),
  ],
);

/** Where a keychain value lives (AGENTS principle 8): the same shape as `model_providers.secret_ref`. */
export type VaultSecretRef =
  | { provider: "db"; secretId: string; organizationId: string }
  | { provider: "env"; key: string }
  | { provider: "file"; path: string }
  | { provider: "openbao"; mount: string; path: string; field: string };

/**
 * Keychain items (D-04, CONN-05): a credential an agent uses BY HANDLE through `ocw_http_request`; the API injects it
 * only towards `allowed_hosts`. `personal` = one member's (`owner_user_id`, no unit); `unit` = a department, team or
 * project (`unit_id`, null = the organization; no owner). The value is never here: `secret_ref` is a SecretReference
 * (this phase: `db`, a sealed `app.secrets` row of kind `vault_item`). `value_updated_at` changes only when the value
 * is replaced (UI-SPEC R3). Handles (`k_` + 10 base32) are stable and unique per organization.
 */
export const vaultItems = appSchema.table(
  "vault_items",
  {
    id: id(),
    organizationId: orgId(),
    scope: text("scope", { enum: ["personal", "unit"] }).notNull(),
    ownerUserId: uuid("owner_user_id"),
    unitId: uuid("unit_id").references(() => orgUnits.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    handle: text("handle").notNull(),
    kind: text("kind", { enum: ["api_key", "basic", "oauth"] }).notNull(),
    /** `{ header, scheme: "bearer" | "basic" | "raw" }`: how the value is sent; never the value. */
    injection: jsonb("injection").$type<{ header: string; scheme: "bearer" | "basic" | "raw" }>().notNull(),
    allowedHosts: text("allowed_hosts").array().notNull(),
    allowedPathPrefix: text("allowed_path_prefix"),
    /** Kind `oauth` (client credentials): the token endpoint; its host must be in `allowed_hosts`. */
    tokenUrl: text("token_url"),
    secretRef: jsonb("secret_ref").$type<VaultSecretRef>().notNull(),
    revision: integer("revision").notNull().default(1),
    valueUpdatedAt: ts("value_updated_at").notNull().defaultNow(),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [
    unique("vault_items_owner_item_uq").on(t.organizationId, t.id, t.ownerUserId),
    check("vault_items_revision_ck", sql`${t.revision}>0`),
    unique("vault_items_org_handle_uq").on(t.organizationId, t.handle),
    /** Phase 07.6: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("vault_items_org_id_uq").on(t.organizationId, t.id),
    index("vault_items_owner_idx").on(t.organizationId, t.ownerUserId).where(sql`scope = 'personal'`),
    index("vault_items_unit_idx").on(t.organizationId, t.unitId).where(sql`scope = 'unit'`),
    check("vault_items_scope_check", sql`${t.scope} in ('personal','unit')`),
    check(
      "vault_items_scope_owner_check",
      sql`(${t.scope} = 'personal' and ${t.ownerUserId} is not null and ${t.unitId} is null)
        or (${t.scope} = 'unit' and ${t.ownerUserId} is null)`,
    ),
    check("vault_items_kind_check", sql`${t.kind} in ('api_key','basic','oauth')`),
    check("vault_items_handle_check", sql`${t.handle} ~ '^k_[a-z2-7]{10}$'`),
    check("vault_items_name_len_check", sql`char_length(${t.name}) between 1 and 80`),
    check("vault_items_allowed_hosts_check", sql`cardinality(${t.allowedHosts}) between 1 and 16`),
    check("vault_items_injection_check", sql`jsonb_typeof(${t.injection}) = 'object'`),
    // A reference, never a value: an object naming one of the SecretStore providers.
    check(
      "vault_items_secret_ref_check",
      sql`jsonb_typeof(${t.secretRef}) = 'object'
        and coalesce(${t.secretRef} ->> 'provider', '') in ('db','env','file','openbao')`,
    ),
  ],
);

/** Which keychain items a bot may use (D-04): the agent sees only their handles. */
export const agentVaultGrants = appSchema.table(
  "agent_vault_grants",
  {
    organizationId: orgId(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    vaultItemId: uuid("vault_item_id")
      .notNull()
      .references(() => vaultItems.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.agentId, t.vaultItemId] }),
    index("agent_vault_grants_item_idx").on(t.organizationId, t.vaultItemId),
  ],
);

/**
 * Agent templates (D-05, CONN-06): unit-scoped (`unit_id` null = the organization), versioned. Members start a
 * personal bot from `current_version` (a fork: `agents.template_id` / `template_version`). RESTRICT: a unit with
 * templates cannot be deleted.
 */
export const agentTemplates = appSchema.table(
  "agent_templates",
  {
    id: id(),
    organizationId: orgId(),
    unitId: uuid("unit_id").references(() => orgUnits.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    currentVersion: integer("current_version").notNull(),
    archivedAt: ts("archived_at"),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("agent_templates_unit_idx").on(t.organizationId, t.unitId),
    check("agent_templates_current_version_check", sql`${t.currentVersion} >= 1`),
    check("agent_templates_name_len_check", sql`char_length(${t.name}) between 1 and 80`),
    check("agent_templates_description_len_check", sql`char_length(${t.description}) <= 500`),
  ],
);

/**
 * One published version of a template (D-05): what a started bot copies. Written once by the API, never edited.
 * `tool_grants` = `[{ sourceKind, sourceId, toolName }]`; `unit_vault_item_ids` = unit keys granted on start.
 */
export const agentTemplateVersions = appSchema.table(
  "agent_template_versions",
  {
    organizationId: orgId(),
    templateId: uuid("template_id")
      .notNull()
      .references(() => agentTemplates.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    instructions: text("instructions").notNull(),
    modelProvider: text("model_provider", {
      enum: ["anthropic", "openai", "openrouter", "openai-compatible", "openai-codex", "mock"],
    }).notNull(),
    modelId: text("model_id").notNull(),
    capabilities: jsonb("capabilities").$type<Record<string, unknown>>().notNull(),
    toolGrants: jsonb("tool_grants")
      .$type<Array<{ sourceKind: "mcp" | "plugin"; sourceId: string; toolName: string }>>()
      .notNull()
      .default([]),
    requiredConnectorIds: uuid("required_connector_ids").array().notNull().default(sql`'{}'::uuid[]`),
    unitVaultItemIds: uuid("unit_vault_item_ids").array().notNull().default(sql`'{}'::uuid[]`),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.templateId, t.version] }),
    index("agent_template_versions_org_idx").on(t.organizationId),
    check("agent_template_versions_version_check", sql`${t.version} >= 1`),
    check(
      "agent_template_versions_tool_grants_check",
      sql`jsonb_typeof(${t.toolGrants}) = 'array' and jsonb_array_length(${t.toolGrants}) <= 64`,
    ),
    check(
      "agent_template_versions_ids_check",
      sql`cardinality(${t.requiredConnectorIds}) <= 16 and cardinality(${t.unitVaultItemIds}) <= 16`,
    ),
  ],
);

// ---------------------------------------------------------------- per-tool approvals, Work Zone proposals (07.5)

/** A lowercase hex SHA-256 (64 characters). */
const SHA256_HEX = sql.raw(`'^[0-9a-f]{64}$'`);
/** Stored tool arguments (D-04, `TOOL_APPROVAL_LIMITS.argumentsBytes`): bytes of the canonical JSON in UTF-8. */
const TOOL_ARGUMENTS_MAX_BYTES = 32_768;
/** Approvers a `users` rule may name (`TOOL_APPROVAL_LIMITS.approverUsersMax`). */
const APPROVER_USERS_MAX = 20;
/** A proposed Work Zone prompt (`WORK_ZONE_PROPOSAL_LIMITS.promptChars`). */
const PROPOSAL_PROMPT_MAX_CHARS = 50_000;

/**
 * Per-tool approval policies (D-01, APPROVE-01, P-04): which agent tool calls need a person first. `scope_unit_id`
 * null = the organization, otherwise the unit subtree (as `permission_rules`). `tool_pattern` is an exact approvable
 * tool name or `<safe>__*` (every tool of one connector); the grammar lives in contracts (`ToolPattern`). `mode`:
 * `never` (stated default), `always`, `when_tainted` (only when the turn read untrusted content); the strictest
 * applicable rule wins. `approver_kind`: `requester` (the person the bot acts for), `users` (the 1–20 people in
 * `approver_user_ids`), `unit_leads` (leads of the rule's unit, so a unit rule only) or `admins` (live org admins).
 * One rule per (organization, scope, pattern), the organization scope included (NULLS NOT DISTINCT). `version` is the
 * optimistic-concurrency counter of the policy routes. Never holds tool arguments.
 */
export const toolApprovalPolicies = appSchema.table(
  "tool_approval_policies",
  {
    id: id(),
    organizationId: orgId(),
    scopeUserId: uuid("scope_user_id"),
    scopeUnitId: uuid("scope_unit_id"),
    toolPattern: text("tool_pattern").notNull(),
    mode: text("mode", { enum: ["never", "always", "when_tainted"] }).notNull(),
    approverKind: text("approver_kind", { enum: ["requester", "users", "unit_leads", "admins"] })
      .notNull()
      .default("requester"),
    quorum: jsonb("quorum"),
    approverUserIds: uuid("approver_user_ids").array().notNull().default(sql`'{}'::uuid[]`),
    reusableScopes: text("reusable_scopes", { enum: ["task", "hour", "always"] })
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    version: integer("version").notNull().default(1),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "tool_approval_policies_personal_mode_check",
      sql`${t.scopeUserId} is null or (${t.mode} in ('always','when_tainted') and ${t.approverKind} = 'requester')`,
    ),
    check(
      "tool_approval_policies_personal_scope_check",
      sql`${t.scopeUserId} is null or ${t.scopeUnitId} is null`,
    ),
    // Composite with the organization (FKs bypass RLS): a rule never names another organization's unit.
    foreignKey({
      name: "tool_approval_policies_unit_fk",
      columns: [t.organizationId, t.scopeUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    unique("tool_approval_policies_scope_pattern_uq")
      .on(t.organizationId, t.scopeUnitId, t.scopeUserId, t.toolPattern)
      .nullsNotDistinct(),
    /** Target of `tool_call_approvals_policy_fk`. */
    check(
      "tool_approval_quorum_ck",
      sql`${t.version}>0 and (${t.quorum} is null or (${t.mode}='always' and cardinality(${t.reusableScopes})=0 and jsonb_typeof(${t.quorum})='object'))`,
    ),
    check(
      "tool_approval_reuse_ck",
      sql`cardinality(${t.reusableScopes})=0 or
      (${t.mode}='always' and ${t.approverKind}='requester' and cardinality(${t.reusableScopes})<=3
      and ${t.reusableScopes} <@ array['task','hour','always']::text[])`,
    ),
    unique("tool_approval_policies_org_id_uq").on(t.organizationId, t.id),
    check("tool_approval_policies_mode_check", sql`${t.mode} in ('never','always','when_tainted')`),
    check(
      "tool_approval_policies_approver_kind_check",
      sql`${t.approverKind} in ('requester','users','unit_leads','admins')`,
    ),
    check(
      "tool_approval_policies_approvers_check",
      sql`array_position(${t.approverUserIds}, null) is null and case when ${t.approverKind} = 'users'
        then cardinality(${t.approverUserIds}) between 1 and ${sql.raw(String(APPROVER_USERS_MAX))}
        else cardinality(${t.approverUserIds}) = 0 end`,
    ),
    check(
      "tool_approval_policies_unit_leads_scope_check",
      sql`${t.approverKind} <> 'unit_leads' or ${t.scopeUnitId} is not null`,
    ),
    check(
      "tool_approval_policies_never_requester_check",
      sql`${t.mode} <> 'never' or ${t.approverKind} = 'requester'`,
    ),
    check("tool_approval_policies_version_check", sql`${t.version} >= 1`),
    check(
      "tool_approval_policies_tool_pattern_len_check",
      sql`char_length(${t.toolPattern}) between 1 and 200`,
    ),
  ],
);

/**
 * The stored action behind a `tool.call` approval (D-02, D-04, APPROVE-02, P-05, P-09): the resource of the 07.2
 * `approval_requests` row (`resource_id`). `arguments_canonical` is the RFC 8785 canonical JSON of the call's arguments
 * and the ONLY place tool arguments are ever stored (never in audit rows, logs, `agent_tool_calls`, realtime events or
 * summary cards); `arguments_sha256` is its hash and `action_hash` the 07.2 hash over (agent, requester, conversation,
 * tool, arguments_sha256), recomputed from this row at every decision and grant use. `tainted` = the requesting turn
 * had read untrusted content (its re-run starts tainted). A client retry with the same (event, tool call id) finds the
 * same row. Immutable once stored (trigger in the migration): only `policy_id` may be cleared, by the policy's
 * deletion. Readable by the deciders and the requester through the approval view (tenant RLS here).
 */
export const toolCallApprovals = appSchema.table(
  "tool_call_approvals",
  {
    id: id(),
    organizationId: orgId(),
    /** Immutable hash input. Keep the id after disconnect so a lost account can never select a replacement. */
    connectionId: uuid("connection_id"),
    agentId: uuid("agent_id").notNull(),
    requestedForUserId: uuid("requested_for_user_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    threadRootMessageId: uuid("thread_root_message_id"),
    /** The requesting turn (`agent_turns.event_id`). */
    eventId: uuid("event_id").notNull(),
    toolCallId: text("tool_call_id"),
    tool: text("tool").notNull(),
    sourceKind: text("source_kind", { enum: ["builtin", "mcp", "plugin", "vault"] }).notNull(),
    sourceId: uuid("source_id"),
    /** Domain or connector safe name, as in `agent_tool_calls.target`; never a full URL with query. */
    target: text("target"),
    argumentsCanonical: text("arguments_canonical").notNull(),
    argumentsSha256: text("arguments_sha256").notNull(),
    actionHash: text("action_hash").notNull(),
    tainted: boolean("tainted").notNull(),
    /** The rule that required the approval; a deleted rule only unlinks. */
    policyId: uuid("policy_id"),
    /**
     * 07.8 (D-11, D-13, ADR-0029): the action runs with the requester's own signed-in session (the member-session
     * floor), so the requester alone decides it, whatever rule applies; part of the action hash when true.
     */
    requesterDecides: boolean("requester_decides").notNull().default(false),
    /** Binding to the live connector, account, policy and tool schema when the action was requested. */
    consentBinding: text("consent_binding"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("tool_call_approvals_org_id_uq").on(t.organizationId, t.id),
    // Composite with the organization (FKs bypass RLS). The migration narrows the policy action to
    // `SET NULL ("policy_id")` (PostgreSQL 15+; no drizzle builder), so a deleted rule never nulls `organization_id`.
    foreignKey({
      name: "tool_call_approvals_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "tool_call_approvals_policy_fk",
      columns: [t.organizationId, t.policyId],
      foreignColumns: [toolApprovalPolicies.organizationId, toolApprovalPolicies.id],
    }).onDelete("set null"),
    index("tool_call_approvals_hash_idx").on(t.organizationId, t.actionHash),
    index("tool_call_approvals_requester_idx").on(
      t.organizationId,
      t.agentId,
      t.requestedForUserId,
      t.createdAt,
    ),
    index("tool_call_approvals_policy_idx")
      .on(t.organizationId, t.policyId)
      .where(sql`policy_id is not null`),
    uniqueIndex("tool_call_approvals_event_call_uq")
      .on(t.organizationId, t.eventId, t.toolCallId)
      .where(sql`tool_call_id is not null`),
    check(
      "tool_call_approvals_mini_app_ck",
      sql`${t.tool} not in ('ocw_app_change','ocw_app_query','ocw_app_draft') or ${t.sourceKind}='builtin'`,
    ),
    check(
      "tool_call_approvals_source_kind_check",
      sql`${t.sourceKind} in ('builtin','mcp','plugin','vault')`,
    ),
    check(
      "tool_call_approvals_arguments_size_check",
      sql`octet_length(${t.argumentsCanonical}) <= ${sql.raw(String(TOOL_ARGUMENTS_MAX_BYTES))}`,
    ),
    check("tool_call_approvals_arguments_sha256_check", sql`${t.argumentsSha256} ~ ${SHA256_HEX}`),
    check("tool_call_approvals_action_hash_check", sql`${t.actionHash} ~ ${SHA256_HEX}`),
    check("tool_call_approvals_tool_len_check", sql`char_length(${t.tool}) between 1 and 200`),
    check(
      "tool_call_approvals_tool_call_id_len_check",
      sql`${t.toolCallId} is null or char_length(${t.toolCallId}) between 1 and 200`,
    ),
    check(
      "tool_call_approvals_target_len_check",
      sql`${t.target} is null or char_length(${t.target}) <= 255`,
    ),
  ],
);

/**
 * Work Zone proposals (D-03, APPROVE-03, P-08): a bot asked to start a Work Zone session on a project and device for
 * the person it acts for, who alone may start it (kind `work_zone.start`, the resource of its `approval_requests`
 * row). No permission mode is stored: a proposed session always starts at `default`. `prompt_sha256` is the hash of
 * `prompt`; a retry of the same (event, project, device, prompt) finds the same row. The project is on its device
 * (composite FK). `work_session_id` is set when the person starts it (Phase 12 turns the same card into the live
 * session card) and cleared when that session is deleted. Immutable otherwise (trigger in the migration).
 */
export const workZoneProposals = appSchema.table(
  "work_zone_proposals",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    requestedForUserId: uuid("requested_for_user_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    threadRootMessageId: uuid("thread_root_message_id"),
    /** The proposing turn (`agent_turns.event_id`). */
    eventId: uuid("event_id").notNull(),
    projectId: uuid("project_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    runtime: text("runtime", { enum: ["claude-code", "codex"] }).notNull(),
    prompt: text("prompt").notNull(),
    promptSha256: text("prompt_sha256").notNull(),
    workSessionId: uuid("work_session_id"),
    /**
     * ADR-0129: a change to the existing session `work_session_id` (kind `work_zone.change`), bound to the state it was
     * proposed on; `prompt_sha256` is then the hash of this command. Null = a proposal to start a session.
     */
    change: jsonb("change").$type<Record<string, unknown>>(),
    createdAt: createdAt(),
    /** Phase 07.16 (D-18): the proposing turn had read outside content (its card says so). Set once, at insert. */
    tainted: boolean("tainted").notNull().default(false),
    /** ADR-0154: the private request to the device's owner this start waits for. Set once, by the person's Start. */
    admissionId: uuid("admission_id"),
    /** ADR-0186: what a night's investigation found, for the person who decides. Null on every other proposal. */
    title: text("title"),
    finding: jsonb("finding").$type<WorkFinding>(),
    /** ADR-0181: what the person's words left open when the start was asked for with them. Set once, at insert. */
    startReview: text("start_review").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    // Composite with the organization (FKs bypass RLS). The migration narrows the session action to
    // `SET NULL ("work_session_id")` (PostgreSQL 15+; no drizzle builder), so a deleted session keeps the proposal.
    foreignKey({
      name: "work_zone_proposals_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_zone_proposals_project_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_zone_proposals_device_fk",
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_zone_proposals_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("set null"),
    foreignKey({
      name: "work_zone_proposals_admission_fk",
      columns: [t.organizationId, t.admissionId],
      foreignColumns: [workSessionAdmissions.organizationId, workSessionAdmissions.id],
    }),
    uniqueIndex("work_zone_proposals_admission_uq")
      .on(t.organizationId, t.admissionId)
      .where(sql`admission_id is not null`),
    uniqueIndex("work_zone_proposals_request_uq").on(
      t.organizationId,
      t.eventId,
      t.projectId,
      t.deviceId,
      t.promptSha256,
    ),
    index("work_zone_proposals_requester_idx").on(
      t.organizationId,
      t.agentId,
      t.requestedForUserId,
      t.createdAt,
    ),
    index("work_zone_proposals_session_idx")
      .on(t.organizationId, t.workSessionId)
      .where(sql`work_session_id is not null`),
    check("work_zone_proposals_runtime_check", sql`${t.runtime} in ('claude-code','codex')`),
    check(
      "work_zone_proposals_prompt_len_check",
      sql`char_length(${t.prompt}) between 1 and ${sql.raw(String(PROPOSAL_PROMPT_MAX_CHARS))}`,
    ),
    check("work_zone_proposals_prompt_sha256_check", sql`${t.promptSha256} ~ ${SHA256_HEX}`),
    check(
      "work_zone_proposals_finding_ck",
      sql`(${t.title} is null) = (${t.finding} is null) and (${t.title} is null or (${t.tainted}
        and char_length(${t.title}) between 1 and 200 and jsonb_typeof(${t.finding}) = 'object'))`,
    ),
    check(
      "work_zone_proposals_start_review_check",
      sql`${t.startReview} <@ array['request','project','device','order','unchecked']::text[]`,
    ),
  ],
);

// ---------------------------------------------------------------- bot sandboxes, packages, live browser (07.8)

/** Shell and browser egress modes (`SandboxEgressMode`). */
const SANDBOX_EGRESS_MODES = sql.raw(`('off','allowlist','public')`);
/** Hosts an organization's allow list may name (`SANDBOX_LIMITS.allowHostsMax`). */
const SANDBOX_ALLOW_HOSTS_MAX = 64;
/** Steps one turn's activity keeps (`SANDBOX_LIMITS.activityStepsMax`); older ones are counted in `more`. */
const ACTIVITY_STEPS_MAX = 50;
/** Entries of a pinned package's dependency tree (`SANDBOX_LIMITS.packageTreeMaxEntries`). */
const PACKAGE_TREE_MAX_ENTRIES = 5_000;
/** A pinned package's lockfile or requirement set (`SANDBOX_LIMITS.packageLockfileMaxBytes`), in UTF-8 bytes. */
const PACKAGE_LOCKFILE_MAX_BYTES = 2_097_152;
/** Why a browser context ended (`BrowserEndReason`). */
const BROWSER_END_REASONS = sql.raw(
  `('closed_by_bot','idle','kill_switch','module_off','crashed','access_lost','takeover_abandoned')`,
);
/**
 * A host as the API stores it (a browser context's, a sign-in request's or a session's site key): the URL's lower-case
 * host with `:port` when not the default, never a scheme, a path or credentials. 253 characters of name + a port.
 */
const browserHostCheck = (name: string, column: AnyPgColumn) =>
  check(
    name,
    sql`${column} = lower(${column}) and char_length(${column}) between 1 and 260
      and position('/' in ${column}) = 0 and position('@' in ${column}) = 0`,
  );

/**
 * The organization's Sandbox & Browser settings (D-01, D-09, D-12, SBX-01): one row per organization; an absent row
 * means these defaults. Off until an admin turns it on (`enabled`); `killed_at` is the kill switch, which stops every
 * sandbox and browser of the organization until resumed. Shell (`sandbox_egress_mode`) and browser
 * (`browser_egress_mode`) egress are `off`, `allowlist` (only `egress_allow_hosts`) or `public` (no private or platform
 * address, ever). Limits: running sandboxes and browsers, CPU minutes per day for the organization, disk per bot and in
 * total (MB), and the longest a sealed browser session is kept (days). `version` is the optimistic-concurrency counter of
 * the settings route.
 */
export const sandboxPolicies = appSchema.table(
  "sandbox_policies",
  {
    organizationId: orgId().primaryKey(),
    enabled: boolean("enabled").notNull().default(false),
    sandboxEgressMode: text("sandbox_egress_mode", { enum: ["off", "allowlist", "public"] })
      .notNull()
      .default("allowlist"),
    browserEgressMode: text("browser_egress_mode", { enum: ["off", "allowlist", "public"] })
      .notNull()
      .default("public"),
    egressAllowHosts: text("egress_allow_hosts").array().notNull().default(sql`'{}'::text[]`),
    maxSandboxes: integer("max_sandboxes").notNull().default(40),
    maxBrowsers: integer("max_browsers").notNull().default(20),
    cpuMinutesPerDay: integer("cpu_minutes_per_day").notNull().default(600),
    diskPerBotMb: integer("disk_per_bot_mb").notNull().default(2048),
    diskTotalMb: integer("disk_total_mb").notNull().default(51_200),
    browserSessionMaxDays: integer("browser_session_max_days").notNull().default(30),
    killedAt: ts("killed_at"),
    killedBy: uuid("killed_by"),
    version: integer("version").notNull().default(1),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "sandbox_policies_egress_mode_check",
      sql`${t.sandboxEgressMode} in ${SANDBOX_EGRESS_MODES} and ${t.browserEgressMode} in ${SANDBOX_EGRESS_MODES}`,
    ),
    check(
      "sandbox_policies_allow_hosts_check",
      sql`cardinality(${t.egressAllowHosts}) <= ${sql.raw(String(SANDBOX_ALLOW_HOSTS_MAX))}
        and array_position(${t.egressAllowHosts}, null) is null`,
    ),
    check(
      "sandbox_policies_limits_check",
      sql`${t.maxSandboxes} between 0 and 1000 and ${t.maxBrowsers} between 0 and 1000
        and ${t.cpuMinutesPerDay} between 1 and 100000 and ${t.diskPerBotMb} between 64 and 102400
        and ${t.diskTotalMb} between 64 and 1048576`,
    ),
    check("sandbox_policies_session_days_check", sql`${t.browserSessionMaxDays} between 1 and 90`),
    check("sandbox_policies_version_check", sql`${t.version} >= 1`),
  ],
);

/**
 * A bot's sandbox containers (D-01, D-11, SBX-01/02): at most one shell (`sbx`) and one browser (`brw`) per bot, as
 * `sandboxd` last reported them. `state` is a `SandboxState`; `runtime` the isolation it runs under; `disk_bytes` the
 * last measured workspace size (soft quota, F-9); `stop_reason` why it last stopped. The workspace itself lives in the
 * bot's Docker volume, never here.
 */
export const botSandboxes = appSchema.table(
  "bot_sandboxes",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    kind: text("kind", { enum: ["sbx", "brw"] }).notNull(),
    state: text("state", {
      enum: ["absent", "starting", "running", "stopping", "stopped", "disk_full", "killed", "unavailable"],
    }).notNull(),
    runtime: text("runtime", { enum: ["gvisor", "hardened-runc"] }),
    diskBytes: bigint("disk_bytes", { mode: "number" }).notNull().default(0),
    lastActiveAt: ts("last_active_at"),
    stopReason: text("stop_reason", { enum: ["kill_switch", "disk_full", "idle", "user", "service_down"] }),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // Composite with the organization (FKs bypass RLS); deleting the bot removes its sandbox rows.
    foreignKey({
      name: "bot_sandboxes_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    unique("bot_sandboxes_agent_kind_uq").on(t.organizationId, t.agentId, t.kind),
    check("bot_sandboxes_kind_check", sql`${t.kind} in ('sbx','brw')`),
    check(
      "bot_sandboxes_state_check",
      sql`${t.state} in ('absent','starting','running','stopping','stopped','disk_full','killed','unavailable')`,
    ),
    check(
      "bot_sandboxes_runtime_check",
      sql`${t.runtime} is null or ${t.runtime} in ('gvisor','hardened-runc')`,
    ),
    check(
      "bot_sandboxes_stop_reason_check",
      sql`${t.stopReason} is null or ${t.stopReason} in ('kill_switch','disk_full','idle','user','service_down')`,
    ),
    check("bot_sandboxes_disk_check", sql`${t.diskBytes} >= 0`),
  ],
);

/** CPU used by a bot's sandbox containers per UTC day (SBX-01), summed against the organization's daily minutes. */
export const sandboxUsageDaily = appSchema.table(
  "sandbox_usage_daily",
  {
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    cpuMs: bigint("cpu_ms", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.agentId, t.day] }),
    foreignKey({
      name: "sandbox_usage_daily_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    check("sandbox_usage_daily_cpu_check", sql`${t.cpuMs} >= 0`),
  ],
);

/**
 * The durable position of the API's `sandboxd` event consumer, per organization (11): an event `(boot_id, seq)` is
 * applied to the organization only if `boot_id` differs from the stored one or `seq` is greater than the stored `seq`,
 * in the same transaction that applies it, so a replay after an API restart never double-counts usage.
 */
export const sandboxEventCursor = appSchema.table(
  "sandbox_event_cursor",
  {
    organizationId: orgId().primaryKey(),
    bootId: uuid("boot_id").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull().default(0),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [check("sandbox_event_cursor_seq_check", sql`${t.seq} >= 0`)],
);

/** Private profile metadata. Only a reviewed operation may open the separately sealed material. */
export const signinProfiles = appSchema.table(
  "signin_profiles",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    kind: text("kind", { enum: ["personal", "shared"] }).notNull(),
    alias: text("alias").notNull(),
    origin: text("origin").notNull(),
    serviceId: text("service_id").notNull(),
    serviceRevision: integer("service_revision").notNull(),
    secretId: uuid("secret_id").notNull(),
    revision: integer("revision").notNull().default(1),
    factorEnabled: boolean("factor_enabled").notNull().default(false),
    issuedAt: ts("issued_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
    /** ADR-0152: the bots its owner signed in with it for; each may use it by itself in its owner's own turns. */
    autoAgentIds: uuid("auto_agent_ids").array().notNull().default(sql`'{}'::uuid[]`),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [
    foreignKey({
      name: "signin_profiles_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "signin_profiles_secret_fk",
      columns: [t.organizationId, t.secretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }).onDelete("cascade"),
    unique("signin_profiles_0_uq").on(t.organizationId, t.id),
    unique("signin_profiles_1_uq").on(t.organizationId, t.id, t.userId),
    unique("signin_profiles_2_uq").on(t.organizationId, t.secretId),
    index("signin_profiles_0_idx").on(t.organizationId, t.userId, t.createdAt),
    index("signin_profiles_1_idx").on(t.organizationId, t.expiresAt),
    check("signin_profiles_revision_ck", sql`${t.revision}>0`),
    check(
      "signin_profiles_valid_ck",
      sql`${t.serviceRevision}>0 and char_length(${t.alias}) between 1 and 80 and ${t.origin} ~ '^https://[^/@?#[:space:]]+$' and ${t.expiresAt}>${t.issuedAt} and ${t.expiresAt}<=${t.issuedAt}+interval '90 days'`,
    ),
    check("signin_profiles_kind_ck", sql`${t.kind} in ('personal','shared')`),
  ],
);

/** A named use-only grant for one revision. The profile never changes kind. */
export const signinProfileGrants = appSchema.table(
  "signin_profile_grants",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    profileId: uuid("profile_id").notNull(),
    recipientId: uuid("recipient_id").notNull(),
    revision: integer("revision").notNull().default(1),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "signin_profile_grants_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "signin_profile_grants_profile_fk",
      columns: [t.organizationId, t.profileId, t.userId],
      foreignColumns: [signinProfiles.organizationId, signinProfiles.id, signinProfiles.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "signin_profile_grants_recipient_fk",
      columns: [t.organizationId, t.recipientId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    uniqueIndex("signin_profile_grants_0_uq")
      .on(t.organizationId, t.profileId, t.recipientId)
      .where(sql`revoked_at is null`),
    index("signin_profile_grants_0_idx").on(t.organizationId, t.recipientId, t.expiresAt),
    index("signin_profile_grants_1_idx").on(t.organizationId, t.expiresAt),
    check("signin_profile_grants_revision_ck", sql`${t.revision}>0`),
    check("signin_profile_grants_distinct_ck", sql`${t.userId}<>${t.recipientId}`),
  ],
);

/**
 * A member's sealed browser sign-in for one site with one bot (D-08, F-10, P-09, BRW-04): one per (member, bot, site
 * key). The storage state itself is never here: it is the sealed `secret_id` row (kind `browser_session`), deleted with
 * it. `site_key` is the exact lower-case host of the sign-in card (`:port` when not the default). The row is its
 * owner's ALONE: a RESTRICTIVE `personal_owner_only` policy in post-migrate.sql hides it from every session whose
 * `app.user_id` is not `user_id` (another member, an admin, a cell route without a user). `expires_at` = the earliest
 * of the kept cookies' expiries and the organization's `browser_session_max_days`.
 */

export const browserSessions = appSchema.table(
  "browser_sessions",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    profileId: uuid("profile_id"),
    profileRevision: integer("profile_revision"),
    siteKey: text("site_key").notNull(),
    secretId: uuid("secret_id").notNull(),
    createdAt: createdAt(),
    lastUsedAt: ts("last_used_at"),
    expiresAt: ts("expires_at").notNull(),
    /**
     * ADR-0152: a sign-in is running on a page. An empty placeholder that makes the page this member's alone before
     * anything is typed; never loaded, listed or re-sealed, and gone when the sign-in ends.
     */
    pending: boolean("pending").notNull().default(false),
    /** ADR-0152: exact identity provider hosts the member signed in on for this site; their state is kept with it. */
    linkedHosts: text("linked_hosts").array().notNull().default(sql`'{}'::text[]`),
    /** ADR-0152: when the export behind the sealed state started, so an older one never replaces a newer one. */
    stateAt: ts("state_at"),
  },
  (t) => [
    foreignKey({
      name: "browser_sessions_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_sessions_secret_fk",
      columns: [t.organizationId, t.secretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_sessions_profile_fk",
      columns: [t.organizationId, t.profileId],
      foreignColumns: [signinProfiles.organizationId, signinProfiles.id],
    }).onDelete("cascade"),
    check(
      "browser_sessions_profile_ck",
      sql`(${t.profileId} is null and ${t.profileRevision} is null) or (${t.profileId} is not null and ${t.profileRevision} is not null and ${t.profileRevision}>0)`,
    ),
    index("browser_sessions_profile_idx").on(t.organizationId, t.profileId),
    uniqueIndex("browser_sessions_owner_site_uq")
      .on(t.organizationId, t.userId, t.agentId, t.siteKey)
      .where(sql`not pending`),
    check("browser_sessions_linked_hosts_check", sql`cardinality(${t.linkedHosts}) <= 3`),
    /** Target of the contexts' and sign-in requests' `session_id` foreign keys. */
    unique("browser_sessions_org_id_uq").on(t.organizationId, t.id),
    index("browser_sessions_secret_idx").on(t.organizationId, t.secretId),
    index("browser_sessions_agent_idx").on(t.organizationId, t.agentId),
    browserHostCheck("browser_sessions_site_key_check", t.siteKey),
  ],
);

/**
 * A bot's live browser context in one conversation (D-06, D-07, BRW-01/02): opened by a turn (`event_id`) for the person
 * the bot acts for (`requested_for_user_id`). `host` is the current page's host (never a path or query). `state` is
 * the server-side `BrowserContextState` (`live`, `idle`, `paused`, `ended`); `paused_for` says why a page is held
 * (`held_until`). `controller_user_id` + `lease_expires_at` are a person's takeover lease (both or neither).
 * `session_id` = the member session loaded into it, if any (a revoked session only unlinks).
 */
export const browserContexts = appSchema.table(
  "browser_contexts",
  {
    privateGeneration: uuid("private_generation"),
    /** Remains true across a restart until sandboxd acknowledges the physical close. */
    privateClosePending: boolean("private_close_pending").notNull().default(false),
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    threadRootMessageId: uuid("thread_root_message_id"),
    requestedForUserId: uuid("requested_for_user_id").notNull(),
    /** The opening turn (`agent_turns.event_id`). */
    eventId: uuid("event_id").notNull(),
    /** The page's CURRENT host (it follows navigation). */
    host: text("host").notNull(),
    /**
     * The host the page was opened on, never updated (07.8-27, WINDOWS #286): the Browser tab's "Opened {host}". Null only
     * for a row written by code older than this column; readers fall back to `host`.
     */
    openedHost: text("opened_host"),
    /** The host the bot last asked for in this page, whatever it was redirected to (ADR-0152). Null: `openedHost`. */
    askedHost: text("asked_host"),
    secure: boolean("secure").notNull(),
    state: text("state", { enum: ["live", "idle", "paused", "ended"] }).notNull(),
    sessionId: uuid("session_id"),
    controllerUserId: uuid("controller_user_id"),
    leaseExpiresAt: ts("lease_expires_at"),
    /**
     * The lease holder sent input (typed, clicked, pasted) during the CURRENT lease, recorded before the input reaches the
     * page. A lease that ends without a hand back then closes the page (`takeover_abandoned`), on whichever instance or
     * sweep ends it. Reset when a lease starts or ends.
     */
    leaseInput: boolean("lease_input").notNull().default(false),
    /**
     * ADR-0153: names the CURRENT lease. Its holder comes back to it with this id after a dropped connection, and every
     * write of a live view is for this lease only. Means nothing while `controller_user_id` is null; never shown to
     * anyone but the holder. Null for a lease taken by code older than this column.
     */
    leaseId: uuid("lease_id"),
    pausedFor: text("paused_for", { enum: ["approval", "signin"] }),
    heldUntil: ts("held_until"),
    openedAt: ts("opened_at").notNull().defaultNow(),
    closedAt: ts("closed_at"),
    endReason: text("end_reason", {
      enum: [
        "closed_by_bot",
        "idle",
        "kill_switch",
        "module_off",
        "crashed",
        "access_lost",
        "takeover_abandoned",
      ],
    }),
  },
  (t) => [
    // Composite with the organization (FKs bypass RLS). The migration narrows the session action to
    // `SET NULL ("session_id")` (PostgreSQL 15+; no drizzle builder), so a revoked session never nulls `organization_id`.
    foreignKey({
      name: "browser_contexts_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_contexts_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_contexts_session_fk",
      columns: [t.organizationId, t.sessionId],
      foreignColumns: [browserSessions.organizationId, browserSessions.id],
    }).onDelete("set null"),
    /** Target of `browser_signin_requests_context_fk`. */
    unique("browser_contexts_org_id_uq").on(t.organizationId, t.id),
    index("browser_contexts_open_idx").on(t.organizationId, t.conversationId).where(sql`closed_at is null`),
    index("browser_contexts_agent_idx").on(t.organizationId, t.agentId, t.openedAt),
    index("browser_contexts_session_idx")
      .on(t.organizationId, t.sessionId)
      .where(sql`session_id is not null`),
    browserHostCheck("browser_contexts_host_check", t.host),
    browserHostCheck("browser_contexts_opened_host_check", t.openedHost),
    browserHostCheck("browser_contexts_asked_host_check", t.askedHost),
    check("browser_contexts_state_check", sql`${t.state} in ('live','idle','paused','ended')`),
    check(
      "browser_contexts_paused_for_check",
      sql`${t.pausedFor} is null or ${t.pausedFor} in ('approval','signin')`,
    ),
    check(
      "browser_contexts_end_reason_check",
      sql`${t.endReason} is null or ${t.endReason} in ${BROWSER_END_REASONS}`,
    ),
    check(
      "browser_contexts_lease_check",
      sql`(${t.controllerUserId} is null) = (${t.leaseExpiresAt} is null)`,
    ),
  ],
);

/**
 * A bot's request that the person it acts for sign in to a site in its browser (D-08, BRW-03): the sign-in card
 * (`card_message_id`) for one context and turn. `reason` is the bot's short, shown-as-is reason. `status` is a
 * `BrowserSignInStatus`; `stop_reason` a `BrowserEndReason` when the context ended first; `session_id` the session it
 * sealed (a revoked session only unlinks).
 */
export const browserSigninRequests = appSchema.table(
  "browser_signin_requests",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    contextId: uuid("context_id").notNull(),
    requesterUserId: uuid("requester_user_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    /** The asking turn (`agent_turns.event_id`). */
    eventId: uuid("event_id").notNull(),
    cardMessageId: uuid("card_message_id"),
    host: text("host").notNull(),
    reason: text("reason").notNull(),
    status: text("status", {
      enum: ["waiting", "signing_in", "signed_in", "skipped", "expired", "stopped"],
    })
      .notNull()
      .default("waiting"),
    stopReason: text("stop_reason", {
      enum: [
        "closed_by_bot",
        "idle",
        "kill_switch",
        "module_off",
        "crashed",
        "access_lost",
        "takeover_abandoned",
      ],
    }),
    sessionId: uuid("session_id"),
    /**
     * 07.8-21: until when the session this sign-in sealed lasts (the card's "Signed in until {date}"), copied at the
     * seal so every reader of the card sees it without reading the owner-only session row. Null until signed in.
     */
    sessionExpiresAt: ts("session_expires_at"),
    expiresAt: ts("expires_at").notNull(),
    decidedAt: ts("decided_at"),
    createdAt: createdAt(),
    /** ADR-0188: how it ended when that needs saying: without a proof that they are in, or refused by the site. */
    endNote: text("end_note", { enum: ["unconfirmed", "blocked"] }),
    /**
     * What the card asks now (`BrowserSignInStep`, ADR-0188) and what the platform remembers of this sign-in: the words
     * of the bot and of the site, for the requester's card only. Never a value anyone typed. Cleared with the request's
     * end (`end_signin_request`).
     */
    step: jsonb("step").$type<StoredSignInStep>(),
    stepNo: integer("step_no").notNull().default(0),
    /** The https origin the card shows; values are written only while the page is there. */
    origin: text("origin"),
    /** The first time something was written into the page: from then on it closes unless the sign-in succeeds. */
    filledAt: ts("filled_at"),
    /** An answer is being written (one at a time); a claim left by a dead instance lapses. */
    claimedAt: ts("claimed_at"),
    /** Answers the site rejected. */
    attempts: integer("attempts").notNull().default(0),
    save: boolean("save").notNull().default(true),
    /** What the person typed so far, sealed for them alone (`signin_profile`), kept only if the sign-in succeeds. */
    draftSecretId: uuid("draft_secret_id"),
    /** Exact hosts of other sites the person typed on in this sign-in. */
    typedHosts: text("typed_hosts").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    // Composite with the organization (FKs bypass RLS); the session action is narrowed to `SET NULL ("session_id")`
    // in the migration, as on browser_contexts.
    foreignKey({
      name: "browser_signin_requests_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_signin_requests_context_fk",
      columns: [t.organizationId, t.contextId],
      foreignColumns: [browserContexts.organizationId, browserContexts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_signin_requests_session_fk",
      columns: [t.organizationId, t.sessionId],
      foreignColumns: [browserSessions.organizationId, browserSessions.id],
    }).onDelete("set null"),
    unique("browser_signin_requests_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "browser_signin_requests_draft_fk",
      columns: [t.organizationId, t.draftSecretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }).onDelete("set null"),
    // One live request per turn and page: a later sign-in of the same turn asks again (ADR-0152).
    uniqueIndex("browser_signin_requests_live_uq")
      .on(t.organizationId, t.eventId, t.contextId)
      .where(sql`status in ('waiting','signing_in')`),
    index("browser_signin_requests_card_idx").on(t.organizationId, t.cardMessageId),
    index("browser_signin_requests_draft_idx")
      .on(t.organizationId, t.draftSecretId)
      .where(sql`draft_secret_id is not null`),
    check(
      "browser_signin_requests_origin_check",
      sql`${t.origin} is null or ${t.origin} ~ '^https://[^/@?#[:space:]]+$'`,
    ),
    check("browser_signin_requests_typed_hosts_check", sql`cardinality(${t.typedHosts}) <= 6`),
    index("browser_signin_requests_context_idx").on(t.organizationId, t.contextId),
    index("browser_signin_requests_session_idx")
      .on(t.organizationId, t.sessionId)
      .where(sql`session_id is not null`),
    browserHostCheck("browser_signin_requests_host_check", t.host),
    check("browser_signin_requests_reason_check", sql`char_length(${t.reason}) between 1 and 200`),
    check(
      "browser_signin_requests_status_check",
      sql`${t.status} in ('waiting','signing_in','signed_in','skipped','expired','stopped')`,
    ),
    check(
      "browser_signin_requests_end_note_check",
      sql`${t.endNote} is null or ${t.endNote} in ('unconfirmed','blocked')`,
    ),
    check(
      "browser_signin_requests_stop_reason_check",
      sql`${t.stopReason} is null or ${t.stopReason} in ${BROWSER_END_REASONS}`,
    ),
  ],
);

/**
 * What a bot did in one turn (SBX-02, `BotTurnActivity`), composed by the server and shown under its reply to the
 * conversation's readers. `steps` holds at most 50 masked `ActivityStep`s (never argv in clear, output, page text or
 * typed input; WINDOWS #168); older ones are only counted in `more`. `running` until the turn ends.
 */
export const botTurnActivity = appSchema.table(
  "bot_turn_activity",
  {
    /** The turn (`agent_turns.event_id`). */
    eventId: uuid("event_id").primaryKey(),
    organizationId: orgId(),
    reasoningText: text("reasoning_text"),
    reasoningMs: integer("reasoning_ms"),
    startedAt: ts("started_at").notNull().defaultNow(),
    reports: integer("reports").notNull().default(0),
    filesChanged: integer("files_changed"),
    agentId: uuid("agent_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    threadRootMessageId: uuid("thread_root_message_id"),
    replyMessageId: uuid("reply_message_id"),
    steps: jsonb("steps").$type<unknown[]>().notNull().default([]),
    more: integer("more").notNull().default(0),
    running: boolean("running").notNull().default(true),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "bot_turn_activity_reasoning_ck",
      sql`char_length(${t.reasoningText}) <= 2000 and (${t.reasoningMs} is null or ${t.reasoningMs} >= 0)`,
    ),
    foreignKey({
      name: "bot_turn_activity_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    check(
      "bot_turn_activity_steps_check",
      sql`jsonb_typeof(${t.steps}) = 'array' and jsonb_array_length(${t.steps}) <= ${sql.raw(String(ACTIVITY_STEPS_MAX))}
        and ${t.more} >= 0`,
    ),
    index("bot_turn_activity_reply_idx")
      .on(t.organizationId, t.replyMessageId)
      .where(sql`reply_message_id is not null`),
    index("bot_turn_activity_agent_idx").on(t.organizationId, t.agentId),
  ],
);

/**
 * A package an admin approved for the organization's sandboxes (D-03 as refined by D-11, P-12, SBX-05): ADR-0011's
 * pinned approval, mirrored from `cell_plugins`, with the WHOLE dependency tree pinned. `sha256` is the top-level
 * artifact; `lockfile` is the exact set every install uses (npm `package-lock.json`, the PyPI requirement set with
 * hashes, the Debian closure or the single ClawHub entry), `dependency_count` its entries and `tree_sha256` the hash of
 * their canonical form, bound by `review_token`. `changed_upstream` = a later resolution no longer matches. One live
 * (not `removed`) package per (source, name).
 */
export const sandboxPackages = appSchema.table(
  "sandbox_packages",
  {
    id: id(),
    organizationId: orgId(),
    source: text("source", { enum: ["npm", "pypi", "debian", "clawhub"] }).notNull(),
    name: text("name").notNull(),
    version: text("version").notNull(),
    sha256: text("sha256").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    license: text("license"),
    publisher: text("publisher"),
    hasInstallScript: boolean("has_install_script").notNull(),
    risk: text("risk", { enum: ["low", "medium", "high", "refuse"] }).notNull(),
    riskReasons: jsonb("risk_reasons").$type<string[]>().notNull().default([]),
    reviewToken: text("review_token").notNull(),
    treeSha256: text("tree_sha256").notNull(),
    dependencyCount: integer("dependency_count").notNull(),
    lockfile: text("lockfile").notNull(),
    changedUpstream: boolean("changed_upstream").notNull().default(false),
    status: text("status", { enum: ["approved", "removed"] }).notNull(),
    enabled: boolean("enabled").notNull().default(true),
    personalAllowed: boolean("personal_allowed").notNull().default(false),
    approvedBy: uuid("approved_by"),
    approvedAt: ts("approved_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sandbox_packages_org_source_name_uq")
      .on(t.organizationId, t.source, t.name)
      .where(sql`status <> 'removed'`),
    /** Target of `sandbox_package_installs_package_fk`. */
    unique("sandbox_packages_org_id_uq").on(t.organizationId, t.id),
    check("sandbox_packages_source_check", sql`${t.source} in ('npm','pypi','debian','clawhub')`),
    check("sandbox_packages_name_check", sql`char_length(${t.name}) between 1 and 214`),
    check("sandbox_packages_version_check", sql`char_length(${t.version}) between 1 and 128`),
    check("sandbox_packages_sha256_check", sql`${t.sha256} ~ ${SHA256_HEX}`),
    check("sandbox_packages_size_check", sql`${t.sizeBytes} >= 0`),
    check("sandbox_packages_risk_check", sql`${t.risk} in ('low','medium','high','refuse')`),
    check(
      "sandbox_packages_risk_reasons_check",
      sql`jsonb_typeof(${t.riskReasons}) = 'array' and jsonb_array_length(${t.riskReasons}) <= 10`,
    ),
    check(
      "sandbox_packages_tree_check",
      sql`${t.treeSha256} ~ ${SHA256_HEX}
        and ${t.dependencyCount} between 0 and ${sql.raw(String(PACKAGE_TREE_MAX_ENTRIES))}`,
    ),
    check(
      "sandbox_packages_lockfile_check",
      sql`octet_length(${t.lockfile}) <= ${sql.raw(String(PACKAGE_LOCKFILE_MAX_BYTES))}`,
    ),
    check("sandbox_packages_status_check", sql`${t.status} in ('approved','removed')`),
  ],
);

/** Where an approved package is installed (SBX-05): one row per (bot, package), as `sandboxd` last reported it. */
export const sandboxPackageInstalls = appSchema.table(
  "sandbox_package_installs",
  {
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    packageId: uuid("package_id").notNull(),
    status: text("status", { enum: ["pending", "installing", "installed", "failed", "removing"] }).notNull(),
    /** A short error code or summary, never installer output. */
    detail: text("detail"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.agentId, t.packageId] }),
    foreignKey({
      name: "sandbox_package_installs_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "sandbox_package_installs_package_fk",
      columns: [t.organizationId, t.packageId],
      foreignColumns: [sandboxPackages.organizationId, sandboxPackages.id],
    }).onDelete("cascade"),
    index("sandbox_package_installs_package_idx").on(t.organizationId, t.packageId),
    check(
      "sandbox_package_installs_status_check",
      sql`${t.status} in ('pending','installing','installed','failed','removing')`,
    ),
    check(
      "sandbox_package_installs_detail_check",
      sql`${t.detail} is null or char_length(${t.detail}) <= 200`,
    ),
  ],
);

// ---------------------------------------------------------------- automations and watched records (Phase 07.6)
//
// ADR-0028 (D-01, D-02, D-04, D-06, D-07, D-10). The schedule of record lives here, under RLS; pg-boss jobs carry ids
// only and their handlers re-open withTenant(). The job ticks and the public webhook route find their rows through the
// ids-only SECURITY DEFINER functions of post-migrate.sql (`due_automations`, `stale_automation_runs`, `due_mailboxes`,
// `due_watched_records`, `lookup_webhook_endpoint`, `expired_automation_events`). Every reference to a table that has
// an `(organization_id, id)` key is composite with the organization (FKs bypass RLS, 07.4 #169); the migration narrows
// each `set null` of those to `SET NULL (<column>)` (PostgreSQL 15+; no drizzle builder), so organization_id is never
// nulled. Message references (run cards, posted items) stay single-column. No repository → unit table: a Work Zone
// session's team project is 07.9's `work_project_repos` (D-10).

const AUTOMATION_TRIGGER_KINDS = sql.raw(`('schedule','webhook','mail')`);
const WATCHED_CHECK_SOURCES = sql.raw(`('access','schedule','write','manual')`);

/**
 * A standing order (D-01, D-07; PRD §73-75): a bot, the instructions, a trigger, a delivery target by stable ids, the
 * person it runs as (always its creator: `automations_run_as_creator_check`) and its budget. `digest` is the personal
 * digest (D-05): one per person, scheduled, to their DM with the bot. Target shapes: `dm` = the run-as person's DM with
 * the bot (resolved per run); `channel` = a conversation; `thread` = a conversation and its root message; `board` = a
 * board channel and one of its columns (each run or inbound item becomes a card there, UI-SPEC R2). A board column an
 * automation targets cannot be deleted until the automation is moved or removed (NO ACTION: the API answers first).
 */
export const automations = appSchema.table(
  "automations",
  {
    id: id(),
    organizationId: orgId(),
    name: text("name").notNull(),
    agentId: uuid("agent_id").notNull(),
    runAsUserId: uuid("run_as_user_id").notNull(),
    createdBy: uuid("created_by").notNull(),
    /** Phase 07.24 (D-16): `reminder` lands a notice for its owner and starts no agent run (no instructions). */
    actionKind: text("action_kind", { enum: ["agent_turn", "digest", "reminder"] })
      .notNull()
      .default("agent_turn"),
    instructions: text("instructions").notNull().default(""),
    triggerKind: text("trigger_kind", { enum: ["schedule", "webhook", "mail"] }).notNull(),
    /**
     * Five-field cron in `time_zone` (an IANA zone) for a `cron` or `board_date` schedule (a board-date trigger keeps its
     * daily time as `M H * * *`); null for `once`, which has `run_once_at`. The zone is set for every `schedule`.
     */
    scheduleCron: text("schedule_cron"),
    timeZone: text("time_zone"),
    targetKind: text("target_kind", { enum: ["channel", "thread", "dm", "board"] }).notNull(),
    conversationId: uuid("conversation_id"),
    threadRootMessageId: uuid("thread_root_message_id"),
    boardColumnId: uuid("board_column_id"),
    /** Webhook and mail only: post the item (thread root / DM / reply) or file it as a board card. */
    inboundAction: text("inbound_action", { enum: ["post", "board_card"] }),
    /** Webhook and mail only: whether the bot is asked to act on the item (a read-only, tainted turn). */
    inboundAskBot: boolean("inbound_ask_bot").notNull().default(true),
    inboundConfig: jsonb("inbound_config").$type<Record<string, unknown>>().notNull().default({}),
    /** Action settings (digest sections and days, the optional summary model). */
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    maxRunsPerDay: integer("max_runs_per_day").notNull().default(24),
    /** The breaker (Pitfall 1): three failed or unanswered runs in a row → `needs_attention`. */
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    status: text("status", { enum: ["active", "paused", "needs_attention"] })
      .notNull()
      .default("active"),
    pausedBy: uuid("paused_by"),
    pausedAt: ts("paused_at"),
    pausedReason: text("paused_reason"),
    nextRunAt: ts("next_run_at"),
    lastRunAt: ts("last_run_at"),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /**
     * Phase 07.17 (D-02, D-16, PD-05): whether the run turn may open one conversation per new item
     * (`ocw_conversation_open`), and how many per run and per local day. Only agent-turn schedules (Run now included)
     * to a channel or a board (the fan-out check below); webhook and mail keep one item per event. Turning it off
     * keeps the opened rows (the dedupe history) and the run log root.
     */
    fanOutEnabled: boolean("fan_out_enabled").notNull().default(false),
    /**
     * Phase 34 (D-04): what a run reads before its turn. `personal_whatsapp` = new messages of the owner's allowed
     * personal WhatsApp chats (a follow-up); it may fan out to new chats with the owner (`dm`). Null for every other.
     */
    sourceKind: text("source_kind", { enum: ["personal_whatsapp"] }),
    fanOutPerRun: smallint("fan_out_per_run").notNull().default(10),
    fanOutPerDay: integer("fan_out_per_day").notNull().default(100),
    /** Phase 07.17 (D-08): up to five people or teams the item turns may name when stuck (stable ids only). */
    escalationTargets: jsonb("escalation_targets")
      .$type<Array<{ kind: "user" | "unit"; id: string }>>()
      .notNull()
      .default([]),
    /**
     * Phase 07.17 (D-10, PD-06): the root of the fan-out automation's run log thread in its target conversation. A
     * deleted root only unlinks (`ON DELETE SET NULL ("run_log_message_id")`, hand-narrowed in the migration so the
     * target `conversation_id` is never cleared); the next run posts a new one.
     */
    runLogMessageId: uuid("run_log_message_id"),
    /**
     * Phase 07.23 (D-03, D-15): where a `dm` target delivers. `same` = the run-as person's DM with the bot (every
     * automation stored before 07.23 keeps it); `new_chat` = "A new chat each run": each run opens a new agent chat with
     * the bot's owner (personal bots; the create route chooses it for new personal automations). Only a `dm` target
     * has a choice.
     */
    dmDelivery: text("dm_delivery", { enum: ["same", "new_chat"] })
      .notNull()
      .default("same"),
    /**
     * Phase 07.24 (D-13, D-17, D-27; ADR-0060): how a `schedule` trigger fires. `cron` (every automation stored before
     * 07.24, and every webhook or mail one, which have no schedule) = `schedule_cron`; `once` = at `run_once_at`, then
     * the automation ends; `board_date` = once a day at its `schedule_cron` time, for each live card of the target board
     * whose `board_date_field` date is `board_date_offset_days` (0-60) days ahead.
     */
    scheduleKind: text("schedule_kind", { enum: ["cron", "once", "board_date"] })
      .notNull()
      .default("cron"),
    runOnceAt: ts("run_once_at"),
    /** Phase 07.24 (D-14): the last local date (inclusive, in `time_zone`) a repeating schedule may run on. */
    endsOn: date("ends_on", { mode: "string" }),
    /**
     * Phase 07.24 (D-26): set at the tick, with `end_reason` and a cleared `next_run_at` in the same row lock, when the
     * scheduler finds no next instant (`once` fired, `end_date` passed, a one-off `missed` by more than 6 hours) or the
     * person cancelled it. `status` keeps its values; the UI lists ended automations under "Done".
     */
    endedAt: ts("ended_at"),
    endReason: text("end_reason", { enum: ["once", "end_date", "missed", "cancelled"] }),
    boardDateField: text("board_date_field"),
    boardDateOffsetDays: integer("board_date_offset_days"),
    /**
     * Phase 07.24 (D-15, D-24): the run's model from the bot catalog (`{provider, modelId}`, re-checked with
     * `isModelAllowed` at every fire as the run-as person; refused → no run and a notice, never a fallback). Null = the
     * agent's model. Only agent runs that own their session: a `dm` target with "A new chat each run".
     */
    modelProvider: text("model_provider"),
    modelId: text("model_id"),
    /** Phase 07.24 (D-16, D-25): a reminder's own words (plain text, ≤ 500), shown as the notice body. */
    reminderNote: text("reminder_note"),
    /**
     * ADR-0157: a watch looks at its owner's sources and speaks only when it matters. Null = an ordinary automation. Its
     * standing card, in its own agent chat, is `run_log_message_id`.
     */
    watch: jsonb("watch").$type<AutomationWatch>(),
    /** ADR-0186: the run looks at the new rows of one mini app and prepares work on them. Null = any other automation. */
    appReview: jsonb("app_review").$type<AppReviewSettings>(),
  },
  (t) => [
    check(
      "automations_app_review_check",
      sql`${t.appReview} is null or (jsonb_typeof(${t.appReview}) = 'object' and ${t.actionKind} = 'agent_turn'
          and ${t.triggerKind} = 'schedule' and ${t.scheduleKind} = 'cron' and ${t.targetKind} = 'dm'
          and ${t.dmDelivery} = 'new_chat' and ${t.watch} is null and ${t.sourceKind} is null
          and not ${t.fanOutEnabled})`,
    ),
    // One review per app at a time, whoever keeps it.
    uniqueIndex("automations_app_review_uq")
      .on(t.organizationId, sql`(app_review->>'appId')`)
      .where(sql`app_review is not null and ended_at is null`),
    // ADR-0157: a watch repeats in the owner's own agent chat.
    check(
      "automations_watch_check",
      sql`${t.watch} is null or (jsonb_typeof(${t.watch}) = 'object' and ${t.actionKind} = 'agent_turn'
          and ${t.triggerKind} = 'schedule' and ${t.scheduleKind} = 'cron' and ${t.targetKind} = 'dm'
          and ${t.dmDelivery} = 'new_chat')`,
    ),
    unique("automations_org_id_uq").on(t.organizationId, t.id),
    unique("automations_background_uq").on(t.organizationId, t.id, t.agentId, t.runAsUserId),
    /** Phase 07.17 (D-10): the run log root is a message of the target conversation. */
    foreignKey({
      name: "automations_run_log_fk",
      columns: [t.runLogMessageId, t.conversationId],
      foreignColumns: [messages.id, messages.conversationId],
    }).onDelete("set null"),
    foreignKey({
      name: "automations_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "automations_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    /** The thread root is a message of the target conversation. */
    foreignKey({
      name: "automations_thread_root_fk",
      columns: [t.threadRootMessageId, t.conversationId],
      foreignColumns: [messages.id, messages.conversationId],
    }).onDelete("cascade"),
    /** The column is a column of the target board. */
    foreignKey({
      name: "automations_board_column_fk",
      columns: [t.boardColumnId, t.conversationId],
      foreignColumns: [boardColumns.id, boardColumns.conversationId],
    }).onDelete("no action"),
    // D-07, P-04: an automation always runs as its creator (admins may pause or delete it, never run as someone).
    check("automations_run_as_creator_check", sql`${t.runAsUserId} = ${t.createdBy}`),
    check("automations_name_len_check", sql`char_length(${t.name}) between 1 and 120`),
    check("automations_instructions_len_check", sql`char_length(${t.instructions}) <= 4000`),
    check("automations_action_kind_check", sql`${t.actionKind} in ('agent_turn','digest','reminder')`),
    check("automations_trigger_kind_check", sql`${t.triggerKind} in ${AUTOMATION_TRIGGER_KINDS}`),
    check("automations_target_kind_check", sql`${t.targetKind} in ('channel','thread','dm','board')`),
    check("automations_status_check", sql`${t.status} in ('active','paused','needs_attention')`),
    // Phase 07.24 (D-13, D-27): a `cron` or `board_date` schedule has its cron and no instant, a `once` its instant and
    // no cron; webhook and mail have neither (and read `cron`).
    check(
      "automations_schedule_check",
      sql`(${t.triggerKind} = 'schedule' and ${t.timeZone} is not null and char_length(${t.timeZone}) between 1 and 64
          and ((${t.scheduleKind} in ('cron','board_date') and ${t.scheduleCron} is not null
              and char_length(${t.scheduleCron}) between 9 and 120 and ${t.runOnceAt} is null)
            or (${t.scheduleKind} = 'once' and ${t.scheduleCron} is null and ${t.runOnceAt} is not null)))
        or (${t.triggerKind} <> 'schedule' and ${t.scheduleKind} = 'cron' and ${t.scheduleCron} is null
          and ${t.timeZone} is null and ${t.runOnceAt} is null)`,
    ),
    // Phase 07.24 (D-27): a `board_date` trigger targets a board and no column (its items are the existing cards); every
    // other board target names its column.
    check(
      "automations_target_check",
      sql`((${t.targetKind} = 'dm' and ${t.conversationId} is null and ${t.threadRootMessageId} is null
          and ${t.boardColumnId} is null)
        or (${t.targetKind} = 'channel' and ${t.conversationId} is not null and ${t.threadRootMessageId} is null
          and ${t.boardColumnId} is null)
        or (${t.targetKind} = 'thread' and ${t.conversationId} is not null and ${t.threadRootMessageId} is not null
          and ${t.boardColumnId} is null)
        or (${t.targetKind} = 'board' and ${t.conversationId} is not null and ${t.threadRootMessageId} is null
          and ((${t.scheduleKind} <> 'board_date' and ${t.boardColumnId} is not null)
            or (${t.scheduleKind} = 'board_date' and ${t.boardColumnId} is null))))
        and (${t.scheduleKind} <> 'board_date' or ${t.targetKind} = 'board')`,
    ),
    check(
      "automations_inbound_check",
      sql`(${t.inboundAction} is not null) = (${t.triggerKind} in ('webhook','mail'))
        and (${t.inboundAction} is null or ${t.inboundAction} in ('post','board_card'))
        and (${t.inboundAction} is distinct from 'board_card' or ${t.targetKind} = 'board')`,
    ),
    // Phase 07.24 (D-24): the digest keeps its own `ModelRef` (config), never a bot-catalog model.
    check(
      "automations_digest_check",
      sql`${t.actionKind} <> 'digest' or (${t.triggerKind} = 'schedule' and ${t.targetKind} = 'dm'
          and ${t.modelProvider} is null and ${t.modelId} is null)`,
    ),
    check("automations_max_runs_per_day_check", sql`${t.maxRunsPerDay} between 1 and 288`),
    // Phase 07.17 (D-02, D-16, PD-05): fan-out only where no outside content arrives with the trigger. 34-13: the
    // follow-up branch is coalesced, so a null source makes the check false (a NULL check passes).
    check(
      "automations_fan_out_check",
      sql`not ${t.fanOutEnabled} or (${t.actionKind} = 'agent_turn' and ${t.triggerKind} = 'schedule'
          and (${t.targetKind} in ('channel','board')
            or (coalesce(${t.sourceKind} = 'personal_whatsapp', false) and ${t.targetKind} = 'dm')))`,
    ),
    // Phase 34 (D-04): a follow-up reads new messages of its owner's allowed personal WhatsApp chats.
    check(
      "automations_source_kind_check",
      sql`${t.sourceKind} is null or ${t.sourceKind} = 'personal_whatsapp'`,
    ),
    check("automations_fan_out_per_run_check", sql`${t.fanOutPerRun} between 1 and 25`),
    check(
      "automations_fan_out_per_day_check",
      sql`${t.fanOutPerDay} between 1 and 500 and ${t.fanOutPerDay} >= ${t.fanOutPerRun}`,
    ),
    check(
      "automations_escalation_targets_check",
      sql`jsonb_typeof(${t.escalationTargets}) = 'array' and jsonb_array_length(${t.escalationTargets}) <= 5`,
    ),
    check("automations_consecutive_failures_check", sql`${t.consecutiveFailures} >= 0`),
    check("automations_version_check", sql`${t.version} >= 1`),
    // Phase 07.23 (D-15): the delivery choice exists only for a DM target.
    check("automations_dm_delivery_check", sql`${t.dmDelivery} in ('same','new_chat')`),
    check("automations_dm_delivery_target_check", sql`${t.dmDelivery} = 'same' or ${t.targetKind} = 'dm'`),
    check(
      "automations_paused_reason_len_check",
      sql`${t.pausedReason} is null or char_length(${t.pausedReason}) <= 200`,
    ),
    check(
      "automations_config_check",
      sql`jsonb_typeof(${t.inboundConfig}) = 'object' and jsonb_typeof(${t.config}) = 'object'`,
    ),
    // Phase 07.24 (D-17, D-27): the board-date field and offset come together, only on a `board_date` trigger.
    check(
      "automations_board_date_check",
      sql`(${t.scheduleKind} = 'board_date' and ${t.boardDateField} is not null and ${t.boardDateOffsetDays} is not null
          and char_length(${t.boardDateField}) between 1 and 64 and ${t.boardDateOffsetDays} between 0 and 60)
        or (${t.scheduleKind} <> 'board_date' and ${t.boardDateField} is null and ${t.boardDateOffsetDays} is null)`,
    ),
    // Phase 07.24 (D-16, D-24): a reminder is scheduled, lands in its owner's notices (target `dm`, or a board's cards
    // on a `board_date` trigger), and starts no run: no prompt, no fan-out, no model. A note belongs to a reminder.
    check(
      "automations_reminder_check",
      sql`(${t.actionKind} <> 'reminder' or (${t.triggerKind} = 'schedule'
          and (${t.targetKind} = 'dm' or (${t.targetKind} = 'board' and ${t.scheduleKind} = 'board_date'))
          and not ${t.fanOutEnabled} and ${t.modelProvider} is null and ${t.modelId} is null
          and ${t.instructions} = ''))
        and (${t.actionKind} = 'reminder' or ${t.reminderNote} is null)`,
    ),
    // Phase 07.24 (D-26): ended ⇔ a reason, and an ended automation has no next run.
    check(
      "automations_ended_check",
      sql`(${t.endedAt} is null) = (${t.endReason} is null)
        and (${t.endReason} is null or ${t.endReason} in ('once','end_date','missed','cancelled'))
        and (${t.endedAt} is null or ${t.nextRunAt} is null)`,
    ),
    // Phase 07.24 (D-15, D-24): a bot-catalog model is a provider and an id, or neither.
    check(
      "automations_model_check",
      sql`(${t.modelProvider} is null and ${t.modelId} is null)
        or (${t.modelProvider} is not null and ${t.modelId} is not null
          and char_length(${t.modelProvider}) between 1 and 64 and char_length(${t.modelId}) between 1 and 200)`,
    ),
    // Phase 07.24 (D-24): a model applies only to a run that owns its session: "A new chat each run".
    check(
      "automations_model_delivery_check",
      sql`(${t.modelProvider} is null and ${t.modelId} is null)
        or (${t.targetKind} = 'dm' and ${t.dmDelivery} = 'new_chat')`,
    ),
    // Phase 07.24 (D-14): an end date only on a repeating schedule.
    check(
      "automations_ends_on_check",
      sql`${t.endsOn} is null or (${t.triggerKind} = 'schedule' and ${t.scheduleKind} in ('cron','board_date'))`,
    ),
    check(
      "automations_reminder_note_len_check",
      sql`${t.reminderNote} is null or char_length(${t.reminderNote}) <= 500`,
    ),
    /** One digest per person (D-05). */
    uniqueIndex("automations_digest_uq")
      .on(t.organizationId, t.runAsUserId)
      .where(sql`action_kind = 'digest'`),
    index("automations_due_idx").on(t.nextRunAt).where(sql`status = 'active' and trigger_kind = 'schedule'`),
    index("automations_run_as_idx").on(t.organizationId, t.runAsUserId),
    index("automations_agent_idx").on(t.organizationId, t.agentId),
    index("automations_conversation_idx")
      .on(t.organizationId, t.conversationId)
      .where(sql`conversation_id is not null`),
    index("automations_board_column_idx").on(t.boardColumnId).where(sql`board_column_id is not null`),
  ],
);

/**
 * An inbound webhook URL (D-02, D-07, Pitfall 4). `public_id` is the unguessable path segment (26 Crockford base32
 * characters, unique across organizations: the public route finds the organization by it). Secrets are sealed
 * `webhook_secret` rows; the previous one stays valid until `previous_valid_until` (rotation grace). Deleting the
 * automation unlinks the endpoint and `deleted_at` tombstones it, so the route answers 410 rather than 404.
 */
export const webhookEndpoints = appSchema.table(
  "webhook_endpoints",
  {
    id: id(),
    organizationId: orgId(),
    automationId: uuid("automation_id"),
    publicId: text("public_id").notNull(),
    secretId: uuid("secret_id"),
    previousSecretId: uuid("previous_secret_id"),
    previousValidUntil: ts("previous_valid_until"),
    secretSetAt: ts("secret_set_at").notNull().defaultNow(),
    lastRejectedAt: ts("last_rejected_at"),
    lastRejectedReason: text("last_rejected_reason", {
      enum: ["signature", "timestamp", "too_large", "rate_limited"],
    }),
    deletedAt: ts("deleted_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("webhook_endpoints_org_id_uq").on(t.organizationId, t.id),
    unique("webhook_endpoints_public_id_uq").on(t.publicId),
    foreignKey({
      name: "webhook_endpoints_automation_fk",
      columns: [t.organizationId, t.automationId],
      foreignColumns: [automations.organizationId, automations.id],
    }).onDelete("set null"),
    uniqueIndex("webhook_endpoints_automation_uq").on(t.automationId).where(sql`automation_id is not null`),
    check("webhook_endpoints_public_id_check", sql`${t.publicId} ~* '^[0-9a-hjkmnp-tv-z]{26}$'`),
    check(
      "webhook_endpoints_rejected_reason_check",
      sql`${t.lastRejectedReason} is null
        or ${t.lastRejectedReason} in ('signature','timestamp','too_large','rate_limited')`,
    ),
  ],
);

/**
 * An IMAP mailbox an automation polls (D-02): its owner's keychain item holds the sign-in (a deleted item unlinks it and
 * the poll answers `auth_failed`). `uid_validity` / `last_uid` are the IMAP cursor; a changed UIDVALIDITY restarts it.
 */
export const mailboxes = appSchema.table(
  "mailboxes",
  {
    id: id(),
    organizationId: orgId(),
    automationId: uuid("automation_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    vaultItemId: uuid("vault_item_id"),
    host: text("host").notNull(),
    port: integer("port").notNull().default(993),
    folder: text("folder").notNull().default("INBOX"),
    pollIntervalMinutes: integer("poll_interval_minutes").notNull().default(5),
    uidValidity: bigint("uid_validity", { mode: "number" }),
    lastUid: bigint("last_uid", { mode: "number" }),
    nextPollAt: ts("next_poll_at").notNull().defaultNow(),
    lastPolledAt: ts("last_polled_at"),
    lastNewCount: integer("last_new_count").notNull().default(0),
    status: text("status", { enum: ["active", "auth_failed", "unreachable", "paused"] })
      .notNull()
      .default("active"),
    lastErrorCode: text("last_error_code"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("mailboxes_org_id_uq").on(t.organizationId, t.id),
    unique("mailboxes_automation_uq").on(t.automationId),
    foreignKey({
      name: "mailboxes_automation_fk",
      columns: [t.organizationId, t.automationId],
      foreignColumns: [automations.organizationId, automations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "mailboxes_vault_item_fk",
      columns: [t.organizationId, t.vaultItemId],
      foreignColumns: [vaultItems.organizationId, vaultItems.id],
    }).onDelete("set null"),
    index("mailboxes_vault_item_idx")
      .on(t.organizationId, t.vaultItemId)
      .where(sql`vault_item_id is not null`),
    index("mailboxes_due_idx").on(t.nextPollAt).where(sql`status in ('active','unreachable')`),
    check("mailboxes_host_len_check", sql`char_length(${t.host}) between 1 and 253`),
    check("mailboxes_port_check", sql`${t.port} between 1 and 65535`),
    check("mailboxes_folder_len_check", sql`char_length(${t.folder}) between 1 and 200`),
    check("mailboxes_poll_interval_check", sql`${t.pollIntervalMinutes} in (5,10,15,30,60)`),
    check("mailboxes_status_check", sql`${t.status} in ('active','auth_failed','unreachable','paused')`),
    check("mailboxes_last_new_count_check", sql`${t.lastNewCount} >= 0`),
    check(
      "mailboxes_last_error_code_len_check",
      sql`${t.lastErrorCode} is null or char_length(${t.lastErrorCode}) <= 64`,
    ),
  ],
);

/**
 * One inbound item (D-02, D-07): a webhook delivery or a mail message, exactly one source. Idempotent per source by
 * `external_id` (`webhook-id`, `Message-ID`; Pitfall 6): a repeat only bumps `duplicate_count`. Untrusted, text-only
 * content with caps (Pitfall 3); `content_purged_at` (the 30-day retention) requires every content column cleared.
 */
export const automationEvents = appSchema.table(
  "automation_events",
  {
    id: id(),
    organizationId: orgId(),
    source: text("source", { enum: ["webhook", "mail"] }).notNull(),
    webhookEndpointId: uuid("webhook_endpoint_id"),
    mailboxId: uuid("mailbox_id"),
    externalId: text("external_id").notNull(),
    /** Groups a conversation of inbound items (the mail thread root, a configured JSON pointer). */
    threadKey: text("thread_key"),
    subject: text("subject"),
    sender: text("sender"),
    bodyText: text("body_text"),
    bodyJson: jsonb("body_json").$type<unknown>(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    result: text("result", { enum: ["accepted", "not_run"] }).notNull(),
    reason: text("reason"),
    /** The message the platform posted for it (a deleted message only unlinks). */
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
    boardCardMessageId: uuid("board_card_message_id"),
    /** The full-text reply posted after the card when the card's field cut the text (outside content too, LO-05). */
    fullMessageId: uuid("full_message_id").references(() => messages.id, { onDelete: "set null" }),
    duplicateCount: integer("duplicate_count").notNull().default(0),
    lastDuplicateAt: ts("last_duplicate_at"),
    contentPurgedAt: ts("content_purged_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("automation_events_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "automation_events_webhook_endpoint_fk",
      columns: [t.organizationId, t.webhookEndpointId],
      foreignColumns: [webhookEndpoints.organizationId, webhookEndpoints.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "automation_events_mailbox_fk",
      columns: [t.organizationId, t.mailboxId],
      foreignColumns: [mailboxes.organizationId, mailboxes.id],
    }).onDelete("cascade"),
    unique("automation_events_webhook_external_uq").on(t.webhookEndpointId, t.externalId),
    unique("automation_events_mailbox_external_uq").on(t.mailboxId, t.externalId),
    index("automation_events_thread_idx").on(t.organizationId, t.threadKey),
    index("automation_events_message_idx").on(t.messageId).where(sql`message_id is not null`),
    // The other half of the mention path's `message_id OR board_card_message_id` lookup (07.6 review A MD-07).
    index("automation_events_board_card_idx")
      .on(t.boardCardMessageId)
      .where(sql`board_card_message_id is not null`),
    index("automation_events_full_message_idx").on(t.fullMessageId).where(sql`full_message_id is not null`),
    index("automation_events_retention_idx").on(t.receivedAt).where(sql`content_purged_at is null`),
    check(
      "automation_events_source_check",
      sql`(${t.source} = 'webhook' and ${t.webhookEndpointId} is not null and ${t.mailboxId} is null)
        or (${t.source} = 'mail' and ${t.mailboxId} is not null and ${t.webhookEndpointId} is null)`,
    ),
    check("automation_events_external_id_len_check", sql`char_length(${t.externalId}) between 1 and 998`),
    check(
      "automation_events_thread_key_len_check",
      sql`${t.threadKey} is null or char_length(${t.threadKey}) <= 998`,
    ),
    check(
      "automation_events_subject_len_check",
      sql`${t.subject} is null or char_length(${t.subject}) <= 500`,
    ),
    check("automation_events_sender_len_check", sql`${t.sender} is null or char_length(${t.sender}) <= 320`),
    check(
      "automation_events_body_text_len_check",
      sql`${t.bodyText} is null or char_length(${t.bodyText}) <= 32768`,
    ),
    check(
      "automation_events_body_json_size_check",
      sql`${t.bodyJson} is null or octet_length(${t.bodyJson}::text) <= 131072`,
    ),
    check("automation_events_result_check", sql`${t.result} in ('accepted','not_run')`),
    check("automation_events_reason_len_check", sql`${t.reason} is null or char_length(${t.reason}) <= 64`),
    check("automation_events_duplicate_count_check", sql`${t.duplicateCount} >= 0`),
    check(
      "automation_events_purged_check",
      sql`${t.contentPurgedAt} is null or (${t.subject} is null and ${t.sender} is null and ${t.bodyText} is null
        and ${t.bodyJson} is null and ${t.threadKey} is null)`,
    ),
  ],
);

/**
 * One run of an automation (D-07, Pitfall 6): unique per scheduled instant and per inbound item, so a retried job never
 * runs twice. `queued → delivered` (the run card posted and the turn handed to the cell) → `answered` / `no_reply`;
 * `skipped` (a cap, a missed instant) and `failed` carry a `reason` code. Webhook and mail runs start `tainted`.
 */
export const automationRuns = appSchema.table(
  "automation_runs",
  {
    id: id(),
    organizationId: orgId(),
    automationId: uuid("automation_id").notNull(),
    trigger: text("trigger", { enum: ["schedule", "webhook", "mail", "manual"] }).notNull(),
    scheduledFor: ts("scheduled_for"),
    inboundEventId: uuid("inbound_event_id"),
    status: text("status", { enum: ["queued", "delivered", "answered", "skipped", "failed", "no_reply"] })
      .notNull()
      .default("queued"),
    reason: text("reason"),
    /** The platform-owned run card (a deleted message only unlinks). */
    anchorMessageId: uuid("anchor_message_id").references(() => messages.id, { onDelete: "set null" }),
    boardCardMessageId: uuid("board_card_message_id"),
    /** The `agent.automation_run.v1` event id handed to the cell. */
    agentEventId: uuid("agent_event_id"),
    tainted: boolean("tainted").notNull().default(false),
    deliveredAt: ts("delivered_at"),
    answeredAt: ts("answered_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    /** Phase 07.17: target of the composite key of `automation_conversations.run_id` (FKs bypass RLS). */
    unique("automation_runs_org_id_uq").on(t.organizationId, t.id),
    unique("automation_runs_background_uq").on(t.organizationId, t.automationId, t.id),
    foreignKey({
      name: "automation_runs_automation_fk",
      columns: [t.organizationId, t.automationId],
      foreignColumns: [automations.organizationId, automations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "automation_runs_inbound_event_fk",
      columns: [t.organizationId, t.inboundEventId],
      foreignColumns: [automationEvents.organizationId, automationEvents.id],
    }).onDelete("set null"),
    uniqueIndex("automation_runs_scheduled_uq")
      .on(t.automationId, t.scheduledFor)
      .where(sql`scheduled_for is not null`),
    uniqueIndex("automation_runs_inbound_uq")
      .on(t.automationId, t.inboundEventId)
      .where(sql`inbound_event_id is not null`),
    index("automation_runs_delivered_idx").on(t.status, t.deliveredAt).where(sql`status = 'delivered'`),
    index("automation_runs_automation_idx").on(t.automationId, t.createdAt.desc()),
    index("automation_runs_anchor_idx").on(t.anchorMessageId).where(sql`anchor_message_id is not null`),
    index("automation_runs_inbound_event_idx").on(t.inboundEventId).where(sql`inbound_event_id is not null`),
    check("automation_runs_trigger_check", sql`${t.trigger} in ('schedule','webhook','mail','manual')`),
    check(
      "automation_runs_status_check",
      sql`${t.status} in ('queued','delivered','answered','skipped','failed','no_reply')`,
    ),
    check(
      "automation_runs_scheduled_check",
      sql`(${t.trigger} = 'schedule') = (${t.scheduledFor} is not null)`,
    ),
    check(
      "automation_runs_inbound_check",
      sql`${t.inboundEventId} is null or ${t.trigger} in ('webhook','mail')`,
    ),
    check("automation_runs_reason_len_check", sql`${t.reason} is null or char_length(${t.reason}) <= 64`),
  ],
);

/**
 * Phase 07.17 (D-03, P1, ADR-0028 §12): one conversation a fan-out run opened for one external item. The dedupe key is
 * (automation, keyed HMAC-SHA256 hex of the item's external key, code review WR-06): a key opened once is never
 * opened again by that automation, even after its root is deleted (`root_message_id` then reads NULL and the row stays). Ids and the key hash only: never the
 * key in clear, a title or a body. `status` follows the item's own bot turn (`agent_event_id`): `queued` (posted, job
 * sent) → `delivered`, or `skipped` / `failed` with an `AutomationRunReason` code. 07.17 code review WR-02: `waiting`
 * (reason `session_capacity` or `agent_daily_limit`) is an item whose turn found no free Work Zone session or the bot at
 * its daily limit; it goes back to `queued` with `attempt + 1` (a new derived event id) when one of the bot's sessions
 * ends, or on the automation's next local day, at most `AUTOMATION_ITEM_ATTEMPTS_MAX` times.
 */
export const automationConversations = appSchema.table(
  "automation_conversations",
  {
    id: id(),
    organizationId: orgId(),
    automationId: uuid("automation_id").notNull(),
    /** The run whose turn opened it. */
    runId: uuid("run_id").notNull(),
    externalKeyHash: text("external_key_hash").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    /**
     * The opened root (a board card or a top-level message). A deleted root only unlinks (`ON DELETE SET NULL
     * ("root_message_id")`, hand-narrowed in the migration so `conversation_id` is never cleared).
     */
    rootMessageId: uuid("root_message_id"),
    status: text("status", { enum: ["queued", "delivered", "waiting", "skipped", "failed"] })
      .notNull()
      .default("queued"),
    reason: text("reason"),
    /** The `agent.automation_item.v1` event id of the item's own turn. */
    agentEventId: uuid("agent_event_id"),
    /** WR-02: how many times the item was queued again after waiting (0 = its first turn); part of its event id. */
    attempt: smallint("attempt").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("automation_conversations_key_uq").on(t.automationId, t.externalKeyHash),
    unique("automation_conversations_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "automation_conversations_automation_fk",
      columns: [t.organizationId, t.automationId],
      foreignColumns: [automations.organizationId, automations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "automation_conversations_run_fk",
      columns: [t.organizationId, t.runId],
      foreignColumns: [automationRuns.organizationId, automationRuns.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "automation_conversations_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    /** The root is a message of the opened conversation. */
    foreignKey({
      name: "automation_conversations_root_fk",
      columns: [t.rootMessageId, t.conversationId],
      foreignColumns: [messages.id, messages.conversationId],
    }).onDelete("set null"),
    check("automation_conversations_hash_check", sql`${t.externalKeyHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "automation_conversations_status_check",
      sql`${t.status} in ('queued','delivered','waiting','skipped','failed')`,
    ),
    check("automation_conversations_attempt_check", sql`${t.attempt} between 0 and 100`),
    check(
      "automation_conversations_reason_len_check",
      sql`${t.reason} is null or char_length(${t.reason}) <= 64`,
    ),
    /** The per-day cap counts an automation's rows since the local day start. */
    index("automation_conversations_day_idx").on(t.automationId, t.createdAt),
    index("automation_conversations_run_idx").on(t.runId),
    /** Inbound replies and the board exemption find an opened root by its message id. */
    index("automation_conversations_root_idx").on(t.rootMessageId).where(sql`root_message_id is not null`),
    /** WR-02: the waiting items, oldest first (a session ended, or the automation's next local day). */
    index("automation_conversations_waiting_idx")
      .on(t.automationId, t.updatedAt)
      .where(sql`status = 'waiting'`),
  ],
);

/**
 * A bot's proposal of a scheduled automation (D-03, R5): the stored action of its `automation.create` approval, which
 * only the run-as person decides. Applying it creates the automation (`automation_id`); `edited` records that the person
 * changed it before applying. Phase 07.24 (D-13, D-14, D-16, D-17, D-19; ADR-0060): a proposal may also be a one-off
 * (`once` at `run_once_at`), end on a date, fire N days before a board card's date (`board_date`, a `board` target
 * without a column) or be a reminder (no instructions, an optional note), with the same rules as `automations`; every
 * proposal stored before 07.24 reads `cron` and `agent_turn`.
 */
export const automationDrafts = appSchema.table(
  "automation_drafts",
  {
    management: jsonb("management").$type<Record<string, unknown>>(),
    routineTemplate: text("routine_template", { enum: ["morning", "monday", "ideas"] }),
    id: id(),
    growthSuggestionId: uuid("growth_suggestion_id"),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    runAsUserId: uuid("run_as_user_id").notNull(),
    /** The proposing turn (`agent_turns.event_id`). */
    eventId: uuid("event_id"),
    name: text("name").notNull(),
    instructions: text("instructions").notNull(),
    /** Null only for a `once` proposal. */
    scheduleCron: text("schedule_cron"),
    timeZone: text("time_zone").notNull(),
    targetKind: text("target_kind", { enum: ["channel", "thread", "dm", "board"] }).notNull(),
    conversationId: uuid("conversation_id"),
    threadRootMessageId: uuid("thread_root_message_id"),
    maxRunsPerDay: integer("max_runs_per_day").notNull().default(24),
    status: text("status", { enum: ["pending", "applied", "discarded", "expired"] })
      .notNull()
      .default("pending"),
    automationId: uuid("automation_id"),
    edited: boolean("edited").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    scheduleKind: text("schedule_kind", { enum: ["cron", "once", "board_date"] })
      .notNull()
      .default("cron"),
    runOnceAt: ts("run_once_at"),
    endsOn: date("ends_on", { mode: "string" }),
    boardDateField: text("board_date_field"),
    boardDateOffsetDays: integer("board_date_offset_days"),
    actionKind: text("action_kind", { enum: ["agent_turn", "reminder"] })
      .notNull()
      .default("agent_turn"),
    reminderNote: text("reminder_note"),
    /**
     * Phase 34 (D-04): a follow-up proposal (`personal_whatsapp`): applied with that source, to the DM, a new chat per
     * matching message. `source_language` is the card's follow-up lines (es or en); null without a source.
     */
    sourceKind: text("source_kind", { enum: ["personal_whatsapp"] }),
    sourceLanguage: text("source_language", { enum: ["es", "en"] }),
    /** ADR-0157: the proposed watch settings; null = an ordinary automation. */
    watch: jsonb("watch").$type<AutomationWatch>(),
    /** ADR-0186: the proposed review of a mini app; null = any other automation. */
    appReview: jsonb("app_review").$type<AppReviewSettings>(),
  },
  (t) => [
    check(
      "automation_drafts_app_review_check",
      sql`${t.appReview} is null or (jsonb_typeof(${t.appReview}) = 'object' and ${t.actionKind} = 'agent_turn'
          and ${t.scheduleKind} = 'cron' and ${t.targetKind} = 'dm' and ${t.watch} is null and ${t.sourceKind} is null)`,
    ),
    check(
      "automation_drafts_watch_check",
      sql`${t.watch} is null or (jsonb_typeof(${t.watch}) = 'object' and ${t.actionKind} = 'agent_turn'
          and ${t.scheduleKind} = 'cron' and ${t.targetKind} = 'dm')`,
    ),
    check("automation_drafts_origin_ck", sql`num_nonnulls(${t.eventId}, ${t.growthSuggestionId})=1`),
    check(
      "automation_drafts_source_ck",
      sql`(${t.sourceKind} is null and ${t.sourceLanguage} is null)
          or coalesce(${t.sourceKind} = 'personal_whatsapp' and ${t.targetKind} = 'dm' and ${t.actionKind} = 'agent_turn'
            and ${t.scheduleKind} = 'cron' and ${t.sourceLanguage} in ('es','en'), false)`,
    ),
    foreignKey({
      name: "automation_drafts_growth_fk",
      columns: [t.organizationId, t.growthSuggestionId],
      foreignColumns: [memoryGrowthSuggestions.organizationId, memoryGrowthSuggestions.id],
    }),
    uniqueIndex("automation_drafts_growth_uq")
      .on(t.organizationId, t.growthSuggestionId)
      .where(sql`growth_suggestion_id is not null`),
    foreignKey({
      name: "automation_drafts_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "automation_drafts_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "automation_drafts_thread_root_fk",
      columns: [t.threadRootMessageId, t.conversationId],
      foreignColumns: [messages.id, messages.conversationId],
    }).onDelete("cascade"),
    foreignKey({
      name: "automation_drafts_automation_fk",
      columns: [t.organizationId, t.automationId],
      foreignColumns: [automations.organizationId, automations.id],
    }).onDelete("set null"),
    index("automation_drafts_run_as_idx").on(t.organizationId, t.runAsUserId, t.status),
    index("automation_drafts_event_idx").on(t.organizationId, t.eventId),
    index("automation_drafts_agent_idx").on(t.organizationId, t.agentId),
    index("automation_drafts_conversation_idx")
      .on(t.organizationId, t.conversationId)
      .where(sql`conversation_id is not null`),
    index("automation_drafts_automation_idx").on(t.automationId).where(sql`automation_id is not null`),
    check(
      "automation_drafts_routine_ck",
      sql`routine_template is null or (routine_template in ('morning','monday','ideas') and target_kind='dm' and schedule_kind='cron' and ends_on is null and action_kind='agent_turn')`,
    ),
    check("automation_drafts_name_len_check", sql`char_length(${t.name}) between 1 and 120`),
    // Phase 07.24 (D-16): a reminder has no instructions; an agent run's are required by the reminder check.
    check("automation_drafts_instructions_len_check", sql`char_length(${t.instructions}) <= 4000`),
    check(
      "automation_drafts_schedule_len_check",
      sql`char_length(${t.timeZone}) between 1 and 64
        and ((${t.scheduleKind} in ('cron','board_date') and ${t.scheduleCron} is not null
            and char_length(${t.scheduleCron}) between 9 and 120 and ${t.runOnceAt} is null)
          or (${t.scheduleKind} = 'once' and ${t.scheduleCron} is null and ${t.runOnceAt} is not null))`,
    ),
    check(
      "automation_drafts_target_check",
      sql`((${t.targetKind} = 'dm' and ${t.conversationId} is null and ${t.threadRootMessageId} is null)
        or (${t.targetKind} = 'channel' and ${t.conversationId} is not null and ${t.threadRootMessageId} is null)
        or (${t.targetKind} = 'thread' and ${t.conversationId} is not null and ${t.threadRootMessageId} is not null)
        or (${t.targetKind} = 'board' and ${t.conversationId} is not null and ${t.threadRootMessageId} is null
          and ${t.scheduleKind} = 'board_date'))
        and (${t.scheduleKind} <> 'board_date' or ${t.targetKind} = 'board')`,
    ),
    check("automation_drafts_action_kind_check", sql`${t.actionKind} in ('agent_turn','reminder')`),
    check(
      "automation_drafts_reminder_check",
      sql`(${t.actionKind} <> 'reminder' or (${t.instructions} = ''
          and (${t.targetKind} = 'dm' or (${t.targetKind} = 'board' and ${t.scheduleKind} = 'board_date'))))
        and (${t.actionKind} <> 'agent_turn' or char_length(${t.instructions}) >= 1)
        and (${t.actionKind} = 'reminder' or ${t.reminderNote} is null)`,
    ),
    check(
      "automation_drafts_board_date_check",
      sql`(${t.scheduleKind} = 'board_date' and ${t.boardDateField} is not null and ${t.boardDateOffsetDays} is not null
          and char_length(${t.boardDateField}) between 1 and 64 and ${t.boardDateOffsetDays} between 0 and 60)
        or (${t.scheduleKind} <> 'board_date' and ${t.boardDateField} is null and ${t.boardDateOffsetDays} is null)`,
    ),
    check(
      "automation_drafts_ends_on_check",
      sql`${t.endsOn} is null or ${t.scheduleKind} in ('cron','board_date')`,
    ),
    check(
      "automation_drafts_reminder_note_len_check",
      sql`${t.reminderNote} is null or char_length(${t.reminderNote}) <= 500`,
    ),
    check("automation_drafts_max_runs_per_day_check", sql`${t.maxRunsPerDay} between 1 and 288`),
    check("automation_drafts_status_check", sql`${t.status} in ('pending','applied','discarded','expired')`),
  ],
);

/**
 * A board card linked to an external record (D-04, D-09): the fields a template watches, read through a 07.4 connector
 * (`read_tool` with `{ [id_arg]: external_ref }`) as `check_as_user_id`. `snapshot_hash` is sha256 over the canonical
 * JSON of the projected fields (07.5 `canonicalJson`); `last_written_hash` is the compare-and-set base of the last
 * `ocw_record_update` write. One watch per card.
 */
export const watchedRecords = appSchema.table(
  "watched_records",
  {
    id: id(),
    organizationId: orgId(),
    cardMessageId: uuid("card_message_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    mcpServerId: uuid("mcp_server_id").notNull(),
    externalRef: text("external_ref").notNull(),
    readTool: text("read_tool").notNull(),
    writeTool: text("write_tool"),
    noteTool: text("note_tool"),
    idArg: text("id_arg").notNull(),
    /** The watched fields (`WatchedField[]`: a JSON pointer and a label each). */
    fields: jsonb("fields").$type<Array<Record<string, unknown>>>().notNull(),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>(),
    snapshotHash: text("snapshot_hash"),
    lastWrittenHash: text("last_written_hash"),
    /**
     * A write in flight (07.6 review HI-01): set atomically by the compare-and-set's `begin` only while no other lease
     * is live, cleared when the write ends. Bounded, so a crashed API never blocks the record for long.
     */
    writeLeaseUntil: ts("write_lease_until"),
    checkAsUserId: uuid("check_as_user_id").notNull(),
    /** Member account chosen at link time. A deleted account must never silently follow the new default. */
    checkConnectionId: uuid("check_connection_id"),
    checkIntervalMinutes: integer("check_interval_minutes").notNull().default(60),
    nextCheckAt: ts("next_check_at").notNull().defaultNow(),
    checkedAt: ts("checked_at"),
    lastChangedAt: ts("last_changed_at"),
    lastStatus: text("last_status", { enum: ["ok", "changed", "not_connected", "unreachable", "error"] })
      .notNull()
      .default("ok"),
    createdBy: uuid("created_by").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("watched_records_org_id_uq").on(t.organizationId, t.id),
    unique("watched_records_card_uq").on(t.cardMessageId),
    /** The card is a card of the record's board channel. */
    foreignKey({
      name: "watched_records_card_fk",
      columns: [t.cardMessageId, t.conversationId],
      foreignColumns: [boardCards.messageId, boardCards.conversationId],
    }).onDelete("cascade"),
    foreignKey({
      name: "watched_records_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "watched_records_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "watched_records_mcp_server_fk",
      columns: [t.organizationId, t.mcpServerId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    index("watched_records_due_idx").on(t.nextCheckAt),
    index("watched_records_conversation_idx").on(t.organizationId, t.conversationId),
    index("watched_records_agent_idx").on(t.organizationId, t.agentId),
    index("watched_records_mcp_server_idx").on(t.organizationId, t.mcpServerId),
    check("watched_records_external_ref_len_check", sql`char_length(${t.externalRef}) between 1 and 200`),
    check(
      "watched_records_tools_len_check",
      sql`char_length(${t.readTool}) between 1 and 200
        and (${t.writeTool} is null or char_length(${t.writeTool}) between 1 and 200)
        and (${t.noteTool} is null or char_length(${t.noteTool}) between 1 and 200)`,
    ),
    check("watched_records_id_arg_len_check", sql`char_length(${t.idArg}) between 1 and 100`),
    check("watched_records_fields_check", sql`jsonb_typeof(${t.fields}) = 'array'`),
    check(
      "watched_records_snapshot_hash_check",
      sql`${t.snapshotHash} is null or ${t.snapshotHash} ~ ${SHA256_HEX}`,
    ),
    check(
      "watched_records_last_written_hash_check",
      sql`${t.lastWrittenHash} is null or ${t.lastWrittenHash} ~ ${SHA256_HEX}`,
    ),
    check("watched_records_interval_check", sql`${t.checkIntervalMinutes} in (15,30,60,240,1440)`),
    check(
      "watched_records_last_status_check",
      sql`${t.lastStatus} in ('ok','changed','not_connected','unreachable','error')`,
    ),
    check("watched_records_version_check", sql`${t.version} >= 1`),
  ],
);

/**
 * The before → after history of a watched record (D-04). Append-only for the app role (UPDATE and DELETE revoked in
 * post-migrate); it still goes with its watched record (FK cascades are not subject to the grant).
 */
export const watchedRecordChanges = appSchema.table(
  "watched_record_changes",
  {
    id: id(),
    organizationId: orgId(),
    watchedRecordId: uuid("watched_record_id").notNull(),
    detectedAt: ts("detected_at").notNull().defaultNow(),
    source: text("source", { enum: ["access", "schedule", "write", "manual"] }).notNull(),
    before: jsonb("before").$type<Record<string, unknown>>(),
    after: jsonb("after").$type<Record<string, unknown>>().notNull(),
    beforeHash: text("before_hash"),
    afterHash: text("after_hash").notNull(),
    /** The thread reply that reported it (a deleted message only unlinks). */
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
  },
  (t) => [
    foreignKey({
      name: "watched_record_changes_record_fk",
      columns: [t.organizationId, t.watchedRecordId],
      foreignColumns: [watchedRecords.organizationId, watchedRecords.id],
    }).onDelete("cascade"),
    index("watched_record_changes_record_idx").on(t.organizationId, t.watchedRecordId, t.detectedAt),
    index("watched_record_changes_message_idx").on(t.messageId).where(sql`message_id is not null`),
    check("watched_record_changes_source_check", sql`${t.source} in ${WATCHED_CHECK_SOURCES}`),
    check(
      "watched_record_changes_before_hash_check",
      sql`${t.beforeHash} is null or ${t.beforeHash} ~ ${SHA256_HEX}`,
    ),
    check("watched_record_changes_after_hash_check", sql`${t.afterHash} ~ ${SHA256_HEX}`),
  ],
);

/**
 * A Work Zone session's memory summary state (D-06, D-10, D-11): `writing` → `proposed` (a 07.2 proposal,
 * `approval_id`) or `failed`. `unit_id` is the team project the proposal went to, resolved through 07.9's
 * `work_project_repos` at summary time (a deleted unit only unlinks). Behind the session's audience like `work_prompts`
 * (RESTRICTIVE `audience_backstop` in post-migrate).
 */
export const workSessionMemory = appSchema.table(
  "work_session_memory",
  {
    workSessionId: uuid("work_session_id").primaryKey(),
    organizationId: orgId(),
    unitId: uuid("unit_id"),
    status: text("status", { enum: ["writing", "proposed", "failed"] }).notNull(),
    approvalId: uuid("approval_id"),
    /** The session stream's last seq the summary covered. */
    summarizedSeq: bigint("summarized_seq", { mode: "number" }),
    /** Started by the owner's automatic preference, not the button. */
    auto: boolean("auto").notNull().default(false),
    errorCode: text("error_code"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "work_session_memory_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_session_memory_unit_fk",
      columns: [t.organizationId, t.unitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("set null"),
    index("work_session_memory_unit_idx").on(t.organizationId, t.unitId).where(sql`unit_id is not null`),
    check("work_session_memory_status_check", sql`${t.status} in ('writing','proposed','failed')`),
    check(
      "work_session_memory_error_code_len_check",
      sql`${t.errorCode} is null or char_length(${t.errorCode}) <= 64`,
    ),
  ],
);

/** A person's Work Zone memory preference (D-06): propose a summary automatically when a session ends; off by default. */
export const workMemoryPrefs = appSchema.table(
  "work_memory_prefs",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    autoPropose: boolean("auto_propose").notNull().default(false),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.userId] })],
);

/**
 * Phase 07.13 (D-23, D-30, PD-03; ADR-0035): a member's sealed Work Zone browser sign-in for one site, one per (member,
 * site key), the sibling of the bots' `browser_sessions` and never shared with them. The storage state itself is never
 * here: it is the sealed `secret_id` row (kind `browser_session`, AAD `${org}:${user}:browser:workzone:${siteKey}`, which
 * never collides with a bot's `${org}:${user}:browser:${agentId}:${siteKey}`), deleted with it
 * (`work_browser_signin_secret_cleanup`); a member who leaves loses every row (`work_browser_signins_member_gone`).
 * `site_key` is the exact lower-case host (`:port` when not the default). The row is its owner's ALONE: a RESTRICTIVE
 * `personal_owner_only` policy in post-migrate.sql hides it from every session whose `app.user_id` is not `user_id`
 * (another member, an admin, a user-less device path). Expired rows go through `app.purge_work_browser_signins`.
 */
export const workBrowserSignins = appSchema.table(
  "work_browser_signins",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    siteKey: text("site_key").notNull(),
    secretId: uuid("secret_id").notNull(),
    createdAt: createdAt(),
    lastUsedAt: ts("last_used_at"),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    foreignKey({
      name: "work_browser_signins_secret_fk",
      columns: [t.organizationId, t.secretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }).onDelete("cascade"),
    unique("work_browser_signins_owner_site_uq").on(t.organizationId, t.userId, t.siteKey),
    /** Target of `work_browsers_signin_fk`. */
    unique("work_browser_signins_org_id_uq").on(t.organizationId, t.id),
    index("work_browser_signins_secret_idx").on(t.organizationId, t.secretId),
    /** The expiry sweep (`work_browser_sweep_organizations`) runs across organizations. */
    index("work_browser_signins_expires_idx").on(t.expiresAt),
    browserHostCheck("work_browser_signins_site_key_check", t.siteKey),
  ],
);

/** A page origin as the API stores it (`BrowserOrigin`): `scheme://host:port`, never a path, a query or credentials. */
const browserOriginCheck = (name: string, column: AnyPgColumn) =>
  check(
    name,
    sql`${column} is null or (char_length(${column}) <= 300 and ${column} ~ ${sql.raw(String.raw`'^https?://[a-z0-9.\-\[\]:]+:[0-9]{1,5}$'`)})`,
  );

/**
 * Phase 07.13 (D-20, D-22, D-24, PD-04, PD-14 … PD-17): the local browser of one Work Zone session, at most one row per
 * session, deleted with it, behind the session's audience (RESTRICTIVE `audience_backstop` in post-migrate, as
 * `work_prompts`). `origin` is the page's origin only (`BrowserOrigin`). `controller_user_id` + `lease_id` +
 * `lease_expires_at` are a person's takeover lease (all three or none); `lease_input` = the holder sent input during the
 * current lease, recorded before the input reaches the page. `signin_id` / `signin_user_id` = the member sign-in loaded
 * into the page (a deleted sign-in only unlinks `signin_id`). `upload_*` = the one-use hand-back upload the API minted
 * (member, origin, expiry; all four or none). No storage state is ever a column (P7).
 */
export const workBrowsers = appSchema.table(
  "work_browsers",
  {
    workSessionId: uuid("work_session_id").primaryKey(),
    organizationId: orgId(),
    state: text("state", { enum: ["open", "closed"] })
      .notNull()
      .default("open"),
    origin: text("origin"),
    controllerUserId: uuid("controller_user_id"),
    leaseId: uuid("lease_id"),
    leaseExpiresAt: ts("lease_expires_at"),
    leaseInput: boolean("lease_input").notNull().default(false),
    signinId: uuid("signin_id"),
    signinUserId: uuid("signin_user_id"),
    uploadId: uuid("upload_id"),
    uploadUserId: uuid("upload_user_id"),
    uploadOrigin: text("upload_origin"),
    uploadExpiresAt: ts("upload_expires_at"),
    openedAt: ts("opened_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    closedAt: ts("closed_at"),
  },
  (t) => [
    // Composite with the organization (FKs bypass RLS). The migration narrows the sign-in action to
    // `SET NULL ("signin_id")` (no drizzle builder for the column list), so a deleted sign-in never nulls
    // `organization_id`.
    foreignKey({
      name: "work_browsers_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_browsers_signin_fk",
      columns: [t.organizationId, t.signinId],
      foreignColumns: [workBrowserSignins.organizationId, workBrowserSignins.id],
    }).onDelete("set null"),
    index("work_browsers_signin_idx").on(t.organizationId, t.signinId).where(sql`signin_id is not null`),
    /** The lapsed-lease sweep (`work_browser_sweep_organizations`) runs across organizations. */
    index("work_browsers_lease_idx").on(t.leaseExpiresAt).where(sql`lease_id is not null`),
    check("work_browsers_state_ck", sql`${t.state} in ('open','closed')`),
    browserOriginCheck("work_browsers_origin_ck", t.origin),
    browserOriginCheck("work_browsers_upload_origin_ck", t.uploadOrigin),
    check(
      "work_browsers_lease_ck",
      sql`(${t.leaseId} is null) = (${t.controllerUserId} is null) and (${t.leaseId} is null) = (${t.leaseExpiresAt} is null)`,
    ),
    check(
      "work_browsers_upload_ck",
      sql`(${t.uploadId} is null) = (${t.uploadUserId} is null) and (${t.uploadId} is null) = (${t.uploadOrigin} is null)
        and (${t.uploadId} is null) = (${t.uploadExpiresAt} is null)`,
    ),
  ],
);

// ---------------------------------------------------------------- connector calls (Phase 07.42)

/** `awaiting_approval` and `running` are open; every other state is final. As `@ocw/contracts` `WorkConnectorCallState`. */
const CONNECTOR_CALL_STATES = ["awaiting_approval", "running", "ok", "refused", "failed", "unknown"] as const;
/** Why a call was refused or failed. As `@ocw/contracts` `WorkConnectorCallCode`. */
const CONNECTOR_CALL_CODES = [
  "not_connected",
  "needs_reconnect",
  "account_choice_required",
  "account_not_found",
  "approval_denied",
  "approval_expired",
  "plan_mode",
  "cap_reached",
  "insufficient_scope",
  "blocked",
  "error",
  "invalid",
  "denied",
  "approval_required",
  "unavailable",
  "service_error",
] as const;
const textIn = (column: AnyPgColumn, values: readonly string[]) =>
  sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(","))})`;

/**
 * Phase 07.42 (ADR-0117 §3; D-03): one row per call of a Work Zone prompt over the connector bridge. `request_id` is the
 * device's: a frame that comes twice finds the first row, so it never reaches the service again. The rows of a prompt are
 * what its cap counts. Behind the session's audience (RESTRICTIVE `audience_backstop` in post-migrate).
 *
 * The tool is known by the catalog's key, `server_id` + `tool_name` (the service's own name). `logical_tool` is the name
 * rules and the audit used at that moment. The name the grant gave the model is not kept: it can change between grants.
 * `title` and `account_label` are what readers see, as they were then. The ids of the server and the account have no
 * foreign key, so the history survives both (as `tool_call_approvals`). All tool columns are null for a name outside the
 * grant. Never a result. `arguments_canonical` only while a person decides the call.
 */
export const workConnectorCalls = appSchema.table(
  "work_connector_calls",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    promptId: uuid("prompt_id").notNull(),
    authorUserId: uuid("author_user_id").notNull(),
    /** The person who asked the bot; the author for a person's own prompt. */
    requesterUserId: uuid("requester_user_id").notNull(),
    sponsorAgentId: uuid("sponsor_agent_id"),
    deviceId: uuid("device_id").notNull(),
    generation: uuid("generation").notNull(),
    requestId: uuid("request_id").notNull(),
    serverId: uuid("server_id"),
    toolName: text("tool_name"),
    logicalTool: text("logical_tool"),
    title: text("title"),
    readOnly: boolean("read_only"),
    /** Null until the account is chosen. */
    accountId: uuid("account_id"),
    accountLabel: text("account_label"),
    /** The account is the author's own, not one shared with them. */
    ownAccount: boolean("own_account"),
    state: text("state", { enum: CONNECTOR_CALL_STATES }).notNull(),
    refusalCode: text("refusal_code", { enum: CONNECTOR_CALL_CODES }),
    approvalId: uuid("approval_id"),
    argumentsCanonical: text("arguments_canonical"),
    argumentsSha256: text("arguments_sha256").notNull(),
    createdAt: createdAt(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    unique("work_connector_calls_request_uq").on(t.organizationId, t.requestId),
    index("work_connector_calls_prompt_idx").on(t.organizationId, t.workSessionId, t.promptId),
    foreignKey({
      name: "work_connector_calls_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "work_connector_calls_prompt_fk",
      columns: [t.organizationId, t.workSessionId, t.promptId],
      foreignColumns: [workPrompts.organizationId, workPrompts.workSessionId, workPrompts.id],
    }).onDelete("cascade"),
    check("work_connector_calls_state_ck", textIn(t.state, CONNECTOR_CALL_STATES)),
    check(
      "work_connector_calls_code_ck",
      sql`(${t.refusalCode} is not null) = (${t.state} in ('refused','failed'))
        and (${t.refusalCode} is null or ${textIn(t.refusalCode, CONNECTOR_CALL_CODES)})`,
    ),
    check(
      "work_connector_calls_finished_ck",
      sql`(${t.finishedAt} is null) = (${t.state} in ('awaiting_approval','running'))`,
    ),
    check(
      "work_connector_calls_tool_ck",
      sql`num_nonnulls(${t.serverId},${t.toolName},${t.logicalTool},${t.title},${t.readOnly}) in (0,5)
        and (${t.title} is null or char_length(${t.title}) between 1 and 120)`,
    ),
    check(
      "work_connector_calls_account_ck",
      sql`num_nonnulls(${t.accountId},${t.accountLabel},${t.ownAccount}) in (0,3)
        and (${t.accountLabel} is null or char_length(${t.accountLabel}) between 1 and 60)`,
    ),
    check(
      "work_connector_calls_arguments_ck",
      sql`${t.argumentsCanonical} is null
        or (${t.state} = 'awaiting_approval' and octet_length(${t.argumentsCanonical}) <= 32768)`,
    ),
    check("work_connector_calls_arguments_sha256_ck", sql`${t.argumentsSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

// ---------------------------------------------------------------- HR (Phase 07.19)

/** A user column of the HR tables: the person's account may be deleted; the HR row stays, unattributed. */
const hrUser = (name: string) => uuid(name).references(() => user.id, { onDelete: "set null" });
/** An ISO 4217 code (the contracts' `HrCurrency` table decides which ones are usable). */
const hrCurrencyCheck = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} is null or ${column} ~ '^[A-Z]{3}$'`);
/** `PercentString` of the contracts (`hr/money.ts`): up to 3 integer and 4 decimal digits, never an exponent. */
const hrPercentCheck = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} is null or ${column} ~ ${sql.raw(String.raw`'^\d{1,3}(\.\d{1,4})?$'`)}`);
/** `Period` of the contracts: `YYYY-MM`. */
const hrPeriodCheck = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} ~ ${sql.raw(String.raw`'^\d{4}-(0[1-9]|1[0-2])$'`)}`);
/** `TimeOfDay` of the contracts: `HH:MM`, 24-hour clock. */
const hrTimeCheck = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} ~ ${sql.raw(String.raw`'^([01]\d|2[0-3]):[0-5]\d$'`)}`);
/** A bounded text: null, or 1 … `max` characters. */
const hrTextCheck = (name: string, column: AnyPgColumn, max: number) =>
  check(name, sql`${column} is null or char_length(${column}) between 1 and ${sql.raw(String(max))}`);

/**
 * Phase 07.19 (D-24, D-28, D-29; ADR-0054): the organization's HR settings, one row per organization: the HR agent, the
 * timezone and the monthly calculation and chase instants, the FX deviation threshold (PD-22), the preset applied at
 * setup and `next_run_at` (read across organizations only by `app.due_hr_orgs`). Readable by every member; written
 * only through the HR lens or a user-less transaction (RESTRICTIVE policies in post-migrate.sql).
 */
export const hrSettings = appSchema.table(
  "hr_settings",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id"),
    timeZone: text("time_zone").notNull().default("UTC"),
    calcDay: smallint("calc_day").notNull().default(24),
    calcTime: text("calc_time").notNull().default("09:00"),
    chaseDay: smallint("chase_day").notNull().default(29),
    chaseTime: text("chase_time").notNull().default("09:00"),
    fxDeviationPercent: text("fx_deviation_percent").notNull().default("5"),
    preset: text("preset"),
    nextRunAt: ts("next_run_at"),
    managersConversationId: uuid("managers_conversation_id"),
    /** Phase 07.20 (D-24, D-26, D-27, D-30, PD-30, PD-31; ADR-0055): time and absences. */
    timeCheckTime: text("time_check_time").notNull().default("09:00"),
    breakTypes: jsonb("break_types").notNull().default(["Break", "Meal", "Personal"]),
    minWorkedMinutes: integer("min_worked_minutes").notNull().default(240),
    weeklyDeviationPercent: integer("weekly_deviation_percent").notNull().default(15),
    longDayMinutes: integer("long_day_minutes").notNull().default(720),
    longBreakMinutes: integer("long_break_minutes").notNull().default(120),
    calendarId: uuid("calendar_id"),
    workersConversationId: uuid("workers_conversation_id"),
    timeDigestOn: date("time_digest_on", { mode: "string" }),
    /** PD-31: null until a manager starts counting clock data for pay and notices. */
    clockFrom: date("clock_from", { mode: "string" }),
    /**
     * 07.20 review ME-05: when the quarter-hour time tick last handled the organization; `app.due_hr_time_orgs` lists
     * the least recently ticked first, so no organization waits behind the first batch forever.
     */
    timeTickedAt: ts("time_ticked_at"),
    /**
     * Phase 07.21 (D-02, D-21, PD-07; ADR-0056): the profile fields the organization collects (`HrProfileFields` of the
     * contracts, at most 20; never a bank field). Preset A gets the seven preset A fields from the migration.
     */
    profileFields: jsonb("profile_fields").notNull().default([]),
    /** Phase 07.21 (D-23, PD-11): how many days before the calculation day due raise steps become proposals. */
    raiseLeadDays: smallint("raise_lead_days").notNull().default(3),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("hr_settings_org_uq").on(t.organizationId),
    // Narrowed to `SET NULL ("agent_id")` and `SET NULL ("managers_conversation_id")` in the migration (no drizzle
    // builder for the column list), so a deleted bot or conversation never nulls `organization_id`.
    foreignKey({
      name: "hr_settings_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("set null"),
    foreignKey({
      name: "hr_settings_managers_conversation_fk",
      columns: [t.organizationId, t.managersConversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("set null"),
    /** The minute tick's scan (`app.due_hr_orgs`). */
    index("hr_settings_next_run_idx").on(t.nextRunAt).where(sql`next_run_at is not null`),
    check("hr_settings_time_zone_ck", sql`char_length(${t.timeZone}) between 1 and 64`),
    check("hr_settings_calc_day_ck", sql`${t.calcDay} between 1 and 28`),
    hrTimeCheck("hr_settings_calc_time_ck", t.calcTime),
    check("hr_settings_chase_day_ck", sql`${t.chaseDay} between 1 and 31`),
    hrTimeCheck("hr_settings_chase_time_ck", t.chaseTime),
    check(
      "hr_settings_fx_deviation_percent_ck",
      sql`${t.fxDeviationPercent} ~ ${sql.raw(String.raw`'^\d{1,3}(\.\d{1,4})?$'`)}`,
    ),
    check("hr_settings_preset_ck", sql`${t.preset} is null or ${t.preset} in ('A')`),
    // Phase 07.20. Both keys narrowed to `SET NULL ("calendar_id")` / `SET NULL ("workers_conversation_id")` in the
    // migration, as 07.19 did for the managers' conversation.
    foreignKey({
      name: "hr_settings_calendar_fk",
      columns: [t.organizationId, t.calendarId],
      foreignColumns: [hrCalendars.organizationId, hrCalendars.id],
    }).onDelete("set null"),
    foreignKey({
      name: "hr_settings_workers_conversation_fk",
      columns: [t.organizationId, t.workersConversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("set null"),
    hrTimeCheck("hr_settings_time_check_time_ck", t.timeCheckTime),
    // PD-30: one to six labels of 1-24 characters.
    check(
      "hr_settings_break_types_ck",
      sql`jsonb_typeof(${t.breakTypes}) = 'array' and jsonb_array_length(${t.breakTypes}) between 1 and 6
        and not jsonb_path_exists(${t.breakTypes}, '$[*] ? (@.type() != "string" || !(@ like_regex "^.{1,24}$"))')`,
    ),
    check("hr_settings_min_worked_minutes_ck", sql`${t.minWorkedMinutes} between 0 and 1440`),
    check("hr_settings_weekly_deviation_percent_ck", sql`${t.weeklyDeviationPercent} between 1 and 100`),
    check("hr_settings_long_day_minutes_ck", sql`${t.longDayMinutes} between 60 and 1440`),
    check("hr_settings_long_break_minutes_ck", sql`${t.longBreakMinutes} between 15 and 1440`),
    // Phase 07.21 (PD-07): an array of at most 20 field objects, bounded; the contracts validate each field.
    check(
      "hr_settings_profile_fields_ck",
      sql`jsonb_typeof(${t.profileFields}) = 'array' and jsonb_array_length(${t.profileFields}) <= 20
        and octet_length(${t.profileFields}::text) <= 16384
        and not jsonb_path_exists(${t.profileFields}, '$[*] ? (@.type() != "object")')`,
    ),
    check("hr_settings_raise_lead_days_ck", sql`${t.raiseLeadDays} between 0 and 27`),
  ],
);

/**
 * Phase 07.19 (D-05, D-24, PD-03, PD-14, PD-16; ADR-0054): how a group of people is paid: directly by a payer, through
 * an intermediary the payer funds (in `funding_currency`, at an FX rate from `fx_source`, plus commission) or by
 * invoice. The payer and the intermediary are workspace members (their marks and notifications), snapshotted onto each
 * funding and payout at Confirm. Archived, never deleted.
 */
export const hrPayRoutes = appSchema.table(
  "hr_pay_routes",
  {
    id: id(),
    organizationId: orgId(),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["direct", "via_intermediary", "invoice"] }).notNull(),
    payerUserId: hrUser("payer_user_id"),
    intermediaryUserId: hrUser("intermediary_user_id"),
    payCurrency: text("pay_currency").notNull(),
    fundingCurrency: text("funding_currency"),
    fxSource: text("fx_source", { enum: ["airwallex", "ecb", "manual"] }),
    commissionPercent: text("commission_percent"),
    commissionFixedMinor: bigint("commission_fixed_minor", { mode: "number" }),
    payByDay: smallint("pay_by_day").notNull().default(28),
    /**
     * Phase 07.21 (D-41, PD-11; ADR-0056): the route's own chase day, overriding the organization's (clamped to the
     * month's last day by the agenda); null = the organization's.
     */
    chaseDay: smallint("chase_day"),
    archivedAt: ts("archived_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_pay_routes_org_id_uq").on(t.organizationId, t.id),
    hrTextCheck("hr_pay_routes_name_ck", t.name, 80),
    check("hr_pay_routes_kind_ck", sql`${t.kind} in ('direct','via_intermediary','invoice')`),
    check("hr_pay_routes_pay_currency_ck", sql`${t.payCurrency} ~ '^[A-Z]{3}$'`),
    hrCurrencyCheck("hr_pay_routes_funding_currency_ck", t.fundingCurrency),
    check(
      "hr_pay_routes_fx_source_ck",
      sql`${t.fxSource} is null or (${t.fxSource} in ('airwallex','ecb','manual') and ${t.fundingCurrency} is not null)`,
    ),
    hrPercentCheck("hr_pay_routes_commission_percent_ck", t.commissionPercent),
    check(
      "hr_pay_routes_commission_fixed_minor_ck",
      sql`${t.commissionFixedMinor} is null or ${t.commissionFixedMinor} >= 0`,
    ),
    check("hr_pay_routes_pay_by_day_ck", sql`${t.payByDay} between 1 and 28`),
    check("hr_pay_routes_chase_day_ck", sql`${t.chaseDay} is null or ${t.chaseDay} between 1 and 31`),
  ],
);

/**
 * Phase 07.19 (D-24; ADR-0054): a group of people sharing a default pay route, a time policy, a currency and a raise
 * ladder (`HrLadderLevel[]`, at most 10). Archived, never deleted (people and rules reference it).
 */
export const hrGroups = appSchema.table(
  "hr_groups",
  {
    id: id(),
    organizationId: orgId(),
    name: text("name").notNull(),
    defaultRouteId: uuid("default_route_id"),
    timePolicy: text("time_policy", { enum: ["monitor", "deduct"] })
      .notNull()
      .default("monitor"),
    currency: text("currency"),
    ladder: jsonb("ladder").notNull().default([]),
    /** Phase 07.20 (D-23, D-30, PD-16, PD-17): the schedule (ISO weekdays, minutes a day) and the holiday calendar. */
    workDays: smallint("work_days").array().notNull().default(sql`'{1,2,3,4,5}'::smallint[]`),
    dailyMinutes: integer("daily_minutes").notNull().default(480),
    calendarId: uuid("calendar_id"),
    archivedAt: ts("archived_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_groups_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "hr_groups_default_route_fk",
      columns: [t.organizationId, t.defaultRouteId],
      foreignColumns: [hrPayRoutes.organizationId, hrPayRoutes.id],
    }),
    hrTextCheck("hr_groups_name_ck", t.name, 80),
    check("hr_groups_time_policy_ck", sql`${t.timePolicy} in ('monitor','deduct')`),
    hrCurrencyCheck("hr_groups_currency_ck", t.currency),
    check(
      "hr_groups_ladder_ck",
      sql`jsonb_typeof(${t.ladder}) = 'array' and jsonb_array_length(${t.ladder}) <= 10`,
    ),
    // Narrowed to `SET NULL ("calendar_id")` in the migration (a calendar is archived, never deleted, anyway).
    foreignKey({
      name: "hr_groups_calendar_fk",
      columns: [t.organizationId, t.calendarId],
      foreignColumns: [hrCalendars.organizationId, hrCalendars.id],
    }).onDelete("set null"),
    check(
      "hr_groups_work_days_ck",
      sql`${t.workDays} <@ '{1,2,3,4,5,6,7}'::smallint[] and cardinality(${t.workDays}) between 1 and 7`,
    ),
    check("hr_groups_daily_minutes_ck", sql`${t.dailyMinutes} between 1 and 1440`),
  ],
);

/**
 * Phase 07.19 (D-02, D-24; ADR-0054): a person HR pays, with or without a workspace account (`user_id` null = no
 * account, D-02). At most one person per account in an organization. Never deleted: `status = 'left'` and `end_date`.
 * A member reads only the row whose `user_id` is theirs; managers read all through the HR lens (post-migrate.sql).
 */
export const hrPeople = appSchema.table(
  "hr_people",
  {
    id: id(),
    organizationId: orgId(),
    userId: hrUser("user_id"),
    displayName: text("display_name").notNull(),
    status: text("status", { enum: ["onboarding", "active", "left"] })
      .notNull()
      .default("active"),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }),
    notes: text("notes"),
    /** Phase 07.20 (D-22): the person's IANA zone; null = the organization's HR zone. */
    timeZone: text("time_zone"),
    /**
     * 07.20 review HI-01: the person-local day their account was first linked, set only by the database
     * (`app.hr_person_clock_start`); their clock counts from the earlier of it and their first tap, never before the
     * organization's `clock_from`. Null = never linked.
     */
    clockStart: date("clock_start", { mode: "string" }),
    /**
     * Phase 07.21 (D-20, D-43, D-45, PD-03, PD-04; ADR-0056): the identity invitation sent for this person (no foreign
     * key: the auth plane's row) and when; `invite_issue` records why none could be sent. The person is linked on
     * sign-up only by this id, never by e-mail or name. The e-mail itself is never stored here.
     */
    invitationId: uuid("invitation_id"),
    invitedAt: ts("invited_at"),
    inviteExpiresAt: ts("invite_expires_at"),
    inviteIssue: text("invite_issue", {
      enum: ["not_allowed", "already_member", "account_exists", "failed"],
    }),
    createdBy: hrUser("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("hr_people_org_id_uq").on(t.organizationId, t.id),
    uniqueIndex("hr_people_user_idx").on(t.organizationId, t.userId).where(sql`user_id is not null`),
    hrTextCheck("hr_people_display_name_ck", t.displayName, 120),
    check("hr_people_status_ck", sql`${t.status} in ('onboarding','active','left')`),
    check("hr_people_end_date_ck", sql`${t.endDate} is null or ${t.endDate} >= ${t.startDate}`),
    hrTextCheck("hr_people_notes_ck", t.notes, 2000),
    hrTextCheck("hr_people_time_zone_ck", t.timeZone, 64),
    uniqueIndex("hr_people_invitation_uq")
      .on(t.organizationId, t.invitationId)
      .where(sql`invitation_id is not null`),
    check(
      "hr_people_invite_issue_ck",
      sql`${t.inviteIssue} is null or ${t.inviteIssue} in ('not_allowed','already_member','account_exists','failed')`,
    ),
  ],
);

/** Phase 07.19 (D-24): a person's groups. */
export const hrPersonGroups = appSchema.table(
  "hr_person_groups",
  {
    organizationId: orgId(),
    personId: uuid("person_id").notNull(),
    groupId: uuid("group_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.groupId] }),
    foreignKey({
      name: "hr_person_groups_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    foreignKey({
      name: "hr_person_groups_group_fk",
      columns: [t.organizationId, t.groupId],
      foreignColumns: [hrGroups.organizationId, hrGroups.id],
    }),
    index("hr_person_groups_group_idx").on(t.organizationId, t.groupId),
  ],
);

/**
 * Phase 07.19 (D-03, D-20, D-24, PD-04; ADR-0054): a person's terms from `effective_from` on, append-only (UPDATE,
 * DELETE and TRUNCATE revoked from the app role): a change is a new row (`corrects` a wrong one), so the timeline the
 * engine reads is history. `amount_minor` is null exactly for invoice terms. An approved raise step appends a row
 * (`from_raise_rule_id`, `raise_step_on`). Amounts are integer minor units (D-40).
 */
export const hrTerms = appSchema.table(
  "hr_terms",
  {
    id: id(),
    organizationId: orgId(),
    personId: uuid("person_id").notNull(),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    basis: text("basis", { enum: ["monthly", "daily", "hourly", "per_unit", "invoice"] }).notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }),
    currency: text("currency").notNull(),
    perKmMinor: bigint("per_km_minor", { mode: "number" }),
    routeId: uuid("route_id"),
    paidVacations: boolean("paid_vacations").notNull().default(false),
    paidHolidays: boolean("paid_holidays").notNull().default(false),
    timePolicy: text("time_policy", { enum: ["monitor", "deduct"] }),
    /** Phase 07.20 (D-23, PD-16): weekly hours override of the group schedule, in minutes. */
    weeklyMinutes: integer("weekly_minutes"),
    reason: text("reason"),
    corrects: uuid("corrects"),
    fromRaiseRuleId: uuid("from_raise_rule_id"),
    raiseStepOn: date("raise_step_on", { mode: "string" }),
    createdBy: hrUser("created_by"),
    createdByAgentId: uuid("created_by_agent_id"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "hr_terms_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    foreignKey({
      name: "hr_terms_route_fk",
      columns: [t.organizationId, t.routeId],
      foreignColumns: [hrPayRoutes.organizationId, hrPayRoutes.id],
    }),
    index("hr_terms_person_idx").on(t.organizationId, t.personId, t.effectiveFrom),
    check("hr_terms_basis_ck", sql`${t.basis} in ('monthly','daily','hourly','per_unit','invoice')`),
    check(
      "hr_terms_amount_minor_ck",
      sql`(${t.amountMinor} is null) = (${t.basis} = 'invoice') and (${t.amountMinor} is null or ${t.amountMinor} >= 0)`,
    ),
    check("hr_terms_currency_ck", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check("hr_terms_per_km_minor_ck", sql`${t.perKmMinor} is null or ${t.perKmMinor} >= 0`),
    check("hr_terms_time_policy_ck", sql`${t.timePolicy} is null or ${t.timePolicy} in ('monitor','deduct')`),
    hrTextCheck("hr_terms_reason_ck", t.reason, 300),
    check("hr_terms_raise_step_ck", sql`(${t.fromRaiseRuleId} is null) = (${t.raiseStepOn} is null)`),
    check(
      "hr_terms_weekly_minutes_ck",
      sql`${t.weeklyMinutes} is null or ${t.weeklyMinutes} between 60 and 6000`,
    ),
  ],
);

/**
 * Phase 07.19 (D-20, D-24, PD-04; ADR-0054): a raise rule of one person or one group (exactly one), append-only: a
 * change is a new row that `supersedes` the old one (`disabled` = the rule stops). `after_months` and `on_date` set an
 * absolute amount, `every_months` adds `delta_minor`; `requires_approval` steps are never applied by the engine.
 */
export const hrRaiseRules = appSchema.table(
  "hr_raise_rules",
  {
    id: id(),
    organizationId: orgId(),
    personId: uuid("person_id"),
    groupId: uuid("group_id"),
    kind: text("kind", { enum: ["after_months", "every_months", "on_date"] }).notNull(),
    months: smallint("months"),
    onDate: date("on_date", { mode: "string" }),
    amountMinor: bigint("amount_minor", { mode: "number" }),
    deltaMinor: bigint("delta_minor", { mode: "number" }),
    currency: text("currency").notNull(),
    levelName: text("level_name"),
    requiresApproval: boolean("requires_approval").notNull().default(false),
    supersedes: uuid("supersedes"),
    disabled: boolean("disabled").notNull().default(false),
    createdBy: hrUser("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "hr_raise_rules_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    foreignKey({
      name: "hr_raise_rules_group_fk",
      columns: [t.organizationId, t.groupId],
      foreignColumns: [hrGroups.organizationId, hrGroups.id],
    }),
    index("hr_raise_rules_person_idx").on(t.organizationId, t.personId).where(sql`person_id is not null`),
    index("hr_raise_rules_group_idx").on(t.organizationId, t.groupId).where(sql`group_id is not null`),
    check("hr_raise_rules_target_ck", sql`(${t.personId} is null) <> (${t.groupId} is null)`),
    check("hr_raise_rules_kind_ck", sql`${t.kind} in ('after_months','every_months','on_date')`),
    check("hr_raise_rules_months_ck", sql`${t.months} is null or ${t.months} between 1 and 600`),
    // The fields each kind needs, unless the row only disables the rule it supersedes.
    check(
      "hr_raise_rules_shape_ck",
      sql`${t.disabled} or (${t.kind} = 'after_months' and ${t.months} is not null and ${t.amountMinor} is not null)
        or (${t.kind} = 'every_months' and ${t.months} is not null and ${t.deltaMinor} is not null)
        or (${t.kind} = 'on_date' and ${t.onDate} is not null and ${t.amountMinor} is not null)`,
    ),
    check("hr_raise_rules_amount_minor_ck", sql`${t.amountMinor} is null or ${t.amountMinor} >= 0`),
    check("hr_raise_rules_currency_ck", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    hrTextCheck("hr_raise_rules_level_name_ck", t.levelName, 40),
  ],
);

/**
 * Phase 07.19 (D-22, PD-06; ADR-0054): one person's manual inputs for one month: quantity entries with a date range
 * (`HrQuantityEntry[]`), absences, missed days and the invoice amount. One row per (person, period); 07.20 replaces the
 * time inputs with clock data through the same shape.
 */
export const hrMonthlyInputs = appSchema.table(
  "hr_monthly_inputs",
  {
    id: id(),
    organizationId: orgId(),
    personId: uuid("person_id").notNull(),
    period: text("period").notNull(),
    days: jsonb("days").notNull().default([]),
    hours: jsonb("hours").notNull().default([]),
    units: jsonb("units").notNull().default([]),
    absences: jsonb("absences").notNull().default([]),
    missedDays: text("missed_days"),
    invoiceMinor: bigint("invoice_minor", { mode: "number" }),
    invoiceCurrency: text("invoice_currency"),
    invoiceAttachmentId: uuid("invoice_attachment_id"),
    invoiceNote: text("invoice_note"),
    updatedBy: hrUser("updated_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "hr_monthly_inputs_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    unique("hr_monthly_inputs_period_uq").on(t.personId, t.period),
    index("hr_monthly_inputs_org_period_idx").on(t.organizationId, t.period),
    hrPeriodCheck("hr_monthly_inputs_period_ck", t.period),
    check(
      "hr_monthly_inputs_entries_ck",
      sql`jsonb_typeof(${t.days}) = 'array' and jsonb_typeof(${t.hours}) = 'array'
        and jsonb_typeof(${t.units}) = 'array' and jsonb_typeof(${t.absences}) = 'array'`,
    ),
    check(
      "hr_monthly_inputs_missed_days_ck",
      sql`${t.missedDays} is null or ${t.missedDays} ~ ${sql.raw(String.raw`'^\d{1,6}(\.\d{1,2})?$'`)}`,
    ),
    check(
      "hr_monthly_inputs_invoice_ck",
      sql`(${t.invoiceMinor} is null) = (${t.invoiceCurrency} is null) and (${t.invoiceMinor} is null or ${t.invoiceMinor} >= 0)`,
    ),
    hrCurrencyCheck("hr_monthly_inputs_invoice_currency_ck", t.invoiceCurrency),
    hrTextCheck("hr_monthly_inputs_invoice_note_ck", t.invoiceNote, 300),
  ],
);

/**
 * Phase 07.19 (D-27, PD-09, PD-11 … PD-13; ADR-0054): one organization's pay month, `draft → proposed → confirmed →
 * paying → closed`. `snapshot` is the engine input JSON (`snapshot_hash` its sha256), `output` the engine output;
 * `build_seq` counts builds and `confirmation_seq` confirmations (a reopen confirms again). `paying` / `closed` are
 * derived from the payouts by `app.hr_month_progress` (post-migrate.sql). Managers only (the HR lens).
 */
export const hrMonths = appSchema.table(
  "hr_months",
  {
    id: id(),
    organizationId: orgId(),
    period: text("period").notNull(),
    status: text("status", { enum: ["draft", "proposed", "confirmed", "paying", "closed"] })
      .notNull()
      .default("draft"),
    buildSeq: integer("build_seq").notNull().default(0),
    snapshot: jsonb("snapshot"),
    snapshotHash: text("snapshot_hash"),
    output: jsonb("output"),
    builtAt: ts("built_at"),
    proposedAt: ts("proposed_at"),
    confirmedAt: ts("confirmed_at"),
    confirmedBy: hrUser("confirmed_by"),
    closedAt: ts("closed_at"),
    confirmationSeq: integer("confirmation_seq").notNull().default(0),
    approvalRequestId: uuid("approval_request_id"),
    cardMessageId: uuid("card_message_id"),
    conversationId: uuid("conversation_id"),
    /**
     * 07.20 review CR-01 (D-40): when the days after a confirmed month's time cutoff were sent to reconciliation, once
     * the month was over (`time-tick.ts`, `queueMonthTails`); null until then, and for a month with nothing to settle.
     */
    tailReconciledAt: ts("tail_reconciled_at"),
    /**
     * Phase 07.21 (D-25, PD-12; ADR-0056): a month taken over from an imported history: `closed`, no snapshot, its
     * lines `source = 'import'`; reopen and Build now refuse it.
     */
    importedAt: ts("imported_at"),
    importId: uuid("import_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("hr_months_org_id_uq").on(t.organizationId, t.id),
    unique("hr_months_period_uq").on(t.organizationId, t.period),
    hrPeriodCheck("hr_months_period_ck", t.period),
    check("hr_months_status_ck", sql`${t.status} in ('draft','proposed','confirmed','paying','closed')`),
    check("hr_months_build_seq_ck", sql`${t.buildSeq} >= 0`),
    check("hr_months_confirmation_seq_ck", sql`${t.confirmationSeq} >= 0`),
    check(
      "hr_months_snapshot_hash_ck",
      sql`${t.snapshotHash} is null or ${t.snapshotHash} ~ '^[0-9a-f]{64}$'`,
    ),
    foreignKey({
      name: "hr_months_import_fk",
      columns: [t.organizationId, t.importId],
      foreignColumns: [hrImports.organizationId, hrImports.id],
    }),
    check(
      "hr_months_imported_ck",
      sql`${t.importedAt} is null or (${t.status} = 'closed' and ${t.snapshot} is null)`,
    ),
  ],
);

/**
 * Phase 07.19 (D-21, D-27, PD-07; ADR-0054): the pay ledger, append-only (UPDATE, DELETE and TRUNCATE revoked from the
 * app role). `agreed` lines are adjustments waiting for a month; `confirmed` lines are a month's computed lines written
 * at Confirm (`confirmation_seq` = that confirmation). A line without a person is a route's (counter-value,
 * commission). Funded, paid and received live on `hr_fundings` / `hr_payouts`. Breakdowns are the engine's exact text.
 */
export const hrLedger = appSchema.table(
  "hr_ledger",
  {
    id: id(),
    organizationId: orgId(),
    monthId: uuid("month_id"),
    period: text("period").notNull(),
    personId: uuid("person_id"),
    routeId: uuid("route_id"),
    kind: text("kind", {
      enum: ["base", "adjustment", "bonus", "deduction", "invoice", "counter_value", "commission"],
    }).notNull(),
    stage: text("stage", { enum: ["agreed", "confirmed"] }).notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    breakdown: text("breakdown").notNull(),
    source: text("source", {
      enum: ["terms", "input", "invoice", "adjustment", "raise", "fx", "commission", "time", "import"],
    }).notNull(),
    confirmationSeq: integer("confirmation_seq"),
    correctsMonthId: uuid("corrects_month_id"),
    reason: text("reason"),
    createdBy: hrUser("created_by"),
    createdByAgentId: uuid("created_by_agent_id"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "hr_ledger_month_fk",
      columns: [t.organizationId, t.monthId],
      foreignColumns: [hrMonths.organizationId, hrMonths.id],
    }),
    foreignKey({
      name: "hr_ledger_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    foreignKey({
      name: "hr_ledger_route_fk",
      columns: [t.organizationId, t.routeId],
      foreignColumns: [hrPayRoutes.organizationId, hrPayRoutes.id],
    }),
    foreignKey({
      name: "hr_ledger_corrects_month_fk",
      columns: [t.organizationId, t.correctsMonthId],
      foreignColumns: [hrMonths.organizationId, hrMonths.id],
    }),
    index("hr_ledger_month_idx").on(t.organizationId, t.monthId, t.confirmationSeq),
    index("hr_ledger_person_idx").on(t.organizationId, t.personId, t.period),
    hrPeriodCheck("hr_ledger_period_ck", t.period),
    check(
      "hr_ledger_kind_ck",
      sql`${t.kind} in ('base','adjustment','bonus','deduction','invoice','counter_value','commission')`,
    ),
    check("hr_ledger_stage_ck", sql`${t.stage} in ('agreed','confirmed')`),
    // A confirmed line belongs to one confirmation of one month.
    check(
      "hr_ledger_confirmed_ck",
      sql`${t.stage} <> 'confirmed' or (${t.monthId} is not null and ${t.confirmationSeq} is not null)`,
    ),
    check("hr_ledger_currency_ck", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check("hr_ledger_breakdown_ck", sql`char_length(${t.breakdown}) between 1 and 500`),
    check(
      "hr_ledger_source_ck",
      sql`${t.source} in ('terms','input','invoice','adjustment','raise','fx','commission','time','import')`,
    ),
    hrTextCheck("hr_ledger_reason_ck", t.reason, 120),
  ],
);

/**
 * Phase 07.19 (D-12, D-24, PD-03, PD-25; ADR-0054): every FX rate HR used or was given, append-only: as the source gave
 * it (1 `base` = `rate` `quote`, a decimal string, never a float), when it applies (`rate_at`), the raw source reply
 * (`payload`, bounded) or a manager's evidence link for a manual rate. Readable by every member; written only through
 * the HR lens or a user-less transaction.
 */
export const hrFxRates = appSchema.table(
  "hr_fx_rates",
  {
    id: id(),
    organizationId: orgId(),
    base: text("base").notNull(),
    quote: text("quote").notNull(),
    rate: text("rate").notNull(),
    source: text("source", { enum: ["airwallex", "ecb", "manual"] }).notNull(),
    rateAt: ts("rate_at").notNull(),
    fetchedAt: ts("fetched_at").notNull().defaultNow(),
    payload: text("payload"),
    evidenceUrl: text("evidence_url"),
    enteredBy: hrUser("entered_by"),
    routeId: uuid("route_id"),
    monthId: uuid("month_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_fx_rates_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "hr_fx_rates_route_fk",
      columns: [t.organizationId, t.routeId],
      foreignColumns: [hrPayRoutes.organizationId, hrPayRoutes.id],
    }),
    foreignKey({
      name: "hr_fx_rates_month_fk",
      columns: [t.organizationId, t.monthId],
      foreignColumns: [hrMonths.organizationId, hrMonths.id],
    }),
    index("hr_fx_rates_pair_idx").on(t.organizationId, t.base, t.quote, t.rateAt),
    check(
      "hr_fx_rates_pair_ck",
      sql`${t.base} ~ '^[A-Z]{3}$' and ${t.quote} ~ '^[A-Z]{3}$' and ${t.base} <> ${t.quote}`,
    ),
    // A CASE, so a malformed rate is a check violation, never a cast error.
    check(
      "hr_fx_rates_rate_ck",
      sql`case when ${t.rate} ~ ${sql.raw(String.raw`'^\d{1,9}(\.\d{1,12})?$'`)} then ${t.rate}::numeric > 0 else false end`,
    ),
    check("hr_fx_rates_source_ck", sql`${t.source} in ('airwallex','ecb','manual')`),
    check("hr_fx_rates_payload_ck", sql`${t.payload} is null or char_length(${t.payload}) <= 65536`),
    check(
      "hr_fx_rates_evidence_url_ck",
      sql`${t.evidenceUrl} is null or (char_length(${t.evidenceUrl}) <= 500 and ${t.evidenceUrl} ~ '^https://')`,
    ),
  ],
);

/**
 * Phase 07.19 (D-05, D-39, PD-13 … PD-16; ADR-0054): what a via-intermediary route's payer sends its intermediary for
 * one confirmation of a month: counter-value + commission in `currency` at the frozen rate (`awaiting_rate` while none
 * exists), then `sent` (payer's mark) and `received` (intermediary's mark), or `problem`. Payer and intermediary are
 * snapshotted here at Confirm; they read and mark their route's fundings. At most one live (non-void) funding per
 * (month, route); a reopen voids it.
 */
export const hrFundings = appSchema.table(
  "hr_fundings",
  {
    id: id(),
    organizationId: orgId(),
    monthId: uuid("month_id").notNull(),
    routeId: uuid("route_id").notNull(),
    confirmationSeq: integer("confirmation_seq").notNull(),
    payerUserId: hrUser("payer_user_id"),
    intermediaryUserId: hrUser("intermediary_user_id"),
    currency: text("currency").notNull(),
    counterValueMinor: bigint("counter_value_minor", { mode: "number" }),
    commissionMinor: bigint("commission_minor", { mode: "number" }),
    totalMinor: bigint("total_minor", { mode: "number" }),
    fxRateId: uuid("fx_rate_id"),
    status: text("status", {
      enum: ["awaiting_rate", "pending", "sent", "received", "problem", "void"],
    })
      .notNull()
      .default("pending"),
    sentAt: ts("sent_at"),
    sentBy: hrUser("sent_by"),
    receivedAt: ts("received_at"),
    receivedBy: hrUser("received_by"),
    receivedMinor: bigint("received_minor", { mode: "number" }),
    problemNote: text("problem_note"),
    sendRequestId: uuid("send_request_id"),
    receiveRequestId: uuid("receive_request_id"),
    sendCardMessageId: uuid("send_card_message_id"),
    receiveCardMessageId: uuid("receive_card_message_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "hr_fundings_month_fk",
      columns: [t.organizationId, t.monthId],
      foreignColumns: [hrMonths.organizationId, hrMonths.id],
    }),
    foreignKey({
      name: "hr_fundings_route_fk",
      columns: [t.organizationId, t.routeId],
      foreignColumns: [hrPayRoutes.organizationId, hrPayRoutes.id],
    }),
    foreignKey({
      name: "hr_fundings_fx_rate_fk",
      columns: [t.organizationId, t.fxRateId],
      foreignColumns: [hrFxRates.organizationId, hrFxRates.id],
    }),
    uniqueIndex("hr_fundings_one_live_idx").on(t.monthId, t.routeId).where(sql`status <> 'void'`),
    index("hr_fundings_payer_idx").on(t.organizationId, t.payerUserId),
    index("hr_fundings_intermediary_idx").on(t.organizationId, t.intermediaryUserId),
    check("hr_fundings_confirmation_seq_ck", sql`${t.confirmationSeq} >= 1`),
    check("hr_fundings_currency_ck", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check(
      "hr_fundings_status_ck",
      sql`${t.status} in ('awaiting_rate','pending','sent','received','problem','void')`,
    ),
    check(
      "hr_fundings_amounts_ck",
      sql`(${t.counterValueMinor} is null or ${t.counterValueMinor} >= 0)
        and (${t.commissionMinor} is null or ${t.commissionMinor} >= 0)
        and (${t.totalMinor} is null or ${t.totalMinor} >= 0)
        and (${t.receivedMinor} is null or ${t.receivedMinor} >= 0)`,
    ),
    hrTextCheck("hr_fundings_problem_note_ck", t.problemNote, 500),
  ],
);

/**
 * Phase 07.19 (D-05, D-39, PD-13 … PD-15; ADR-0054, Pitfall 12): one person's payment on one route for one confirmation
 * of a month. `payee_label` is the name the operator sees (snapshot); `operator_user_id` marks it paid (the
 * intermediary on a via route, the payer on a direct one, PD-14). The person reads their own payouts, the operator the
 * ones they operate. At most one live (non-void) payout per (month, person, route); a reopen voids it.
 */
export const hrPayouts = appSchema.table(
  "hr_payouts",
  {
    id: id(),
    organizationId: orgId(),
    monthId: uuid("month_id").notNull(),
    routeId: uuid("route_id").notNull(),
    personId: uuid("person_id").notNull(),
    confirmationSeq: integer("confirmation_seq").notNull(),
    payeeLabel: text("payee_label").notNull(),
    operatorUserId: hrUser("operator_user_id"),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    status: text("status", { enum: ["pending", "paid", "problem", "void"] })
      .notNull()
      .default("pending"),
    paidAt: ts("paid_at"),
    paidBy: hrUser("paid_by"),
    problemNote: text("problem_note"),
    requestId: uuid("request_id"),
    cardMessageId: uuid("card_message_id"),
    /**
     * Phase 07.21 (D-04, D-24, PD-10; ADR-0056): the recipient's answer once the payout is paid: `received` (final) or
     * `problem` (an optional note and image; may later become received), and the approval request that asked. Written
     * only by the payout's person, only on a paid payout (post-migrate.sql); never by the operator.
     */
    receiptStatus: text("receipt_status", { enum: ["received", "problem"] }),
    receivedAt: ts("received_at"),
    receivedNote: text("received_note"),
    receiptAttachmentId: uuid("receipt_attachment_id"),
    receiptRequestId: uuid("receipt_request_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "hr_payouts_month_fk",
      columns: [t.organizationId, t.monthId],
      foreignColumns: [hrMonths.organizationId, hrMonths.id],
    }),
    foreignKey({
      name: "hr_payouts_route_fk",
      columns: [t.organizationId, t.routeId],
      foreignColumns: [hrPayRoutes.organizationId, hrPayRoutes.id],
    }),
    foreignKey({
      name: "hr_payouts_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    uniqueIndex("hr_payouts_one_live_idx").on(t.monthId, t.personId, t.routeId).where(sql`status <> 'void'`),
    index("hr_payouts_operator_idx").on(t.organizationId, t.operatorUserId),
    index("hr_payouts_person_idx").on(t.organizationId, t.personId),
    check("hr_payouts_confirmation_seq_ck", sql`${t.confirmationSeq} >= 1`),
    hrTextCheck("hr_payouts_payee_label_ck", t.payeeLabel, 120),
    check("hr_payouts_amount_minor_ck", sql`${t.amountMinor} >= 0`),
    check("hr_payouts_currency_ck", sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check("hr_payouts_status_ck", sql`${t.status} in ('pending','paid','problem','void')`),
    hrTextCheck("hr_payouts_problem_note_ck", t.problemNote, 500),
    check(
      "hr_payouts_receipt_status_ck",
      sql`${t.receiptStatus} is null or ${t.receiptStatus} in ('received','problem')`,
    ),
    hrTextCheck("hr_payouts_received_note_ck", t.receivedNote, 500),
    // No receipt detail without an answer (the asking request may exist before it).
    check(
      "hr_payouts_receipt_ck",
      sql`${t.receiptStatus} is not null or (${t.receivedAt} is null and ${t.receivedNote} is null and ${t.receiptAttachmentId} is null)`,
    ),
  ],
);

/**
 * Phase 07.19 (D-13, D-34; ADR-0054): a question HR asked someone (the payer for an FX rate, a person or a manager for a
 * missing input, a free question), where it was posted and whether it is answered. The person asked reads it.
 */
export const hrQuestions = appSchema.table(
  "hr_questions",
  {
    id: id(),
    organizationId: orgId(),
    kind: text("kind", {
      enum: ["fx_rate", "missing_info", "free", "unclosed_day", "absence_policy", "receipt_problem"],
    }).notNull(),
    personId: uuid("person_id"),
    targetUserId: hrUser("target_user_id"),
    askedByUserId: hrUser("asked_by_user_id"),
    askedByAgentId: uuid("asked_by_agent_id"),
    routeId: uuid("route_id"),
    monthId: uuid("month_id"),
    text: text("text").notNull(),
    status: text("status", { enum: ["open", "answered", "closed"] })
      .notNull()
      .default("open"),
    conversationId: uuid("conversation_id"),
    messageId: uuid("message_id"),
    /** Phase 07.20 (D-26, D-41, PD-23): the unclosed day asked about, an absence policy's key, the escalation. */
    day: date("day", { mode: "string" }),
    ref: text("ref"),
    escalatedAt: ts("escalated_at"),
    createdAt: createdAt(),
    closedAt: ts("closed_at"),
  },
  (t) => [
    foreignKey({
      name: "hr_questions_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    foreignKey({
      name: "hr_questions_route_fk",
      columns: [t.organizationId, t.routeId],
      foreignColumns: [hrPayRoutes.organizationId, hrPayRoutes.id],
    }),
    foreignKey({
      name: "hr_questions_month_fk",
      columns: [t.organizationId, t.monthId],
      foreignColumns: [hrMonths.organizationId, hrMonths.id],
    }),
    index("hr_questions_target_idx").on(t.organizationId, t.targetUserId).where(sql`status = 'open'`),
    check(
      "hr_questions_kind_ck",
      sql`${t.kind} in ('fx_rate','missing_info','free','unclosed_day','absence_policy','receipt_problem')`,
    ),
    hrTextCheck("hr_questions_ref_ck", t.ref, 120),
    /**
     * PD-23 / Pitfall 10: one OPEN unclosed-day question per person and day (07.20 LO-02: a day answered and opened
     * again by a correction is asked about again); one open policy question per ref.
     */
    uniqueIndex("hr_questions_unclosed_day_uq")
      .on(t.organizationId, t.personId, t.day)
      .where(sql`kind = 'unclosed_day' and status = 'open'`),
    uniqueIndex("hr_questions_absence_policy_uq")
      .on(t.organizationId, t.ref)
      .where(sql`kind = 'absence_policy' and status = 'open'`),
    /** Phase 07.21 (D-24, PD-10): one open receipt problem per payout (`ref` = the payout id). */
    uniqueIndex("hr_questions_receipt_problem_uq")
      .on(t.organizationId, t.ref)
      .where(sql`kind = 'receipt_problem' and status = 'open'`),
    check("hr_questions_text_ck", sql`char_length(${t.text}) between 1 and 500`),
    check("hr_questions_status_ck", sql`${t.status} in ('open','answered','closed')`),
  ],
);

/**
 * Phase 07.19 (D-06, D-07, D-26, D-39, PD-26; ADR-0054): a change the HR agent proposed (`hr.change`: an `HrChange`
 * kind and its request payload), for whom, whether the turn was tainted, and its outcome once a manager decided the
 * approval request. Managers only (the HR lens).
 */
export const hrProposals = appSchema.table(
  "hr_proposals",
  {
    id: id(),
    organizationId: orgId(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull(),
    personId: uuid("person_id"),
    requestedByAgentId: uuid("requested_by_agent_id").notNull(),
    requestedForUserId: hrUser("requested_for_user_id"),
    eventId: uuid("event_id"),
    tainted: boolean("tainted").notNull().default(false),
    status: text("status", { enum: ["pending", "applied", "denied", "failed", "gone"] })
      .notNull()
      .default("pending"),
    approvalRequestId: uuid("approval_request_id"),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    foreignKey({
      name: "hr_proposals_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    index("hr_proposals_status_idx").on(t.organizationId, t.status),
    check("hr_proposals_kind_ck", sql`${t.kind} ~ ${sql.raw(String.raw`'^[a-z_]{1,20}\.[a-z_]{1,20}$'`)}`),
    // `HR_TOOL_LIMITS.changeMaxBytes` is 8192; twice that leaves room for the request's own normalisation.
    check(
      "hr_proposals_payload_ck",
      sql`jsonb_typeof(${t.payload}) = 'object' and octet_length(${t.payload}::text) <= 16384`,
    ),
    check("hr_proposals_status_ck", sql`${t.status} in ('pending','applied','denied','failed','gone')`),
  ],
);

// ---------------------------------------------------------------- HR time and absences (Phase 07.20)

/** A built-in or organization absence type key (`HrAbsenceTypeKey` of the contracts). */
const hrTypeKeyCheck = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} ~ ${sql.raw("'^[a-z][a-z0-9_]{1,31}$'")}`);

/**
 * Phase 07.20 (D-21, D-42, PD-08, PD-09; ADR-0055): a request to correct one person's day, kept forever: what the day
 * looked like (`before`, bounded), the events to add (`add`) and the events to void (`void_ids`), the required reason,
 * who asked and how, and the outcome. Content is frozen by `app.hr_correction_guard()`; DELETE and TRUNCATE are revoked.
 * `step` says who confirms next while it is pending (the person, then a manager when `app.hr_needs_manager` is true).
 * The person reads and requests their own; managers all (post-migrate.sql).
 */
export const hrTimeCorrections = appSchema.table(
  "hr_time_corrections",
  {
    id: id(),
    organizationId: orgId(),
    personId: uuid("person_id").notNull(),
    localDate: date("local_date", { mode: "string" }).notNull(),
    before: jsonb("before").notNull(),
    add: jsonb("add").notNull().default([]),
    voidIds: uuid("void_ids").array().notNull().default(sql`'{}'::uuid[]`),
    reason: text("reason").notNull(),
    requestedByUserId: hrUser("requested_by_user_id"),
    requestedByAgentId: uuid("requested_by_agent_id"),
    via: text("via", { enum: ["panel", "agent", "job"] }).notNull(),
    tainted: boolean("tainted").notNull().default(false),
    status: text("status", { enum: ["pending", "applied", "rejected", "cancelled"] })
      .notNull()
      .default("pending"),
    step: text("step", { enum: ["person", "manager"] }),
    approvalRequestId: uuid("approval_request_id"),
    personConfirmedAt: ts("person_confirmed_at"),
    decidedByUserId: hrUser("decided_by_user_id"),
    decidedAt: ts("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_time_corrections_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "hr_time_corrections_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    index("hr_time_corrections_person_idx").on(t.organizationId, t.personId, t.localDate),
    check(
      "hr_time_corrections_before_ck",
      sql`jsonb_typeof(${t.before}) = 'object' and octet_length(${t.before}::text) <= 16384`,
    ),
    check(
      "hr_time_corrections_add_ck",
      sql`jsonb_typeof(${t.add}) = 'array' and jsonb_array_length(${t.add}) <= 8`,
    ),
    check("hr_time_corrections_void_ids_ck", sql`cardinality(${t.voidIds}) <= 16`),
    check("hr_time_corrections_reason_ck", sql`char_length(${t.reason}) between 1 and 300`),
    check("hr_time_corrections_via_ck", sql`${t.via} in ('panel','agent','job')`),
    check("hr_time_corrections_status_ck", sql`${t.status} in ('pending','applied','rejected','cancelled')`),
    // PD-08: `step` exists exactly while the correction is pending.
    check(
      "hr_time_corrections_step_ck",
      sql`(${t.step} is null) = (${t.status} <> 'pending') and (${t.step} is null or ${t.step} in ('person','manager'))`,
    ),
  ],
);

/**
 * Phase 07.20 (D-20, PD-03, PD-06, PD-08; ADR-0055): one clock tap or correction fact of one person, append-only
 * (UPDATE, DELETE and TRUNCATE revoked from the app role). `at` is the server's instant; `client_at` only metadata;
 * `local_date` the person-local day of the session's clock-in. A correction appends `source = 'correction'` events and
 * `void` markers naming a voided event; nothing is ever rewritten. `client_key` makes a retried tap idempotent.
 */
export const hrTimeEvents = appSchema.table(
  "hr_time_events",
  {
    id: id(),
    organizationId: orgId(),
    personId: uuid("person_id").notNull(),
    kind: text("kind", { enum: ["clock_in", "break_start", "break_end", "clock_out", "void"] }).notNull(),
    at: ts("at").notNull().defaultNow(),
    localDate: date("local_date", { mode: "string" }).notNull(),
    breakType: text("break_type"),
    source: text("source", { enum: ["sidebar", "panel", "agent", "correction"] }).notNull(),
    clientAt: ts("client_at"),
    clientKey: text("client_key"),
    voids: uuid("voids"),
    correctionId: uuid("correction_id"),
    /**
     * 07.20 review ME-07: the zone `local_date` and the local times of this event were read in (the person's zone when
     * it was recorded). A correction of the day converts typed times in it; null on rows from before it was kept.
     */
    timeZone: text("time_zone"),
    createdBy: hrUser("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_time_events_org_id_uq").on(t.organizationId, t.id),
    hrTextCheck("hr_time_events_time_zone_ck", t.timeZone, 64),
    foreignKey({
      name: "hr_time_events_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    foreignKey({
      name: "hr_time_events_voids_fk",
      columns: [t.organizationId, t.voids],
      foreignColumns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "hr_time_events_correction_fk",
      columns: [t.organizationId, t.correctionId],
      foreignColumns: [hrTimeCorrections.organizationId, hrTimeCorrections.id],
    }),
    uniqueIndex("hr_time_events_client_key_uq")
      .on(t.organizationId, t.personId, t.clientKey)
      .where(sql`client_key is not null`),
    index("hr_time_events_person_day_idx").on(t.organizationId, t.personId, t.localDate),
    index("hr_time_events_day_idx").on(t.organizationId, t.localDate),
    check(
      "hr_time_events_kind_ck",
      sql`${t.kind} in ('clock_in','break_start','break_end','clock_out','void')`,
    ),
    check(
      "hr_time_events_break_type_ck",
      sql`(${t.breakType} is null) = (${t.kind} <> 'break_start') and (${t.breakType} is null or char_length(${t.breakType}) between 1 and 24)`,
    ),
    check("hr_time_events_source_ck", sql`${t.source} in ('sidebar','panel','agent','correction')`),
    check(
      "hr_time_events_client_key_ck",
      sql`${t.clientKey} is null or ${t.clientKey} ~ ${sql.raw("'^[A-Za-z0-9_-]{8,64}$'")}`,
    ),
    check("hr_time_events_voids_ck", sql`(${t.voids} is null) = (${t.kind} <> 'void')`),
    // A correction's facts name it; a void is only ever a correction's.
    check(
      "hr_time_events_correction_ck",
      sql`(${t.correctionId} is null) = (${t.source} <> 'correction') and (${t.kind} <> 'void' or ${t.source} = 'correction')`,
    ),
  ],
);

/**
 * Phase 07.20 (D-28, PD-12; ADR-0055): an organization's own absence type (the four built-ins are constants in the
 * contracts and never rows). Archived, never deleted. Readable by every member; written only through the HR lens or a
 * user-less transaction.
 */
export const hrAbsenceTypes = appSchema.table(
  "hr_absence_types",
  {
    id: id(),
    organizationId: orgId(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    paid: boolean("paid").notNull(),
    archivedAt: ts("archived_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_absence_types_key_uq").on(t.organizationId, t.key),
    check(
      "hr_absence_types_key_ck",
      sql`${t.key} ~ ${sql.raw("'^[a-z][a-z0-9_]{1,31}$'")} and ${t.key} not in ('vacation','sick','personal','unpaid')`,
    ),
    check("hr_absence_types_label_ck", sql`char_length(${t.label}) between 1 and 40`),
  ],
);

/**
 * Phase 07.20 (D-29, D-41, D-44, PD-13, PD-14; ADR-0055): the allowance of one absence type for one group, or for the
 * organization (`group_id` null) as the fallback. `days_per_year_halves` null = "Not set" (the HR agent asks the
 * managers, never guesses). Readable by every member; written only through the HR lens or a user-less transaction.
 */
export const hrAbsencePolicies = appSchema.table(
  "hr_absence_policies",
  {
    id: id(),
    organizationId: orgId(),
    typeKey: text("type_key").notNull(),
    groupId: uuid("group_id"),
    daysPerYearHalves: integer("days_per_year_halves"),
    accrual: text("accrual", { enum: ["upfront", "monthly"] })
      .notNull()
      .default("upfront"),
    carryOverCapHalves: integer("carry_over_cap_halves"),
    yearStartMonth: smallint("year_start_month").notNull().default(1),
    reducesMonthly: boolean("reduces_monthly").notNull().default(true),
    updatedBy: hrUser("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "hr_absence_policies_group_fk",
      columns: [t.organizationId, t.groupId],
      foreignColumns: [hrGroups.organizationId, hrGroups.id],
    }),
    uniqueIndex("hr_absence_policies_type_group_uq")
      .on(t.organizationId, t.typeKey, t.groupId)
      .where(sql`group_id is not null`),
    uniqueIndex("hr_absence_policies_type_org_uq")
      .on(t.organizationId, t.typeKey)
      .where(sql`group_id is null`),
    hrTypeKeyCheck("hr_absence_policies_type_key_ck", t.typeKey),
    check(
      "hr_absence_policies_days_per_year_halves_ck",
      sql`${t.daysPerYearHalves} is null or ${t.daysPerYearHalves} between 0 and 730`,
    ),
    check("hr_absence_policies_accrual_ck", sql`${t.accrual} in ('upfront','monthly')`),
    check(
      "hr_absence_policies_carry_over_cap_halves_ck",
      sql`${t.carryOverCapHalves} is null or ${t.carryOverCapHalves} between 0 and 730`,
    ),
    check("hr_absence_policies_year_start_month_ck", sql`${t.yearStartMonth} between 1 and 12`),
  ],
);

/**
 * Phase 07.20 (D-28, PD-11, PD-15; ADR-0055): one absence of one person, kept forever: `proposed` (an agent request
 * waiting for the person's card) → `requested` → `approved | rejected`; the person cancels their own proposed or
 * requested one, a manager an approved one. Content is frozen by `app.hr_absence_guard()`; DELETE and TRUNCATE are
 * revoked. The person reads and requests their own; managers all (post-migrate.sql).
 */
export const hrAbsences = appSchema.table(
  "hr_absences",
  {
    id: id(),
    organizationId: orgId(),
    personId: uuid("person_id").notNull(),
    typeKey: text("type_key").notNull(),
    fromDate: date("from_date", { mode: "string" }).notNull(),
    toDate: date("to_date", { mode: "string" }).notNull(),
    halfStart: boolean("half_start").notNull().default(false),
    halfEnd: boolean("half_end").notNull().default(false),
    note: text("note"),
    status: text("status", {
      enum: ["proposed", "requested", "approved", "rejected", "cancelled"],
    }).notNull(),
    via: text("via", { enum: ["panel", "agent", "manager"] }).notNull(),
    tainted: boolean("tainted").notNull().default(false),
    requestedByUserId: hrUser("requested_by_user_id"),
    requestedByAgentId: uuid("requested_by_agent_id"),
    decidedByUserId: hrUser("decided_by_user_id"),
    decidedAt: ts("decided_at"),
    approvalRequestId: uuid("approval_request_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_absences_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "hr_absences_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    index("hr_absences_person_idx").on(t.organizationId, t.personId, t.fromDate),
    index("hr_absences_range_idx")
      .on(t.organizationId, t.fromDate, t.toDate)
      .where(sql`status in ('requested','approved')`),
    hrTypeKeyCheck("hr_absences_type_key_ck", t.typeKey),
    // At most 366 calendar days, never backwards.
    check("hr_absences_dates_ck", sql`${t.toDate} >= ${t.fromDate} and ${t.toDate} - ${t.fromDate} <= 365`),
    hrTextCheck("hr_absences_note_ck", t.note, 300),
    check(
      "hr_absences_status_ck",
      sql`${t.status} in ('proposed','requested','approved','rejected','cancelled')`,
    ),
    check("hr_absences_via_ck", sql`${t.via} in ('panel','agent','manager')`),
  ],
);

/**
 * Phase 07.20 (D-30, PD-17; ADR-0055): a holiday calendar of a group or of the organization. Archived, never deleted.
 * Readable by every member; written only through the HR lens or a user-less transaction.
 */
export const hrCalendars = appSchema.table(
  "hr_calendars",
  {
    id: id(),
    organizationId: orgId(),
    name: text("name").notNull(),
    archivedAt: ts("archived_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_calendars_org_id_uq").on(t.organizationId, t.id),
    check("hr_calendars_name_ck", sql`char_length(${t.name}) between 1 and 80`),
  ],
);

/**
 * Phase 07.20 (D-30, PD-17, PD-20; ADR-0055): one holiday of a calendar. Soft-removed (`removed_at`), never deleted
 * (DELETE and TRUNCATE revoked), so reconciliation still sees what a confirmed month counted; a removed one frees its
 * date. Readable by every member; written only through the HR lens or a user-less transaction.
 */
export const hrHolidays = appSchema.table(
  "hr_holidays",
  {
    id: id(),
    organizationId: orgId(),
    calendarId: uuid("calendar_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    name: text("name").notNull(),
    removedAt: ts("removed_at"),
    createdBy: hrUser("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "hr_holidays_calendar_fk",
      columns: [t.organizationId, t.calendarId],
      foreignColumns: [hrCalendars.organizationId, hrCalendars.id],
    }),
    uniqueIndex("hr_holidays_live_uq").on(t.calendarId, t.date).where(sql`removed_at is null`),
    check("hr_holidays_name_ck", sql`char_length(${t.name}) between 1 and 80`),
  ],
);

// ---------------------------------------------------------------- HR onboarding and agenda (Phase 07.21)

/**
 * Phase 07.21 (D-21, D-22, PD-07, PD-08; ADR-0056): one version of a person's profile values (`HrProfileValues` of the
 * contracts, bounded), append-only (UPDATE, DELETE and TRUNCATE revoked from the app role). The current profile is the
 * latest `confirmed` version. The person's panel save is confirmed at once (`via panel`); an agent proposal is a
 * `proposed` version, confirmed by a new `confirmed` row naming it (`confirms`); a manager's edit (`via manager`) and an
 * import (`via import`) are confirmed at once. The person reads and adds their own; managers all (post-migrate.sql).
 */
export const hrPersonProfile = appSchema.table(
  "hr_person_profile",
  {
    id: id(),
    organizationId: orgId(),
    personId: uuid("person_id").notNull(),
    values: jsonb("values").notNull(),
    state: text("state", { enum: ["proposed", "confirmed"] }).notNull(),
    confirms: uuid("confirms"),
    via: text("via", { enum: ["panel", "agent", "manager", "import"] }).notNull(),
    createdBy: hrUser("created_by"),
    createdByAgentId: uuid("created_by_agent_id"),
    approvalRequestId: uuid("approval_request_id"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_person_profile_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "hr_person_profile_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    foreignKey({
      name: "hr_person_profile_confirms_fk",
      columns: [t.organizationId, t.confirms],
      foreignColumns: [t.organizationId, t.id],
    }),
    index("hr_person_profile_person_idx").on(t.organizationId, t.personId, t.createdAt),
    // A proposal is confirmed at most once, even by concurrent inserts the guard's EXISTS cannot see (review IN-02).
    uniqueIndex("hr_person_profile_confirms_uq")
      .on(t.organizationId, t.confirms)
      .where(sql`confirms is not null`),
    // `HR_PROFILE_LIMITS.valuesBytes` of the contracts.
    check(
      "hr_person_profile_values_ck",
      sql`jsonb_typeof(${t.values}) = 'object' and octet_length(${t.values}::text) <= 8192`,
    ),
    check("hr_person_profile_state_ck", sql`${t.state} in ('proposed','confirmed')`),
    check("hr_person_profile_via_ck", sql`${t.via} in ('panel','agent','manager','import')`),
    // Only an agent's confirmation names the proposal it confirms.
    check(
      "hr_person_profile_confirms_ck",
      sql`${t.confirms} is null or (${t.state} = 'confirmed' and ${t.via} = 'agent')`,
    ),
  ],
);

/**
 * Phase 07.21 (D-05, D-25, D-42, PD-12; ADR-0056): one Excel history import: the uploaded file (`attachment`, or a
 * `direct` body held in memory only) by its sha256, the mapping and name resolutions chosen, the stored preview (≤ 1 MiB)
 * and its hash that binds apply. Parsed cells are never stored. An applied file is unique per organization. Managers
 * only (the HR lens or a user-less transaction); DELETE and TRUNCATE revoked.
 */
export const hrImports = appSchema.table(
  "hr_imports",
  {
    id: id(),
    organizationId: orgId(),
    createdBy: hrUser("created_by"),
    source: text("source", { enum: ["attachment", "direct"] }).notNull(),
    attachmentId: uuid("attachment_id").references(() => attachments.id, { onDelete: "set null" }),
    fileSha256: text("file_sha256").notNull(),
    status: text("status", { enum: ["parsed", "previewed", "applied", "discarded"] })
      .notNull()
      .default("parsed"),
    mapping: jsonb("mapping"),
    resolutions: jsonb("resolutions"),
    preview: jsonb("preview"),
    previewHash: text("preview_hash"),
    counts: jsonb("counts"),
    appliedAt: ts("applied_at"),
    discardedAt: ts("discarded_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("hr_imports_org_id_uq").on(t.organizationId, t.id),
    uniqueIndex("hr_imports_applied_uq").on(t.organizationId, t.fileSha256).where(sql`status = 'applied'`),
    index("hr_imports_status_idx").on(t.organizationId, t.status),
    check("hr_imports_source_ck", sql`${t.source} in ('attachment','direct')`),
    check("hr_imports_file_sha256_ck", sql`${t.fileSha256} ~ '^[0-9a-f]{64}$'`),
    check("hr_imports_status_ck", sql`${t.status} in ('parsed','previewed','applied','discarded')`),
    check(
      "hr_imports_mapping_ck",
      sql`${t.mapping} is null or (jsonb_typeof(${t.mapping}) = 'object' and octet_length(${t.mapping}::text) <= 32768)`,
    ),
    check(
      "hr_imports_resolutions_ck",
      sql`${t.resolutions} is null or (jsonb_typeof(${t.resolutions}) = 'object' and octet_length(${t.resolutions}::text) <= 262144)`,
    ),
    // `HR_IMPORT_LIMITS.previewBytes` of the contracts.
    check(
      "hr_imports_preview_ck",
      sql`${t.preview} is null or (jsonb_typeof(${t.preview}) = 'object' and octet_length(${t.preview}::text) <= 1048576)`,
    ),
    check("hr_imports_preview_hash_ck", sql`${t.previewHash} is null or ${t.previewHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "hr_imports_counts_ck",
      sql`${t.counts} is null or (jsonb_typeof(${t.counts}) = 'object' and octet_length(${t.counts}::text) <= 4096)`,
    ),
    check("hr_imports_applied_ck", sql`(${t.status} = 'applied') = (${t.appliedAt} is not null)`),
    check("hr_imports_discarded_ck", sql`(${t.status} = 'discarded') = (${t.discardedAt} is not null)`),
  ],
);

/**
 * Phase 07.21 (D-25, PD-12; ADR-0056): a saved import mapping (columns by header text, concept kinds), one name per
 * organization. Managers only (the HR lens or a user-less transaction); TRUNCATE revoked.
 */
export const hrImportTemplates = appSchema.table(
  "hr_import_templates",
  {
    id: id(),
    organizationId: orgId(),
    name: text("name").notNull(),
    mapping: jsonb("mapping").notNull(),
    createdBy: hrUser("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("hr_import_templates_name_uq").on(t.organizationId, t.name),
    check("hr_import_templates_name_ck", sql`char_length(${t.name}) between 1 and 60`),
    check(
      "hr_import_templates_mapping_ck",
      sql`jsonb_typeof(${t.mapping}) = 'object' and octet_length(${t.mapping}::text) <= 32768`,
    ),
  ],
);

/**
 * Phase 07.21 (D-03, D-23, D-40, D-41, D-44, PD-11; ADR-0056): what the month's agenda already did, once per `ref`
 * (a chase per period, route and user; a receipt reminder per payout; a raise proposal per person, rule and effective
 * date; the no-agent notice per period). Append-only (UPDATE, DELETE and TRUNCATE revoked); managers and jobs only.
 */
export const hrAgendaRuns = appSchema.table(
  "hr_agenda_runs",
  {
    id: id(),
    organizationId: orgId(),
    kind: text("kind", { enum: ["chase", "receipt_reminder", "raise_due", "no_agent"] }).notNull(),
    ref: text("ref").notNull(),
    period: text("period"),
    userId: hrUser("user_id"),
    personId: uuid("person_id"),
    routeId: uuid("route_id"),
    payoutId: uuid("payout_id"),
    ruleId: uuid("rule_id"),
    effectiveOn: date("effective_on", { mode: "string" }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("hr_agenda_runs_ref_uq").on(t.organizationId, t.ref),
    foreignKey({
      name: "hr_agenda_runs_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [hrPeople.organizationId, hrPeople.id],
    }),
    foreignKey({
      name: "hr_agenda_runs_route_fk",
      columns: [t.organizationId, t.routeId],
      foreignColumns: [hrPayRoutes.organizationId, hrPayRoutes.id],
    }),
    check("hr_agenda_runs_kind_ck", sql`${t.kind} in ('chase','receipt_reminder','raise_due','no_agent')`),
    check("hr_agenda_runs_ref_ck", sql`char_length(${t.ref}) between 1 and 160`),
    check(
      "hr_agenda_runs_period_ck",
      sql`${t.period} is null or ${t.period} ~ ${sql.raw(String.raw`'^\d{4}-(0[1-9]|1[0-2])$'`)}`,
    ),
  ],
);

// ---------------------------------------------------------------- bootstrap and connect (Phase 07.26)
//
// The phase's one migration (D-38). Every table carries `organization_id`, so post-migrate's loop gives it ENABLE +
// FORCE RLS and `tenant_isolation`; the owner, proposer and tenant-only rules below are post-migrate's 07.26 section.

/**
 * Phase 07.26 (D-02, D-03): a person's onboarding interview with one of their agents, one row per (organization, agent,
 * owner). No row = the interview is offered; "Not now" inserts a `skipped` row. `running` while the interview turns
 * carry the onboarding blocks (in `conversation_id` only, a plain ledger id like `agent_chats.origin_ref`); `done` once
 * the profile is confirmed; `skipped` by the person or after 14 idle days (`app.expire_onboarding`). `locale` is the
 * browser's BCP-47 hint (validated shape, ≤ 35); `runs` counts the starts (`/perfil` restarts), `turns` the interview
 * turns (capped by the API at 40). No answers are stored here: answers live in the chat, the confirmed profile in memory.
 * Owner-only: tenant + `agent_onboarding_owner_only` + `agent_onboarding_owner_restrict` in post-migrate; admins read
 * none, a user-less session reads none.
 */
export const agentOnboarding = appSchema.table(
  "agent_onboarding",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    /** The owner: the only person who ever reads, changes or deletes this row. */
    ownerUserId: uuid("owner_user_id").notNull(),
    status: text("status", { enum: ["running", "done", "skipped"] }).notNull(),
    conversationId: uuid("conversation_id").notNull(),
    locale: text("locale"),
    startedAt: ts("started_at").notNull().defaultNow(),
    lastTurnAt: ts("last_turn_at"),
    completedAt: ts("completed_at"),
    runs: integer("runs").notNull().default(1),
    turns: integer("turns").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "agent_onboarding_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    unique("agent_onboarding_agent_owner_uq").on(t.organizationId, t.agentId, t.ownerUserId),
    /** The hourly idle sweep (`onboarding.sweep`). */
    index("agent_onboarding_running_idx").on(t.organizationId, t.lastTurnAt).where(sql`status = 'running'`),
    check("agent_onboarding_status_check", sql`${t.status} in ('running','done','skipped')`),
    check(
      "agent_onboarding_locale_check",
      sql`${t.locale} is null or (char_length(${t.locale}) <= 35
        and ${t.locale} ~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$')`,
    ),
    check("agent_onboarding_runs_check", sql`${t.runs} >= 1`),
    check("agent_onboarding_turns_check", sql`${t.turns} >= 0`),
  ],
);

/**
 * Phase 07.26 (D-17, D-19, D-20): one import from another assistant (ChatGPT, Claude, IDEM or a pasted text) into a
 * person's personal scope with one of their agents. `uploading` → `parsing` → `ready` (a preview to choose from) →
 * `applied` (files written) → `undone`; or `failed` (`refusal_code`, a closed snake_case code) or `expired`. At most one
 * upload or parse at a time per person (the partial unique index below). The raw upload lives at
 * `org/<org>/imports/<user>/<importId>/raw` (ids only, principle 7) until the sweep removes it (24 h); `preview` is the
 * parsed, secret-scrubbed choice list (≤ 4 MiB, kept 7 days) bound by `preview_hash`; `conversation_id` and
 * `summary_message_id` are the import chat and its summary (plain ledger ids). Owner-only: tenant +
 * `assistant_imports_owner_only` + `assistant_imports_owner_restrict` in post-migrate; admins read none.
 */
export const assistantImports = appSchema.table(
  "assistant_imports",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    /** The owner: the only person who ever reads, changes or deletes this import. */
    ownerUserId: uuid("owner_user_id").notNull(),
    source: text("source", { enum: ["chatgpt", "claude", "idem", "paste"] }).notNull(),
    status: text("status", {
      enum: ["uploading", "parsing", "ready", "applied", "failed", "undone", "expired"],
    }).notNull(),
    refusalCode: text("refusal_code"),
    rawObjectKey: text("raw_object_key"),
    rawBytes: bigint("raw_bytes", { mode: "number" }).notNull().default(0),
    preview: jsonb("preview"),
    previewHash: text("preview_hash"),
    itemCount: integer("item_count").notNull().default(0),
    fileCount: integer("file_count").notNull().default(0),
    conversationId: uuid("conversation_id"),
    summaryMessageId: uuid("summary_message_id"),
    parsedAt: ts("parsed_at"),
    appliedAt: ts("applied_at"),
    undoneAt: ts("undone_at"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "assistant_imports_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    /** One upload or parse at a time per person (D-20). */
    uniqueIndex("assistant_imports_one_parsing_uq")
      .on(t.organizationId, t.ownerUserId)
      .where(sql`status in ('uploading','parsing')`),
    /** The owner's list of imports, newest first. */
    index("assistant_imports_owner_idx").on(t.organizationId, t.ownerUserId, t.createdAt.desc()),
    /** The raw-object arm of the sweep. */
    index("assistant_imports_raw_idx").on(t.createdAt).where(sql`raw_object_key is not null`),
    check("assistant_imports_source_check", sql`${t.source} in ('chatgpt','claude','idem','paste')`),
    check(
      "assistant_imports_status_check",
      sql`${t.status} in ('uploading','parsing','ready','applied','failed','undone','expired')`,
    ),
    check(
      "assistant_imports_refusal_code_check",
      sql`${t.refusalCode} is null or ${t.refusalCode} ~ '^[a-z_]{1,40}$'`,
    ),
    check(
      "assistant_imports_raw_key_check",
      sql`${t.rawObjectKey} is null or ${t.rawObjectKey} ~ '^org/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/imports/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/raw$'`,
    ),
    check("assistant_imports_raw_bytes_check", sql`${t.rawBytes} >= 0`),
    check(
      "assistant_imports_preview_size_check",
      sql`${t.preview} is null or pg_column_size(${t.preview}) <= 4194304`,
    ),
    check(
      "assistant_imports_preview_hash_check",
      sql`${t.previewHash} is null or ${t.previewHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check("assistant_imports_counts_check", sql`${t.itemCount} >= 0 and ${t.fileCount} >= 0`),
  ],
);

/**
 * Phase 07.26 (D-20): a memory file an applied import wrote (and the version it wrote), so Undo removes exactly what
 * the import added. Goes with its import and with its memory file. `path` is the scope-relative memory path (1-255),
 * never a host path. Owner-only: tenant + `assistant_import_files_owner_only` + `assistant_import_files_owner_restrict`
 * in post-migrate; admins read none.
 */
export const assistantImportFiles = appSchema.table(
  "assistant_import_files",
  {
    id: id(),
    organizationId: orgId(),
    importId: uuid("import_id")
      .notNull()
      .references(() => assistantImports.id, { onDelete: "cascade" }),
    /** The import's owner (copied by the API): the only person who ever reads this row. */
    ownerUserId: uuid("owner_user_id").notNull(),
    memoryFileId: uuid("memory_file_id")
      .notNull()
      .references(() => memoryFiles.id, { onDelete: "cascade" }),
    scopeId: uuid("scope_id").notNull(),
    path: text("path").notNull(),
    versionWritten: integer("version_written").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("assistant_import_files_import_idx").on(t.importId),
    check("assistant_import_files_path_check", sql`char_length(${t.path}) between 1 and 255`),
    check("assistant_import_files_version_check", sql`${t.versionWritten} >= 1`),
  ],
);

/**
 * Phase 07.26 (D-27, D-28, D-58): a member's proposal of an MCP server for the organization's catalog. `url` is the
 * URL as given (checked by `checkMcpUrl`), `url_key` its normalised form: at most one pending proposal per
 * (organization, url_key). `source` says where it came from (the registry with its name and version, the curated
 * directory with its id, or a typed URL); `conversation_id` and `agent_id` are the chat and agent it came from (the
 * Connect card goes there on approval). `auth_hint` is the unauthenticated discovery's untrusted hint, a closed shape:
 * `{kind:'oauth', host}`, `{kind:'none', tools}`, `{kind:'unreachable'}` or null. `pending` → `approved` (with the
 * created `server_id`) / `rejected` (with an optional `reason`) / `withdrawn` by the proposer / `expired` after 30
 * days (`app.expire_connector_proposals`). Proposer-only (`connector_proposals_proposer_only` in post-migrate); admins
 * read the organization's through `app.connector_proposals_for_admin` after the resolver allowed `mcp.manage` (D-58).
 */
export const connectorProposals = appSchema.table(
  "connector_proposals",
  {
    id: id(),
    organizationId: orgId(),
    /** The proposer: the only person whose session reads or writes this row (admins use the DEFINER lens). */
    proposerUserId: uuid("proposer_user_id").notNull(),
    url: text("url").notNull(),
    urlKey: text("url_key").notNull(),
    note: text("note"),
    source: text("source", { enum: ["registry", "directory", "url"] }).notNull(),
    registryName: text("registry_name"),
    registryVersion: text("registry_version"),
    directoryId: text("directory_id"),
    conversationId: uuid("conversation_id"),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    authHint: jsonb("auth_hint").$type<
      { kind: "oauth"; host: string } | { kind: "none"; tools: number } | { kind: "unreachable" }
    >(),
    status: text("status", { enum: ["pending", "approved", "rejected", "withdrawn", "expired"] })
      .notNull()
      .default("pending"),
    serverId: uuid("server_id").references(() => mcpServers.id, { onDelete: "set null" }),
    decidedBy: uuid("decided_by"),
    decidedAt: ts("decided_at"),
    reason: text("reason"),
    /** The `connector.add` approval request in the admins' inbox (D-28). */
    approvalRequestId: uuid("approval_request_id"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // Named by hand: drizzle's generated name for this pair exceeds 63 bytes and gets a hash.
    foreignKey({
      name: "connector_proposals_approval_fk",
      columns: [t.approvalRequestId],
      foreignColumns: [approvalRequests.id],
    }).onDelete("set null"),
    /** One pending proposal per URL per organization (D-27): a second proposer is told it is already proposed. */
    uniqueIndex("connector_proposals_pending_url_uq")
      .on(t.organizationId, t.urlKey)
      .where(sql`status = 'pending'`),
    /** The proposer's list (and the per-member pending cap). */
    index("connector_proposals_proposer_idx").on(t.organizationId, t.proposerUserId, t.createdAt.desc()),
    /** The admins' list by status (and the per-organization pending cap). */
    index("connector_proposals_status_idx").on(t.organizationId, t.status, t.createdAt.desc()),
    /** The expiry sweep (`connector_proposal.expire`). */
    index("connector_proposals_expiry_idx").on(t.expiresAt).where(sql`status = 'pending'`),
    check(
      "connector_proposals_status_check",
      sql`${t.status} in ('pending','approved','rejected','withdrawn','expired')`,
    ),
    check("connector_proposals_source_check", sql`${t.source} in ('registry','directory','url')`),
    check("connector_proposals_note_len_check", sql`${t.note} is null or char_length(${t.note}) <= 280`),
    check(
      "connector_proposals_reason_len_check",
      sql`${t.reason} is null or char_length(${t.reason}) <= 280`,
    ),
    check(
      "connector_proposals_url_len_check",
      sql`char_length(${t.url}) between 1 and 2000 and char_length(${t.urlKey}) between 1 and 2000`,
    ),
    check(
      "connector_proposals_refs_len_check",
      sql`(${t.registryName} is null or char_length(${t.registryName}) between 1 and 200)
        and (${t.registryVersion} is null or char_length(${t.registryVersion}) between 1 and 64)
        and (${t.directoryId} is null or char_length(${t.directoryId}) between 1 and 100)`,
    ),
    // A CASE keeps the evaluation order (a non-object hint is refused before any key is read); the coalesce turns a
    // missing key's NULL into a refusal (a CHECK that yields NULL passes).
    check(
      "connector_proposals_auth_hint_check",
      sql`${t.authHint} is null or coalesce(case
        when jsonb_typeof(${t.authHint}) <> 'object' then false
        when ${t.authHint} ->> 'kind' = 'oauth' then ${t.authHint} - 'kind' - 'host' = '{}'::jsonb
          and jsonb_typeof(${t.authHint} -> 'host') = 'string'
          and char_length(${t.authHint} ->> 'host') between 1 and 260
        when ${t.authHint} ->> 'kind' = 'none' then ${t.authHint} - 'kind' - 'tools' = '{}'::jsonb
          and jsonb_typeof(${t.authHint} -> 'tools') = 'number'
        when ${t.authHint} ->> 'kind' = 'unreachable' then ${t.authHint} - 'kind' = '{}'::jsonb
        else false end, false)`,
    ),
  ],
);

/**
 * Phase 07.40 (ADR-0115 §1; D-01, D-05; CC-01, CC-05): every connector account in one table, each with its custody
 * (`member`, `org`, `bot`), its sign-in method and its audience (`owner`, `company`, `units`, `people`, `bot`). One
 * server holds any number of accounts. The earlier member, organization and bot connection tables were copied here
 * with the SAME ids, secret references and `connected_at` (migration `_connector_accounts`) and dropped once that
 * backfill was proven (`_connector_accounts_contract`); an account id therefore stays valid for every binding made
 * before (approvals, consents, shares, watched records, meeting selections, background failures).
 *
 * `aad_form` names the exact AAD its sealed secret was bound to (1 member without id, 2 member with id, 3 the earlier
 * per-server organization account, 4 a shared organization account with its id, 5 a bot), so nothing is re-encrypted.
 * The credential itself is the sealed `secret_id` row; this row holds state and display metadata only. Member rows are
 * their owner's alone (RESTRICTIVE `personal_owner_only`); organization and bot rows are tenant-readable as before.
 * Unit and person targets of a `units` / `people` audience are `connector_account_audiences` rows.
 */
export const connectorAccounts = appSchema.table(
  "connector_accounts",
  {
    id: id(),
    organizationId: orgId(),
    serverId: uuid("server_id").notNull(),
    custody: text("custody", { enum: ["member", "org", "bot"] }).notNull(),
    method: text("method", { enum: ["oauth", "secret", "client_credentials", "provider"] }).notNull(),
    providerExternalId: text("provider_external_id"),
    apiVersionId: uuid("api_version_id"),
    audienceKind: text("audience_kind", {
      enum: ["owner", "company", "units", "people", "bot"],
    }).notNull(),
    /** The member who owns a member-custody account (no FK). */
    ownerUserId: uuid("owner_user_id"),
    /** The bot of a bot-custody account. */
    agentId: uuid("agent_id"),
    label: text("label").notNull(),
    labelKey: text("label_key").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    aadForm: smallint("aad_form"),
    /** A new credential for this same handle supersedes earlier meeting selections. Never a login secret. */
    authorizationId: uuid("authorization_id").notNull().default(sql`uuidv7()`),
    status: text("status", { enum: ["pending", "connected", "needs_reconnect"] }).notNull(),
    secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
    issuer: text("issuer"),
    clientId: text("client_id"),
    tokenEndpoint: text("token_endpoint"),
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
    /** The provider's display name of the account (an ID token's email; a bot's `connected_as`). Display only. */
    accountLabel: text("account_label"),
    accessExpiresAt: ts("access_expires_at"),
    lastError: text("last_error"),
    /** Who created or connected it (no FK). */
    createdBy: uuid("created_by"),
    connectedAt: ts("connected_at").notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [
    /** Target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("connector_accounts_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "connector_accounts_api_version_fk",
      columns: [t.organizationId, t.serverId, t.apiVersionId],
      foreignColumns: [
        apiConnectorVersions.organizationId,
        apiConnectorVersions.serverId,
        apiConnectorVersions.id,
      ],
    }),
    /** Target of the meeting selections' foreign keys (a member's own account on that server). */
    unique("connector_accounts_meeting_uq").on(t.organizationId, t.ownerUserId, t.serverId, t.id),
    uniqueIndex("connector_accounts_member_label_uq")
      .on(t.organizationId, t.ownerUserId, t.serverId, t.labelKey)
      .where(sql`custody = 'member'`),
    uniqueIndex("connector_accounts_member_default_uq")
      .on(t.organizationId, t.ownerUserId, t.serverId)
      .where(sql`custody = 'member' and is_default`),
    uniqueIndex("connector_accounts_org_label_uq")
      .on(t.organizationId, t.serverId, t.labelKey)
      .where(sql`custody = 'org'`),
    uniqueIndex("connector_accounts_bot_uq")
      .on(t.organizationId, t.agentId, t.serverId)
      .where(sql`custody = 'bot'`),
    /** Only one account per server may use the earlier per-server organization AAD. */
    uniqueIndex("connector_accounts_org_legacy_uq").on(t.organizationId, t.serverId).where(sql`aad_form = 3`),
    index("connector_accounts_server_idx").on(t.organizationId, t.serverId),
    foreignKey({
      name: "connector_accounts_mcp_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connector_accounts_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    check("connector_accounts_custody_ck", sql`${t.custody} in ('member','org','bot')`),
    check(
      "connector_accounts_method_ck",
      sql`${t.method} in ('oauth','secret','client_credentials','provider')`,
    ),
    uniqueIndex("connector_accounts_provider_external_uq")
      .on(t.organizationId, t.providerExternalId)
      .where(sql`provider_external_id is not null`),
    check(
      "connector_accounts_provider_ck",
      sql`case when ${t.method} = 'provider'
        then ${t.secretId} is null and ${t.aadForm} is null
          and coalesce(${t.providerExternalId} ~ '^[A-Za-z0-9_-]{1,128}$', false)
        else ${t.providerExternalId} is null and ${t.aadForm} is not null end`,
    ),
    check(
      "connector_accounts_audience_kind_ck",
      sql`${t.audienceKind} in ('owner','company','units','people','bot')`,
    ),
    check("connector_accounts_status_ck", sql`${t.status} in ('pending','connected','needs_reconnect')`),
    // A CHECK that yields NULL passes: every branch spells its nulls out and the whole is coalesced to false. An
    // organization row holds a key only as a new shared account (AAD form 4) on a key service (07.40-13).
    check(
      "connector_accounts_custody_coherence_ck",
      sql`coalesce(
        (${t.custody} = 'member' and ${t.audienceKind} = 'owner' and ${t.ownerUserId} is not null
          and ${t.agentId} is null and (${t.method} = 'provider'
            or (${t.aadForm} in (1,2) and ${t.method} in ('oauth','secret'))
            or (${t.aadForm} = 2 and ${t.method} = 'client_credentials' and ${t.apiVersionId} is not null)))
        or (${t.custody} = 'bot' and ${t.audienceKind} = 'bot' and ${t.agentId} is not null
          and ${t.ownerUserId} is null and (${t.method} = 'provider'
            or (${t.aadForm} = 5 and ${t.method} in ('oauth','secret'))
            or (${t.aadForm} = 5 and ${t.method} = 'client_credentials' and ${t.apiVersionId} is not null)))
        or (${t.custody} = 'org' and ${t.audienceKind} in ('company','units','people') and ${t.ownerUserId} is null
          and ${t.agentId} is null and (
            ${t.method} = 'provider' or (${t.aadForm} in (3,4) and ${t.method} in ('oauth','client_credentials'))
            or (${t.aadForm} = 4 and ${t.method} = 'secret'))),
        false)`,
    ),
    check("connector_accounts_pending_ck", sql`${t.status} <> 'pending' or ${t.custody} = 'bot'`),
    check("connector_accounts_default_ck", sql`not ${t.isDefault} or ${t.custody} = 'member'`),
    check(
      "connector_accounts_label_ck",
      sql`char_length(${t.label}) between 1 and 60 and char_length(${t.labelKey}) between 1 and 240`,
    ),
    check(
      "connector_accounts_lengths_ck",
      sql`(${t.accountLabel} is null or char_length(${t.accountLabel}) <= 200)
        and (${t.lastError} is null or char_length(${t.lastError}) <= 64)
        and (${t.clientId} is null or char_length(${t.clientId}) <= 256)
        and (${t.tokenEndpoint} is null or char_length(${t.tokenEndpoint}) <= 2000)`,
    ),
  ],
);

/**
 * Phase 07.40 (D-01): the unit and person targets of a `units` / `people` account, by stable id. No foreign key on
 * `target_id`: deleting a unit or a member leaves an inert row that matches nobody, so an audience never widens (an
 * account whose targets are all gone is usable by nobody). A unit target includes its subtree.
 */
export const connectorAccountAudiences = appSchema.table(
  "connector_account_audiences",
  {
    organizationId: orgId(),
    accountId: uuid("account_id").notNull(),
    kind: text("kind", { enum: ["unit", "user"] }).notNull(),
    targetId: uuid("target_id").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.kind, t.targetId] }),
    foreignKey({
      name: "connector_account_audiences_account_fk",
      columns: [t.organizationId, t.accountId],
      foreignColumns: [connectorAccounts.organizationId, connectorAccounts.id],
    }).onDelete("cascade"),
    index("connector_account_audiences_target_idx").on(t.organizationId, t.kind, t.targetId),
    check("connector_account_audiences_kind_ck", sql`${t.kind} in ('unit','user')`),
  ],
);

// ---------------------------------------------------------------- connect by talking (Phase 07.41)

const CONNECT_HASH_CHECK = (column: AnyPgColumn) => sql`(${column} is null or ${column} ~ '^[0-9a-f]{64}$')`;

const CONNECT_WIDGETS = [
  "choice",
  "sign_in",
  "secret",
  "confirm",
  "receipt",
  "waiting_admin",
  "turn_on",
] as const;
const CONNECT_STATES = ["idle", "pending", "done", "failed", "expired", "superseded", "cancelled"] as const;
const CONNECT_OUTCOMES = [
  "connected",
  "granted",
  "revoked",
  "disconnected",
  "undone",
  "asked_admin",
  "updated",
] as const;
const CONNECT_REQUEST_OUTCOMES = [...CONNECT_OUTCOMES, "has_api"] as const;
const CONNECT_CHANGES = ["grant", "revoke", "disconnect", "update"] as const;
const CONNECT_WORK_TOOLS = ["connect", "connections"] as const;

/**
 * Phase 07.41 (ADR-0115 §2; D-01, D-02, D-03): one `ocw_connect` / `ocw_connections` request, the persisted state of the
 * fixed pipeline (`station` 1–8: understand, rights, find, way in, install, sign-in, save, continue) and of the one
 * `connect` card it posts (`widget`, `state`). Owner-only on `asker_user_id` (`personal_owner_only` in post-migrate, on
 * top of the tenant policy): another member, an admin and a user-less session read 0 rows and write none. Server-held
 * only: `candidate` (the chosen catalog entry, directory id or mirror name and the non-secret template values), the
 * stored `options` with their `value`s, the `audience` (07.40 `ConnectorAccountAudience`, stable ids) and the pending
 * `change` never reach a browser or the model; views are composed from them. `action_hash` binds the next decision
 * (service, label, audience, way in), `undo_hash` the one-use Undo until `undo_until`. `account_id` has no foreign key:
 * an Undo removes the account and the receipt keeps the id. No secret is ever stored here.
 *
 * Phase 07.42 (ADR-0117 §6): a request answers one of two things, never both (`connect_requests_target_ck`): a bot's turn
 * in a chat, or a prompt of a Work Zone session. A session request has no message; its readers' copy is
 * `connect_session_cards`.
 */
export const connectRequests = appSchema.table(
  "connect_requests",
  {
    id: id(),
    organizationId: orgId(),
    askerUserId: uuid("asker_user_id").notNull(),
    agentId: uuid("agent_id"),
    turnEventId: uuid("turn_event_id"),
    conversationId: uuid("conversation_id"),
    workSessionId: uuid("work_session_id"),
    promptId: uuid("prompt_id"),
    /** Session requests: asking the same thing again from the same prompt answers this request (a sha256). */
    idempotencyKey: text("idempotency_key"),
    /** The thread the card was posted in (channels); null in a DM or an agent chat. */
    threadRootId: uuid("thread_root_id"),
    /** The card's message, once posted. */
    cardMessageId: uuid("card_message_id"),
    intent: text("intent", { enum: ["connect", "connections", "account_choice"] }).notNull(),
    station: smallint("station").notNull(),
    widget: text("widget", { enum: CONNECT_WIDGETS }).notNull(),
    state: text("state", { enum: CONNECT_STATES }).notNull(),
    /** The service as the person said it (display only). */
    service: text("service").notNull(),
    serverId: uuid("server_id"),
    candidate: jsonb("candidate").$type<Record<string, unknown>>(),
    label: text("label"),
    audience: jsonb("audience").$type<Record<string, unknown>>(),
    wayIn: text("way_in", { enum: ["direct", "company_app", "key", "advanced"] }),
    options: jsonb("options")
      .$type<Array<{ id: string; label: string; detail: string | null; value: unknown }>>()
      .notNull()
      .default([]),
    change: jsonb("change").$type<Record<string, unknown>>(),
    outcome: text("outcome", { enum: CONNECT_REQUEST_OUTCOMES }),
    actionHash: text("action_hash"),
    undoHash: text("undo_hash"),
    undoUntil: ts("undo_until"),
    accountId: uuid("account_id"),
    /** The provider's account name after sign-in (display only). */
    providerLabel: text("provider_label"),
    /** The originating turn read outside content (R-05: only narrowing or the asker's own account). */
    tainted: boolean("tainted").notNull().default(false),
    language: text("language", { enum: ["es", "en"] })
      .notNull()
      .default("en"),
    /** The last refusal or error code (closed codes only, never free text). */
    resultCode: text("result_code"),
    supersededBy: uuid("superseded_by"),
    /** Null for a card that does not expire (a receipt). */
    expiresAt: ts("expires_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "connect_requests_asker_fk",
      columns: [t.organizationId, t.askerUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "connect_requests_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connect_requests_turn_fk",
      columns: [t.organizationId, t.turnEventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("cascade"),
    foreignKey({
      name: "connect_requests_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connect_requests_card_message_fk",
      columns: [t.organizationId, t.cardMessageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connect_requests_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connect_requests_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connect_requests_prompt_fk",
      columns: [t.organizationId, t.workSessionId, t.promptId],
      foreignColumns: [workPrompts.organizationId, workPrompts.workSessionId, workPrompts.id],
    }).onDelete("cascade"),
    unique("connect_requests_org_id_uq").on(t.organizationId, t.id),
    unique("connect_requests_card_message_uq").on(t.organizationId, t.cardMessageId),
    // What `connect_session_cards` points at: its session and its asker are always the request's.
    unique("connect_requests_session_card_uq").on(t.organizationId, t.id, t.workSessionId, t.askerUserId),
    uniqueIndex("connect_requests_session_key_uq")
      .on(t.organizationId, t.askerUserId, t.workSessionId, t.idempotencyKey)
      .where(sql`${t.workSessionId} is not null`),
    index("connect_requests_asker_state_idx").on(t.organizationId, t.askerUserId, t.state),
    check("connect_requests_intent_ck", sql`${t.intent} in ('connect','connections','account_choice')`),
    check(
      "connect_requests_target_ck",
      sql`(num_nonnulls(${t.agentId},${t.turnEventId},${t.conversationId}) = 3
          and num_nonnulls(${t.workSessionId},${t.promptId},${t.idempotencyKey}) = 0)
        or (num_nonnulls(${t.workSessionId},${t.promptId},${t.idempotencyKey}) = 3
          and num_nonnulls(${t.agentId},${t.turnEventId},${t.conversationId},${t.threadRootId},${t.cardMessageId}) = 0
          and ${t.intent} <> 'account_choice')`,
    ),
    check("connect_requests_station_ck", sql`${t.station} between 1 and 8`),
    check("connect_requests_widget_ck", textIn(t.widget, CONNECT_WIDGETS)),
    check(
      "connect_requests_state_ck",
      sql`${t.state} in ('idle','pending','done','failed','expired','superseded','cancelled')`,
    ),
    check(
      "connect_requests_way_in_ck",
      sql`${t.wayIn} is null or ${t.wayIn} in ('direct','company_app','key','advanced')`,
    ),
    check(
      "connect_requests_outcome_ck",
      sql`${t.outcome} is null or ${textIn(t.outcome, CONNECT_REQUEST_OUTCOMES)}`,
    ),
    check("connect_requests_language_ck", sql`${t.language} in ('es','en')`),
    check(
      "connect_requests_hashes_ck",
      sql`${CONNECT_HASH_CHECK(t.actionHash)} and ${CONNECT_HASH_CHECK(t.undoHash)} and ${CONNECT_HASH_CHECK(t.idempotencyKey)}`,
    ),
    check("connect_requests_undo_ck", sql`${t.undoHash} is null or ${t.undoUntil} is not null`),
    check(
      "connect_requests_lengths_ck",
      sql`char_length(${t.service}) between 2 and 80
        and (${t.label} is null or char_length(${t.label}) between 1 and 60)
        and (${t.providerLabel} is null or char_length(${t.providerLabel}) between 1 and 200)
        and (${t.resultCode} is null or ${t.resultCode} ~ '^[a-z][a-z0-9_]{0,63}$')`,
    ),
    check(
      "connect_requests_json_ck",
      sql`jsonb_typeof(${t.options}) = 'array' and jsonb_array_length(${t.options}) <= 50
        and (${t.candidate} is null or jsonb_typeof(${t.candidate}) = 'object')
        and (${t.audience} is null or jsonb_typeof(${t.audience}) = 'object')
        and (${t.change} is null or jsonb_typeof(${t.change}) = 'object')`,
    ),
  ],
);

/**
 * Phase 07.42 (ADR-0117 §6): what the readers of a session see of a connect card started there, one row per session
 * request. `connect_requests` is its asker's alone, and a session card has no message to carry these fields. Exactly the
 * coarse fields a chat card stores: never a label, an audience, an option, a hash, an account, a server or an error.
 * `service` is the service as the person said it, or its name in the catalog.
 *
 * Read by whoever may read the session, written by the asker only (RESTRICTIVE policies in post-migrate). The API writes
 * it in the transaction that changes the request.
 */
export const connectSessionCards = appSchema.table(
  "connect_session_cards",
  {
    requestId: uuid("request_id").primaryKey(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    askerUserId: uuid("asker_user_id").notNull(),
    widget: text("widget", { enum: CONNECT_WIDGETS }).notNull(),
    state: text("state", { enum: CONNECT_STATES }).notNull(),
    service: text("service").notNull(),
    expiresAt: ts("expires_at"),
    outcome: text("outcome", { enum: CONNECT_OUTCOMES }),
    change: text("change", { enum: CONNECT_CHANGES }),
    /** When the request last changed: dates a sign-in that nobody finished. */
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "connect_session_cards_request_fk",
      columns: [t.organizationId, t.requestId, t.workSessionId, t.askerUserId],
      foreignColumns: [
        connectRequests.organizationId,
        connectRequests.id,
        connectRequests.workSessionId,
        connectRequests.askerUserId,
      ],
    }).onDelete("cascade"),
    index("connect_session_cards_session_idx").on(t.organizationId, t.workSessionId),
    check("connect_session_cards_widget_ck", textIn(t.widget, CONNECT_WIDGETS)),
    check("connect_session_cards_state_ck", textIn(t.state, CONNECT_STATES)),
    check(
      "connect_session_cards_outcome_ck",
      sql`${t.outcome} is null or ${textIn(t.outcome, CONNECT_OUTCOMES)}`,
    ),
    check(
      "connect_session_cards_change_ck",
      sql`${t.change} is null or ${textIn(t.change, CONNECT_CHANGES)}`,
    ),
    check("connect_session_cards_service_ck", sql`char_length(${t.service}) between 2 and 80`),
  ],
);

/**
 * Phase 07.42 (ADR-0117 §6): the allowed `connect` and `connections` calls a person made from Work Zone. A bot's calls are
 * rows of `agent_tool_calls`; the daily limit counts both. Append-only and its owner's alone (post-migrate). Session and
 * prompt are plain ids: deleting a session does not give a person their calls back.
 */
export const connectWorkCalls = appSchema.table(
  "connect_work_calls",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    workSessionId: uuid("work_session_id").notNull(),
    promptId: uuid("prompt_id").notNull(),
    tool: text("tool", { enum: CONNECT_WORK_TOOLS }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "connect_work_calls_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    index("connect_work_calls_day_idx").on(t.organizationId, t.userId, t.tool, t.createdAt),
    check("connect_work_calls_tool_ck", textIn(t.tool, CONNECT_WORK_TOOLS)),
  ],
);

// ---------------------------------------------------------------- skills (Phase 07.27)
//
// ADR-0063. The phase's one migration (D-41). Every table carries `organization_id`, so post-migrate's loop gives it
// ENABLE + FORCE RLS and `tenant_isolation`; the personal-skill, owner and recipient policies, the immutability triggers
// and the SECURITY DEFINER readable / effective / audience functions are post-migrate's 07.27 section. The closed lists
// below are SQL literals on purpose (outline § 3.1): the migration stays stable if a contract list moves.

const SKILL_PATH_CHECK = (column: AnyPgColumn) =>
  sql`char_length(${column}) between 1 and 255 and ${column} !~ '(^|/)\\.\\.(/|$)' and left(${column}, 1) <> '/'`;
const SHA256_CHECK = (column: AnyPgColumn) => sql`${column} ~ '^[0-9a-f]{64}$'`;
const NIL_UUID = sql.raw(`'00000000-0000-0000-0000-000000000000'::uuid`);

/**
 * Phase 07.27 (D-03, D-05, D-06, D-09, D-43): one skill of the organization's store. `scope` says who it is for:
 * `personal` (its owner, and the people and teams they share it with), `unit` (the members of `scope_unit_id`'s
 * subtree), `org` (every member) or `project` (the project unit `scope_unit_id`'s audience, never an admin implicitly).
 * `owner_user_id` is the person who created it (and keeps it when it is published, D-05; a plain id, a team skill
 * outlives its publisher). `name` is the StoreSkillName (unique per owner for personal skills, per scope and unit
 * otherwise); `title` and `description` mirror the stable version's frontmatter. `stable_version_id` is what installs
 * follow, `candidate_version_id` what "Try new versions" follows (D-04). `source` is an import's origin (`{ kind: zip |
 * git, url?, ref?, commit? }`); `outside_content` = a version came from outside the organization (D-33). Archived skills
 * load nowhere (D-09). Personal rows are private (`skills_personal_private` in post-migrate: an admin reads none).
 */
export const skills = appSchema.table(
  "skills",
  {
    id: id(),
    organizationId: orgId(),
    /**
     * The creator and owner (D-05); never moves. A plain id: a published skill outlives its publisher. Phase 07.45
     * (D-05): null exactly for a built-in OCW catalog skill (`catalog_key` set), owned by nobody.
     */
    ownerUserId: uuid("owner_user_id"),
    scope: text("scope", { enum: ["personal", "unit", "org", "project"] }).notNull(),
    /** The unit (scope `unit`) or project unit (scope `project`); null for `personal` and `org`. */
    scopeUnitId: uuid("scope_unit_id"),
    name: text("name").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    state: text("state", { enum: ["active", "archived"] })
      .notNull()
      .default("active"),
    stableVersionId: uuid("stable_version_id").references((): AnyPgColumn => skillVersions.id),
    candidateVersionId: uuid("candidate_version_id").references((): AnyPgColumn => skillVersions.id),
    source: jsonb("source").$type<{ kind: "zip" | "git"; url?: string; ref?: string; commit?: string }>(),
    outsideContent: boolean("outside_content").notNull().default(false),
    archivedAt: ts("archived_at"),
    archivedBy: uuid("archived_by"),
    /**
     * Phase 07.45 (D-05): the catalog skill's name in the build (`apps/api/src/modules/skills/catalog/`), set only on
     * the read-only company rows the catalog sync materializes; one per organization and key.
     */
    catalogKey: text("catalog_key"),
    /** Phase 07.45 (D-31): the build manifest hash the catalog sync last applied to this row (set with `catalog_key`). */
    catalogSha256: text("catalog_sha256"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("skills_org_id_uq").on(t.organizationId, t.id),
    // RESTRICT: a unit or project with skills is never deleted under them (they are archived or moved first).
    foreignKey({
      name: "skills_scope_unit_fk",
      columns: [t.organizationId, t.scopeUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("restrict"),
    /** A person's personal skill names (D-43). */
    uniqueIndex("skills_personal_name_uq")
      .on(t.organizationId, t.ownerUserId, t.name)
      .where(sql`scope = 'personal'`),
    /**
     * Team, company and project names: one per scope and unit. Phase 07.45 (D-05, D-13): catalog rows stand apart, so a
     * company's own skill and the built-in one of the same name coexist (the own skill wins, D-17).
     */
    uniqueIndex("skills_scoped_name_uq")
      .on(t.organizationId, t.scope, sql`coalesce(${t.scopeUnitId}, ${NIL_UUID})`, t.name)
      .where(sql`scope <> 'personal' and catalog_key is null`),
    /** Phase 07.45 (D-05): one catalog row per organization and catalog key. */
    uniqueIndex("skills_catalog_key_uq")
      .on(t.organizationId, t.catalogKey)
      .where(sql`catalog_key is not null`),
    index("skills_scope_idx").on(t.organizationId, t.scope, t.scopeUnitId),
    index("skills_owner_idx").on(t.organizationId, t.ownerUserId),
    check("skills_scope_check", sql`${t.scope} in ('personal','unit','org','project')`),
    check("skills_state_check", sql`${t.state} in ('active','archived')`),
    check(
      "skills_scope_unit_check",
      sql`(${t.scope} in ('unit','project')) = (${t.scopeUnitId} is not null)`,
    ),
    check(
      "skills_name_check",
      sql`${t.name} ~ '^[a-z0-9][a-z0-9-]{0,63}$' and position('--' in ${t.name}) = 0 and right(${t.name}, 1) <> '-'`,
    ),
    check("skills_title_len_check", sql`char_length(${t.title}) between 1 and 120`),
    check("skills_description_len_check", sql`char_length(${t.description}) <= 1024`),
    check(
      "skills_source_check",
      sql`${t.source} is null
        or coalesce(jsonb_typeof(${t.source}) = 'object' and ${t.source} ->> 'kind' in ('zip','git'), false)`,
    ),
    check("skills_archived_check", sql`(${t.state} = 'archived') = (${t.archivedAt} is not null)`),
    // Phase 07.45 (D-05): a row is owner-less exactly when it is a catalog row, which is a company row without a unit.
    check("skills_catalog_owner_check", sql`(${t.ownerUserId} is null) = (${t.catalogKey} is not null)`),
    check(
      "skills_catalog_scope_check",
      sql`${t.catalogKey} is null or (${t.scope} = 'org' and ${t.scopeUnitId} is null)`,
    ),
    check(
      "skills_catalog_sha_check",
      sql`(${t.catalogKey} is null) = (${t.catalogSha256} is null)
        and (${t.catalogSha256} is null or ${t.catalogSha256} ~ '^[0-9a-f]{64}$')`,
    ),
  ],
);

/**
 * Phase 07.27 (D-04, D-33, D-51): one version of a skill, immutable once stored (`skill_versions_immutable` in
 * post-migrate refuses every UPDATE except Mark as reviewed: `outside_content` true → false with `reviewed_at` and
 * `reviewed_by`). `seq` counts per skill from 1; `semver` is the author's; every version after the first has a
 * changelog (3-200). `manifest_sha256` is the version's identity (the `skills-lock.json` v2 `computedHash`, D-51), one
 * per skill. `frontmatter` is the parsed SKILL.md header; `scan` the scanner's codes and counts only (D-28, D-35).
 * Authors are plain ids (history outlives them). Goes with its skill; private with it.
 */
export const skillVersions = appSchema.table(
  "skill_versions",
  {
    id: id(),
    organizationId: orgId(),
    skillId: uuid("skill_id").notNull(),
    seq: integer("seq").notNull(),
    semver: text("semver").notNull(),
    changelog: text("changelog"),
    manifestSha256: text("manifest_sha256").notNull(),
    frontmatter: jsonb("frontmatter").$type<Record<string, unknown>>().notNull().default({}),
    /** Phase 07.45 (D-06): null exactly for a `catalog` version (a built-in OCW skill's, authored by nobody). */
    authorUserId: uuid("author_user_id"),
    authorAgentId: uuid("author_agent_id"),
    origin: text("origin", { enum: ["editor", "agent", "import", "catalog"] }).notNull(),
    outsideContent: boolean("outside_content").notNull().default(false),
    reviewedAt: ts("reviewed_at"),
    reviewedBy: uuid("reviewed_by"),
    scan: jsonb("scan").$type<Record<string, unknown>>().notNull().default({}),
    fileCount: integer("file_count").notNull().default(0),
    bytes: integer("bytes").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    unique("skill_versions_org_skill_id_uq").on(t.organizationId, t.skillId, t.id),
    unique("skill_versions_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "skill_versions_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    unique("skill_versions_seq_uq").on(t.skillId, t.seq),
    unique("skill_versions_hash_uq").on(t.skillId, t.manifestSha256),
    check("skill_versions_seq_check", sql`${t.seq} >= 1`),
    check(
      "skill_versions_changelog_check",
      // NULL-safe: a missing changelog after seq 1 must be false, not unknown (a CHECK that yields NULL passes).
      sql`(${t.changelog} is null and ${t.seq} = 1)
        or (${t.changelog} is not null and char_length(${t.changelog}) between 3 and 200)`,
    ),
    check("skill_versions_origin_check", sql`${t.origin} in ('editor','agent','import','catalog')`),
    check(
      "skill_versions_catalog_author_check",
      sql`(${t.authorUserId} is null) = (${t.origin} = 'catalog')`,
    ),
    check("skill_versions_sha_check", SHA256_CHECK(t.manifestSha256)),
    check("skill_versions_semver_len_check", sql`char_length(${t.semver}) between 1 and 64`),
    check("skill_versions_reviewed_check", sql`(${t.reviewedAt} is null) = (${t.reviewedBy} is null)`),
    check("skill_versions_counts_check", sql`${t.fileCount} >= 0 and ${t.bytes} >= 0`),
  ],
);

/**
 * Phase 07.27 (D-02, D-49): one file of a version, immutable (`skill_files_immutable` in post-migrate refuses every
 * UPDATE). `path` is the version-relative SkillPath (never a host path, principle 7). A text file holds its UTF-8 text
 * here; a binary asset lives in Garage under the id-only key `org/<org>/skills/<skillId>/<sha256>` (exactly one of the
 * two, by kind). Goes with its version; private with its skill.
 */
export const skillFiles = appSchema.table(
  "skill_files",
  {
    organizationId: orgId(),
    versionId: uuid("version_id").notNull(),
    path: text("path").notNull(),
    kind: text("kind", { enum: ["text", "binary"] }).notNull(),
    text: text("text"),
    objectKey: text("object_key"),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
  },
  (t) => [
    primaryKey({ name: "skill_files_pkey", columns: [t.versionId, t.path] }),
    foreignKey({
      name: "skill_files_version_fk",
      columns: [t.organizationId, t.versionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.id],
    }).onDelete("cascade"),
    check("skill_files_kind_check", sql`${t.kind} in ('text','binary')`),
    check(
      "skill_files_one_body_check",
      sql`(${t.kind} = 'text' and ${t.text} is not null and ${t.objectKey} is null)
        or (${t.kind} = 'binary' and ${t.text} is null and ${t.objectKey} is not null)`,
    ),
    check("skill_files_path_check", SKILL_PATH_CHECK(t.path)),
    check("skill_files_sha_check", SHA256_CHECK(t.sha256)),
    check("skill_files_bytes_check", sql`${t.bytes} >= 0`),
    check(
      "skill_files_object_key_check",
      sql`${t.objectKey} is null or ${t.objectKey} ~ '^org/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/skills/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}$'`,
    ),
  ],
);

/**
 * Phase 07.27 (D-15, D-18): a grant of a skill to one person or one unit (its subtree), with `use` or `edit` access
 * (editors maintain a personal skill with its owner, D-05). One grant per grantee. Goes with its skill, its person or
 * its unit; private with its skill.
 */
export const skillShares = appSchema.table(
  "skill_shares",
  {
    id: id(),
    organizationId: orgId(),
    skillId: uuid("skill_id").notNull(),
    granteeUserId: uuid("grantee_user_id").references(() => user.id, { onDelete: "cascade" }),
    granteeUnitId: uuid("grantee_unit_id"),
    access: text("access", { enum: ["use", "edit"] })
      .notNull()
      .default("use"),
    sharedBy: uuid("shared_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("skill_shares_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "skill_shares_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_shares_unit_fk",
      columns: [t.organizationId, t.granteeUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    uniqueIndex("skill_shares_user_uq")
      .on(t.skillId, t.granteeUserId)
      .where(sql`grantee_user_id is not null`),
    uniqueIndex("skill_shares_unit_uq")
      .on(t.skillId, t.granteeUnitId)
      .where(sql`grantee_unit_id is not null`),
    index("skill_shares_grantee_user_idx").on(t.organizationId, t.granteeUserId),
    index("skill_shares_grantee_unit_idx").on(t.organizationId, t.granteeUnitId),
    check(
      "skill_shares_one_grantee_check",
      sql`(${t.granteeUserId} is null) <> (${t.granteeUnitId} is null)`,
    ),
    check("skill_shares_access_check", sql`${t.access} in ('use','edit')`),
  ],
);

/**
 * Phase 07.27 (D-18, D-46): a person's offer of a shared skill (per recipient: `offered` → `installed` / `rejected`,
 * remembered so a reshare never re-offers). A team share fans out one row per member (`skill_offer.fanout`). Visible to
 * the recipient and the skill's maintainers only (`skill_share_offers_recipient` in post-migrate). Goes with its skill
 * and its person; the share reference only unlinks.
 */
export const skillShareOffers = appSchema.table(
  "skill_share_offers",
  {
    id: id(),
    organizationId: orgId(),
    skillId: uuid("skill_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    shareId: uuid("share_id").references(() => skillShares.id, { onDelete: "set null" }),
    state: text("state", { enum: ["offered", "installed", "rejected"] })
      .notNull()
      .default("offered"),
    offeredBy: uuid("offered_by").notNull(),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    foreignKey({
      name: "skill_share_offers_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    unique("skill_share_offers_uq").on(t.skillId, t.userId),
    index("skill_share_offers_user_idx").on(t.organizationId, t.userId, t.state),
    check("skill_share_offers_state_check", sql`${t.state} in ('offered','installed','rejected')`),
  ],
);

/**
 * Phase 07.27 (D-04, D-07, D-17, D-19, D-22): an install of a skill. `user` and `agent` rows are a person's or a team
 * bot's own installs (never mandatory); `unit`, `org` and `project` rows are mandatory rules (always mandatory; a rule
 * of UI-SPEC R9 is such a row, its id the `ruleId`): the members they cover get the skill as Required. `subject_id` is
 * the person, bot, unit or project unit (null only for `org`; no foreign key: the subject is polymorphic). `channel`
 * follows the stable or candidate pointer; `pinned_version_id` freezes one version. Goes with its skill; private with
 * it.
 */
export const skillInstalls = appSchema.table(
  "skill_installs",
  {
    id: id(),
    organizationId: orgId(),
    skillId: uuid("skill_id").notNull(),
    subject: text("subject", { enum: ["user", "agent", "unit", "org", "project"] }).notNull(),
    subjectId: uuid("subject_id"),
    channel: text("channel", { enum: ["stable", "candidate"] })
      .notNull()
      .default("stable"),
    pinnedVersionId: uuid("pinned_version_id"),
    mandatory: boolean("mandatory").notNull().default(false),
    installedBy: uuid("installed_by").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("skill_installs_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "skill_installs_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_installs_pinned_version_fk",
      columns: [t.organizationId, t.pinnedVersionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.id],
    }),
    uniqueIndex("skill_installs_subject_uq").on(
      t.skillId,
      t.subject,
      sql`coalesce(${t.subjectId}, ${NIL_UUID})`,
    ),
    /** The effective-set lookups: a person's, a bot's, a unit's and the organization's installs. */
    index("skill_installs_subject_idx").on(t.organizationId, t.subject, t.subjectId),
    check(
      "skill_installs_subject_check",
      sql`${t.subject} in ('user','agent','unit','org','project')
        and (${t.subject} = 'org') = (${t.subjectId} is null)`,
    ),
    check("skill_installs_channel_check", sql`${t.channel} in ('stable','candidate')`),
    check(
      "skill_installs_mandatory_check",
      sql`(${t.subject} in ('user','agent') and not ${t.mandatory})
        or (${t.subject} in ('unit','org','project') and ${t.mandatory})`,
    ),
  ],
);

/**
 * Phase 07.27 (D-26, D-27, D-35): a request to publish a version to a team, company or project scope, or to promote a
 * candidate to stable. Hash-bound to the version's manifest; at most one pending per skill; `pending` → `approved` /
 * `rejected` (with a reason ≤ 500) / `withdrawn` by the requester / `expired` after 14 days (`skill_review.expire`).
 * `findings` are the scanner's codes and counts; `self_reviewed` and `read_scripts` are the decider's attestations.
 * The approval request is the Approvals row (it only unlinks). Goes with its skill and its version; private with them
 * (a reviewer reads a personal skill's files only through `app.skill_review_files`).
 */
export const skillReviews = appSchema.table(
  "skill_reviews",
  {
    id: id(),
    growthSuggestionId: uuid("growth_suggestion_id"),
    organizationId: orgId(),
    skillId: uuid("skill_id").notNull(),
    versionId: uuid("version_id").notNull(),
    kind: text("kind", { enum: ["publish", "promote"] }).notNull(),
    targetScope: text("target_scope", { enum: ["unit", "org", "project"] }).notNull(),
    targetUnitId: uuid("target_unit_id"),
    manifestSha256: text("manifest_sha256").notNull(),
    status: text("status", { enum: ["pending", "approved", "rejected", "withdrawn", "expired"] })
      .notNull()
      .default("pending"),
    requestedBy: uuid("requested_by").notNull(),
    decidedBy: uuid("decided_by"),
    selfReviewed: boolean("self_reviewed").notNull().default(false),
    readScripts: boolean("read_scripts").notNull().default(false),
    reason: text("reason"),
    findings: jsonb("findings").$type<unknown>().notNull().default([]),
    approvalRequestId: uuid("approval_request_id"),
    expiresAt: ts("expires_at").notNull(),
    decidedAt: ts("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "skill_reviews_growth_fk",
      columns: [t.organizationId, t.growthSuggestionId],
      foreignColumns: [memoryGrowthSuggestions.organizationId, memoryGrowthSuggestions.id],
    }),
    uniqueIndex("skill_reviews_growth_uq")
      .on(t.organizationId, t.growthSuggestionId)
      .where(sql`growth_suggestion_id is not null`),
    foreignKey({
      name: "skill_reviews_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_reviews_version_fk",
      columns: [t.organizationId, t.versionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.id],
    }).onDelete("cascade"),
    // Named by hand: drizzle's generated name for this pair exceeds 63 bytes and gets a hash.
    foreignKey({
      name: "skill_reviews_approval_fk",
      columns: [t.approvalRequestId],
      foreignColumns: [approvalRequests.id],
    }).onDelete("set null"),
    uniqueIndex("skill_reviews_pending_uq").on(t.skillId).where(sql`status = 'pending'`),
    /** The review queue and the expiry sweep. */
    index("skill_reviews_status_idx").on(t.organizationId, t.status, t.expiresAt),
    check("skill_reviews_kind_check", sql`${t.kind} in ('publish','promote')`),
    check(
      "skill_reviews_target_check",
      sql`${t.targetScope} in ('unit','org','project') and (${t.targetScope} = 'org') = (${t.targetUnitId} is null)`,
    ),
    check(
      "skill_reviews_status_check",
      sql`${t.status} in ('pending','approved','rejected','withdrawn','expired')`,
    ),
    check("skill_reviews_reason_len_check", sql`${t.reason} is null or char_length(${t.reason}) <= 500`),
    check("skill_reviews_sha_check", SHA256_CHECK(t.manifestSha256)),
  ],
);

/**
 * Phase 07.27 (D-22, D-35): one use of a skill version on a surface (a bot read, a Work Zone session, an AI chat), ids
 * only, for the skill page's Usage (30 days). Person, agent, conversation and session are plain ledger ids. Goes with
 * its skill; private with it.
 */
export const skillUses = appSchema.table(
  "skill_uses",
  {
    id: id(),
    /** Only an observed use can qualify the corresponding human request for learning. */
    messageId: uuid("message_id"),
    workPromptId: uuid("work_prompt_id"),
    organizationId: orgId(),
    skillId: uuid("skill_id").notNull(),
    versionId: uuid("version_id").notNull(),
    surface: text("surface", { enum: ["bot", "work_zone", "ai_chat"] }).notNull(),
    userId: uuid("user_id"),
    agentId: uuid("agent_id"),
    conversationId: uuid("conversation_id"),
    workSessionId: uuid("work_session_id"),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "skill_uses_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_uses_prompt_fk",
      columns: [t.organizationId, t.workPromptId],
      foreignColumns: [workPrompts.organizationId, workPrompts.id],
    }).onDelete("cascade"),
    check(
      "skill_uses_source_ck",
      sql`(${t.messageId} is null or (${t.surface}='bot' and ${t.conversationId} is not null)) and (${t.workPromptId} is null or (${t.surface}='work_zone' and ${t.workSessionId} is not null))`,
    ),
    index("skill_uses_message_idx").on(t.organizationId, t.messageId).where(sql`message_id is not null`),
    uniqueIndex("skill_uses_prompt_uq")
      .on(t.organizationId, t.workPromptId, t.versionId)
      .where(sql`work_prompt_id is not null`),
    foreignKey({
      name: "skill_uses_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_uses_version_fk",
      columns: [t.organizationId, t.versionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.id],
    }).onDelete("cascade"),
    index("skill_uses_skill_at_idx").on(t.organizationId, t.skillId, t.at),
    check("skill_uses_surface_check", sql`${t.surface} in ('bot','work_zone','ai_chat')`),
  ],
);

/**
 * Phase 07.45 (D-08, D-26): one person's "Not now" on a skill suggestion: a catalog skill (`skill_id`) or a whole pack
 * (`pack_key`, the pack id of the build's `packs.json`; packs are not stored, D-09), exactly one of the two. A
 * dismissed skill or pack is never suggested to that person again (Explore still installs it). Private to its person:
 * the owner-only PERMISSIVE + RESTRICTIVE pair in post-migrate (a user-less session reads none). Goes with its skill.
 */
export const skillSuggestionDismissals = appSchema.table(
  "skill_suggestion_dismissals",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    skillId: uuid("skill_id"),
    packKey: text("pack_key"),
    dismissedAt: ts("dismissed_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "skill_suggestion_dismissals_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    check("skill_suggestion_dismissals_one_check", sql`(${t.skillId} is null) <> (${t.packKey} is null)`),
    check(
      "skill_suggestion_dismissals_pack_check",
      sql`${t.packKey} is null or ${t.packKey} ~ '^[a-z0-9][a-z0-9-]{0,63}$'`,
    ),
    uniqueIndex("skill_suggestion_dismissals_skill_uq")
      .on(t.organizationId, t.userId, t.skillId)
      .where(sql`skill_id is not null`),
    uniqueIndex("skill_suggestion_dismissals_pack_uq")
      .on(t.organizationId, t.userId, t.packKey)
      .where(sql`pack_key is not null`),
  ],
);

/**
 * Phase 07.27 (D-23): a Work Zone skill bundle, cached by the digest of its version set: the device fetches its bytes
 * from `GET /api/v1/runtime/skills/:bundleId` (the object at `object_key`, ids only). Tenant-only.
 */
export const skillBundles = appSchema.table(
  "skill_bundles",
  {
    id: id(),
    organizationId: orgId(),
    sha256: text("sha256").notNull(),
    objectKey: text("object_key").notNull(),
    versionIds: uuid("version_ids").array().notNull(),
    bytes: integer("bytes").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("skill_bundles_sha_uq").on(t.organizationId, t.sha256),
    check("skill_bundles_sha_check", SHA256_CHECK(t.sha256)),
    check("skill_bundles_bytes_check", sql`${t.bytes} >= 0`),
  ],
);

/**
 * Phase 07.27 (D-11, D-12, D-14): a skill an agent drafted with `ocw_skill_draft` for the turn's human (the owner),
 * shown as a platform-owned `skill_draft` card (`message_id`). A new skill or an update (`skill_id`, `base_version_id`).
 * `payload` is the draft itself (name, title, description, body, files, changelog; ≤ 2 MiB), bound by `draft_sha256`
 * to the `skill.save` approval; `tainted` = the drafting turn read outside content. `pending` → `saved` (with the
 * version) / `discarded` / `expired` (14 days) / `blocked` (blocking findings). Owner-only (post-migrate); goes with
 * its person, agent, conversation, card and skill.
 */
export const skillDrafts = appSchema.table(
  "skill_drafts",
  {
    id: id(),
    growthSuggestionId: uuid("growth_suggestion_id"),
    organizationId: orgId(),
    /** The asker: the only person who ever reads, saves or discards this draft. */
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    messageId: uuid("message_id"),
    eventId: uuid("event_id"),
    skillId: uuid("skill_id"),
    baseVersionId: uuid("base_version_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    draftSha256: text("draft_sha256").notNull(),
    findings: jsonb("findings").$type<unknown>().notNull().default([]),
    tainted: boolean("tainted").notNull().default(false),
    state: text("state", { enum: ["pending", "saved", "discarded", "expired", "blocked"] })
      .notNull()
      .default("pending"),
    savedVersionId: uuid("saved_version_id"),
    approvalRequestId: uuid("approval_request_id"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    foreignKey({
      name: "skill_drafts_growth_fk",
      columns: [t.organizationId, t.growthSuggestionId],
      foreignColumns: [memoryGrowthSuggestions.organizationId, memoryGrowthSuggestions.id],
    }),
    uniqueIndex("skill_drafts_growth_uq")
      .on(t.organizationId, t.growthSuggestionId)
      .where(sql`growth_suggestion_id is not null`),
    unique("skill_drafts_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "skill_drafts_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_drafts_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_drafts_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_drafts_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    // Named by hand: drizzle's generated name for this pair exceeds 63 bytes and gets a hash.
    foreignKey({
      name: "skill_drafts_approval_fk",
      columns: [t.approvalRequestId],
      foreignColumns: [approvalRequests.id],
    }).onDelete("set null"),
    index("skill_drafts_owner_idx").on(t.organizationId, t.ownerUserId, t.createdAt.desc()),
    /** The expiry arm of the sweep. */
    index("skill_drafts_expiry_idx").on(t.expiresAt).where(sql`state = 'pending'`),
    check("skill_drafts_state_check", sql`${t.state} in ('pending','saved','discarded','expired','blocked')`),
    check("skill_drafts_payload_size_check", sql`pg_column_size(${t.payload}) <= 2097152`),
    check("skill_drafts_sha_check", SHA256_CHECK(t.draftSha256)),
  ],
);

/**
 * Phase 07.27 (D-59, CD-4): a maintainer's server-held working copy of a skill (one per skill and person): the base
 * version it started from, and the draft it came from when an agent's draft was opened in the editor. Save version…
 * turns it into one version (409 `skill_base_moved` when the base moved). Owner-only (post-migrate); goes with its
 * skill and its person.
 */
export const skillWorkingCopies = appSchema.table(
  "skill_working_copies",
  {
    id: id(),
    organizationId: orgId(),
    skillId: uuid("skill_id").notNull(),
    /** The maintainer: the only person who ever reads or writes this working copy. */
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    baseVersionId: uuid("base_version_id").notNull(),
    draftId: uuid("draft_id").references(() => skillDrafts.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("skill_working_copies_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "skill_working_copies_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "skill_working_copies_base_fk",
      columns: [t.organizationId, t.baseVersionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.id],
    }),
    unique("skill_working_copies_uq").on(t.skillId, t.ownerUserId),
  ],
);

/**
 * Phase 07.27 (D-59): one changed file of a working copy: `added`, `modified`, `deleted` (no body) or `renamed` (with
 * `from_path`); a body is text or a Garage key, by kind, as in `skill_files`. `base_sha256` is the file's digest in the
 * base version (the conflict check). Owner-only (post-migrate); goes with its working copy.
 */
export const skillWorkingFiles = appSchema.table(
  "skill_working_files",
  {
    organizationId: orgId(),
    workingCopyId: uuid("working_copy_id").notNull(),
    /** The working copy's owner (copied by the API): the only person who ever reads this row. */
    ownerUserId: uuid("owner_user_id").notNull(),
    path: text("path").notNull(),
    change: text("change", { enum: ["added", "modified", "deleted", "renamed"] }).notNull(),
    fromPath: text("from_path"),
    kind: text("kind", { enum: ["text", "binary"] }),
    text: text("text"),
    objectKey: text("object_key"),
    bytes: integer("bytes").notNull().default(0),
    sha256: text("sha256"),
    baseSha256: text("base_sha256"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "skill_working_files_pkey", columns: [t.workingCopyId, t.path] }),
    foreignKey({
      name: "skill_working_files_copy_fk",
      columns: [t.organizationId, t.workingCopyId],
      foreignColumns: [skillWorkingCopies.organizationId, skillWorkingCopies.id],
    }).onDelete("cascade"),
    check(
      "skill_working_files_change_check",
      sql`${t.change} in ('added','modified','deleted','renamed') and (${t.change} = 'renamed') = (${t.fromPath} is not null)`,
    ),
    check(
      "skill_working_files_body_check",
      sql`(${t.change} = 'deleted' and ${t.kind} is null and ${t.text} is null and ${t.objectKey} is null)
        or (${t.change} <> 'deleted' and ${t.sha256} is not null and ${t.kind} is not null
          and ((${t.kind} = 'text' and ${t.text} is not null and ${t.objectKey} is null)
            or (${t.kind} = 'binary' and ${t.text} is null and ${t.objectKey} is not null)))`,
    ),
    check(
      "skill_working_files_path_check",
      sql`${SKILL_PATH_CHECK(t.path)} and (${t.fromPath} is null or (${SKILL_PATH_CHECK(t.fromPath)}))`,
    ),
    check(
      "skill_working_files_sha_check",
      sql`(${t.sha256} is null or ${SHA256_CHECK(t.sha256)}) and (${t.baseSha256} is null or ${SHA256_CHECK(t.baseSha256)})`,
    ),
    check("skill_working_files_bytes_check", sql`${t.bytes} >= 0`),
  ],
);

/**
 * Phase 07.27 (D-29, D-50, D-60): one import of skills from a ZIP or a public Git URL into the owner's personal scope
 * (or an update of `update_skill_id`, `?update=`). `uploading` → `parsing` → `ready` (a preview of items bound by
 * `preview_hash`) → `applied`; or `failed` (`refusal_code`, the § 3.4 import codes), `discarded` or `expired`. At most
 * one upload or parse at a time per person. `url`, `ref` and `commit` are the source (never in audit); the raw upload is
 * at `raw_object_key` (ids only) until the sweep removes it. Owner-only (post-migrate); goes with its person.
 */
export const skillImports = appSchema.table(
  "skill_imports",
  {
    id: id(),
    organizationId: orgId(),
    /** The importer: the only person who ever reads, applies or discards this import. */
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["zip", "git"] }).notNull(),
    url: text("url"),
    ref: text("ref"),
    commit: text("commit"),
    updateSkillId: uuid("update_skill_id").references(() => skills.id, { onDelete: "set null" }),
    status: text("status", {
      enum: ["uploading", "parsing", "ready", "applied", "failed", "discarded", "expired"],
    }).notNull(),
    refusalCode: text("refusal_code"),
    rawObjectKey: text("raw_object_key"),
    rawBytes: integer("raw_bytes").notNull().default(0),
    previewHash: text("preview_hash"),
    skillCount: integer("skill_count").notNull().default(0),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    parsedAt: ts("parsed_at"),
    appliedAt: ts("applied_at"),
  },
  (t) => [
    unique("skill_imports_org_id_uq").on(t.organizationId, t.id),
    /** One upload or parse at a time per person (D-29). */
    uniqueIndex("skill_imports_one_parsing_uq")
      .on(t.organizationId, t.ownerUserId)
      .where(sql`status in ('uploading','parsing')`),
    index("skill_imports_owner_idx").on(t.organizationId, t.ownerUserId, t.createdAt.desc()),
    check("skill_imports_source_check", sql`${t.source} in ('zip','git')`),
    check(
      "skill_imports_status_check",
      sql`${t.status} in ('uploading','parsing','ready','applied','failed','discarded','expired')`,
    ),
    check(
      "skill_imports_refusal_check",
      sql`${t.refusalCode} is null or ${t.refusalCode} in ('no_skills','too_large','zip_bomb','encrypted','unsafe_archive','too_many_skills','host_not_allowed','repo_unavailable','forge_unsupported','daily_limit','one_at_a_time','timeout','failed','stale_preview','name_conflict','skill_blocked_in_import')`,
    ),
    check(
      "skill_imports_preview_hash_check",
      sql`${t.previewHash} is null or ${SHA256_CHECK(t.previewHash)}`,
    ),
    check(
      "skill_imports_source_len_check",
      sql`(${t.url} is null or char_length(${t.url}) between 1 and 2000)
        and (${t.ref} is null or char_length(${t.ref}) between 1 and 255)
        and (${t.commit} is null or char_length(${t.commit}) between 1 and 64)`,
    ),
    check("skill_imports_counts_check", sql`${t.rawBytes} >= 0 and ${t.skillCount} >= 0`),
  ],
);

/**
 * Phase 07.27 (D-29): one skill found in an import's archive, for the preview: its name and folder, title and
 * description, digest, the scanner's findings, whether a blocking finding refuses it, the existing skill its name
 * conflicts with and, once applied, the skill it became. Owner-only (post-migrate); goes with its import.
 */
export const skillImportItems = appSchema.table(
  "skill_import_items",
  {
    id: id(),
    organizationId: orgId(),
    importId: uuid("import_id").notNull(),
    /** The import's owner (copied by the API): the only person who ever reads this row. */
    ownerUserId: uuid("owner_user_id").notNull(),
    name: text("name").notNull(),
    folder: text("folder").notNull(),
    title: text("title"),
    description: text("description"),
    manifestSha256: text("manifest_sha256").notNull(),
    findings: jsonb("findings").$type<unknown>().notNull().default([]),
    blocked: boolean("blocked").notNull().default(false),
    conflictSkillId: uuid("conflict_skill_id").references(() => skills.id, { onDelete: "set null" }),
    fileCount: integer("file_count").notNull().default(0),
    bytes: integer("bytes").notNull().default(0),
    appliedSkillId: uuid("applied_skill_id").references(() => skills.id, { onDelete: "set null" }),
  },
  (t) => [
    unique("skill_import_items_org_id_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "skill_import_items_import_fk",
      columns: [t.organizationId, t.importId],
      foreignColumns: [skillImports.organizationId, skillImports.id],
    }).onDelete("cascade"),
    index("skill_import_items_import_idx").on(t.importId),
    check("skill_import_items_sha_check", SHA256_CHECK(t.manifestSha256)),
    check("skill_import_items_counts_check", sql`${t.fileCount} >= 0 and ${t.bytes} >= 0`),
  ],
);

/**
 * Phase 07.27 (D-29): one file of an import item, as in `skill_files` (text here, a binary at an id-only key).
 * Owner-only (post-migrate); goes with its item.
 */
export const skillImportFiles = appSchema.table(
  "skill_import_files",
  {
    organizationId: orgId(),
    itemId: uuid("item_id").notNull(),
    /** The import's owner (copied by the API): the only person who ever reads this row. */
    ownerUserId: uuid("owner_user_id").notNull(),
    path: text("path").notNull(),
    kind: text("kind", { enum: ["text", "binary"] }).notNull(),
    text: text("text"),
    objectKey: text("object_key"),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
  },
  (t) => [
    primaryKey({ name: "skill_import_files_pkey", columns: [t.itemId, t.path] }),
    foreignKey({
      name: "skill_import_files_item_fk",
      columns: [t.organizationId, t.itemId],
      foreignColumns: [skillImportItems.organizationId, skillImportItems.id],
    }).onDelete("cascade"),
    check("skill_import_files_kind_check", sql`${t.kind} in ('text','binary')`),
    check(
      "skill_import_files_one_body_check",
      sql`(${t.kind} = 'text' and ${t.text} is not null and ${t.objectKey} is null)
        or (${t.kind} = 'binary' and ${t.text} is null and ${t.objectKey} is not null)`,
    ),
    check("skill_import_files_path_check", SKILL_PATH_CHECK(t.path)),
    check("skill_import_files_sha_check", SHA256_CHECK(t.sha256)),
    check("skill_import_files_bytes_check", sql`${t.bytes} >= 0`),
  ],
);

/**
 * Phase 07.27 (D-32, D-53): a `/compact` request for an agent's conversation: the API sends the cell
 * `conversation.compact`, the plugin reports `done` (with the `context_compacted` divider message), `failed` or `busy`.
 * At most one pending per conversation. Tenant-only; goes with its conversation and its agent.
 */
export const conversationCompactions = appSchema.table(
  "conversation_compactions",
  {
    id: id(),
    organizationId: orgId(),
    conversationId: uuid("conversation_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    requestedBy: uuid("requested_by").notNull(),
    status: text("status", { enum: ["pending", "done", "failed", "busy"] })
      .notNull()
      .default("pending"),
    messageId: uuid("message_id"),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    foreignKey({
      name: "conversation_compactions_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "conversation_compactions_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    uniqueIndex("conversation_compactions_pending_uq").on(t.conversationId).where(sql`status = 'pending'`),
    check("conversation_compactions_status_check", sql`${t.status} in ('pending','done','failed','busy')`),
  ],
);

// ---------------------------------------------------------------- unified search and web research (Phase 07.28)

// Closed literals only. Keep these independent of the contracts package so drizzle-kit can generate the schema.
const WEB_PROVIDERS = [
  "wikipedia",
  "openalex",
  "arxiv",
  "crossref",
  "pubmed",
  "github",
  "stackexchange",
  "hackernews",
  "npm",
  "boe",
  "nominatim",
  "searxng",
  "duckduckgo",
] as const;
const SOURCE_PROVIDERS = [...WEB_PROVIDERS, "direct"] as const;
const WEB_READ_OUTCOMES = [
  "read",
  "archived",
  "blocked",
  "needs_browser",
  "failed",
  "too_large",
  "timeout",
  "too_complex",
  "private_address",
  "too_many_redirects",
  "insecure_http",
  "disallowed_by_robots",
  "unsupported_type",
] as const;
const RESEARCH_PHASES = [
  "planning",
  "researching",
  "reflecting",
  "writing",
  "done",
  "partial",
  "stopped",
  "failed",
] as const;
const RESEARCH_END_REASONS = [
  "turns",
  "searches",
  "reads",
  "minutes",
  "deadline",
  "stopped",
  "error",
] as const;
const searchLiterals = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(","));

/** D-26: normalized URL hash inside the organization only. The nightly job removes expired pages. */
export const webPageCache = appSchema.table(
  "web_page_cache",
  {
    organizationId: orgId(),
    urlHash: text("url_hash").notNull(),
    finalUrl: text("final_url").notNull(),
    host: text("host").notNull(),
    title: text("title").notNull(),
    text: text("text").notNull(),
    contentType: text("content_type").notNull(),
    outcome: text("outcome", { enum: ["read", "archived"] }).notNull(),
    archivedAt: ts("archived_at"),
    fetchedAt: ts("fetched_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.urlHash] }),
    index("web_page_cache_expires_idx").on(t.expiresAt),
    check("web_page_cache_hash_check", sql`${t.urlHash} ~ '^[0-9a-f]{64}$'`),
    check("web_page_cache_bytes_check", sql`octet_length(${t.text}) <= 400000`),
    check("web_page_cache_outcome_check", sql`${t.outcome} in ('read','archived')`),
  ],
);

/** D-24: a source number and a URL are unique inside one turn, research task or AI generation. */
export const webSources = appSchema.table(
  "web_sources",
  {
    id: id(),
    organizationId: orgId(),
    scopeKind: text("scope_kind", { enum: ["turn", "task", "generation"] }).notNull(),
    scopeKey: text("scope_key").notNull(),
    n: integer("n").notNull(),
    url: text("url").notNull(),
    urlHash: text("url_hash").notNull(),
    host: text("host").notNull(),
    title: text("title").notNull(),
    provider: text("provider", { enum: SOURCE_PROVIDERS }).notNull(),
    readOutcome: text("read_outcome", { enum: WEB_READ_OUTCOMES }),
    cited: boolean("cited").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique("web_sources_org_id_uq").on(t.organizationId, t.id),
    unique("web_sources_scope_n_uq").on(t.organizationId, t.scopeKind, t.scopeKey, t.n),
    unique("web_sources_scope_url_uq").on(t.organizationId, t.scopeKind, t.scopeKey, t.urlHash),
    check("web_sources_scope_kind_check", sql`${t.scopeKind} in ('turn','task','generation')`),
    check("web_sources_n_check", sql`${t.n} between 1 and 9999`),
    check("web_sources_hash_check", sql`${t.urlHash} ~ '^[0-9a-f]{64}$'`),
    check("web_sources_provider_check", sql`${t.provider} in (${searchLiterals(SOURCE_PROVIDERS)})`),
    check("web_sources_read_outcome_check", sql`${t.readOutcome} in (${searchLiterals(WEB_READ_OUTCOMES)})`),
  ],
);

/** D-11: provider totals and individual engine totals are distinct rows. */
export const webProviderStats = appSchema.table(
  "web_provider_stats",
  {
    organizationId: orgId(),
    day: date("day").notNull(),
    provider: text("provider", { enum: SOURCE_PROVIDERS }).notNull(),
    engine: text("engine").notNull().default(""),
    calls: integer("calls").notNull().default(0),
    answered: integer("answered").notNull().default(0),
    empty: integer("empty").notNull().default(0),
    blocked: integer("blocked").notNull().default(0),
    errors: integer("errors").notNull().default(0),
    timeouts: integer("timeouts").notNull().default(0),
    readHits: integer("read_hits").notNull().default(0),
    citedHits: integer("cited_hits").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.day, t.provider, t.engine] }),
    check("web_provider_stats_provider_check", sql`${t.provider} in (${searchLiterals(SOURCE_PROVIDERS)})`),
    check(
      "web_provider_stats_counts_check",
      sql`least(${t.calls},${t.answered},${t.empty},${t.blocked},${t.errors},${t.timeouts},${t.readHits},${t.citedHits}) >= 0`,
    ),
  ],
);

export const webResearchSettings = appSchema.table(
  "web_research_settings",
  {
    organizationId: orgId().primaryKey(),
    disabledProviders: text("disabled_providers", { enum: WEB_PROVIDERS })
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    firstEngine: text("first_engine", { enum: ["duckduckgo", "searxng"] })
      .notNull()
      .default("duckduckgo"),
    researchLimits: jsonb("research_limits").$type<Record<string, unknown>>().notNull().default({}),
    version: integer("version").notNull().default(1),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "web_research_settings_providers_check",
      sql`${t.disabledProviders} <@ array[${searchLiterals(WEB_PROVIDERS)}]::text[]`,
    ),
    check("web_research_settings_first_engine_check", sql`${t.firstEngine} in ('duckduckgo','searxng')`),
    check("web_research_settings_version_check", sql`${t.version} >= 1`),
  ],
);

/** D-12: the fixed 50 questions live in code. Only counts and shares are persisted. */
export const webEvalRuns = appSchema.table(
  "web_eval_runs",
  {
    id: id(),
    organizationId: orgId(),
    status: text("status", { enum: ["running", "done", "failed"] }).notNull(),
    startedBy: uuid("started_by").notNull(),
    done: integer("done").notNull().default(0),
    total: integer("total").notNull().default(50),
    result: jsonb("result").$type<Record<string, unknown>>(),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    uniqueIndex("web_eval_runs_one_running_uq").on(t.organizationId).where(sql`status = 'running'`),
    check("web_eval_runs_status_check", sql`${t.status} in ('running','done','failed')`),
    check("web_eval_runs_progress_check", sql`${t.total}=50 and ${t.done} between 0 and ${t.total}`),
  ],
);

/**
 * D-31, D-32: one searchable document per source. The foreign keys bind the owner or conversation to the
 * original row, including its organization (foreign keys bypass RLS). The STORED search_tsv and its GIN index
 * are hand-written in the migration, like messages.search_tsv.
 */
export const searchDocuments = appSchema.table(
  "search_documents",
  {
    id: id(),
    organizationId: orgId(),
    sourceKind: text("source_kind", { enum: ["attachment", "saved_file", "card"] }).notNull(),
    attachmentId: uuid("attachment_id"),
    savedFileId: uuid("saved_file_id"),
    cardMessageId: uuid("card_message_id"),
    conversationId: uuid("conversation_id"),
    ownerUserId: uuid("owner_user_id"),
    sourceVersion: integer("source_version").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    extractedAt: ts("extracted_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "search_documents_attachment_fk",
      columns: [t.organizationId, t.attachmentId, t.conversationId],
      foreignColumns: [attachments.organizationId, attachments.id, attachments.conversationId],
    }).onDelete("cascade"),
    foreignKey({
      name: "search_documents_saved_fk",
      columns: [t.organizationId, t.savedFileId, t.ownerUserId],
      foreignColumns: [savedFiles.organizationId, savedFiles.id, savedFiles.ownerUserId],
    }).onDelete("cascade"),
    foreignKey({
      name: "search_documents_card_fk",
      columns: [t.organizationId, t.cardMessageId, t.conversationId],
      foreignColumns: [boardCards.organizationId, boardCards.messageId, boardCards.conversationId],
    }).onDelete("cascade"),
    unique("search_documents_org_id_uq").on(t.organizationId, t.id),
    unique("search_documents_attachment_uq").on(t.attachmentId),
    unique("search_documents_saved_uq").on(t.savedFileId),
    unique("search_documents_card_uq").on(t.cardMessageId),
    index("search_documents_org_conv_idx").on(t.organizationId, t.conversationId),
    check("search_documents_source_kind_check", sql`${t.sourceKind} in ('attachment','saved_file','card')`),
    check(
      "search_documents_source_check",
      sql`
    num_nonnulls(${t.attachmentId},${t.savedFileId},${t.cardMessageId})=1
    and (${t.sourceKind} = 'attachment') = (${t.attachmentId} is not null)
    and (${t.sourceKind} = 'saved_file') = (${t.savedFileId} is not null)
    and (${t.sourceKind} = 'saved_file') = (${t.ownerUserId} is not null)
    and (${t.sourceKind} = 'saved_file') = (${t.conversationId} is null)`,
    ),
    check("search_documents_body_check", sql`char_length(${t.body}) <= 64000`),
    check("search_documents_version_check", sql`${t.sourceVersion} >= 1`),
  ],
);

/** D-33: halfvec lives in public. A chunk's owner and visibility keys must match its source (post-migrate). */
export const searchChunks = appSchema.table(
  "search_chunks",
  {
    id: id(),
    organizationId: orgId(),
    sourceKind: text("source_kind", { enum: ["message", "document", "memory_file"] }).notNull(),
    messageId: uuid("message_id"),
    documentId: uuid("document_id"),
    memoryFileId: uuid("memory_file_id"),
    conversationId: uuid("conversation_id"),
    memoryScopeId: uuid("memory_scope_id"),
    ownerUserId: uuid("owner_user_id"),
    sourceVersion: integer("source_version").notNull(),
    chunkNo: integer("chunk_no").notNull(),
    modelId: text("model_id").notNull(),
    embedding: halfvec("embedding", { dimensions: 1024 }).notNull(),
    text: varchar("text", { length: 2048 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "search_chunks_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "search_chunks_message_conv_fk",
      columns: [t.messageId, t.conversationId],
      foreignColumns: [messages.id, messages.conversationId],
    }).onDelete("cascade"),
    foreignKey({
      name: "search_chunks_document_fk",
      columns: [t.organizationId, t.documentId],
      foreignColumns: [searchDocuments.organizationId, searchDocuments.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "search_chunks_memory_fk",
      columns: [t.organizationId, t.memoryFileId, t.memoryScopeId],
      foreignColumns: [memoryFiles.organizationId, memoryFiles.id, memoryFiles.scopeId],
    }).onDelete("cascade"),
    uniqueIndex("search_chunks_source_uq").on(
      t.sourceKind,
      sql`coalesce(${t.messageId}, ${t.documentId}, ${t.memoryFileId})`,
      t.modelId,
      t.chunkNo,
    ),
    index("search_chunks_hnsw")
      .using("hnsw", t.embedding.op("halfvec_cosine_ops"))
      .with({ m: 16, ef_construction: 64 }),
    index("search_chunks_org_conv_idx").on(t.organizationId, t.conversationId),
    index("search_chunks_org_scope_idx").on(t.organizationId, t.memoryScopeId),
    index("search_chunks_org_model_idx").on(t.organizationId, t.modelId),
    // FK cascades and the invalidation triggers use the individual ids, not the expression in the unique index.
    index("search_chunks_message_idx").on(t.messageId).where(sql`message_id is not null`),
    index("search_chunks_document_idx").on(t.documentId).where(sql`document_id is not null`),
    index("search_chunks_memory_idx").on(t.memoryFileId).where(sql`memory_file_id is not null`),
    check("search_chunks_source_kind_check", sql`${t.sourceKind} in ('message','document','memory_file')`),
    check(
      "search_chunks_source_check",
      sql`
    num_nonnulls(${t.messageId},${t.documentId},${t.memoryFileId})=1
    and (${t.sourceKind} = 'message') = (${t.messageId} is not null)
    and (${t.sourceKind} = 'memory_file') = (${t.memoryFileId} is not null)
    and (${t.sourceKind} = 'memory_file') = (${t.memoryScopeId} is not null)
    and (${t.messageId} is null or (${t.conversationId} is not null and ${t.ownerUserId} is null))
    and (${t.memoryFileId} is null or ${t.conversationId} is null)`,
    ),
    check("search_chunks_position_check", sql`${t.sourceVersion} >= 1 and ${t.chunkNo} >= 0`),
  ],
);

/** D-43: the task owns its run and the run snapshots the research limits in force at its start. */
export const researchRuns = appSchema.table(
  "research_runs",
  {
    organizationId: orgId(),
    taskId: uuid("task_id").primaryKey(),
    question: varchar("question", { length: 500 }).notNull(),
    depth: text("depth", { enum: ["quick", "standard", "deep"] }).notNull(),
    phase: text("phase", { enum: RESEARCH_PHASES }).notNull(),
    maxTurns: integer("max_turns").notNull(),
    maxSearches: integer("max_searches").notNull(),
    maxReads: integer("max_reads").notNull(),
    maxMinutes: integer("max_minutes").notNull(),
    searchesUsed: integer("searches_used").notNull().default(0),
    readsUsed: integer("reads_used").notNull().default(0),
    endReason: text("end_reason", { enum: RESEARCH_END_REASONS }),
    stoppedBy: uuid("stopped_by"),
    // The report can be removed independently of the task. Resolve its ledger ids through the owning modules.
    reportMessageId: uuid("report_message_id"),
    reportAttachmentId: uuid("report_attachment_id"),
    reportMeta: jsonb("report_meta").$type<Record<string, unknown>>(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "research_runs_task_fk",
      columns: [t.organizationId, t.taskId],
      foreignColumns: [botTasks.organizationId, botTasks.id],
    }).onDelete("cascade"),
    unique("research_runs_org_task_uq").on(t.organizationId, t.taskId),
    check("research_runs_depth_check", sql`${t.depth} in ('quick','standard','deep')`),
    check("research_runs_phase_check", sql`${t.phase} in (${searchLiterals(RESEARCH_PHASES)})`),
    check("research_runs_end_reason_check", sql`${t.endReason} in (${searchLiterals(RESEARCH_END_REASONS)})`),
    check(
      "research_runs_budget_check",
      sql`least(${t.maxTurns}, ${t.maxSearches}, ${t.maxReads}, ${t.maxMinutes}) > 0
    and ${t.searchesUsed} between 0 and ${t.maxSearches} and ${t.readsUsed} between 0 and ${t.maxReads}`,
    ),
  ],
);

export const researchSubquestions = appSchema.table(
  "research_subquestions",
  {
    id: id(),
    organizationId: orgId(),
    taskId: uuid("task_id").notNull(),
    ord: integer("ord").notNull(),
    text: varchar("text", { length: 300 }).notNull(),
    state: text("state", { enum: ["pending", "active", "done", "unresolved", "skipped"] }).notNull(),
    addedIn: text("added_in", { enum: ["plan", "reflect"] }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "research_subquestions_task_fk",
      columns: [t.organizationId, t.taskId],
      foreignColumns: [researchRuns.organizationId, researchRuns.taskId],
    }).onDelete("cascade"),
    unique("research_subquestions_org_task_id_uq").on(t.organizationId, t.taskId, t.id),
    unique("research_subquestions_task_ord_uq").on(t.taskId, t.ord),
    check("research_subquestions_ord_check", sql`${t.ord} >= 1`),
    check(
      "research_subquestions_state_check",
      sql`${t.state} in ('pending','active','done','unresolved','skipped')`,
    ),
    check("research_subquestions_added_in_check", sql`${t.addedIn} in ('plan','reflect')`),
  ],
);

export const researchNotes = appSchema.table(
  "research_notes",
  {
    id: id(),
    organizationId: orgId(),
    taskId: uuid("task_id").notNull(),
    subQuestionId: uuid("sub_question_id").notNull(),
    webSourceId: uuid("web_source_id").notNull(),
    quote: varchar("quote", { length: 600 }).notNull(),
    finding: varchar("finding", { length: 600 }).notNull(),
    verified: boolean("verified").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "research_notes_task_fk",
      columns: [t.organizationId, t.taskId],
      foreignColumns: [researchRuns.organizationId, researchRuns.taskId],
    }).onDelete("cascade"),
    foreignKey({
      name: "research_notes_question_fk",
      columns: [t.organizationId, t.taskId, t.subQuestionId],
      foreignColumns: [
        researchSubquestions.organizationId,
        researchSubquestions.taskId,
        researchSubquestions.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "research_notes_source_fk",
      columns: [t.organizationId, t.webSourceId],
      foreignColumns: [webSources.organizationId, webSources.id],
    }),
    index("research_notes_task_idx").on(t.taskId),
  ],
);

// ---------------------------------------------------------------- approval consent (ADR-0067)

/** Owner tables have both forced tenant isolation and an additional restrictive policy in post-migrate. */
export const approvalConsents = appSchema.table(
  "approval_consents",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    approvalId: uuid("approval_id").notNull(),
    actionHash: text("action_hash").notNull(),
    binding: text("binding").notNull(),
    tool: text("tool").notNull(),
    scope: text("scope", { enum: ["task", "hour", "always"] }).notNull(),
    taskId: uuid("task_id"),
    expiresAt: ts("expires_at"),
    createdAt: createdAt(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    unique("approval_consents_request_uq").on(t.organizationId, t.approvalId),
    index("approval_consents_lookup_idx")
      .on(t.organizationId, t.userId, t.actionHash)
      .where(sql`revoked_at is null`),
    foreignKey({
      name: "approval_consents_request_fk",
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_consents_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_consents_owner_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_consents_task_fk",
      columns: [t.organizationId, t.taskId],
      foreignColumns: [botTasks.organizationId, botTasks.id],
    }).onDelete("cascade"),
    check(
      "approval_consents_scope_ck",
      sql`(${t.scope}='task' and ${t.taskId} is not null and ${t.expiresAt} is null)
   or (${t.scope}='hour' and ${t.taskId} is null and ${t.expiresAt} is not null and ${t.expiresAt}<=${t.createdAt}+interval '1 hour')
   or (${t.scope}='always' and ${t.taskId} is null and ${t.expiresAt} is null)`,
    ),
    check(
      "approval_consents_hash_ck",
      sql`${t.binding} ~ '^[0-9a-f]{64}$' and ${t.actionHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

export const connectorApprovalPreferences = appSchema.table(
  "connector_approval_preferences",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    serverId: uuid("server_id").notNull(),
    tool: text("tool").notNull(),
    preference: text("preference", { enum: ["default", "ask", "allow"] }).notNull(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId, t.agentId, t.serverId, t.tool] }),
    foreignKey({
      name: "connector_preferences_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connector_preferences_owner_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "connector_preferences_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    check(
      "connector_preferences_choice_ck",
      sql`${t.preference} in ('default','ask','allow') and ${t.version}>0`,
    ),
  ],
);

/** One explicit, named selection per scheduled task. No model-authored config is interpreted as a grant. */
export const automationToolConsents = appSchema.table(
  "automation_tool_consents",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    automationId: uuid("automation_id").notNull(),
    tool: text("tool").notNull(),
    binding: text("binding").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId, t.automationId, t.tool] }),
    foreignKey({
      name: "automation_tool_consents_owner_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "automation_tool_consents_task_fk",
      columns: [t.organizationId, t.automationId],
      foreignColumns: [automations.organizationId, automations.id],
    }).onDelete("cascade"),
    check(
      "automation_tool_consents_named_ck",
      sql`${t.tool} ~ '^m[0-9a-f]{8}__[a-zA-Z0-9_.:-]+$' and ${t.binding} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

/** The API binds both turns, never the cell. The card is attributed on the parent's own conversation. */
export const approvalSubagentTurns = appSchema.table(
  "approval_subagent_turns",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    eventId: uuid("event_id").primaryKey(),
    parentEventId: uuid("parent_event_id").notNull(),
    subagentId: uuid("subagent_id").notNull(),
    name: text("name").notNull(),
  },
  (t) => [
    foreignKey({
      name: "approval_subagent_child_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_subagent_parent_fk",
      columns: [t.organizationId, t.parentEventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_subagent_owner_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    check(
      "approval_subagent_link_ck",
      sql`${t.eventId} <> ${t.parentEventId} and char_length(${t.name}) between 1 and 80`,
    ),
  ],
);

/** A push endpoint is a capability. Only an owner-bound seal contains the address and keys. */
export const approvalPushSubscriptions = appSchema.table(
  "approval_push_subscriptions",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    endpointHash: text("endpoint_hash").notNull(),
    secretId: uuid("secret_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("approval_push_endpoint_uq").on(t.organizationId, t.userId, t.endpointHash),
    foreignKey({
      name: "approval_push_owner_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_push_secret_fk",
      columns: [t.organizationId, t.secretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }).onDelete("cascade"),
    check("approval_push_hash_ck", sql`${t.endpointHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

// Phase 07.30 (ADR-0066). All rows use tenant isolation. Personal rows have an additional restrictive policy.
export const fileRenditions = appSchema.table(
  "file_renditions",
  {
    id: id(),
    organizationId: orgId(),
    sourceSha256: text("source_sha256").notNull(),
    kind: text("kind", { enum: ["table_json", "document_pdf", "workbook_xlsx"] }).notNull(),
    objectKey: text("object_key").notNull(),
    bytes: integer("bytes").notNull(),
    createdAt: createdAt(),
    lastUsedAt: ts("last_used_at").notNull().defaultNow(),
  },
  (t) => [
    unique("file_renditions_org_sha_kind_uq").on(t.organizationId, t.sourceSha256, t.kind),
    index("file_renditions_expiry_idx").on(t.lastUsedAt),
    check("file_renditions_kind_ck", sql`${t.kind} in ('table_json','document_pdf','workbook_xlsx')`),
    check("file_renditions_bytes_ck", sql`${t.bytes} between 0 and 52428800`),
    check("file_renditions_sha_ck", SHA256_CHECK(t.sourceSha256)),
  ],
);
export const savedFileRevisions = appSchema.table(
  "saved_file_revisions",
  {
    id: id(),
    organizationId: orgId(),
    savedFileId: uuid("saved_file_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    version: integer("version").notNull(),
    objectKey: text("object_key").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    added: integer("added").notNull().default(0),
    removed: integer("removed").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "saved_file_revisions_owner_fk",
      columns: [t.organizationId, t.ownerUserId, t.savedFileId],
      foreignColumns: [savedFiles.organizationId, savedFiles.ownerUserId, savedFiles.id],
    }).onDelete("cascade"),
    unique("saved_file_revisions_file_version_uq").on(t.savedFileId, t.version),
    index("saved_file_revisions_owner_idx").on(t.organizationId, t.ownerUserId, t.createdAt),
    check(
      "saved_file_revisions_version_ck",
      sql`${t.version} >= 1 and ${t.bytes} >= 0 and ${t.added} >= 0 and ${t.removed} >= 0`,
    ),
    check("saved_file_revisions_sha_ck", SHA256_CHECK(t.sha256)),
  ],
);
export const connectorMemberNotes = appSchema.table(
  "connector_member_notes",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    serverId: uuid("server_id").notNull(),
    body: text("body").notNull(),
    version: integer("version").notNull().default(1),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "connector_member_notes_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    unique("connector_member_notes_owner_server_uq").on(t.organizationId, t.userId, t.serverId),
    check("connector_member_notes_body_ck", sql`octet_length(${t.body}) <= 2048 and ${t.version} >= 1`),
  ],
);
export const mcpServerAudiences = appSchema.table(
  "mcp_server_audiences",
  {
    organizationId: orgId(),
    serverId: uuid("server_id").notNull(),
    kind: text("kind", { enum: ["user", "unit"] }).notNull(),
    targetId: uuid("target_id").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.serverId, t.kind, t.targetId] }),
    foreignKey({
      name: "mcp_server_audiences_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    check("mcp_server_audiences_kind_ck", sql`${t.kind} in ('user','unit')`),
  ],
);
export const workProjectProposals = appSchema.table(
  "work_project_proposals",
  {
    id: id(),
    organizationId: orgId(),
    requestedBy: uuid("requested_by").notNull(),
    agentId: uuid("agent_id").notNull(),
    eventId: uuid("event_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    payload: jsonb("payload").notNull(),
    approvalId: uuid("approval_id"),
    messageId: uuid("message_id"),
    creationId: uuid("creation_id"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("work_project_proposals_approval_uq").on(t.approvalId),
    index("work_project_proposals_owner_idx").on(t.organizationId, t.requestedBy, t.createdAt),
    check("work_project_proposals_size_ck", sql`pg_column_size(${t.payload}) <= 131072`),
  ],
);

/** ADR-0161: settings the owner's agent proposes to change. The payload is what the person reviews and what is applied. */
export const settingsProposals = appSchema.table(
  "settings_proposals",
  {
    id: id(),
    organizationId: orgId(),
    requestedBy: uuid("requested_by").notNull(),
    agentId: uuid("agent_id").notNull(),
    eventId: uuid("event_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    payload: jsonb("payload").notNull(),
    approvalId: uuid("approval_id"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("settings_proposals_approval_uq").on(t.approvalId),
    index("settings_proposals_owner_idx").on(t.organizationId, t.requestedBy, t.createdAt),
    check("settings_proposals_size_ck", sql`pg_column_size(${t.payload}) <= 131072`),
  ],
);

// ADR-0065. A review belongs to a person and one of their own agents. A run survives changes to
// preferences so a lost acknowledgement can never turn an old charge into permission to send again.
const growthOwner = () => ({
  organizationId: orgId(),
  ownerUserId: uuid("owner_user_id").notNull(),
  agentId: uuid("agent_id").notNull(),
});
const growthStatus = [
  "queued",
  "running",
  "completed",
  "skipped",
  "stale",
  "incomplete",
  "deferred",
  "refused",
] as const;
const growthPurpose = ["private", "style", "shared", "completion", "baseline", "candidate"] as const;
const growthReason = [
  "no_sources",
  "model_unavailable",
  "policy_changed",
  "quota",
  "consent_changed",
  "interrupted",
  "invalid_output",
  "source_changed",
  "access_lost",
  "limit",
  "expired",
  "no_examples",
  "conflict",
  "no_delivery",
  "unsafe",
  "deferred",
] as const;
const growthReasonColumn = () => text("reason", { enum: growthReason });
/** ADR-0115: `pool` = the organization's ChatGPT subscription pool (`GROWTH_POOL_MODEL`); the step keeps what ran. */
const growthModel = () =>
  jsonb("model").$type<{ backend: "org_key" | "mock" | "pool"; provider: string; modelId: string }>();
const growthHash = (name: string) => text(name);
const growthHashCheck = (name: string, col: AnyPgColumn) => check(name, sql`${col} ~ '^[0-9a-f]{64}$'`);
const growthReasonCheck = (name: string, col: AnyPgColumn) =>
  check(
    name,
    sql`${col} in (${sql.join(
      growthReason.map((reason) => sql.raw(`'${reason}'`)),
      sql`,`,
    )})`,
  );
const growthExpiry = () => ts("expires_at").notNull().default(sql`now() + interval '30 days'`);
const growthModelValid = (col: AnyPgColumn) =>
  sql`coalesce(jsonb_typeof(${col})='object' and ${col}->>'backend' in ('org_key','mock','pool') and char_length(${col}->>'provider') between 1 and 64 and char_length(${col}->>'modelId') between 1 and 256 and octet_length(${col}::text)<=1024 and (${col} - 'backend' - 'provider' - 'modelId')='{}'::jsonb,false)`;
export const memoryGrowthSettings = appSchema.table(
  "memory_growth_settings",
  {
    ...growthOwner(),
    revision: integer("revision").notNull().default(1),
    enabled: boolean("enabled").notNull().default(false),
    memory: boolean("memory").notNull().default(false),
    style: boolean("style").notNull().default(false),
    patterns: boolean("patterns").notNull().default(false),
    skills: boolean("skills").notNull().default(false),
    completions: boolean("completions").notNull().default(false),
    sharedScopeId: uuid("shared_scope_id"),
    model: growthModel(),
    allowMetered: boolean("allow_metered").notNull().default(false),
    timeZone: text("time_zone").notNull().default("UTC"),
    enrolledAt: ts("enrolled_at"),
    nextRun: ts("next_run"),
    reason: growthReasonColumn(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.ownerUserId, t.agentId] }),
    foreignKey({
      name: "growth_settings_agent_fk",
      columns: [t.organizationId, t.agentId, t.ownerUserId],
      foreignColumns: [agents.organizationId, agents.id, agents.ownerUserId],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_settings_member_fk",
      columns: [t.organizationId, t.ownerUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_settings_scope_fk",
      columns: [t.organizationId, t.sharedScopeId],
      foreignColumns: [memoryScopes.organizationId, memoryScopes.id],
    }).onDelete("cascade"),
    index("growth_settings_due_idx").on(t.nextRun, t.agentId).where(sql`enabled`),
    check("growth_settings_model_ck", sql`${t.model} is null or ${growthModelValid(t.model)}`),
    check(
      "growth_settings_consent_ck",
      sql`${t.revision}>0 and char_length(${t.timeZone}) between 1 and 100 and (not ${t.enabled} or
  (${t.model} is not null and ${t.enrolledAt} is not null and ${t.nextRun} is not null and
  (${t.model}->>'backend' in ('mock','pool') or ${t.allowMetered}) and (not ${t.completions} or ${t.skills})
  and (${t.memory} or ${t.style} or ${t.patterns} or ${t.skills} or ${t.sharedScopeId} is not null)))`,
    ),
    growthReasonCheck("growth_settings_reason_ck", t.reason),
  ],
);

export const memoryGrowthCompletions = appSchema.table(
  "memory_growth_completions",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    lastLocalSeq: bigint("last_local_seq", { mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("growth_completion_receipt_uq").on(t.organizationId, t.workSessionId, t.lastLocalSeq),
    foreignKey({
      name: "growth_completion_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    check("growth_completion_seq_ck", sql`${t.lastLocalSeq}>=0`),
  ],
);

export const memoryGrowthRuns = appSchema.table(
  "memory_growth_runs",
  {
    id: id(),
    ...growthOwner(),
    revision: integer("revision").notNull(),
    trigger: text("trigger", { enum: ["nightly", "completion"] }).notNull(),
    windowStart: ts("window_start"),
    windowEnd: ts("window_end"),
    workSessionId: uuid("work_session_id"),
    lastLocalSeq: bigint("last_local_seq", { mode: "number" }),
    state: text("state", { enum: growthStatus }).notNull().default("queued"),
    reason: growthReasonColumn(),
    skippedWindows: integer("skipped_windows").notNull().default(0),
    changes: jsonb("changes")
      .$type<
        Array<{
          fileId: string;
          version: number;
          budget?: { operations: number; retired: number; changed: number };
        }>
      >()
      .notNull()
      .default([]),
    sourceDigest: growthHash("source_digest"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    clearedAt: ts("cleared_at"),
  },
  (t) => [
    unique("growth_runs_owner_id_uq").on(t.organizationId, t.ownerUserId, t.agentId, t.id),
    foreignKey({
      name: "growth_runs_agent_fk",
      columns: [t.organizationId, t.agentId, t.ownerUserId],
      foreignColumns: [agents.organizationId, agents.id, agents.ownerUserId],
    }),
    foreignKey({
      name: "growth_runs_completion_fk",
      columns: [t.organizationId, t.workSessionId, t.lastLocalSeq],
      foreignColumns: [
        memoryGrowthCompletions.organizationId,
        memoryGrowthCompletions.workSessionId,
        memoryGrowthCompletions.lastLocalSeq,
      ],
    }).onDelete("cascade"),
    uniqueIndex("growth_runs_night_uq")
      .on(t.organizationId, t.ownerUserId, t.agentId, t.windowEnd)
      .where(sql`trigger='nightly'`),
    uniqueIndex("growth_runs_completion_uq")
      .on(t.organizationId, t.ownerUserId, t.workSessionId, t.lastLocalSeq)
      .where(sql`trigger='completion'`),
    index("growth_runs_owner_history_idx").on(t.organizationId, t.ownerUserId, t.agentId, t.createdAt, t.id),
    check(
      "growth_runs_source_ck",
      sql`(${t.trigger}='nightly' and ${t.windowStart} is not null and ${t.windowEnd} is not null and ${t.windowEnd}>${t.windowStart} and ${t.windowEnd}<=${t.windowStart}+interval '24 hours' and ${t.workSessionId} is null and ${t.lastLocalSeq} is null)
   or (${t.trigger}='completion' and ${t.windowStart} is null and ${t.windowEnd} is null and ${t.workSessionId} is not null and ${t.lastLocalSeq} is not null)`,
    ),
    check(
      "growth_runs_state_ck",
      sql`${t.state} in ('queued','running','completed','skipped','stale','incomplete','deferred','refused') and ${t.revision}>0 and ${t.skippedWindows}>=0 and jsonb_typeof(${t.changes})='array' and jsonb_array_length(${t.changes})<=32`,
    ),
    growthHashCheck("growth_runs_digest_ck", t.sourceDigest),
    growthReasonCheck("growth_runs_reason_ck", t.reason),
  ],
);

export const memoryGrowthSteps = appSchema.table(
  "memory_growth_steps",
  {
    id: id(),
    ...growthOwner(),
    runId: uuid("run_id").notNull(),
    purpose: text("purpose", { enum: growthPurpose }).notNull(),
    day: date("day", { mode: "string" }).notNull(),
    model: growthModel().notNull(),
    sourceDigest: growthHash("source_digest").notNull(),
    state: text("state", {
      enum: ["reserved", "dispatching", "accounted", "completed", "incomplete", "refused"],
    })
      .notNull()
      .default("reserved"),
    reason: growthReasonColumn(),
    usage: jsonb("usage").$type<{
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens?: number;
      reasoningTokens?: number;
      estimated: boolean;
    }>(),
    /**
     * ADR-0115: on a pool step, the subscription pool account the call ran on (after any failover) and the model the
     * pool chose, written with the measurement; an id, no foreign key, as on the usage record.
     */
    poolAccountId: uuid("pool_account_id"),
    poolModelId: text("pool_model_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("growth_step_run_purpose_uq").on(t.runId, t.purpose),
    unique("growth_step_owner_run_id_uq").on(t.organizationId, t.ownerUserId, t.agentId, t.runId, t.id),
    uniqueIndex("growth_step_daily_purpose_uq").on(t.organizationId, t.ownerUserId, t.day, t.purpose),
    foreignKey({
      name: "growth_step_run_fk",
      columns: [t.organizationId, t.ownerUserId, t.agentId, t.runId],
      foreignColumns: [
        memoryGrowthRuns.organizationId,
        memoryGrowthRuns.ownerUserId,
        memoryGrowthRuns.agentId,
        memoryGrowthRuns.id,
      ],
    }).onDelete("cascade"),
    check(
      "growth_step_shape_ck",
      sql`${t.purpose} in ('private','style','shared','completion','baseline','candidate') and ${t.state} in ('reserved','dispatching','accounted','completed','incomplete','refused') and ${growthModelValid(t.model)} and (${t.usage} is null or (jsonb_typeof(${t.usage})='object' and octet_length(${t.usage}::text)<=512 and (${t.usage}-'inputTokens'-'outputTokens'-'estimated'-'cachedInputTokens'-'reasoningTokens')='{}'::jsonb))`,
    ),
    check(
      "growth_step_pool_ck",
      sql`(${t.poolAccountId} is null) = (${t.poolModelId} is null) and (${t.poolAccountId} is null or (${t.model}->>'backend'='pool' and ${t.usage} is not null and char_length(${t.poolModelId}) between 1 and 256)) and (${t.model}->>'backend'<>'pool' or ${t.usage} is null or ${t.poolAccountId} is not null)`,
    ),
    growthHashCheck("growth_step_digest_ck", t.sourceDigest),
    growthReasonCheck("growth_step_reason_ck", t.reason),
  ],
);

/** Re-resolvable observations only. A normalized pattern is stored as a digest, never as text. */
export const memoryGrowthEvidence = appSchema.table(
  "memory_growth_evidence",
  {
    id: id(),
    ...growthOwner(),
    runId: uuid("run_id").notNull(),
    purpose: text("purpose", { enum: ["private", "shared", "style", "completion"] }).notNull(),
    messageId: uuid("message_id"),
    workPromptId: uuid("work_prompt_id"),
    revision: integer("revision").notNull(),
    scopeId: uuid("scope_id"),
    skillId: uuid("skill_id"),
    skillVersionId: uuid("skill_version_id"),
    signal: text("signal", { enum: ["correction", "instruction", "edit", "down"] }),
    reactionId: uuid("reaction_id"),
    reactedAt: ts("reacted_at"),
    sourceDigest: growthHash("source_digest").notNull(),
    patternKey: growthHash("pattern_key"),
    observedAt: ts("observed_at").notNull(),
    createdAt: createdAt(),
    expiresAt: growthExpiry(),
  },
  (t) => [
    foreignKey({
      name: "growth_evidence_run_fk",
      columns: [t.organizationId, t.ownerUserId, t.agentId, t.runId],
      foreignColumns: [
        memoryGrowthRuns.organizationId,
        memoryGrowthRuns.ownerUserId,
        memoryGrowthRuns.agentId,
        memoryGrowthRuns.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_evidence_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_evidence_reaction_fk",
      columns: [t.organizationId, t.reactionId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_evidence_prompt_fk",
      columns: [t.organizationId, t.workPromptId],
      foreignColumns: [workPrompts.organizationId, workPrompts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_evidence_scope_fk",
      columns: [t.organizationId, t.scopeId],
      foreignColumns: [memoryScopes.organizationId, memoryScopes.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_evidence_skill_fk",
      columns: [t.organizationId, t.skillId, t.skillVersionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.skillId, skillVersions.id],
    }).onDelete("cascade"),
    uniqueIndex("growth_evidence_source_uq").on(
      t.runId,
      t.purpose,
      sql`coalesce(${t.messageId},${t.workPromptId})`,
      sql`coalesce(${t.patternKey},'')`,
    ),
    index("growth_evidence_pattern_idx").on(
      t.organizationId,
      t.ownerUserId,
      t.agentId,
      t.patternKey,
      t.observedAt,
    ),
    check(
      "growth_evidence_shape_ck",
      sql`num_nonnulls(${t.messageId},${t.workPromptId})=1 and ${t.revision}>0 and ${t.expiresAt}>${t.createdAt} and ${t.purpose} in ('private','style','shared','completion')
 and ((${t.purpose}='shared')=(${t.scopeId} is not null)) and (${t.signal} is null or ${t.signal} in ('correction','instruction','edit','down'))
 and ((${t.skillId} is null)=(${t.skillVersionId} is null)) and ((${t.signal} is null)=(${t.skillId} is null))
 and ((${t.reactionId} is null)=(${t.reactedAt} is null)) and ((${t.signal} is not distinct from 'down')=(${t.reactionId} is not null))`,
    ),
    growthHashCheck("growth_evidence_digest_ck", t.sourceDigest),
    growthHashCheck("growth_evidence_pattern_ck", t.patternKey),
  ],
);

/** The personal proof remains behind owner RLS. A team decision only sees its authorized projection. */
export const memoryGrowthSuggestions = appSchema.table(
  "memory_growth_suggestions",
  {
    id: id(),
    ...growthOwner(),
    runId: uuid("run_id").notNull(),
    action: text("action", { enum: ["memory", "style", "skill", "automation", "improvement"] }).notNull(),
    scopeId: uuid("scope_id"),
    skillId: uuid("skill_id"),
    baseVersionId: uuid("base_version_id"),
    dedupeKey: growthHash("dedupe_key").notNull(),
    digest: growthHash("digest").notNull(),
    evidenceIds: uuid("evidence_ids").array().notNull(),
    observations: integer("observations").notNull().default(0),
    state: text("state", { enum: ["pending", "declined", "expired", "applied", "stale", "incomplete"] })
      .notNull()
      .default("pending"),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    approvalRequestId: uuid("approval_request_id"),
    createdAt: createdAt(),
    expiresAt: growthExpiry(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    unique("growth_suggestions_org_id_uq").on(t.organizationId, t.id),
    unique("growth_suggestions_owner_run_id_uq").on(
      t.organizationId,
      t.ownerUserId,
      t.agentId,
      t.runId,
      t.id,
    ),
    foreignKey({
      name: "growth_suggestions_run_fk",
      columns: [t.organizationId, t.ownerUserId, t.agentId, t.runId],
      foreignColumns: [
        memoryGrowthRuns.organizationId,
        memoryGrowthRuns.ownerUserId,
        memoryGrowthRuns.agentId,
        memoryGrowthRuns.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_suggestions_skill_fk",
      columns: [t.organizationId, t.skillId, t.baseVersionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.skillId, skillVersions.id],
    }),
    foreignKey({
      name: "growth_suggestions_scope_fk",
      columns: [t.organizationId, t.scopeId],
      foreignColumns: [memoryScopes.organizationId, memoryScopes.id],
    }),
    foreignKey({
      name: "growth_suggestions_approval_fk",
      columns: [t.organizationId, t.approvalRequestId],
      foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
    }),
    uniqueIndex("growth_suggestions_pending_uq")
      .on(t.organizationId, t.ownerUserId, t.agentId, t.action, t.dedupeKey)
      .where(sql`state='pending'`),
    uniqueIndex("growth_suggestions_approval_uq")
      .on(t.organizationId, t.approvalRequestId)
      .where(sql`approval_request_id is not null`),
    index("growth_suggestions_skill_idx").on(t.organizationId, t.skillId, t.createdAt),
    check(
      "growth_suggestions_shape_ck",
      sql`${t.action} in ('memory','style','skill','automation','improvement') and ${t.state} in ('pending','declined','expired','applied','stale','incomplete') and ${t.expiresAt}>${t.createdAt} and ${t.observations}>=0 and cardinality(${t.evidenceIds})<=300 and (${t.state}<>'pending' or cardinality(${t.evidenceIds})>0)
   and ((${t.action}='improvement')=(${t.skillId} is not null)) and ((${t.skillId} is null)=(${t.baseVersionId} is null))
   and (${t.action} not in ('skill','automation') or ${t.observations}>=3)
   and (${t.payload} is null or (jsonb_typeof(${t.payload})='object' and octet_length(${t.payload}::text)<=131072))`,
    ),
    growthHashCheck("growth_suggestions_key_ck", t.dedupeKey),
    growthHashCheck("growth_suggestions_digest_ck", t.digest),
  ],
);

export const skillGrowthExamples = appSchema.table(
  "skill_growth_examples",
  {
    organizationId: orgId(),
    skillId: uuid("skill_id").notNull(),
    authorUserId: uuid("author_user_id").notNull(),
    revision: integer("revision").notNull(),
    examples: jsonb("examples").$type<unknown[]>().notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.skillId] }),
    foreignKey({
      name: "growth_examples_skill_fk",
      columns: [t.organizationId, t.skillId],
      foreignColumns: [skills.organizationId, skills.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_examples_author_fk",
      columns: [t.organizationId, t.authorUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check(
      "growth_examples_shape_ck",
      sql`${t.revision}>0 and jsonb_typeof(${t.examples})='array' and jsonb_array_length(${t.examples})<=8 and octet_length(${t.examples}::text)<=65536`,
    ),
  ],
);

export const skillGrowthEvaluations = appSchema.table(
  "skill_growth_evaluations",
  {
    id: id(),
    ...growthOwner(),
    runId: uuid("run_id").notNull(),
    suggestionId: uuid("suggestion_id").notNull(),
    skillId: uuid("skill_id").notNull(),
    baseVersionId: uuid("base_version_id").notNull(),
    baseHash: growthHash("base_hash").notNull(),
    candidateHash: growthHash("candidate_hash").notNull(),
    exampleRevision: integer("example_revision").notNull(),
    exampleIds: uuid("example_ids").array().notNull(),
    model: growthModel().notNull(),
    baselineStepId: uuid("baseline_step_id"),
    candidateStepId: uuid("candidate_step_id"),
    scores: jsonb("scores").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("growth_eval_suggestion_uq").on(t.suggestionId),
    foreignKey({
      name: "growth_eval_suggestion_fk",
      columns: [t.organizationId, t.ownerUserId, t.agentId, t.runId, t.suggestionId],
      foreignColumns: [
        memoryGrowthSuggestions.organizationId,
        memoryGrowthSuggestions.ownerUserId,
        memoryGrowthSuggestions.agentId,
        memoryGrowthSuggestions.runId,
        memoryGrowthSuggestions.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "growth_eval_base_fk",
      columns: [t.organizationId, t.skillId, t.baseVersionId],
      foreignColumns: [skillVersions.organizationId, skillVersions.skillId, skillVersions.id],
    }),
    ...(
      [
        ["baseline", t.baselineStepId],
        ["candidate", t.candidateStepId],
      ] as const
    ).map(([arm, step]) =>
      foreignKey({
        name: `growth_eval_${arm}_step_fk`,
        columns: [t.organizationId, t.ownerUserId, t.agentId, t.runId, step],
        foreignColumns: [
          memoryGrowthSteps.organizationId,
          memoryGrowthSteps.ownerUserId,
          memoryGrowthSteps.agentId,
          memoryGrowthSteps.runId,
          memoryGrowthSteps.id,
        ],
      }),
    ),
    growthHashCheck("growth_eval_base_ck", t.baseHash),
    growthHashCheck("growth_eval_candidate_ck", t.candidateHash),
    check(
      "growth_eval_shape_ck",
      sql`${t.exampleRevision}>=0 and cardinality(${t.exampleIds})<=8 and ${growthModelValid(t.model)} and jsonb_typeof(${t.scores})='object' and octet_length(${t.scores}::text)<=8192 and (${t.scores}->>'status' in ('incomplete','no_examples','stale') or (${t.scores}->>'status'='complete' and ${t.baselineStepId} is not null and ${t.candidateStepId} is not null and ${t.baselineStepId}<>${t.candidateStepId}))`,
    ),
  ],
);

export const memorySpillLinks = appSchema.table(
  "memory_spill_links",
  {
    organizationId: orgId(),
    scopeId: uuid("scope_id").notNull(),
    rootFileId: uuid("root_file_id").notNull(),
    rootVersion: integer("root_version").notNull(),
    topicFileId: uuid("topic_file_id").notNull(),
    topicVersion: integer("topic_version").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.rootFileId, t.rootVersion] }),
    unique("memory_spill_topic_uq").on(t.organizationId, t.topicFileId),
    ...(
      [
        ["root", t.rootFileId, t.rootVersion],
        ["topic", t.topicFileId, t.topicVersion],
      ] as const
    ).flatMap(([kind, file, version]) => [
      foreignKey({
        name: `memory_spill_${kind}_fk`,
        columns: [t.organizationId, file, t.scopeId],
        foreignColumns: [memoryFiles.organizationId, memoryFiles.id, memoryFiles.scopeId],
      }).onDelete("cascade"),
      foreignKey({
        name: `memory_spill_${kind}_version_fk`,
        columns: [file, version],
        foreignColumns: [memoryFileRevisions.fileId, memoryFileRevisions.version],
      }).onDelete("cascade"),
    ]),
    check(
      "memory_spill_shape_ck",
      sql`${t.rootFileId}<>${t.topicFileId} and ${t.rootVersion}>0 and ${t.topicVersion}=1`,
    ),
  ],
);

// ADR-0072. Every edge includes the organization and source owner. A generation
// is allocated before delivery and survives cancellation even without a session.
const folderOwner = () => ({ organizationId: orgId(), ownerUserId: uuid("owner_user_id").notNull() });
const folderRoot = () => ({
  ...folderOwner(),
  folderId: uuid("folder_id").notNull(),
  originDeviceId: uuid("origin_device_id").notNull(),
});
const folderGenerationColumns = () => ({
  ...folderRoot(),
  preparationId: uuid("preparation_id").notNull(),
  generation: integer("generation").notNull(),
  serviceDeviceId: uuid("service_device_id").notNull(),
});

export const localFolders = appSchema.table(
  "local_folders",
  {
    id: id(),
    ...folderOwner(),
    deviceId: uuid("device_id").notNull(),
    alias: text("alias").notNull(),
    revision: integer("revision").notNull().default(1),
    nonce: uuid("nonce").notNull(),
    confirmedRevision: integer("confirmed_revision").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    foreignKey({
      name: "lf_member_fk",
      columns: [t.organizationId, t.ownerUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "lf_owner_device_fk",
      columns: [t.organizationId, t.ownerUserId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.ownerUserId, devices.id],
    }),
    unique("lf_root_uq").on(t.organizationId, t.ownerUserId, t.id, t.deviceId),
    unique("lf_nonce_uq").on(t.organizationId, t.nonce),
    check("lf_revision_ck", sql`revision >= 1 and confirmed_revision between 0 and revision`),
    check(
      "lf_alias_ck",
      sql`char_length(alias) between 1 and 64 and alias=btrim(alias) and position('/' in alias)=0 and position(chr(92) in alias)=0 and alias !~ '[[:cntrl:]]'`,
    ),
  ],
);
type FolderRootColumns = {
  organizationId: AnyPgColumn;
  ownerUserId: AnyPgColumn;
  folderId: AnyPgColumn;
  originDeviceId: AnyPgColumn;
};
function rootEdge(t: FolderRootColumns, name: string) {
  return foreignKey({
    name,
    columns: [t.organizationId, t.ownerUserId, t.folderId, t.originDeviceId],
    foreignColumns: [
      localFolders.organizationId,
      localFolders.ownerUserId,
      localFolders.id,
      localFolders.deviceId,
    ],
  });
}
export const localFolderGrants = appSchema.table(
  "local_folder_grants",
  {
    ...folderRoot(),
    agentId: uuid("agent_id").notNull(),
    rights: text("rights", { enum: ["list", "read", "search", "write"] })
      .array()
      .notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.folderId, t.agentId] }),
    rootEdge(t, "lf_grant_root_fk"),
    foreignKey({
      name: "lf_grant_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    check(
      "lf_grant_rights_ck",
      sql`array_ndims(rights)=1 and cardinality(rights) between 1 and 4 and rights <@ array['list','read','search','write']::text[] and array_position(rights,null) is null`,
    ),
  ],
);

// Bounded one-call material never goes into the device command log. Operations
// may lose their payload on expiry or revocation without losing the receipt.
export const localFolderOperations = appSchema.table(
  "local_folder_operations",
  {
    id: id(),
    ...folderRoot(),
    agentId: uuid("agent_id").notNull(),
    eventId: uuid("event_id").notNull(),
    revision: integer("revision").notNull(),
    nonce: uuid("nonce").notNull(),
    actionHash: text("action_hash").notNull(),
    kind: text("kind", { enum: ["read", "write", "review"] }).notNull(),
    approvalId: uuid("approval_id"),
    approvalHash: text("approval_hash"),
    state: text("state", { enum: ["queued", "claimed", "committing", "finished", "cancelled"] })
      .notNull()
      .default("queued"),
    body: jsonb("body").$type<unknown>(),
    result: jsonb("result").$type<unknown>(),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    completedAt: ts("completed_at"),
  },
  (t) => [
    rootEdge(t, "lf_operation_root_fk"),
    foreignKey({
      name: "lf_operation_bot_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "lf_operation_turn_fk",
      columns: [t.organizationId, t.agentId, t.ownerUserId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.agentId, agentTurns.userId, agentTurns.eventId],
    }).onDelete("cascade"),
    foreignKey({
      name: "lf_operation_approval_fk",
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
    }).onDelete("cascade"),
    unique("lf_operation_nonce_uq").on(t.organizationId, t.nonce),
    uniqueIndex("lf_write_approval_uq").on(t.organizationId, t.approvalId).where(sql`kind='write'`),
    index("lf_operation_pending_idx").on(t.organizationId, t.originDeviceId, t.state, t.expiresAt),
    check(
      "lf_operation_ck",
      sql`revision>=1 and kind in ('read','write','review') and state in ('queued','claimed','committing','finished','cancelled') and action_hash ~ '^[0-9a-f]{64}$' and (approval_hash is null or approval_hash ~ '^[0-9a-f]{64}$') and (kind='read' or (approval_id is not null and approval_hash is not null)) and octet_length(coalesce(body::text,''))<=262144 and octet_length(coalesce(result::text,''))<=524288`,
    ),
  ],
);

export const localFolderLeases = appSchema.table(
  "local_folder_leases",
  {
    ...folderGenerationColumns(),
    serviceOwnerId: uuid("service_owner_id").notNull(),
    startId: uuid("start_id").notNull(),
    revision: integer("revision").notNull(),
    runtime: text("runtime", { enum: ["codex", "claude-code"] }).notNull(),
    model: text("model").notNull(),
    baseline: text("baseline").notNull(),
    audienceHash: text("audience_hash"),
    intent: jsonb("intent").$type<unknown>(),
    phase: text("phase", { enum: ["preparing", "staged", "executing", "closing", "stopped", "released"] })
      .notNull()
      .default("preparing"),
    disposition: text("disposition", {
      enum: ["waiting", "pending", "empty", "applied", "discarded", "expired"],
    })
      .notNull()
      .default("waiting"),
    createdAt: createdAt(),
    frozenAt: ts("frozen_at"),
    dispatchedAt: ts("dispatched_at"),
    stageId: uuid("stage_id"),
    sessionId: uuid("session_id"),
    lastContactAt: ts("last_contact_at"),
    stopId: uuid("stop_id"),
    stopReason: text("stop_reason"),
    closingAt: ts("closing_at"),
    stoppedAt: ts("stopped_at"),
    handoffId: uuid("handoff_id"),
    discardedBy: uuid("discarded_by"),
    releaseId: uuid("release_id"),
    releasedAt: ts("released_at"),
    originReleasedAt: ts("origin_released_at"),
  },
  (t) => [
    primaryKey({ columns: [t.preparationId] }),
    rootEdge(t, "lf_lease_root_fk"),
    foreignKey({
      name: "lf_lease_service_fk",
      columns: [t.organizationId, t.serviceOwnerId, t.serviceDeviceId],
      foreignColumns: [devices.organizationId, devices.ownerUserId, devices.id],
    }),
    foreignKey({
      name: "lf_lease_session_fk",
      columns: [t.organizationId, t.sessionId, t.serviceDeviceId, t.ownerUserId, t.preparationId],
      foreignColumns: [
        workSessions.organizationId,
        workSessions.id,
        workSessions.deviceId,
        workSessions.createdBy,
        workSessions.folderPreparationId,
      ],
    }),
    unique("lf_lease_generation_uq").on(
      t.organizationId,
      t.ownerUserId,
      t.folderId,
      t.originDeviceId,
      t.serviceDeviceId,
      t.preparationId,
      t.generation,
    ),
    unique("lf_lease_start_uq").on(t.organizationId, t.ownerUserId, t.startId),
    unique("lf_lease_sequence_uq").on(t.organizationId, t.folderId, t.generation),
    unique("lf_lease_session_uq").on(t.organizationId, t.sessionId),
    uniqueIndex("lf_lease_active_uq").on(t.organizationId, t.folderId).where(sql`released_at is null`),
    index("lf_lease_service_idx").on(t.organizationId, t.serviceDeviceId, t.phase),
    check(
      "lf_lease_identity_ck",
      sql`generation>0 and revision>0 and service_device_id<>origin_device_id and baseline ~ '^[0-9a-f]{64}$' and runtime in ('claude-code','codex') and char_length(model) between 1 and 256 and octet_length(coalesce(intent::text,''))<=32768`,
    ),
    check(
      "lf_lease_phase_ck",
      sql`phase in ('preparing','staged','executing','closing','stopped','released') and disposition in ('waiting','pending','empty','applied','discarded','expired') and (phase='released')=(released_at is not null) and (released_at is null)=(release_id is null) and (phase<>'executing' or session_id is not null) and (phase not in ('preparing','staged') or session_id is null) and (phase not in ('staged','executing') or (stage_id is not null and dispatched_at is not null and frozen_at is not null)) and (phase not in ('closing','stopped') or stop_id is not null) and (phase<>'stopped' or stopped_at is not null) and (discarded_by is null or discarded_by=owner_user_id) and (released_at is null or (dispatched_at is null and session_id is null and disposition='discarded') or (stop_id is not null and stopped_at is not null and (handoff_id is not null or discarded_by is not null)))`,
    ),
  ],
);
type GenerationColumns = FolderRootColumns & {
  serviceDeviceId: AnyPgColumn;
  preparationId: AnyPgColumn;
  generation: AnyPgColumn;
};
function generationEdge(t: GenerationColumns, name: string) {
  const l = localFolderLeases;
  return foreignKey({
    name,
    columns: [
      t.organizationId,
      t.ownerUserId,
      t.folderId,
      t.originDeviceId,
      t.serviceDeviceId,
      t.preparationId,
      t.generation,
    ],
    foreignColumns: [
      l.organizationId,
      l.ownerUserId,
      l.folderId,
      l.originDeviceId,
      l.serviceDeviceId,
      l.preparationId,
      l.generation,
    ],
  });
}

export const localFolderProjects = appSchema.table(
  "local_folder_projects",
  {
    ...folderGenerationColumns(),
    projectId: uuid("project_id").notNull(),
    createdAt: createdAt(),
    retiredAt: ts("retired_at"),
  },
  (t) => [
    primaryKey({ columns: [t.preparationId] }),
    generationEdge(t, "lf_project_generation_fk"),
    foreignKey({
      name: "lf_reserved_project_fk",
      columns: [t.organizationId, t.projectId, t.serviceDeviceId, t.preparationId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId, projects.folderPreparationId],
    }),
    unique("lf_project_uq").on(t.organizationId, t.projectId),
  ],
);
export const localFolderTransfers = appSchema.table(
  "local_folder_transfers",
  {
    id: id(),
    ...folderGenerationColumns(),
    revision: integer("revision").notNull(),
    operationId: uuid("operation_id").notNull(),
    objectId: uuid("object_id").notNull(),
    purpose: text("purpose", { enum: ["snapshot", "result"] }).notNull(),
    direction: text("direction", { enum: ["upload", "download"] }).notNull(),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
    manifestSha256: text("manifest_sha256").notNull(),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    claimedAt: ts("claimed_at"),
    completedAt: ts("completed_at"),
    supersededAt: ts("superseded_at"),
    purgedAt: ts("purged_at"),
  },
  (t) => [
    generationEdge(t, "lf_transfer_generation_fk"),
    unique("lf_transfer_operation_uq").on(t.organizationId, t.operationId),
    uniqueIndex("lf_transfer_live_uq")
      .on(t.organizationId, t.preparationId, t.purpose, t.direction)
      .where(sql`superseded_at is null and completed_at is null and purged_at is null`),
    index("lf_transfer_expiry_idx").on(t.organizationId, t.expiresAt),
    check(
      "lf_transfer_ck",
      sql`revision>=1 and bytes between 1 and 25165824 and sha256 ~ '^[0-9a-f]{64}$' and manifest_sha256 ~ '^[0-9a-f]{64}$' and direction in ('upload','download') and purpose in ('snapshot','result') and (completed_at is null or claimed_at is not null)`,
    ),
  ],
);
export const localFolderResults = appSchema.table(
  "local_folder_results",
  {
    id: id(),
    ...folderGenerationColumns(),
    handoffId: uuid("handoff_id").notNull(),
    objectId: uuid("object_id"),
    sha256: text("sha256"),
    manifestSha256: text("manifest_sha256"),
    bytes: integer("bytes").notNull().default(0),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    decidedAt: ts("decided_at"),
    purgedAt: ts("purged_at"),
  },
  (t) => [
    generationEdge(t, "lf_result_generation_fk"),
    unique("lf_result_uq").on(t.preparationId),
    unique("lf_handoff_uq").on(t.organizationId, t.handoffId),
    index("lf_result_expiry_idx").on(t.organizationId, t.expiresAt),
    check(
      "lf_result_ck",
      sql`bytes between 0 and 25165824 and (bytes=0 and object_id is null and sha256 is null and manifest_sha256 is null or bytes>0 and object_id is not null and sha256 is not null and sha256 ~ '^[0-9a-f]{64}$' and manifest_sha256 is not null and manifest_sha256 ~ '^[0-9a-f]{64}$')`,
    ),
  ],
);
export const localFolderReceipts = appSchema.table(
  "local_folder_receipts",
  {
    id: id(),
    ...folderGenerationColumns(),
    sessionId: uuid("session_id"),
    kind: text("kind", {
      enum: ["frozen", "staged", "stopped", "handoff", "discard", "released", "applied", "cleanup"],
    }).notNull(),
    operationId: uuid("operation_id").notNull(),
    stopId: uuid("stop_id"),
    digest: text("digest").notNull(),
    outcomes: jsonb("outcomes").$type<unknown>(),
    createdAt: createdAt(),
  },
  (t) => [
    generationEdge(t, "lf_receipt_generation_fk"),
    unique("lf_receipt_operation_uq").on(t.organizationId, t.operationId, t.kind),
    uniqueIndex("lf_receipt_proof_uq")
      .on(t.organizationId, t.preparationId, t.kind)
      .where(sql`kind in ('stopped','handoff','released','discard','staged','frozen')`),
    check(
      "lf_receipt_ck",
      sql`kind in ('frozen','staged','stopped','handoff','discard','released','applied','cleanup') and (kind not in ('stopped','handoff') or stop_id is not null) and digest ~ '^[0-9a-f]{64}$' and octet_length(coalesce(outcomes::text,''))<=524288`,
    ),
  ],
);

// External messaging (ADR-0070). A link keeps its identity and suppression facts across reconnects.
// The account row serializes policy, contact, lease, budget and delivery decisions in that order.
export const messagingLinks = appSchema.table(
  "messaging_links",
  {
    id: id(),
    organizationId: orgId(),
    createdBy: uuid("created_by").notNull(),
    provider: text("provider", { enum: ["whatsapp", "telegram"] }).notNull(),
    /** Phase 34 (D-01): `personal` is a member's own WhatsApp, linked for their personal agent only. */
    mode: text("mode", { enum: ["public", "shared", "personal"] }).notNull(),
    /** Phase 34: the member a personal link belongs to (null for the org inbox). Set once, never changed. */
    ownerUserId: uuid("owner_user_id"),
    label: text("label").notNull(),
    fingerprint: text("fingerprint"),
    masked: text("masked"),
    claimed: boolean("claimed").notNull().default(false),
    status: text("status", {
      enum: ["setup", "pairing", "syncing", "connected", "paused", "attention", "disconnected"],
    })
      .notNull()
      .default("setup"),
    reason: text("reason"),
    verifiedAt: ts("verified_at"),
    enabled: boolean("enabled").notNull().default(false),
    automatic: boolean("automatic").notNull().default(false),
    drained: boolean("drained").notNull().default(false),
    revision: integer("revision").notNull().default(1),
    generation: integer("generation").notNull().default(1),
    epoch: integer("epoch").notNull().default(0),
    writer: uuid("writer"),
    leaseUntil: ts("lease_until"),
    keyRevision: integer("key_revision").notNull().default(0),
    retentionDays: smallint("retention_days"),
    retentionBy: uuid("retention_by"),
    retentionAt: ts("retention_at"),
    retentionRevision: integer("retention_revision"),
    riskBy: uuid("risk_by"),
    riskAt: ts("risk_at"),
    nextUpdate: bigint("next_update", { mode: "number" }),
    lastPoll: ts("last_poll"),
    lastUpdate: ts("last_update"),
    retryAt: ts("retry_at"),
    checkedAt: ts("checked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("messaging_links_org_id_uq").on(t.organizationId, t.id),
    unique("messaging_links_owner_ref").on(t.organizationId, t.id, t.ownerUserId),
    unique("messaging_link_history").on(t.organizationId, t.provider, t.fingerprint),
    uniqueIndex("messaging_active_identity").on(t.provider, t.fingerprint).where(sql`claimed`),
    index("messaging_recovery").on(t.checkedAt, t.leaseUntil, t.id),
    foreignKey({
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      columns: [t.organizationId, t.retentionBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      columns: [t.organizationId, t.riskBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "messaging_links_owner_fk",
      columns: [t.organizationId, t.ownerUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    // Phase 34: one personal link per member, reused across re-links of another number.
    uniqueIndex("messaging_personal_owner_uq")
      .on(t.organizationId, t.ownerUserId)
      .where(sql`mode = 'personal'`),
    check(
      "messaging_link_transport",
      sql`provider in ('whatsapp','telegram') and mode in ('shared','public','personal') and char_length(label) between 1 and 80`,
    ),
    check(
      "messaging_link_personal",
      sql`(mode = 'personal') = (owner_user_id is not null) and (mode <> 'personal' or provider = 'whatsapp')`,
    ),
    check(
      "messaging_link_status",
      sql`status in ('setup','pairing','syncing','connected','paused','attention','disconnected') and epoch >= 0 and generation > 0 and revision > 0 and key_revision >= 0 and (writer is null) = (lease_until is null)`,
    ),
    check(
      "messaging_retention",
      sql`(retention_days is null and retention_by is null and retention_at is null and retention_revision is null) or
 (retention_days is not null and retention_days between 1 and 30 and retention_at is not null and retention_by is not null and retention_revision is not null and retention_revision between 1 and revision)`,
    ),
    check(
      "messaging_active",
      sql`(not enabled or (claimed and retention_days is not null and (provider='telegram' or (risk_by is not null and risk_at is not null)))) and (not claimed or fingerprint is not null)`,
    ),
  ],
);

const messagingChild = () => ({ organizationId: orgId(), linkId: uuid("link_id").notNull() });
const messagingParent = (t: { organizationId: AnyPgColumn; linkId: AnyPgColumn }) =>
  foreignKey({
    columns: [t.organizationId, t.linkId],
    foreignColumns: [messagingLinks.organizationId, messagingLinks.id],
  }).onDelete("cascade");

export const messagingAcl = appSchema.table(
  "messaging_acl",
  {
    ...messagingChild(),
    userId: uuid("user_id").notNull(),
    operator: boolean("operator").notNull().default(false),
    dispatcher: boolean("dispatcher").notNull().default(false),
    inbox: boolean("inbox").notNull().default(false),
  },
  (t) => [
    messagingParent(t),
    primaryKey({ columns: [t.organizationId, t.linkId, t.userId] }),
    foreignKey({
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    check("messaging_acl_right", sql`operator or dispatcher or inbox`),
    index("messaging_acl_person").on(t.organizationId, t.userId),
  ],
);

export const messagingCredentials = appSchema.table(
  "messaging_credentials",
  {
    ...messagingChild(),
    generation: integer("generation").notNull(),
    kind: text("kind").notNull(),
    handle: text("handle").notNull(),
    secretId: uuid("secret_id").notNull(),
  },
  (t) => [
    messagingParent(t),
    primaryKey({ columns: [t.organizationId, t.linkId, t.generation, t.kind, t.handle] }),
    foreignKey({
      columns: [t.organizationId, t.secretId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }).onDelete("cascade"),
    unique("messaging_secret_ref").on(t.organizationId, t.secretId),
  ],
);
export const messagingKeyReceipts = appSchema.table(
  "messaging_key_receipts",
  {
    ...messagingChild(),
    generation: integer("generation").notNull(),
    operation: uuid("operation").notNull(),
    revision: integer("revision").notNull(),
    digest: text("digest").notNull(),
  },
  (t) => [
    messagingParent(t),
    primaryKey({ columns: [t.organizationId, t.linkId, t.generation, t.operation] }),
    unique("messaging_key_revision").on(t.organizationId, t.linkId, t.generation, t.revision),
  ],
);

// A new public revision gets a new immutable id. Consent is the only owner decision on that scope.
export const messagingProfiles = appSchema.table(
  "messaging_profiles",
  {
    ...messagingChild(),
    id: id(),
    agentId: uuid("agent_id").notNull(),
    ownerId: uuid("owner_id"),
    createdBy: uuid("created_by").notNull(),
    revision: integer("revision").notNull(),
    scope: jsonb("scope").notNull(),
    consent: text("consent", { enum: ["pending", "approved", "declined", "withdrawn"] }).notNull(),
    decisionAt: ts("decision_at"),
    supersededAt: ts("superseded_at"),
    createdAt: createdAt(),
  },
  (t) => [
    messagingParent(t),
    unique("messaging_profile_ref").on(t.organizationId, t.linkId, t.id),
    uniqueIndex("messaging_profile_active")
      .on(t.organizationId, t.linkId, t.agentId)
      .where(sql`superseded_at is null`),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check(
      "messaging_profile_consent",
      sql`consent in ('pending','approved','declined','withdrawn') and revision > 0 and jsonb_typeof(scope)='object'`,
    ),
  ],
);

// One canonical contact per thread. The destination is kept under its own address seal.
export const messagingThreads = appSchema.table(
  "messaging_threads",
  {
    ...messagingChild(),
    id: id(),
    peer: text("peer").notNull(),
    addressId: uuid("address_id"),
    profileId: uuid("profile_id"),
    route: text("route"),
    assignee: uuid("assignee"),
    revision: integer("revision").notNull().default(1),
    waiting: boolean("waiting").notNull().default(false),
    person: boolean("person").notNull().default(false),
    reason: text("reason"),
    suppressed: boolean("suppressed").notNull().default(false),
    stoppedAt: ts("stopped_at"),
    resumeAfter: ts("resume_after"),
    disputed: boolean("disputed").notNull().default(false),
    fresh: boolean("fresh").notNull().default(false),
    lastInboundAt: ts("last_inbound_at"),
    lastTakenAt: ts("last_taken_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    disclosureId: uuid("disclosure_id"),
    disclosed: boolean("disclosed").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    messagingParent(t),
    unique("messaging_peer").on(t.organizationId, t.linkId, t.peer),
    unique("messaging_thread_ref").on(t.organizationId, t.linkId, t.id),
    foreignKey({
      columns: [t.organizationId, t.addressId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.assignee],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.profileId],
      foreignColumns: [messagingProfiles.organizationId, messagingProfiles.linkId, messagingProfiles.id],
    }),
    index("messaging_queue").on(t.organizationId, t.linkId, t.updatedAt.desc(), t.id),
    index("messaging_assignee").on(t.organizationId, t.assignee, t.updatedAt.desc(), t.id),
    check(
      "messaging_suppression",
      sql`revision > 0 and (not suppressed or (stopped_at is not null and not fresh))`,
    ),
  ],
);
const messagingThreadChild = () => ({ ...messagingChild(), threadId: uuid("thread_id").notNull() });
const messagingThreadParent = (t: {
  organizationId: AnyPgColumn;
  linkId: AnyPgColumn;
  threadId: AnyPgColumn;
}) =>
  foreignKey({
    columns: [t.organizationId, t.linkId, t.threadId],
    foreignColumns: [messagingThreads.organizationId, messagingThreads.linkId, messagingThreads.id],
  }).onDelete("cascade");

export const messagingAliases = appSchema.table(
  "messaging_aliases",
  {
    ...messagingThreadChild(),
    handle: text("handle").notNull(),
  },
  (t) => [messagingThreadParent(t), primaryKey({ columns: [t.organizationId, t.linkId, t.handle] })],
);
export const messagingRoutes = appSchema.table(
  "messaging_routes",
  {
    ...messagingChild(),
    id: id(),
    kind: text("kind", { enum: ["pin", "owner", "keyword", "menu", "default"] }).notNull(),
    match: text("match").notNull(),
    priority: integer("priority").notNull(),
    threadId: uuid("thread_id"),
    userId: uuid("user_id"),
    profileId: uuid("profile_id").notNull(),
  },
  (t) => [
    messagingParent(t),
    unique("messaging_route_match").on(t.organizationId, t.linkId, t.kind, t.match),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.profileId],
      foreignColumns: [messagingProfiles.organizationId, messagingProfiles.linkId, messagingProfiles.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.threadId],
      foreignColumns: [messagingThreads.organizationId, messagingThreads.linkId, messagingThreads.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check(
      "messaging_rule",
      sql`kind in ('pin','owner','keyword','menu','default') and (kind <> 'default' or match = '') and (kind = 'owner') = (user_id is not null) and (kind in ('pin','owner')) = (thread_id is not null)`,
    ),
  ],
);
export const messagingReceipts = appSchema.table(
  "messaging_receipts",
  {
    ...messagingChild(),
    id: id(),
    threadId: uuid("thread_id"),
    providerKey: text("provider_key").notNull(),
    digest: text("digest").notNull(),
    disposition: text("disposition").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    messagingParent(t),
    unique("messaging_receipt_once").on(t.organizationId, t.linkId, t.providerKey),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.threadId],
      foreignColumns: [messagingThreads.organizationId, messagingThreads.linkId, messagingThreads.id],
    }),
  ],
);

export const messagingMessages = appSchema.table(
  "messaging_messages",
  {
    ...messagingThreadChild(),
    id: id(),
    direction: text("direction", { enum: ["in", "human", "automatic"] }).notNull(),
    body: text("body"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    messagingThreadParent(t),
    unique("messaging_message_ref").on(t.organizationId, t.linkId, t.threadId, t.id),
    check(
      "messaging_text",
      sql`direction in ('in','human','automatic') and (body is null or char_length(body) between 1 and 4096)`,
    ),
    index("messaging_transcript").on(t.organizationId, t.threadId, t.id),
    index("messaging_expiry").on(t.expiresAt).where(sql`body is not null`),
  ],
);
export const messagingCommands = appSchema.table(
  "messaging_commands",
  {
    ...messagingThreadChild(),
    commandId: uuid("command_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    digest: text("digest").notNull(),
    revision: integer("revision").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    messagingThreadParent(t),
    primaryKey({ columns: [t.organizationId, t.commandId] }),
    foreignKey({
      columns: [t.organizationId, t.actorId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
  ],
);

// Each generation is both the immutable admission and its external task. No user or chat principal.
export const messagingGenerations = appSchema.table(
  "messaging_generations",
  {
    ...messagingThreadChild(),
    id: id(),
    eventId: uuid("event_id").notNull().unique(),
    inputId: uuid("input_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    profileId: uuid("profile_id").notNull(),
    cellId: uuid("cell_id").notNull(),
    operationId: uuid("operation_id").unique(),
    credentialId: text("credential_id"),
    claimUntil: ts("claim_until"),
    stoppedAt: ts("stopped_at"),
    epoch: integer("epoch").notNull(),
    policyRevision: integer("policy_revision").notNull(),
    assignment: integer("assignment").notNull(),
    quote: jsonb("quote").notNull(),
    localDay: date("local_day").notNull(),
    botDay: date("bot_day").notNull(),
    maximum: bigint("maximum", { mode: "number" }).notNull(),
    state: text("state", { enum: ["reserved", "claimed", "attempted", "unknown", "settled", "released"] })
      .notNull()
      .default("reserved"),
    attemptedAt: ts("attempted_at"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    messagingThreadParent(t),
    unique("messaging_one_generation").on(t.organizationId, t.inputId),
    unique("messaging_generation_ref").on(t.organizationId, t.linkId, t.threadId, t.id),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.threadId, t.inputId],
      foreignColumns: [
        messagingMessages.organizationId,
        messagingMessages.linkId,
        messagingMessages.threadId,
        messagingMessages.id,
      ],
    }),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.profileId],
      foreignColumns: [messagingProfiles.organizationId, messagingProfiles.linkId, messagingProfiles.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    check(
      "messaging_reservation",
      sql`cell_id = organization_id and maximum between 0 and 9007199254740991 and state in ('reserved','claimed','attempted','unknown','settled','released') and ((state in ('attempted','unknown','settled')) = (attempted_at is not null))`,
    ),
    index("messaging_bot_day").on(t.organizationId, t.agentId, t.botDay, t.state),
    index("messaging_generation_pending").on(t.organizationId, t.linkId, t.state, t.expiresAt),
  ],
);
export const messagingDays = appSchema.table(
  "messaging_days",
  {
    ...messagingChild(),
    day: date("day").notNull(),
    threadId: uuid("thread_id"),
    admitted: integer("admitted").notNull().default(0),
    held: bigint("held", { mode: "number" }).notNull().default(0),
    spent: bigint("spent", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    messagingParent(t),
    unique("messaging_ledger_day").on(t.organizationId, t.linkId, t.day, t.threadId).nullsNotDistinct(),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.threadId],
      foreignColumns: [messagingThreads.organizationId, messagingThreads.linkId, messagingThreads.id],
    }),
    check(
      "messaging_totals",
      sql`admitted>=0 and held between 0 and 9007199254740991 and spent between 0 and 9007199254740991`,
    ),
  ],
);
export const messagingUsage = appSchema.table(
  "messaging_usage",
  {
    ...messagingThreadChild(),
    generationId: uuid("generation_id").notNull(),
    microEur: bigint("micro_eur", { mode: "number" }).notNull(),
    input: integer("input").notNull(),
    output: integer("output").notNull(),
    reasoning: integer("reasoning").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.generationId] }),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.threadId, t.generationId],
      foreignColumns: [
        messagingGenerations.organizationId,
        messagingGenerations.linkId,
        messagingGenerations.threadId,
        messagingGenerations.id,
      ],
    }),
    check("messaging_charges", sql`micro_eur>=0 and input>=0 and output>=0 and reasoning>=0`),
  ],
);

export const messagingOutbox = appSchema.table(
  "messaging_outbox",
  {
    ...messagingThreadChild(),
    id: id(),
    messageId: uuid("message_id").notNull(),
    generationId: uuid("generation_id"),
    humanId: uuid("human_id"),
    commandId: uuid("command_id"),
    assignment: integer("assignment").notNull(),
    policyRevision: integer("policy_revision").notNull(),
    epoch: integer("epoch").notNull(),
    digest: text("digest").notNull(),
    state: text("state", {
      enum: ["queued", "attempting", "submitted", "delivered", "failed", "unknown", "cancelled"],
    })
      .notNull()
      .default("queued"),
    attemptId: uuid("attempt_id").unique(),
    attempts: integer("attempts").notNull().default(0),
    retryAt: ts("retry_at"),
    attemptedAt: ts("attempted_at"),
    providerKey: text("provider_key"),
    acknowledgedAt: ts("acknowledged_at"),
    createdAt: createdAt(),
  },
  (t) => [
    messagingThreadParent(t),
    unique("messaging_reply_once").on(t.organizationId, t.messageId),
    unique("messaging_auto_once").on(t.organizationId, t.generationId),
    unique("messaging_human_once").on(t.organizationId, t.commandId),
    unique("messaging_send_receipt").on(t.organizationId, t.linkId, t.threadId, t.providerKey),
    foreignKey({
      columns: [t.organizationId, t.humanId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      columns: [t.organizationId, t.commandId],
      foreignColumns: [messagingCommands.organizationId, messagingCommands.commandId],
    }),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.threadId, t.messageId],
      foreignColumns: [
        messagingMessages.organizationId,
        messagingMessages.linkId,
        messagingMessages.threadId,
        messagingMessages.id,
      ],
    }),
    foreignKey({
      columns: [t.organizationId, t.linkId, t.threadId, t.generationId],
      foreignColumns: [
        messagingGenerations.organizationId,
        messagingGenerations.linkId,
        messagingGenerations.threadId,
        messagingGenerations.id,
      ],
    }),
    check(
      "messaging_sender",
      sql`(human_id is null) = (command_id is null) and (generation_id is null) <> (command_id is null)`,
    ),
    check(
      "messaging_outcome",
      sql`state in ('queued','attempting','submitted','delivered','failed','unknown','cancelled') and attempts >= 0 and (state not in ('submitted','delivered') or provider_key is not null)`,
    ),
    index("messaging_delivery_pending").on(t.organizationId, t.linkId, t.state, t.retryAt),
  ],
);

// Phase 34 (D-01, D-02, D-06). A member's own WhatsApp for their personal agent. Every personal table below is the
// owner's alone (post-migrate: tenant AND owner, strict). Chats keep an HMAC handle and a sealed address, never a
// phone number or a chat id in clear. Message text lives at most the member's retention.
export const messagingOrgSettings = appSchema.table(
  "messaging_org_settings",
  {
    organizationId: orgId().primaryKey(),
    /** The organization switch: members may link their own WhatsApp for their personal agent (off by default). */
    personalWhatsapp: boolean("personal_whatsapp").notNull().default(false),
    revision: integer("revision").notNull().default(1),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "messaging_org_settings_by_fk",
      columns: [t.organizationId, t.updatedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check("messaging_org_settings_revision_check", sql`${t.revision} > 0`),
  ],
);

const personalLink = (
  name: string,
  t: { organizationId: AnyPgColumn; linkId: AnyPgColumn; ownerUserId: AnyPgColumn },
) =>
  foreignKey({
    name,
    columns: [t.organizationId, t.linkId, t.ownerUserId],
    foreignColumns: [messagingLinks.organizationId, messagingLinks.id, messagingLinks.ownerUserId],
  }).onDelete("cascade");
const personalOwner = (name: string, t: { organizationId: AnyPgColumn; ownerUserId: AnyPgColumn }) =>
  foreignKey({
    name,
    columns: [t.organizationId, t.ownerUserId],
    foreignColumns: [orgMembers.organizationId, orgMembers.userId],
  }).onDelete("cascade");

export const messagingPersonal = appSchema.table(
  "messaging_personal",
  {
    ...messagingChild(),
    ownerUserId: uuid("owner_user_id").notNull(),
    scope: text("scope", { enum: ["all", "chosen", "none"] })
      .notNull()
      .default("chosen"),
    historyDays: smallint("history_days").notNull().default(14),
    retentionDays: smallint("retention_days").notNull().default(14),
    allowSend: boolean("allow_send").notNull().default(false),
    riskAcknowledgedAt: ts("risk_acknowledged_at"),
    /** "Que Alter proponga los de trabajo": the member asked the agent to propose work chats. */
    suggestRequested: boolean("suggest_requested").notNull().default(false),
    /** The chat ids (`messaging_personal_chats.id`) the agent proposed, until the member decides. */
    suggested: uuid("suggested").array(),
    lastSyncAt: ts("last_sync_at"),
    /**
     * Phase 34 review CR-03: when the sync sweep last picked this link (`app.messaging_personal_due` stamps it), and
     * how many picks in a row ended without a drained window. The sweep orders by the pick and backs off on failures,
     * so links that keep failing or are denied rotate to the back instead of starving everyone else.
     */
    syncAttemptAt: ts("sync_attempt_at"),
    syncFailures: smallint("sync_failures").notNull().default(0),
    /**
     * ADR-0201: incoming messages (direct or group, never the member's own phone) its workers could not decrypt and
     * the owner was not told yet, less those that decrypted later. A count, never which chat. Written once per sync
     * window (at its drain and its close) and lowered by the owner's answer that told it.
     */
    undecryptedUntold: integer("undecrypted_untold").notNull().default(0),
    historyState: text("history_state", { enum: ["idle", "pending", "done", "unavailable"] })
      .notNull()
      .default("idle"),
    revision: integer("revision").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.linkId] }),
    personalLink("messaging_personal_link_fk", t),
    personalOwner("messaging_personal_owner_fk", t),
    unique("messaging_personal_one_per_owner").on(t.organizationId, t.ownerUserId),
    check(
      "messaging_personal_window_check",
      sql`${t.scope} in ('all','chosen','none') and ${t.historyDays} between 1 and 30
        and ${t.retentionDays} between 1 and 30 and ${t.historyDays} <= ${t.retentionDays} and ${t.revision} > 0`,
    ),
    check(
      "messaging_personal_history_check",
      sql`${t.historyState} in ('idle','pending','done','unavailable')`,
    ),
    check(
      "messaging_personal_suggested_check",
      sql`${t.suggested} is null or cardinality(${t.suggested}) <= 500`,
    ),
    check("messaging_personal_sync_failures_check", sql`${t.syncFailures} between 0 and 100`),
    check("messaging_personal_undecrypted_check", sql`${t.undecryptedUntold} between 0 and 1000000`),
  ],
);

export const messagingPersonalChats = appSchema.table(
  "messaging_personal_chats",
  {
    id: id(),
    ...messagingChild(),
    ownerUserId: uuid("owner_user_id").notNull(),
    /** HMAC of the chat id (`opaque(core, "personal-chat", linkId, jid)`): lookups without the id in clear. */
    handle: text("handle").notNull(),
    /** The chat id, sealed (`kind: address`), needed to send and to fetch history. */
    addressId: uuid("address_id"),
    isGroup: boolean("is_group").notNull().default(false),
    name: text("name"),
    /**
     * Where `name` came from (34 security review, finding 1): the member's `contact` name (the only one that is the
     * member's own), a group's `subject` (set by any group member), or `push` (chosen by the other person). Null for a
     * chat without a name and for names stored before the column.
     */
    nameSource: text("name_source", { enum: ["contact", "subject", "push"] }),
    /**
     * The name the member knew before a group's subject changed it, until they send to the group with the change shown
     * (the send card's `name_changed` warning) or the subject changes back. Null otherwise.
     */
    previousName: text("previous_name"),
    allowed: boolean("allowed").notNull().default(false),
    allowedAt: ts("allowed_at"),
    lastAt: ts("last_at"),
    /**
     * ADR-0190: the chat's newest message key (id, own or not, time), sealed (`kind: anchor`), never its text. The phone
     * sends older messages of a chat only when asked from one of its messages, so a chat allowed later can get them.
     */
    anchorId: uuid("anchor_id"),
    createdAt: createdAt(),
  },
  (t) => [
    personalLink("messaging_personal_chats_link_fk", t),
    personalOwner("messaging_personal_chats_owner_fk", t),
    foreignKey({
      name: "messaging_personal_chats_address_fk",
      columns: [t.organizationId, t.addressId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }),
    foreignKey({
      name: "messaging_personal_chats_anchor_fk",
      columns: [t.organizationId, t.anchorId],
      foreignColumns: [secrets.organizationId, secrets.id],
    }),
    unique("messaging_personal_chat_handle").on(t.organizationId, t.linkId, t.handle),
    unique("messaging_personal_chat_ref").on(t.organizationId, t.id, t.ownerUserId),
    unique("messaging_personal_chat_link_ref").on(t.organizationId, t.linkId, t.id, t.ownerUserId),
    index("messaging_personal_chats_owner_idx").on(t.organizationId, t.ownerUserId, t.allowed),
    check(
      "messaging_personal_chat_check",
      sql`${t.handle} ~ '^[0-9a-f]{64}$' and (${t.name} is null or char_length(${t.name}) between 1 and 100)
        and (not ${t.allowed} or ${t.allowedAt} is not null)`,
    ),
    check(
      "messaging_personal_chat_name_source_check",
      // No tie to `name`: post-migrate's CR-04 clean-up may clear a name and leaves the source as it is.
      sql`${t.nameSource} is null or ${t.nameSource} in ('contact', 'subject', 'push')`,
    ),
    check(
      "messaging_personal_chat_previous_name_check",
      sql`${t.previousName} is null or char_length(${t.previousName}) between 1 and 100`,
    ),
  ],
);

export const messagingPersonalMessages = appSchema.table(
  "messaging_personal_messages",
  {
    id: id(),
    /** Read order for follow-up cursors. `search` (a STORED tsvector) is hand-written in the migration. */
    seq: bigint("seq", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    ...messagingChild(),
    chatId: uuid("chat_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    /** HMAC of the provider message id, unique per chat: history and live copies of one message are one row. */
    providerKey: text("provider_key").notNull(),
    fromMe: boolean("from_me").notNull(),
    senderName: text("sender_name"),
    /** HMAC of a group sender's id (never the id or a number): edits and deletes must come from the same author. */
    senderHandle: text("sender_handle"),
    kind: text("kind", { enum: ["text", "photo", "video", "file", "audio", "sticker", "other"] }).notNull(),
    body: text("body"),
    sentAt: ts("sent_at").notNull(),
    source: text("source", { enum: ["live", "offline", "history"] }).notNull(),
    expiresAt: ts("expires_at").notNull(),
    editedAt: ts("edited_at"),
    /** A tombstone: the sender deleted it for everyone. Hidden from every reader; a later copy cannot restore it. */
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "messaging_personal_messages_chat_fk",
      columns: [t.organizationId, t.linkId, t.chatId, t.ownerUserId],
      foreignColumns: [
        messagingPersonalChats.organizationId,
        messagingPersonalChats.linkId,
        messagingPersonalChats.id,
        messagingPersonalChats.ownerUserId,
      ],
    }).onDelete("cascade"),
    // A message is its provider id AND its author (WhatsApp ids are per sender): a tombstone or a copy from another
    // author never collides with the real message. NULLS NOT DISTINCT: one-to-one chats have no sender handle.
    unique("messaging_personal_message_once")
      .on(t.organizationId, t.chatId, t.providerKey, t.fromMe, t.senderHandle)
      .nullsNotDistinct(),
    index("messaging_personal_messages_read_idx").on(t.organizationId, t.ownerUserId, t.chatId, t.seq),
    // 34-01 security follow-up: `app.personal_sender` reconciles one author's rows across the link.
    index("messaging_personal_messages_sender_idx")
      .on(t.organizationId, t.linkId, t.senderHandle)
      .where(sql`sender_handle is not null`),
    index("messaging_personal_messages_expiry_idx").on(t.expiresAt).where(sql`body is not null`),
    check(
      "messaging_personal_message_check",
      sql`${t.providerKey} ~ '^[0-9a-f]{64}$' and ${t.kind} in ('text','photo','video','file','audio','sticker','other')
        and ${t.source} in ('live','offline','history')
        and (${t.body} is null or char_length(${t.body}) <= 4096)
        and (${t.senderName} is null or char_length(${t.senderName}) between 1 and 80)
        and (${t.senderHandle} is null or ${t.senderHandle} ~ '^[0-9a-f]{64}$')
        and (${t.revokedAt} is null or (${t.body} is null and ${t.senderName} is null))`,
    ),
  ],
);

export const messagingPersonalCursors = appSchema.table(
  "messaging_personal_cursors",
  {
    organizationId: orgId(),
    automationId: uuid("automation_id").notNull(),
    chatId: uuid("chat_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.automationId, t.chatId] }),
    foreignKey({
      name: "messaging_personal_cursors_automation_fk",
      columns: [t.organizationId, t.automationId],
      foreignColumns: [automations.organizationId, automations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "messaging_personal_cursors_chat_fk",
      columns: [t.organizationId, t.chatId, t.ownerUserId],
      foreignColumns: [
        messagingPersonalChats.organizationId,
        messagingPersonalChats.id,
        messagingPersonalChats.ownerUserId,
      ],
    }).onDelete("cascade"),
    check("messaging_personal_cursors_seq_check", sql`${t.lastSeq} >= 0`),
  ],
);

export const messagingPersonalDrafts = appSchema.table(
  "messaging_personal_drafts",
  {
    id: id(),
    ...messagingChild(),
    chatId: uuid("chat_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    /** The turn (`agent_turns.event_id`) that drafted it. */
    eventId: uuid("event_id").notNull(),
    state: text("state", {
      enum: ["pending", "queued", "attempting", "submitted", "unknown", "refused", "cancelled"],
    })
      .notNull()
      .default("pending"),
    /** The member changed the agent's text before approving it. */
    edited: boolean("edited").notNull().default(false),
    body: text("body"),
    /** sha256 of the canonical text the approval is bound to. */
    digest: text("digest").notNull(),
    tainted: boolean("tainted").notNull().default(false),
    /**
     * ADR-0189: drafted while sending was off, so approving it also turns sending on (the page's switch). Bound into
     * the approval hash; the card says so with the risk sentence, and the message that asked for it never approves it.
     */
    enableSend: boolean("enable_send").notNull().default(false),
    providerId: text("provider_id"),
    attemptId: uuid("attempt_id").unique(),
    attemptedAt: ts("attempted_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "messaging_personal_drafts_chat_fk",
      columns: [t.organizationId, t.linkId, t.chatId, t.ownerUserId],
      foreignColumns: [
        messagingPersonalChats.organizationId,
        messagingPersonalChats.linkId,
        messagingPersonalChats.id,
        messagingPersonalChats.ownerUserId,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "messaging_personal_drafts_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    index("messaging_personal_drafts_owner_idx").on(t.organizationId, t.ownerUserId, t.state),
    check(
      "messaging_personal_draft_check",
      sql`${t.state} in ('pending','queued','attempting','submitted','unknown','refused','cancelled')
        and ${t.digest} ~ '^[0-9a-f]{64}$' and (${t.body} is null or char_length(${t.body}) between 1 and 4096)
        and (${t.providerId} is null or ${t.providerId} ~ '^[0-9A-F]{32}$')`,
    ),
  ],
);

/**
 * 34-01 security follow-up: a group sender's phone id handle and the lid handle it maps to, per link, so an item that
 * carries only one of the two ids resolves to the same author before an insert, edit or delete. Both columns are
 * HMACs (`opaque(core, "personal-sender", linkId, jid)`), never an id or a number. Written only by the SECURITY
 * DEFINER `app.personal_sender`, which also moves the phone id's rows (tombstones included) to the lid.
 */
export const messagingPersonalAliases = appSchema.table(
  "messaging_personal_aliases",
  {
    ...messagingChild(),
    ownerUserId: uuid("owner_user_id").notNull(),
    aliasHandle: text("alias_handle").notNull(),
    canonicalHandle: text("canonical_handle").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.linkId, t.aliasHandle] }),
    personalLink("messaging_personal_aliases_link_fk", t),
    personalOwner("messaging_personal_aliases_owner_fk", t),
    check(
      "messaging_personal_alias_check",
      sql`${t.aliasHandle} ~ '^[0-9a-f]{64}$' and ${t.canonicalHandle} ~ '^[0-9a-f]{64}$'
        and ${t.aliasHandle} <> ${t.canonicalHandle}`,
    ),
  ],
);

// Phase 07.35 (ADR-0071). Tenant-composite foreign keys fence every authority-bearing reference.

/** A private consent is independent of a tool approval. Its continuation can be claimed only once. */
export const keyUseRequests = appSchema.table(
  "key_use_requests",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    vaultItemId: uuid("vault_item_id").notNull(),
    revision: integer("revision").notNull().default(1),
    agentId: uuid("agent_id").notNull(),
    eventId: uuid("event_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    taskId: uuid("task_id"),
    helperId: uuid("helper_id"),
    origin: text("origin").notNull(),
    operation: text("operation", {
      enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "mail"],
    }).notNull(),
    binding: text("binding").notNull(),
    actionHash: text("action_hash").notNull(),
    reusableScopes: text("reusable_scopes").array().notNull().default(sql`'{}'::text[]`),
    status: text("status", {
      enum: ["pending", "granted", "declined", "revoked", "expired", "consumed", "unknown"],
    })
      .notNull()
      .default("pending"),
    continuationId: uuid("continuation_id"),
    approvalId: uuid("approval_id"),
    actionRef: uuid("action_ref"),
    decidedAt: ts("decided_at"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "key_use_requests_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_use_requests_vault_item_fk",
      columns: [t.organizationId, t.vaultItemId, t.userId],
      foreignColumns: [vaultItems.organizationId, vaultItems.id, vaultItems.ownerUserId],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_use_requests_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_use_requests_event_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_use_requests_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_use_requests_task_fk",
      columns: [t.organizationId, t.taskId],
      foreignColumns: [botTasks.organizationId, botTasks.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_use_requests_approval_fk",
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_use_requests_action_ref_fk",
      columns: [t.organizationId, t.actionRef],
      foreignColumns: [toolCallApprovals.organizationId, toolCallApprovals.id],
    }).onDelete("cascade"),
    unique("key_use_requests_0_uq").on(t.organizationId, t.id, t.userId),
    uniqueIndex("key_use_requests_1_uq")
      .on(t.organizationId, t.userId, t.binding)
      .where(sql`status='pending'`),
    uniqueIndex("key_use_requests_2_uq")
      .on(t.organizationId, t.continuationId)
      .where(sql`continuation_id is not null`),
    index("key_use_requests_0_idx").on(t.organizationId, t.userId, t.createdAt, t.id),
    index("key_use_requests_1_idx").on(t.organizationId, t.vaultItemId, t.revision),
    index("key_use_requests_2_idx").on(t.organizationId, t.expiresAt),
    check("key_use_requests_revision_ck", sql`${t.revision}>0`),
    check("key_use_requests_binding_ck", sql`${t.binding} ~ '^[0-9a-f]{64}$'`),
    check("key_use_requests_action_hash_ck", sql`${t.actionHash} ~ '^[0-9a-f]{64}$'`),
    check("key_use_requests_origin_ck", sql`${t.origin} ~ '^https?://[^/@?#[:space:]]+$'`),
    check(
      "key_use_requests_scopes_ck",
      sql`cardinality(${t.reusableScopes})<=3 and ${t.reusableScopes} <@ array['task','hour','always']::text[]`,
    ),
    check(
      "key_use_requests_operation_ck",
      sql`${t.operation} in ('GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS','mail')`,
    ),
    check(
      "key_use_requests_status_ck",
      sql`${t.status} in ('pending','granted','declined','revoked','expired','consumed','unknown')`,
    ),
  ],
);

/** Owner consent, never a tool grant. All eligibility is re-evaluated before claim. */
export const keyUseGrants = appSchema.table(
  "key_use_grants",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    requestId: uuid("request_id").notNull(),
    binding: text("binding").notNull(),
    scope: text("scope", { enum: ["once", "task", "hour", "always"] }).notNull(),
    expiresAt: ts("expires_at"),
    revokedAt: ts("revoked_at"),
    consumedAt: ts("consumed_at"),
    claimId: uuid("claim_id"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "key_use_grants_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "key_use_grants_request_fk",
      columns: [t.organizationId, t.requestId, t.userId],
      foreignColumns: [keyUseRequests.organizationId, keyUseRequests.id, keyUseRequests.userId],
    }).onDelete("cascade"),
    unique("key_use_grants_0_uq").on(t.organizationId, t.requestId),
    uniqueIndex("key_use_grants_1_uq").on(t.organizationId, t.claimId).where(sql`claim_id is not null`),
    index("key_use_grants_0_idx").on(t.organizationId, t.userId, t.binding),
    index("key_use_grants_1_idx").on(t.organizationId, t.expiresAt),
    check("key_use_grants_binding_ck", sql`${t.binding} ~ '^[0-9a-f]{64}$'`),
    check("key_use_grants_hour_ck", sql`${t.scope}<>'hour' or ${t.expiresAt} is not null`),
    check(
      "key_use_grants_once_ck",
      sql`${t.consumedAt} is null or (${t.scope}='once' and ${t.claimId} is not null)`,
    ),
    check("key_use_grants_scope_ck", sql`${t.scope} in ('once','task','hour','always')`),
  ],
);

/** Append-only owner history. Opaque tombstone ids survive deletion without names, addresses or material. */
export const keyUseEvents = appSchema.table(
  "key_use_events",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    vaultItemId: uuid("vault_item_id").notNull(),
    revision: integer("revision").notNull().default(1),
    requestId: uuid("request_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    grantId: uuid("grant_id"),
    claimId: uuid("claim_id"),
    result: text("result", {
      enum: [
        "pending",
        "granted",
        "declined",
        "revoked",
        "expired",
        "claimed",
        "consumed",
        "unknown",
        "failed",
      ],
    }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "key_use_events_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    uniqueIndex("key_use_events_0_uq")
      .on(t.organizationId, t.claimId)
      .where(sql`result in ('consumed','unknown','failed')`),
    uniqueIndex("key_use_events_1_uq").on(t.organizationId, t.claimId).where(sql`result='claimed'`),
    index("key_use_events_0_idx").on(t.organizationId, t.userId, t.createdAt, t.id),
    index("key_use_events_1_idx").on(t.organizationId, t.requestId),
    check("key_use_events_revision_ck", sql`${t.revision}>0`),
    check(
      "key_use_events_result_claim_ck",
      sql`${t.result} not in ('claimed','consumed','unknown','failed') or ${t.claimId} is not null`,
    ),
    check(
      "key_use_events_result_ck",
      sql`${t.result} in ('pending','granted','declined','revoked','expired','claimed','consumed','unknown','failed')`,
    ),
  ],
);

/** Session-specific preview. Selection contains opaque row commitments only. */
export const keyImportReceipts = appSchema.table(
  "key_import_receipts",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    digest: text("digest").notNull(),
    selection: text("selection").array().notNull(),
    parserRevision: integer("parser_revision").notNull(),
    status: text("status", { enum: ["pending", "consumed", "cancelled", "expired"] })
      .notNull()
      .default("pending"),
    profileExpiresAt: ts("profile_expires_at").notNull().default(sql`now()+interval '30 days'`),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "key_import_receipts_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    uniqueIndex("key_import_receipts_0_uq")
      .on(t.organizationId, t.userId, t.sessionId)
      .where(sql`status='pending'`),
    index("key_import_receipts_0_idx").on(t.organizationId, t.expiresAt),
    check("key_import_receipts_digest_ck", sql`${t.digest} ~ '^[0-9a-f]{64}$'`),
    check(
      "key_import_receipts_bounds_ck",
      sql`${t.parserRevision}>0 and cardinality(${t.selection})<=500 and ${t.expiresAt}<=${t.createdAt}+interval '5 minutes'`,
    ),
    check("key_import_receipts_status_ck", sql`${t.status} in ('pending','consumed','cancelled','expired')`),
  ],
);

/** Exclusive private operation generation. A stale acknowledgement is never transferable. */
export const signinPrivateHolds = appSchema.table(
  "signin_private_holds",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    profileId: uuid("profile_id").notNull(),
    revision: integer("revision").notNull().default(1),
    requestId: uuid("request_id").notNull(),
    contextId: uuid("context_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    generation: uuid("generation").notNull().default(sql`uuidv7()`),
    state: text("state", {
      enum: [
        "reserving",
        "private",
        "verifying",
        "factor",
        "checking_factor",
        "mail",
        "checking_mail",
        "ready",
        "renewing",
        "returning",
        "closed",
        "failed",
      ],
    })
      .notNull()
      .default("reserving"),
    factorAt: ts("factor_at"),
    mailAt: ts("mail_at"),
    closedAt: ts("closed_at"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "signin_private_holds_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "signin_private_holds_profile_fk",
      columns: [t.organizationId, t.profileId],
      foreignColumns: [signinProfiles.organizationId, signinProfiles.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "signin_private_holds_request_fk",
      columns: [t.organizationId, t.requestId],
      foreignColumns: [browserSigninRequests.organizationId, browserSigninRequests.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "signin_private_holds_context_fk",
      columns: [t.organizationId, t.contextId],
      foreignColumns: [browserContexts.organizationId, browserContexts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "signin_private_holds_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    unique("signin_private_holds_0_uq").on(t.organizationId, t.id, t.userId),
    uniqueIndex("signin_private_holds_1_uq").on(t.organizationId, t.contextId).where(sql`closed_at is null`),
    unique("signin_private_holds_2_uq").on(t.organizationId, t.generation),
    index("signin_private_holds_0_idx").on(t.organizationId, t.profileId),
    index("signin_private_holds_1_idx").on(t.organizationId, t.expiresAt),
    check("signin_private_holds_revision_ck", sql`${t.revision}>0`),
    check(
      "signin_private_holds_state_ck",
      sql`${t.state} in ('reserving','private','verifying','factor','checking_factor','mail','checking_mail','ready','renewing','returning','closed','failed')`,
    ),
  ],
);

/** Durable suppression marker. No mailbox body, address, credential or challenge is retained. */
export const signinMailReceipts = appSchema.table(
  "signin_mail_receipts",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    mailboxId: uuid("mailbox_id").notNull(),
    generation: uuid("generation").notNull(),
    correlation: text("correlation").notNull(),
    receipt: text("receipt"),
    consumedAt: ts("consumed_at"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "signin_mail_receipts_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "signin_mail_receipts_mailbox_fk",
      columns: [t.organizationId, t.mailboxId],
      foreignColumns: [mailboxes.organizationId, mailboxes.id],
    }).onDelete("cascade"),
    unique("signin_mail_receipts_0_uq").on(t.organizationId, t.mailboxId, t.correlation),
    uniqueIndex("signin_mail_receipts_1_uq")
      .on(t.organizationId, t.mailboxId, t.receipt)
      .where(sql`receipt is not null`),
    unique("signin_mail_receipts_2_uq").on(t.organizationId, t.generation),
    index("signin_mail_receipts_0_idx").on(t.organizationId, t.expiresAt),
    check("signin_mail_receipts_correlation_ck", sql`${t.correlation} ~ '^[0-9a-f]{64}$'`),
    check("signin_mail_receipts_receipt_ck", sql`${t.receipt} ~ '^[0-9a-f]{64}$'`),
  ],
);

/** Append-only commitments to rule versions, including superseded rules. */
export const approvalPolicyRevisions = appSchema.table(
  "approval_policy_revisions",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    policyId: uuid("policy_id").notNull(),
    revision: integer("revision").notNull().default(1),
    commitment: text("commitment").notNull(),
    descriptorId: text("descriptor_id"),
    scopeUnitId: uuid("scope_unit_id"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "approval_policy_revisions_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_policy_revisions_scope_unit_fk",
      columns: [t.organizationId, t.scopeUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    unique("approval_policy_revisions_0_uq").on(t.organizationId, t.policyId, t.revision),
    check("approval_policy_revisions_commitment_ck", sql`${t.commitment} ~ '^[0-9a-f]{64}$'`),
    check("approval_policy_revisions_revision_ck", sql`${t.revision}>0`),
  ],
);

/** Immutable electorate and independent signed-in requester obligation on the same action. */
export const approvalReviewBindings = appSchema.table(
  "approval_review_bindings",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    approvalId: uuid("approval_id").notNull(),
    commitment: text("commitment").notNull(),
    eligibleIds: uuid("eligible_ids").array().notNull(),
    obligations: jsonb("obligations").notNull(),
    requesterRequired: boolean("requester_required").notNull().default(false),
    confirmedAt: ts("confirmed_at"),
    invalidatedAt: ts("invalidated_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "approval_review_bindings_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_review_bindings_approval_fk",
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
    }).onDelete("cascade"),
    unique("approval_review_bindings_0_uq").on(t.organizationId, t.approvalId),
    index("approval_review_bindings_0_idx").on(t.organizationId, t.userId),
    check("approval_review_bindings_commitment_ck", sql`${t.commitment} ~ '^[0-9a-f]{64}$'`),
    check(
      "approval_review_bindings_bounds_ck",
      sql`cardinality(${t.eligibleIds}) between 1 and 100 and not (${t.userId}=any(${t.eligibleIds})) and jsonb_typeof(${t.obligations})='array' and jsonb_array_length(${t.obligations})>0`,
    ),
  ],
);

/** A distinct current person gets one vote. The requester is never a voter. */
export const approvalVotes = appSchema.table(
  "approval_votes",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    approvalId: uuid("approval_id").notNull(),
    decision: text("decision", { enum: ["approve", "deny"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "approval_votes_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "approval_votes_approval_fk",
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvalReviewBindings.organizationId, approvalReviewBindings.approvalId],
    }).onDelete("cascade"),
    unique("approval_votes_0_uq").on(t.organizationId, t.approvalId, t.userId),
    index("approval_votes_0_idx").on(t.organizationId, t.userId, t.createdAt),
    check("approval_votes_decision_ck", sql`${t.decision} in ('approve','deny')`),
  ],
);

/** Versioned source dependencies of retained context. They never contain content or local paths. */
export const workspaceMcpSources = appSchema.table(
  "workspace_mcp_sources",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    sourceKind: text("source_kind", {
      enum: ["conversation", "message", "task", "memory", "file", "scope", "agent"],
    }).notNull(),
    sourceId: uuid("source_id").notNull(),
    sourceVersion: text("source_version").notNull(),
    parentId: uuid("parent_id"),
    sourceType: text("source_type"),
    tainted: boolean("tainted").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "workspace_mcp_sources_work_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    unique("workspace_mcp_sources_0_uq").on(
      t.organizationId,
      t.workSessionId,
      t.sourceKind,
      t.sourceId,
      t.sourceVersion,
    ),
    index("workspace_mcp_sources_0_idx").on(t.organizationId, t.sourceKind, t.sourceId),
    index("workspace_mcp_sources_1_idx").on(t.organizationId, t.parentId),
    check("workspace_mcp_sources_version_ck", sql`char_length(${t.sourceVersion}) between 1 and 128`),
    check(
      "workspace_mcp_sources_source_kind_ck",
      sql`${t.sourceKind} in ('conversation','message','task','memory','file','scope','agent')`,
    ),
  ],
);

/** Closed reader ceiling. A later audience change must not widen it. */
export const workspaceMcpAudience = appSchema.table(
  "workspace_mcp_audience",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    workSessionId: uuid("work_session_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "workspace_mcp_audience_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "workspace_mcp_audience_work_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    unique("workspace_mcp_audience_0_uq").on(t.organizationId, t.workSessionId, t.userId),
    index("workspace_mcp_audience_0_idx").on(t.organizationId, t.userId),
  ],
);

/** Opaque caller and invocation binding. Never a response cache. */
export const mcpCallReceipts = appSchema.table(
  "mcp_call_receipts",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    caller: text("caller").notNull(),
    invocationId: uuid("invocation_id").notNull(),
    digest: text("digest").notNull(),
    status: text("status", { enum: ["pending", "committed", "unknown"] })
      .notNull()
      .default("pending"),
    resultId: uuid("result_id"),
    workSessionId: uuid("work_session_id"),
    completedAt: ts("completed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "mcp_call_receipts_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "mcp_call_receipts_work_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    unique("mcp_call_receipts_0_uq").on(t.organizationId, t.caller, t.invocationId),
    index("mcp_call_receipts_0_idx").on(t.organizationId, t.userId, t.createdAt),
    check("mcp_call_receipts_caller_ck", sql`${t.caller} ~ '^[0-9a-f]{64}$'`),
    check("mcp_call_receipts_digest_ck", sql`${t.digest} ~ '^[0-9a-f]{64}$'`),
    check("mcp_call_receipts_status_ck", sql`${t.status} in ('pending','committed','unknown')`),
  ],
);

/** Deployment singleton. Access only through serialized, generation-fenced startup and validation functions. */
export const mcpInstallationState = appSchema.table(
  "mcp_installation_state",
  {
    id: id(),
    singleton: boolean("singleton").notNull().default(true),
    generation: integer("generation").notNull(),
    operatorGeneration: integer("operator_generation").notNull(),
    fingerprint: text("fingerprint").notNull(),
    enabled: boolean("enabled").notNull(),
    changedAt: ts("changed_at").notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("mcp_installation_state_0_uq").on(t.singleton),
    check("mcp_installation_state_fingerprint_ck", sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`),
    check(
      "mcp_installation_state_generation_ck",
      sql`${t.singleton} and ${t.generation}>0 and ${t.operatorGeneration}>=0`,
    ),
  ],
);

/**
 * Phase 07.41 (D-04, R-07; ADR-0115): the install's one copy of the public MCP registry. Global (no organization_id):
 * public data only, the latest acceptable remote per server name. Every request reads it (`registry_read` in
 * post-migrate); only the hourly tick writes it, through the SECURITY DEFINER `app.mcp_registry_apply`, which refuses
 * a tenant or user context. `url_variables` keeps the non-secret template inputs (`{name: {choices?, isRequired,
 * default?}}`; secret and file-path variables are dropped before apply) and `header_inputs` the header names only,
 * never a value. `signin_kind` caches the way in, checked lazily at connect time and stored afterwards through
 * `app.mcp_registry_set_signin_kind`, which updates the exact stored version and never inserts. Search reads
 * `search_text` through the pg_trgm GIN index created in post-migrate and skips `deprecated` rows.
 *
 * A registry removal is a tombstone, not a DELETE: `status = 'deleted'` keeps the name and `updated_at_registry` so an
 * older page can never bring the server back (only a strictly newer row restores it), and clears every other field
 * (`mcp_registry_servers_tombstone_ck`), so the remote columns are nullable for tombstones only. Every read filters
 * `status = 'active'` (search) or `status <> 'deleted'`; every live row has its version, type, URL and search text.
 */
export const mcpRegistryServers = appSchema.table(
  "mcp_registry_servers",
  {
    name: text("name").primaryKey(),
    version: text("version"),
    title: text("title"),
    description: text("description"),
    websiteUrl: text("website_url"),
    remoteType: text("remote_type"),
    remoteUrlTemplate: text("remote_url_template"),
    urlVariables: jsonb("url_variables").$type<Record<string, unknown>>().notNull().default({}),
    headerInputs: jsonb("header_inputs").$type<unknown[]>().notNull().default([]),
    status: text("status").notNull().default("active"),
    updatedAtRegistry: ts("updated_at_registry").notNull(),
    searchText: text("search_text"),
    signinKind: text("signin_kind").notNull().default("unknown"),
    signinCheckedAt: ts("signin_checked_at"),
    syncedAt: ts("synced_at").notNull().defaultNow(),
  },
  (t) => [
    check("mcp_registry_servers_name_ck", sql`char_length(${t.name}) between 1 and 200`),
    check("mcp_registry_servers_version_ck", sql`char_length(${t.version}) between 1 and 255`),
    check("mcp_registry_servers_title_ck", sql`char_length(${t.title}) <= 200`),
    check("mcp_registry_servers_description_ck", sql`char_length(${t.description}) <= 1000`),
    check(
      "mcp_registry_servers_website_url_ck",
      sql`char_length(${t.websiteUrl}) <= 2048 and ${t.websiteUrl} ~ '^https?://'`,
    ),
    check("mcp_registry_servers_remote_type_ck", sql`${t.remoteType} in ('streamable_http', 'sse')`),
    check(
      "mcp_registry_servers_remote_url_template_ck",
      sql`char_length(${t.remoteUrlTemplate}) <= 2048 and ${t.remoteUrlTemplate} ~ '^https?://'`,
    ),
    check(
      "mcp_registry_servers_url_variables_ck",
      sql`jsonb_typeof(${t.urlVariables}) = 'object' and octet_length(${t.urlVariables}::text) <= 16384
        and jsonb_array_length(jsonb_path_query_array(${t.urlVariables}, '$.keyvalue()')) <= 16
        and not jsonb_path_exists(${t.urlVariables}, 'strict $.keyvalue() ? (!(@.key like_regex "^[A-Za-z_][A-Za-z0-9_]{0,63}$"))')
        and not jsonb_path_exists(${t.urlVariables}, 'strict $.* ? (@.type() != "object")')
        and not jsonb_path_exists(${t.urlVariables}, 'lax $.* ? (!exists(@.isRequired) || @.isRequired.type() != "boolean" || (exists(@.default) && @.default.type() != "string") || (exists(@.choices) && (@.choices.type() != "array" || @.choices.size() > 20 || @.choices[*].type() != "string")) || exists(@.keyvalue() ? (@.key != "choices" && @.key != "isRequired" && @.key != "default")))')`,
    ),
    check(
      "mcp_registry_servers_header_inputs_ck",
      sql`jsonb_typeof(${t.headerInputs}) = 'array' and jsonb_array_length(${t.headerInputs}) <= 8
        and not jsonb_path_exists(${t.headerInputs}, 'strict $[*] ? (@.type() != "object")')
        and not jsonb_path_exists(${t.headerInputs}, 'lax $[*] ? (!exists(@.name) || !exists(@.isSecret) || @.name.type() != "string" || @.isSecret.type() != "boolean" || !(@.name like_regex "^[A-Za-z0-9-]{1,100}$") || exists(@.keyvalue() ? (@.key != "name" && @.key != "isSecret")))')`,
    ),
    check("mcp_registry_servers_status_ck", sql`${t.status} in ('active', 'deprecated', 'deleted')`),
    check(
      "mcp_registry_servers_tombstone_ck",
      sql`case when ${t.status} = 'deleted'
        then num_nonnulls(${t.version}, ${t.title}, ${t.description}, ${t.websiteUrl}, ${t.remoteType},
               ${t.remoteUrlTemplate}, ${t.searchText}, ${t.signinCheckedAt}) = 0
             and ${t.urlVariables} = '{}'::jsonb and ${t.headerInputs} = '[]'::jsonb and ${t.signinKind} = 'unknown'
        else num_nulls(${t.version}, ${t.remoteType}, ${t.remoteUrlTemplate}, ${t.searchText}) = 0 end`,
    ),
    check("mcp_registry_servers_search_text_ck", sql`char_length(${t.searchText}) between 1 and 600`),
    check(
      "mcp_registry_servers_signin_kind_ck",
      sql`${t.signinKind} in ('direct', 'company_app', 'key', 'unknown')`,
    ),
  ],
);

/**
 * Phase 07.41 (D-04): the registry sync's singleton. `checkpoint` advances only after the last page of a window;
 * `pending_since` / `pending_cursor` resume an unfinished window. Written only through the SECURITY DEFINER
 * `app.mcp_registry_checkpoint`, under the same no-tenant, no-user guard as the apply. The row is seeded in post-migrate.
 */
export const mcpRegistrySync = appSchema.table(
  "mcp_registry_sync",
  {
    id: smallint("id").primaryKey().default(1),
    checkpoint: ts("checkpoint"),
    pendingSince: ts("pending_since"),
    pendingCursor: text("pending_cursor"),
    lastOkAt: ts("last_ok_at"),
    lastErrorCode: text("last_error_code"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("mcp_registry_sync_singleton_ck", sql`${t.id} = 1`),
    check("mcp_registry_sync_pending_cursor_ck", sql`char_length(${t.pendingCursor}) between 1 and 512`),
    check("mcp_registry_sync_error_code_ck", sql`${t.lastErrorCode} ~ '^[a-z_]{1,40}$'`),
  ],
);

/** A registered client must be explicitly enabled by an active organization manager. */
export const mcpClientPolicies = appSchema.table(
  "mcp_client_policies",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    clientId: text("client_id").notNull(),
    revision: integer("revision").notNull().default(1),
    generation: integer("generation").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    scopes: text("scopes").array().notNull(),
    resourceIds: uuid("resource_ids").array().notNull(),
    resourceKinds: text("resource_kinds").array().notNull().default(sql`'{}'::text[]`),
    cutoff: ts("cutoff").notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "mcp_client_policies_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    unique("mcp_client_policies_0_uq").on(t.organizationId, t.id),
    unique("mcp_client_policies_1_uq").on(t.organizationId, t.clientId),
    check("mcp_client_policies_revision_ck", sql`${t.revision}>0`),
    check(
      "mcp_client_policies_valid_ck",
      sql`${t.generation}>0 and char_length(${t.clientId}) between 1 and 128 and cardinality(${t.scopes})<=10 and cardinality(${t.resourceIds})<=100 and cardinality(${t.resourceIds})=cardinality(${t.resourceKinds}) and array_position(${t.resourceKinds},null) is null and ${t.resourceKinds}<@array['conversation','agent','scope','saved','attachment','task']::text[]`,
    ),
  ],
);

/** A verified pseudonymous routing tuple identifies at most one active member across organizations. */
export const mcpSubjectLinks = appSchema.table(
  "mcp_subject_links",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    policyId: uuid("policy_id").notNull(),
    policyRevision: integer("policy_revision").notNull(),
    generation: integer("generation").notNull(),
    issuer: text("issuer").notNull(),
    subjectKey: text("subject_key").notNull(),
    resource: text("resource").notNull(),
    clientId: text("client_id").notNull(),
    cutoff: ts("cutoff").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "mcp_subject_links_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "mcp_subject_links_policy_fk",
      columns: [t.organizationId, t.policyId],
      foreignColumns: [mcpClientPolicies.organizationId, mcpClientPolicies.id],
    }).onDelete("cascade"),
    unique("mcp_subject_links_0_uq").on(t.organizationId, t.id, t.userId),
    uniqueIndex("mcp_subject_links_1_uq")
      .on(t.issuer, t.resource, t.subjectKey, t.clientId)
      .where(sql`revoked_at is null`),
    uniqueIndex("mcp_subject_links_2_uq")
      .on(t.organizationId, t.userId, t.policyId)
      .where(sql`revoked_at is null`),
    index("mcp_subject_links_0_idx").on(t.organizationId, t.policyId),
    check("mcp_subject_links_subject_key_ck", sql`${t.subjectKey} ~ '^[0-9a-f]{64}$'`),
    check(
      "mcp_subject_links_valid_ck",
      sql`${t.generation}>0 and ${t.policyRevision}>0 and ${t.issuer} like 'https://%' and ${t.resource} like 'https://%'`,
    ),
  ],
);

/** Explicit member ceiling, fenced by link, client revision and deployment generation. */
export const mcpUserConsents = appSchema.table(
  "mcp_user_consents",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    linkId: uuid("link_id").notNull(),
    revision: integer("revision").notNull().default(1),
    scopes: text("scopes").array().notNull(),
    resourceIds: uuid("resource_ids").array().notNull(),
    resourceKinds: text("resource_kinds").array().notNull().default(sql`'{}'::text[]`),
    cutoff: ts("cutoff").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "mcp_user_consents_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "mcp_user_consents_link_fk",
      columns: [t.organizationId, t.linkId, t.userId],
      foreignColumns: [mcpSubjectLinks.organizationId, mcpSubjectLinks.id, mcpSubjectLinks.userId],
    }).onDelete("cascade"),
    uniqueIndex("mcp_user_consents_0_uq").on(t.organizationId, t.linkId).where(sql`revoked_at is null`),
    index("mcp_user_consents_0_idx").on(t.organizationId, t.userId, t.createdAt),
    index("mcp_user_consents_1_idx").on(t.organizationId, t.expiresAt),
    check("mcp_user_consents_revision_ck", sql`${t.revision}>0`),
    check(
      "mcp_user_consents_bounds_ck",
      sql`cardinality(${t.scopes}) between 1 and 10 and cardinality(${t.resourceIds})<=100 and cardinality(${t.resourceIds})=cardinality(${t.resourceKinds}) and array_position(${t.resourceKinds},null) is null and ${t.resourceKinds}<@array['conversation','agent','scope','saved','attachment','task']::text[] and ${t.expiresAt}>${t.cutoff}`,
    ),
  ],
);

// ---------------------------------------------------------------- mini apps (ADR-0073)

// The app row serializes a release, audience edits, and the quota deltas of writes. The head
// references an immutable release by the complete tenant + app + id + generation tuple.
export const miniApps = appSchema.table(
  "mini_apps",
  {
    id: id(),
    organizationId: orgId(),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
    audienceRevision: integer("audience_revision").notNull().default(0),
    dataRevision: integer("data_revision").notNull().default(0),
  },
  (t) => [
    unique("mini_apps_org_uq").on(t.organizationId, t.id),
    foreignKey({
      name: "mini_apps_creator_fk",
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check("mini_apps_revisions_ck", sql`${t.audienceRevision}>=0 and ${t.dataRevision}>=0`),
  ],
);

const appKey = () => ({ organizationId: orgId(), appId: uuid("app_id").notNull() });
type AppKey = { organizationId: AnyPgColumn; appId: AnyPgColumn };
const appParent = (name: string, t: AppKey) =>
  foreignKey({
    name: "mini_app_" + name + "_app_fk",
    columns: [t.organizationId, t.appId],
    foreignColumns: [miniApps.organizationId, miniApps.id],
  }).onDelete("cascade");
const appMember = (name: string, t: AppKey, column: AnyPgColumn) =>
  foreignKey({
    name: "mini_app_" + name + "_member_fk",
    columns: [t.organizationId, column],
    foreignColumns: [orgMembers.organizationId, orgMembers.userId],
  });
const appHashCheck = (key: string, column: AnyPgColumn) =>
  check("mini_app_" + key + "_ck", sql`${column} ~ ${SHA256_HEX}`);

// A failed upload reserves no app. Its server-generated stage is bound to the intended app and author.
// A version's composite FK pins these exact bytes permanently. Stages never contain caller-selected keys.
export const miniAppStages = appSchema.table(
  "mini_app_stages",
  {
    ...appKey(),
    id: id(),
    authorId: uuid("author_id").notNull(),
    sourceHash: text("source_hash").notNull(),
    bytes: integer("bytes").notNull(),
    createdAt: createdAt(),
    deletingAt: ts("deleting_at"),
  },
  (t) => [
    appMember("stages", t, t.authorId),
    appHashCheck("stage_hash", t.sourceHash),
    unique("mini_app_stages_identity_uq").on(t.organizationId, t.appId, t.authorId, t.id, t.sourceHash),
    index("mini_app_stages_cleanup_idx").on(t.createdAt, t.id),
    check("mini_app_stages_size_ck", sql`${t.bytes} between 1 and 262144`),
  ],
);

export const miniAppVersions = appSchema.table(
  "mini_app_versions",
  {
    ...appKey(),
    id: id(),
    stageId: uuid("stage_id").notNull(),
    authorId: uuid("author_id").notNull(),
    createdAt: createdAt(),
    digest: text("digest").notNull(),
    sourceHash: text("source_hash").notNull(),
    schemaHash: text("schema_hash").notNull(),
    bindingHash: text("binding_hash").notNull(),
    manifest: jsonb("manifest").notNull(),
    view: jsonb("view").notNull(),
    bytes: integer("bytes").notNull(),
  },
  (t) => [
    appParent("versions", t),
    foreignKey({
      name: "mini_app_versions_stage_fk",
      columns: [t.organizationId, t.appId, t.authorId, t.stageId, t.sourceHash],
      foreignColumns: [
        miniAppStages.organizationId,
        miniAppStages.appId,
        miniAppStages.authorId,
        miniAppStages.id,
        miniAppStages.sourceHash,
      ],
    }),
    unique("mini_app_versions_stage_uq").on(t.stageId),
    unique("mini_app_versions_identity_uq").on(t.organizationId, t.appId, t.id),
    unique("mini_app_versions_digest_uq").on(t.organizationId, t.appId, t.digest),
    unique("mini_app_versions_author_uq").on(t.organizationId, t.appId, t.id, t.authorId),
    appHashCheck("version_digest", t.digest),
    appHashCheck("version_schema", t.schemaHash),
    appHashCheck("version_binding", t.bindingHash),
    check(
      "mini_app_versions_payload_ck",
      sql`${t.bytes} between 1 and 33554432 and jsonb_typeof(${t.manifest})='object' and jsonb_typeof(${t.view})='array'`,
    ),
  ],
);
const appVersion = (name: string, t: AppKey & { versionId: AnyPgColumn }) =>
  foreignKey({
    name: "mini_app_" + name + "_version_fk",
    columns: [t.organizationId, t.appId, t.versionId],
    foreignColumns: [miniAppVersions.organizationId, miniAppVersions.appId, miniAppVersions.id],
  });
const appApproval = (name: string, t: AppKey & { approvalId: AnyPgColumn }) =>
  foreignKey({
    name: "mini_app_" + name + "_approval_fk",
    columns: [t.organizationId, t.approvalId],
    foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
  });

export const miniAppReleases = appSchema.table(
  "mini_app_releases",
  {
    ...appKey(),
    id: id(),
    versionId: uuid("version_id").notNull(),
    generation: integer("generation").notNull(),
    approvalId: uuid("approval_id").notNull(),
    publishedBy: uuid("published_by").notNull(),
    bindings: jsonb("bindings").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    appVersion("releases", t),
    appApproval("releases", t),
    appMember("releases", t, t.publishedBy),
    unique("mini_app_releases_approval_uq").on(t.approvalId),
    unique("mini_app_releases_identity_uq").on(t.organizationId, t.appId, t.id),
    unique("mini_app_releases_generation_uq").on(t.organizationId, t.appId, t.generation),
    unique("mini_app_releases_version_uq").on(t.organizationId, t.appId, t.id, t.versionId),
    unique("mini_app_releases_head_uq").on(t.organizationId, t.appId, t.id, t.generation),
    check("mini_app_releases_generation_ck", sql`${t.generation}>0 and jsonb_typeof(${t.bindings})='object'`),
  ],
);
const appRelease = (name: string, t: AppKey, column: AnyPgColumn) =>
  foreignKey({
    name: "mini_app_" + name + "_release_fk",
    columns: [t.organizationId, t.appId, column],
    foreignColumns: [miniAppReleases.organizationId, miniAppReleases.appId, miniAppReleases.id],
  });

export const miniAppHeads = appSchema.table(
  "mini_app_heads",
  {
    ...appKey(),
    releaseId: uuid("release_id").notNull(),
    generation: integer("generation").notNull(),
    active: boolean("active").notNull().default(true),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.appId] }),
    foreignKey({
      name: "mini_app_heads_release_fk",
      columns: [t.organizationId, t.appId, t.releaseId, t.generation],
      foreignColumns: [
        miniAppReleases.organizationId,
        miniAppReleases.appId,
        miniAppReleases.id,
        miniAppReleases.generation,
      ],
    }),
  ],
);

export const miniAppDrafts = appSchema.table(
  "mini_app_drafts",
  {
    ...appKey(),
    versionId: uuid("version_id").primaryKey(),
    authorId: uuid("author_id").notNull(),
    requestId: uuid("request_id").notNull(),
    baseReleaseId: uuid("base_release_id"),
    agentId: uuid("agent_id"),
    eventId: uuid("event_id"),
    createdAt: createdAt(),
    state: text("state", { enum: ["private", "pending", "rejected", "published", "discarded"] })
      .notNull()
      .default("private"),
  },
  (t) => [
    foreignKey({
      name: "mini_app_drafts_author_fk",
      columns: [t.organizationId, t.appId, t.versionId, t.authorId],
      foreignColumns: [
        miniAppVersions.organizationId,
        miniAppVersions.appId,
        miniAppVersions.id,
        miniAppVersions.authorId,
      ],
    }),
    foreignKey({
      name: "mini_app_drafts_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    foreignKey({
      name: "mini_app_drafts_turn_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }),
    appRelease("drafts", t, t.baseReleaseId),
    unique("mini_app_drafts_request_uq").on(t.organizationId, t.authorId, t.requestId),
    index("mini_app_drafts_owner_idx").on(t.organizationId, t.authorId, t.createdAt),
    index("mini_app_drafts_agent_idx").on(t.organizationId, t.agentId, t.authorId, t.createdAt),
    check(
      "mini_app_drafts_state_ck",
      sql`${t.state} in ('private','pending','rejected','published','discarded') and (${t.agentId} is null)=(${t.eventId} is null)`,
    ),
  ],
);

// An impact preview becomes a review only through the platform approval registry. Counts and
// descriptors are retained without source rows. A public payload is in a separate, restricted table.
export const miniAppReviews = appSchema.table(
  "mini_app_reviews",
  {
    ...appKey(),
    id: id(),
    versionId: uuid("version_id").notNull(),
    requestedBy: uuid("requested_by").notNull(),
    baseReleaseId: uuid("base_release_id"),
    approvalId: uuid("approval_id"),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    kind: text("kind", { enum: ["publish", "migration", "recovery", "public"] }).notNull(),
    status: text("status", {
      enum: ["preview", "pending", "approved", "rejected", "withdrawn", "stale", "expired"],
    })
      .notNull()
      .default("preview"),
    request: jsonb("request").notNull(),
    impact: jsonb("impact").notNull(),
    bindings: jsonb("bindings").notNull().default({}),
    planHash: text("plan_hash").notNull(),
    policyHash: text("policy_hash").notNull(),
    dataRevision: integer("data_revision").notNull(),
    audienceRevision: integer("audience_revision").notNull(),
    reviewers: uuid("reviewers").array().notNull().default(sql`'{}'::uuid[]`),
  },
  (t) => [
    appVersion("reviews", t),
    appApproval("reviews", t),
    appMember("reviews", t, t.requestedBy),
    appRelease("reviews", t, t.baseReleaseId),
    unique("mini_app_reviews_identity_uq").on(t.organizationId, t.appId, t.id),
    unique("mini_app_reviews_approval_uq").on(t.approvalId),
    index("mini_app_reviews_status_idx").on(t.organizationId, t.appId, t.status, t.expiresAt),
    index("mini_app_reviews_version_idx").on(t.organizationId, t.versionId, t.status),
    appHashCheck("review_plan", t.planHash),
    appHashCheck("review_policy", t.policyHash),
    check(
      "mini_app_reviews_type_ck",
      sql`${t.kind} in ('publish','migration','recovery','public') and ${t.status} in ('preview','pending','approved','rejected','withdrawn','stale','expired')`,
    ),
    check(
      "mini_app_reviews_payload_ck",
      sql`${t.dataRevision}>=0 and ${t.audienceRevision}>=0 and jsonb_typeof(${t.request})='object' and jsonb_typeof(${t.impact})='object' and ${t.expiresAt}>${t.createdAt}`,
    ),
  ],
);

export const miniAppCollections = appSchema.table(
  "mini_app_collections",
  {
    ...appKey(),
    id: uuid("id").notNull(),
    source: text("source", { enum: ["documents", "board", "submissions"] }).notNull(),
    mode: text("mode", { enum: ["personal", "shared", "edit_own"] }).notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    appParent("collections", t),
    primaryKey({ columns: [t.organizationId, t.appId, t.id] }),
    check(
      "mini_app_collections_mode_ck",
      sql`${t.mode} in ('personal','shared','edit_own') and ${t.source} in ('documents','board','submissions')`,
    ),
  ],
);
const appCollection = (name: string, t: AppKey & { collectionId: AnyPgColumn }) =>
  foreignKey({
    name: "mini_app_" + name + "_collection_fk",
    columns: [t.organizationId, t.appId, t.collectionId],
    foreignColumns: [miniAppCollections.organizationId, miniAppCollections.appId, miniAppCollections.id],
  });

export const miniAppUsage = appSchema.table(
  "mini_app_usage",
  {
    ...appKey(),
    liveRows: integer("live_rows").notNull().default(0),
    liveBytes: integer("live_bytes").notNull().default(0),
    recoveryBytes: integer("recovery_bytes").notNull().default(0),
    versionBytes: integer("version_bytes").notNull().default(0),
    versions: integer("versions").notNull().default(0),
  },
  (t) => [
    appParent("usage", t),
    primaryKey({ columns: [t.organizationId, t.appId] }),
    check(
      "mini_app_usage_quota_ck",
      sql`${t.liveRows} between 0 and 1000 and ${t.liveBytes} between 0 and 8388608 and ${t.recoveryBytes} between 0 and 8388608 and ${t.versionBytes} between 0 and 33554432 and ${t.versions} between 0 and 50`,
    ),
  ],
);

export const miniAppDocuments = appSchema.table(
  "mini_app_documents",
  {
    ...appKey(),
    collectionId: uuid("collection_id").notNull(),
    id: id(),
    authorId: uuid("author_id").notNull(),
    body: jsonb("body").notNull(),
    bytes: integer("bytes").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    appCollection("documents", t),
    appMember("documents", t, t.authorId),
    index("mini_app_documents_page_idx").on(t.organizationId, t.appId, t.collectionId, t.id),
    index("mini_app_documents_owner_idx").on(t.organizationId, t.appId, t.collectionId, t.authorId, t.id),
    check(
      "mini_app_documents_row_ck",
      sql`${t.bytes} between 2 and 32768 and ${t.version}>0 and jsonb_typeof(${t.body})='object'`,
    ),
  ],
);

// Later deletes do not erase retained field values, and recovery never resurrects deleted records.
export const miniAppRetained = appSchema.table(
  "mini_app_retained",
  {
    ...appKey(),
    collectionId: uuid("collection_id").notNull(),
    rowId: uuid("row_id").notNull(),
    releaseId: uuid("release_id").notNull(),
    authorId: uuid("author_id").notNull(),
    before: jsonb("before").notNull(),
    after: jsonb("after").notNull(),
    bytes: integer("bytes").notNull(),
  },
  (t) => [
    appCollection("retained", t),
    appMember("retained", t, t.authorId),
    appRelease("retained", t, t.releaseId),
    primaryKey({ columns: [t.organizationId, t.appId, t.releaseId, t.collectionId, t.rowId] }),
    check(
      "mini_app_retained_bytes_ck",
      sql`${t.bytes} between 4 and 65536 and jsonb_typeof(${t.before})='object' and jsonb_typeof(${t.after})='object'`,
    ),
  ],
);

// Opening a shell confers no source privileges. Collection rights disappear with their grant.
export const miniAppGrants = appSchema.table(
  "mini_app_grants",
  {
    ...appKey(),
    id: id(),
    targetKind: text("target_kind", { enum: ["person", "team", "organization"] }).notNull(),
    targetId: uuid("target_id").notNull(),
    grantedBy: uuid("granted_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    appParent("grants", t),
    appMember("grants", t, t.grantedBy),
    unique("mini_app_grants_target_uq").on(t.organizationId, t.appId, t.targetKind, t.targetId),
    unique("mini_app_grants_identity_uq").on(t.organizationId, t.appId, t.id),
    index("mini_app_grants_listing_idx").on(t.organizationId, t.targetKind, t.targetId),
    check(
      "mini_app_grants_target_ck",
      sql`${t.targetKind} in ('person','team','organization') and (${t.targetKind}<>'organization' or ${t.targetId}=${t.organizationId})`,
    ),
  ],
);

export const miniAppRights = appSchema.table(
  "mini_app_rights",
  {
    ...appKey(),
    grantId: uuid("grant_id").notNull(),
    collectionId: uuid("collection_id").notNull(),
    canWrite: boolean("can_write").notNull(),
    canExport: boolean("can_export").notNull(),
    recipient: boolean("recipient").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.appId, t.grantId, t.collectionId] }),
    appCollection("rights", t),
    foreignKey({
      name: "mini_app_rights_grant_fk",
      columns: [t.organizationId, t.appId, t.grantId],
      foreignColumns: [miniAppGrants.organizationId, miniAppGrants.appId, miniAppGrants.id],
    }).onDelete("cascade"),
    check("mini_app_rights_recipient_ck", sql`not ${t.recipient} or not (${t.canWrite} or ${t.canExport})`),
  ],
);

export const miniAppMounts = appSchema.table(
  "mini_app_mounts",
  {
    ...appKey(),
    id: id(),
    releaseId: uuid("release_id").notNull(),
    userId: uuid("user_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    handleHash: text("handle_hash").notNull(),
    accessHash: text("access_hash").notNull(),
    audienceRevision: integer("audience_revision").notNull(),
    lastCall: integer("last_call").notNull().default(0),
    boardRights: jsonb("board_rights").notNull().default([]),
    subscriptions: jsonb("subscriptions").notNull().default([]),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    closedAt: ts("closed_at"),
  },
  (t) => [
    appRelease("mounts", t, t.releaseId),
    appMember("mounts", t, t.userId),
    unique("mini_app_mounts_handle_uq").on(t.handleHash),
    index("mini_app_mounts_live_idx")
      .on(t.organizationId, t.appId, t.expiresAt)
      .where(sql`closed_at is null`),
    index("mini_app_mounts_session_idx")
      .on(t.organizationId, t.sessionId, t.expiresAt)
      .where(sql`closed_at is null`),
    index("mini_app_mounts_cleanup_idx").on(t.expiresAt),
    appHashCheck("mount_handle", t.handleHash),
    appHashCheck("mount_access", t.accessHash),
    check(
      "mini_app_mounts_limits_ck",
      sql`${t.audienceRevision}>=0 and ${t.lastCall}>=0 and jsonb_typeof(${t.subscriptions})='array' and jsonb_array_length(${t.subscriptions})<=8 and jsonb_typeof(${t.boardRights})='array' and jsonb_array_length(${t.boardRights})<=8`,
    ),
  ],
);

export const miniAppReceipts = appSchema.table(
  "mini_app_receipts",
  {
    ...appKey(),
    releaseId: uuid("release_id").notNull(),
    collectionId: uuid("collection_id").notNull(),
    userId: uuid("user_id").notNull(),
    actorHash: text("actor_hash").notNull(),
    requestId: uuid("request_id").notNull(),
    operationHash: text("operation_hash").notNull(),
    rowId: uuid("row_id").notNull(),
    version: integer("version").notNull(),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    appRelease("receipts", t, t.releaseId),
    appMember("receipts", t, t.userId),
    appCollection("receipts", t),
    primaryKey({ columns: [t.organizationId, t.appId, t.actorHash, t.requestId] }),
    index("mini_app_receipts_expiry_idx").on(t.organizationId, t.appId, t.expiresAt),
    appHashCheck("receipt_actor", t.actorHash),
    appHashCheck("receipt_operation", t.operationHash),
    check(
      "mini_app_receipts_limits_ck",
      sql`${t.version}>0 and ${t.expiresAt}<=${t.createdAt}+interval '24 hours'`,
    ),
  ],
);

export const miniAppCursors = appSchema.table(
  "mini_app_cursors",
  {
    ...appKey(),
    releaseId: uuid("release_id").notNull(),
    collectionId: uuid("collection_id").notNull(),
    userId: uuid("user_id").notNull(),
    handleHash: text("handle_hash").primaryKey(),
    queryHash: text("query_hash").notNull(),
    lastRowId: uuid("last_row_id").notNull(),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    appRelease("cursors", t, t.releaseId),
    appMember("cursors", t, t.userId),
    appCollection("cursors", t),
    index("mini_app_cursors_expiry_idx").on(t.organizationId, t.appId, t.expiresAt),
    appHashCheck("cursor_handle", t.handleHash),
    appHashCheck("cursor_query", t.queryHash),
    check("mini_app_cursors_limits_ck", sql`${t.expiresAt}<=${t.createdAt}+interval '5 minutes'`),
  ],
);

// The deployment epoch advances on a policy transition, including a disable and re-enable.
export const miniAppPolicies = appSchema.table(
  "mini_app_policies",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    generation: integer("generation").notNull().default(1),
    policyHash: text("policy_hash").notNull(),
    enabled: boolean("enabled").notNull(),
  },
  (t) => [
    appHashCheck("installation_policy", t.policyHash),
    check("mini_app_policies_generation_ck", sql`${t.singleton} and ${t.generation}>0`),
  ],
);

export const miniAppSnapshots = appSchema.table(
  "mini_app_snapshots",
  {
    ...appKey(),
    reviewId: uuid("review_id").primaryKey(),
    releaseId: uuid("release_id").notNull(),
    collectionId: uuid("collection_id").notNull(),
    mode: text("mode", { enum: ["read", "submit"] }).notNull(),
    payload: jsonb("payload").notNull(),
    payloadHash: text("payload_hash").notNull(),
    installation: integer("installation").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    appCollection("snapshots", t),
    appRelease("snapshots", t, t.releaseId),
    foreignKey({
      name: "mini_app_snapshots_review_fk",
      columns: [t.organizationId, t.appId, t.reviewId],
      foreignColumns: [miniAppReviews.organizationId, miniAppReviews.appId, miniAppReviews.id],
    }),
    unique("mini_app_snapshots_identity_uq").on(
      t.organizationId,
      t.appId,
      t.reviewId,
      t.releaseId,
      t.collectionId,
      t.mode,
    ),
    appHashCheck("snapshot_payload", t.payloadHash),
    check(
      "mini_app_snapshots_shape_ck",
      sql`${t.mode} in ('read','submit') and ${t.installation}>0 and jsonb_typeof(${t.payload})='object' and octet_length(${t.payload}::text)<=2097152`,
    ),
  ],
);

export const miniAppLinks = appSchema.table(
  "mini_app_links",
  {
    ...appKey(),
    id: id(),
    reviewId: uuid("review_id").notNull(),
    releaseId: uuid("release_id").notNull(),
    collectionId: uuid("collection_id").notNull(),
    mode: text("mode", { enum: ["read", "submit"] }).notNull(),
    handleHash: text("handle_hash").notNull(),
    revision: integer("revision").notNull().default(1),
    activatedBy: uuid("activated_by").notNull(),
    accessHash: text("access_hash").notNull(),
    audienceRevision: integer("audience_revision").notNull(),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    appMember("links", t, t.activatedBy),
    foreignKey({
      name: "mini_app_links_snapshot_fk",
      columns: [t.organizationId, t.appId, t.reviewId, t.releaseId, t.collectionId, t.mode],
      foreignColumns: [
        miniAppSnapshots.organizationId,
        miniAppSnapshots.appId,
        miniAppSnapshots.reviewId,
        miniAppSnapshots.releaseId,
        miniAppSnapshots.collectionId,
        miniAppSnapshots.mode,
      ],
    }),
    unique("mini_app_links_identity_uq").on(t.organizationId, t.appId, t.id, t.collectionId, t.mode),
    unique("mini_app_links_handle_uq").on(t.handleHash),
    unique("mini_app_links_review_uq").on(t.reviewId),
    index("mini_app_links_active_idx")
      .on(t.organizationId, t.appId, t.expiresAt)
      .where(sql`revoked_at is null`),
    appHashCheck("link_handle", t.handleHash),
    appHashCheck("link_access", t.accessHash),
    check(
      "mini_app_links_window_ck",
      sql`${t.revision}>0 and ${t.audienceRevision}>=0 and ${t.expiresAt}>${t.createdAt} and ${t.expiresAt}<=${t.createdAt}+interval '7 days'`,
    ),
  ],
);

export const miniAppAttempts = appSchema.table(
  "mini_app_attempts",
  {
    ...appKey(),
    linkId: uuid("link_id").notNull(),
    collectionId: uuid("collection_id").notNull(),
    mode: text("mode").notNull().default("submit"),
    attemptHash: text("attempt_hash").primaryKey(),
    payloadHash: text("payload_hash"),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    submittedAt: ts("submitted_at"),
  },
  (t) => [
    foreignKey({
      name: "mini_app_attempts_link_fk",
      columns: [t.organizationId, t.appId, t.linkId, t.collectionId, t.mode],
      foreignColumns: [
        miniAppLinks.organizationId,
        miniAppLinks.appId,
        miniAppLinks.id,
        miniAppLinks.collectionId,
        miniAppLinks.mode,
      ],
    }),
    index("mini_app_attempts_live_idx").on(t.organizationId, t.appId, t.expiresAt),
    appHashCheck("attempt_handle", t.attemptHash),
    appHashCheck("attempt_payload", t.payloadHash),
    check(
      "mini_app_attempts_window_ck",
      sql`${t.mode}='submit' and ${t.expiresAt}<=${t.createdAt}+interval '24 hours' and (${t.payloadHash} is null)=(${t.submittedAt} is null)`,
    ),
  ],
);

export const miniAppSubmissions = appSchema.table(
  "mini_app_submissions",
  {
    ...appKey(),
    id: id(),
    linkId: uuid("link_id").notNull(),
    collectionId: uuid("collection_id").notNull(),
    mode: text("mode").notNull().default("submit"),
    attemptHash: text("attempt_hash").notNull(),
    body: jsonb("body").notNull(),
    bytes: integer("bytes").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "mini_app_submissions_link_fk",
      columns: [t.organizationId, t.appId, t.linkId, t.collectionId, t.mode],
      foreignColumns: [
        miniAppLinks.organizationId,
        miniAppLinks.appId,
        miniAppLinks.id,
        miniAppLinks.collectionId,
        miniAppLinks.mode,
      ],
    }),
    unique("mini_app_submissions_once_uq").on(t.attemptHash),
    index("mini_app_submissions_page_idx").on(t.organizationId, t.appId, t.collectionId, t.id),
    appHashCheck("submission_attempt", t.attemptHash),
    check(
      "mini_app_submissions_body_ck",
      sql`${t.mode}='submit' and ${t.bytes} between 2 and 32768 and jsonb_typeof(${t.body})='object'`,
    ),
  ],
);

export const miniAppCards = appSchema.table(
  "mini_app_cards",
  {
    ...appKey(),
    messageId: uuid("message_id").primaryKey(),
    versionId: uuid("version_id").notNull(),
    releaseId: uuid("release_id"),
    kind: text("kind", { enum: ["mini_app_draft", "mini_app"] }).notNull(),
  },
  (t) => [
    appVersion("cards", t),
    foreignKey({
      name: "mini_app_cards_release_fk",
      columns: [t.organizationId, t.appId, t.releaseId, t.versionId],
      foreignColumns: [
        miniAppReleases.organizationId,
        miniAppReleases.appId,
        miniAppReleases.id,
        miniAppReleases.versionId,
      ],
    }),
    foreignKey({
      name: "mini_app_cards_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    check(
      "mini_app_cards_kind_ck",
      sql`(${t.kind}='mini_app_draft' and ${t.releaseId} is null) or (${t.kind}='mini_app' and ${t.releaseId} is not null)`,
    ),
  ],
);

// ---------------------------------------------------------------- 07.38 · One-time delegated changes (ADR-0074)

/** One expiring pair. Neither requesting it nor confirming it creates any permission rules. */
export const delegatedMandates = appSchema.table(
  "delegated_mandates",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    requesterId: uuid("requester_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    operation: text("operation", { enum: ["create", "configure"] }).notNull(),
    unitId: uuid("unit_id"),
    targetId: uuid("target_id"),
    fields: text("fields").array().notNull(),
    sessionId: text("session_id").notNull(),
    status: text("status", { enum: ["requested", "active", "revoked", "declined", "expired"] })
      .notNull()
      .default("requested"),
    revision: integer("revision").notNull().default(1),
    policyRevision: integer("policy_revision").notNull(),
    authorityDigest: text("authority_digest"),
    confirmedBy: uuid("confirmed_by"),
    confirmedAt: ts("confirmed_at"),
    expiresAt: ts("expires_at").notNull(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    foreignKey({
      name: "delegated_mandates_requester_fk",
      columns: [t.organizationId, t.requesterId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_mandates_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_mandates_unit_fk",
      columns: [t.organizationId, t.unitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_mandates_target_fk",
      columns: [t.organizationId, t.targetId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_mandates_confirmed_by_fk",
      columns: [t.organizationId, t.confirmedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("delegated_mandates_org_id_uq").on(t.organizationId, t.id),
    unique("delegated_mandates_identity_uq").on(t.organizationId, t.id, t.requesterId, t.agentId),
    index("delegated_mandates_actor_idx").on(
      t.organizationId,
      t.requesterId,
      t.agentId,
      t.status,
      t.expiresAt,
    ),
    index("delegated_mandates_by_unit_idx").on(t.organizationId, t.unitId, t.status),
    index("delegated_mandates_by_target_idx").on(t.organizationId, t.targetId, t.status),
    check("delegated_mandates_operation_ck", sql`operation in ('create', 'configure')`),
    check(
      "delegated_mandates_status_ck",
      sql`status in ('requested', 'active', 'revoked', 'declined', 'expired')`,
    ),
    check("delegated_mandates_authority_sha_ck", sql`authority_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "delegated_mandates_scope_ck",
      sql`((operation = 'create' and target_id is null) or (operation = 'configure' and target_id is not null and target_id <> agent_id))
 and cardinality(fields) between 1 and 2 and fields <@ array['name','description']::text[] and array_position(fields,null) is null`,
    ),
    check(
      "delegated_mandates_term_ck",
      sql`revision > 0 and policy_revision > 0 and length(session_id) between 1 and 128 and expires_at > created_at and expires_at <= created_at + interval '30 days'`,
    ),
    check(
      "delegated_mandates_state_ck",
      sql`(confirmed_at is null) = (confirmed_by is null) and (authority_digest is null) = (confirmed_by is null)
 and (status <> 'active' or (confirmed_at >= created_at and confirmed_at < expires_at and confirmed_at is not null))
 and (status <> 'requested' or confirmed_at is null) and (status in ('revoked','declined','expired')) = (ended_at is not null)`,
    ),
  ],
);

/** A human session captured when a clean, direct owner turn is delivered. Missing lineage cannot authorize a proposal. */
export const delegatedTurns = appSchema.table(
  "delegated_turns",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    requesterId: uuid("requester_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    eventId: uuid("event_id").notNull(),
    messageId: uuid("message_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    sessionId: text("session_id").notNull(),
  },
  (t) => [
    foreignKey({
      name: "delegated_turns_requester_fk",
      columns: [t.organizationId, t.requesterId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_turns_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_turns_event_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_turns_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_turns_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("restrict"),
    unique("delegated_turns_org_id_uq").on(t.organizationId, t.id),
    unique("delegated_turns_event_uq").on(t.organizationId, t.eventId),
    unique("delegated_turns_scope_uq").on(
      t.organizationId,
      t.eventId,
      t.requesterId,
      t.agentId,
      t.conversationId,
    ),
    check("delegated_turns_session_ck", sql`length(session_id) between 1 and 128`),
  ],
);

/** A proposed creation owns a stable ID and temporarily reserves its reviewed username. */
export const delegatedTargets = appSchema.table(
  "delegated_targets",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    mandateId: uuid("mandate_id").notNull(),
    username: text("username").notNull(),
    expiresAt: ts("expires_at").notNull(),
    releasedAt: ts("released_at"),
  },
  (t) => [
    foreignKey({
      name: "delegated_targets_mandate_fk",
      columns: [t.organizationId, t.mandateId],
      foreignColumns: [delegatedMandates.organizationId, delegatedMandates.id],
    }).onDelete("restrict"),
    unique("delegated_targets_org_id_uq").on(t.organizationId, t.id),
    unique("delegated_targets_mandate_uq").on(t.organizationId, t.id, t.mandateId),
    uniqueIndex("delegated_targets_username_uq")
      .on(t.organizationId, t.username)
      .where(sql`released_at is null`),
    check(
      "delegated_targets_term_ck",
      sql`expires_at > created_at and expires_at <= created_at + interval '15 minutes' and length(username) between 1 and 64 and username = lower(username)`,
    ),
  ],
);

/** Only an immutable, bounded, reviewed change. The parent approval supplies the hash, signer and mandatory obligations. */
export const delegatedActions = appSchema.table(
  "delegated_actions",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    mandateId: uuid("mandate_id").notNull(),
    mandateRevision: integer("mandate_revision").notNull(),
    policyRevision: integer("policy_revision").notNull(),
    requesterId: uuid("requester_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    eventId: uuid("event_id").notNull(),
    sessionId: text("session_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    approvalId: uuid("approval_id").notNull(),
    targetId: uuid("target_id"),
    reservedId: uuid("reserved_id"),
    targetRevision: text("target_revision").notNull(),
    inputDigest: text("input_digest").notNull(),
    beforeDigest: text("before_digest").notNull(),
    authorityDigest: text("authority_digest").notNull(),
    review: jsonb("review").$type<Record<string, unknown>>().notNull(),
    expiresAt: ts("expires_at").notNull(),
    decidedBy: uuid("decided_by"),
    result: text("result", { enum: ["applied", "declined", "expired", "revoked", "failed"] }),
    settledAt: ts("settled_at"),
  },
  (t) => [
    foreignKey({
      name: "delegated_actions_mandate_binding_fk",
      columns: [t.organizationId, t.mandateId, t.requesterId, t.agentId],
      foreignColumns: [
        delegatedMandates.organizationId,
        delegatedMandates.id,
        delegatedMandates.requesterId,
        delegatedMandates.agentId,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_actions_event_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_actions_event_binding_fk",
      columns: [t.organizationId, t.eventId, t.requesterId, t.agentId, t.conversationId],
      foreignColumns: [
        delegatedTurns.organizationId,
        delegatedTurns.eventId,
        delegatedTurns.requesterId,
        delegatedTurns.agentId,
        delegatedTurns.conversationId,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_actions_approval_fk",
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_actions_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_actions_target_fk",
      columns: [t.organizationId, t.targetId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_actions_reserved_fk",
      columns: [t.organizationId, t.reservedId],
      foreignColumns: [delegatedTargets.organizationId, delegatedTargets.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_actions_reserved_binding_fk",
      columns: [t.organizationId, t.reservedId, t.mandateId],
      foreignColumns: [delegatedTargets.organizationId, delegatedTargets.id, delegatedTargets.mandateId],
    }).onDelete("restrict"),
    foreignKey({
      name: "delegated_actions_decided_by_fk",
      columns: [t.organizationId, t.decidedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("delegated_actions_org_id_uq").on(t.organizationId, t.id),
    unique("delegated_actions_event_uq").on(t.organizationId, t.eventId),
    unique("delegated_actions_approval_uq").on(t.organizationId, t.approvalId),
    unique("delegated_actions_target_uq").on(t.organizationId, t.reservedId),
    index("delegated_actions_rate_idx").on(t.organizationId, t.requesterId, t.agentId, t.createdAt),
    index("delegated_actions_pending_idx")
      .on(t.organizationId, t.mandateId, t.expiresAt)
      .where(sql`settled_at is null`),
    check("delegated_actions_input_sha_ck", sql`input_digest ~ '^[0-9a-f]{64}$'`),
    check("delegated_actions_before_sha_ck", sql`before_digest ~ '^[0-9a-f]{64}$'`),
    check("delegated_actions_authority_sha_ck", sql`authority_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "delegated_actions_result_ck",
      sql`result in ('applied', 'declined', 'expired', 'revoked', 'failed')`,
    ),
    check(
      "delegated_actions_target_ck",
      sql`num_nonnulls(target_id,reserved_id)=1 and target_id is distinct from agent_id and reserved_id is distinct from agent_id and
 length(target_revision) between 1 and 128 and mandate_revision>0 and policy_revision>0 and length(session_id) between 1 and 128 and
 jsonb_typeof(review)='object' and octet_length(review::text) <= 16384`,
    ),
    check(
      "delegated_actions_deadline_ck",
      sql`expires_at > created_at and expires_at <= created_at + interval '15 minutes'`,
    ),
    check(
      "delegated_actions_terminal_ck",
      sql`(result is null) = (settled_at is null) and (settled_at is null or settled_at >= created_at) and
 (result <> 'applied' or (decided_by is not null and settled_at < expires_at))`,
    ),
  ],
);

// ---------------------------------------------------------------- 07.38 · Discretionary review is separate from mandatory approval

/** A member selects the exact bot and record they want an administrator to consider.
 * An invitation can disclose that selection for one day. It cannot enable actions. */
export const adaptiveNominations = appSchema.table(
  "adaptive_nominations",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    requesterId: uuid("requester_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    installationId: uuid("installation_id").notNull(),
    recordId: integer("record_id").notNull(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    foreignKey({
      name: "adaptive_nominations_requester_fk",
      columns: [t.organizationId, t.requesterId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_nominations_actor_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_nominations_server_fk",
      columns: [t.organizationId, t.installationId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("restrict"),
    unique("adaptive_nominations_org_id_uq").on(t.organizationId, t.id),
    uniqueIndex("adaptive_nominations_current_uq")
      .on(t.organizationId, t.requesterId, t.agentId)
      .where(sql`ended_at is null`),
    index("adaptive_nominations_pending_idx").on(t.organizationId, t.createdAt).where(sql`ended_at is null`),
    check("adaptive_nominations_period_ck", sql`record_id>0 and (ended_at is null or ended_at>=created_at)`),
  ],
);

/** A stable lock and veto lineage, independent of the connector installation or policy version. */
export const adaptiveFamilies = appSchema.table(
  "adaptive_families",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    requesterId: uuid("requester_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    operation: text("operation").notNull().default("inventory_availability"),
    epoch: integer("epoch").notNull().default(1),
  },
  (t) => [
    foreignKey({
      name: "adaptive_families_requester_fk",
      columns: [t.organizationId, t.requesterId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_families_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("restrict"),
    unique("adaptive_families_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_families_scope_uq").on(t.organizationId, t.requesterId, t.agentId, t.operation),
    unique("adaptive_families_identity_uq").on(t.organizationId, t.id, t.requesterId, t.agentId),
    check("adaptive_families_binding_ck", sql`operation='inventory_availability' and epoch>0`),
  ],
);

/** Each version has an immutable read descriptor, exact record, explicit reviewer pool and its own evidence partition. */
export const adaptiveRules = appSchema.table(
  "adaptive_rules",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    familyId: uuid("family_id").notNull(),
    requesterId: uuid("requester_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    version: integer("version").notNull(),
    revision: integer("revision").notNull().default(1),
    installationId: uuid("installation_id").notNull(),
    recordId: integer("record_id").notNull(),
    endpointDigest: text("endpoint_digest").notNull(),
    schemaDigest: text("schema_digest").notNull(),
    accountDigest: text("account_digest").notNull(),
    authorityDigest: text("authority_digest").notNull(),
    reviewerDigest: text("reviewer_digest").notNull(),
    audienceDigest: text("audience_digest").notNull(),
    destinationDigest: text("destination_digest").notNull(),
    operationDigest: text("operation_digest").notNull(),
    partitionDigest: text("partition_digest").notNull(),
    disclosureDigest: text("disclosure_digest").notNull(),
    riskVersion: integer("risk_version").notNull().default(1),
    policyRevision: integer("policy_revision").notNull(),
    enrolledBy: uuid("enrolled_by").notNull(),
    ownerSessionId: text("owner_session_id"),
    enrolledAt: ts("enrolled_at"),
    endedAt: ts("ended_at"),
    suspendedAt: ts("suspended_at"),
  },
  (t) => [
    foreignKey({
      name: "adaptive_rules_family_binding_fk",
      columns: [t.organizationId, t.familyId, t.requesterId, t.agentId],
      foreignColumns: [
        adaptiveFamilies.organizationId,
        adaptiveFamilies.id,
        adaptiveFamilies.requesterId,
        adaptiveFamilies.agentId,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_rules_installation_fk",
      columns: [t.organizationId, t.installationId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_rules_enrolled_by_fk",
      columns: [t.organizationId, t.enrolledBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("adaptive_rules_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_rules_version_uq").on(t.organizationId, t.familyId, t.version),
    unique("adaptive_rules_parent_uq").on(t.organizationId, t.id, t.familyId),
    unique("adaptive_rules_binding_uq").on(t.organizationId, t.id, t.partitionDigest),
    index("adaptive_rules_lookup_idx").on(
      t.organizationId,
      t.requesterId,
      t.agentId,
      t.installationId,
      t.recordId,
    ),
    index("adaptive_rules_member_idx").on(t.organizationId, t.requesterId, t.endedAt),
    uniqueIndex("adaptive_rules_current_uq").on(t.organizationId, t.familyId).where(sql`ended_at is null`),
    check("adaptive_rules_endpoint_sha_ck", sql`endpoint_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_schema_sha_ck", sql`schema_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_account_sha_ck", sql`account_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_authority_sha_ck", sql`authority_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_reviewer_sha_ck", sql`reviewer_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_audience_sha_ck", sql`audience_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_destination_sha_ck", sql`destination_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_operation_sha_ck", sql`operation_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_partition_sha_ck", sql`partition_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_rules_disclosure_sha_ck", sql`disclosure_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "adaptive_rules_scope_ck",
      sql`record_id>0 and version>0 and revision>0 and risk_version>0 and policy_revision>0`,
    ),
    check(
      "adaptive_rules_term_ck",
      sql`(owner_session_id is null)=(enrolled_at is null) and length(owner_session_id) between 1 and 128
 or (owner_session_id is null and enrolled_at is null)`,
    ),
    check(
      "adaptive_rules_dates_ck",
      sql`(enrolled_at is null or enrolled_at >= created_at) and (ended_at is null or ended_at >= coalesce(enrolled_at,created_at))`,
    ),
  ],
);

/** Consent discloses one fixed pool of independent reviewers. Positions cap each version at eight. */
export const adaptiveReviewers = appSchema.table(
  "adaptive_reviewers",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ruleId: uuid("rule_id").notNull(),
    reviewerId: uuid("reviewer_id").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    foreignKey({
      name: "adaptive_reviewers_rule_fk",
      columns: [t.organizationId, t.ruleId],
      foreignColumns: [adaptiveRules.organizationId, adaptiveRules.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_reviewers_reviewer_fk",
      columns: [t.organizationId, t.reviewerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("adaptive_reviewers_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_reviewers_member_uq").on(t.organizationId, t.ruleId, t.reviewerId),
    unique("adaptive_reviewers_slot_uq").on(t.organizationId, t.ruleId, t.position),
    index("adaptive_reviewers_reviewer_idx").on(t.organizationId, t.reviewerId, t.ruleId),
    check("adaptive_reviewers_position_ck", sql`position between 1 and 8`),
  ],
);

/** Recorded before the prompt. One immutable occurrence, including exclusions and automatic checks. */
export const adaptivePredictions = appSchema.table(
  "adaptive_predictions",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ruleId: uuid("rule_id").notNull(),
    partitionDigest: text("partition_digest").notNull(),
    eventId: uuid("event_id").notNull(),
    approvalId: uuid("approval_id"),
    // A retained, closed review has an immutable receipt instead of a redeemable
    // approval. Live requests always keep the real FK. No app role may import receipts.
    retiredReviewDigest: text("retired_review_digest"),
    actionDigest: text("action_digest").notNull(),
    occurrenceDigest: text("occurrence_digest").notNull(),
    mode: text("mode", { enum: ["manual", "automatic"] }).notNull(),
    eligible: boolean("eligible").notNull(),
    reason: text("reason").notNull(),
  },
  (t) => [
    foreignKey({
      name: "adaptive_predictions_rule_fk",
      columns: [t.organizationId, t.ruleId],
      foreignColumns: [adaptiveRules.organizationId, adaptiveRules.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_predictions_rule_binding_fk",
      columns: [t.organizationId, t.ruleId, t.partitionDigest],
      foreignColumns: [adaptiveRules.organizationId, adaptiveRules.id, adaptiveRules.partitionDigest],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_predictions_event_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_predictions_approval_fk",
      columns: [t.organizationId, t.approvalId],
      foreignColumns: [approvalRequests.organizationId, approvalRequests.id],
    }).onDelete("restrict"),
    unique("adaptive_predictions_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_predictions_approval_uq").on(t.organizationId, t.approvalId),
    unique("adaptive_predictions_retired_uq").on(t.organizationId, t.retiredReviewDigest),
    unique("adaptive_predictions_occurrence_uq").on(t.organizationId, t.occurrenceDigest),
    unique("adaptive_predictions_parent_uq").on(t.organizationId, t.id, t.ruleId),
    index("adaptive_predictions_window_idx").on(t.organizationId, t.partitionDigest, t.createdAt, t.id),
    index("adaptive_predictions_by_rule_idx").on(t.organizationId, t.ruleId, t.createdAt, t.id),
    check("adaptive_predictions_partition_sha_ck", sql`partition_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_predictions_action_sha_ck", sql`action_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_predictions_occurrence_sha_ck", sql`occurrence_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "adaptive_predictions_review_ck",
      sql`(retired_review_digest is null or (approval_id is null and mode='manual' and eligible and retired_review_digest ~ '^[0-9a-f]{64}$'))`,
    ),
    check("adaptive_predictions_mode_ck", sql`mode in ('manual', 'automatic')`),
    check(
      "adaptive_predictions_origin_ck",
      sql`(mode='manual')=(approval_id is not null or retired_review_digest is not null) and (not eligible or mode='manual') and reason ~ '^[a-z_]{1,40}$'`,
    ),
  ],
);

/** A genuine discretionary decision is independent of both mandatory votes and the requester. */
export const adaptiveDecisions = appSchema.table(
  "adaptive_decisions",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    predictionId: uuid("prediction_id").notNull(),
    ruleId: uuid("rule_id").notNull(),
    reviewerId: uuid("reviewer_id").notNull(),
    decisionMs: bigint("decision_ms", { mode: "number" }).notNull(),
    actionDigest: text("action_digest").notNull(),
    outcome: text("outcome", { enum: ["approved", "denied"] }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "adaptive_decisions_prediction_binding_fk",
      columns: [t.organizationId, t.predictionId, t.ruleId],
      foreignColumns: [
        adaptivePredictions.organizationId,
        adaptivePredictions.id,
        adaptivePredictions.ruleId,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_decisions_rule_binding_fk",
      columns: [t.organizationId, t.ruleId, t.reviewerId],
      foreignColumns: [
        adaptiveReviewers.organizationId,
        adaptiveReviewers.ruleId,
        adaptiveReviewers.reviewerId,
      ],
    }).onDelete("restrict"),
    unique("adaptive_decisions_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_decisions_prediction_uq").on(t.organizationId, t.predictionId),
    check("adaptive_decisions_action_sha_ck", sql`action_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_decisions_outcome_ck", sql`outcome in ('approved', 'denied')`),
    check("adaptive_decisions_latency_ck", sql`decision_ms between 0 and 7776000000`),
  ],
);

/** A measured completion is independent of the prediction and of the review latency. */
export const adaptiveEffects = appSchema.table(
  "adaptive_effects",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    predictionId: uuid("prediction_id").notNull(),
    eventId: uuid("event_id").notNull(),
    actionDigest: text("action_digest").notNull(),
    result: text("result", { enum: ["succeeded", "failed", "unknown", "denied"] }).notNull(),
    executionId: uuid("execution_id"),
  },
  (t) => [
    foreignKey({
      name: "adaptive_effects_prediction_fk",
      columns: [t.organizationId, t.predictionId],
      foreignColumns: [adaptivePredictions.organizationId, adaptivePredictions.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_effects_event_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_effects_execution_fk",
      columns: [t.organizationId, t.executionId],
      foreignColumns: [agentToolCalls.organizationId, agentToolCalls.id],
    }).onDelete("restrict"),
    unique("adaptive_effects_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_effects_prediction_uq").on(t.organizationId, t.predictionId),
    unique("adaptive_effects_execution_uq").on(t.organizationId, t.executionId),
    check("adaptive_effects_action_sha_ck", sql`action_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_effects_result_ck", sql`result in ('succeeded', 'failed', 'unknown', 'denied')`),
    check("adaptive_effects_result_source_ck", sql`result<>'succeeded' or execution_id is not null`),
  ],
);

/** An incident remains a veto after a reaction is removed. */
export const adaptiveFeedback = appSchema.table(
  "adaptive_feedback",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    predictionId: uuid("prediction_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    kind: text("kind", { enum: ["undone", "reported", "feedback", "changed"] }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "adaptive_feedback_prediction_fk",
      columns: [t.organizationId, t.predictionId],
      foreignColumns: [adaptivePredictions.organizationId, adaptivePredictions.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_feedback_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("adaptive_feedback_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_feedback_incident_uq").on(t.organizationId, t.predictionId, t.kind),
    check("adaptive_feedback_kind_ck", sql`kind in ('undone', 'reported', 'feedback', 'changed')`),
  ],
);

/** Every incident survives new versions and replaced installations. Only a discretionary incident can be released. */
export const adaptiveHolds = appSchema.table(
  "adaptive_holds",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    familyId: uuid("family_id").notNull(),
    predictionId: uuid("prediction_id"),
    sourceDigest: text("source_digest").notNull(),
    epoch: integer("epoch").notNull(),
    reason: text("reason", {
      enum: [
        "changed",
        "excluded",
        "veto",
        "unresolved",
        "suspended",
        "reported",
        "failed",
        "denied",
        "timeout",
        "undone",
        "feedback",
        "expired",
      ],
    }).notNull(),
    releasable: boolean("releasable").notNull().default(false),
  },
  (t) => [
    foreignKey({
      name: "adaptive_holds_family_fk",
      columns: [t.organizationId, t.familyId],
      foreignColumns: [adaptiveFamilies.organizationId, adaptiveFamilies.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_holds_prediction_fk",
      columns: [t.organizationId, t.predictionId],
      foreignColumns: [adaptivePredictions.organizationId, adaptivePredictions.id],
    }).onDelete("restrict"),
    unique("adaptive_holds_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_holds_source_uq").on(t.organizationId, t.familyId, t.sourceDigest),
    index("adaptive_holds_lineage_idx").on(t.organizationId, t.familyId, t.createdAt, t.id),
    check("adaptive_holds_source_sha_ck", sql`source_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "adaptive_holds_reason_ck",
      sql`reason in ('changed', 'excluded', 'veto', 'unresolved', 'suspended', 'reported', 'failed', 'denied', 'timeout', 'undone', 'feedback', 'expired')`,
    ),
    check("adaptive_holds_epoch_ck", sql`epoch>0`),
  ],
);

/** A one-use activation preview commits an authenticated administrator to all evidence and outstanding incidents. */
export const adaptiveReviews = appSchema.table(
  "adaptive_reviews",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ruleId: uuid("rule_id").notNull(),
    adminId: uuid("admin_id").notNull(),
    sessionId: text("session_id").notNull(),
    epoch: integer("epoch").notNull(),
    revision: integer("revision").notNull(),
    evidenceDigest: text("evidence_digest").notNull(),
    commitment: text("commitment").notNull(),
    incidents: uuid("incidents").array().notNull(),
    expiresAt: ts("expires_at").notNull(),
    validUntil: ts("valid_until").notNull(),
    consumedAt: ts("consumed_at"),
  },
  (t) => [
    foreignKey({
      name: "adaptive_reviews_rule_fk",
      columns: [t.organizationId, t.ruleId],
      foreignColumns: [adaptiveRules.organizationId, adaptiveRules.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_reviews_admin_fk",
      columns: [t.organizationId, t.adminId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("adaptive_reviews_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_reviews_intent_uq").on(t.organizationId, t.id, t.ruleId, t.adminId),
    index("adaptive_reviews_pending_idx").on(t.organizationId, t.adminId, t.expiresAt),
    check("adaptive_reviews_evidence_sha_ck", sql`evidence_digest ~ '^[0-9a-f]{64}$'`),
    check("adaptive_reviews_commitment_ck", sql`commitment ~ '^[0-9a-f]{64}$'`),
    check(
      "adaptive_reviews_term_ck",
      sql`length(session_id) between 1 and 128 and epoch>0 and revision>0 and cardinality(incidents)<=100 and array_position(incidents,null) is null
 and expires_at>created_at and expires_at<=created_at+interval '5 minutes' and valid_until>expires_at and valid_until<=created_at+interval '30 days'
 and (consumed_at is null or consumed_at>=created_at and consumed_at<expires_at)`,
    ),
  ],
);

/** Only the named administrator can confirm a reviewed, bounded activation. */
export const adaptiveActivations = appSchema.table(
  "adaptive_activations",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    reviewId: uuid("review_id").notNull(),
    ruleId: uuid("rule_id").notNull(),
    familyId: uuid("family_id").notNull(),
    epoch: integer("epoch").notNull(),
    approvedBy: uuid("approved_by").notNull(),
    reason: text("reason", { enum: ["verified_history", "reviewed_incidents"] }).notNull(),
    expiresAt: ts("expires_at").notNull(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    foreignKey({
      name: "adaptive_activations_review_fk",
      columns: [t.organizationId, t.reviewId],
      foreignColumns: [adaptiveReviews.organizationId, adaptiveReviews.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_activations_review_binding_fk",
      columns: [t.organizationId, t.reviewId, t.ruleId, t.approvedBy],
      foreignColumns: [
        adaptiveReviews.organizationId,
        adaptiveReviews.id,
        adaptiveReviews.ruleId,
        adaptiveReviews.adminId,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_activations_rule_binding_fk",
      columns: [t.organizationId, t.ruleId, t.familyId],
      foreignColumns: [adaptiveRules.organizationId, adaptiveRules.id, adaptiveRules.familyId],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_activations_approved_by_fk",
      columns: [t.organizationId, t.approvedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("adaptive_activations_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_activations_review_uq").on(t.organizationId, t.reviewId),
    unique("adaptive_activations_parent_uq").on(t.organizationId, t.id, t.familyId),
    uniqueIndex("adaptive_activations_live_uq").on(t.organizationId, t.familyId).where(sql`ended_at is null`),
    index("adaptive_activations_due_idx").on(t.organizationId, t.expiresAt).where(sql`ended_at is null`),
    check("adaptive_activations_reason_ck", sql`reason in ('verified_history', 'reviewed_incidents')`),
    check(
      "adaptive_activations_term_ck",
      sql`epoch>0 and expires_at>created_at and expires_at<=created_at+interval '30 days' and (ended_at is null or ended_at>=created_at)`,
    ),
  ],
);

/** An append-only acknowledgment links a specific discretionary veto to one fresh activation. */
export const adaptiveReleases = appSchema.table(
  "adaptive_releases",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    holdId: uuid("hold_id").notNull(),
    activationId: uuid("activation_id").notNull(),
    acknowledgedBy: uuid("acknowledged_by").notNull(),
  },
  (t) => [
    foreignKey({
      name: "adaptive_releases_hold_fk",
      columns: [t.organizationId, t.holdId],
      foreignColumns: [adaptiveHolds.organizationId, adaptiveHolds.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_releases_activation_fk",
      columns: [t.organizationId, t.activationId],
      foreignColumns: [adaptiveActivations.organizationId, adaptiveActivations.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_releases_acknowledged_by_fk",
      columns: [t.organizationId, t.acknowledgedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("adaptive_releases_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_releases_release_uq").on(t.organizationId, t.holdId),
  ],
);

/** One outstanding automatic operation across all versions. Reserving is distinct from starting the external read. */
export const adaptiveClaims = appSchema.table(
  "adaptive_claims",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    familyId: uuid("family_id").notNull(),
    activationId: uuid("activation_id").notNull(),
    predictionId: uuid("prediction_id").notNull(),
    eventId: uuid("event_id").notNull(),
    executionId: uuid("execution_id").notNull(),
    epoch: integer("epoch").notNull(),
    expiresAt: ts("expires_at").notNull(),
    startedAt: ts("started_at"),
    settledAt: ts("settled_at"),
    result: text("result", { enum: ["succeeded", "failed", "unknown", "denied", "timeout", "revoked"] }),
  },
  (t) => [
    foreignKey({
      name: "adaptive_claims_family_fk",
      columns: [t.organizationId, t.familyId],
      foreignColumns: [adaptiveFamilies.organizationId, adaptiveFamilies.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_claims_activation_fk",
      columns: [t.organizationId, t.activationId],
      foreignColumns: [adaptiveActivations.organizationId, adaptiveActivations.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_claims_activation_binding_fk",
      columns: [t.organizationId, t.activationId, t.familyId],
      foreignColumns: [
        adaptiveActivations.organizationId,
        adaptiveActivations.id,
        adaptiveActivations.familyId,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_claims_prediction_fk",
      columns: [t.organizationId, t.predictionId],
      foreignColumns: [adaptivePredictions.organizationId, adaptivePredictions.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_claims_event_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [agentTurns.organizationId, agentTurns.eventId],
    }).onDelete("restrict"),
    foreignKey({
      name: "adaptive_claims_execution_fk",
      columns: [t.organizationId, t.executionId],
      foreignColumns: [agentToolCalls.organizationId, agentToolCalls.id],
    }).onDelete("restrict"),
    unique("adaptive_claims_org_id_uq").on(t.organizationId, t.id),
    unique("adaptive_claims_prediction_uq").on(t.organizationId, t.predictionId),
    unique("adaptive_claims_execution_uq").on(t.organizationId, t.executionId),
    index("adaptive_claims_rate_idx").on(t.organizationId, t.familyId, t.createdAt),
    uniqueIndex("adaptive_claims_open_uq").on(t.organizationId, t.familyId).where(sql`settled_at is null`),
    index("adaptive_claims_due_idx").on(t.organizationId, t.expiresAt).where(sql`settled_at is null`),
    check(
      "adaptive_claims_result_ck",
      sql`result in ('succeeded', 'failed', 'unknown', 'denied', 'timeout', 'revoked')`,
    ),
    check(
      "adaptive_claims_term_ck",
      sql`epoch>0 and expires_at>created_at and expires_at<=created_at+interval '60 seconds'
 and (started_at is null or started_at>=created_at and started_at<expires_at)`,
    ),
    check(
      "adaptive_claims_terminal_ck",
      sql`(result is null)=(settled_at is null) and (settled_at is null or settled_at>=coalesce(started_at,created_at))
 and (result<>'succeeded' or started_at is not null and settled_at<expires_at)`,
    ),
  ],
);

// ---------------------------------------------------------------- 07.38 · Reviewed transfers

/** Private five-minute commitment. Store selected coordinates and revisions, never a draft, title or transcript. */
export const transferReceipts = appSchema.table(
  "transfer_receipts",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ownerId: uuid("owner_id").notNull(),
    sessionId: text("session_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    taskId: uuid("task_id"),
    sourceRevision: text("source_revision").notNull(),
    audienceDigest: text("audience_digest").notNull(),
    policyDigest: text("policy_digest").notNull(),
    textDigest: text("text_digest").notNull(),
    commitment: text("commitment").notNull(),
    excerpts: jsonb("excerpts").$type<unknown[]>().notNull(),
    references: jsonb("references").$type<unknown[]>().notNull(),
    kind: text("kind", { enum: ["invite", "handoff"] }).notNull(),
    recipientId: uuid("recipient_id"),
    targetAgentId: uuid("target_agent_id"),
    deliveryId: uuid("delivery_id").notNull(),
    expiresAt: ts("expires_at").notNull(),
    retainUntil: ts("retain_until").notNull(),
    consumedAt: ts("consumed_at"),
    cancelledAt: ts("cancelled_at"),
    destinationId: uuid("destination_id"),
    messageId: uuid("message_id"),
  },
  (t) => [
    foreignKey({
      name: "transfer_receipts_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_receipts_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_receipts_task_fk",
      columns: [t.organizationId, t.taskId],
      foreignColumns: [botTasks.organizationId, botTasks.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_receipts_recipient_fk",
      columns: [t.organizationId, t.recipientId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_receipts_target_agent_fk",
      columns: [t.organizationId, t.targetAgentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_receipts_destination_fk",
      columns: [t.organizationId, t.destinationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_receipts_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("restrict"),
    unique("transfer_receipts_org_id_uq").on(t.organizationId, t.id),
    unique("transfer_receipts_delivery_uq").on(t.organizationId, t.deliveryId),
    unique("transfer_receipts_message_uq").on(t.organizationId, t.messageId),
    index("transfer_receipts_expiry_idx").on(t.organizationId, t.retainUntil),
    index("transfer_receipts_pending_idx")
      .on(t.organizationId, t.ownerId, t.expiresAt)
      .where(sql`consumed_at is null and cancelled_at is null`),
    check("transfer_receipts_source_revision_ck", sql`source_revision ~ '^[0-9a-f]{64}$'`),
    check("transfer_receipts_audience_sha_ck", sql`audience_digest ~ '^[0-9a-f]{64}$'`),
    check("transfer_receipts_policy_sha_ck", sql`policy_digest ~ '^[0-9a-f]{64}$'`),
    check("transfer_receipts_text_sha_ck", sql`text_digest ~ '^[0-9a-f]{64}$'`),
    check("transfer_receipts_commitment_ck", sql`commitment ~ '^[0-9a-f]{64}$'`),
    check("transfer_receipts_kind_ck", sql`kind in ('invite', 'handoff')`),
    check(
      "transfer_receipts_destination_ck",
      sql`num_nonnulls(recipient_id,target_agent_id)=1 and (kind='invite')=(recipient_id is not null)
 and recipient_id is distinct from owner_id and destination_id is distinct from conversation_id`,
    ),
    check(
      "transfer_receipts_term_ck",
      sql`length(session_id) between 1 and 128 and expires_at>created_at and expires_at<=created_at+interval '5 minutes'
 and retain_until>expires_at and retain_until<=created_at+interval '1 day'`,
    ),
    check(
      "transfer_receipts_result_ck",
      sql`(consumed_at is null)=(destination_id is null) and (consumed_at is null)=(message_id is null)
 and (consumed_at is null or consumed_at>=created_at and consumed_at<expires_at and cancelled_at is null)`,
    ),
    check(
      "transfer_receipts_selection_ck",
      sql`jsonb_typeof(excerpts)='array' and jsonb_array_length(excerpts)<=20 and octet_length(excerpts::text)<=4096
 and jsonb_typeof("references")='array' and jsonb_array_length("references")<=8 and octet_length("references"::text)<=2048`,
    ),
  ],
);

/** Durable destination-side trust marker. No source identity and no dependency on receipt retention. */
export const transferOrigins = appSchema.table(
  "transfer_origins",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    conversationId: uuid("conversation_id").notNull(),
    messageId: uuid("message_id").notNull(),
    deliveryId: uuid("delivery_id").notNull(),
    kind: text("kind", { enum: ["invite", "handoff"] }).notNull(),
    untrusted: boolean("untrusted").notNull().default(true),
    links: jsonb("links").$type<unknown[]>().notNull().default([]),
  },
  (t) => [
    foreignKey({
      name: "transfer_origins_conversation_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_origins_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("restrict"),
    unique("transfer_origins_org_id_uq").on(t.organizationId, t.id),
    unique("transfer_origins_message_uq").on(t.organizationId, t.messageId),
    unique("transfer_origins_delivery_uq").on(t.organizationId, t.deliveryId),
    index("transfer_origins_conversation_idx").on(t.organizationId, t.conversationId, t.kind),
    check("transfer_origins_kind_ck", sql`kind in ('invite', 'handoff')`),
    check("transfer_origins_links_ck", sql`jsonb_typeof(links)='array' and jsonb_array_length(links)<=8`),
    check("transfer_origins_trust_ck", sql`untrusted is true`),
  ],
);

// ---------------------------------------------------------------- 07.38 · Stable Saved folders, provenance and reviewed private projections

/** Materialized non-root Saved ancestry. A retired path never donates its identity to a later folder. */
export const savedFolders = appSchema.table(
  "saved_folders",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ownerId: uuid("owner_id").notNull(),
    path: text("path").notNull(),
    ancestors: uuid("ancestors").array().notNull(),
    generation: integer("generation").notNull().default(1),
    retiredAt: ts("retired_at"),
  },
  (t) => [
    foreignKey({
      name: "saved_folders_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("saved_folders_org_id_uq").on(t.organizationId, t.id),
    unique("saved_folders_owner_uq").on(t.organizationId, t.id, t.ownerId),
    uniqueIndex("saved_folders_live_uq")
      .on(t.organizationId, t.ownerId, t.path)
      .where(sql`retired_at is null`),
    check(
      "saved_folders_scope_ck",
      sql`generation>0 and cardinality(ancestors) between 0 and 6 and array_position(ancestors,null) is null and not (id=any(ancestors))
 and path ~ '^([^/]{1,64}/){1,7}$' and path !~ '(^|/)[.]{1,2}/' and strpos(path,chr(92))=0`,
    ),
  ],
);

/** Append-only per content version. Missing, inherited and third-party history never conveys independent authority. */
export const savedFileProvenance = appSchema.table(
  "saved_file_provenance",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    savedFileId: uuid("saved_file_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    authorId: uuid("author_id"),
    editorId: uuid("editor_id"),
    version: integer("version").notNull(),
    revision: integer("revision").notNull().default(1),
    digest: text("digest").notNull(),
    origin: text("origin", {
      enum: [
        "authored",
        "upload",
        "attachment",
        "memory",
        "copy",
        "restore",
        "edit",
        "shared_edit",
        "import",
        "generated",
        "unknown",
      ],
    }).notNull(),
    sourceId: uuid("source_id"),
    sourceRevision: integer("source_revision"),
    sourceDigest: text("source_digest"),
    inherited: boolean("inherited").notNull().default(true),
    trusted: boolean("trusted").notNull().default(false),
  },
  (t) => [
    foreignKey({
      name: "saved_file_provenance_saved_file_binding_fk",
      columns: [t.organizationId, t.savedFileId, t.ownerId],
      foreignColumns: [savedFiles.organizationId, savedFiles.id, savedFiles.ownerUserId],
    }).onDelete("cascade"),
    foreignKey({
      name: "saved_file_provenance_author_fk",
      columns: [t.organizationId, t.authorId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "saved_file_provenance_editor_fk",
      columns: [t.organizationId, t.editorId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("saved_file_provenance_org_id_uq").on(t.organizationId, t.id),
    unique("saved_file_provenance_source_uq").on(t.organizationId, t.savedFileId, t.version),
    index("saved_file_provenance_owner_idx").on(t.organizationId, t.ownerId, t.savedFileId),
    check("saved_file_provenance_digest_ck", sql`digest ~ '^[0-9a-f]{64}$'`),
    check(
      "saved_file_provenance_origin_ck",
      sql`origin in ('authored', 'upload', 'attachment', 'memory', 'copy', 'restore', 'edit', 'shared_edit', 'import', 'generated', 'unknown')`,
    ),
    check("saved_file_provenance_source_sha_ck", sql`source_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "saved_file_provenance_version_ck",
      sql`version>0 and revision>0 and (source_revision is null or source_revision>0)`,
    ),
    check(
      "saved_file_provenance_trust_ck",
      sql`not trusted or (author_id is not null and author_id=owner_id and not inherited and origin in ('authored','upload','edit','restore','copy')
 and (editor_id is null or editor_id=owner_id))`,
    ),
  ],
);

/** Organization authority fence used by previews and the membership writers. */
export const fileShareEpochs = appSchema.table(
  "file_share_epochs",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    revision: integer("revision").notNull().default(1),
  },
  (t) => [
    uniqueIndex("file_share_epochs_tenant_uq").on(t.organizationId),
    unique("file_share_epochs_org_id_uq").on(t.organizationId, t.id),
    check("file_share_epochs_revision_ck", sql`revision>0`),
  ],
);

/** Issuer and session bound for five minutes. A public disclosure cannot confirm a member grant or vice versa. */
export const fileShareReviews = appSchema.table(
  "file_share_reviews",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ownerId: uuid("owner_id").notNull(),
    sessionId: text("session_id").notNull(),
    scope: text("scope", { enum: ["internal", "public"] }).notNull(),
    revision: integer("revision").notNull(),
    selectionDigest: text("selection_digest").notNull(),
    audienceDigest: text("audience_digest").notNull(),
    commitment: text("commitment").notNull(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
  },
  (t) => [
    foreignKey({
      name: "file_share_reviews_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("file_share_reviews_org_id_uq").on(t.organizationId, t.id),
    unique("file_share_reviews_owner_uq").on(t.organizationId, t.id, t.ownerId),
    index("file_share_reviews_pending_idx")
      .on(t.organizationId, t.ownerId, t.expiresAt)
      .where(sql`consumed_at is null`),
    check("file_share_reviews_scope_ck", sql`scope in ('internal', 'public')`),
    check("file_share_reviews_selection_sha_ck", sql`selection_digest ~ '^[0-9a-f]{64}$'`),
    check("file_share_reviews_audience_sha_ck", sql`audience_digest ~ '^[0-9a-f]{64}$'`),
    check("file_share_reviews_commitment_ck", sql`commitment ~ '^[0-9a-f]{64}$'`),
    check(
      "file_share_reviews_term_ck",
      sql`revision>0 and length(session_id) between 1 and 128 and expires_at>created_at and expires_at<=created_at+interval '5 minutes'
 and (consumed_at is null or consumed_at>=created_at and consumed_at<expires_at)`,
    ),
  ],
);

/** An independently revocable path. Every reader and every item remains bounded by the original review. */
export const fileShareGrants = appSchema.table(
  "file_share_grants",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ownerId: uuid("owner_id").notNull(),
    reviewId: uuid("review_id").notNull(),
    subjectKind: text("subject_kind", { enum: ["person", "team", "channel"] }).notNull(),
    personId: uuid("person_id"),
    teamId: uuid("team_id"),
    channelId: uuid("channel_id"),
    folderId: uuid("folder_id"),
    folderGeneration: integer("folder_generation"),
    role: text("role", { enum: ["viewer", "editor"] }).notNull(),
    revision: integer("revision").notNull().default(1),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    foreignKey({
      name: "file_share_grants_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "file_share_grants_review_fk",
      columns: [t.organizationId, t.reviewId],
      foreignColumns: [fileShareReviews.organizationId, fileShareReviews.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "file_share_grants_person_fk",
      columns: [t.organizationId, t.personId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "file_share_grants_team_fk",
      columns: [t.organizationId, t.teamId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "file_share_grants_channel_fk",
      columns: [t.organizationId, t.channelId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "file_share_grants_folder_binding_fk",
      columns: [t.organizationId, t.folderId, t.ownerId],
      foreignColumns: [savedFolders.organizationId, savedFolders.id, savedFolders.ownerId],
    }).onDelete("restrict"),
    unique("file_share_grants_org_id_uq").on(t.organizationId, t.id),
    unique("file_share_grants_review_uq").on(t.organizationId, t.reviewId),
    unique("file_share_grants_owner_uq").on(t.organizationId, t.id, t.ownerId),
    index("file_share_grants_issuer_idx").on(t.organizationId, t.ownerId, t.revokedAt),
    index("file_share_grants_team_idx").on(t.organizationId, t.teamId, t.revokedAt),
    index("file_share_grants_channel_idx").on(t.organizationId, t.channelId, t.revokedAt),
    index("file_share_grants_folder_idx").on(t.organizationId, t.folderId, t.revokedAt),
    check("file_share_grants_subject_kind_ck", sql`subject_kind in ('person', 'team', 'channel')`),
    check("file_share_grants_role_ck", sql`role in ('viewer', 'editor')`),
    check(
      "file_share_grants_subject_ck",
      sql`num_nonnulls(person_id,team_id,channel_id)=1 and (subject_kind='person')=(person_id is not null)
 and (subject_kind='team')=(team_id is not null) and (subject_kind='channel')=(channel_id is not null) and person_id is distinct from owner_id`,
    ),
    check(
      "file_share_grants_folder_ck",
      sql`revision>0 and (folder_id is null)=(folder_generation is null) and (folder_generation is null or folder_generation>0)`,
    ),
  ],
);

/** Actual active readers at confirmation. Removal closes this membership permanently. */
export const fileShareMembers = appSchema.table(
  "file_share_members",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    grantId: uuid("grant_id").notNull(),
    readerId: uuid("reader_id").notNull(),
    membershipDigest: text("membership_digest").notNull(),
    removedAt: ts("removed_at"),
  },
  (t) => [
    foreignKey({
      name: "file_share_members_grant_fk",
      columns: [t.organizationId, t.grantId],
      foreignColumns: [fileShareGrants.organizationId, fileShareGrants.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "file_share_members_reader_fk",
      columns: [t.organizationId, t.readerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("file_share_members_org_id_uq").on(t.organizationId, t.id),
    unique("file_share_members_member_uq").on(t.organizationId, t.grantId, t.readerId),
    index("file_share_members_reader_idx").on(t.organizationId, t.readerId, t.removedAt),
    check("file_share_members_membership_sha_ck", sql`membership_digest ~ '^[0-9a-f]{64}$'`),
  ],
);

/** A stable, opaque item with one underlying source and a frozen ancestry. No object keys or private paths. */
export const fileShareItems = appSchema.table(
  "file_share_items",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    grantId: uuid("grant_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    root: text("root", { enum: ["saved", "memory", "attachment"] }).notNull(),
    savedFileId: uuid("saved_file_id"),
    memoryFileId: uuid("memory_file_id"),
    memoryScopeId: uuid("memory_scope_id"),
    attachmentId: uuid("attachment_id"),
    conversationId: uuid("conversation_id"),
    sourceDigest: text("source_digest").notNull(),
    ancestry: uuid("ancestry").array().notNull(),
    generation: integer("generation").notNull().default(1),
    version: integer("version").notNull(),
    relativeFolder: text("relative_folder").notNull().default(""),
    retiredAt: ts("retired_at"),
    indexedAt: ts("indexed_at"),
    indexModel: text("index_model"),
  },
  (t) => [
    foreignKey({
      name: "file_share_items_grant_binding_fk",
      columns: [t.organizationId, t.grantId, t.ownerId],
      foreignColumns: [fileShareGrants.organizationId, fileShareGrants.id, fileShareGrants.ownerId],
    }).onDelete("cascade"),
    foreignKey({
      name: "file_share_items_saved_file_binding_fk",
      columns: [t.organizationId, t.savedFileId, t.ownerId],
      foreignColumns: [savedFiles.organizationId, savedFiles.id, savedFiles.ownerUserId],
    }).onDelete("cascade"),
    foreignKey({
      name: "file_share_items_memory_file_binding_fk",
      columns: [t.organizationId, t.memoryFileId, t.memoryScopeId],
      foreignColumns: [memoryFiles.organizationId, memoryFiles.id, memoryFiles.scopeId],
    }).onDelete("cascade"),
    foreignKey({
      name: "file_share_items_attachment_binding_fk",
      columns: [t.organizationId, t.attachmentId, t.conversationId],
      foreignColumns: [attachments.organizationId, attachments.id, attachments.conversationId],
    }).onDelete("cascade"),
    unique("file_share_items_org_id_uq").on(t.organizationId, t.id),
    unique("file_share_items_parent_uq").on(t.organizationId, t.id, t.grantId),
    unique("file_share_items_saved_uq").on(t.organizationId, t.grantId, t.savedFileId),
    unique("file_share_items_memory_uq").on(t.organizationId, t.grantId, t.memoryFileId),
    unique("file_share_items_attachment_uq").on(t.organizationId, t.grantId, t.attachmentId),
    index("file_share_items_source_saved_idx").on(t.organizationId, t.savedFileId, t.retiredAt),
    index("file_share_items_source_memory_idx").on(t.organizationId, t.memoryFileId, t.retiredAt),
    index("file_share_items_source_attachment_idx").on(t.organizationId, t.attachmentId, t.retiredAt),
    index("file_share_items_pending_idx")
      .on(t.organizationId, t.createdAt, t.id)
      .where(sql`retired_at is null and indexed_at is null`),
    check(
      "file_share_items_root_ck",
      sql`num_nonnulls(saved_file_id,memory_file_id,attachment_id)=1
 and (root='saved')=(saved_file_id is not null)
 and (root='memory')=(memory_file_id is not null) and (root='memory')=(memory_scope_id is not null)
 and (root='attachment')=(attachment_id is not null) and (root='attachment')=(conversation_id is not null)`,
    ),
    check("file_share_items_source_sha_ck", sql`source_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "file_share_items_version_ck",
      sql`version>0 and generation>0 and cardinality(ancestry)<=7 and array_position(ancestry,null) is null
 and (relative_folder='' or relative_folder ~ '^([^/]{1,64}/){1,7}$' and relative_folder !~ '(^|/)[.]{1,2}/' and strpos(relative_folder,chr(92))=0)`,
    ),
  ],
);

/** One complete approved path. Never splice a read from one grant with editing rights from another. */
export const fileShareEdges = appSchema.table(
  "file_share_edges",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    grantId: uuid("grant_id").notNull(),
    readerId: uuid("reader_id").notNull(),
    itemId: uuid("item_id").notNull(),
    removedAt: ts("removed_at"),
  },
  (t) => [
    foreignKey({
      name: "file_share_edges_item_binding_fk",
      columns: [t.organizationId, t.itemId, t.grantId],
      foreignColumns: [fileShareItems.organizationId, fileShareItems.id, fileShareItems.grantId],
    }).onDelete("cascade"),
    foreignKey({
      name: "file_share_edges_grant_binding_fk",
      columns: [t.organizationId, t.grantId, t.readerId],
      foreignColumns: [fileShareMembers.organizationId, fileShareMembers.grantId, fileShareMembers.readerId],
    }).onDelete("cascade"),
    unique("file_share_edges_org_id_uq").on(t.organizationId, t.id),
    unique("file_share_edges_item_uq").on(t.organizationId, t.itemId, t.readerId),
    index("file_share_edges_member_idx").on(t.organizationId, t.grantId, t.readerId),
    index("file_share_edges_reader_idx")
      .on(t.organizationId, t.readerId, t.itemId)
      .where(sql`removed_at is null`),
  ],
);

/** Stage a content-only edit outside the authority transaction. Keep a durable losing intent after source deletion. */
export const fileShareEdits = appSchema.table(
  "file_share_edits",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    itemId: uuid("item_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    editorId: uuid("editor_id").notNull(),
    // A losing attempt must remain removable after the source and projection have disappeared.
    savedFileId: uuid("saved_file_id").notNull(),
    expectedGeneration: integer("expected_generation").notNull(),
    expectedVersion: integer("expected_version").notNull(),
    digest: text("digest").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    expiresAt: ts("expires_at").notNull(),
    committedAt: ts("committed_at"),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    foreignKey({
      name: "file_share_edits_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "file_share_edits_editor_fk",
      columns: [t.organizationId, t.editorId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("file_share_edits_org_id_uq").on(t.organizationId, t.id),
    index("file_share_edits_due_idx")
      .on(t.organizationId, t.expiresAt, t.id)
      .where(sql`committed_at is null and deleted_at is null`),
    check("file_share_edits_digest_ck", sql`digest ~ '^[0-9a-f]{64}$'`),
    check(
      "file_share_edits_term_ck",
      sql`owner_id<>editor_id and expected_generation>0 and expected_version>0 and bytes>=0 and expires_at>created_at and expires_at<=created_at+interval '5 minutes'
 and num_nonnulls(committed_at,deleted_at)<=1 and (committed_at is null or committed_at<expires_at)`,
    ),
  ],
);

/** Search text exists only in a separate currently authorized item generation. */
export const fileShareDocuments = appSchema.table(
  "file_share_documents",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    itemId: uuid("item_id").notNull(),
    version: integer("version").notNull(),
    generation: integer("generation").notNull(),
    modelId: text("model_id").notNull(),
    body: text("body").notNull(),
  },
  (t) => [
    foreignKey({
      name: "file_share_documents_item_fk",
      columns: [t.organizationId, t.itemId],
      foreignColumns: [fileShareItems.organizationId, fileShareItems.id],
    }).onDelete("cascade"),
    index("file_share_documents_fts").using("gin", sql`to_tsvector('simple'::regconfig, ${t.body})`),
    unique("file_share_documents_org_id_uq").on(t.organizationId, t.id),
    unique("file_share_documents_item_uq").on(t.organizationId, t.itemId),
    unique("file_share_documents_binding_uq").on(t.organizationId, t.id, t.itemId, t.version, t.generation),
    check(
      "file_share_documents_body_ck",
      sql`version>0 and generation>0 and length(model_id) between 1 and 200 and length(body)<=64000`,
    ),
  ],
);

/** Projection-only vector chunks. A model or content revision retires the old extraction. */
export const fileShareChunks = appSchema.table(
  "file_share_chunks",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    documentId: uuid("document_id").notNull(),
    itemId: uuid("item_id").notNull(),
    version: integer("version").notNull(),
    generation: integer("generation").notNull(),
    modelId: text("model_id").notNull(),
    chunkNo: integer("chunk_no").notNull(),
    embedding: halfvec("embedding", { dimensions: 1024 }).notNull(),
    text: text("text").notNull(),
  },
  (t) => [
    foreignKey({
      name: "file_share_chunks_document_binding_fk",
      columns: [t.organizationId, t.documentId, t.itemId, t.version, t.generation],
      foreignColumns: [
        fileShareDocuments.organizationId,
        fileShareDocuments.id,
        fileShareDocuments.itemId,
        fileShareDocuments.version,
        fileShareDocuments.generation,
      ],
    }).onDelete("cascade"),
    index("file_share_chunks_hnsw")
      .using("hnsw", t.embedding.op("halfvec_cosine_ops"))
      .with({ m: 16, ef_construction: 64 }),
    unique("file_share_chunks_org_id_uq").on(t.organizationId, t.id),
    unique("file_share_chunks_chunk_uq").on(t.organizationId, t.itemId, t.modelId, t.chunkNo),
    index("file_share_chunks_model_idx").on(t.organizationId, t.modelId, t.itemId),
    check(
      "file_share_chunks_chunk_ck",
      sql`version>0 and generation>0 and length(model_id) between 1 and 200 and chunk_no between 0 and 255 and length(text)<=2048`,
    ),
  ],
);

// ---------------------------------------------------------------- 07.38 · Dedicated public file exchange

/** Disabled by absence. Each change retires every link issued under the previous policy. */
export const publicFilePolicies = appSchema.table(
  "public_file_policies",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    enabled: boolean("enabled").notNull().default(false),
    siteDigest: text("site_digest"),
    revision: integer("revision").notNull().default(1),
    maxHours: integer("max_hours").notNull().default(24),
    updatedAt: ts("updated_at").notNull(),
    updatedBy: uuid("updated_by").notNull(),
  },
  (t) => [
    foreignKey({
      name: "public_file_policies_updated_by_fk",
      columns: [t.organizationId, t.updatedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    uniqueIndex("public_file_policies_tenant_uq").on(t.organizationId),
    unique("public_file_policies_org_id_uq").on(t.organizationId, t.id),
    check("public_file_policies_site_ck", sql`site_digest is null or site_digest ~ '^[0-9a-f]{64}$'`),
    check("public_file_policies_bounds_ck", sql`revision>0 and max_hours between 1 and 168`),
  ],
);

/** Only a domain-separated digest persists. The secret is shown once, at issuance. */
export const publicFileLinks = appSchema.table(
  "public_file_links",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ownerId: uuid("owner_id").notNull(),
    reviewId: uuid("review_id").notNull(),
    policyRevision: integer("policy_revision").notNull(),
    folderId: uuid("folder_id"),
    folderGeneration: integer("folder_generation"),
    tokenDigest: text("token_digest").notNull(),
    setDigest: text("set_digest").notNull(),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull(),
    itemCount: integer("item_count").notNull(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    foreignKey({
      name: "public_file_links_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    foreignKey({
      name: "public_file_links_review_fk",
      columns: [t.organizationId, t.reviewId],
      foreignColumns: [fileShareReviews.organizationId, fileShareReviews.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "public_file_links_folder_binding_fk",
      columns: [t.organizationId, t.folderId, t.ownerId],
      foreignColumns: [savedFolders.organizationId, savedFolders.id, savedFolders.ownerId],
    }).onDelete("restrict"),
    uniqueIndex("public_file_links_digest_uq").on(t.tokenDigest),
    unique("public_file_links_org_id_uq").on(t.organizationId, t.id),
    unique("public_file_links_review_uq").on(t.organizationId, t.reviewId),
    unique("public_file_links_owner_uq").on(t.organizationId, t.id, t.ownerId),
    index("public_file_links_issuer_idx").on(t.organizationId, t.ownerId, t.createdAt),
    index("public_file_links_expiry_idx").on(t.organizationId, t.expiresAt, t.revokedAt),
    check("public_file_links_token_sha_ck", sql`token_digest ~ '^[0-9a-f]{64}$'`),
    check("public_file_links_set_sha_ck", sql`set_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "public_file_links_term_ck",
      sql`policy_revision>0 and (folder_id is null)=(folder_generation is null) and (folder_generation is null or folder_generation>0)
 and total_bytes between 0 and 104857600 and item_count between 1 and 25 and expires_at>created_at and expires_at<=created_at+interval '7 days'`,
    ),
  ],
);

/** Only an exact affirmative Saved version can be part of a public selection. */
export const publicFileItems = appSchema.table(
  "public_file_items",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    linkId: uuid("link_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    savedFileId: uuid("saved_file_id").notNull(),
    version: integer("version").notNull(),
    generation: integer("generation").notNull(),
    digest: text("digest").notNull(),
  },
  (t) => [
    foreignKey({
      name: "public_file_items_link_binding_fk",
      columns: [t.organizationId, t.linkId, t.ownerId],
      foreignColumns: [publicFileLinks.organizationId, publicFileLinks.id, publicFileLinks.ownerId],
    }).onDelete("cascade"),
    foreignKey({
      name: "public_file_items_saved_file_binding_fk",
      columns: [t.organizationId, t.savedFileId, t.ownerId],
      foreignColumns: [savedFiles.organizationId, savedFiles.id, savedFiles.ownerUserId],
    }).onDelete("cascade"),
    unique("public_file_items_org_id_uq").on(t.organizationId, t.id),
    unique("public_file_items_item_uq").on(t.organizationId, t.linkId, t.savedFileId),
    index("public_file_items_source_idx").on(t.organizationId, t.savedFileId, t.version),
    check("public_file_items_digest_ck", sql`digest ~ '^[0-9a-f]{64}$'`),
    check("public_file_items_binding_ck", sql`version>0 and generation>0`),
  ],
);

/** A short stream lease charges the requested bytes before release. No visitor address is stored. */
export const publicFileStreams = appSchema.table(
  "public_file_streams",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    linkId: uuid("link_id").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    expiresAt: ts("expires_at").notNull(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    foreignKey({
      name: "public_file_streams_link_fk",
      columns: [t.organizationId, t.linkId],
      foreignColumns: [publicFileLinks.organizationId, publicFileLinks.id],
    }).onDelete("cascade"),
    unique("public_file_streams_org_id_uq").on(t.organizationId, t.id),
    index("public_file_streams_budget_idx").on(t.organizationId, t.linkId, t.createdAt),
    check(
      "public_file_streams_bounds_ck",
      sql`bytes between 0 and 104857600 and expires_at>created_at and expires_at<=created_at+interval '1 hour'`,
    ),
  ],
);

// ---------------------------------------------------------------- 07.38 · Portable personal archives. Recovery retains IDs after owner deactivation.

/** One immutable selection and inventory generation. A new request never reuses staging state. */
export const personalExports = appSchema.table(
  "personal_exports",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    ownerId: uuid("owner_id").notNull(),
    sessionId: text("session_id").notNull(),
    generationId: uuid("generation_id").notNull(),
    requestKey: uuid("request_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    selectionDigest: text("selection_digest").notNull(),
    categories: text("categories").array().notNull(),
    cutoff: ts("cutoff").notNull(),
    deadlineAt: ts("deadline_at").notNull(),
    status: text("status", {
      enum: ["queued", "preparing", "ready", "changed", "failed", "cancelled", "expired", "cleanup"],
    })
      .notNull()
      .default("queued"),
    reason: text("reason", { enum: ["too_large", "changed", "unavailable", "expired", "cancelled"] }),
    included: integer("included").notNull(),
    completed: integer("completed").notNull().default(0),
    excluded: jsonb("excluded").$type<unknown[]>().notNull(),
    expiresAt: ts("expires_at"),
    readyAt: ts("ready_at"),
    publishedAttemptId: uuid("published_attempt_id"),
    bytes: bigint("bytes", { mode: "number" }),
    archiveDigest: text("archive_digest"),
    retiredAt: ts("retired_at"),
  },
  (t) => [
    foreignKey({
      name: "personal_exports_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("restrict"),
    unique("personal_exports_org_id_uq").on(t.organizationId, t.id),
    unique("personal_exports_request_uq").on(t.organizationId, t.ownerId, t.sessionId, t.requestKey),
    unique("personal_exports_generation_uq").on(t.organizationId, t.id, t.generationId),
    unique("personal_exports_owner_uq").on(t.organizationId, t.id, t.generationId, t.ownerId),
    index("personal_exports_rate_idx").on(t.organizationId, t.ownerId, t.createdAt),
    index("personal_exports_recovery_idx").on(t.organizationId, t.status, t.deadlineAt, t.expiresAt),
    uniqueIndex("personal_exports_open_uq")
      .on(t.organizationId, t.ownerId)
      .where(sql`status in ('queued','preparing','ready')`),
    check("personal_exports_request_sha_ck", sql`request_digest ~ '^[0-9a-f]{64}$'`),
    check("personal_exports_selection_sha_ck", sql`selection_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "personal_exports_status_ck",
      sql`status in ('queued', 'preparing', 'ready', 'changed', 'failed', 'cancelled', 'expired', 'cleanup')`,
    ),
    check(
      "personal_exports_reason_ck",
      sql`reason in ('too_large', 'changed', 'unavailable', 'expired', 'cancelled')`,
    ),
    check("personal_exports_archive_sha_ck", sql`archive_digest ~ '^[0-9a-f]{64}$'`),
    check(
      "personal_exports_term_ck",
      sql`length(session_id) between 1 and 128 and cutoff<=created_at and deadline_at>cutoff and deadline_at<=cutoff+interval '1 hour'
 and (ready_at is null or ready_at>=cutoff and ready_at<deadline_at) and (expires_at is null or expires_at>ready_at and expires_at<=ready_at+interval '24 hours')`,
    ),
    check(
      "personal_exports_ready_ck",
      sql`(status in ('queued','preparing','ready'))=(retired_at is null) and (retired_at is null)=(reason is null)
 and (status<>'ready' or (num_nonnulls(ready_at,expires_at,published_attempt_id,bytes,archive_digest)=5 and completed=included))
 and (status not in ('queued','preparing') or num_nonnulls(ready_at,expires_at,published_attempt_id,bytes,archive_digest)=0)`,
    ),
    check(
      "personal_exports_size_ck",
      sql`included between 0 and 9999 and completed between 0 and included and (bytes is null or bytes between 1 and 536870912)
 and cardinality(categories) between 1 and 4 and categories <@ array['memory','files','tasks','skills']::text[] and array_position(categories,null) is null
 and jsonb_typeof(excluded)='array' and jsonb_array_length(excluded)<=5 and octet_length(excluded::text)<=1024`,
    ),
  ],
);

/** Snapshot keys and cryptographic proofs only. A later retry cannot silently add an item or replace its version. */
export const personalExportItems = appSchema.table(
  "personal_export_items",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    exportId: uuid("export_id").notNull(),
    generationId: uuid("generation_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    sourceKind: text("source_kind", { enum: ["memory", "saved", "attachment", "task", "skill"] }).notNull(),
    sourceId: uuid("source_id").notNull(),
    revisionDigest: text("revision_digest").notNull(),
    provenanceDigest: text("provenance_digest").notNull(),
    permissionDigest: text("permission_digest").notNull(),
  },
  (t) => [
    foreignKey({
      name: "personal_export_items_export_binding_fk",
      columns: [t.organizationId, t.exportId, t.generationId],
      foreignColumns: [personalExports.organizationId, personalExports.id, personalExports.generationId],
    }).onDelete("restrict"),
    unique("personal_export_items_org_id_uq").on(t.organizationId, t.id),
    unique("personal_export_items_position_uq").on(t.organizationId, t.exportId, t.ordinal),
    unique("personal_export_items_source_uq").on(t.organizationId, t.exportId, t.sourceKind, t.sourceId),
    index("personal_export_items_live_idx").on(t.organizationId, t.sourceKind, t.sourceId),
    check(
      "personal_export_items_source_kind_ck",
      sql`source_kind in ('memory', 'saved', 'attachment', 'task', 'skill')`,
    ),
    check("personal_export_items_revision_sha_ck", sql`revision_digest ~ '^[0-9a-f]{64}$'`),
    check("personal_export_items_provenance_sha_ck", sql`provenance_digest ~ '^[0-9a-f]{64}$'`),
    check("personal_export_items_permission_sha_ck", sql`permission_digest ~ '^[0-9a-f]{64}$'`),
    check("personal_export_items_ordinal_ck", sql`ordinal between 1 and 9999`),
  ],
);

/** A recoverable failure gets a fresh lease and an entirely new part namespace. */
export const personalExportAttempts = appSchema.table(
  "personal_export_attempts",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    exportId: uuid("export_id").notNull(),
    generationId: uuid("generation_id").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    leaseId: uuid("lease_id").notNull(),
    leaseUntil: ts("lease_until").notNull(),
    heartbeatAt: ts("heartbeat_at").notNull(),
    finishedAt: ts("finished_at"),
    result: text("result", { enum: ["published", "failed", "cancelled", "superseded", "changed"] }),
  },
  (t) => [
    foreignKey({
      name: "personal_export_attempts_export_binding_fk",
      columns: [t.organizationId, t.exportId, t.generationId],
      foreignColumns: [personalExports.organizationId, personalExports.id, personalExports.generationId],
    }).onDelete("restrict"),
    unique("personal_export_attempts_org_id_uq").on(t.organizationId, t.id),
    unique("personal_export_attempts_number_uq").on(t.organizationId, t.exportId, t.attemptNo),
    unique("personal_export_attempts_lease_uq").on(t.organizationId, t.leaseId),
    unique("personal_export_attempts_binding_uq").on(t.organizationId, t.id, t.exportId, t.generationId),
    uniqueIndex("personal_export_attempts_live_uq")
      .on(t.organizationId, t.exportId)
      .where(sql`finished_at is null`),
    index("personal_export_attempts_expiry_idx")
      .on(t.organizationId, t.leaseUntil)
      .where(sql`finished_at is null`),
    check(
      "personal_export_attempts_result_ck",
      sql`result in ('published', 'failed', 'cancelled', 'superseded', 'changed')`,
    ),
    check(
      "personal_export_attempts_lease_ck",
      sql`attempt_no between 1 and 3 and heartbeat_at>=created_at and lease_until>heartbeat_at and lease_until<=heartbeat_at+interval '2 minutes'
 and (finished_at is null)=(result is null) and (finished_at is null or finished_at>=created_at)`,
    ),
  ],
);

/** Register this exact numbered part before the single PUT. The storage key is derived, never accepted. */
export const personalExportParts = appSchema.table(
  "personal_export_parts",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    attemptId: uuid("attempt_id").notNull(),
    exportId: uuid("export_id").notNull(),
    generationId: uuid("generation_id").notNull(),
    partNo: integer("part_no").notNull(),
    bytes: integer("bytes").notNull(),
    digest: text("digest").notNull(),
    writeUntil: ts("write_until").notNull(),
    writtenAt: ts("written_at"),
  },
  (t) => [
    foreignKey({
      name: "personal_export_parts_attempt_binding_fk",
      columns: [t.organizationId, t.attemptId, t.exportId, t.generationId],
      foreignColumns: [
        personalExportAttempts.organizationId,
        personalExportAttempts.id,
        personalExportAttempts.exportId,
        personalExportAttempts.generationId,
      ],
    }).onDelete("restrict"),
    unique("personal_export_parts_org_id_uq").on(t.organizationId, t.id),
    unique("personal_export_parts_number_uq").on(t.organizationId, t.attemptId, t.partNo),
    unique("personal_export_parts_binding_uq").on(t.organizationId, t.id, t.attemptId, t.generationId),
    check("personal_export_parts_digest_ck", sql`digest ~ '^[0-9a-f]{64}$'`),
    check(
      "personal_export_parts_size_ck",
      sql`part_no between 1 and 128 and bytes between 1 and 4194304 and write_until>created_at and write_until<=created_at+interval '2 minutes'
 and (written_at is null or written_at>=created_at and written_at<=write_until)`,
    ),
  ],
);

/** Digest-bound one-shot retrieval. Claim, start and server completion have distinct timestamps. */
export const personalExportReceipts = appSchema.table(
  "personal_export_receipts",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    exportId: uuid("export_id").notNull(),
    generationId: uuid("generation_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    sessionId: text("session_id").notNull(),
    inventoryDigest: text("inventory_digest").notNull(),
    digest: text("digest").notNull(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    claimedAt: ts("claimed_at"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    result: text("result", { enum: ["completed", "disconnected", "failed"] }),
  },
  (t) => [
    foreignKey({
      name: "personal_export_receipts_export_binding_fk",
      columns: [t.organizationId, t.exportId, t.generationId, t.ownerId],
      foreignColumns: [
        personalExports.organizationId,
        personalExports.id,
        personalExports.generationId,
        personalExports.ownerId,
      ],
    }).onDelete("restrict"),
    unique("personal_export_receipts_org_id_uq").on(t.organizationId, t.id),
    unique("personal_export_receipts_digest_uq").on(t.organizationId, t.digest),
    index("personal_export_receipts_rate_idx").on(t.organizationId, t.ownerId, t.exportId, t.createdAt),
    uniqueIndex("personal_export_receipts_live_uq")
      .on(t.organizationId, t.exportId)
      .where(sql`revoked_at is null and claimed_at is null`),
    uniqueIndex("personal_export_receipts_stream_uq")
      .on(t.organizationId, t.exportId)
      .where(sql`claimed_at is not null and finished_at is null`),
    check("personal_export_receipts_inventory_sha_ck", sql`inventory_digest ~ '^[0-9a-f]{64}$'`),
    check("personal_export_receipts_digest_ck", sql`digest ~ '^[0-9a-f]{64}$'`),
    check("personal_export_receipts_result_ck", sql`result in ('completed', 'disconnected', 'failed')`),
    check(
      "personal_export_receipts_term_ck",
      sql`length(session_id) between 1 and 128 and expires_at>created_at and expires_at<=created_at+interval '60 seconds'
 and (claimed_at is null or claimed_at>=created_at and claimed_at<expires_at)
 and (started_at is null or claimed_at is not null and started_at>=claimed_at)
 and (finished_at is null)=(result is null) and (finished_at is null or claimed_at is not null and finished_at>=claimed_at)
 and (result<>'completed' or started_at is not null and finished_at>=started_at)`,
    ),
  ],
);

/** Keep every fenced intent until repeated absence checks after the latest possible writer deadline. */
export const personalExportTombstones = appSchema.table(
  "personal_export_tombstones",
  {
    id: id(),
    organizationId: orgId(),
    createdAt: createdAt(),
    partId: uuid("part_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    generationId: uuid("generation_id").notNull(),
    verifyAfter: ts("verify_after").notNull(),
    lastCheckedAt: ts("last_checked_at"),
    absentAt: ts("absent_at"),
    retryAt: ts("retry_at").notNull(),
    failures: integer("failures").notNull().default(0),
    firstAbsentAt: ts("first_absent_at"),
  },
  (t) => [
    foreignKey({
      name: "personal_export_tombstones_part_binding_fk",
      columns: [t.organizationId, t.partId, t.attemptId, t.generationId],
      foreignColumns: [
        personalExportParts.organizationId,
        personalExportParts.id,
        personalExportParts.attemptId,
        personalExportParts.generationId,
      ],
    }).onDelete("restrict"),
    unique("personal_export_tombstones_org_id_uq").on(t.organizationId, t.id),
    unique("personal_export_tombstones_part_uq").on(t.organizationId, t.partId),
    index("personal_export_tombstones_retry_idx")
      .on(t.organizationId, t.retryAt, t.id)
      .where(sql`absent_at is null`),
    check(
      "personal_export_tombstones_proof_ck",
      sql`failures>=0 and verify_after>=created_at and (absent_at is null or first_absent_at is not null and last_checked_at is not null
 and absent_at>first_absent_at and last_checked_at>=verify_after and absent_at>=verify_after)`,
    ),
  ],
);

// ADR-0095. Only the authenticated request can create a pending transfer. Object keys are
// opaque identifiers, private to the transfer. No signed URL or key material lives here.
const ARTIFACT_FAILURES = [
  "unsupported",
  "unavailable",
  "expired",
  "cancelled",
  "access_denied",
  "source_changed",
  "policy_changed",
  "storage_disabled",
  "too_large",
  "unsafe_content",
  "check_failed",
  "transfer_failed",
  "verification_failed",
] as const satisfies readonly SessionArtifactFailure[];

export const sessionArtifactTransfers = appSchema.table(
  "session_artifact_transfers",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    projectId: uuid("project_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    requestHash: text("request_hash").notNull(),
    recipientIds: uuid("recipient_ids").array().notNull(),
    deviceGeneration: integer("device_generation").notNull(),
    connectionId: uuid("connection_id").notNull(),
    checkoutGeneration: uuid("checkout_generation").notNull(),
    selection: jsonb("selection").$type<SessionFileSelection>().notNull(),
    source: jsonb("source")
      .$type<{
        checkout: CheckoutAdmission;
        branch: string | null;
        observedHeadSha: string | null;
        worktree: boolean;
      }>()
      .notNull(),
    policyRevision: integer("policy_revision").notNull(),
    retentionDays: integer("retention_days").notNull(),
    expiresAt: ts("expires_at").notNull(),
    /** Hard upper bound. A policy change may shorten this date but cannot restore retired content. */
    retireAt: ts("retire_at").notNull(),
    commandId: uuid("command_id"),
    artifactId: uuid("artifact_id").notNull().default(sql`uuidv7()`),
    version: integer("version").notNull().default(1),
    stagingId: uuid("staging_id").notNull().defaultRandom(),
    candidateId: uuid("candidate_id").notNull().defaultRandom(),
    keyRef: uuid("key_ref"),
    manifest: jsonb("manifest").$type<SessionArtifactManifest>(),
    attemptId: uuid("attempt_id"),
    attemptState: text("attempt_state", {
      enum: ["reserved", "claimed", "uploading", "verifying", "complete", "abandoned"],
    })
      .notNull()
      .default("reserved"),
    attemptGeneration: integer("attempt_generation").notNull().default(0),
    claimUntil: ts("claim_until"),
    uploadUntil: ts("upload_until"),
    verification: text("verification", { enum: ["pending", "verified", "failed"] })
      .notNull()
      .default("pending"),
    receiptId: uuid("receipt_id"),
    ack: text("ack", { enum: ["pending", "accepted", "failed"] })
      .notNull()
      .default("pending"),
    ackReceiptId: uuid("ack_receipt_id"),
    status: text("status", { enum: ["pending", "published", "failed", "retired"] })
      .notNull()
      .default("pending"),
    failure: text("failure", { enum: ARTIFACT_FAILURES }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("session_artifact_transfers_operation_uq").on(t.organizationId, t.actorId, t.operationId),
    unique("session_artifact_transfers_version_uq").on(t.organizationId, t.artifactId, t.version),
    unique("session_artifact_transfers_scope_uq").on(
      t.organizationId,
      t.workSessionId,
      t.id,
      t.actorId,
      t.artifactId,
      t.version,
    ),
    unique("session_artifact_transfers_session_uq").on(t.organizationId, t.workSessionId, t.id),
    unique("session_artifact_staging_uq").on(t.stagingId),
    unique("session_artifact_candidate_uq").on(t.candidateId),
    unique("session_artifact_attempt_uq").on(t.organizationId, t.attemptId),
    unique("session_artifact_receipt_uq").on(t.organizationId, t.receiptId),
    unique("session_artifact_key_uq").on(t.organizationId, t.keyRef),
    foreignKey({
      name: "session_artifact_transfer_session_fk",
      columns: [t.organizationId, t.workSessionId, t.deviceId, t.projectId],
      foreignColumns: [
        workSessions.organizationId,
        workSessions.id,
        workSessions.deviceId,
        workSessions.projectId,
      ],
    }),
    foreignKey({
      name: "session_artifact_transfer_project_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }),
    foreignKey({
      name: "session_artifact_transfer_actor_fk",
      columns: [t.organizationId, t.actorId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "session_artifact_transfer_seal_fk",
      columns: [t.organizationId, t.keyRef],
      foreignColumns: [secrets.organizationId, secrets.id],
    }),
    foreignKey({
      name: "session_artifact_transfer_command_fk",
      columns: [t.organizationId, t.workSessionId, t.deviceId, t.commandId],
      foreignColumns: [
        deviceCommands.organizationId,
        deviceCommands.workSessionId,
        deviceCommands.deviceId,
        deviceCommands.id,
      ],
    }),
    check(
      "session_artifact_transfer_owner_ck",
      sql`${t.requestHash} ~ '^[0-9a-f]{64}$' and ${t.stagingId}<>${t.candidateId}
      and ${t.deviceGeneration}>0 and ${t.version}>0 and (${t.commandId} is null or ${t.commandId}=${t.id})
      and cardinality(${t.recipientIds})>0 and array_position(${t.recipientIds},null) is null`,
    ),
    check(
      "session_artifact_transfer_selection_ck",
      sql`(jsonb_typeof(${t.source})='object'
      and jsonb_typeof(${t.selection})='object' and ${t.selection}->>'identity' ~ '^[A-Za-z0-9_-]{43}$'
      and jsonb_typeof(${t.selection}->'expiresAt')='string' and jsonb_typeof(${t.selection}->'path')='string'
      and ${t.selection}->>'path' !~ '(^/|^[A-Za-z]:|[[:cntrl:]]|(^|/)[.])'
      and position(chr(92) in ${t.selection}->>'path')=0) is true`,
    ),
    check(
      "session_artifact_transfer_deadline_ck",
      sql`${t.policyRevision}>0 and ${t.retentionDays} between 1 and 3650
      and ${t.expiresAt}>${t.createdAt} and ${t.retireAt}<=${t.createdAt}+${t.retentionDays}*interval '24 hours'
      and (${t.uploadUntil} is null or ${t.uploadUntil}<=${t.expiresAt})`,
    ),
    check(
      "session_artifact_transfer_attempt_ck",
      sql`${t.attemptState} in ('reserved','claimed','uploading','verifying','complete','abandoned')
      and ${t.attemptGeneration}>=0 and (${t.attemptState}='reserved' or (${t.attemptId} is not null and ${t.attemptGeneration}>0))`,
    ),
    check(
      "session_artifact_transfer_manifest_ck",
      sql`${t.manifest} is null or (
      ${t.manifest}->>'contentType' in ('text/plain','text/markdown') and ${t.manifest}->>'sha256' ~ '^[a-f0-9]{64}$'
      and ${t.manifest}->>'checks'='passed' and ${t.manifest}->'policyRevision'=to_jsonb(${t.policyRevision})
      and jsonb_typeof(${t.manifest}->'sizeBytes')='number' and (${t.manifest}->>'sizeBytes')::int between 0 and 1048576
      and ${t.manifest}-array['contentType','sha256','sizeBytes','checks','policyRevision']='{}'::jsonb) is true`,
    ),
    check(
      "session_artifact_transfer_result_ck",
      sql`${t.verification} in ('pending','verified','failed')
      and ${t.ack} in ('pending','accepted','failed') and ${t.status} in ('pending','published','failed','retired')
      and (${t.verification}='verified')=(${t.receiptId} is not null)
      and (${t.verification}<>'verified' or (${t.manifest} is not null and ${t.keyRef} is not null))
      and (${t.ack}='accepted')=(${t.ackReceiptId} is not null)
      and (${t.status}<>'published' or (${t.verification}='verified' and ${t.ack}='accepted' and ${t.receiptId}=${t.ackReceiptId}
      and ${t.commandId} is not null and ${t.attemptState}='complete'))
      and (${t.status}='failed')=(${t.failure} is not null) and (${t.failure} is null or ${t.failure} in (${sqlList(ARTIFACT_FAILURES)}))`,
    ),
    index("session_artifact_transfer_expiry_idx")
      .on(t.organizationId, t.expiresAt, t.id)
      .where(sql`status='pending'`),
    index("session_artifact_transfer_retire_idx")
      .on(t.organizationId, t.retireAt, t.id)
      .where(sql`status='published'`),
  ],
);

/** A committed publication is immutable. Its lifetime and storage ownership stay with the transfer. */
export const sessionArtifacts = appSchema.table(
  "session_artifacts",
  {
    organizationId: orgId(),
    id: uuid("id").notNull(),
    version: integer("version").notNull(),
    workSessionId: uuid("work_session_id").notNull(),
    transferId: uuid("transfer_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type", { enum: ["text/plain", "text/markdown"] }).notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    publishedAt: ts("published_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id, t.version] }),
    unique("session_artifact_publication_uq").on(t.organizationId, t.transferId),
    unique("work_result_source_uq").on(t.organizationId, t.workSessionId, t.id, t.version, t.actorId),
    foreignKey({
      name: "session_artifact_publication_source_fk",
      columns: [t.organizationId, t.workSessionId, t.transferId, t.actorId, t.id, t.version],
      foreignColumns: [
        sessionArtifactTransfers.organizationId,
        sessionArtifactTransfers.workSessionId,
        sessionArtifactTransfers.id,
        sessionArtifactTransfers.actorId,
        sessionArtifactTransfers.artifactId,
        sessionArtifactTransfers.version,
      ],
    }),
    check(
      "session_artifact_metadata_ck",
      sql`${t.contentType} in ('text/plain','text/markdown') and ${t.sizeBytes} between 0 and 1048576
    and ${t.sha256} ~ '^[0-9a-f]{64}$' and length(${t.filename})>0 and ${t.filename} !~ '(^[.]|/|[[:cntrl:]])'
    and position(chr(92) in ${t.filename})=0`,
    ),
    index("session_artifacts_list_idx").on(t.organizationId, t.workSessionId, t.publishedAt, t.id),
  ],
);

/** A replacement grant gets a new id and generation. Old links keep pointing at the old receipt. */
export const sessionArtifactShares = appSchema.table(
  "session_artifact_shares",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    transferId: uuid("transfer_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    artifactId: uuid("artifact_id").notNull(),
    version: integer("version").notNull(),
    recipientId: uuid("recipient_id").notNull(),
    generation: integer("generation").notNull().default(1),
    state: text("state", { enum: ["pending", "active", "revoked"] })
      .notNull()
      .default("pending"),
    publishedId: uuid("published_id"),
    createdAt: createdAt(),
    activatedAt: ts("activated_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    unique("session_artifact_share_generation_uq").on(
      t.organizationId,
      t.artifactId,
      t.version,
      t.recipientId,
      t.generation,
    ),
    unique("session_artifact_share_anchor_uq").on(
      t.organizationId,
      t.workSessionId,
      t.artifactId,
      t.version,
      t.recipientId,
      t.id,
      t.generation,
    ),
    uniqueIndex("session_artifact_share_live_uq")
      .on(t.organizationId, t.artifactId, t.version, t.recipientId)
      .where(sql`state in ('pending','active')`),
    foreignKey({
      name: "session_artifact_share_transfer_fk",
      columns: [t.organizationId, t.workSessionId, t.transferId, t.actorId, t.artifactId, t.version],
      foreignColumns: [
        sessionArtifactTransfers.organizationId,
        sessionArtifactTransfers.workSessionId,
        sessionArtifactTransfers.id,
        sessionArtifactTransfers.actorId,
        sessionArtifactTransfers.artifactId,
        sessionArtifactTransfers.version,
      ],
    }),
    foreignKey({
      name: "session_artifact_share_recipient_fk",
      columns: [t.organizationId, t.recipientId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "session_artifact_share_publication_fk",
      columns: [t.organizationId, t.publishedId, t.version],
      foreignColumns: [sessionArtifacts.organizationId, sessionArtifacts.id, sessionArtifacts.version],
    }),
    check(
      "session_artifact_share_state_ck",
      sql`${t.generation}>0 and (${t.publishedId} is null or ${t.publishedId}=${t.artifactId})
    and (${t.activatedAt} is null)=(${t.publishedId} is null)
    and ((${t.state}='pending' and ${t.activatedAt} is null and ${t.revokedAt} is null)
      or (${t.state}='active' and ${t.activatedAt} is not null and ${t.revokedAt} is null)
      or (${t.state}='revoked' and ${t.revokedAt} is not null))`,
    ),
    index("session_artifact_recipient_idx")
      .on(t.organizationId, t.recipientId, t.workSessionId, t.artifactId)
      .where(sql`state='active'`),
  ],
);

export const sessionArtifactLinks = appSchema.table(
  "session_artifact_links",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    artifactId: uuid("artifact_id").notNull(),
    version: integer("version").notNull(),
    recipientId: uuid("recipient_id").notNull(),
    shareId: uuid("share_id").notNull(),
    generation: integer("generation").notNull(),
    tokenHash: text("token_hash").notNull(),
    purpose: text("purpose", { enum: ["download", "preview"] }).notNull(),
    sourceMessageId: uuid("source_message_id"),
    originRevision: integer("origin_revision"),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("session_artifact_link_token_uq").on(t.organizationId, t.tokenHash),
    foreignKey({
      name: "session_artifact_link_share_fk",
      columns: [
        t.organizationId,
        t.workSessionId,
        t.artifactId,
        t.version,
        t.recipientId,
        t.shareId,
        t.generation,
      ],
      foreignColumns: [
        sessionArtifactShares.organizationId,
        sessionArtifactShares.workSessionId,
        sessionArtifactShares.artifactId,
        sessionArtifactShares.version,
        sessionArtifactShares.recipientId,
        sessionArtifactShares.id,
        sessionArtifactShares.generation,
      ],
    }),
    foreignKey({
      name: "session_artifact_link_message_fk",
      columns: [t.organizationId, t.sourceMessageId],
      foreignColumns: [messages.organizationId, messages.id],
    }),
    check(
      "session_artifact_link_scope_ck",
      sql`${t.tokenHash} ~ '^[0-9a-f]{64}$' and ${t.purpose} in ('download','preview')
    and ${t.expiresAt}>${t.createdAt} and (${t.sourceMessageId} is null)=(${t.originRevision} is null)
    and (${t.originRevision} is null or ${t.originRevision}>0)`,
    ),
    index("session_artifact_link_expiry_idx").on(t.organizationId, t.expiresAt),
  ],
);

/** Never drop ownership at a crash boundary. A worker rechecks these ids before touching storage. */
export const sessionArtifactCleanup = appSchema.table(
  "session_artifact_cleanup",
  {
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    transferId: uuid("transfer_id").notNull(),
    kind: text("kind", { enum: ["staging", "candidate"] }).notNull(),
    objectId: uuid("object_id").notNull(),
    dueAt: ts("due_at").notNull(),
    claimId: uuid("claim_id"),
    claimUntil: ts("claim_until"),
    attempts: integer("attempts").notNull().default(0),
    deletedAt: ts("deleted_at"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.kind, t.objectId] }),
    unique("session_artifact_cleanup_owner_uq").on(t.kind, t.objectId),
    foreignKey({
      name: "session_artifact_cleanup_transfer_fk",
      columns: [t.organizationId, t.workSessionId, t.transferId],
      foreignColumns: [
        sessionArtifactTransfers.organizationId,
        sessionArtifactTransfers.workSessionId,
        sessionArtifactTransfers.id,
      ],
    }),
    check(
      "session_artifact_cleanup_claim_ck",
      sql`${t.kind} in ('staging','candidate') and ${t.attempts}>=0
    and (${t.claimId} is null)=(${t.claimUntil} is null) and (${t.deletedAt} is null or ${t.claimId} is null)`,
    ),
    index("session_artifact_cleanup_due_idx")
      .on(t.organizationId, t.dueAt, t.objectId)
      .where(sql`deleted_at is null`),
    index("session_artifact_cleanup_transfer_idx").on(t.organizationId, t.transferId),
  ],
);

// ADR-0097. The person owns the private draft. Only the reviewed operation can later
// attach a neutral system notice. Agent-authored message_cards have a separate lifecycle.
const launchSource = () => ({
  sourceKind: text("source_kind", { enum: ["channel", "thread", "ai_chat"] }).notNull(),
  conversationId: uuid("conversation_id").notNull(),
  threadRootId: uuid("thread_root_id"),
});
const launchCard = () => ({
  ...launchSource(),
  organizationId: orgId(),
  operationId: uuid("operation_id").notNull(),
  workSessionId: uuid("work_session_id").notNull(),
  messageId: uuid("message_id").notNull(),
  initiatorId: uuid("initiator_id").notNull(),
  generation: uuid("generation").notNull().default(sql`uuidv7()`),
  version: integer("version").notNull().default(1),
  status: text("status", { enum: ["info", "running", "succeeded", "failed", "cancelled"] })
    .notNull()
    .default("info"),
  createdAt: createdAt(),
  retiredAt: ts("retired_at"),
});
const sourceShape = sql`source_kind in ('channel','thread','ai_chat') and (source_kind='thread')=(thread_root_id is not null)`;
const cardShape = sql`version>0 and status in ('info','running','succeeded','failed','cancelled') and message_id is distinct from thread_root_id`;

export const workLaunchReviews = appSchema.table(
  "work_launch_reviews",
  {
    ...launchSource(),
    ...promptOrigin(),
    organizationId: orgId(),
    id: uuid("id").notNull(),
    operationId: uuid("operation_id").notNull(),
    requesterId: uuid("requester_id").notNull(),
    revision: integer("revision").notNull().default(1),
    sessionId: uuid("session_id").notNull(),
    projectId: uuid("project_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    hostGeneration: integer("host_generation").notNull(),
    runtime: text("runtime", { enum: ["claude-code", "codex"] }).notNull(),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull(),
    sourceRevision: text("source_revision").notNull(),
    fingerprint: text("fingerprint").notNull(),
    readers: jsonb("readers")
      .$type<
        Array<{
          userId: string;
          template: "owner" | "collaborator" | "viewer";
          sourceAccess: "owner" | "chat" | "view" | null;
          permissions: string[];
        }>
      >()
      .notNull(),
    protectedInput: jsonb("protected_input").$type<{ ciphertext: string; iv: string; tag: string }>(),
    state: text("state", { enum: ["pending", "consumed", "rejected", "expired"] })
      .notNull()
      .default("pending"),
    createdAt: ts("created_at").notNull().default(sql`statement_timestamp()`),
    expiresAt: ts("expires_at").notNull(),
    closedAt: ts("closed_at"),
    consumedTx: text("consumed_tx"),
  },
  (t) => [
    primaryKey({ name: "launch_review_pk", columns: [t.organizationId, t.requesterId, t.operationId] }),
    unique("launch_review_id_uq").on(t.organizationId, t.id),
    unique("launch_review_session_uq").on(t.organizationId, t.sessionId),
    unique("launch_review_binding_uq").on(
      t.organizationId,
      t.id,
      t.requesterId,
      t.operationId,
      t.sessionId,
      t.conversationId,
      t.sourceKind,
    ),
    index("launch_review_expiry_idx").on(t.organizationId, t.expiresAt).where(sql`state='pending'`),
    foreignKey({
      name: "launch_review_actor_fk",
      columns: [t.organizationId, t.requesterId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "launch_review_project_fk",
      columns: [t.organizationId, t.projectId, t.deviceId],
      foreignColumns: [projects.organizationId, projects.id, projects.deviceId],
    }),
    foreignKey({
      name: "launch_review_origin_device_fk",
      columns: [t.organizationId, t.originDeviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }),
    foreignKey({
      name: "launch_review_chat_fk",
      columns: [t.organizationId, t.conversationId],
      foreignColumns: [conversations.organizationId, conversations.id],
    }),
    foreignKey({
      name: "launch_review_root_fk",
      columns: [t.organizationId, t.conversationId, t.threadRootId],
      foreignColumns: [messages.organizationId, messages.conversationId, messages.id],
    }),
    check("launch_review_source_ck", sourceShape),
    check(
      "launch_review_scope_ck",
      sql`revision>0 and host_generation>0 and runtime in ('claude-code','codex')
    and source_revision ~ '^[0-9a-f]{64}$' and fingerprint ~ '^[0-9a-f]{64}$'
    and jsonb_typeof(settings)='object' and octet_length(settings::text)<=8192
    and jsonb_typeof(readers)='array' and jsonb_array_length(readers) between 1 and 100
    and octet_length(readers::text)<=131072
    and expires_at>created_at and expires_at<=created_at+interval '10 minutes'`,
    ),
    check(
      "launch_review_client_ck",
      sql`client_kind is not null and client_kind in ('desktop','web','mobile')
    and (origin_source='unknown' or (origin_source in ('web','mobile') and origin_source=client_kind)
     or (origin_source in ('unpaired','verified_device') and client_kind='desktop'))
    and (origin_source='verified_device')=(origin_device_id is not null)
    and (origin_device_id is null or client_kind='desktop')`,
    ),
    check(
      "launch_review_lifecycle_ck",
      sql`state in ('pending','consumed','rejected','expired')
    and (state='consumed')=(consumed_tx is not null)
    and (state='pending')=(closed_at is null) and (state='pending')=(protected_input is not null)
    and (protected_input is null or (jsonb_typeof(protected_input)='object'
      and protected_input ?& array['ciphertext','iv','tag']
      and protected_input - array['ciphertext','iv','tag'] = '{}'::jsonb
      and octet_length(protected_input::text)<=524288))`,
    ),
  ],
);

export const workLaunchOrigins = appSchema.table(
  "work_launch_origins",
  {
    ...launchCard(),
    reviewId: uuid("review_id").notNull(),
  },
  (t) => [
    primaryKey({ name: "launch_origin_pk", columns: [t.organizationId, t.workSessionId] }),
    unique("launch_origin_op_uq").on(t.organizationId, t.initiatorId, t.operationId),
    unique("launch_origin_message_uq").on(t.organizationId, t.messageId),
    unique("launch_origin_binding_uq").on(
      t.organizationId,
      t.workSessionId,
      t.conversationId,
      t.messageId,
      t.generation,
    ),
    foreignKey({
      name: "launch_origin_review_fk",
      columns: [
        t.organizationId,
        t.reviewId,
        t.initiatorId,
        t.operationId,
        t.workSessionId,
        t.conversationId,
        t.sourceKind,
      ],
      foreignColumns: [
        workLaunchReviews.organizationId,
        workLaunchReviews.id,
        workLaunchReviews.requesterId,
        workLaunchReviews.operationId,
        workLaunchReviews.sessionId,
        workLaunchReviews.conversationId,
        workLaunchReviews.sourceKind,
      ],
    }),
    foreignKey({
      name: "launch_origin_session_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "launch_origin_notice_fk",
      columns: [t.organizationId, t.conversationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.conversationId, messages.id],
    }),
    foreignKey({
      name: "launch_origin_root_fk",
      columns: [t.organizationId, t.conversationId, t.threadRootId],
      foreignColumns: [messages.organizationId, messages.conversationId, messages.id],
    }),
    check("launch_origin_source_ck", sourceShape),
    check("launch_origin_card_ck", cardShape),
  ],
);

/** A frozen upper bound only. The destination and current source must still permit the operation. */
export const workLaunchReaders = appSchema.table(
  "work_launch_readers",
  {
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    userId: uuid("user_id").notNull(),
    memberId: uuid("member_id").notNull(),
    template: text("template", { enum: ["owner", "collaborator", "viewer"] }).notNull(),
    permissions: text("permissions").array().notNull(),
    sourceAccess: text("source_access", { enum: ["owner", "chat", "view"] }),
    sourceGeneration: text("source_generation"),
  },
  (t) => [
    primaryKey({ name: "launch_reader_pk", columns: [t.organizationId, t.workSessionId, t.userId] }),
    foreignKey({
      name: "launch_reader_origin_fk",
      columns: [t.organizationId, t.workSessionId],
      foreignColumns: [workLaunchOrigins.organizationId, workLaunchOrigins.workSessionId],
    }).onDelete("cascade"),
    foreignKey({
      name: "launch_reader_user_fk",
      columns: [t.organizationId, t.userId, t.memberId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId, orgMembers.id],
    }),
    check(
      "launch_reader_scope_ck",
      sql`template in ('owner','collaborator','viewer') and 'work_session.read'=any(permissions)
     and array_position(permissions,null) is null and cardinality(permissions) between 1 and 32
     and (source_access is null)=(source_generation is null) and (source_access is null or
       (source_access in ('owner','chat','view') and source_generation ~ '^[0-9a-f]{64}$'))
     and (template<>'viewer' or permissions=array['work_session.read']::text[])`,
    ),
  ],
);

/** Revocation removes this receipt before an existing follow can rotate to a new epoch. */
export const workLaunchFollows = appSchema.table(
  "work_launch_follows",
  {
    organizationId: orgId(),
    workSessionId: uuid("work_session_id").notNull(),
    userId: uuid("user_id").notNull(),
    epoch: uuid("epoch").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    messageId: uuid("message_id").notNull(),
    generation: uuid("generation").notNull(),
  },
  (t) => [
    primaryKey({ name: "launch_follow_pk", columns: [t.organizationId, t.workSessionId, t.userId] }),
    foreignKey({
      name: "launch_follow_epoch_fk",
      columns: [t.organizationId, t.workSessionId, t.userId, t.epoch],
      foreignColumns: [
        workSessionFollows.organizationId,
        workSessionFollows.workSessionId,
        workSessionFollows.userId,
        workSessionFollows.epoch,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "launch_follow_origin_fk",
      columns: [t.organizationId, t.workSessionId, t.conversationId, t.messageId, t.generation],
      foreignColumns: [
        workLaunchOrigins.organizationId,
        workLaunchOrigins.workSessionId,
        workLaunchOrigins.conversationId,
        workLaunchOrigins.messageId,
        workLaunchOrigins.generation,
      ],
    }).onDelete("cascade"),
  ],
);

export const workResultCards = appSchema.table(
  "work_result_cards",
  {
    ...launchCard(),
    artifactId: uuid("artifact_id").notNull(),
    artifactVersion: integer("artifact_version").notNull(),
    launchMessageId: uuid("launch_message_id"),
    launchGeneration: uuid("launch_generation"),
  },
  (t) => [
    primaryKey({ name: "work_result_pk", columns: [t.organizationId, t.messageId] }),
    unique("work_result_op_uq").on(t.organizationId, t.initiatorId, t.operationId),
    unique("work_result_artifact_uq").on(t.organizationId, t.artifactId, t.artifactVersion),
    foreignKey({
      name: "work_result_source_fk",
      columns: [t.organizationId, t.workSessionId, t.conversationId, t.launchMessageId, t.launchGeneration],
      foreignColumns: [
        workLaunchOrigins.organizationId,
        workLaunchOrigins.workSessionId,
        workLaunchOrigins.conversationId,
        workLaunchOrigins.messageId,
        workLaunchOrigins.generation,
      ],
    }),
    foreignKey({
      name: "work_result_artifact_fk",
      columns: [t.organizationId, t.workSessionId, t.artifactId, t.artifactVersion, t.initiatorId],
      foreignColumns: [
        sessionArtifacts.organizationId,
        sessionArtifacts.workSessionId,
        sessionArtifacts.id,
        sessionArtifacts.version,
        sessionArtifacts.actorId,
      ],
    }),
    foreignKey({
      name: "work_result_notice_fk",
      columns: [t.organizationId, t.conversationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.conversationId, messages.id],
    }),
    foreignKey({
      name: "work_result_root_fk",
      columns: [t.organizationId, t.conversationId, t.threadRootId],
      foreignColumns: [messages.organizationId, messages.conversationId, messages.id],
    }),
    check("work_result_source_ck", sourceShape),
    check("work_result_card_ck", cardShape),
    check(
      "work_result_ai_ck",
      sql`(source_kind='ai_chat')=(launch_message_id is not null)
    and (launch_message_id is null)=(launch_generation is null)`,
    ),
  ],
);

/** One shared request, private service waits, and an independent card per deciding admin. */
export const advancedConnectionRequests = appSchema.table(
  "advanced_connection_requests",
  {
    id: id(),
    organizationId: orgId(),
    status: text("status", { enum: ["open", "closed"] })
      .notNull()
      .default("open"),
    closedReason: text("closed_reason", { enum: ["key_saved", "no_waiters", "turned_off"] }),
    closedBy: uuid("closed_by"),
    openedAt: ts("opened_at").notNull().defaultNow(),
    closedAt: ts("closed_at"),
  },
  (t) => [
    unique("advanced_connection_requests_org_id_uq").on(t.organizationId, t.id),
    uniqueIndex("advanced_connection_requests_open_uq").on(t.organizationId).where(sql`status='open'`),
    check(
      "advanced_connection_requests_status_ck",
      sql`coalesce(
    (status='open' and closed_reason is null and closed_at is null and closed_by is null)
    or (status='closed' and closed_at is not null and closed_reason in ('key_saved','turned_off','no_waiters')
      and (closed_reason='key_saved')=(closed_by is not null)),false)`,
    ),
  ],
);

export const advancedConnectionWaiters = appSchema.table(
  "advanced_connection_waiters",
  {
    id: id(),
    organizationId: orgId(),
    requestId: uuid("request_id").notNull(),
    userId: uuid("user_id").notNull(),
    toolkit: text("toolkit").notNull(),
    connectRequestId: uuid("connect_request_id").references(() => connectRequests.id, {
      onDelete: "set null",
    }),
    status: text("status", { enum: ["waiting", "released", "cancelled", "expired"] })
      .notNull()
      .default("waiting"),
    createdAt: createdAt(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    foreignKey({
      name: "advanced_connection_waiters_request_fk",
      columns: [t.organizationId, t.requestId],
      foreignColumns: [advancedConnectionRequests.organizationId, advancedConnectionRequests.id],
    }).onDelete("cascade"),
    unique("advanced_connection_waiters_user_toolkit_uq").on(t.requestId, t.userId, t.toolkit),
    index("advanced_connection_waiters_due_idx").on(t.createdAt).where(sql`status='waiting'`),
    check("advanced_connection_waiters_toolkit_ck", sql`toolkit ~ '^[a-z0-9_]{1,64}$'`),
    check(
      "advanced_connection_waiters_status_ck",
      sql`status in ('waiting','released','cancelled','expired') and (status='waiting')=(ended_at is null)`,
    ),
  ],
);

export const advancedConnectionAdminCards = appSchema.table(
  "advanced_connection_admin_cards",
  {
    id: id(),
    organizationId: orgId(),
    requestId: uuid("request_id").notNull(),
    adminUserId: uuid("admin_user_id").notNull(),
    messageId: uuid("message_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "advanced_connection_admin_cards_request_fk",
      columns: [t.organizationId, t.requestId],
      foreignColumns: [advancedConnectionRequests.organizationId, advancedConnectionRequests.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "advanced_connection_admin_cards_message_fk",
      columns: [t.organizationId, t.messageId],
      foreignColumns: [messages.organizationId, messages.id],
    }).onDelete("cascade"),
    unique("advanced_connection_admin_cards_user_uq").on(t.requestId, t.adminUserId),
  ],
);

// 07.44. Private, unreviewed definitions. This table never receives credentials.
// Drizzle emits SET NULL for a whole composite key. The SQL migration narrows
// this to agent_id so removing an agent cannot clear the tenant.
export const apiConnectorDrafts = appSchema.table(
  "api_connector_drafts",
  {
    id: id(),
    organizationId: orgId(),
    ownerUserId: uuid("owner_user_id").notNull(),
    agentId: uuid("agent_id"),
    eventId: uuid("event_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    connectRequestId: uuid("connect_request_id"),
    serverId: uuid("server_id"),
    baseVersionId: uuid("base_version_id"),
    payload: jsonb("payload").notNull(),
    draftSha256: text("draft_sha256").notNull(),
    scan: jsonb("scan").notNull().default([]),
    source: jsonb("source")
      .$type<{
        kind: "openapi" | "docs" | "manual";
        host: string | null;
        /** How many actions the documents it was made from have, together. */
        total?: number;
        /** Those documents, as digests of their addresses: one read again is not counted again. */
        read?: string[];
        /** The documents' words for the permissions of the sign-in, and those the card did not ask for before. */
        scopeNotes?: Record<string, string>;
        newScopes?: string[];
      }>()
      .notNull(),
    outsideContent: boolean("outside_content").notNull(),
    state: text("state", { enum: ["staged", "saved", "superseded", "expired"] })
      .notNull()
      .default("staged"),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    check("api_connector_drafts_size_ck", sql`octet_length(${t.payload}::text)<=262144`),
    check("api_connector_drafts_hash_ck", sql`${t.draftSha256} ~ '^[0-9a-f]{64}$'`),
    check("api_connector_drafts_state_ck", sql`${t.state} in ('staged','saved','superseded','expired')`),
    check("api_connector_drafts_target_ck", sql`(${t.serverId} is null) = (${t.baseVersionId} is null)`),
    foreignKey({
      name: "api_connector_drafts_request_fk",
      columns: [t.organizationId, t.connectRequestId],
      foreignColumns: [connectRequests.organizationId, connectRequests.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "api_connector_drafts_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "api_connector_drafts_version_fk",
      columns: [t.organizationId, t.serverId, t.baseVersionId],
      foreignColumns: [
        apiConnectorVersions.organizationId,
        apiConnectorVersions.serverId,
        apiConnectorVersions.id,
      ],
    }),
    foreignKey({
      name: "api_connector_drafts_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("set null"),
    index("api_connector_drafts_owner_idx").on(t.organizationId, t.ownerUserId, t.createdAt),
    index("api_connector_drafts_event_idx").on(t.organizationId, t.eventId),
  ],
);

// ---------------------------------------------------------------- mini apps made by talking (ADR-0173)

export const apps = appSchema.table(
  "apps",
  {
    id: id(),
    organizationId: orgId(),
    ownerId: uuid("owner_id").notNull(),
    name: text("name").notNull(),
    icon: text("icon").notNull(),
    description: text("description").notNull().default(""),
    /** The newest version. Null only inside the transaction that creates the app. */
    versionId: uuid("version_id"),
    /** What the frame reported while running, newest first; cleared by the next version. */
    problems: jsonb("problems").notNull().default([]),
    /**
     * Somebody other than the owner, or something the owner's agent read elsewhere, has been written into the app's page,
     * name or description, or into its rows and problems. An agent that reads it has read outside content. Never cleared.
     */
    outsideSource: boolean("outside_source").notNull().default(false),
    outsideData: boolean("outside_data").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    archivedAt: ts("archived_at"),
  },
  (t) => [
    unique("apps_org_uq").on(t.organizationId, t.id),
    index("apps_owner_idx").on(t.organizationId, t.ownerId),
    foreignKey({
      name: "apps_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check(
      "apps_text_ck",
      sql`char_length(${t.name}) between 1 and 60 and char_length(${t.icon}) between 1 and 16 and char_length(${t.description})<=300`,
    ),
    check(
      "apps_problems_ck",
      sql`jsonb_typeof(${t.problems})='array' and jsonb_array_length(${t.problems})<=10 and octet_length(${t.problems}::text)<=16384`,
    ),
  ],
);
const madeAppKey = () => ({ organizationId: orgId(), appId: uuid("app_id").notNull() });
const madeAppParent = (name: string, t: { organizationId: AnyPgColumn; appId: AnyPgColumn }) =>
  foreignKey({
    name: `${name}_app_fk`,
    columns: [t.organizationId, t.appId],
    foreignColumns: [apps.organizationId, apps.id],
  }).onDelete("cascade");

/** Immutable. The source is served to the frame of whoever may open the app and to its editors. */
export const appVersions = appSchema.table(
  "app_versions",
  {
    ...madeAppKey(),
    id: id(),
    number: integer("number").notNull(),
    authorId: uuid("author_id").notNull(),
    madeBy: text("made_by", { enum: ["person", "agent", "work_zone"] }).notNull(),
    note: text("note").notNull().default(""),
    source: text("source").notNull(),
    collections: jsonb("collections").notNull(),
    /** Connected services the page may ask for: `{ key, serverId, tools }`. */
    services: jsonb("services").notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [
    madeAppParent("app_versions", t),
    check(
      "app_versions_services_ck",
      sql`jsonb_typeof(${t.services})='array' and jsonb_array_length(${t.services})<=5 and octet_length(${t.services}::text)<=32768`,
    ),
    unique("app_versions_number_uq").on(t.organizationId, t.appId, t.number),
    foreignKey({
      name: "app_versions_author_fk",
      columns: [t.organizationId, t.authorId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check(
      "app_versions_size_ck",
      sql`${t.number}>0 and octet_length(${t.source}) between 1 and 524288 and char_length(${t.note})<=300 and jsonb_typeof(${t.collections})='array' and jsonb_array_length(${t.collections})<=20`,
    ),
    check("app_versions_made_by_ck", sql`${t.madeBy} in ('person','agent','work_zone')`),
  ],
);

/** A person lets an app use one of their accounts of a service, for the tools they saw. Theirs alone (ADR-0186). */
export const appServiceGrants = appSchema.table(
  "app_service_grants",
  {
    ...madeAppKey(),
    userId: uuid("user_id").notNull(),
    serverId: uuid("server_id").notNull(),
    accountId: uuid("account_id").notNull(),
    tools: text("tools").array().notNull(),
    /** Everybody who had written the page they allowed. One more asks again. */
    authorIds: uuid("author_ids").array().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    madeAppParent("app_service_grants", t),
    primaryKey({ columns: [t.organizationId, t.appId, t.userId, t.serverId] }),
    foreignKey({
      name: "app_service_grants_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "app_service_grants_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "app_service_grants_account_fk",
      columns: [t.organizationId, t.accountId],
      foreignColumns: [connectorAccounts.organizationId, connectorAccounts.id],
    }).onDelete("cascade"),
    check("app_service_grants_tools_ck", sql`cardinality(${t.tools}) between 1 and 20`),
  ],
);

/** Who reads, changes and adds rows of one collection. It outlives the version that declared it, as its rows do. */
export const appCollections = appSchema.table(
  "app_collections",
  {
    ...madeAppKey(),
    key: text("key").notNull(),
    sees: text("sees", { enum: ["everyone", "author_and_editors", "author"] }).notNull(),
    changes: text("changes", { enum: ["everyone", "author_and_editors", "author", "editors"] }).notNull(),
    adds: text("adds", { enum: ["everyone", "editors"] }).notNull(),
    active: boolean("active").notNull().default(true),
  },
  (t) => [
    madeAppParent("app_collections", t),
    primaryKey({ columns: [t.organizationId, t.appId, t.key] }),
    check(
      "app_collections_ck",
      sql`${t.key} ~ '^[a-z][a-z0-9_]{0,39}$' and ${t.sees} in ('everyone','author_and_editors','author') and ${t.changes} in ('everyone','author_and_editors','author','editors') and ${t.adds} in ('everyone','editors')`,
    ),
  ],
);

export const appShares = appSchema.table(
  "app_shares",
  {
    ...madeAppKey(),
    targetKind: text("target_kind", { enum: ["person", "team", "organization"] }).notNull(),
    targetId: uuid("target_id").notNull(),
    role: text("role", { enum: ["view", "use", "edit"] }).notNull(),
    grantedBy: uuid("granted_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    madeAppParent("app_shares", t),
    primaryKey({ columns: [t.organizationId, t.appId, t.targetKind, t.targetId] }),
    index("app_shares_target_idx").on(t.organizationId, t.targetKind, t.targetId),
    foreignKey({
      name: "app_shares_granted_by_fk",
      columns: [t.organizationId, t.grantedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    check(
      "app_shares_ck",
      sql`${t.targetKind} in ('person','team','organization') and ${t.role} in ('view','use','edit') and (${t.targetKind}<>'organization' or (${t.targetId}=${t.organizationId} and ${t.role}<>'edit'))`,
    ),
  ],
);

export const appRows = appSchema.table(
  "app_rows",
  {
    ...madeAppKey(),
    collection: text("collection").notNull(),
    id: id(),
    authorId: uuid("author_id").notNull(),
    /** The agent that wrote it for its author; null when the person did. */
    agentId: uuid("agent_id"),
    values: jsonb("values").notNull(),
    /** Set by the database from `values`. */
    bytes: integer("bytes").notNull().default(0),
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    updatedBy: uuid("updated_by").notNull(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    foreignKey({
      name: "app_rows_collection_fk",
      columns: [t.organizationId, t.appId, t.collection],
      foreignColumns: [appCollections.organizationId, appCollections.appId, appCollections.key],
    }).onDelete("cascade"),
    foreignKey({
      name: "app_rows_author_fk",
      columns: [t.organizationId, t.authorId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    foreignKey({
      name: "app_rows_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }),
    index("app_rows_page_idx").on(t.organizationId, t.appId, t.collection, t.createdAt, t.id),
    index("app_rows_changed_idx").on(t.organizationId, t.appId, t.collection, t.updatedAt),
    index("app_rows_deleted_idx").on(t.deletedAt).where(sql`deleted_at is not null`),
    check(
      "app_rows_ck",
      sql`${t.version}>0 and ${t.bytes} between 2 and 65536 and jsonb_typeof(${t.values})='object'`,
    ),
  ],
);

/**
 * A wish to share that somebody has to approve: the owner's agent proposes (the owner decides), or the owner asks for the
 * whole company (an administrator decides). The approval carries the decision; this row is what was asked.
 */
export const appShareRequests = appSchema.table(
  "app_share_requests",
  {
    ...madeAppKey(),
    id: id(),
    requestedBy: uuid("requested_by").notNull(),
    targetKind: text("target_kind", { enum: ["person", "team", "organization"] }).notNull(),
    targetId: uuid("target_id").notNull(),
    role: text("role", { enum: ["view", "use", "edit"] }).notNull(),
    /** Set on an agent's proposal, with its turn. Null on a request to an administrator. */
    agentId: uuid("agent_id"),
    eventId: uuid("event_id"),
    conversationId: uuid("conversation_id"),
    approvalId: uuid("approval_id"),
    createdAt: createdAt(),
    /** Applied, refused, withdrawn or overtaken. */
    closedAt: ts("closed_at"),
  },
  (t) => [
    madeAppParent("app_share_requests", t),
    foreignKey({
      name: "app_share_requests_owner_fk",
      columns: [t.organizationId, t.requestedBy],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    uniqueIndex("app_share_requests_approval_uq").on(t.approvalId),
    // One question to the administrators at a time.
    uniqueIndex("app_share_requests_open_uq")
      .on(t.organizationId, t.appId)
      .where(sql`closed_at is null and agent_id is null`),
    index("app_share_requests_event_idx").on(t.organizationId, t.eventId),
    check(
      "app_share_requests_ck",
      sql`${t.targetKind} in ('person','team','organization') and ${t.role} in ('view','use','edit') and (${t.targetKind}<>'organization' or (${t.targetId}=${t.organizationId} and ${t.role}<>'edit')) and (${t.agentId} is null)=(${t.eventId} is null) and (${t.agentId} is null)=(${t.conversationId} is null) and (${t.agentId} is not null or ${t.targetKind}='organization')`,
    ),
  ],
);

/**
 * A photo or file of a row. Its bytes are in object storage under ids only. Read by whoever reads its row, and before it
 * belongs to one, by the person who added it.
 */
export const appFiles = appSchema.table(
  "app_files",
  {
    ...madeAppKey(),
    id: id(),
    uploaderId: uuid("uploader_id").notNull(),
    rowId: uuid("row_id"),
    name: text("name").notNull(),
    type: text("type").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256"),
    image: boolean("image").notNull().default(false),
    width: integer("width"),
    height: integer("height"),
    /** Null until every byte arrived and was checked. */
    readyAt: ts("ready_at"),
    /** Since when no row holds it. */
    looseAt: ts("loose_at").defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    madeAppParent("app_files", t),
    foreignKey({
      name: "app_files_uploader_fk",
      columns: [t.organizationId, t.uploaderId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    index("app_files_row_idx").on(t.organizationId, t.appId, t.rowId),
    index("app_files_loose_idx").on(t.looseAt).where(sql`loose_at is not null`),
    check(
      "app_files_ck",
      sql`char_length(${t.name}) between 1 and 255 and char_length(${t.type}) between 3 and 127 and ${t.size} between 1 and 26214400 and (${t.rowId} is null)=(${t.looseAt} is not null) and (${t.rowId} is null or ${t.readyAt} is not null)`,
    ),
  ],
);

/** One locked counter row per app; only the database writes it. */
export const appUsage = appSchema.table(
  "app_usage",
  {
    ...madeAppKey(),
    rows: integer("rows").notNull().default(0),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    fileBytes: bigint("file_bytes", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    madeAppParent("app_usage", t),
    primaryKey({ columns: [t.organizationId, t.appId] }),
    check("app_usage_ck", sql`${t.rows} between 0 and 50000 and ${t.bytes} between 0 and 268435456`),
    check("app_usage_files_ck", sql`${t.fileBytes} between 0 and 2147483648`),
  ],
);

/**
 * What the reviewer of an app has under way (ADR-0186): one row per night (`kind` `sort`: the new rows read and grouped)
 * and one per thing worth doing (`item`). Private to the reviewer. Written only by the API's own steps, from what the
 * read-only session answered, the person's decision and the session that followed.
 */
export const appWork = appSchema.table(
  "app_work",
  {
    ...madeAppKey(),
    id: id(),
    userId: uuid("user_id").notNull(),
    automationId: uuid("automation_id"),
    /** The run that opened the night. */
    runId: uuid("run_id"),
    projectId: uuid("project_id").notNull(),
    kind: text("kind", { enum: ["sort", "item"] }).notNull(),
    /**
     * `queued` waits for its session, `running` has one, `ready` has a finding nobody was told, `told` waits for the
     * person, `started` has a session of its own, then `done` or `discarded`. `dropped` with its reason: given up,
     * expired, or its review ended. A night ends `done`.
     */
    state: text("state", {
      enum: ["queued", "running", "ready", "told", "started", "done", "discarded", "dropped"],
    })
      .notNull()
      .default("queued"),
    reason: text("reason"),
    title: text("title").notNull().default(""),
    /** What people wrote, as the sorting put it together. */
    brief: text("brief").notNull().default(""),
    /** 1 is the most urgent. */
    priority: integer("priority").notNull().default(3),
    finding: jsonb("finding").$type<WorkFinding>(),
    prompt: text("prompt"),
    attempts: integer("attempts").notNull().default(0),
    /** The read-only session of the current attempt. */
    lookSessionId: uuid("look_session_id"),
    lookedAt: ts("looked_at"),
    approvalId: uuid("approval_id"),
    /** The session the person started from it. */
    sessionId: uuid("session_id"),
    /** On a night: from when its results may be told, and when they were (or that nothing could be read). */
    tellAt: ts("tell_at"),
    toldAt: ts("told_at"),
    /** On a night: what kept it from working when it was told, so the same trouble is not told every morning. */
    blocked: text("blocked"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    madeAppParent("app_work", t),
    unique("app_work_org_uq").on(t.organizationId, t.appId, t.id),
    foreignKey({
      name: "app_work_user_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }),
    // The migration narrows these to the one column.
    foreignKey({
      name: "app_work_automation_fk",
      columns: [t.organizationId, t.automationId],
      foreignColumns: [automations.organizationId, automations.id],
    }).onDelete("set null"),
    foreignKey({
      name: "app_work_look_fk",
      columns: [t.organizationId, t.lookSessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("set null"),
    foreignKey({
      name: "app_work_session_fk",
      columns: [t.organizationId, t.sessionId],
      foreignColumns: [workSessions.organizationId, workSessions.id],
    }).onDelete("set null"),
    uniqueIndex("app_work_run_uq").on(t.runId).where(sql`kind = 'sort'`),
    uniqueIndex("app_work_approval_uq").on(t.approvalId).where(sql`approval_id is not null`),
    // One look at a time per person and app.
    uniqueIndex("app_work_running_uq").on(t.organizationId, t.appId, t.userId).where(sql`state = 'running'`),
    index("app_work_open_idx").on(t.organizationId, t.userId, t.appId, t.state),
    check(
      "app_work_ck",
      sql`${t.kind} in ('sort','item')
        and ${t.state} in ('queued','running','ready','told','started','done','discarded','dropped')
        and ${t.priority} between 1 and 5 and ${t.attempts} between 0 and 10
        and char_length(${t.title})<=200 and char_length(${t.brief})<=8000
        and (${t.finding} is null or jsonb_typeof(${t.finding})='object')
        and (${t.prompt} is null or char_length(${t.prompt}) between 1 and ${sql.raw(String(PROPOSAL_PROMPT_MAX_CHARS))})
        and (${t.state} not in ('ready','told') or (${t.kind}='item' and ${t.finding} is not null and ${t.prompt} is not null))
        and (${t.kind}='item' or ${t.tellAt} is not null)`,
    ),
  ],
);

/**
 * What Tandem does about one row, beside it: whoever reads the row reads this, and the app cannot write it. A row looked at
 * and left alone is here too, without a state, so nobody looks again until its words change.
 */
export const appWorkRows = appSchema.table(
  "app_work_rows",
  {
    ...madeAppKey(),
    rowId: uuid("row_id")
      .primaryKey()
      .references(() => appRows.id, { onDelete: "cascade" }),
    collection: text("collection").notNull(),
    workId: uuid("work_id").notNull(),
    /** Of the row's words when it was looked at, and the row's version then. */
    seen: text("seen").notNull(),
    version: integer("version").notNull(),
    state: text("state", {
      enum: ["investigating", "investigated", "waiting", "in_progress", "done", "discarded"],
    }),
    sessionId: uuid("session_id"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    madeAppParent("app_work_rows", t),
    foreignKey({
      name: "app_work_rows_work_fk",
      columns: [t.organizationId, t.appId, t.workId],
      foreignColumns: [appWork.organizationId, appWork.appId, appWork.id],
    }).onDelete("cascade"),
    index("app_work_rows_work_idx").on(t.organizationId, t.appId, t.workId),
    check(
      "app_work_rows_ck",
      sql`${t.seen} ~ ${SHA256_HEX} and (${t.state} is null or ${t.state} in ('investigating','investigated','waiting','in_progress','done','discarded'))`,
    ),
  ],
);
