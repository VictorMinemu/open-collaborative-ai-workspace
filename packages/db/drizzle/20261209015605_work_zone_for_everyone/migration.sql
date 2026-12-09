-- Phase 07.22 (D-01 … D-21; ADR-0057): Work Zone for everyone and teams in view. Two new tables:
-- `app.work_project_creations` (a project a member asked a device to create: the name reservation until the device
-- answers, at most one pending creation per organization, parent unit and lower(name); the clone host only, never a URL;
-- the repo-relative folder only, never an absolute path; states pending / done / failed with named checks; its id is the
-- `project.create` device command's id; the team project unit is created only on success, D-21) and
-- `app.invitation_units` (the unit an invitation from the Teams page joins, one per invitation; the invitation is an
-- auth-plane row, so no foreign key on it). New columns: `devices.project_create_version` (1-100, null = no capability),
-- `project_root_configured`, `project_clone_supported` (default false; written only from the device's own hello) and
-- `project_create_enabled` (default true: the per-device "Members can create projects here" switch);
-- `work_zone_policies.allowed_clone_hosts` (≤ 50, default the four public Git hosts); `work_project_settings.archived_at`,
-- `archived_by` (D-17; a person only with a time). Units, devices and folder rows are referenced by composite
-- (organization, id) foreign keys (FKs bypass RLS); a creation goes with its parent unit, its device, and (done only) its
-- created unit or folder row. Identity model: the `org_units` project id stays the identity of a project and
-- `app.projects` rows stay its folders, linked through `work_project_repos`; no existing row is rewritten.
-- RLS: the generic tenant loop covers both tables; the RESTRICTIVE requester-only policy on creations and the TRUNCATE
-- revoke come from post-migrate.sql.
-- Additive only: new tables, nullable or defaulted columns; no drop, no rename, no rewrite, no data update. N-1 code keeps
-- working (it never reads the new tables or columns, and its writes get the defaults).
-- Chained after 20261208173310_hr_profile_confirms_uq (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): DROP TABLE app.work_project_creations, app.invitation_units (their policies
-- and indexes go with them); drop the added columns (ALTER TABLE app.devices DROP COLUMN project_create_version,
-- project_root_configured, project_clone_supported, project_create_enabled; ALTER TABLE app.work_zone_policies DROP
-- COLUMN allowed_clone_hosts; ALTER TABLE app.work_project_settings DROP COLUMN archived_at, archived_by; their checks
-- go with them); run the previous release's post-migrate; delete this migration's row from drizzle.__drizzle_migrations.
CREATE TABLE "app"."invitation_units" (
	"organization_id" uuid,
	"invitation_id" uuid,
	"unit_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invitation_units_pkey" PRIMARY KEY("organization_id","invitation_id")
);
--> statement-breakpoint
CREATE TABLE "app"."work_project_creations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"parent_unit_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"source" text NOT NULL,
	"clone_host" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"error_code" text,
	"unit_id" uuid,
	"project_id" uuid,
	"folder" text,
	"suffixed" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "work_project_creations_name_ck" CHECK (char_length("name") between 1 and 120),
	CONSTRAINT "work_project_creations_slug_ck" CHECK ("slug" ~ '^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$'),
	CONSTRAINT "work_project_creations_source_ck" CHECK ("source" in ('empty','clone')),
	CONSTRAINT "work_project_creations_clone_host_ck" CHECK (("source" = 'clone') = ("clone_host" is not null) and char_length("clone_host") <= 253),
	CONSTRAINT "work_project_creations_state_ck" CHECK ("state" in ('pending','done','failed')),
	CONSTRAINT "work_project_creations_error_code_ck" CHECK (char_length("error_code") <= 40),
	CONSTRAINT "work_project_creations_done_ck" CHECK ("state" <> 'done' or ("unit_id" is not null and "project_id" is not null)),
	CONSTRAINT "work_project_creations_failed_ck" CHECK ("state" <> 'failed' or "error_code" is not null),
	CONSTRAINT "work_project_creations_folder_ck" CHECK (char_length("folder") <= 200 and left("folder", 1) not in ('/', '~') and strpos("folder", '..') = 0)
);
--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "project_create_version" integer;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "project_root_configured" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "project_clone_supported" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "project_create_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_project_settings" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."work_project_settings" ADD COLUMN "archived_by" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_zone_policies" ADD COLUMN "allowed_clone_hosts" text[] DEFAULT '{github.com,gitlab.com,bitbucket.org,codeberg.org}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "invitation_units_unit_idx" ON "app"."invitation_units" ("organization_id","unit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_project_creations_pending_name_uq" ON "app"."work_project_creations" ("organization_id","parent_unit_id",lower("name")) WHERE state = 'pending';--> statement-breakpoint
CREATE INDEX "work_project_creations_requester_idx" ON "app"."work_project_creations" ("organization_id","requested_by","state");--> statement-breakpoint
CREATE INDEX "work_project_creations_device_idx" ON "app"."work_project_creations" ("organization_id","device_id","state");--> statement-breakpoint
ALTER TABLE "app"."invitation_units" ADD CONSTRAINT "invitation_units_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."invitation_units" ADD CONSTRAINT "invitation_units_unit_fk" FOREIGN KEY ("organization_id","unit_id") REFERENCES "app"."org_units"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD CONSTRAINT "work_project_creations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD CONSTRAINT "work_project_creations_parent_fk" FOREIGN KEY ("organization_id","parent_unit_id") REFERENCES "app"."org_units"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD CONSTRAINT "work_project_creations_device_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "app"."devices"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD CONSTRAINT "work_project_creations_unit_fk" FOREIGN KEY ("organization_id","unit_id") REFERENCES "app"."org_units"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD CONSTRAINT "work_project_creations_project_fk" FOREIGN KEY ("organization_id","project_id","device_id") REFERENCES "app"."projects"("organization_id","id","device_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_project_create_version_ck" CHECK ("project_create_version" is null or "project_create_version" between 1 and 100);--> statement-breakpoint
ALTER TABLE "app"."work_project_settings" ADD CONSTRAINT "work_project_settings_archived_ck" CHECK ("archived_by" is null or "archived_at" is not null);--> statement-breakpoint
ALTER TABLE "app"."work_zone_policies" ADD CONSTRAINT "work_zone_policies_allowed_clone_hosts_ck" CHECK (cardinality("allowed_clone_hosts") <= 50);