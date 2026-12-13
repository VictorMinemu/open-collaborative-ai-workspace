-- Phase 07.27 (D-03, D-04, D-05, D-06, D-07, D-08, D-20, D-21, D-36, D-37, D-38, D-41, D-46, D-58, D-59): platform
-- skills. Sixteen new tables, each with `organization_id` (tenant policy, ENABLE + FORCE RLS from post-migrate's loop;
-- the personal, owner and recipient policies, the immutability triggers and the SECURITY DEFINER functions are
-- post-migrate's 07.27 section):
-- `app.skills` (D-03, D-05, D-43): one skill of the store: owner, scope personal / unit / org / project with its unit
-- or project unit (`skills_scope_unit_check`; composite key to the unit, ON DELETE RESTRICT), the StoreSkillName
-- (`skills_name_check`, <= 64, no double or trailing dash), title (<= 120) and description (<= 1024), state active /
-- archived with its time and actor, the stable and candidate version pointers, the import source and the
-- outside-content flag; names unique per owner for personal skills (`skills_personal_name_uq`) and per scope and unit
-- otherwise (`skills_scoped_name_uq`). Personal rows are private (`skills_personal_private`): an admin reads none.
-- `app.skill_versions` (D-04, D-33, D-51): an immutable version: seq (>= 1, unique per skill), semver, changelog (null
-- only for seq 1, else 3-200), the manifest SHA-256 (unique per skill), frontmatter, author, origin editor / agent /
-- import, outside-content flag with its review time and reviewer, scan codes and counts, file count and bytes; goes
-- with its skill. Private with its skill.
-- `app.skill_files` (D-02, D-49): a version's file by relative path (`skill_files_path_check`: no `..` segment, no
-- leading slash, <= 255): kind text (UTF-8 text here) or binary (an id-only Garage key), exactly one body
-- (`skill_files_one_body_check`), bytes and SHA-256; immutable; goes with its version. Private with its skill.
-- `app.skill_shares` (D-15, D-18): a grant to exactly one person or unit, access use / edit, one per grantee; goes with
-- its skill, its person or its unit. Private with its skill.
-- `app.skill_share_offers` (D-18, D-46): a person's offer state offered / installed / rejected, one per (skill,
-- person). Visible to the recipient and the skill's maintainers only.
-- `app.skill_installs` (D-07, D-17, D-19, D-22): a person's or a team bot's install (never mandatory) or a unit, org or
-- project rule (always mandatory, `skill_installs_mandatory_check`), channel stable / candidate, an optional pinned
-- version; one per (skill, subject). Private with its skill.
-- `app.skill_reviews` (D-26, D-27): a publish or promote request to a unit, org or project target, hash-bound to the
-- manifest, status pending / approved / rejected / withdrawn / expired, attestations, reason (<= 500), findings as
-- codes and counts, the Approvals row; one pending per skill (`skill_reviews_pending_uq`). Private with its skill.
-- `app.skill_uses` (D-22, D-35): one use on a surface bot / work_zone / ai_chat, ids only; indexed by (organization,
-- skill, at). Private with its skill.
-- `app.skill_bundles` (D-23): a Work Zone bundle cached by the digest of its version set (one per organization and
-- digest), its object key and version ids. Tenant-only.
-- `app.skill_drafts` (D-11, D-12, D-14): an agent's draft for the turn's human, its card, the payload (<= 2 MiB,
-- `skill_drafts_payload_size_check`) and its SHA-256, findings, taint, state pending / saved / discarded / expired /
-- blocked, the saved version, the `skill.save` approval and the expiry. Owner-only.
-- `app.skill_working_copies` and `app.skill_working_files` (D-59): a maintainer's server-held working copy per (skill,
-- person) and its changed files (added / modified / deleted / renamed, a body by kind, the base digest). Owner-only.
-- `app.skill_imports`, `app.skill_import_items` and `app.skill_import_files` (D-29, D-50, D-60): an import from a ZIP or
-- a Git URL (source, ref and commit never audited), status uploading / parsing / ready / applied / failed / discarded /
-- expired with a closed refusal code (`skill_imports_refusal_check`), the raw object key, the preview hash; one upload
-- or parse at a time per person (`skill_imports_one_parsing_uq`); the preview items and their files. Owner-only.
-- `app.conversation_compactions` (D-32, D-53): a `/compact` request for an agent's conversation, status pending / done
-- / failed / busy, the divider message; one pending per conversation (`conversation_compactions_pending_uq`). Goes with
-- its conversation and agent. Tenant-only.
-- New columns: `devices.skills_version` (integer, 1-100 or null, from the device's own hello), `work_sessions.
-- skill_bundle_id` and `skill_bundle_applied_id` (plain ledger ids), `messages.invoked_skill` (jsonb) and
-- `messages.system_event` (`messages_system_event_check`: `context_compacted`), all nullable.
-- Widened checks: card kinds + `skill_draft` (D-12); notice kinds and mutable kinds + `skill.offered`,
-- `skill.required`, `skill.review_requested`, `skill.review_decided` (D-46); notice links + `skill`, `skill_review` (no
-- conversation, a ref).
-- Additive only: no existing row changes (existing messages, devices and sessions read the new columns as null).
-- Chained after 20261211172926_bootstrap (re-chain before merge if main gains a migration)
CREATE TABLE "app"."conversation_compactions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "conversation_compactions_status_check" CHECK ("status" in ('pending','done','failed','busy'))
);
--> statement-breakpoint
CREATE TABLE "app"."skill_bundles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"object_key" text NOT NULL,
	"version_ids" uuid[] NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_bundles_sha_uq" UNIQUE("organization_id","sha256"),
	CONSTRAINT "skill_bundles_sha_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "skill_bundles_bytes_check" CHECK ("bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."skill_drafts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"message_id" uuid,
	"event_id" uuid,
	"skill_id" uuid,
	"base_version_id" uuid,
	"payload" jsonb NOT NULL,
	"draft_sha256" text NOT NULL,
	"findings" jsonb DEFAULT '[]' NOT NULL,
	"tainted" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"saved_version_id" uuid,
	"approval_request_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "skill_drafts_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "skill_drafts_state_check" CHECK ("state" in ('pending','saved','discarded','expired','blocked')),
	CONSTRAINT "skill_drafts_payload_size_check" CHECK (pg_column_size("payload") <= 2097152),
	CONSTRAINT "skill_drafts_sha_check" CHECK ("draft_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."skill_files" (
	"organization_id" uuid NOT NULL,
	"version_id" uuid,
	"path" text,
	"kind" text NOT NULL,
	"text" text,
	"object_key" text,
	"bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "skill_files_pkey" PRIMARY KEY("version_id","path"),
	CONSTRAINT "skill_files_kind_check" CHECK ("kind" in ('text','binary')),
	CONSTRAINT "skill_files_one_body_check" CHECK (("kind" = 'text' and "text" is not null and "object_key" is null)
        or ("kind" = 'binary' and "text" is null and "object_key" is not null)),
	CONSTRAINT "skill_files_path_check" CHECK (char_length("path") between 1 and 255 and "path" !~ '(^|/)\.\.(/|$)' and left("path", 1) <> '/'),
	CONSTRAINT "skill_files_sha_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "skill_files_bytes_check" CHECK ("bytes" >= 0),
	CONSTRAINT "skill_files_object_key_check" CHECK ("object_key" is null or "object_key" ~ '^org/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/skills/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."skill_import_files" (
	"organization_id" uuid NOT NULL,
	"item_id" uuid,
	"owner_user_id" uuid NOT NULL,
	"path" text,
	"kind" text NOT NULL,
	"text" text,
	"object_key" text,
	"bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "skill_import_files_pkey" PRIMARY KEY("item_id","path"),
	CONSTRAINT "skill_import_files_kind_check" CHECK ("kind" in ('text','binary')),
	CONSTRAINT "skill_import_files_one_body_check" CHECK (("kind" = 'text' and "text" is not null and "object_key" is null)
        or ("kind" = 'binary' and "text" is null and "object_key" is not null)),
	CONSTRAINT "skill_import_files_path_check" CHECK (char_length("path") between 1 and 255 and "path" !~ '(^|/)\.\.(/|$)' and left("path", 1) <> '/'),
	CONSTRAINT "skill_import_files_sha_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "skill_import_files_bytes_check" CHECK ("bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."skill_import_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"folder" text NOT NULL,
	"title" text,
	"description" text,
	"manifest_sha256" text NOT NULL,
	"findings" jsonb DEFAULT '[]' NOT NULL,
	"blocked" boolean DEFAULT false NOT NULL,
	"conflict_skill_id" uuid,
	"file_count" integer DEFAULT 0 NOT NULL,
	"bytes" integer DEFAULT 0 NOT NULL,
	"applied_skill_id" uuid,
	CONSTRAINT "skill_import_items_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "skill_import_items_sha_check" CHECK ("manifest_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "skill_import_items_counts_check" CHECK ("file_count" >= 0 and "bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."skill_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"source" text NOT NULL,
	"url" text,
	"ref" text,
	"commit" text,
	"update_skill_id" uuid,
	"status" text NOT NULL,
	"refusal_code" text,
	"raw_object_key" text,
	"raw_bytes" integer DEFAULT 0 NOT NULL,
	"preview_hash" text,
	"skill_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"parsed_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	CONSTRAINT "skill_imports_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "skill_imports_source_check" CHECK ("source" in ('zip','git')),
	CONSTRAINT "skill_imports_status_check" CHECK ("status" in ('uploading','parsing','ready','applied','failed','discarded','expired')),
	CONSTRAINT "skill_imports_refusal_check" CHECK ("refusal_code" is null or "refusal_code" in ('no_skills','too_large','zip_bomb','encrypted','unsafe_archive','too_many_skills','host_not_allowed','repo_unavailable','forge_unsupported','daily_limit','one_at_a_time','timeout','failed','stale_preview','name_conflict','skill_blocked_in_import')),
	CONSTRAINT "skill_imports_preview_hash_check" CHECK ("preview_hash" is null or "preview_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "skill_imports_source_len_check" CHECK (("url" is null or char_length("url") between 1 and 2000)
        and ("ref" is null or char_length("ref") between 1 and 255)
        and ("commit" is null or char_length("commit") between 1 and 64)),
	CONSTRAINT "skill_imports_counts_check" CHECK ("raw_bytes" >= 0 and "skill_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."skill_installs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"subject_id" uuid,
	"channel" text DEFAULT 'stable' NOT NULL,
	"pinned_version_id" uuid,
	"mandatory" boolean DEFAULT false NOT NULL,
	"installed_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_installs_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "skill_installs_subject_check" CHECK ("subject" in ('user','agent','unit','org','project')
        and ("subject" = 'org') = ("subject_id" is null)),
	CONSTRAINT "skill_installs_channel_check" CHECK ("channel" in ('stable','candidate')),
	CONSTRAINT "skill_installs_mandatory_check" CHECK (("subject" in ('user','agent') and not "mandatory")
        or ("subject" in ('unit','org','project') and "mandatory"))
);
--> statement-breakpoint
CREATE TABLE "app"."skill_reviews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"target_scope" text NOT NULL,
	"target_unit_id" uuid,
	"manifest_sha256" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by" uuid NOT NULL,
	"decided_by" uuid,
	"self_reviewed" boolean DEFAULT false NOT NULL,
	"read_scripts" boolean DEFAULT false NOT NULL,
	"reason" text,
	"findings" jsonb DEFAULT '[]' NOT NULL,
	"approval_request_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_reviews_kind_check" CHECK ("kind" in ('publish','promote')),
	CONSTRAINT "skill_reviews_target_check" CHECK ("target_scope" in ('unit','org','project') and ("target_scope" = 'org') = ("target_unit_id" is null)),
	CONSTRAINT "skill_reviews_status_check" CHECK ("status" in ('pending','approved','rejected','withdrawn','expired')),
	CONSTRAINT "skill_reviews_reason_len_check" CHECK ("reason" is null or char_length("reason") <= 500),
	CONSTRAINT "skill_reviews_sha_check" CHECK ("manifest_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."skill_share_offers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"share_id" uuid,
	"state" text DEFAULT 'offered' NOT NULL,
	"offered_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "skill_share_offers_uq" UNIQUE("skill_id","user_id"),
	CONSTRAINT "skill_share_offers_state_check" CHECK ("state" in ('offered','installed','rejected'))
);
--> statement-breakpoint
CREATE TABLE "app"."skill_shares" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"grantee_user_id" uuid,
	"grantee_unit_id" uuid,
	"access" text DEFAULT 'use' NOT NULL,
	"shared_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_shares_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "skill_shares_one_grantee_check" CHECK (("grantee_user_id" is null) <> ("grantee_unit_id" is null)),
	CONSTRAINT "skill_shares_access_check" CHECK ("access" in ('use','edit'))
);
--> statement-breakpoint
CREATE TABLE "app"."skill_uses" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"surface" text NOT NULL,
	"user_id" uuid,
	"agent_id" uuid,
	"conversation_id" uuid,
	"work_session_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_uses_surface_check" CHECK ("surface" in ('bot','work_zone','ai_chat'))
);
--> statement-breakpoint
CREATE TABLE "app"."skill_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"semver" text NOT NULL,
	"changelog" text,
	"manifest_sha256" text NOT NULL,
	"frontmatter" jsonb DEFAULT '{}' NOT NULL,
	"author_user_id" uuid NOT NULL,
	"author_agent_id" uuid,
	"origin" text NOT NULL,
	"outside_content" boolean DEFAULT false NOT NULL,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" uuid,
	"scan" jsonb DEFAULT '{}' NOT NULL,
	"file_count" integer DEFAULT 0 NOT NULL,
	"bytes" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_versions_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "skill_versions_seq_uq" UNIQUE("skill_id","seq"),
	CONSTRAINT "skill_versions_hash_uq" UNIQUE("skill_id","manifest_sha256"),
	CONSTRAINT "skill_versions_seq_check" CHECK ("seq" >= 1),
	CONSTRAINT "skill_versions_changelog_check" CHECK (("changelog" is null and "seq" = 1)
        or ("changelog" is not null and char_length("changelog") between 3 and 200)),
	CONSTRAINT "skill_versions_origin_check" CHECK ("origin" in ('editor','agent','import')),
	CONSTRAINT "skill_versions_sha_check" CHECK ("manifest_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "skill_versions_semver_len_check" CHECK (char_length("semver") between 1 and 64),
	CONSTRAINT "skill_versions_reviewed_check" CHECK (("reviewed_at" is null) = ("reviewed_by" is null)),
	CONSTRAINT "skill_versions_counts_check" CHECK ("file_count" >= 0 and "bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."skill_working_copies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"base_version_id" uuid NOT NULL,
	"draft_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_working_copies_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "skill_working_copies_uq" UNIQUE("skill_id","owner_user_id")
);
--> statement-breakpoint
CREATE TABLE "app"."skill_working_files" (
	"organization_id" uuid NOT NULL,
	"working_copy_id" uuid,
	"owner_user_id" uuid NOT NULL,
	"path" text,
	"change" text NOT NULL,
	"from_path" text,
	"kind" text,
	"text" text,
	"object_key" text,
	"bytes" integer DEFAULT 0 NOT NULL,
	"sha256" text,
	"base_sha256" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_working_files_pkey" PRIMARY KEY("working_copy_id","path"),
	CONSTRAINT "skill_working_files_change_check" CHECK ("change" in ('added','modified','deleted','renamed') and ("change" = 'renamed') = ("from_path" is not null)),
	CONSTRAINT "skill_working_files_body_check" CHECK (("change" = 'deleted' and "kind" is null and "text" is null and "object_key" is null)
        or ("change" <> 'deleted' and "sha256" is not null and "kind" is not null
          and (("kind" = 'text' and "text" is not null and "object_key" is null)
            or ("kind" = 'binary' and "text" is null and "object_key" is not null)))),
	CONSTRAINT "skill_working_files_path_check" CHECK (char_length("path") between 1 and 255 and "path" !~ '(^|/)\.\.(/|$)' and left("path", 1) <> '/' and ("from_path" is null or (char_length("from_path") between 1 and 255 and "from_path" !~ '(^|/)\.\.(/|$)' and left("from_path", 1) <> '/'))),
	CONSTRAINT "skill_working_files_sha_check" CHECK (("sha256" is null or "sha256" ~ '^[0-9a-f]{64}$') and ("base_sha256" is null or "base_sha256" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "skill_working_files_bytes_check" CHECK ("bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."skills" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"scope_unit_id" uuid,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"stable_version_id" uuid,
	"candidate_version_id" uuid,
	"source" jsonb,
	"outside_content" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"archived_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skills_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "skills_scope_check" CHECK ("scope" in ('personal','unit','org','project')),
	CONSTRAINT "skills_state_check" CHECK ("state" in ('active','archived')),
	CONSTRAINT "skills_scope_unit_check" CHECK (("scope" in ('unit','project')) = ("scope_unit_id" is not null)),
	CONSTRAINT "skills_name_check" CHECK ("name" ~ '^[a-z0-9][a-z0-9-]{0,63}$' and position('--' in "name") = 0 and right("name", 1) <> '-'),
	CONSTRAINT "skills_title_len_check" CHECK (char_length("title") between 1 and 120),
	CONSTRAINT "skills_description_len_check" CHECK (char_length("description") <= 1024),
	CONSTRAINT "skills_source_check" CHECK ("source" is null
        or coalesce(jsonb_typeof("source") = 'object' and "source" ->> 'kind' in ('zip','git'), false)),
	CONSTRAINT "skills_archived_check" CHECK (("state" = 'archived') = ("archived_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "skills_version" integer;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "invoked_skill" jsonb;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "system_event" text;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "skill_bundle_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "skill_bundle_applied_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_pending_uq" ON "app"."conversation_compactions" ("conversation_id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "skill_drafts_owner_idx" ON "app"."skill_drafts" ("organization_id","owner_user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "skill_drafts_expiry_idx" ON "app"."skill_drafts" ("expires_at") WHERE state = 'pending';--> statement-breakpoint
CREATE INDEX "skill_import_items_import_idx" ON "app"."skill_import_items" ("import_id");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_imports_one_parsing_uq" ON "app"."skill_imports" ("organization_id","owner_user_id") WHERE status in ('uploading','parsing');--> statement-breakpoint
CREATE INDEX "skill_imports_owner_idx" ON "app"."skill_imports" ("organization_id","owner_user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "skill_installs_subject_uq" ON "app"."skill_installs" ("skill_id","subject",coalesce("subject_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "skill_installs_subject_idx" ON "app"."skill_installs" ("organization_id","subject","subject_id");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_reviews_pending_uq" ON "app"."skill_reviews" ("skill_id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "skill_reviews_status_idx" ON "app"."skill_reviews" ("organization_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "skill_share_offers_user_idx" ON "app"."skill_share_offers" ("organization_id","user_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_shares_user_uq" ON "app"."skill_shares" ("skill_id","grantee_user_id") WHERE grantee_user_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "skill_shares_unit_uq" ON "app"."skill_shares" ("skill_id","grantee_unit_id") WHERE grantee_unit_id is not null;--> statement-breakpoint
CREATE INDEX "skill_shares_grantee_user_idx" ON "app"."skill_shares" ("organization_id","grantee_user_id");--> statement-breakpoint
CREATE INDEX "skill_shares_grantee_unit_idx" ON "app"."skill_shares" ("organization_id","grantee_unit_id");--> statement-breakpoint
CREATE INDEX "skill_uses_skill_at_idx" ON "app"."skill_uses" ("organization_id","skill_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "skills_personal_name_uq" ON "app"."skills" ("organization_id","owner_user_id","name") WHERE scope = 'personal';--> statement-breakpoint
CREATE UNIQUE INDEX "skills_scoped_name_uq" ON "app"."skills" ("organization_id","scope",coalesce("scope_unit_id", '00000000-0000-0000-0000-000000000000'::uuid),"name") WHERE scope <> 'personal';--> statement-breakpoint
CREATE INDEX "skills_scope_idx" ON "app"."skills" ("organization_id","scope","scope_unit_id");--> statement-breakpoint
CREATE INDEX "skills_owner_idx" ON "app"."skills" ("organization_id","owner_user_id");--> statement-breakpoint
ALTER TABLE "app"."conversation_compactions" ADD CONSTRAINT "conversation_compactions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."conversation_compactions" ADD CONSTRAINT "conversation_compactions_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."conversation_compactions" ADD CONSTRAINT "conversation_compactions_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_bundles" ADD CONSTRAINT "skill_bundles_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD CONSTRAINT "skill_drafts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD CONSTRAINT "skill_drafts_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD CONSTRAINT "skill_drafts_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD CONSTRAINT "skill_drafts_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD CONSTRAINT "skill_drafts_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD CONSTRAINT "skill_drafts_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD CONSTRAINT "skill_drafts_approval_fk" FOREIGN KEY ("approval_request_id") REFERENCES "app"."approval_requests"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."skill_files" ADD CONSTRAINT "skill_files_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_files" ADD CONSTRAINT "skill_files_version_fk" FOREIGN KEY ("organization_id","version_id") REFERENCES "app"."skill_versions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_import_files" ADD CONSTRAINT "skill_import_files_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_import_files" ADD CONSTRAINT "skill_import_files_item_fk" FOREIGN KEY ("organization_id","item_id") REFERENCES "app"."skill_import_items"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_import_items" ADD CONSTRAINT "skill_import_items_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_import_items" ADD CONSTRAINT "skill_import_items_conflict_skill_id_skills_id_fkey" FOREIGN KEY ("conflict_skill_id") REFERENCES "app"."skills"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."skill_import_items" ADD CONSTRAINT "skill_import_items_applied_skill_id_skills_id_fkey" FOREIGN KEY ("applied_skill_id") REFERENCES "app"."skills"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."skill_import_items" ADD CONSTRAINT "skill_import_items_import_fk" FOREIGN KEY ("organization_id","import_id") REFERENCES "app"."skill_imports"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_imports" ADD CONSTRAINT "skill_imports_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_imports" ADD CONSTRAINT "skill_imports_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_imports" ADD CONSTRAINT "skill_imports_update_skill_id_skills_id_fkey" FOREIGN KEY ("update_skill_id") REFERENCES "app"."skills"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."skill_installs" ADD CONSTRAINT "skill_installs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_installs" ADD CONSTRAINT "skill_installs_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_installs" ADD CONSTRAINT "skill_installs_pinned_version_fk" FOREIGN KEY ("organization_id","pinned_version_id") REFERENCES "app"."skill_versions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_reviews" ADD CONSTRAINT "skill_reviews_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_reviews" ADD CONSTRAINT "skill_reviews_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_reviews" ADD CONSTRAINT "skill_reviews_version_fk" FOREIGN KEY ("organization_id","version_id") REFERENCES "app"."skill_versions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_reviews" ADD CONSTRAINT "skill_reviews_approval_fk" FOREIGN KEY ("approval_request_id") REFERENCES "app"."approval_requests"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."skill_share_offers" ADD CONSTRAINT "skill_share_offers_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_share_offers" ADD CONSTRAINT "skill_share_offers_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_share_offers" ADD CONSTRAINT "skill_share_offers_share_id_skill_shares_id_fkey" FOREIGN KEY ("share_id") REFERENCES "app"."skill_shares"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."skill_share_offers" ADD CONSTRAINT "skill_share_offers_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_shares" ADD CONSTRAINT "skill_shares_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_shares" ADD CONSTRAINT "skill_shares_grantee_user_id_user_id_fkey" FOREIGN KEY ("grantee_user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_shares" ADD CONSTRAINT "skill_shares_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_shares" ADD CONSTRAINT "skill_shares_unit_fk" FOREIGN KEY ("organization_id","grantee_unit_id") REFERENCES "app"."org_units"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_uses" ADD CONSTRAINT "skill_uses_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_uses" ADD CONSTRAINT "skill_uses_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_uses" ADD CONSTRAINT "skill_uses_version_fk" FOREIGN KEY ("organization_id","version_id") REFERENCES "app"."skill_versions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_versions" ADD CONSTRAINT "skill_versions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_versions" ADD CONSTRAINT "skill_versions_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_working_copies" ADD CONSTRAINT "skill_working_copies_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_working_copies" ADD CONSTRAINT "skill_working_copies_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "auth"."user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_working_copies" ADD CONSTRAINT "skill_working_copies_draft_id_skill_drafts_id_fkey" FOREIGN KEY ("draft_id") REFERENCES "app"."skill_drafts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."skill_working_copies" ADD CONSTRAINT "skill_working_copies_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_working_copies" ADD CONSTRAINT "skill_working_copies_base_fk" FOREIGN KEY ("organization_id","base_version_id") REFERENCES "app"."skill_versions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_working_files" ADD CONSTRAINT "skill_working_files_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_working_files" ADD CONSTRAINT "skill_working_files_copy_fk" FOREIGN KEY ("organization_id","working_copy_id") REFERENCES "app"."skill_working_copies"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skills" ADD CONSTRAINT "skills_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skills" ADD CONSTRAINT "skills_stable_version_id_skill_versions_id_fkey" FOREIGN KEY ("stable_version_id") REFERENCES "app"."skill_versions"("id");--> statement-breakpoint
ALTER TABLE "app"."skills" ADD CONSTRAINT "skills_candidate_version_id_skill_versions_id_fkey" FOREIGN KEY ("candidate_version_id") REFERENCES "app"."skill_versions"("id");--> statement-breakpoint
ALTER TABLE "app"."skills" ADD CONSTRAINT "skills_scope_unit_fk" FOREIGN KEY ("organization_id","scope_unit_id") REFERENCES "app"."org_units"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_skills_version_ck" CHECK ("skills_version" is null or "skills_version" between 1 and 100);--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_system_event_check" CHECK ("system_event" is null or "system_event" in ('context_compacted'));--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft'));--> statement-breakpoint
ALTER TABLE "app"."notice_mutes" DROP CONSTRAINT "notice_mutes_kind_check", ADD CONSTRAINT "notice_mutes_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','system.agent_chat_opened','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector','skill','skill_review')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" = 'account_pool' and "link_conversation_id" is null and "link_ref_id" is null))));