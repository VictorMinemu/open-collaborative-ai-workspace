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
 */
const TURN_ORIGIN_KINDS = [
  "mention",
  "reply_mode",
  "automation",
  "automation_item",
  "consult",
  "work_session",
  "task",
  "chat_open",
  "question_answer",
  "onboarding",
  "import",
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
  (t) => [index("audit_events_org_time_idx").on(t.organizationId, t.occurredAt)],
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
    index("messages_conv_seq_idx").on(t.organizationId, t.conversationId, t.seq),
    /** Target of `board_cards_message_fk` (Phase 07.1): a card's root message lives in the card's board channel. */
    unique("messages_id_conversation_uq").on(t.id, t.conversationId),
    /** Target of composite keys that carry the organization (FKs bypass RLS), e.g. `agent_chain_hops_question_fk`. */
    unique("messages_org_id_uq").on(t.organizationId, t.id),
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
  },
  (t) => [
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
  },
  (t) => [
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
    index("agent_tool_calls_org_event_idx").on(t.organizationId, t.eventId),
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
  "org_secret",
  "per_member_oauth",
  "per_member_secret",
  "org_oauth",
  "org_client_credentials",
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
 * server before 07.4); `per_member_oauth` / `per_member_secret` = each member's own connection
 * (`connector_connections`), called only through the API's connector proxy and never rendered into the cell, so the
 * stdio sandbox (which only gets org headers) can never be per-member.
 * Phase 07.14 (D-01): `org_oauth` / `org_client_credentials` = one account the organization connects
 * (`connector_org_connections`), also called only through the proxy, so the stdio sandbox refuses them too.
 */
export const mcpServers = appSchema.table(
  "mcp_servers",
  {
    id: id(),
    organizationId: orgId(),
    name: text("name").notNull(),
    /** Immutable OpenClaw server name `m` + 8 hex chars (tool names are `<safe>__<tool>`). */
    safeName: text("safe_name").notNull(),
    transport: text("transport", { enum: ["streamable-http", "sse", "sandboxed-stdio"] }).notNull(),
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
  },
  (t) => [
    uniqueIndex("mcp_servers_org_safe_name_uq").on(t.organizationId, t.safeName),
    /** Phase 07.6: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("mcp_servers_org_id_uq").on(t.organizationId, t.id),
    check("mcp_servers_transport_check", sql`${t.transport} in ('streamable-http','sse','sandboxed-stdio')`),
    check("mcp_servers_status_check", sql`${t.status} in ('pending','probing','ready','error')`),
    check("mcp_servers_auth_mode_check", sql`${t.authMode} in (${sqlList(MCP_AUTH_MODES)})`),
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
  "provider_api_key",
  "mcp_credential",
  "user_model_credential",
  "connector_credential",
  "vault_item",
  "browser_session",
  "webhook_secret",
  "pool_token",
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
     * `<orgId>:<userId>:connector:<serverId>` and referenced by `connector_connections.secret_id`. Phase 07.14 (D-06):
     * also the organization's own connector account, sealed with AAD `<orgId>:org:connector:<serverId>` and referenced
     * by `connector_org_connections.secret_id` (a member AAD's second segment is a user UUID, never the literal `org`).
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

// ---------------------------------------------------------------- devices & projects

/** The permission mode ladder (P-03); every mode column carries this check. */
const PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto", "fullAccess"] as const;
const modeCheck = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} in ('default','acceptEdits','plan','auto','fullAccess')`);

export const devices = appSchema.table(
  "devices",
  {
    id: id(),
    organizationId: orgId(),
    ownerUserId: uuid("owner_user_id").notNull(),
    name: text("name").notNull(),
    platform: text("platform").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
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
    /**
     * Phase 07.27 (D-23; UI-SPEC R17): the skills bundle version the daemon supports (`hello.skills`); null = a daemon
     * that cannot load a bundle, so its sessions show "Update the runtime to use skills". Written only from the
     * device's own hello, never from a web route.
     */
    skillsVersion: integer("skills_version"),
  },
  (t) => [
    index("devices_org_idx").on(t.organizationId),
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
    modeCheck("devices_share_max_mode_ck", t.shareMaxMode),
    check("devices_host_kind_ck", sql`${t.hostKind} in ('desktop','service')`),
    /** Phase 07.5: target of composite foreign keys that carry the organization (FKs bypass RLS). */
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

export const deviceEnrollments = appSchema.table(
  "device_enrollments",
  {
    codeHash: text("code_hash").primaryKey(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("device_enrollments_org_idx").on(t.organizationId)],
);

/** NO absolute path column, ever (AGENTS principle 7). `local_id` is the daemon's opaque id. */
export const projects = appSchema.table(
  "projects",
  {
    id: id(),
    organizationId: orgId(),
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
    createdAt: createdAt(),
    /** Set when the device stops announcing the project; sessions keep their history. */
    removedAt: ts("removed_at"),
  },
  (t) => [
    uniqueIndex("projects_device_local_uq").on(t.deviceId, t.localId),
    /** Phase 07.5: target of composite foreign keys that carry the organization and the project's device. */
    unique("projects_org_id_device_uq").on(t.organizationId, t.id, t.deviceId),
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

export const workSessions = appSchema.table(
  "work_sessions",
  {
    id: id(),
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
    status: text("status", {
      enum: [
        "provisioning",
        "idle",
        "running",
        "waiting_approval",
        "host_offline",
        "completed",
        "failed",
        "archived",
      ],
    })
      .notNull()
      .default("provisioning"),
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
  },
  (t) => [
    index("work_sessions_org_idx").on(t.organizationId, t.projectId),
    // 06.1: attachment routes find the session of a `work_session` conversation on every preview.
    index("work_sessions_conversation_idx").on(t.organizationId, t.conversationId),
    modeCheck("work_sessions_permission_mode_ck", t.permissionMode),
    check("work_sessions_title_source_ck", sql`${t.titleSource} in ('user','heuristic','auto')`),
    check("work_sessions_visibility_ck", sql`${t.visibility} in ('owner','project','teams','people')`),
    /** Phase 07.5: target of composite foreign keys that carry the organization (FKs bypass RLS). */
    unique("work_sessions_org_id_uq").on(t.organizationId, t.id),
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
    requestedBy: uuid("requested_by").notNull(),
    /** The team or department the project is created in. */
    parentUnitId: uuid("parent_unit_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    name: text("name").notNull(),
    /** The project folder's slug (`folderSlug` grammar); the device may suffix it on collision (`suffixed`). */
    slug: text("slug").notNull(),
    source: text("source", { enum: ["empty", "clone"] }).notNull(),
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
    check("work_project_creations_source_ck", sql`${t.source} in ('empty','clone')`),
    check(
      "work_project_creations_clone_host_ck",
      sql`(${t.source} = 'clone') = (${t.cloneHost} is not null) and char_length(${t.cloneHost}) <= 253`,
    ),
    check("work_project_creations_state_ck", sql`${t.state} in ('pending','done','failed')`),
    check("work_project_creations_error_code_ck", sql`char_length(${t.errorCode}) <= 40`),
    check(
      "work_project_creations_done_ck",
      sql`${t.state} <> 'done' or (${t.unitId} is not null and ${t.projectId} is not null)`,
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

export const workPrompts = appSchema.table(
  "work_prompts",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id")
      .notNull()
      .references(() => workSessions.id, { onDelete: "cascade" }),
    authorUserId: uuid("author_user_id").notNull(),
    originDeviceId: uuid("origin_device_id"),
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
  },
  (t) => [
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

export const workApprovals = appSchema.table(
  "work_approvals",
  {
    id: id(),
    organizationId: orgId(),
    workSessionId: uuid("work_session_id")
      .notNull()
      .references(() => workSessions.id, { onDelete: "cascade" }),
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
  (t) => [index("work_approvals_session_idx").on(t.organizationId, t.workSessionId)],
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
      sql`(${t.workPromptId} is null and ${t.agentId} is not null and ${t.eventId} is not null) or (${t.workPromptId} is not null and ${t.agentId} is null and ${t.eventId} is null and ${t.direction} = 'to_device')`,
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
        // 07.18 (D-02, PD-10): Codex slot sign-in and sign-out; type-level only, as above.
        "account.login",
        "account.logout",
        // 07.22 (D-07): device-level project folder creation; type-level only, as above.
        "project.create",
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
  (t) => [index("device_commands_device_status_idx").on(t.organizationId, t.deviceId, t.status, t.createdAt)],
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
     * chat an import from another assistant opened for its review; its ref is the import).
     */
    originKind: text("origin_kind", { enum: ["human", "dm", "chat_open", "automation", "import"] }).notNull(),
    /**
     * The opening turn's event id for `chat_open`, the automation id for `automation`, the import id
     * (`assistant_imports.id`) for `import`; a plain ledger id.
     */
    originRef: uuid("origin_ref"),
    /** D-03: the idempotency key of a bot-opened chat (`<eventId>:<key>`), unique per agent; null otherwise. */
    openKey: text("open_key"),
    /** D-14: the opening turn had read outside content, so the chat starts tainted. */
    tainted: boolean("tainted").notNull().default(false),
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
    /** D-03: the daily count of chats an agent opened (`AGENT_CHAT_OPEN_DAILY_CAP`). */
    index("agent_chats_chat_open_day_idx")
      .on(t.organizationId, t.agentId, t.createdAt)
      .where(sql`origin_kind = 'chat_open'`),
    check("agent_chats_title_check", sql`char_length(${t.title}) between 1 and 80`),
    check("agent_chats_title_source_check", sql`${t.titleSource} in ('pending','auto','agent','user')`),
    check("agent_chats_emoji_check", sql`${t.emoji} ~ '^[a-z_]{1,32}$'`),
    check(
      "agent_chats_origin_kind_check",
      sql`${t.originKind} in ('human','dm','chat_open','automation','import')`,
    ),
    check(
      "agent_chats_origin_ref_check",
      sql`${t.originKind} not in ('chat_open','automation','import') or ${t.originRef} is not null`,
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
  "onboarding.paused",
  "connector.proposed",
  "connector.approved",
  "connector.rejected",
  "connector.expired",
  "skill.offered",
  "skill.required",
  "skill.review_requested",
  "skill.review_decided",
] as const;
const MUTABLE_NOTICE_KINDS_SQL = sql.raw(`(${MUTABLE_NOTICE_KINDS.map((k) => `'${k}'`).join(",")})`);
/** The notice sources (D-06); `follow_up` is reserved for E7 (no producer yet). */
const NOTICE_SOURCES_SQL = sql.raw(`('agent','automation','task','reminder','system','follow_up')`);
/** What a notice's source reference names, by stable id. */
const NOTICE_SOURCE_REF_TYPES_SQL = sql.raw(
  `('agent_turn','automation','automation_run','bot_task','pool_account','conversation')`,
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
      enum: ["agent_turn", "automation", "automation_run", "bot_task", "pool_account", "conversation"],
    }),
    sourceRefId: uuid("source_ref_id"),
    title: text("title").notNull(),
    body: text("body"),
    linkKind: text("link_kind", {
      enum: [
        "conversation",
        "message",
        "automation",
        "scheduled",
        "account_pool",
        "connector_proposal",
        "connector",
        "skill",
        "skill_review",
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
    check("notices_title_len_check", sql`char_length(${t.title}) between 1 and 120`),
    check("notices_body_len_check", sql`${t.body} is null or char_length(${t.body}) <= 500`),
    // NULL-safe: a null `link_kind` matches only the first branch (no ids), never an unknown comparison.
    check(
      "notices_link_check",
      sql`(${t.linkKind} is null and ${t.linkConversationId} is null and ${t.linkRefId} is null)
        or (${t.linkKind} is not null
          and ((${t.linkKind} = 'conversation' and ${t.linkConversationId} is not null and ${t.linkRefId} is null)
            or (${t.linkKind} = 'message' and ${t.linkConversationId} is not null and ${t.linkRefId} is not null)
            or (${t.linkKind} in ('automation','scheduled','connector_proposal','connector','skill','skill_review')
              and ${t.linkConversationId} is null and ${t.linkRefId} is not null)
            or (${t.linkKind} = 'account_pool' and ${t.linkConversationId} is null and ${t.linkRefId} is null)))`,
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

/**
 * Phase 07.24 (D-08, D-18, D-32; ADR-0060): a person's own preferences in one organization. `time_zone` is the IANA
 * zone every schedule, reminder, snooze and digest of the person uses (validated by the API with `isKnownTimeZone`;
 * null = not set yet, the web sets it from the browser on first use). The daily digest is off by default, at 09:00 in
 * that zone; `last_digest_on` is the local date of the last digest composed (the sweep's idempotency).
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
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    check(
      "person_preferences_time_zone_len_check",
      sql`${t.timeZone} is null or char_length(${t.timeZone}) between 1 and 64`,
    ),
    check("person_preferences_digest_time_check", sql`${t.digestTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
  ],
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
    unique("saved_files_org_id_owner_uq").on(t.organizationId, t.id, t.ownerUserId),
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
    root: text("root", { enum: ["memory", "sandbox", "attachment", "saved"] }).notNull(),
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
    check("message_file_refs_root_check", sql`${t.root} in ('memory','sandbox','attachment','saved')`),
    check(
      "message_file_refs_locator_check",
      sql`(${t.root} = 'memory' and ${t.memoryFileId} is not null and ${t.memoryScopeId} is not null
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
      enum: ["chat", "title", "digest", "session_summary", "work_zone", "agent_chat_title"],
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
     * chat as the subject and no generation.
     */
    check(
      "ai_usage_records_kind_check",
      sql`(${t.kind} in ('chat','title') and ${t.generationId} is not null and ${t.conversationId} is not null)
        or (${t.kind} in ('digest','session_summary') and ${t.subjectId} is not null and ${t.generationId} is null)
        or (${t.kind} = 'work_zone' and ${t.subjectId} is not null and ${t.workSessionId} is not null and ${t.generationId} is null and ${t.conversationId} is null)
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
      sql`${t.kind} in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft')`,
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
    cardWarnings: text("card_warnings").array().notNull().default(sql`'{}'::text[]`),
    consumedAt: ts("consumed_at"),
    appliedAt: ts("applied_at"),
    resultCode: text("result_code"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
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
    organizationId: orgId(),
    scopeId: uuid("scope_id")
      .notNull()
      .references(() => memoryScopes.id, { onDelete: "cascade" }),
    personalOwnerUserId: uuid("personal_owner_user_id"),
    fileId: uuid("file_id").references(() => memoryFiles.id, { onDelete: "set null" }),
    path: text("path").notNull(),
    op: text("op", { enum: ["create", "replace", "append"] }).notNull(),
    baseVersion: integer("base_version"),
    content: text("content").notNull(),
    contentSha256: text("content_sha256").notNull(),
    findings: jsonb("findings").$type<Array<Record<string, unknown>>>().notNull().default([]),
    readerCount: integer("reader_count").notNull(),
    tainted: boolean("tainted").notNull(),
    reason: text("reason"),
    requestedByAgentId: uuid("requested_by_agent_id").references(() => agents.id, { onDelete: "cascade" }),
    requestedForUserId: uuid("requested_for_user_id"),
    eventId: uuid("event_id"),
    conversationId: uuid("conversation_id"),
    createdAt: createdAt(),
  },
  (t) => [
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
 * A member's own connection to a per-member connector (D-01, CONN-01/02): one per (organization, member, connector).
 * The token bundle or key is the sealed `secret_id` row (kind `connector_credential`); this row holds only state and
 * display metadata. `account_label` is display only (an ID token's email / preferred_username, UI-SPEC R1);
 * `last_error` is a short error code (never provider text) that drives `reconnectReason` (UI-SPEC R2).
 */
export const connectorConnections = appSchema.table(
  "connector_connections",
  {
    id: id(),
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    serverId: uuid("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["connected", "needs_reconnect"] }).notNull(),
    secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
    issuer: text("issuer"),
    clientId: text("client_id"),
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
    accountLabel: text("account_label"),
    accessExpiresAt: ts("access_expires_at"),
    lastError: text("last_error"),
    connectedAt: ts("connected_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [
    unique("connector_connections_org_user_server_uq").on(t.organizationId, t.userId, t.serverId),
    index("connector_connections_server_idx").on(t.serverId),
    check("connector_connections_status_check", sql`${t.status} in ('connected','needs_reconnect')`),
    check(
      "connector_connections_account_label_len_check",
      sql`${t.accountLabel} is null or char_length(${t.accountLabel}) <= 200`,
    ),
    check(
      "connector_connections_last_error_len_check",
      sql`${t.lastError} is null or char_length(${t.lastError}) <= 64`,
    ),
  ],
);

/**
 * Phase 07.14 (D-06): the one account an organization connects for an `org_oauth` / `org_client_credentials` server, at
 * most one per (organization, server). Unlike `connector_connections` it belongs to the organization, not to a member:
 * it is read inside the tenant (tenant RLS from post-migrate.sql, no owner-only policy, no SECURITY DEFINER function).
 * The token bundle (or the client-credentials secret and token) is the sealed `secret_id` row in `app.secrets` (kind
 * `connector_credential`, AAD `<orgId>:org:connector:<serverId>`); this row holds only state and display metadata.
 * `method` = how it was connected; `token_endpoint` = the client-credentials token URL (discovered or entered);
 * `connected_by` = the admin who connected it (no FK, like `connector_connections.user_id`); `last_error` = a short
 * code, never provider text. The composite FK carries the organization (FKs bypass RLS, the 07.6 precedent).
 */
export const connectorOrgConnections = appSchema.table(
  "connector_org_connections",
  {
    id: id(),
    organizationId: orgId(),
    serverId: uuid("server_id").notNull(),
    method: text("method", { enum: ["oauth", "client_credentials"] }).notNull(),
    status: text("status", { enum: ["connected", "needs_reconnect"] }).notNull(),
    secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
    issuer: text("issuer"),
    clientId: text("client_id"),
    tokenEndpoint: text("token_endpoint"),
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
    accountLabel: text("account_label"),
    accessExpiresAt: ts("access_expires_at"),
    lastError: text("last_error"),
    connectedBy: uuid("connected_by"),
    connectedAt: ts("connected_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [
    unique("connector_org_connections_org_server_uq").on(t.organizationId, t.serverId),
    foreignKey({
      name: "connector_org_connections_mcp_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    check("connector_org_connections_status_check", sql`${t.status} in ('connected','needs_reconnect')`),
    check("connector_org_connections_method_check", sql`${t.method} in ('oauth','client_credentials')`),
    check(
      "connector_org_connections_account_label_len_check",
      sql`${t.accountLabel} is null or char_length(${t.accountLabel}) <= 200`,
    ),
    check(
      "connector_org_connections_last_error_len_check",
      sql`${t.lastError} is null or char_length(${t.lastError}) <= 64`,
    ),
    check(
      "connector_org_connections_client_id_len_check",
      sql`${t.clientId} is null or char_length(${t.clientId}) <= 256`,
    ),
    check(
      "connector_org_connections_token_endpoint_len_check",
      sql`${t.tokenEndpoint} is null or char_length(${t.tokenEndpoint}) <= 2000`,
    ),
  ],
);

/**
 * A member's explicit, audited choice to let a bot use their account (a connector or a personal key) in one shared
 * conversation (D-03, CONN-03). `readers_at_grant` = how many people could read the results when they chose. One
 * ACTIVE share per (member, conversation, resource); a revoke frees the slot. `resource_id` is an `mcp_servers` or
 * `vault_items` id per `resource_kind` (checked by the API; deleting the resource leaves an inert row).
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
    valueUpdatedAt: ts("value_updated_at").notNull().defaultNow(),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [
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
    scopeUnitId: uuid("scope_unit_id"),
    toolPattern: text("tool_pattern").notNull(),
    mode: text("mode", { enum: ["never", "always", "when_tainted"] }).notNull(),
    approverKind: text("approver_kind", { enum: ["requester", "users", "unit_leads", "admins"] })
      .notNull()
      .default("requester"),
    approverUserIds: uuid("approver_user_ids").array().notNull().default(sql`'{}'::uuid[]`),
    version: integer("version").notNull().default(1),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // Composite with the organization (FKs bypass RLS): a rule never names another organization's unit.
    foreignKey({
      name: "tool_approval_policies_unit_fk",
      columns: [t.organizationId, t.scopeUnitId],
      foreignColumns: [orgUnits.organizationId, orgUnits.id],
    }).onDelete("cascade"),
    unique("tool_approval_policies_scope_pattern_uq")
      .on(t.organizationId, t.scopeUnitId, t.toolPattern)
      .nullsNotDistinct(),
    /** Target of `tool_call_approvals_policy_fk`. */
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
    createdAt: createdAt(),
  },
  (t) => [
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
    createdAt: createdAt(),
    /** Phase 07.16 (D-18): the proposing turn had read outside content (its card says so). Set once, at insert. */
    tainted: boolean("tainted").notNull().default(false),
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
    maxSandboxes: integer("max_sandboxes").notNull().default(10),
    maxBrowsers: integer("max_browsers").notNull().default(3),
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
      sql`${t.maxSandboxes} between 0 and 100 and ${t.maxBrowsers} between 0 and 50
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
    siteKey: text("site_key").notNull(),
    secretId: uuid("secret_id").notNull(),
    createdAt: createdAt(),
    lastUsedAt: ts("last_used_at"),
    expiresAt: ts("expires_at").notNull(),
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
    unique("browser_sessions_owner_site_uq").on(t.organizationId, t.userId, t.agentId, t.siteKey),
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
    unique("browser_signin_requests_event_uq").on(t.organizationId, t.eventId, t.contextId),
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
  },
  (t) => [
    unique("automations_org_id_uq").on(t.organizationId, t.id),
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
    // Phase 07.17 (D-02, D-16, PD-05): fan-out only where no outside content arrives with the trigger.
    check(
      "automations_fan_out_check",
      sql`not ${t.fanOutEnabled} or (${t.actionKind} = 'agent_turn' and ${t.triggerKind} = 'schedule'
          and ${t.targetKind} in ('channel','board'))`,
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
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    runAsUserId: uuid("run_as_user_id").notNull(),
    /** The proposing turn (`agent_turns.event_id`). */
    eventId: uuid("event_id").notNull(),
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
  },
  (t) => [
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
 * Phase 07.26 (D-29, D-30, D-31, D-45): a bot's fixed account on a per-member MCP server (`per_member_oauth`,
 * `per_member_secret`), at most one per (organization, agent, server). The token bundle or key is the sealed
 * `secret_id` row (kind `connector_credential`, AAD `<org>:agent:<agentId>:connector:<serverId>`, a SecretReference
 * only); this row holds state and display metadata, mirroring `connector_connections` (`connected_as` is display only,
 * `last_error` a short code, never provider text). Goes with its bot and its server (composite keys: foreign keys
 * bypass RLS). Tenant-only: any asker's proxy transaction reads the bot's account (D-29, D-31); writes only through
 * routes that check D-30; `app.clear_connector_bot_connections` clears them on a server change or a bot deletion (D-45).
 */
export const connectorBotConnections = appSchema.table(
  "connector_bot_connections",
  {
    id: id(),
    organizationId: orgId(),
    agentId: uuid("agent_id").notNull(),
    serverId: uuid("server_id").notNull(),
    status: text("status", { enum: ["pending", "connected", "needs_reconnect"] }).notNull(),
    secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
    /** Who connected it (no FK, like `connector_org_connections.connected_by`). */
    connectedBy: uuid("connected_by"),
    connectedAs: text("connected_as"),
    issuer: text("issuer"),
    clientId: text("client_id"),
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
    accessExpiresAt: ts("access_expires_at"),
    lastError: text("last_error"),
    connectedAt: ts("connected_at").notNull().defaultNow(),
    lastUsedAt: ts("last_used_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("connector_bot_connections_uq").on(t.organizationId, t.agentId, t.serverId),
    foreignKey({
      name: "connector_bot_connections_agent_fk",
      columns: [t.organizationId, t.agentId],
      foreignColumns: [agents.organizationId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "connector_bot_connections_mcp_server_fk",
      columns: [t.organizationId, t.serverId],
      foreignColumns: [mcpServers.organizationId, mcpServers.id],
    }).onDelete("cascade"),
    /** The clearing by server (D-45). */
    index("connector_bot_connections_server_idx").on(t.serverId),
    check(
      "connector_bot_connections_status_check",
      sql`${t.status} in ('pending','connected','needs_reconnect')`,
    ),
    check(
      "connector_bot_connections_label_len_check",
      sql`${t.connectedAs} is null or char_length(${t.connectedAs}) <= 200`,
    ),
    check(
      "connector_bot_connections_last_error_len_check",
      sql`${t.lastError} is null or char_length(${t.lastError}) <= 64`,
    ),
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
    /** The creator and owner (D-05); never moves. A plain id: a published skill outlives its publisher. */
    ownerUserId: uuid("owner_user_id").notNull(),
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
    /** Team, company and project names: one per scope and unit. */
    uniqueIndex("skills_scoped_name_uq")
      .on(t.organizationId, t.scope, sql`coalesce(${t.scopeUnitId}, ${NIL_UUID})`, t.name)
      .where(sql`scope <> 'personal'`),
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
    authorUserId: uuid("author_user_id").notNull(),
    authorAgentId: uuid("author_agent_id"),
    origin: text("origin", { enum: ["editor", "agent", "import"] }).notNull(),
    outsideContent: boolean("outside_content").notNull().default(false),
    reviewedAt: ts("reviewed_at"),
    reviewedBy: uuid("reviewed_by"),
    scan: jsonb("scan").$type<Record<string, unknown>>().notNull().default({}),
    fileCount: integer("file_count").notNull().default(0),
    bytes: integer("bytes").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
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
    check("skill_versions_origin_check", sql`${t.origin} in ('editor','agent','import')`),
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
