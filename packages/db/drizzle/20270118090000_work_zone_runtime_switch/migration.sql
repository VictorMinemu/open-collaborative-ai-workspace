ALTER TABLE "app"."work_prompts" ADD COLUMN "source_session_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "pending_runtime" jsonb;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "parent_session_id" uuid;--> statement-breakpoint
CREATE INDEX "work_sessions_parent_idx" ON "app"."work_sessions" ("organization_id","parent_session_id") WHERE parent_session_id is not null;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_parent_fk" FOREIGN KEY ("organization_id","parent_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE SET NULL ("parent_session_id");--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_pending_runtime_ck" CHECK (pending_runtime is null or (pending_runtime->>'runtime' in ('claude-code','codex')) is true);--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_parent_ck" CHECK (parent_session_id is distinct from id);