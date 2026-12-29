CREATE TABLE "app"."messaging_org_settings" (
	"organization_id" uuid PRIMARY KEY,
	"personal_whatsapp" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_org_settings_revision_check" CHECK ("revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_personal" (
	"organization_id" uuid,
	"link_id" uuid,
	"owner_user_id" uuid NOT NULL,
	"scope" text DEFAULT 'chosen' NOT NULL,
	"history_days" smallint DEFAULT 14 NOT NULL,
	"retention_days" smallint DEFAULT 14 NOT NULL,
	"allow_send" boolean DEFAULT false NOT NULL,
	"risk_acknowledged_at" timestamp with time zone,
	"suggest_requested" boolean DEFAULT false NOT NULL,
	"suggested" uuid[],
	"last_sync_at" timestamp with time zone,
	"history_state" text DEFAULT 'idle' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_personal_pkey" PRIMARY KEY("organization_id","link_id"),
	CONSTRAINT "messaging_personal_one_per_owner" UNIQUE("organization_id","owner_user_id"),
	CONSTRAINT "messaging_personal_window_check" CHECK ("scope" in ('all','chosen','none') and "history_days" between 1 and 30
        and "retention_days" between 1 and 30 and "history_days" <= "retention_days" and "revision" > 0),
	CONSTRAINT "messaging_personal_history_check" CHECK ("history_state" in ('idle','pending','done','unavailable')),
	CONSTRAINT "messaging_personal_suggested_check" CHECK ("suggested" is null or cardinality("suggested") <= 500)
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_personal_chats" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"handle" text NOT NULL,
	"address_id" uuid,
	"is_group" boolean DEFAULT false NOT NULL,
	"name" text,
	"allowed" boolean DEFAULT false NOT NULL,
	"allowed_at" timestamp with time zone,
	"last_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_personal_chat_handle" UNIQUE("organization_id","link_id","handle"),
	CONSTRAINT "messaging_personal_chat_ref" UNIQUE("organization_id","id","owner_user_id"),
	CONSTRAINT "messaging_personal_chat_link_ref" UNIQUE("organization_id","link_id","id","owner_user_id"),
	CONSTRAINT "messaging_personal_chat_check" CHECK ("handle" ~ '^[0-9a-f]{64}$' and ("name" is null or char_length("name") between 1 and 100)
        and (not "allowed" or "allowed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_personal_cursors" (
	"organization_id" uuid NOT NULL,
	"automation_id" uuid,
	"chat_id" uuid,
	"owner_user_id" uuid NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_personal_cursors_pkey" PRIMARY KEY("automation_id","chat_id"),
	CONSTRAINT "messaging_personal_cursors_seq_check" CHECK ("last_seq" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_personal_drafts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"chat_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"edited" boolean DEFAULT false NOT NULL,
	"body" text,
	"digest" text NOT NULL,
	"tainted" boolean DEFAULT false NOT NULL,
	"provider_id" text,
	"attempt_id" uuid UNIQUE,
	"attempted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_personal_draft_check" CHECK ("state" in ('pending','queued','attempting','submitted','unknown','refused','cancelled')
        and "digest" ~ '^[0-9a-f]{64}$' and ("body" is null or char_length("body") between 1 and 4096)
        and ("provider_id" is null or "provider_id" ~ '^[0-9A-F]{32}$'))
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_personal_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "app"."messaging_personal_messages_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"chat_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"provider_key" text NOT NULL,
	"from_me" boolean NOT NULL,
	"sender_name" text,
	"sender_handle" text,
	"kind" text NOT NULL,
	"body" text,
	"sent_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"edited_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_personal_message_once" UNIQUE NULLS NOT DISTINCT("organization_id","chat_id","provider_key","from_me","sender_handle"),
	CONSTRAINT "messaging_personal_message_check" CHECK ("provider_key" ~ '^[0-9a-f]{64}$' and "kind" in ('text','photo','video','file')
        and "source" in ('live','offline','history')
        and ("body" is null or char_length("body") <= 4096)
        and ("sender_name" is null or char_length("sender_name") between 1 and 80)
        and ("sender_handle" is null or "sender_handle" ~ '^[0-9a-f]{64}$')
        and ("revoked_at" is null or ("body" is null and "sender_name" is null)))
);
--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "source_kind" text;--> statement-breakpoint
ALTER TABLE "app"."messaging_links" ADD COLUMN "owner_user_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."messaging_links" ADD CONSTRAINT "messaging_links_owner_ref" UNIQUE("organization_id","id","owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_personal_owner_uq" ON "app"."messaging_links" ("organization_id","owner_user_id") WHERE mode = 'personal';--> statement-breakpoint
CREATE INDEX "messaging_personal_chats_owner_idx" ON "app"."messaging_personal_chats" ("organization_id","owner_user_id","allowed");--> statement-breakpoint
CREATE INDEX "messaging_personal_drafts_owner_idx" ON "app"."messaging_personal_drafts" ("organization_id","owner_user_id","state");--> statement-breakpoint
CREATE INDEX "messaging_personal_messages_read_idx" ON "app"."messaging_personal_messages" ("organization_id","owner_user_id","chat_id","seq");--> statement-breakpoint
CREATE INDEX "messaging_personal_messages_expiry_idx" ON "app"."messaging_personal_messages" ("expires_at") WHERE body is not null;--> statement-breakpoint
ALTER TABLE "app"."messaging_links" ADD CONSTRAINT "messaging_links_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_org_settings" ADD CONSTRAINT "messaging_org_settings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_org_settings" ADD CONSTRAINT "messaging_org_settings_by_fk" FOREIGN KEY ("organization_id","updated_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_personal" ADD CONSTRAINT "messaging_personal_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal" ADD CONSTRAINT "messaging_personal_link_fk" FOREIGN KEY ("organization_id","link_id","owner_user_id") REFERENCES "app"."messaging_links"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal" ADD CONSTRAINT "messaging_personal_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_chats" ADD CONSTRAINT "messaging_personal_chats_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_chats" ADD CONSTRAINT "messaging_personal_chats_link_fk" FOREIGN KEY ("organization_id","link_id","owner_user_id") REFERENCES "app"."messaging_links"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_chats" ADD CONSTRAINT "messaging_personal_chats_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_chats" ADD CONSTRAINT "messaging_personal_chats_address_fk" FOREIGN KEY ("organization_id","address_id") REFERENCES "app"."secrets"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_cursors" ADD CONSTRAINT "messaging_personal_cursors_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_cursors" ADD CONSTRAINT "messaging_personal_cursors_automation_fk" FOREIGN KEY ("organization_id","automation_id") REFERENCES "app"."automations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_cursors" ADD CONSTRAINT "messaging_personal_cursors_chat_fk" FOREIGN KEY ("organization_id","chat_id","owner_user_id") REFERENCES "app"."messaging_personal_chats"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_drafts" ADD CONSTRAINT "messaging_personal_drafts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_drafts" ADD CONSTRAINT "messaging_personal_drafts_chat_fk" FOREIGN KEY ("organization_id","link_id","chat_id","owner_user_id") REFERENCES "app"."messaging_personal_chats"("organization_id","link_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_drafts" ADD CONSTRAINT "messaging_personal_drafts_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_messages" ADD CONSTRAINT "messaging_personal_messages_1nJAWBEwNcyC_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_messages" ADD CONSTRAINT "messaging_personal_messages_chat_fk" FOREIGN KEY ("organization_id","link_id","chat_id","owner_user_id") REFERENCES "app"."messaging_personal_chats"("organization_id","link_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_source_kind_check" CHECK ("source_kind" is null or "source_kind" = 'personal_whatsapp');--> statement-breakpoint
ALTER TABLE "app"."messaging_links" ADD CONSTRAINT "messaging_link_personal" CHECK ((mode = 'personal') = (owner_user_id is not null) and (mode <> 'personal' or provider = 'whatsapp'));--> statement-breakpoint
ALTER TABLE "app"."automations" DROP CONSTRAINT "automations_fan_out_check", ADD CONSTRAINT "automations_fan_out_check" CHECK (not "fan_out_enabled" or ("action_kind" = 'agent_turn' and "trigger_kind" = 'schedule'
          and ("target_kind" in ('channel','board')
            or ("source_kind" = 'personal_whatsapp' and "target_kind" = 'dm'))));--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft','work_project','work_project_update','mini_app_draft','mini_app','connect','skill_suggestion','whatsapp','person_request','person_trust'));--> statement-breakpoint
ALTER TABLE "app"."messaging_links" DROP CONSTRAINT "messaging_link_transport", ADD CONSTRAINT "messaging_link_transport" CHECK (provider in ('whatsapp','telegram') and mode in ('shared','public','personal') and char_length(label) between 1 and 80);--> statement-breakpoint
-- Hand-written (like messages.search_tsv): drizzle has no builder for a generated tsvector. Only the personal
-- WhatsApp tools read it, with raw SQL, as the owner.
ALTER TABLE "app"."messaging_personal_messages" ADD COLUMN "search" tsvector GENERATED ALWAYS AS (to_tsvector('app.ocw_simple'::regconfig, coalesce("body", ''))) STORED;--> statement-breakpoint
CREATE INDEX "messaging_personal_messages_search_idx" ON "app"."messaging_personal_messages" USING gin ("search");
