CREATE TABLE "app"."connect_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"asker_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"turn_event_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"thread_root_id" uuid,
	"card_message_id" uuid,
	"intent" text NOT NULL,
	"station" smallint NOT NULL,
	"widget" text NOT NULL,
	"state" text NOT NULL,
	"service" text NOT NULL,
	"server_id" uuid,
	"candidate" jsonb,
	"label" text,
	"audience" jsonb,
	"way_in" text,
	"options" jsonb DEFAULT '[]' NOT NULL,
	"change" jsonb,
	"outcome" text,
	"action_hash" text,
	"undo_hash" text,
	"undo_until" timestamp with time zone,
	"account_id" uuid,
	"provider_label" text,
	"tainted" boolean DEFAULT false NOT NULL,
	"language" text DEFAULT 'en' NOT NULL,
	"result_code" text,
	"superseded_by" uuid,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connect_requests_card_message_uq" UNIQUE("organization_id","card_message_id"),
	CONSTRAINT "connect_requests_intent_ck" CHECK ("intent" in ('connect','connections','account_choice')),
	CONSTRAINT "connect_requests_station_ck" CHECK ("station" between 1 and 8),
	CONSTRAINT "connect_requests_widget_ck" CHECK ("widget" in ('choice','sign_in','secret','confirm','receipt')),
	CONSTRAINT "connect_requests_state_ck" CHECK ("state" in ('idle','pending','done','failed','expired','superseded','cancelled')),
	CONSTRAINT "connect_requests_way_in_ck" CHECK ("way_in" is null or "way_in" in ('direct','company_app','key')),
	CONSTRAINT "connect_requests_outcome_ck" CHECK ("outcome" is null or "outcome" in ('connected','granted','revoked','disconnected','undone','asked_admin')),
	CONSTRAINT "connect_requests_language_ck" CHECK ("language" in ('es','en')),
	CONSTRAINT "connect_requests_hashes_ck" CHECK (("action_hash" is null or "action_hash" ~ '^[0-9a-f]{64}$') and ("undo_hash" is null or "undo_hash" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "connect_requests_undo_ck" CHECK ("undo_hash" is null or "undo_until" is not null),
	CONSTRAINT "connect_requests_lengths_ck" CHECK (char_length("service") between 2 and 80
        and ("label" is null or char_length("label") between 1 and 60)
        and ("provider_label" is null or char_length("provider_label") between 1 and 200)
        and ("result_code" is null or "result_code" ~ '^[a-z][a-z0-9_]{0,63}$')),
	CONSTRAINT "connect_requests_json_ck" CHECK (jsonb_typeof("options") = 'array' and jsonb_array_length("options") <= 50
        and ("candidate" is null or jsonb_typeof("candidate") = 'object')
        and ("audience" is null or jsonb_typeof("audience") = 'object')
        and ("change" is null or jsonb_typeof("change") = 'object'))
);
--> statement-breakpoint
CREATE INDEX "connect_requests_asker_state_idx" ON "app"."connect_requests" ("organization_id","asker_user_id","state");--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_asker_fk" FOREIGN KEY ("organization_id","asker_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_turn_fk" FOREIGN KEY ("organization_id","turn_event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_card_message_fk" FOREIGN KEY ("organization_id","card_message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft','work_project','work_project_update','mini_app_draft','mini_app','connect'));