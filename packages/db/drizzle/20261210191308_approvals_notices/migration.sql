-- Phase 07.24 (D-05, D-10 … D-17, D-24, D-26, D-27, D-32, D-35; ADR-0060): Approvals, notices and questions. Four new
-- tables, each with `organization_id`:
-- `app.notices` (D-05, D-07, D-25): one notice for one person (owner `user_id`), an optional agent (single-column key,
-- ON DELETE SET NULL, so a composite key never clears the organization), a kind and a source from the closed lists of
-- `@ocw/contracts` (14 kinds, 6 sources), a source reference by stable id (type and id both or neither), a title (1-120)
-- and plain-text body (≤ 500), a closed link shape (conversation / message / automation / scheduled / account_pool, each
-- with exactly its ids; no foreign keys: a notice outlives what it points at), the state open / seen / snoozed (with its
-- instant) / done (with its time), `silent` (arrived under the daily digest) and a per-person dedupe key (≤ 200, unique
-- when set); indexes for the owner's tabs, the unsnooze instant and the 30-day purge.
-- `app.person_preferences` (D-08, D-18, D-32): pk (organization, user); the person's IANA zone (≤ 64, null = not set),
-- the daily digest (off, 'HH:MM' default '09:00') and the local date of the last digest.
-- `app.notice_mutes` (D-07): pk (organization, user, kind); only the nine mutable kinds.
-- `app.agent_questions` (D-10, D-11, D-31, D-35): an agent's question card: composite (organization, id) keys to the
-- agent and the conversation, both ON DELETE CASCADE like `agent_chats`; the asked person, the asking turn
-- (`event_id`, one open question per turn), the card (nullable until it is posted in the same transaction, unique),
-- the question (1-500), 2-6 option labels, Other… allowed or not, `outside_content` (the asking turn had read outside
-- content: the answer turn inherits the taint), one answer (an existing option, or Other… where allowed, by someone at a
-- time), the expiry, never both answered and expired; partial indexes for the person's and the conversation's open ones.
-- New columns: `messages.answers_question_id` (D-11, D-12: the question a message answers, structural, unique when set,
-- no foreign key); `automations.schedule_kind` (D-13, D-17, D-27: default 'cron'; 'once' at `run_once_at`; 'board_date'
-- with `board_date_field` (≤ 64) and `board_date_offset_days` (0-60), its daily time kept as `M H * * *` in
-- `schedule_cron`), `run_once_at`, `ends_on` (D-14, repeating schedules only), `ended_at` + `end_reason` (D-26: once /
-- end_date / missed / cancelled, set together with a cleared next run), `model_provider` + `model_id` (D-15, D-24: the
-- bot catalog's model, both or neither, only on a DM with "A new chat each run", never on a digest or a reminder),
-- `reminder_note` (D-16, ≤ 500, reminders only); the same proposal columns on `automation_drafts` (D-19: schedule kind,
-- once instant, end date, board-date field and offset, action kind `agent_turn` / `reminder`, reminder note;
-- `schedule_cron` nullable for a once; a `board` target only with board_date).
-- Widened checks (drop/add): `agent_turns_origin_kind_check` and `messages_origin_kind_check` (+ `question_answer`,
-- D-12), `message_cards_kind_check` (+ `question`, D-10), `automations_action_kind_check` (+ `reminder`, D-16),
-- `automations_schedule_check` and `automations_target_check` (D-13, D-27: a board target without a column only with
-- board_date, which needs a board target), `automations_digest_check` (no bot-catalog model, D-24),
-- `automation_drafts_schedule_len_check`, `automation_drafts_target_check` and `automation_drafts_instructions_len_check`
-- (≤ 4000; non-empty for an agent run moves to `automation_drafts_reminder_check`). New checks: automations
-- `board_date`, `reminder`, `ended`, `model`, `model_delivery`, `ends_on`, `reminder_note_len`; drafts `action_kind`,
-- `reminder`, `board_date`, `ends_on`, `reminder_note_len`.
-- RLS: the generic tenant loop covers the four tables; the owner and audience policies, the INSERT revoke on notices,
-- the TRUNCATE revokes and the SECURITY DEFINER writers (`app.insert_notice`, …) come from post-migrate.sql (07.24-07).
-- Additive only: new tables, nullable or defaulted columns, one NOT NULL relaxed, widened checks and new checks every
-- existing row already satisfies (defaults: 'cron', 'agent_turn', no instant, no end, no model, no note); no drop, no
-- rename, no data update, no backfill. N-1 code keeps working (it never reads the new tables or columns, its writes get
-- the defaults, and every check accepts every value it writes).
-- Chained after 20261209173342_agent_section (re-chain before merge if main gains a migration)
-- Forward-only. Rollback (as ocw_migrator): DROP TABLE app.notices, app.person_preferences, app.notice_mutes,
-- app.agent_questions (their policies, indexes and checks go with them); delete every automation and proposal that uses
-- a new value (schedule_kind <> 'cron', action_kind = 'reminder', a model, an end) and every `question_answer` turn
-- origin, message origin and `question` card, then drop the added columns (ALTER TABLE app.messages DROP COLUMN
-- answers_question_id; ALTER TABLE app.automations DROP COLUMN schedule_kind, run_once_at, ends_on, ended_at,
-- end_reason, board_date_field, board_date_offset_days, model_provider, model_id, reminder_note; ALTER TABLE
-- app.automation_drafts DROP COLUMN schedule_kind, run_once_at, ends_on, board_date_field, board_date_offset_days,
-- action_kind, reminder_note and SET NOT NULL on schedule_cron; their checks go with them); restore the widened checks as
-- 20261209173342_agent_section (origin kinds), 20261207174939_hr_core (card kinds) and 20261030071129_automations
-- (automation and proposal checks) left them; run the previous release's post-migrate; delete this migration's row from
-- drizzle.__drizzle_migrations.
CREATE TABLE "app"."agent_questions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"asked_user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"thread_root_message_id" uuid,
	"card_message_id" uuid CONSTRAINT "agent_questions_card_message_uq" UNIQUE,
	"event_id" uuid NOT NULL,
	"question" text NOT NULL,
	"options" jsonb NOT NULL,
	"allow_other" boolean DEFAULT false NOT NULL,
	"outside_content" boolean DEFAULT false NOT NULL,
	"answered_at" timestamp with time zone,
	"answered_by" uuid,
	"answer_option" integer,
	"answer_message_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"expired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_questions_question_len_check" CHECK (char_length("question") between 1 and 500),
	CONSTRAINT "agent_questions_options_check" CHECK (jsonb_typeof("options") = 'array' and jsonb_array_length("options") between 2 and 6),
	CONSTRAINT "agent_questions_answer_check" CHECK (("answered_at" is null) = ("answered_by" is null)
        and ("answer_option" is null or ("answered_at" is not null and "answer_option" >= 0
          and "answer_option" <= 5 and "answer_option" < jsonb_array_length("options")))
        and ("answered_at" is null or "answer_option" is not null or "allow_other")
        and ("answer_message_id" is null or "answered_at" is not null)),
	CONSTRAINT "agent_questions_closed_check" CHECK (not ("answered_at" is not null and "expired_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."notice_mutes" (
	"organization_id" uuid,
	"user_id" uuid,
	"kind" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notice_mutes_pkey" PRIMARY KEY("organization_id","user_id","kind"),
	CONSTRAINT "notice_mutes_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','system.agent_chat_opened'))
);
--> statement-breakpoint
CREATE TABLE "app"."notices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"source_ref_type" text,
	"source_ref_id" uuid,
	"title" text NOT NULL,
	"body" text,
	"link_kind" text,
	"link_conversation_id" uuid,
	"link_ref_id" uuid,
	"state" text DEFAULT 'open' NOT NULL,
	"silent" boolean DEFAULT false NOT NULL,
	"snoozed_until" timestamp with time zone,
	"seen_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"dedupe_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','digest.daily','follow_up.due')),
	CONSTRAINT "notices_source_check" CHECK ("source" in ('agent','automation','task','reminder','system','follow_up')),
	CONSTRAINT "notices_source_ref_check" CHECK (("source_ref_type" is null) = ("source_ref_id" is null)
        and ("source_ref_type" is null or "source_ref_type" in ('agent_turn','automation','automation_run','bot_task','pool_account','conversation'))),
	CONSTRAINT "notices_title_len_check" CHECK (char_length("title") between 1 and 120),
	CONSTRAINT "notices_body_len_check" CHECK ("body" is null or char_length("body") <= 500),
	CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled') and "link_conversation_id" is null
              and "link_ref_id" is not null)
            or ("link_kind" = 'account_pool' and "link_conversation_id" is null and "link_ref_id" is null)))),
	CONSTRAINT "notices_state_check" CHECK ("state" in ('open','seen','snoozed','done')),
	CONSTRAINT "notices_snooze_check" CHECK (("state" = 'snoozed') = ("snoozed_until" is not null)),
	CONSTRAINT "notices_done_check" CHECK (("state" = 'done') = ("done_at" is not null)),
	CONSTRAINT "notices_dedupe_len_check" CHECK ("dedupe_key" is null or char_length("dedupe_key") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "app"."person_preferences" (
	"organization_id" uuid,
	"user_id" uuid,
	"time_zone" text,
	"digest_enabled" boolean DEFAULT false NOT NULL,
	"digest_time" text DEFAULT '09:00' NOT NULL,
	"last_digest_on" date,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "person_preferences_pkey" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "person_preferences_time_zone_len_check" CHECK ("time_zone" is null or char_length("time_zone") between 1 and 64),
	CONSTRAINT "person_preferences_digest_time_check" CHECK ("digest_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
);
--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "schedule_kind" text DEFAULT 'cron' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "run_once_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "ends_on" date;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "board_date_field" text;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "board_date_offset_days" integer;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "action_kind" text DEFAULT 'agent_turn' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "reminder_note" text;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "schedule_kind" text DEFAULT 'cron' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "run_once_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "ends_on" date;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "end_reason" text;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "board_date_field" text;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "board_date_offset_days" integer;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "model_provider" text;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "model_id" text;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "reminder_note" text;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "answers_question_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ALTER COLUMN "schedule_cron" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_questions_open_per_turn_uq" ON "app"."agent_questions" ("organization_id","agent_id","event_id") WHERE answered_at is null and expired_at is null;--> statement-breakpoint
CREATE INDEX "agent_questions_pending_idx" ON "app"."agent_questions" ("organization_id","asked_user_id") WHERE answered_at is null and expired_at is null;--> statement-breakpoint
CREATE INDEX "agent_questions_conversation_open_idx" ON "app"."agent_questions" ("organization_id","conversation_id") WHERE answered_at is null and expired_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_answers_question_uq" ON "app"."messages" ("answers_question_id") WHERE answers_question_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "notices_dedupe_uq" ON "app"."notices" ("organization_id","user_id","dedupe_key") WHERE dedupe_key is not null;--> statement-breakpoint
CREATE INDEX "notices_owner_state_idx" ON "app"."notices" ("organization_id","user_id","state","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "notices_snoozed_idx" ON "app"."notices" ("snoozed_until") WHERE state = 'snoozed';--> statement-breakpoint
CREATE INDEX "notices_done_idx" ON "app"."notices" ("done_at") WHERE state = 'done';--> statement-breakpoint
ALTER TABLE "app"."agent_questions" ADD CONSTRAINT "agent_questions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."agent_questions" ADD CONSTRAINT "agent_questions_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."agent_questions" ADD CONSTRAINT "agent_questions_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."notice_mutes" ADD CONSTRAINT "notice_mutes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."notices" ADD CONSTRAINT "notices_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."notices" ADD CONSTRAINT "notices_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "app"."agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_action_kind_check" CHECK ("action_kind" in ('agent_turn','reminder'));--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_reminder_check" CHECK (("action_kind" <> 'reminder' or ("instructions" = ''
          and ("target_kind" = 'dm' or ("target_kind" = 'board' and "schedule_kind" = 'board_date'))))
        and ("action_kind" <> 'agent_turn' or char_length("instructions") >= 1)
        and ("action_kind" = 'reminder' or "reminder_note" is null));--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_board_date_check" CHECK (("schedule_kind" = 'board_date' and "board_date_field" is not null and "board_date_offset_days" is not null
          and char_length("board_date_field") between 1 and 64 and "board_date_offset_days" between 0 and 60)
        or ("schedule_kind" <> 'board_date' and "board_date_field" is null and "board_date_offset_days" is null));--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_ends_on_check" CHECK ("ends_on" is null or "schedule_kind" in ('cron','board_date'));--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_reminder_note_len_check" CHECK ("reminder_note" is null or char_length("reminder_note") <= 500);--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_board_date_check" CHECK (("schedule_kind" = 'board_date' and "board_date_field" is not null and "board_date_offset_days" is not null
          and char_length("board_date_field") between 1 and 64 and "board_date_offset_days" between 0 and 60)
        or ("schedule_kind" <> 'board_date' and "board_date_field" is null and "board_date_offset_days" is null));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_reminder_check" CHECK (("action_kind" <> 'reminder' or ("trigger_kind" = 'schedule'
          and ("target_kind" = 'dm' or ("target_kind" = 'board' and "schedule_kind" = 'board_date'))
          and not "fan_out_enabled" and "model_provider" is null and "model_id" is null
          and "instructions" = ''))
        and ("action_kind" = 'reminder' or "reminder_note" is null));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_ended_check" CHECK (("ended_at" is null) = ("end_reason" is null)
        and ("end_reason" is null or "end_reason" in ('once','end_date','missed','cancelled'))
        and ("ended_at" is null or "next_run_at" is null));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_model_check" CHECK (("model_provider" is null and "model_id" is null)
        or ("model_provider" is not null and "model_id" is not null
          and char_length("model_provider") between 1 and 64 and char_length("model_id") between 1 and 200));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_model_delivery_check" CHECK (("model_provider" is null and "model_id" is null)
        or ("target_kind" = 'dm' and "dm_delivery" = 'new_chat'));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_ends_on_check" CHECK ("ends_on" is null or ("trigger_kind" = 'schedule' and "schedule_kind" in ('cron','board_date')));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_reminder_note_len_check" CHECK ("reminder_note" is null or char_length("reminder_note") <= 500);--> statement-breakpoint
ALTER TABLE "app"."agent_turns" DROP CONSTRAINT "agent_turns_origin_kind_check", ADD CONSTRAINT "agent_turns_origin_kind_check" CHECK ("origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','task','chat_open','question_answer'));--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" DROP CONSTRAINT "automation_drafts_instructions_len_check", ADD CONSTRAINT "automation_drafts_instructions_len_check" CHECK (char_length("instructions") <= 4000);--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" DROP CONSTRAINT "automation_drafts_schedule_len_check", ADD CONSTRAINT "automation_drafts_schedule_len_check" CHECK (char_length("time_zone") between 1 and 64
        and (("schedule_kind" in ('cron','board_date') and "schedule_cron" is not null
            and char_length("schedule_cron") between 9 and 120 and "run_once_at" is null)
          or ("schedule_kind" = 'once' and "schedule_cron" is null and "run_once_at" is not null)));--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" DROP CONSTRAINT "automation_drafts_target_check", ADD CONSTRAINT "automation_drafts_target_check" CHECK ((("target_kind" = 'dm' and "conversation_id" is null and "thread_root_message_id" is null)
        or ("target_kind" = 'channel' and "conversation_id" is not null and "thread_root_message_id" is null)
        or ("target_kind" = 'thread' and "conversation_id" is not null and "thread_root_message_id" is not null)
        or ("target_kind" = 'board' and "conversation_id" is not null and "thread_root_message_id" is null
          and "schedule_kind" = 'board_date'))
        and ("schedule_kind" <> 'board_date' or "target_kind" = 'board'));--> statement-breakpoint
ALTER TABLE "app"."automations" DROP CONSTRAINT "automations_action_kind_check", ADD CONSTRAINT "automations_action_kind_check" CHECK ("action_kind" in ('agent_turn','digest','reminder'));--> statement-breakpoint
ALTER TABLE "app"."automations" DROP CONSTRAINT "automations_schedule_check", ADD CONSTRAINT "automations_schedule_check" CHECK (("trigger_kind" = 'schedule' and "time_zone" is not null and char_length("time_zone") between 1 and 64
          and (("schedule_kind" in ('cron','board_date') and "schedule_cron" is not null
              and char_length("schedule_cron") between 9 and 120 and "run_once_at" is null)
            or ("schedule_kind" = 'once' and "schedule_cron" is null and "run_once_at" is not null)))
        or ("trigger_kind" <> 'schedule' and "schedule_kind" = 'cron' and "schedule_cron" is null
          and "time_zone" is null and "run_once_at" is null));--> statement-breakpoint
ALTER TABLE "app"."automations" DROP CONSTRAINT "automations_target_check", ADD CONSTRAINT "automations_target_check" CHECK ((("target_kind" = 'dm' and "conversation_id" is null and "thread_root_message_id" is null
          and "board_column_id" is null)
        or ("target_kind" = 'channel' and "conversation_id" is not null and "thread_root_message_id" is null
          and "board_column_id" is null)
        or ("target_kind" = 'thread' and "conversation_id" is not null and "thread_root_message_id" is not null
          and "board_column_id" is null)
        or ("target_kind" = 'board' and "conversation_id" is not null and "thread_root_message_id" is null
          and (("schedule_kind" <> 'board_date' and "board_column_id" is not null)
            or ("schedule_kind" = 'board_date' and "board_column_id" is null))))
        and ("schedule_kind" <> 'board_date' or "target_kind" = 'board'));--> statement-breakpoint
ALTER TABLE "app"."automations" DROP CONSTRAINT "automations_digest_check", ADD CONSTRAINT "automations_digest_check" CHECK ("action_kind" <> 'digest' or ("trigger_kind" = 'schedule' and "target_kind" = 'dm'
          and "model_provider" is null and "model_id" is null));--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question'));--> statement-breakpoint
ALTER TABLE "app"."messages" DROP CONSTRAINT "messages_origin_kind_check", ADD CONSTRAINT "messages_origin_kind_check" CHECK ("origin_kind" is null or "origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','task','chat_open','question_answer'));