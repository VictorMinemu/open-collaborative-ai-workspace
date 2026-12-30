-- ADR-0198 (37-01, 37-02): a Pulse like a person. The company's switch (off everywhere), one row per person that keeps
-- their decision whatever agents they have, one row per wake, what the agent has on its mind and keyed hashes of what was
-- told. The checks of turn origins and usage kinds gain a value. Additive.
-- `pulse_enrollments.stopped_at` tells two causes of a switched-off row apart. Its owner's stop is audited as
-- `background.pulse_disable` with the version it wrote; `app.suspend_background` (lost access, disabled agent) raises
-- the version, writes last_result 'interrupted' and is not audited against the row. No other code switches one off, and
-- none is created off. Only the first is a no.
-- Rollback (as ocw_migrator): DROP TABLE app.pulse_told, app.pulse_matters, app.pulse_wakes, app.pulse_people; drop the
-- functions app.claim_pulse_looks, app.pulse_candidates and app.pulse_actor, the columns pulse_enrollments.stopped_at and
-- bot_policies.pulse_enabled, put back the previous app.suspend_background, delete the rows with origin 'pulse' or usage
-- 'pulse_check', put back the four previous checks, and delete this migration's row.
CREATE TABLE "app"."pulse_matters" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"pulse_id" uuid NOT NULL,
	"what" text NOT NULL,
	"why" text,
	"look_at" timestamp with time zone,
	"tainted" boolean NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_matters_state_ck" CHECK (state in ('open','done','dropped') and (state='open')=(closed_at is null)
 and char_length(what) between 1 and 200 and (why is null or char_length(why) between 1 and 300))
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_matters" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."pulse_people" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid,
	"state" text NOT NULL,
	"decided_by" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"plan" jsonb NOT NULL,
	"conversation_id" uuid,
	"card_message_id" uuid,
	"paused_until" date,
	"look_at" timestamp with time zone,
	"wake_at" timestamp with time zone,
	"news_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reads_day" date,
	"reads" integer DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_people_person_uq" UNIQUE("organization_id","user_id"),
	CONSTRAINT "pulse_people_id_uq" UNIQUE("organization_id","user_id","id"),
	CONSTRAINT "pulse_people_state_ck" CHECK (version>0 and decided_by in ('default','person') and case state
 when 'off' then decided_by='person' and look_at is null and wake_at is null
 when 'waiting' then agent_id is not null and look_at is not null
 when 'on' then agent_id is not null and look_at is not null
 else false end),
	CONSTRAINT "pulse_people_plan_ck" CHECK (jsonb_typeof(plan)='object' and plan ?& array['days','start','end','timeZone','messagesPerDay','wakesPerDay']
 and (plan->>'messagesPerDay')::int between 1 and 10 and (plan->>'wakesPerDay')::int between 1 and 12)
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_people" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."pulse_told" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"pulse_id" uuid NOT NULL,
	"key_hash" text NOT NULL,
	"state_hash" text,
	"told_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_told_key_uq" UNIQUE("organization_id","user_id","key_hash"),
	CONSTRAINT "pulse_told_hash_ck" CHECK (key_hash ~ '^[0-9a-f]{64}$' and (state_hash is null or state_hash ~ '^[0-9a-f]{64}$'))
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_told" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."pulse_wakes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"pulse_id" uuid NOT NULL,
	"cause" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"reason" text,
	"event_id" uuid NOT NULL,
	"tainted" boolean NOT NULL,
	"pending" jsonb,
	"verdict" text,
	"message_id" uuid,
	"day" date NOT NULL,
	"due_at" timestamp with time zone,
	"lease_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "pulse_wakes_event_uq" UNIQUE("organization_id","event_id"),
	CONSTRAINT "pulse_wakes_state_ck" CHECK (cause in ('introduction','planned','news') and state in ('running','reported','done','failed','cancelled')
 and ((state in ('done','failed','cancelled'))=(finished_at is not null)) and (reason is null or reason ~ '^[a-z_]{1,40}$')
 and (state<>'reported' or pending is not null) and (verdict is null or verdict in ('send','wait','unchecked'))
 and (pending is null or octet_length(pending::text)<=32768))
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."bot_policies" ADD COLUMN "pulse_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ADD COLUMN "stopped_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "pulse_matters_open_idx" ON "app"."pulse_matters" ("organization_id","user_id","look_at") WHERE state='open';--> statement-breakpoint
CREATE INDEX "pulse_people_look_idx" ON "app"."pulse_people" ("look_at","id") WHERE look_at is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "pulse_wakes_open_uq" ON "app"."pulse_wakes" ("organization_id","user_id") WHERE state in ('running','reported');--> statement-breakpoint
CREATE INDEX "pulse_wakes_day_idx" ON "app"."pulse_wakes" ("organization_id","user_id","day");--> statement-breakpoint
ALTER TABLE "app"."pulse_matters" ADD CONSTRAINT "pulse_matters_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_matters" ADD CONSTRAINT "pulse_matters_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_matters" ADD CONSTRAINT "pulse_matters_person_fk" FOREIGN KEY ("organization_id","user_id","pulse_id") REFERENCES "app"."pulse_people"("organization_id","user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_people" ADD CONSTRAINT "pulse_people_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_people" ADD CONSTRAINT "pulse_people_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_told" ADD CONSTRAINT "pulse_told_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_told" ADD CONSTRAINT "pulse_told_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_told" ADD CONSTRAINT "pulse_told_person_fk" FOREIGN KEY ("organization_id","user_id","pulse_id") REFERENCES "app"."pulse_people"("organization_id","user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ADD CONSTRAINT "pulse_wakes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ADD CONSTRAINT "pulse_wakes_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ADD CONSTRAINT "pulse_wakes_personal_fk" FOREIGN KEY ("organization_id","agent_id","user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ADD CONSTRAINT "pulse_wakes_person_fk" FOREIGN KEY ("organization_id","user_id","pulse_id") REFERENCES "app"."pulse_people"("organization_id","user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ADD CONSTRAINT "pulse_enrollments_stopped_ck" CHECK (not enabled or stopped_at is null);--> statement-breakpoint
ALTER TABLE "app"."agent_turns" DROP CONSTRAINT "agent_turns_origin_kind_check", ADD CONSTRAINT "agent_turns_origin_kind_check" CHECK ("origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','workspace_mcp','task','chat_open','question_answer','onboarding','import','person_request','pulse'));--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" DROP CONSTRAINT "ai_usage_records_kind_check", ADD CONSTRAINT "ai_usage_records_kind_check" CHECK (("kind" in ('chat','title') and "generation_id" is not null and "conversation_id" is not null)
        or ("kind" in ('memory_review','skill_evaluation') and "subject_id" is not null and "generation_id" is null and "conversation_id" is null and ("backend" in ('org_key','mock') or ("backend" = 'pool_chatgpt' and "pool_account_id" is not null)))
        or ("kind" in ('digest','session_summary','invocation','start_check','pulse_check') and "subject_id" is not null and "generation_id" is null)
        or ("kind" = 'work_zone' and "subject_id" is not null and "work_session_id" is not null and "generation_id" is null and "conversation_id" is null)
        or ("kind" = 'agent_turn' and "subject_id" is not null and "generation_id" is null and "conversation_id" is not null)
        or ("kind" = 'agent_chat_title' and "subject_id" is not null and "generation_id" is null));--> statement-breakpoint
ALTER TABLE "app"."messages" DROP CONSTRAINT "messages_origin_kind_check", ADD CONSTRAINT "messages_origin_kind_check" CHECK ("origin_kind" is null or "origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','workspace_mcp','task','chat_open','question_answer','onboarding','import','person_request','pulse'));--> statement-breakpoint
ALTER TABLE "app"."usage_attempts" DROP CONSTRAINT "usage_attempts_producer_ck", ADD CONSTRAINT "usage_attempts_producer_ck" CHECK (producer in ('chat','title','agent_chat_title','session_summary','digest','agent_turn','work_zone','private','meeting_minutes','meeting_brief','start_check','pulse_check') and ordinal > 0 and char_length(model_id) between 1 and 256);--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_matters" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_people" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "pulse_people_agent" ON "app"."pulse_people" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (true) WITH CHECK (agent_id is null or exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_told" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_wakes" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_personal" ON "app"."pulse_wakes" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (true) WITH CHECK (exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));--> statement-breakpoint
UPDATE app.pulse_enrollments e SET stopped_at = now()
WHERE NOT e.enabled AND (
  e.last_result IS DISTINCT FROM 'interrupted'
  OR EXISTS (
    SELECT FROM app.audit_events a
    WHERE a.organization_id = e.organization_id AND a.action = 'background.pulse_disable' AND a.result = 'success'
      AND a.resource_id = e.id::text AND a.metadata->>'version' = e.version::text));
