-- Phase 07.26 (D-02, D-17, D-20, D-27, D-29, D-37, D-38, D-52, D-55, D-58): bootstrap and connect. Five new tables,
-- each with `organization_id` (tenant policy, ENABLE + FORCE RLS from post-migrate's loop):
-- `app.agent_onboarding` (D-02): a person's onboarding interview with one of their agents, one row per (organization,
-- agent, owner) (`agent_onboarding_agent_owner_uq`); status running / done / skipped, the chat it runs in, a BCP-47
-- locale hint (<= 35), start, last turn and completion times, runs (>= 1) and turns (>= 0); the idle sweep's partial
-- index on running rows; composite (organization, agent) key, ON DELETE CASCADE. Owner-only (`*_owner_only` +
-- `*_owner_restrict` in post-migrate).
-- `app.assistant_imports` (D-17, D-19, D-20): an import from another assistant (chatgpt / claude / idem / paste) into
-- the owner's personal scope with one agent; status uploading / parsing / ready / applied / failed / undone / expired,
-- a closed refusal code, the raw object key (`org/<org>/imports/<user>/<importId>/raw`, ids only), sizes and counts
-- (>= 0), the preview (<= 4 MiB) and its SHA-256, the import chat and its summary message, parse / apply / undo /
-- expiry times; one upload or parse at a time per person (`assistant_imports_one_parsing_uq`); the owner's list and the
-- raw sweep's indexes. Owner-only.
-- `app.assistant_import_files` (D-20): the memory file and version an applied import wrote (path 1-255, version >= 1),
-- going with its import and with its memory file (ON DELETE CASCADE). Owner-only.
-- `app.connector_proposals` (D-27, D-28, D-58): a member's proposed MCP server: the URL and its normalised key (1-2000),
-- a note (<= 280), source registry / directory / url with its reference, the chat and agent it came from, the closed
-- discovery hint shape, status pending / approved / rejected / withdrawn / expired, the created server, the decision,
-- a reason (<= 280), the `connector.add` approval request and the expiry; one pending proposal per (organization,
-- URL key) (`connector_proposals_pending_url_uq`). Proposer-only (`connector_proposals_proposer_only`); admins read
-- through `app.connector_proposals_for_admin` (post-migrate).
-- `app.connector_bot_connections` (D-29, D-45): a bot's fixed account on a per-member server, one per (organization,
-- agent, server) (`connector_bot_connections_uq`); status pending / connected / needs_reconnect, the sealed secret
-- (SecretReference, ON DELETE SET NULL) and token metadata mirroring `connector_connections`; composite keys to the bot
-- and the server, ON DELETE CASCADE. Tenant-only; cleared through `app.clear_connector_bot_connections` (post-migrate).
-- New column: `memory_files.outside_content` and `memory_file_revisions.outside_content` (D-17, D-57), boolean NOT NULL
-- DEFAULT false (sticky, set by imports).
-- Widened checks: turn origins + `onboarding`, `import` (messages and agent_turns, D-37); card kinds + `profile`,
-- `connector_offer`, `connector_setup` (D-34, D-55); agent-chat origin + `import` with a required ref (D-52); notice
-- kinds and mutable kinds + `onboarding.paused`, `connector.proposed|approved|rejected|expired`; notice links +
-- `connector_proposal`, `connector` (no conversation, a ref).
-- Additive only: no existing row changes (old memory files read outside_content = false).
-- Chained after 20261211053537_files (re-chain before merge if main gains a migration)
CREATE TABLE "app"."agent_onboarding" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"status" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"locale" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_turn_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"runs" integer DEFAULT 1 NOT NULL,
	"turns" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_onboarding_agent_owner_uq" UNIQUE("organization_id","agent_id","owner_user_id"),
	CONSTRAINT "agent_onboarding_status_check" CHECK ("status" in ('running','done','skipped')),
	CONSTRAINT "agent_onboarding_locale_check" CHECK ("locale" is null or (char_length("locale") <= 35
        and "locale" ~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$')),
	CONSTRAINT "agent_onboarding_runs_check" CHECK ("runs" >= 1),
	CONSTRAINT "agent_onboarding_turns_check" CHECK ("turns" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."assistant_import_files" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"memory_file_id" uuid NOT NULL,
	"scope_id" uuid NOT NULL,
	"path" text NOT NULL,
	"version_written" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_import_files_path_check" CHECK (char_length("path") between 1 and 255),
	CONSTRAINT "assistant_import_files_version_check" CHECK ("version_written" >= 1)
);
--> statement-breakpoint
CREATE TABLE "app"."assistant_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"source" text NOT NULL,
	"status" text NOT NULL,
	"refusal_code" text,
	"raw_object_key" text,
	"raw_bytes" bigint DEFAULT 0 NOT NULL,
	"preview" jsonb,
	"preview_hash" text,
	"item_count" integer DEFAULT 0 NOT NULL,
	"file_count" integer DEFAULT 0 NOT NULL,
	"conversation_id" uuid,
	"summary_message_id" uuid,
	"parsed_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"undone_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_imports_source_check" CHECK ("source" in ('chatgpt','claude','idem','paste')),
	CONSTRAINT "assistant_imports_status_check" CHECK ("status" in ('uploading','parsing','ready','applied','failed','undone','expired')),
	CONSTRAINT "assistant_imports_refusal_code_check" CHECK ("refusal_code" is null or "refusal_code" ~ '^[a-z_]{1,40}$'),
	CONSTRAINT "assistant_imports_raw_key_check" CHECK ("raw_object_key" is null or "raw_object_key" ~ '^org/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/imports/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/raw$'),
	CONSTRAINT "assistant_imports_raw_bytes_check" CHECK ("raw_bytes" >= 0),
	CONSTRAINT "assistant_imports_preview_size_check" CHECK ("preview" is null or pg_column_size("preview") <= 4194304),
	CONSTRAINT "assistant_imports_preview_hash_check" CHECK ("preview_hash" is null or "preview_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assistant_imports_counts_check" CHECK ("item_count" >= 0 and "file_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."connector_bot_connections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"status" text NOT NULL,
	"secret_id" uuid,
	"connected_by" uuid,
	"connected_as" text,
	"issuer" text,
	"client_id" text,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"access_expires_at" timestamp with time zone,
	"last_error" text,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_bot_connections_uq" UNIQUE("organization_id","agent_id","server_id"),
	CONSTRAINT "connector_bot_connections_status_check" CHECK ("status" in ('pending','connected','needs_reconnect')),
	CONSTRAINT "connector_bot_connections_label_len_check" CHECK ("connected_as" is null or char_length("connected_as") <= 200),
	CONSTRAINT "connector_bot_connections_last_error_len_check" CHECK ("last_error" is null or char_length("last_error") <= 64)
);
--> statement-breakpoint
CREATE TABLE "app"."connector_proposals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"proposer_user_id" uuid NOT NULL,
	"url" text NOT NULL,
	"url_key" text NOT NULL,
	"note" text,
	"source" text NOT NULL,
	"registry_name" text,
	"registry_version" text,
	"directory_id" text,
	"conversation_id" uuid,
	"agent_id" uuid,
	"auth_hint" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"server_id" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"reason" text,
	"approval_request_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_proposals_status_check" CHECK ("status" in ('pending','approved','rejected','withdrawn','expired')),
	CONSTRAINT "connector_proposals_source_check" CHECK ("source" in ('registry','directory','url')),
	CONSTRAINT "connector_proposals_note_len_check" CHECK ("note" is null or char_length("note") <= 280),
	CONSTRAINT "connector_proposals_reason_len_check" CHECK ("reason" is null or char_length("reason") <= 280),
	CONSTRAINT "connector_proposals_url_len_check" CHECK (char_length("url") between 1 and 2000 and char_length("url_key") between 1 and 2000),
	CONSTRAINT "connector_proposals_refs_len_check" CHECK (("registry_name" is null or char_length("registry_name") between 1 and 200)
        and ("registry_version" is null or char_length("registry_version") between 1 and 64)
        and ("directory_id" is null or char_length("directory_id") between 1 and 100)),
	CONSTRAINT "connector_proposals_auth_hint_check" CHECK ("auth_hint" is null or coalesce(case
        when jsonb_typeof("auth_hint") <> 'object' then false
        when "auth_hint" ->> 'kind' = 'oauth' then "auth_hint" - 'kind' - 'host' = '{}'::jsonb
          and jsonb_typeof("auth_hint" -> 'host') = 'string'
          and char_length("auth_hint" ->> 'host') between 1 and 260
        when "auth_hint" ->> 'kind' = 'none' then "auth_hint" - 'kind' - 'tools' = '{}'::jsonb
          and jsonb_typeof("auth_hint" -> 'tools') = 'number'
        when "auth_hint" ->> 'kind' = 'unreachable' then "auth_hint" - 'kind' = '{}'::jsonb
        else false end, false))
);
--> statement-breakpoint
ALTER TABLE "app"."memory_file_revisions" ADD COLUMN "outside_content" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."memory_files" ADD COLUMN "outside_content" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "agent_onboarding_running_idx" ON "app"."agent_onboarding" ("organization_id","last_turn_at") WHERE status = 'running';--> statement-breakpoint
CREATE INDEX "assistant_import_files_import_idx" ON "app"."assistant_import_files" ("import_id");--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_imports_one_parsing_uq" ON "app"."assistant_imports" ("organization_id","owner_user_id") WHERE status in ('uploading','parsing');--> statement-breakpoint
CREATE INDEX "assistant_imports_owner_idx" ON "app"."assistant_imports" ("organization_id","owner_user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "assistant_imports_raw_idx" ON "app"."assistant_imports" ("created_at") WHERE raw_object_key is not null;--> statement-breakpoint
CREATE INDEX "connector_bot_connections_server_idx" ON "app"."connector_bot_connections" ("server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_proposals_pending_url_uq" ON "app"."connector_proposals" ("organization_id","url_key") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "connector_proposals_proposer_idx" ON "app"."connector_proposals" ("organization_id","proposer_user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "connector_proposals_status_idx" ON "app"."connector_proposals" ("organization_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "connector_proposals_expiry_idx" ON "app"."connector_proposals" ("expires_at") WHERE status = 'pending';--> statement-breakpoint
ALTER TABLE "app"."agent_onboarding" ADD CONSTRAINT "agent_onboarding_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."agent_onboarding" ADD CONSTRAINT "agent_onboarding_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."assistant_import_files" ADD CONSTRAINT "assistant_import_files_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."assistant_import_files" ADD CONSTRAINT "assistant_import_files_import_id_assistant_imports_id_fkey" FOREIGN KEY ("import_id") REFERENCES "app"."assistant_imports"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."assistant_import_files" ADD CONSTRAINT "assistant_import_files_memory_file_id_memory_files_id_fkey" FOREIGN KEY ("memory_file_id") REFERENCES "app"."memory_files"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."assistant_imports" ADD CONSTRAINT "assistant_imports_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."assistant_imports" ADD CONSTRAINT "assistant_imports_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_bot_connections" ADD CONSTRAINT "connector_bot_connections_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_bot_connections" ADD CONSTRAINT "connector_bot_connections_secret_id_secrets_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "app"."secrets"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."connector_bot_connections" ADD CONSTRAINT "connector_bot_connections_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_bot_connections" ADD CONSTRAINT "connector_bot_connections_mcp_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_proposals" ADD CONSTRAINT "connector_proposals_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_proposals" ADD CONSTRAINT "connector_proposals_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "app"."agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."connector_proposals" ADD CONSTRAINT "connector_proposals_server_id_mcp_servers_id_fkey" FOREIGN KEY ("server_id") REFERENCES "app"."mcp_servers"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."connector_proposals" ADD CONSTRAINT "connector_proposals_approval_fk" FOREIGN KEY ("approval_request_id") REFERENCES "app"."approval_requests"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_chats" DROP CONSTRAINT "agent_chats_origin_kind_check", ADD CONSTRAINT "agent_chats_origin_kind_check" CHECK ("origin_kind" in ('human','dm','chat_open','automation','import'));--> statement-breakpoint
ALTER TABLE "app"."agent_chats" DROP CONSTRAINT "agent_chats_origin_ref_check", ADD CONSTRAINT "agent_chats_origin_ref_check" CHECK ("origin_kind" not in ('chat_open','automation','import') or "origin_ref" is not null);--> statement-breakpoint
ALTER TABLE "app"."agent_turns" DROP CONSTRAINT "agent_turns_origin_kind_check", ADD CONSTRAINT "agent_turns_origin_kind_check" CHECK ("origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','task','chat_open','question_answer','onboarding','import'));--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup'));--> statement-breakpoint
ALTER TABLE "app"."messages" DROP CONSTRAINT "messages_origin_kind_check", ADD CONSTRAINT "messages_origin_kind_check" CHECK ("origin_kind" is null or "origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','task','chat_open','question_answer','onboarding','import'));--> statement-breakpoint
ALTER TABLE "app"."notice_mutes" DROP CONSTRAINT "notice_mutes_kind_check", ADD CONSTRAINT "notice_mutes_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','system.agent_chat_opened','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" = 'account_pool' and "link_conversation_id" is null and "link_ref_id" is null))));