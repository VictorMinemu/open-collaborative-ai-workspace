CREATE TABLE "app"."person_requests" (
	"id" uuid PRIMARY KEY,
	"organization_id" uuid NOT NULL,
	"sender_id" uuid NOT NULL,
	"recipient_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"phase" text DEFAULT 'queued' NOT NULL,
	"from_agent_id" uuid,
	"from_conversation_id" uuid,
	"from_event_id" uuid,
	"to_agent_id" uuid NOT NULL,
	"to_conversation_id" uuid,
	"card_message_id" uuid,
	"run_event_id" uuid,
	"runs" integer DEFAULT 0 NOT NULL,
	"answer" text,
	"answered_by" text,
	"private_source" boolean DEFAULT false NOT NULL,
	"private_account_id" uuid,
	"hold" text,
	"failure" text,
	"failure_told" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "person_requests_run_uq" UNIQUE("organization_id","run_event_id"),
	CONSTRAINT "person_requests_people_ck" CHECK (sender_id <> recipient_id),
	CONSTRAINT "person_requests_kind_ck" CHECK (kind in ('notice','question','request')),
	CONSTRAINT "person_requests_phase_ck" CHECK (phase in ('queued','waiting','working','approval','review','answered','declined','withdrawn','noted')
 and (phase not in ('answered','review') or answer is not null) and (phase <> 'noted' or kind = 'notice')),
	CONSTRAINT "person_requests_codes_ck" CHECK ((answered_by is null or answered_by in ('person','agent'))
 and (hold is null or hold in ('private_source','secret','confirm'))
 and (failure is null or failure in ('failed','stopped','limit','unavailable','needs_person'))),
	CONSTRAINT "person_requests_answer_ck" CHECK (answer is null or char_length(answer) between 1 and 6000),
	CONSTRAINT "person_requests_runs_ck" CHECK (runs between 0 and 50)
);
--> statement-breakpoint
ALTER TABLE "app"."person_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."person_trust" (
	"organization_id" uuid,
	"owner_id" uuid,
	"person_id" uuid,
	"level" text NOT NULL,
	"set_via" text NOT NULL,
	"previous" text,
	"receipt_message_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "person_trust_pk" PRIMARY KEY("organization_id","owner_id","person_id"),
	CONSTRAINT "person_trust_self_ck" CHECK (owner_id <> person_id),
	CONSTRAINT "person_trust_level_ck" CHECK (level in ('always','ask','notify') and (previous is null or previous in ('always','ask','notify'))),
	CONSTRAINT "person_trust_via_ck" CHECK (set_via in ('chat','card','settings'))
);
--> statement-breakpoint
ALTER TABLE "app"."person_trust" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."bot_policies" ADD COLUMN "person_messages" text DEFAULT 'always' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."coordination_cases" ADD CONSTRAINT "coordination_cases_org_id_uq" UNIQUE("organization_id","id");--> statement-breakpoint
CREATE INDEX "person_requests_sender_idx" ON "app"."person_requests" ("organization_id","sender_id","created_at");--> statement-breakpoint
CREATE INDEX "person_requests_recipient_idx" ON "app"."person_requests" ("organization_id","recipient_id","created_at");--> statement-breakpoint
CREATE INDEX "person_trust_person_idx" ON "app"."person_trust" ("organization_id","person_id");--> statement-breakpoint
ALTER TABLE "app"."person_requests" ADD CONSTRAINT "person_requests_case_fk" FOREIGN KEY ("organization_id","id") REFERENCES "app"."coordination_cases"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."person_trust" ADD CONSTRAINT "person_trust_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."person_trust" ADD CONSTRAINT "person_trust_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."bot_policies" ADD CONSTRAINT "bot_policies_person_messages_check" CHECK ("person_messages" in ('always','ask','notify','off'));--> statement-breakpoint
ALTER TABLE "app"."agent_chats" DROP CONSTRAINT "agent_chats_origin_kind_check", ADD CONSTRAINT "agent_chats_origin_kind_check" CHECK ("origin_kind" in ('human','dm','chat_open','automation','import','person'));--> statement-breakpoint
ALTER TABLE "app"."agent_chats" DROP CONSTRAINT "agent_chats_origin_ref_check", ADD CONSTRAINT "agent_chats_origin_ref_check" CHECK ("origin_kind" not in ('chat_open','automation','import','person') or "origin_ref" is not null);--> statement-breakpoint
ALTER TABLE "app"."agent_turns" DROP CONSTRAINT "agent_turns_origin_kind_check", ADD CONSTRAINT "agent_turns_origin_kind_check" CHECK ("origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','workspace_mcp','task','chat_open','question_answer','onboarding','import','person_request'));--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft','work_project','work_project_update','mini_app_draft','mini_app','connect','skill_suggestion','whatsapp','person_request','person_trust'));--> statement-breakpoint
ALTER TABLE "app"."messages" DROP CONSTRAINT "messages_origin_kind_check", ADD CONSTRAINT "messages_origin_kind_check" CHECK ("origin_kind" is null or "origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','workspace_mcp','task','chat_open','question_answer','onboarding','import','person_request'));--> statement-breakpoint
CREATE POLICY "person_request_participants" ON "app"."person_requests" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (nullif(current_setting('app.user_id',true),'')::uuid in (sender_id,recipient_id) and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (nullif(current_setting('app.user_id',true),'')::uuid in (sender_id,recipient_id) and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "person_trust_owner" ON "app"."person_trust" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (nullif(current_setting('app.user_id',true),'')::uuid = owner_id and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (nullif(current_setting('app.user_id',true),'')::uuid = owner_id and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));