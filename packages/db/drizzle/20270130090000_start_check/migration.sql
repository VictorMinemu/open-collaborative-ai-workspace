-- ADR-0181: a start after outside content is a card, or is judged against the person's own words. Additive.
-- `agent_turns.taint_inherited` is needed because `tainted` alone cannot say whether the turn itself read outside content
-- or only started in a chat that had it: existing rows and any later mark read as "read here" (fail closed).
-- Rollback (as ocw_migrator): DROP TRIGGER agent_turn_taint_read_here ON app.agent_turns; DROP FUNCTION
-- app.agent_turn_taint_read_here(); ALTER TABLE app.agent_turns DROP COLUMN taint_inherited; ALTER TABLE
-- app.work_zone_proposals DROP COLUMN start_review; delete the `start_check` rows of app.usage_attempts and
-- app.ai_usage_records and restore their previous checks; and delete this migration's row.
ALTER TABLE "app"."agent_turns" ADD COLUMN "taint_inherited" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_zone_proposals" ADD COLUMN "start_review" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_zone_proposals" ADD CONSTRAINT "work_zone_proposals_start_review_check" CHECK ("start_review" <@ array['request','project','device','order','unchecked']::text[]);--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" DROP CONSTRAINT "ai_usage_records_kind_check", ADD CONSTRAINT "ai_usage_records_kind_check" CHECK (("kind" in ('chat','title') and "generation_id" is not null and "conversation_id" is not null)
        or ("kind" in ('memory_review','skill_evaluation') and "subject_id" is not null and "generation_id" is null and "conversation_id" is null and ("backend" in ('org_key','mock') or ("backend" = 'pool_chatgpt' and "pool_account_id" is not null)))
        or ("kind" in ('digest','session_summary','invocation','start_check') and "subject_id" is not null and "generation_id" is null)
        or ("kind" = 'work_zone' and "subject_id" is not null and "work_session_id" is not null and "generation_id" is null and "conversation_id" is null)
        or ("kind" = 'agent_turn' and "subject_id" is not null and "generation_id" is null and "conversation_id" is not null)
        or ("kind" = 'agent_chat_title' and "subject_id" is not null and "generation_id" is null));--> statement-breakpoint
ALTER TABLE "app"."usage_attempts" DROP CONSTRAINT "usage_attempts_producer_ck", ADD CONSTRAINT "usage_attempts_producer_ck" CHECK (producer in ('chat','title','agent_chat_title','session_summary','digest','agent_turn','work_zone','private','meeting_minutes','meeting_brief','start_check') and ordinal > 0 and char_length(model_id) between 1 and 256);--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.agent_turn_taint_read_here() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  NEW.taint_inherited := false;
  RETURN NEW;
END
$fn$;--> statement-breakpoint
REVOKE ALL ON FUNCTION app.agent_turn_taint_read_here() FROM PUBLIC;--> statement-breakpoint
CREATE OR REPLACE TRIGGER agent_turn_taint_read_here
  BEFORE UPDATE OF tainted, member_data, session_output_read, taint_inherited ON app.agent_turns
  FOR EACH ROW EXECUTE FUNCTION app.agent_turn_taint_read_here();
