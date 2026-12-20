CREATE TABLE "app"."work_session_follows" (
	"organization_id" uuid,
	"work_session_id" uuid,
	"user_id" uuid,
	"epoch" uuid DEFAULT uuidv7() NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "work_follow_pk" PRIMARY KEY("organization_id","work_session_id","user_id"),
	CONSTRAINT "work_follow_history_ck" CHECK (revision > 0 and (revoked_at is null or revoked_at >= started_at))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "notices_follow_source_uq" ON "app"."notices" ("organization_id","user_id","source_ref_id",split_part(dedupe_key, ':', 2)) WHERE kind = 'work_session.follow';--> statement-breakpoint
CREATE INDEX "work_follow_member_idx" ON "app"."work_session_follows" ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "work_follow_live_idx" ON "app"."work_session_follows" ("organization_id","work_session_id","user_id") WHERE revoked_at is null;--> statement-breakpoint
ALTER TABLE "app"."work_session_follows" ADD CONSTRAINT "work_session_follows_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_follows" ADD CONSTRAINT "work_follow_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_follows" ADD CONSTRAINT "work_follow_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."notices" ADD CONSTRAINT "notices_follow_check" CHECK (case when kind = 'work_session.follow' then
        source = 'system' and agent_id is null and body is null and title = 'A session you follow has an update'
        and link_kind is not distinct from 'work_session' and link_ref_id is not null
        and source_ref_type is not distinct from 'work_session_event' and source_ref_id is not null
        and dedupe_key is not null and split_part(dedupe_key, ':', 3) = source_ref_id::text
        and dedupe_key ~ '^work_session[.]follow:(waiting_approval|task_completed|task_failed|mention|prompt_completed|device_disconnected):[0-9a-f-]{36}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        else source_ref_type is distinct from 'work_session_event' end);--> statement-breakpoint
ALTER TABLE "app"."notice_mutes" DROP CONSTRAINT "notice_mutes_kind_check", ADD CONSTRAINT "notice_mutes_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','system.agent_chat_opened','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','work_session.scratch_expiring','messaging.assigned','meeting.due','usage.budget','work_session.follow'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','approval.waiting','work_session.scratch_expiring','messaging.assigned','meeting.due','usage.budget','work_session.follow'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_source_ref_check", ADD CONSTRAINT "notices_source_ref_check" CHECK (("source_ref_type" is null) = ("source_ref_id" is null)
        and ("source_ref_type" is null or "source_ref_type" in ('agent_turn','automation','automation_run','bot_task','pool_account','conversation','follow_up','meeting_occurrence','usage_band','work_session_event')));