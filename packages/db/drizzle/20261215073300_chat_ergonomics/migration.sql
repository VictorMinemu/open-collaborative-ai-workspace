-- Chained after 20261212185517_skills (re-chain at integration if feat/agentes-olas gains a migration first: 07.28 / 07.30 run in parallel)
-- Phase 07.33 (ADR-0069), ordered after 07.30. Adds bot_chat_queue, bot_chat_settings and message_context_refs.
-- Existing chats retain the bot default and have no queued messages.
CREATE TABLE "app"."bot_chat_queue" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"message_id" uuid NOT NULL UNIQUE,
	"author_user_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"state" text NOT NULL,
	"has_context" boolean DEFAULT false NOT NULL,
	"steer_event_id" uuid UNIQUE,
	"into_event_id" uuid,
	"steer_requested_at" timestamp with time zone,
	"dispatched_event_id" uuid,
	"shown_after_seq" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_chat_queue_position_check" CHECK ("position">=1),
	CONSTRAINT "bot_chat_queue_state_check" CHECK ("state" in ('queued','dispatched','steering','steered','removed','expired')),
	CONSTRAINT "bot_chat_queue_steer_ids" CHECK ("state" not in ('steering','steered') or ("steer_event_id" is not null and "into_event_id" is not null and "steer_requested_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."bot_chat_settings" (
	"conversation_id" uuid PRIMARY KEY,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"model_mode" text NOT NULL,
	"auto_preference" text DEFAULT 'balanced' NOT NULL,
	"model_provider" text,
	"model_id" text,
	"effort" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_chat_settings_fixed_model" CHECK (("model_mode"='fixed' and "model_provider" is not null and "model_id" is not null) or ("model_mode"='auto' and "model_provider" is null and "model_id" is null)),
	CONSTRAINT "bot_chat_settings_preference_check" CHECK ("auto_preference" in ('cost','balanced','smartest')),
	CONSTRAINT "bot_chat_settings_effort_check" CHECK ("effort" in ('low','medium','high'))
);
--> statement-breakpoint
CREATE TABLE "app"."message_context_refs" (
	"organization_id" uuid NOT NULL,
	"message_id" uuid,
	"author_user_id" uuid NOT NULL,
	"ordinal" smallint,
	"kind" text NOT NULL,
	"conversation_id" uuid,
	"root_message_id" uuid,
	"work_session_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_context_refs_pkey" PRIMARY KEY("message_id","ordinal"),
	CONSTRAINT "message_context_refs_ordinal_check" CHECK ("ordinal" between 1 and 3),
	CONSTRAINT "message_context_refs_kind_shape" CHECK (("kind"='channel' and "conversation_id" is not null and "root_message_id" is null and "work_session_id" is null)
 or ("kind"='thread' and "conversation_id" is not null and "root_message_id" is not null and "work_session_id" is null)
 or ("kind"='work_session' and "conversation_id" is null and "root_message_id" is null and "work_session_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "context_reads" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "model_ref" text;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "effort" text;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "model_choice" text;--> statement-breakpoint
ALTER TABLE "app"."agents" ADD COLUMN "chat_models" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "agent_turns_running_idx" ON "app"."agent_turns" ("conversation_id","agent_id") WHERE done_at is null and stopped_at is null;--> statement-breakpoint
CREATE INDEX "bot_chat_queue_live_idx" ON "app"."bot_chat_queue" ("conversation_id","agent_id","position") WHERE state in ('queued','steering');--> statement-breakpoint
CREATE INDEX "bot_chat_queue_due_idx" ON "app"."bot_chat_queue" ("state","updated_at") WHERE state in ('queued','steering');--> statement-breakpoint
CREATE INDEX "bot_chat_queue_recent_idx" ON "app"."bot_chat_queue" ("conversation_id","updated_at");--> statement-breakpoint
ALTER TABLE "app"."bot_chat_queue" ADD CONSTRAINT "bot_chat_queue_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."bot_chat_queue" ADD CONSTRAINT "bot_chat_queue_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."bot_chat_queue" ADD CONSTRAINT "bot_chat_queue_conversation_fk" FOREIGN KEY ("message_id","conversation_id") REFERENCES "app"."messages"("id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."bot_chat_queue" ADD CONSTRAINT "bot_chat_queue_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."bot_chat_settings" ADD CONSTRAINT "bot_chat_settings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."bot_chat_settings" ADD CONSTRAINT "bot_chat_settings_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."bot_chat_settings" ADD CONSTRAINT "bot_chat_settings_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."message_context_refs" ADD CONSTRAINT "message_context_refs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."message_context_refs" ADD CONSTRAINT "message_context_refs_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_context_reads_check" CHECK ("context_reads" between 0 and 10);--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_effort_check" CHECK ("effort" in ('low','medium','high'));--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_model_choice_check" CHECK ("model_choice" in ('auto','fixed','fallback'));--> statement-breakpoint
ALTER TABLE "app"."agents" ADD CONSTRAINT "agents_chat_models_max" CHECK (cardinality("chat_models")<=20);--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" DROP CONSTRAINT "ai_usage_records_kind_check", ADD CONSTRAINT "ai_usage_records_kind_check" CHECK (("kind" in ('chat','title') and "generation_id" is not null and "conversation_id" is not null)
        or ("kind" in ('memory_review','skill_evaluation') and "subject_id" is not null and "generation_id" is null and "conversation_id" is null and "backend" in ('org_key','mock'))
        or ("kind" in ('digest','session_summary') and "subject_id" is not null and "generation_id" is null)
        or ("kind" = 'work_zone' and "subject_id" is not null and "work_session_id" is not null and "generation_id" is null and "conversation_id" is null)
        or ("kind" = 'agent_turn' and "subject_id" is not null and "generation_id" is null and "conversation_id" is not null)
        or ("kind" = 'agent_chat_title' and "subject_id" is not null and "generation_id" is null));