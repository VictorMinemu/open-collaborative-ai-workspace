import { sql } from "drizzle-orm";
import { foreignKey, integer, jsonb, pgPolicy, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { appSchema, orgMembers } from "./app";

// Clearing a draft removes the payload but retains the revision to reject late writes from other devices.
const owner = sql`owner_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)`;
export const coordinationDrafts = appSchema.table(
  "coordination_drafts",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    organizationId: uuid("organization_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    version: integer("version").notNull().default(1),
    payload: jsonb("payload"),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    pgPolicy("draft_owner", { as: "restrictive", for: "all", to: "ocw_app", using: owner, withCheck: owner }),
    unique("coordination_draft_slot").on(t.organizationId, t.ownerId),
    foreignKey({
      name: "coordination_draft_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
  ],
);
