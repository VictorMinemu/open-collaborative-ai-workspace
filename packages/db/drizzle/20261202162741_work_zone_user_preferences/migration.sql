-- Phase 07.13.1.1.3 (D-01; ADR-0050): a member's Work Zone start preference. `app.work_zone_user_preferences` holds,
-- per member and organization, the permission mode their new Work Zone sessions are preselected in, whether their last
-- used mode wins over it, and that last used mode (written only by the API). It only preselects the New session
-- dialog; every start mode is still decided by the API (ADR-0012). No row = the defaults.
-- Additive only: one new table; no drop, no rename, no rewrite, no data update, so N-1 code keeps working (it never
-- reads the table).
-- RLS: the generic tenant loop and the owner-only policy (`personal_owner_only`) are applied by post-migrate.sql.
-- Chained after 20261201161257_session_settled (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): DROP TABLE app.work_zone_user_preferences; (its policies go with it) and
-- delete this migration's row from drizzle.__drizzle_migrations.
CREATE TABLE "app"."work_zone_user_preferences" (
	"organization_id" uuid,
	"user_id" uuid,
	"default_permission_mode" text DEFAULT 'default' NOT NULL,
	"remember_last_mode" boolean DEFAULT true NOT NULL,
	"last_permission_mode" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_zone_user_preferences_pkey" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "work_zone_user_preferences_default_mode_ck" CHECK ("default_permission_mode" in ('default','acceptEdits','plan','auto','fullAccess')),
	CONSTRAINT "work_zone_user_preferences_last_mode_ck" CHECK ("last_permission_mode" in ('default','acceptEdits','plan','auto','fullAccess'))
);
--> statement-breakpoint
ALTER TABLE "app"."work_zone_user_preferences" ADD CONSTRAINT "work_zone_user_preferences_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;