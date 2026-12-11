-- Phase 07.25 (D-03, D-05, D-07, D-20, D-30, D-33, D-38): Files. Two new tables, each with `organization_id` (tenant
-- policy, ENABLE + FORCE RLS from post-migrate's loop):
-- `app.saved_files` (D-07, D-38): one person's Saved files: owner, folder ('' or 1-7 `segment/` parts of 1-64
-- characters, never `.`/`..`/`\`) and name (1-255, no `/` or `\`), unique per (organization, owner, folder, name); the
-- object key of its own copy, size (>= 0), content type, sha256 (64 hex), version (>= 1); the owner's list index.
-- Owner-only (`saved_files_owner_only`, RESTRICTIVE, in post-migrate); TRUNCATE revoked; a departed member's rows go
-- through `app.purge_saved_files_of` (post-migrate).
-- `app.message_file_refs` (D-20, D-30): at most one structural file reference per message (unique), going with its
-- message (composite (organization, message) key, ON DELETE CASCADE); a root (memory / sandbox / attachment / saved)
-- with exactly its locator; root-relative paths only (<= 1024, never absolute); display name (1-255). The other ids
-- carry no foreign key: a reference outlives what it names and readers resolve it per viewer.
-- New column: `attachments.copied_from_kind` (D-05, D-33: `attachment` | `saved`, null for every browser upload and
-- every existing row; no backfill), with the sweep's partial index for copies never sent and the conversation's
-- sent-files listing index (`attachments_org_conv_ready_idx`, D-03). Additive only: no existing row changes.
-- Chained after 20261210191308_approvals_notices (re-chain before merge if main gains a migration)
CREATE TABLE "app"."message_file_refs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"message_id" uuid NOT NULL CONSTRAINT "message_file_refs_message_uq" UNIQUE,
	"conversation_id" uuid NOT NULL,
	"root" text NOT NULL,
	"memory_file_id" uuid,
	"memory_scope_id" uuid,
	"agent_id" uuid,
	"path" text,
	"attachment_id" uuid,
	"saved_file_id" uuid,
	"name" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_file_refs_root_check" CHECK ("root" in ('memory','sandbox','attachment','saved')),
	CONSTRAINT "message_file_refs_locator_check" CHECK (("root" = 'memory' and "memory_file_id" is not null and "memory_scope_id" is not null
          and "path" is not null and "agent_id" is null and "attachment_id" is null and "saved_file_id" is null)
        or ("root" = 'sandbox' and "agent_id" is not null and "path" is not null and "memory_file_id" is null
          and "memory_scope_id" is null and "attachment_id" is null and "saved_file_id" is null)
        or ("root" = 'attachment' and "attachment_id" is not null and "memory_file_id" is null
          and "memory_scope_id" is null and "agent_id" is null and "path" is null and "saved_file_id" is null)
        or ("root" = 'saved' and "saved_file_id" is not null and "attachment_id" is not null
          and "memory_file_id" is null and "memory_scope_id" is null and "agent_id" is null and "path" is null)),
	CONSTRAINT "message_file_refs_path_check" CHECK ("path" is null or (char_length("path") between 1 and 1024 and left("path", 1) <> '/')),
	CONSTRAINT "message_file_refs_name_check" CHECK (char_length("name") between 1 and 255)
);
--> statement-breakpoint
CREATE TABLE "app"."saved_files" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"folder" text DEFAULT '' NOT NULL,
	"name" text NOT NULL,
	"object_key" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content_type" text NOT NULL,
	"sha256" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_files_owner_folder_name_uq" UNIQUE("organization_id","owner_user_id","folder","name"),
	CONSTRAINT "saved_files_folder_check" CHECK ("folder" = '' or ("folder" ~ '^([^/]{1,64}/){1,7}$' and "folder" !~ '(^|/)[.]{1,2}/'
        and strpos("folder", chr(92)) = 0)),
	CONSTRAINT "saved_files_name_check" CHECK (char_length("name") between 1 and 255 and strpos("name", '/') = 0 and strpos("name", chr(92)) = 0),
	CONSTRAINT "saved_files_size_check" CHECK ("size_bytes" >= 0),
	CONSTRAINT "saved_files_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "saved_files_version_check" CHECK ("version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "app"."attachments" ADD COLUMN "copied_from_kind" text;--> statement-breakpoint
CREATE INDEX "attachments_org_conv_ready_idx" ON "app"."attachments" ("organization_id","conversation_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE status = 'ready' and message_id is not null;--> statement-breakpoint
CREATE INDEX "attachments_copy_sweep_idx" ON "app"."attachments" ("created_at") WHERE status = 'ready' and copied_from_kind is not null and message_id is null and work_prompt_id is null;--> statement-breakpoint
CREATE INDEX "saved_files_owner_updated_idx" ON "app"."saved_files" ("organization_id","owner_user_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "app"."message_file_refs" ADD CONSTRAINT "message_file_refs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."message_file_refs" ADD CONSTRAINT "message_file_refs_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."saved_files" ADD CONSTRAINT "saved_files_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."attachments" ADD CONSTRAINT "attachments_copied_from_kind_check" CHECK ("copied_from_kind" is null or "copied_from_kind" in ('attachment','saved'));