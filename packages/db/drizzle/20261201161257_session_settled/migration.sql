-- Phase 07.13.1.1.2 (D-01, D-03; ADR-0049): the settled state of a Work Zone session. `app.work_sessions` gains
-- `settled_at` (when a person or the session's agent marked the session settled; null = not settled), cleared by a new
-- prompt, a queued prompt that starts and Move back to active. Read with the session row, so no index; the table's RLS
-- and grants already cover a new column, so post-migrate.sql is unchanged.
-- Additive only: one nullable column; no drop, no rename, no rewrite, no data update, so N-1 code keeps working.
-- Chained after 20261130144046_pool_keepalive (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): ALTER TABLE app.work_sessions DROP COLUMN settled_at; and delete this
-- migration's row from drizzle.__drizzle_migrations.
ALTER TABLE "app"."work_sessions" ADD COLUMN "settled_at" timestamp with time zone;
