import { sql } from "drizzle-orm";
import { check, foreignKey, integer, pgPolicy, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { agents, appSchema } from "./app";
import { coordinationCases } from "./background";

// A binding is a personal observation, never a grant to the other participant.
// Keep a version-only tombstone on withdrawal so old confirmations cannot recreate it.
const participant = sql`user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists(
 select 1 from app.coordination_cases c where c.id=case_id
 and c.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and nullif(current_setting('app.user_id',true),'')::uuid in (c.sender_id,c.recipient_id))`;
export const coordinationSourceProofs = appSchema.table(
  "coordination_source_proofs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => coordinationCases.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull(),
    sourceKind: text("source_kind", { enum: ["board", "mail", "webhook"] }),
    sourceId: uuid("source_id"),
    sourceVersion: text("source_version"),
    caseVersion: integer("case_version").notNull(),
    version: integer("version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [
    pgPolicy("source_proof_owner", {
      as: "restrictive",
      for: "all",
      to: "ocw_app",
      using: participant,
      withCheck: sql`${participant} and exists (select 1 from app.agents a where
 a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid)`,
    }),
    foreignKey({
      name: "source_proof_agent_fk",
      columns: [t.organizationId, t.agentId, t.userId],
      foreignColumns: [agents.organizationId, agents.id, agents.ownerUserId],
    }).onDelete("cascade"),
    unique("source_proof_once").on(t.organizationId, t.userId, t.caseId),
    check(
      "source_proof_valid",
      sql`case_version>0 and version>0 and ((source_kind is null and source_id is null and source_version is null)
 or (source_kind is not null and source_kind in ('board','mail','webhook') and source_id is not null))`,
    ),
  ],
);
