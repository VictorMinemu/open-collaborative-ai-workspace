import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { appSchema, orgMembers } from "./app";
import { coordinationCases } from "./background";

const viewer = sql.raw("nullif(current_setting('app.user_id',true),'')::uuid");
const activeViewer = sql`exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=${viewer} and m.deactivated_at is null)`;
const participants = sql`${viewer} in (sender_id,recipient_id) and ${activeViewer}`;
const owner = sql`${viewer} = owner_id and ${activeViewer}`;

/**
 * ADR-0151: the way one coordination case travels through both people's agents. One row per relayed case (same id).
 * Readable by its two people only, never by an admin. Conversation, message, agent and event ids are plain ledger ids:
 * the row outlives a deleted chat or agent, and every use re-resolves them.
 */
export const personRequests = appSchema.table(
  "person_requests",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    senderId: uuid("sender_id").notNull(),
    recipientId: uuid("recipient_id").notNull(),
    kind: text("kind", { enum: ["notice", "question", "request"] }).notNull(),
    phase: text("phase", {
      enum: [
        "queued",
        "waiting",
        "working",
        "approval",
        "review",
        "answered",
        "declined",
        "withdrawn",
        "noted",
      ],
    })
      .notNull()
      .default("queued"),
    /** Where it was asked: null when the sender used the home desk outside a chat. */
    fromAgentId: uuid("from_agent_id"),
    fromConversationId: uuid("from_conversation_id"),
    fromEventId: uuid("from_event_id"),
    /** The recipient's side: their agent, their standing chat with it about this person, and the card there. */
    toAgentId: uuid("to_agent_id").notNull(),
    toConversationId: uuid("to_conversation_id"),
    cardMessageId: uuid("card_message_id"),
    /** The run turn working on it now or last. */
    runEventId: uuid("run_event_id"),
    runs: integer("runs").notNull().default(0),
    /** The answer, or in `review` the draft only its owner is shown. */
    answer: text("answer"),
    answeredBy: text("answered_by", { enum: ["person", "agent"] }),
    /** The run read an account the sender may not use, so its answer needs the owner's Send. */
    privateSource: boolean("private_source").notNull().default(false),
    /** The first such account. Reading any other service from then on needs its owner. */
    privateAccountId: uuid("private_account_id"),
    hold: text("hold", { enum: ["private_source", "secret", "confirm"] }),
    failure: text("failure", { enum: ["failed", "stopped", "limit", "unavailable", "needs_person"] }),
    /** The sender was already told once that it did not work. */
    failureTold: boolean("failure_told").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [
    pgPolicy("person_request_participants", {
      as: "restrictive",
      for: "all",
      to: "ocw_app",
      using: participants,
      withCheck: participants,
    }),
    foreignKey({
      name: "person_requests_case_fk",
      columns: [t.organizationId, t.id],
      foreignColumns: [coordinationCases.organizationId, coordinationCases.id],
    }).onDelete("cascade"),
    index("person_requests_sender_idx").on(t.organizationId, t.senderId, t.createdAt),
    index("person_requests_recipient_idx").on(t.organizationId, t.recipientId, t.createdAt),
    unique("person_requests_run_uq").on(t.organizationId, t.runEventId),
    check("person_requests_people_ck", sql`sender_id <> recipient_id`),
    check("person_requests_kind_ck", sql`kind in ('notice','question','request')`),
    check(
      "person_requests_phase_ck",
      sql`phase in ('queued','waiting','working','approval','review','answered','declined','withdrawn','noted')
 and (phase not in ('answered','review') or answer is not null) and (phase <> 'noted' or kind = 'notice')`,
    ),
    check(
      "person_requests_codes_ck",
      sql`(answered_by is null or answered_by in ('person','agent'))
 and (hold is null or hold in ('private_source','secret','confirm'))
 and (failure is null or failure in ('failed','stopped','limit','unavailable','needs_person'))`,
    ),
    check("person_requests_answer_ck", sql`answer is null or char_length(answer) between 1 and 6000`),
    check("person_requests_runs_ck", sql`runs between 0 and 50`),
  ],
);

/** ADR-0151: what one person lets their agent do with another's requests. No row = ask. Only the owner reads or writes it. */
export const personTrust = appSchema.table(
  "person_trust",
  {
    organizationId: uuid("organization_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    personId: uuid("person_id").notNull(),
    level: text("level", { enum: ["always", "ask", "notify"] }).notNull(),
    setVia: text("set_via", { enum: ["chat", "card", "settings"] }).notNull(),
    /** Set by chat only: the level before, and the receipt in the chat that can bring it back. */
    previous: text("previous", { enum: ["always", "ask", "notify"] }),
    receiptMessageId: uuid("receipt_message_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "person_trust_pk", columns: [t.organizationId, t.ownerId, t.personId] }),
    pgPolicy("person_trust_owner", {
      as: "restrictive",
      for: "all",
      to: "ocw_app",
      using: owner,
      withCheck: owner,
    }),
    ...(
      [
        ["owner", t.ownerId],
        ["person", t.personId],
      ] as const
    ).map(([name, col]) =>
      foreignKey({
        name: `person_trust_${name}_fk`,
        columns: [t.organizationId, col],
        foreignColumns: [orgMembers.organizationId, orgMembers.userId],
      }).onDelete("cascade"),
    ),
    index("person_trust_person_idx").on(t.organizationId, t.personId),
    check("person_trust_self_ck", sql`owner_id <> person_id`),
    check(
      "person_trust_level_ck",
      sql`level in ('always','ask','notify') and (previous is null or previous in ('always','ask','notify'))`,
    ),
    check("person_trust_via_ck", sql`set_via in ('chat','card','settings')`),
  ],
);
