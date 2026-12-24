import type { CompanyStep, DepartmentStatus, DepartmentStep } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { appSchema, orgMembers, orgUnits } from "./app";

const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const member = sql`exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)`;
const audience = sql`${member} and (unit_id is null or exists(select 1 from app.unit_memberships u where u.unit_id=company_procedures.unit_id and u.user_id=nullif(current_setting('app.user_id',true),'')::uuid))`;
export const companyProcedures = appSchema.table(
  "company_procedures",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull(),
    unitId: uuid("unit_id").references(() => orgUnits.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    key: text("key").notNull(),
    version: integer("version").notNull(),
    editions: jsonb("editions").$type<CompanyStep[][]>().notNull(),
  },
  (t) => [
    pgPolicy("procedure_audience", {
      as: "restrictive",
      for: "all",
      to: "ocw_app",
      using: audience,
      withCheck: audience,
    }),
    unique("procedure_identity").on(t.organizationId, t.id),
    unique("procedure_name").on(t.organizationId, t.unitId, t.key).nullsNotDistinct(),
    check("procedure_versions", sql`version between 1 and 100 and jsonb_array_length(editions)=version`),
  ],
);
const owner = sql`owner_id=nullif(current_setting('app.user_id',true),'')::uuid and ${member}`;
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" }).notNull().defaultNow();
export const departmentRuns = appSchema.table(
  "department_runs",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    requestId: uuid("request_id").notNull(),
    definitionId: uuid("definition_id").notNull(),
    definitionVersion: integer("definition_version").notNull(),
    name: text("name").notNull(),
    reference: text("reference").notNull(),
    variant: text("variant", { enum: ["internal", "external"] }).notNull(),
    recipients: uuid("recipients").array().notNull(),
    steps: jsonb("steps").$type<DepartmentStep[]>().notNull(),
    status: text("status").$type<DepartmentStatus>().notNull(),
    receipt: text("receipt"),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at"),
    updatedAt: ts("updated_at"),
  },
  (t) => [
    pgPolicy("run_owner", { as: "restrictive", for: "all", to: "ocw_app", using: owner, withCheck: owner }),
    unique("run_replay").on(t.organizationId, t.ownerId, t.requestId),
    index("run_recent").on(t.ownerId, t.updatedAt),
    foreignKey({
      name: "run_procedure_fk",
      columns: [t.organizationId, t.definitionId],
      foreignColumns: [companyProcedures.organizationId, companyProcedures.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "run_owner_fk",
      columns: [t.organizationId, t.ownerId],
      foreignColumns: [orgMembers.organizationId, orgMembers.userId],
    }).onDelete("cascade"),
    check(
      "run_valid",
      sql`version>0 and definition_version>0 and jsonb_array_length(steps) between 1 and 12 and status in ('active','blocked','completed','recovery','cancelled')`,
    ),
  ],
);
