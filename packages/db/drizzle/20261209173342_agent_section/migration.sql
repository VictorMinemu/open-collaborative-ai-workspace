-- Phase 07.23 (D-01 … D-19; ADR-0059): Agent section and agent chats. One new table, `app.agent_chats`: one row per chat
-- a person has with one of their personal agents, keyed by its conversation (composite (organization, id) foreign keys to
-- the conversation and the agent, both ON DELETE CASCADE), with its title (1-80) and title source (pending / auto / agent
-- / user), an emoji key, its origin (human / dm / chat_open / automation, the reference required for the last two), the
-- idempotency key of a bot-opened chat (unique per agent), the taint, the owner's archive and the last activity. A new
-- conversation kind `agent_chat` (no DDL: `conversations.kind` has no CHECK). New columns:
-- `conversation_members.pinned_at` (D-05, per member, generic), `agents.color` (D-08, one of eight keys; null = derived
-- from the id), `agent_turns.origin_kind` (D-07, default 'mention') / `origin_ref` / `stopped_at` / `stopped_by_user_id`
-- (D-09; a stopper needs a time), `messages.origin_kind` / `origin_ref` / `turn_event_id` (D-07, written once at insert),
-- `automations.dm_delivery` (D-15, default 'same', 'new_chat' only for a DM target). Widened checks (drop/add):
-- `ai_usage_records_kind_check` (+ `agent_chat_title`, a subject and no generation) and `notifications_kind_check`
-- (+ `agent_chat_opened`, D-13).
-- Backfill (D-02, the DM is not migrated): every live personal agent's DM with its owner keeps `kind = 'dm'` and its
-- `dm_key`, and gets one `agent_chats` row (title "First chat", emoji `chat`, title source `auto`, origin `dm`, last
-- activity = its newest message, else its creation), so it is the agent's first chat in the Agent section. Team bot DMs,
-- people's DMs and deleted agents' DMs get none. Idempotent (ON CONFLICT DO NOTHING on the conversation key).
-- RLS: the generic tenant loop covers `agent_chats`; the RESTRICTIVE owner backstops on `agent_chats` and on `agent_chat`
-- conversations, the member guard trigger and the TRUNCATE revoke come from post-migrate.sql.
-- Additive only: one new table, nullable or defaulted columns, widened checks, one idempotent backfill; no drop, no
-- rename, no rewrite of an existing row. N-1 code keeps working (it never reads the new table or columns, its writes get
-- the defaults, and the widened checks accept every value it writes).
-- Chained after 20261209020935_work_zone_off_project_create_backfill (07.22, D-19: re-chain if main moves before merge;
-- earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): DROP TABLE app.agent_chats (its policies, indexes and checks go with it);
-- drop the added columns (ALTER TABLE app.conversation_members DROP COLUMN pinned_at; ALTER TABLE app.agents DROP COLUMN
-- color; ALTER TABLE app.agent_turns DROP COLUMN origin_kind, origin_ref, stopped_at, stopped_by_user_id; ALTER TABLE
-- app.messages DROP COLUMN origin_kind, origin_ref, turn_event_id; ALTER TABLE app.automations DROP COLUMN dm_delivery;
-- their checks go with them); delete any `agent_chat_title` usage and `agent_chat_opened` notification rows and restore
-- the two checks as 20261208232113_model_proxy (`ai_usage_records_kind_check`) and 20261110081210_automation_fan_out
-- (`notifications_kind_check`) left them; delete every `agent_chat` conversation; run the previous release's post-migrate (it does not drop the 07.23
-- policies and trigger: DROP TRIGGER agent_chat_members_guard ON app.conversation_members, DROP FUNCTION
-- app.agent_chat_members_guard(), DROP POLICY conversations_agent_chat_owner_backstop ON app.conversations); delete this
-- migration's row from drizzle.__drizzle_migrations.
CREATE TABLE "app"."agent_chats" (
	"conversation_id" uuid PRIMARY KEY,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"title_source" text NOT NULL,
	"emoji" text NOT NULL,
	"origin_kind" text NOT NULL,
	"origin_ref" uuid,
	"open_key" text,
	"tainted" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_chats_title_check" CHECK (char_length("title") between 1 and 80),
	CONSTRAINT "agent_chats_title_source_check" CHECK ("title_source" in ('pending','auto','agent','user')),
	CONSTRAINT "agent_chats_emoji_check" CHECK ("emoji" ~ '^[a-z_]{1,32}$'),
	CONSTRAINT "agent_chats_origin_kind_check" CHECK ("origin_kind" in ('human','dm','chat_open','automation')),
	CONSTRAINT "agent_chats_origin_ref_check" CHECK ("origin_kind" not in ('chat_open','automation') or "origin_ref" is not null),
	CONSTRAINT "agent_chats_open_key_check" CHECK ("open_key" is null or char_length("open_key") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "origin_kind" text DEFAULT 'mention' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "origin_ref" uuid;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "stopped_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."agents" ADD COLUMN "color" text;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "dm_delivery" text DEFAULT 'same' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."conversation_members" ADD COLUMN "pinned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "origin_kind" text;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "origin_ref" uuid;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "turn_event_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_chats_open_key_uq" ON "app"."agent_chats" ("organization_id","agent_id","open_key") WHERE open_key is not null;--> statement-breakpoint
CREATE INDEX "agent_chats_owner_activity_idx" ON "app"."agent_chats" ("organization_id","owner_user_id","agent_id","last_activity_at");--> statement-breakpoint
CREATE INDEX "agent_chats_chat_open_day_idx" ON "app"."agent_chats" ("organization_id","agent_id","created_at") WHERE origin_kind = 'chat_open';--> statement-breakpoint
ALTER TABLE "app"."agent_chats" ADD CONSTRAINT "agent_chats_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."agent_chats" ADD CONSTRAINT "agent_chats_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."agent_chats" ADD CONSTRAINT "agent_chats_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_origin_kind_check" CHECK ("origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','task','chat_open'));--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_stopped_check" CHECK ("stopped_by_user_id" is null or "stopped_at" is not null);--> statement-breakpoint
ALTER TABLE "app"."agents" ADD CONSTRAINT "agents_color_check" CHECK ("color" is null or "color" in ('indigo','violet','fuchsia','rose','amber','emerald','sky','slate'));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_dm_delivery_check" CHECK ("dm_delivery" in ('same','new_chat'));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_dm_delivery_target_check" CHECK ("dm_delivery" = 'same' or "target_kind" = 'dm');--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_origin_kind_check" CHECK ("origin_kind" is null or "origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','task','chat_open'));--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" DROP CONSTRAINT "ai_usage_records_kind_check", ADD CONSTRAINT "ai_usage_records_kind_check" CHECK (("kind" in ('chat','title') and "generation_id" is not null and "conversation_id" is not null)
        or ("kind" in ('digest','session_summary') and "subject_id" is not null and "generation_id" is null)
        or ("kind" = 'work_zone' and "subject_id" is not null and "work_session_id" is not null and "generation_id" is null and "conversation_id" is null)
        or ("kind" = 'agent_chat_title' and "subject_id" is not null and "generation_id" is null));--> statement-breakpoint
ALTER TABLE "app"."notifications" DROP CONSTRAINT "notifications_kind_check", ADD CONSTRAINT "notifications_kind_check" CHECK ("kind" in ('mention','channel','here','dm','group_dm','thread_reply','ai_chat_shared','card_updated','team_mention','agent_chat_opened'));--> statement-breakpoint
-- Backfill (D-02): each live personal agent's DM with its owner (`dm_key` 'agent:<agent>|user:<owner>') becomes the
-- agent's first chat. The migrator bypasses RLS; nothing else is read or written.
INSERT INTO app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source, emoji,
                             origin_kind, last_activity_at, created_at)
SELECT c.id, c.organization_id, a.id, a.owner_user_id, 'First chat', 'auto', 'chat', 'dm',
       coalesce((SELECT max(m.created_at) FROM app.messages m
                  WHERE m.organization_id = c.organization_id AND m.conversation_id = c.id), c.created_at),
       c.created_at
  FROM app.conversations c
  JOIN app.agents a
    ON a.organization_id = c.organization_id
   AND a.scope = 'personal' AND a.deleted_at IS NULL AND a.owner_user_id IS NOT NULL
   AND c.dm_key = 'agent:' || a.id::text || '|user:' || a.owner_user_id::text
 WHERE c.kind = 'dm'
ON CONFLICT DO NOTHING;