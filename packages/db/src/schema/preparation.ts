import type { PreparationBrief } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  jsonb,
  pgPolicy,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents, appSchema, orgMembers } from "./app";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const owner = sql`owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)`;

// One current consent per recipient. Keep superseded request ids to reject delayed enable retries.
// No message bodies, model output or agent chat contents enter this ledger.
export const preparationGrants = appSchema.table(
  "preparation_grants",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    requestId: uuid("request_id").notNull(),
    startedAt: ts("started_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    briefs: jsonb("briefs").$type<PreparationBrief[]>().notNull().default([]),
  },
  (t) => [
    pgPolicy("preparation_owner", {
      as: "restrictive",
      for: "all",
      to: "ocw_app",
      using: owner,
      withCheck: sql`${owner}
    and exists (select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid)`,
    }),
    foreignKey({
      name: "preparation_member_fk",
      columns: [t.organizationId, t.ownerUserId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "preparation_agent_fk",
      columns: [t.organizationId, t.agentId, t.ownerUserId],
      foreignColumns: [agents.organizationId, agents.id, agents.ownerUserId],
    }).onDelete("cascade"),
    unique("preparation_once").on(t.organizationId, t.ownerUserId, t.requestId),
    uniqueIndex("preparation_current").on(t.organizationId, t.ownerUserId).where(sql`revoked_at is null`),
    check(
      "preparation_window",
      sql`expires_at > started_at and expires_at <= started_at + interval '30 minutes'`,
    ),
    check("preparation_quota", sql`jsonb_typeof(briefs) = 'array' and jsonb_array_length(briefs) <= 3`),
  ],
);
