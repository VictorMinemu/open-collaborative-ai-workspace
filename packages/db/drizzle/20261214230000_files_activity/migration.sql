-- Phase 07.30, ADR-0066. Additive migration after the search phase in the integration chain.
-- A prior connection remains its owner's default, sealed with the original AAD. Never open a credential here.
-- Roll forward with a corrective migration. Going back would lose accounts, history and access decisions.
CREATE TABLE "app"."connector_member_notes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"body" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_member_notes_owner_server_uq" UNIQUE("organization_id","user_id","server_id"),
	CONSTRAINT "connector_member_notes_body_ck" CHECK (octet_length("body") <= 2048 and "version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "app"."file_renditions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"source_sha256" text NOT NULL,
	"kind" text NOT NULL,
	"object_key" text NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_renditions_org_sha_kind_uq" UNIQUE("organization_id","source_sha256","kind"),
	CONSTRAINT "file_renditions_kind_ck" CHECK ("kind" in ('table_json','document_pdf','workbook_xlsx')),
	CONSTRAINT "file_renditions_bytes_ck" CHECK ("bytes" between 0 and 52428800),
	CONSTRAINT "file_renditions_sha_ck" CHECK ("source_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."mcp_server_audiences" (
	"organization_id" uuid NOT NULL,
	"server_id" uuid,
	"kind" text,
	"target_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_server_audiences_pkey" PRIMARY KEY("server_id","kind","target_id"),
	CONSTRAINT "mcp_server_audiences_kind_ck" CHECK ("kind" in ('user','unit'))
);
--> statement-breakpoint
CREATE TABLE "app"."saved_file_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"saved_file_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"object_key" text NOT NULL,
	"bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"added" integer DEFAULT 0 NOT NULL,
	"removed" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_file_revisions_file_version_uq" UNIQUE("saved_file_id","version"),
	CONSTRAINT "saved_file_revisions_version_ck" CHECK ("version" >= 1 and "bytes" >= 0 and "added" >= 0 and "removed" >= 0),
	CONSTRAINT "saved_file_revisions_sha_ck" CHECK ("sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."work_project_proposals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"payload" jsonb NOT NULL,
	"approval_id" uuid,
	"message_id" uuid,
	"creation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_project_proposals_size_ck" CHECK (pg_column_size("payload") <= 131072)
);
--> statement-breakpoint
ALTER TABLE "app"."connector_connections" DROP CONSTRAINT "connector_connections_org_user_server_uq";--> statement-breakpoint
ALTER TABLE "app"."bot_turn_activity" ADD COLUMN "reasoning_text" text;--> statement-breakpoint
ALTER TABLE "app"."bot_turn_activity" ADD COLUMN "reasoning_ms" integer;--> statement-breakpoint
ALTER TABLE "app"."bot_turn_activity" ADD COLUMN "started_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."bot_turn_activity" ADD COLUMN "reports" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."bot_turn_activity" ADD COLUMN "files_changed" integer;--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD COLUMN "label" text DEFAULT 'Account 1' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD COLUMN "label_key" text DEFAULT 'account 1' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD COLUMN "is_default" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD COLUMN "aad_form" smallint DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "scratch_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "supports_scratch" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."mcp_servers" ADD COLUMN "account_choice" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."projects" ADD COLUMN "kind" text DEFAULT 'folder' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."projects" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."projects" ADD COLUMN "scratch_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."projects" ADD COLUMN "scratch_ready" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."projects" ADD COLUMN "scratch_removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" ADD COLUMN "scope_user_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."tool_call_approvals" ADD COLUMN "connection_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD COLUMN "approval_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD COLUMN "card_message_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD COLUMN "first_prompt" text;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD COLUMN "extra_team_unit_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD COLUMN "first_session_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD COLUMN "scratch_session_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_zone_policies" ADD COLUMN "scratch_retention_days" smallint DEFAULT 14 NOT NULL;--> statement-breakpoint
-- The provider label remains untouched. Keep the selector safe for display, leave
-- "default" available for the current default, and fit the contract's UTF-16 limit.
WITH cleaned AS (
  SELECT id, left(btrim(regexp_replace(account_label,
    U&'[[:cntrl:]\00ad\0600-\0605\061c\06dd\070f\0890\0891\08e2\180e\200b-\200f\202a-\202e\2060-\206f\feff\fff9-\fffb\+0110bd\+0110cd\+013430-\+01343f\+01bca0-\+01bca3\+01d173-\+01d17a\+0e0001\+0e0020-\+0e007f]', '', 'g')),60) AS name
  FROM app.connector_connections
), labels AS (
  SELECT id, btrim(CASE WHEN char_length(name)+regexp_count(name,U&'[\+010000-\+10ffff]')>60
    THEN left(name,30) ELSE name END) AS label
  FROM cleaned
), keyed AS (
  SELECT id,label,lower(app.unaccent('app.unaccent'::regdictionary,normalize(label,NFKD))) AS key
  FROM labels
), safe AS (
  SELECT id,label,key,key IS NOT NULL AND key NOT IN ('','default') AND char_length(key)<=240 AS valid
  FROM keyed
)
UPDATE app.connector_connections c SET
 label = CASE WHEN l.valid THEN l.label ELSE 'Account 1' END,
 label_key = CASE WHEN l.valid THEN l.key ELSE 'account 1' END,
 is_default = true, aad_form = 1
FROM safe l WHERE c.id = l.id;--> statement-breakpoint
UPDATE app.member_account_shares s SET resource_id = c.id
FROM app.connector_connections c
WHERE s.resource_kind = 'connector' AND s.organization_id = c.organization_id
 AND s.user_id = c.user_id AND s.resource_id = c.server_id;--> statement-breakpoint
ALTER TABLE "app"."watched_records" ADD COLUMN "check_connection_id" uuid;--> statement-breakpoint
-- Existing shared watches used the linker's only account. Keep an absent handle unresolved.
UPDATE app.watched_records w
 SET check_connection_id = c.id
 FROM app.connector_connections c
 JOIN app.mcp_servers m ON m.id = c.server_id AND m.organization_id = c.organization_id
 WHERE c.organization_id = w.organization_id AND c.user_id = w.check_as_user_id
 AND c.server_id = w.mcp_server_id AND c.is_default
 AND m.auth_mode IN ('per_member_oauth', 'per_member_secret');--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD CONSTRAINT "connector_connections_org_user_server_label_uq" UNIQUE("organization_id","user_id","server_id","label_key");--> statement-breakpoint
ALTER TABLE "app"."saved_files" ADD CONSTRAINT "saved_files_org_owner_id_uq" UNIQUE("organization_id","owner_user_id","id");--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" DROP CONSTRAINT "tool_approval_policies_scope_pattern_uq";--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" ADD CONSTRAINT "tool_approval_policies_scope_pattern_uq" UNIQUE NULLS NOT DISTINCT("organization_id","scope_unit_id","scope_user_id","tool_pattern");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_connections_one_default" ON "app"."connector_connections" ("organization_id","user_id","server_id") WHERE is_default;--> statement-breakpoint
CREATE INDEX "file_renditions_expiry_idx" ON "app"."file_renditions" ("last_used_at");--> statement-breakpoint
CREATE INDEX "projects_scratch_expiry_idx" ON "app"."projects" ("expires_at") WHERE kind='scratch';--> statement-breakpoint
CREATE INDEX "saved_file_revisions_owner_idx" ON "app"."saved_file_revisions" ("organization_id","owner_user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "work_project_creations_scratch_uq" ON "app"."work_project_creations" ("scratch_session_id") WHERE state='pending';--> statement-breakpoint
CREATE UNIQUE INDEX "work_project_proposals_approval_uq" ON "app"."work_project_proposals" ("approval_id");--> statement-breakpoint
CREATE INDEX "work_project_proposals_owner_idx" ON "app"."work_project_proposals" ("organization_id","requested_by","created_at");--> statement-breakpoint
ALTER TABLE "app"."connector_member_notes" ADD CONSTRAINT "connector_member_notes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_member_notes" ADD CONSTRAINT "connector_member_notes_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_renditions" ADD CONSTRAINT "file_renditions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_server_audiences" ADD CONSTRAINT "mcp_server_audiences_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_server_audiences" ADD CONSTRAINT "mcp_server_audiences_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."saved_file_revisions" ADD CONSTRAINT "saved_file_revisions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."saved_file_revisions" ADD CONSTRAINT "saved_file_revisions_owner_fk" FOREIGN KEY ("organization_id","owner_user_id","saved_file_id") REFERENCES "app"."saved_files"("organization_id","owner_user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_project_proposals" ADD CONSTRAINT "work_project_proposals_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."bot_turn_activity" ADD CONSTRAINT "bot_turn_activity_reasoning_ck" CHECK (char_length("reasoning_text") <= 2000 and ("reasoning_ms" is null or "reasoning_ms" >= 0));--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD CONSTRAINT "connector_connections_label_ck" CHECK (char_length("label") between 1 and 60 and char_length("label_key") between 1 and 240);--> statement-breakpoint
ALTER TABLE "app"."connector_connections" ADD CONSTRAINT "connector_connections_aad_form_ck" CHECK ("aad_form" in (1,2));--> statement-breakpoint
ALTER TABLE "app"."mcp_servers" ADD CONSTRAINT "mcp_servers_account_choice_ck" CHECK ("account_choice" in ('default','ask'));--> statement-breakpoint
ALTER TABLE "app"."projects" ADD CONSTRAINT "projects_scratch_expiry_check" CHECK (("kind" = 'scratch' and "expires_at" is not null and "git" is false and "created_by" is not null) or ("kind"='folder' and "expires_at" is null));--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" ADD CONSTRAINT "tool_approval_policies_personal_mode_check" CHECK ("scope_user_id" is null or ("mode" in ('always','when_tainted') and "approver_kind" = 'requester'));--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" ADD CONSTRAINT "tool_approval_policies_personal_scope_check" CHECK ("scope_user_id" is null or "scope_unit_id" is null);--> statement-breakpoint
ALTER TABLE "app"."work_project_creations" ADD CONSTRAINT "work_project_creations_extra_teams_ck" CHECK (cardinality("extra_team_unit_ids") <= 5);--> statement-breakpoint
ALTER TABLE "app"."work_zone_policies" ADD CONSTRAINT "work_zone_policies_scratch_retention_ck" CHECK ("scratch_retention_days" between 1 and 90);--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft','work_project','work_project_update'));--> statement-breakpoint
ALTER TABLE "app"."notice_mutes" DROP CONSTRAINT "notice_mutes_kind_check", ADD CONSTRAINT "notice_mutes_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','system.agent_chat_opened','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','work_session.scratch_expiring'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','approval.waiting','work_session.scratch_expiring'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector','skill','skill_review','follow_up','approval','work_approval','work_session')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" = 'account_pool' and "link_conversation_id" is null and "link_ref_id" is null))));