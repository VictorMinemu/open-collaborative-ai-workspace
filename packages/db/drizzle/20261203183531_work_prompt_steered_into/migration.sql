-- Phase 07.13.1.1.4 (D-01, D-03; ADR-0051): steer a queued Work Zone prompt into the running turn. `app.work_prompts`
-- gains `steered_into` (the in-flight prompt of the same session this one was steered into; set by the steer route,
-- kept when the device confirms the join, cleared when the prompt starts as its own turn or goes back to the queue).
-- Read with the prompt rows, so no index; no FK (a prompt of the same session, removed with it by the session cascade,
-- written only by the API). The table's RLS and grants already cover a new column, so post-migrate.sql is unchanged.
-- Additive only: one nullable column; no drop, no rename, no rewrite, no data update, so N-1 code keeps working.
-- Chained after 20261202162741_work_zone_user_preferences (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): ALTER TABLE app.work_prompts DROP COLUMN steered_into; and delete this
-- migration's row from drizzle.__drizzle_migrations.
ALTER TABLE "app"."work_prompts" ADD COLUMN "steered_into" uuid;
