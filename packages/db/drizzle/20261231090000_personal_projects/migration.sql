CREATE TABLE "app"."project_grants" (
	"organization_id" uuid NOT NULL,
	"project_id" uuid,
	"device_id" uuid NOT NULL,
	"principal_kind" text,
	"principal_id" uuid,
	"max_mode" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	CONSTRAINT "project_grants_pkey" PRIMARY KEY("project_id","principal_kind","principal_id"),
	CONSTRAINT "project_grants_principal_kind_ck" CHECK ("principal_kind" in ('user','unit')),
	CONSTRAINT "project_grants_max_mode_ck" CHECK ("max_mode" in ('default','acceptEdits','plan','auto','fullAccess'))
);
--> statement-breakpoint
ALTER TABLE "app"."projects" ADD COLUMN "personal" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ALTER COLUMN "parent_unit_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "project_grants_principal_idx" ON "app"."project_grants" ("organization_id","principal_kind","principal_id");--> statement-breakpoint
ALTER TABLE "app"."project_grants" ADD CONSTRAINT "project_grants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."project_grants" ADD CONSTRAINT "project_grants_project_fk" FOREIGN KEY ("organization_id","project_id","device_id") REFERENCES "app"."projects"("organization_id","id","device_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."projects" ADD CONSTRAINT "projects_personal_check" CHECK (not "personal" or ("kind" = 'folder' and "created_by" is not null));--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" DROP CONSTRAINT "work_project_creations_done_ck", ADD CONSTRAINT "work_project_creations_done_ck" CHECK ("state" <> 'done' or (("unit_id" is not null or "parent_unit_id" is null) and "project_id" is not null));