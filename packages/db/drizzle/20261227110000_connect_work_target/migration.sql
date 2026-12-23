CREATE TABLE "app"."connect_session_cards" (
	"request_id" uuid PRIMARY KEY,
	"organization_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"asker_user_id" uuid NOT NULL,
	"widget" text NOT NULL,
	"state" text NOT NULL,
	"service" text NOT NULL,
	"expires_at" timestamp with time zone,
	"outcome" text,
	"change" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connect_session_cards_widget_ck" CHECK ("widget" in ('choice','sign_in','secret','confirm','receipt')),
	CONSTRAINT "connect_session_cards_state_ck" CHECK ("state" in ('idle','pending','done','failed','expired','superseded','cancelled')),
	CONSTRAINT "connect_session_cards_outcome_ck" CHECK ("outcome" is null or "outcome" in ('connected','granted','revoked','disconnected','undone','asked_admin')),
	CONSTRAINT "connect_session_cards_change_ck" CHECK ("change" is null or "change" in ('grant','revoke','disconnect')),
	CONSTRAINT "connect_session_cards_service_ck" CHECK (char_length("service") between 2 and 80)
);
--> statement-breakpoint
CREATE TABLE "app"."connect_work_calls" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"prompt_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connect_work_calls_tool_ck" CHECK ("tool" in ('connect','connections'))
);
--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD COLUMN "work_session_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD COLUMN "prompt_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ALTER COLUMN "agent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ALTER COLUMN "turn_event_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ALTER COLUMN "conversation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_session_card_uq" UNIQUE("organization_id","id","work_session_id","asker_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connect_requests_session_key_uq" ON "app"."connect_requests" ("organization_id","asker_user_id","work_session_id","idempotency_key") WHERE "work_session_id" is not null;--> statement-breakpoint
CREATE INDEX "connect_session_cards_session_idx" ON "app"."connect_session_cards" ("organization_id","work_session_id");--> statement-breakpoint
CREATE INDEX "connect_work_calls_day_idx" ON "app"."connect_work_calls" ("organization_id","user_id","tool","created_at");--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_prompt_fk" FOREIGN KEY ("organization_id","work_session_id","prompt_id") REFERENCES "app"."work_prompts"("organization_id","work_session_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_session_cards" ADD CONSTRAINT "connect_session_cards_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_session_cards" ADD CONSTRAINT "connect_session_cards_request_fk" FOREIGN KEY ("organization_id","request_id","work_session_id","asker_user_id") REFERENCES "app"."connect_requests"("organization_id","id","work_session_id","asker_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_work_calls" ADD CONSTRAINT "connect_work_calls_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_work_calls" ADD CONSTRAINT "connect_work_calls_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_target_ck" CHECK ((num_nonnulls("agent_id","turn_event_id","conversation_id") = 3
          and num_nonnulls("work_session_id","prompt_id","idempotency_key") = 0)
        or (num_nonnulls("work_session_id","prompt_id","idempotency_key") = 3
          and num_nonnulls("agent_id","turn_event_id","conversation_id","thread_root_id","card_message_id") = 0
          and "intent" <> 'account_choice'));--> statement-breakpoint
ALTER TABLE "app"."connect_requests" DROP CONSTRAINT "connect_requests_hashes_ck", ADD CONSTRAINT "connect_requests_hashes_ck" CHECK (("action_hash" is null or "action_hash" ~ '^[0-9a-f]{64}$') and ("undo_hash" is null or "undo_hash" ~ '^[0-9a-f]{64}$') and ("idempotency_key" is null or "idempotency_key" ~ '^[0-9a-f]{64}$'));