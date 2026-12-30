-- ADR-0178: a Work Zone turn that lost its usage or its credential waits in its own queue and continues there.
-- Additive. Rollback (as ocw_migrator): DROP FUNCTION app.due_work_pause_orgs(uuid); ALTER TABLE app.work_prompts DROP COLUMN pause;
-- ALTER TABLE app.work_sessions DROP COLUMN relaunch; and delete this migration's row.
ALTER TABLE "app"."work_prompts" ADD COLUMN "pause" jsonb;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "relaunch" text;--> statement-breakpoint
CREATE INDEX "work_prompts_paused_idx" ON "app"."work_prompts" ("organization_id","work_session_id") WHERE status='queued' and pause is not null;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompts_pause_ck" CHECK (pause is null or (jsonb_typeof(pause)='object' and jsonb_typeof(pause->'count')='number' and jsonb_typeof(pause->'continues')='boolean' and coalesce(pause->>'reason','usage') in ('usage','account','access')) is true);