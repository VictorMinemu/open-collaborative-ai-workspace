CREATE TABLE "app"."session_artifact_cleanup" (
	"organization_id" uuid,
	"work_session_id" uuid NOT NULL,
	"transfer_id" uuid NOT NULL,
	"kind" text,
	"object_id" uuid,
	"due_at" timestamp with time zone NOT NULL,
	"claim_id" uuid,
	"claim_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_artifact_cleanup_pkey" PRIMARY KEY("organization_id","kind","object_id"),
	CONSTRAINT "session_artifact_cleanup_owner_uq" UNIQUE("kind","object_id"),
	CONSTRAINT "session_artifact_cleanup_claim_ck" CHECK ("kind" in ('staging','candidate') and "attempts">=0
    and ("claim_id" is null)=("claim_until" is null) and ("deleted_at" is null or "claim_id" is null))
);
--> statement-breakpoint
CREATE TABLE "app"."session_artifact_links" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"recipient_id" uuid NOT NULL,
	"share_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"token_hash" text NOT NULL,
	"purpose" text NOT NULL,
	"source_message_id" uuid,
	"origin_revision" integer,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_artifact_link_token_uq" UNIQUE("organization_id","token_hash"),
	CONSTRAINT "session_artifact_link_scope_ck" CHECK ("token_hash" ~ '^[0-9a-f]{64}$' and "purpose" in ('download','preview')
    and "expires_at">"created_at" and ("source_message_id" is null)=("origin_revision" is null)
    and ("origin_revision" is null or "origin_revision">0))
);
--> statement-breakpoint
CREATE TABLE "app"."session_artifact_shares" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"transfer_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"recipient_id" uuid NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"published_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "session_artifact_share_generation_uq" UNIQUE("organization_id","artifact_id","version","recipient_id","generation"),
	CONSTRAINT "session_artifact_share_anchor_uq" UNIQUE("organization_id","work_session_id","artifact_id","version","recipient_id","id","generation"),
	CONSTRAINT "session_artifact_share_state_ck" CHECK ("generation">0 and ("published_id" is null or "published_id"="artifact_id")
    and ("activated_at" is null)=("published_id" is null)
    and (("state"='pending' and "activated_at" is null and "revoked_at" is null)
      or ("state"='active' and "activated_at" is not null and "revoked_at" is null)
      or ("state"='revoked' and "revoked_at" is not null)))
);
--> statement-breakpoint
CREATE TABLE "app"."session_artifact_transfers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"recipient_ids" uuid[] NOT NULL,
	"device_generation" integer NOT NULL,
	"connection_id" uuid NOT NULL,
	"checkout_generation" uuid NOT NULL,
	"selection" jsonb NOT NULL,
	"source" jsonb NOT NULL,
	"policy_revision" integer NOT NULL,
	"retention_days" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"retire_at" timestamp with time zone NOT NULL,
	"command_id" uuid,
	"artifact_id" uuid DEFAULT uuidv7() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"staging_id" uuid DEFAULT gen_random_uuid() NOT NULL CONSTRAINT "session_artifact_staging_uq" UNIQUE,
	"candidate_id" uuid DEFAULT gen_random_uuid() NOT NULL CONSTRAINT "session_artifact_candidate_uq" UNIQUE,
	"key_ref" uuid,
	"manifest" jsonb,
	"attempt_id" uuid,
	"attempt_state" text DEFAULT 'reserved' NOT NULL,
	"attempt_generation" integer DEFAULT 0 NOT NULL,
	"claim_until" timestamp with time zone,
	"upload_until" timestamp with time zone,
	"verification" text DEFAULT 'pending' NOT NULL,
	"receipt_id" uuid,
	"ack" text DEFAULT 'pending' NOT NULL,
	"ack_receipt_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"failure" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_artifact_transfers_operation_uq" UNIQUE("organization_id","actor_id","operation_id"),
	CONSTRAINT "session_artifact_transfers_version_uq" UNIQUE("organization_id","artifact_id","version"),
	CONSTRAINT "session_artifact_transfers_scope_uq" UNIQUE("organization_id","work_session_id","id","actor_id","artifact_id","version"),
	CONSTRAINT "session_artifact_transfers_session_uq" UNIQUE("organization_id","work_session_id","id"),
	CONSTRAINT "session_artifact_attempt_uq" UNIQUE("organization_id","attempt_id"),
	CONSTRAINT "session_artifact_receipt_uq" UNIQUE("organization_id","receipt_id"),
	CONSTRAINT "session_artifact_key_uq" UNIQUE("organization_id","key_ref"),
	CONSTRAINT "session_artifact_transfer_owner_ck" CHECK ("request_hash" ~ '^[0-9a-f]{64}$' and "staging_id"<>"candidate_id"
      and "device_generation">0 and "version">0 and ("command_id" is null or "command_id"="id")
      and cardinality("recipient_ids")>0 and array_position("recipient_ids",null) is null),
	CONSTRAINT "session_artifact_transfer_selection_ck" CHECK ((jsonb_typeof("source")='object'
      and jsonb_typeof("selection")='object' and "selection"->>'identity' ~ '^[A-Za-z0-9_-]{43}$'
      and jsonb_typeof("selection"->'expiresAt')='string' and jsonb_typeof("selection"->'path')='string'
      and "selection"->>'path' !~ '(^/|^[A-Za-z]:|[[:cntrl:]]|(^|/)[.])'
      and position(chr(92) in "selection"->>'path')=0) is true),
	CONSTRAINT "session_artifact_transfer_deadline_ck" CHECK ("policy_revision">0 and "retention_days" between 1 and 3650
      and "expires_at">"created_at" and "retire_at"<="created_at"+"retention_days"*interval '24 hours'
      and ("upload_until" is null or "upload_until"<="expires_at")),
	CONSTRAINT "session_artifact_transfer_attempt_ck" CHECK ("attempt_state" in ('reserved','claimed','uploading','verifying','complete','abandoned')
      and "attempt_generation">=0 and ("attempt_state"='reserved' or ("attempt_id" is not null and "attempt_generation">0))),
	CONSTRAINT "session_artifact_transfer_manifest_ck" CHECK ("manifest" is null or (
      "manifest"->>'contentType' in ('text/plain','text/markdown') and "manifest"->>'sha256' ~ '^[a-f0-9]{64}$'
      and "manifest"->>'checks'='passed' and "manifest"->'policyRevision'=to_jsonb("policy_revision")
      and jsonb_typeof("manifest"->'sizeBytes')='number' and ("manifest"->>'sizeBytes')::int between 0 and 1048576
      and "manifest"-array['contentType','sha256','sizeBytes','checks','policyRevision']='{}'::jsonb) is true),
	CONSTRAINT "session_artifact_transfer_result_ck" CHECK ("verification" in ('pending','verified','failed')
      and "ack" in ('pending','accepted','failed') and "status" in ('pending','published','failed','retired')
      and ("verification"='verified')=("receipt_id" is not null)
      and ("verification"<>'verified' or ("manifest" is not null and "key_ref" is not null))
      and ("ack"='accepted')=("ack_receipt_id" is not null)
      and ("status"<>'published' or ("verification"='verified' and "ack"='accepted' and "receipt_id"="ack_receipt_id"
      and "command_id" is not null and "attempt_state"='complete'))
      and ("status"='failed')=("failure" is not null) and ("failure" is null or "failure" in ('unsupported','unavailable','expired','cancelled','access_denied','source_changed','policy_changed','storage_disabled','too_large','unsafe_content','check_failed','transfer_failed','verification_failed')))
);
--> statement-breakpoint
CREATE TABLE "app"."session_artifacts" (
	"organization_id" uuid,
	"id" uuid,
	"version" integer,
	"work_session_id" uuid NOT NULL,
	"transfer_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_artifacts_pkey" PRIMARY KEY("organization_id","id","version"),
	CONSTRAINT "session_artifact_publication_uq" UNIQUE("organization_id","transfer_id"),
	CONSTRAINT "session_artifact_metadata_ck" CHECK ("content_type" in ('text/plain','text/markdown') and "size_bytes" between 0 and 1048576
    and "sha256" ~ '^[0-9a-f]{64}$' and length("filename")>0 and "filename" !~ '(^[.]|/|[[:cntrl:]])'
    and position(chr(92) in "filename")=0)
);
--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_artifact_scope_uq" UNIQUE("organization_id","id","device_id","project_id");--> statement-breakpoint
CREATE INDEX "session_artifact_cleanup_due_idx" ON "app"."session_artifact_cleanup" ("organization_id","due_at","object_id") WHERE deleted_at is null;--> statement-breakpoint
CREATE INDEX "session_artifact_cleanup_transfer_idx" ON "app"."session_artifact_cleanup" ("organization_id","transfer_id");--> statement-breakpoint
CREATE INDEX "session_artifact_link_expiry_idx" ON "app"."session_artifact_links" ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "session_artifact_share_live_uq" ON "app"."session_artifact_shares" ("organization_id","artifact_id","version","recipient_id") WHERE state in ('pending','active');--> statement-breakpoint
CREATE INDEX "session_artifact_recipient_idx" ON "app"."session_artifact_shares" ("organization_id","recipient_id","work_session_id","artifact_id") WHERE state='active';--> statement-breakpoint
CREATE INDEX "session_artifact_transfer_expiry_idx" ON "app"."session_artifact_transfers" ("organization_id","expires_at","id") WHERE status='pending';--> statement-breakpoint
CREATE INDEX "session_artifact_transfer_retire_idx" ON "app"."session_artifact_transfers" ("organization_id","retire_at","id") WHERE status='published';--> statement-breakpoint
CREATE INDEX "session_artifacts_list_idx" ON "app"."session_artifacts" ("organization_id","work_session_id","published_at","id");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_cleanup" ADD CONSTRAINT "session_artifact_cleanup_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."session_artifact_cleanup" ADD CONSTRAINT "session_artifact_cleanup_transfer_fk" FOREIGN KEY ("organization_id","work_session_id","transfer_id") REFERENCES "app"."session_artifact_transfers"("organization_id","work_session_id","id");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_links" ADD CONSTRAINT "session_artifact_links_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."session_artifact_links" ADD CONSTRAINT "session_artifact_link_share_fk" FOREIGN KEY ("organization_id","work_session_id","artifact_id","version","recipient_id","share_id","generation") REFERENCES "app"."session_artifact_shares"("organization_id","work_session_id","artifact_id","version","recipient_id","id","generation");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_links" ADD CONSTRAINT "session_artifact_link_message_fk" FOREIGN KEY ("organization_id","source_message_id") REFERENCES "app"."messages"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_shares" ADD CONSTRAINT "session_artifact_shares_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."session_artifact_shares" ADD CONSTRAINT "session_artifact_share_transfer_fk" FOREIGN KEY ("organization_id","work_session_id","transfer_id","actor_id","artifact_id","version") REFERENCES "app"."session_artifact_transfers"("organization_id","work_session_id","id","actor_id","artifact_id","version");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_shares" ADD CONSTRAINT "session_artifact_share_recipient_fk" FOREIGN KEY ("organization_id","recipient_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_shares" ADD CONSTRAINT "session_artifact_share_publication_fk" FOREIGN KEY ("organization_id","published_id","version") REFERENCES "app"."session_artifacts"("organization_id","id","version");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_transfers" ADD CONSTRAINT "session_artifact_transfers_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."session_artifact_transfers" ADD CONSTRAINT "session_artifact_transfer_session_fk" FOREIGN KEY ("organization_id","work_session_id","device_id","project_id") REFERENCES "app"."work_sessions"("organization_id","id","device_id","project_id");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_transfers" ADD CONSTRAINT "session_artifact_transfer_project_fk" FOREIGN KEY ("organization_id","project_id","device_id") REFERENCES "app"."projects"("organization_id","id","device_id");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_transfers" ADD CONSTRAINT "session_artifact_transfer_actor_fk" FOREIGN KEY ("organization_id","actor_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_transfers" ADD CONSTRAINT "session_artifact_transfer_seal_fk" FOREIGN KEY ("organization_id","key_ref") REFERENCES "app"."secrets"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."session_artifact_transfers" ADD CONSTRAINT "session_artifact_transfer_command_fk" FOREIGN KEY ("organization_id","work_session_id","device_id","command_id") REFERENCES "app"."device_commands"("organization_id","work_session_id","device_id","id");--> statement-breakpoint
ALTER TABLE "app"."session_artifacts" ADD CONSTRAINT "session_artifacts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."session_artifacts" ADD CONSTRAINT "session_artifact_publication_source_fk" FOREIGN KEY ("organization_id","work_session_id","transfer_id","actor_id","id","version") REFERENCES "app"."session_artifact_transfers"("organization_id","work_session_id","id","actor_id","artifact_id","version");