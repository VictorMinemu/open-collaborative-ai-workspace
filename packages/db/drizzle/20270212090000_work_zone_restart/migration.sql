-- ADR-0200: a Work Zone turn cut by a restart waits in its queue, and a start that fails for a moment is tried again.
-- Additive. Rollback (as ocw_migrator): end the waits (UPDATE app.work_prompts SET pause = NULL WHERE pause->>'reason' = 'restart'),
-- put the previous work_prompts_pause_ck back, ALTER TABLE app.work_sessions DROP COLUMN start_wait;
-- ALTER TABLE app.work_zone_policies DROP COLUMN continue_after_restart; and delete this migration's row.
ALTER TABLE "app"."work_prompts" DROP CONSTRAINT "work_prompts_pause_ck";--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompts_pause_ck" CHECK (pause is null or (jsonb_typeof(pause)='object' and jsonb_typeof(pause->'count')='number' and jsonb_typeof(pause->'continues')='boolean' and coalesce(pause->>'reason','usage') in ('usage','account','access','restart')) is true);--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "start_wait" jsonb;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_start_wait_ck" CHECK (start_wait is null or (jsonb_typeof(start_wait)='object' and jsonb_typeof(start_wait->'count')='number') is true);--> statement-breakpoint
CREATE INDEX "work_sessions_start_wait_idx" ON "app"."work_sessions" ("organization_id","device_id") WHERE start_wait is not null;--> statement-breakpoint
ALTER TABLE "app"."work_zone_policies" ADD COLUMN "continue_after_restart" boolean DEFAULT true NOT NULL;
