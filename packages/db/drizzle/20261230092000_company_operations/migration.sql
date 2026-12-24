CREATE TABLE "app"."company_procedures" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"unit_id" uuid,
	"name" text NOT NULL,
	"key" text NOT NULL,
	"version" integer NOT NULL,
	"editions" jsonb NOT NULL,
	CONSTRAINT "procedure_identity" UNIQUE("organization_id","id"),
	CONSTRAINT "procedure_name" UNIQUE NULLS NOT DISTINCT("organization_id","unit_id","key"),
	CONSTRAINT "procedure_versions" CHECK (version between 1 and 100 and jsonb_array_length(editions)=version)
);
--> statement-breakpoint
ALTER TABLE "app"."company_procedures" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."department_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"definition_id" uuid NOT NULL,
	"definition_version" integer NOT NULL,
	"name" text NOT NULL,
	"reference" text NOT NULL,
	"variant" text NOT NULL,
	"recipients" uuid[] NOT NULL,
	"steps" jsonb NOT NULL,
	"status" text NOT NULL,
	"receipt" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_replay" UNIQUE("organization_id","owner_id","request_id"),
	CONSTRAINT "run_valid" CHECK (version>0 and definition_version>0 and jsonb_array_length(steps) between 1 and 12 and status in ('active','blocked','completed','recovery','cancelled'))
);
--> statement-breakpoint
ALTER TABLE "app"."department_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "run_recent" ON "app"."department_runs" ("owner_id","updated_at");--> statement-breakpoint
ALTER TABLE "app"."company_procedures" ADD CONSTRAINT "company_procedures_unit_id_org_units_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "app"."org_units"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."department_runs" ADD CONSTRAINT "run_procedure_fk" FOREIGN KEY ("organization_id","definition_id") REFERENCES "app"."company_procedures"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."department_runs" ADD CONSTRAINT "run_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "procedure_audience" ON "app"."company_procedures" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null) and (unit_id is null or exists(select 1 from app.unit_memberships u where u.unit_id=company_procedures.unit_id and u.user_id=nullif(current_setting('app.user_id',true),'')::uuid))) WITH CHECK (exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null) and (unit_id is null or exists(select 1 from app.unit_memberships u where u.unit_id=company_procedures.unit_id and u.user_id=nullif(current_setting('app.user_id',true),'')::uuid)));--> statement-breakpoint
CREATE POLICY "run_owner" ON "app"."department_runs" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (owner_id=nullif(current_setting('app.user_id',true),'')::uuid and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (owner_id=nullif(current_setting('app.user_id',true),'')::uuid and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));