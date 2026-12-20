CREATE TABLE "app"."meeting_calendars" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"server_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"calendar_id" text NOT NULL,
	"source_version" text NOT NULL,
	"prepare" boolean DEFAULT false NOT NULL,
	"remind" boolean DEFAULT false NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"cursor" text,
	"refresh_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_calendars_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "meeting_calendars_source_uq" UNIQUE("organization_id","owner_user_id","connection_id","calendar_id"),
	CONSTRAINT "meeting_calendars_ck" CHECK (generation>0 and char_length(source_version)=64 and char_length(calendar_id) between 1 and 256 and char_length(cursor)<=2048)
);
--> statement-breakpoint
CREATE TABLE "app"."meeting_claims" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"occurrence_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"revision" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	CONSTRAINT "meeting_claims_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "meeting_claims_kind_ck" CHECK (operation in ('prepare','notify'))
);
--> statement-breakpoint
CREATE TABLE "app"."meeting_drafts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"intake_id" uuid NOT NULL CONSTRAINT "meeting_drafts_intake_uq" UNIQUE,
	"document" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now()+interval '30 days' NOT NULL,
	CONSTRAINT "meeting_drafts_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "meeting_drafts_ck" CHECK (revision > 0 and jsonb_typeof(document)='object' and pg_column_size(document)<=262144)
);
--> statement-breakpoint
CREATE TABLE "app"."meeting_intakes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"server_id" uuid,
	"connection_id" uuid,
	"source_version" text,
	"login_id" text NOT NULL,
	"source" text NOT NULL,
	"external_id" text,
	"revision" text,
	"engine" text,
	"frames" integer DEFAULT 0 NOT NULL,
	"segments" smallint DEFAULT 0 NOT NULL,
	"total_frames" integer,
	"state" text DEFAULT 'open' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"review_key" uuid,
	"range_count" integer,
	"attempt_id" uuid,
	CONSTRAINT "meeting_intakes_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "meeting_intakes_bounds_ck" CHECK (frames between 0 and 115200000 and segments between 0 and 24 and state in ('open','generating','review','saved','cancelled')),
	CONSTRAINT "meeting_intakes_source_ck" CHECK ((source='audio' and source_version is null and engine is not null and connection_id is null and server_id is null and external_id is null and total_frames between 1 and 115200000 and total_frames is not null)
 or (source='recording' and source_version is not null and char_length(source_version)=64 and server_id is not null and connection_id is not null and external_id is not null and revision is not null and engine is null))
);
--> statement-breakpoint
CREATE TABLE "app"."meeting_occurrences" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"calendar_id" uuid NOT NULL,
	"instance_key" text NOT NULL,
	"external_id" text NOT NULL,
	"revision" text NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"zone" text NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	"prepare" boolean,
	"remind" boolean,
	"prepare_at" timestamp with time zone,
	"notify_at" timestamp with time zone,
	"brief" jsonb,
	"brief_until" timestamp with time zone,
	"source_refs" jsonb,
	CONSTRAINT "meeting_occurrences_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "meeting_occurrences_stable_uq" UNIQUE("calendar_id","instance_key"),
	CONSTRAINT "meeting_occurrences_clock_ck" CHECK ((notify_at is null or (starts_at is not null and notify_at=starts_at-interval '10 minutes')) and (prepare_at is null or (starts_at is not null and prepare_at=starts_at-interval '15 minutes')) and (not cancelled or (brief is null and notify_at is null and prepare_at is null))),
	CONSTRAINT "meeting_occurrences_brief_ck" CHECK (brief is null or (brief_until is not null and source_refs is not null and pg_column_size(brief)<=131072))
);
--> statement-breakpoint
CREATE TABLE "app"."meeting_publications" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"draft_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"channel_id" uuid NOT NULL,
	"action_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"message_id" uuid CONSTRAINT "meeting_publications_message_uq" UNIQUE,
	CONSTRAINT "meeting_publications_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "meeting_publications_key_uq" UNIQUE("organization_id","owner_user_id","action_hash")
);
--> statement-breakpoint
CREATE TABLE "app"."meeting_segments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"intake_id" uuid NOT NULL,
	"part" smallint NOT NULL,
	"attempt" smallint NOT NULL,
	"request_key" uuid NOT NULL,
	"frames" integer NOT NULL,
	"receipt_id" uuid CONSTRAINT "meeting_segments_receipt_uq" UNIQUE,
	"state" text NOT NULL,
	CONSTRAINT "meeting_segments_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "meeting_segments_key_uq" UNIQUE("organization_id","intake_id","request_key"),
	CONSTRAINT "meeting_segments_ordinal_uq" UNIQUE("intake_id","part","attempt"),
	CONSTRAINT "meeting_segments_ck" CHECK (frames between 1 and 4800000 and part between 0 and 23 and attempt>0 and state in ('processing','accepted','failed','uncertain','replaced'))
);
--> statement-breakpoint
CREATE TABLE "app"."native_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"installation_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"notice_id" uuid NOT NULL,
	"event_key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	CONSTRAINT "native_deliveries_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "native_deliveries_event_uq" UNIQUE("installation_id","event_key"),
	CONSTRAINT "native_deliveries_ck" CHECK (revision>0 and attempts between 0 and 3 and state in ('queued','sending','sent','failed','unknown','skipped'))
);
--> statement-breakpoint
CREATE TABLE "app"."native_installations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"login_id" text NOT NULL,
	"generation" uuid NOT NULL,
	"platform" text NOT NULL,
	"app_id" text NOT NULL,
	"environment" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"consented_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token_key" text NOT NULL,
	"secret_id" uuid,
	"proof_digest" text,
	"retire_digest" text,
	"retire_until" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "native_installations_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "native_installations_ck" CHECK (platform in ('ios','android') and environment in ('production','sandbox') and revision>0 and ((revoked_at is not null and secret_id is null and proof_digest is null and retire_digest is null) or (revoked_at is null and secret_id is not null and proof_digest is not null and retire_digest is not null and retire_until is not null)))
);
--> statement-breakpoint
CREATE TABLE "app"."private_sessions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"login_id" text NOT NULL,
	"model_ref" text NOT NULL,
	"review_id" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now()+interval '30 minutes' NOT NULL,
	"ended_at" timestamp with time zone,
	"active_attempt_id" uuid,
	"last_ordinal" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "private_sessions_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "private_sessions_deadline_ck" CHECK (expires_at = opened_at + interval '30 minutes' and (ended_at is null or active_attempt_id is null) and last_ordinal>=0)
);
--> statement-breakpoint
CREATE TABLE "app"."usage_attempts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"producer" text NOT NULL,
	"execution_key" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"grant_id" uuid NOT NULL,
	"request_key" uuid,
	"backend" text NOT NULL,
	"provider" text NOT NULL,
	"model_id" text NOT NULL,
	"policy_day" date NOT NULL,
	"ledger_id" uuid,
	"settled_at" timestamp with time zone,
	"state" text DEFAULT 'reserved' NOT NULL,
	"coverage" text,
	CONSTRAINT "usage_attempts_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "usage_attempts_origin_uq" UNIQUE("organization_id","producer","execution_key","ordinal"),
	CONSTRAINT "usage_attempts_producer_ck" CHECK (producer in ('chat','title','agent_chat_title','session_summary','digest','agent_turn','work_zone','private','meeting_minutes','meeting_brief') and ordinal > 0 and char_length(model_id) between 1 and 256),
	CONSTRAINT "usage_attempts_state_ck" CHECK (state in ('reserved','dispatched','settled','cancelled','in_doubt') and (state='settled')=(ledger_id is not null) and (state='settled')=(coverage is not null) and (coverage is null or coverage in ('measured','estimated','partial','unavailable','aggregate')))
);
--> statement-breakpoint
CREATE TABLE "app"."usage_bands" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"policy_day" date NOT NULL,
	"budget" text NOT NULL,
	"band" smallint NOT NULL,
	CONSTRAINT "usage_bands_owner_uq" UNIQUE("organization_id","owner_user_id","id"),
	CONSTRAINT "usage_bands_once_uq" UNIQUE("organization_id","owner_user_id","policy_day","budget","band"),
	CONSTRAINT "usage_bands_ck" CHECK (band in (80,95) and budget in ('org_key.cost','org_key.requests','chatgpt_plan.requests'))
);
--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD COLUMN "authorization_id" uuid DEFAULT uuidv7() NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "usage_receipts" jsonb;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "quoted_message_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."saved_files" ADD COLUMN "export_key" uuid;--> statement-breakpoint
ALTER TABLE "app"."saved_files" ADD COLUMN "export_identity" text;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "execution_grant" jsonb;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "proxy_epoch" uuid;--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" ADD CONSTRAINT "ai_usage_records_payer_id_uq" UNIQUE("organization_id","requester_user_id","id");--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD CONSTRAINT "connector_connections_meeting_uq" UNIQUE("organization_id","user_id","server_id","id");--> statement-breakpoint
ALTER TABLE "app"."dictation_usage_records" ADD CONSTRAINT "dictation_usage_payer_id_uq" UNIQUE("organization_id","user_id","id");--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_quote_target_uq" UNIQUE("organization_id","conversation_id","id");--> statement-breakpoint
CREATE INDEX "messages_quoted_idx" ON "app"."messages" ("organization_id","quoted_message_id") WHERE quoted_message_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "saved_files_export_uq" ON "app"."saved_files" ("organization_id","owner_user_id","export_key") WHERE export_key is not null;--> statement-breakpoint
CREATE INDEX "meeting_calendars_refresh_idx" ON "app"."meeting_calendars" ("refresh_at");--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_claims_prepare_uq" ON "app"."meeting_claims" ("occurrence_id","revision") WHERE operation='prepare';--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_claims_notify_uq" ON "app"."meeting_claims" ("occurrence_id","due_at") WHERE operation='notify';--> statement-breakpoint
CREATE INDEX "meeting_drafts_expiry_idx" ON "app"."meeting_drafts" ("expires_at");--> statement-breakpoint
CREATE INDEX "meeting_intakes_expiry_idx" ON "app"."meeting_intakes" ("expires_at");--> statement-breakpoint
CREATE INDEX "meeting_occurrences_prepare_idx" ON "app"."meeting_occurrences" ("prepare_at") WHERE prepare_at is not null;--> statement-breakpoint
CREATE INDEX "meeting_occurrences_notify_idx" ON "app"."meeting_occurrences" ("notify_at") WHERE notify_at is not null;--> statement-breakpoint
CREATE INDEX "meeting_occurrences_expiry_idx" ON "app"."meeting_occurrences" ("brief_until") WHERE brief_until is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "native_installations_active_uq" ON "app"."native_installations" ("platform","app_id","environment","token_key") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "native_installations_login_idx" ON "app"."native_installations" ("organization_id","login_id");--> statement-breakpoint
CREATE INDEX "native_installations_expiry_idx" ON "app"."native_installations" ("expires_at");--> statement-breakpoint
CREATE INDEX "private_sessions_expiry_idx" ON "app"."private_sessions" ("expires_at") WHERE ended_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "usage_attempts_request_uq" ON "app"."usage_attempts" ("organization_id","producer","execution_key","request_key") WHERE request_key is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "usage_attempts_record_uq" ON "app"."usage_attempts" ("ledger_id") WHERE ledger_id is not null;--> statement-breakpoint
CREATE INDEX "usage_attempts_period_idx" ON "app"."usage_attempts" ("organization_id","owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX "usage_attempts_pending_idx" ON "app"."usage_attempts" ("created_at") WHERE state in ('reserved','dispatched');--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_quote_fk" FOREIGN KEY ("organization_id","conversation_id","quoted_message_id") REFERENCES "app"."messages"("organization_id","conversation_id","id");--> statement-breakpoint
ALTER TABLE "app"."meeting_calendars" ADD CONSTRAINT "meeting_calendars_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_calendars" ADD CONSTRAINT "meeting_calendars_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_calendars" ADD CONSTRAINT "meeting_calendars_account_fk" FOREIGN KEY ("organization_id","owner_user_id","server_id","connection_id") REFERENCES "app"."connector_connections"("organization_id","user_id","server_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_claims" ADD CONSTRAINT "meeting_claims_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_claims" ADD CONSTRAINT "meeting_claims_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_claims" ADD CONSTRAINT "meeting_claims_occurrence_fk" FOREIGN KEY ("organization_id","owner_user_id","occurrence_id") REFERENCES "app"."meeting_occurrences"("organization_id","owner_user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_drafts" ADD CONSTRAINT "meeting_drafts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_drafts" ADD CONSTRAINT "meeting_drafts_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_drafts" ADD CONSTRAINT "meeting_drafts_intake_fk" FOREIGN KEY ("organization_id","owner_user_id","intake_id") REFERENCES "app"."meeting_intakes"("organization_id","owner_user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_intakes" ADD CONSTRAINT "meeting_intakes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_intakes" ADD CONSTRAINT "meeting_intakes_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_intakes" ADD CONSTRAINT "meeting_intakes_account_fk" FOREIGN KEY ("organization_id","owner_user_id","server_id","connection_id") REFERENCES "app"."connector_connections"("organization_id","user_id","server_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_occurrences" ADD CONSTRAINT "meeting_occurrences_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_occurrences" ADD CONSTRAINT "meeting_occurrences_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_occurrences" ADD CONSTRAINT "meeting_occurrences_calendar_fk" FOREIGN KEY ("organization_id","owner_user_id","calendar_id") REFERENCES "app"."meeting_calendars"("organization_id","owner_user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_publications" ADD CONSTRAINT "meeting_publications_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_publications" ADD CONSTRAINT "meeting_publications_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_publications" ADD CONSTRAINT "meeting_publications_draft_fk" FOREIGN KEY ("organization_id","owner_user_id","draft_id") REFERENCES "app"."meeting_drafts"("organization_id","owner_user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_publications" ADD CONSTRAINT "meeting_publications_message_fk" FOREIGN KEY ("organization_id","channel_id","message_id") REFERENCES "app"."messages"("organization_id","conversation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_segments" ADD CONSTRAINT "meeting_segments_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_segments" ADD CONSTRAINT "meeting_segments_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_segments" ADD CONSTRAINT "meeting_segments_intake_fk" FOREIGN KEY ("organization_id","owner_user_id","intake_id") REFERENCES "app"."meeting_intakes"("organization_id","owner_user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."meeting_segments" ADD CONSTRAINT "meeting_segments_receipt_fk" FOREIGN KEY ("organization_id","owner_user_id","receipt_id") REFERENCES "app"."dictation_usage_records"("organization_id","user_id","id");--> statement-breakpoint
ALTER TABLE "app"."native_deliveries" ADD CONSTRAINT "native_deliveries_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."native_deliveries" ADD CONSTRAINT "native_deliveries_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."native_deliveries" ADD CONSTRAINT "native_deliveries_installation_fk" FOREIGN KEY ("organization_id","owner_user_id","installation_id") REFERENCES "app"."native_installations"("organization_id","owner_user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."native_installations" ADD CONSTRAINT "native_installations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."native_installations" ADD CONSTRAINT "native_installations_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."native_installations" ADD CONSTRAINT "native_installations_secret_fk" FOREIGN KEY ("organization_id","secret_id") REFERENCES "app"."secrets"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."private_sessions" ADD CONSTRAINT "private_sessions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."private_sessions" ADD CONSTRAINT "private_sessions_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."usage_attempts" ADD CONSTRAINT "usage_attempts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."usage_attempts" ADD CONSTRAINT "usage_attempts_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."usage_attempts" ADD CONSTRAINT "usage_attempts_record_fk" FOREIGN KEY ("organization_id","owner_user_id","ledger_id") REFERENCES "app"."ai_usage_records"("organization_id","requester_user_id","id");--> statement-breakpoint
ALTER TABLE "app"."usage_bands" ADD CONSTRAINT "usage_bands_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."usage_bands" ADD CONSTRAINT "usage_bands_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_quote_not_self" CHECK ("quoted_message_id" is distinct from "id");--> statement-breakpoint
ALTER TABLE "app"."saved_files" ADD CONSTRAINT "saved_files_export_ck" CHECK (("export_key" is null)=("export_identity" is null));--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" DROP CONSTRAINT "ai_usage_records_kind_check", ADD CONSTRAINT "ai_usage_records_kind_check" CHECK (("kind" in ('chat','title') and "generation_id" is not null and "conversation_id" is not null)
        or ("kind" in ('memory_review','skill_evaluation') and "subject_id" is not null and "generation_id" is null and "conversation_id" is null and "backend" in ('org_key','mock'))
        or ("kind" in ('digest','session_summary','invocation') and "subject_id" is not null and "generation_id" is null)
        or ("kind" = 'work_zone' and "subject_id" is not null and "work_session_id" is not null and "generation_id" is null and "conversation_id" is null)
        or ("kind" = 'agent_turn' and "subject_id" is not null and "generation_id" is null and "conversation_id" is not null)
        or ("kind" = 'agent_chat_title' and "subject_id" is not null and "generation_id" is null));--> statement-breakpoint
ALTER TABLE "app"."notice_mutes" DROP CONSTRAINT "notice_mutes_kind_check", ADD CONSTRAINT "notice_mutes_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','system.agent_chat_opened','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','work_session.scratch_expiring','messaging.assigned','meeting.due','usage.budget'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_source_ref_check", ADD CONSTRAINT "notices_source_ref_check" CHECK (("source_ref_type" is null) = ("source_ref_id" is null)
        and ("source_ref_type" is null or "source_ref_type" in ('agent_turn','automation','automation_run','bot_task','pool_account','conversation','follow_up','meeting_occurrence','usage_band')));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','approval.waiting','work_session.scratch_expiring','messaging.assigned','meeting.due','usage.budget'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector','skill','skill_review','follow_up','approval','work_approval','work_session','messaging_thread','meeting')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" in ('account_pool','messaging_queue','usage') and "link_conversation_id" is null and "link_ref_id" is null))));--> statement-breakpoint
ALTER TABLE "app"."secrets" DROP CONSTRAINT "secrets_kind_check", ADD CONSTRAINT "secrets_kind_check" CHECK ("kind" in ('provider_api_key','mcp_credential','user_model_credential','connector_credential','vault_item','browser_session','webhook_secret','pool_token','approval_push','messaging_credential','messaging_address','signin_profile','native_push'));