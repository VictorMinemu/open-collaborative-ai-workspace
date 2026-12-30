CREATE TABLE "app"."app_work" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"automation_id" uuid,
	"run_id" uuid,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"title" text DEFAULT '' NOT NULL,
	"brief" text DEFAULT '' NOT NULL,
	"priority" integer DEFAULT 3 NOT NULL,
	"finding" jsonb,
	"prompt" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"look_session_id" uuid,
	"looked_at" timestamp with time zone,
	"approval_id" uuid,
	"session_id" uuid,
	"tell_at" timestamp with time zone,
	"told_at" timestamp with time zone,
	"blocked" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_work_org_uq" UNIQUE("organization_id","app_id","id"),
	CONSTRAINT "app_work_ck" CHECK ("kind" in ('sort','item')
        and "state" in ('queued','running','ready','told','started','done','discarded','dropped')
        and "priority" between 1 and 5 and "attempts" between 0 and 10
        and char_length("title")<=200 and char_length("brief")<=8000
        and ("finding" is null or jsonb_typeof("finding")='object')
        and ("prompt" is null or char_length("prompt") between 1 and 50000)
        and ("state" not in ('ready','told') or ("kind"='item' and "finding" is not null and "prompt" is not null))
        and ("kind"='item' or "tell_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."app_work_rows" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"row_id" uuid PRIMARY KEY,
	"collection" text NOT NULL,
	"work_id" uuid NOT NULL,
	"seen" text NOT NULL,
	"version" integer NOT NULL,
	"state" text,
	"session_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_work_rows_ck" CHECK ("seen" ~ '^[0-9a-f]{64}$' and ("state" is null or "state" in ('investigating','investigated','waiting','in_progress','done','discarded')))
);
--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "app_review" jsonb;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "app_review" jsonb;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "read_only_version" integer;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "read_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_zone_proposals" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "app"."work_zone_proposals" ADD COLUMN "finding" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "app_work_run_uq" ON "app"."app_work" ("run_id") WHERE kind = 'sort';--> statement-breakpoint
CREATE UNIQUE INDEX "app_work_approval_uq" ON "app"."app_work" ("approval_id") WHERE approval_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "app_work_running_uq" ON "app"."app_work" ("organization_id","app_id","user_id") WHERE state = 'running';--> statement-breakpoint
CREATE INDEX "app_work_open_idx" ON "app"."app_work" ("organization_id","user_id","app_id","state");--> statement-breakpoint
CREATE INDEX "app_work_rows_work_idx" ON "app"."app_work_rows" ("organization_id","app_id","work_id");--> statement-breakpoint
CREATE UNIQUE INDEX "automations_app_review_uq" ON "app"."automations" ("organization_id",(app_review->>'appId')) WHERE app_review is not null and ended_at is null;--> statement-breakpoint
ALTER TABLE "app"."app_work" ADD CONSTRAINT "app_work_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_work" ADD CONSTRAINT "app_work_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_work" ADD CONSTRAINT "app_work_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."app_work" ADD CONSTRAINT "app_work_automation_fk" FOREIGN KEY ("organization_id","automation_id") REFERENCES "app"."automations"("organization_id","id") ON DELETE SET NULL ("automation_id");--> statement-breakpoint
ALTER TABLE "app"."app_work" ADD CONSTRAINT "app_work_look_fk" FOREIGN KEY ("organization_id","look_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE SET NULL ("look_session_id");--> statement-breakpoint
ALTER TABLE "app"."app_work" ADD CONSTRAINT "app_work_session_fk" FOREIGN KEY ("organization_id","session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE SET NULL ("session_id");--> statement-breakpoint
ALTER TABLE "app"."app_work_rows" ADD CONSTRAINT "app_work_rows_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_work_rows" ADD CONSTRAINT "app_work_rows_row_id_app_rows_id_fkey" FOREIGN KEY ("row_id") REFERENCES "app"."app_rows"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_work_rows" ADD CONSTRAINT "app_work_rows_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_work_rows" ADD CONSTRAINT "app_work_rows_work_fk" FOREIGN KEY ("organization_id","app_id","work_id") REFERENCES "app"."app_work"("organization_id","app_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_app_review_check" CHECK ("app_review" is null or (jsonb_typeof("app_review") = 'object' and "action_kind" = 'agent_turn'
          and "schedule_kind" = 'cron' and "target_kind" = 'dm' and "watch" is null and "source_kind" is null));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_app_review_check" CHECK ("app_review" is null or (jsonb_typeof("app_review") = 'object' and "action_kind" = 'agent_turn'
          and "trigger_kind" = 'schedule' and "schedule_kind" = 'cron' and "target_kind" = 'dm'
          and "dm_delivery" = 'new_chat' and "watch" is null and "source_kind" is null
          and not "fan_out_enabled"));--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_read_only_version_ck" CHECK ("read_only_version" is null or "read_only_version" between 1 and 100);--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_read_only_ck" CHECK (not "read_only" or ("runtime" = 'claude-code' and "permission_mode" = 'plan' and not "worktree"));--> statement-breakpoint
ALTER TABLE "app"."work_zone_proposals" ADD CONSTRAINT "work_zone_proposals_finding_ck" CHECK (("title" is null) = ("finding" is null) and ("title" is null or ("tainted"
        and char_length("title") between 1 and 200 and jsonb_typeof("finding") = 'object')));