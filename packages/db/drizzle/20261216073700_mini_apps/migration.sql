CREATE TABLE "app"."mini_app_attempts" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"mode" text DEFAULT 'submit' NOT NULL,
	"attempt_hash" text PRIMARY KEY,
	"payload_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"submitted_at" timestamp with time zone,
	CONSTRAINT "mini_app_attempt_handle_ck" CHECK ("attempt_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_attempt_payload_ck" CHECK ("payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_attempts_window_ck" CHECK ("mode"='submit' and "expires_at"<="created_at"+interval '24 hours' and ("payload_hash" is null)=("submitted_at" is null))
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_cards" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"message_id" uuid PRIMARY KEY,
	"version_id" uuid NOT NULL,
	"release_id" uuid,
	"kind" text NOT NULL,
	CONSTRAINT "mini_app_cards_kind_ck" CHECK (("kind"='mini_app_draft' and "release_id" is null) or ("kind"='mini_app' and "release_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_collections" (
	"organization_id" uuid,
	"app_id" uuid,
	"id" uuid,
	"source" text NOT NULL,
	"mode" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mini_app_collections_pkey" PRIMARY KEY("organization_id","app_id","id"),
	CONSTRAINT "mini_app_collections_mode_ck" CHECK ("mode" in ('personal','shared','edit_own') and "source" in ('documents','board','submissions'))
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_cursors" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"release_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"handle_hash" text PRIMARY KEY,
	"query_hash" text NOT NULL,
	"last_row_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mini_app_cursor_handle_ck" CHECK ("handle_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_cursor_query_ck" CHECK ("query_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_cursors_limits_ck" CHECK ("expires_at"<="created_at"+interval '5 minutes')
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_documents" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"author_id" uuid NOT NULL,
	"body" jsonb NOT NULL,
	"bytes" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mini_app_documents_row_ck" CHECK ("bytes" between 2 and 32768 and "version">0 and jsonb_typeof("body")='object')
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_drafts" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"version_id" uuid PRIMARY KEY,
	"author_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"base_release_id" uuid,
	"agent_id" uuid,
	"event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text DEFAULT 'private' NOT NULL,
	CONSTRAINT "mini_app_drafts_request_uq" UNIQUE("organization_id","author_id","request_id"),
	CONSTRAINT "mini_app_drafts_state_ck" CHECK ("state" in ('private','pending','rejected','published','discarded') and ("agent_id" is null)=("event_id" is null))
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_grants" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"target_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"granted_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mini_app_grants_target_uq" UNIQUE("organization_id","app_id","target_kind","target_id"),
	CONSTRAINT "mini_app_grants_identity_uq" UNIQUE("organization_id","app_id","id"),
	CONSTRAINT "mini_app_grants_target_ck" CHECK ("target_kind" in ('person','team','organization') and ("target_kind"<>'organization' or "target_id"="organization_id"))
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_heads" (
	"organization_id" uuid,
	"app_id" uuid,
	"release_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "mini_app_heads_pkey" PRIMARY KEY("organization_id","app_id")
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_links" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"review_id" uuid NOT NULL CONSTRAINT "mini_app_links_review_uq" UNIQUE,
	"release_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"handle_hash" text NOT NULL CONSTRAINT "mini_app_links_handle_uq" UNIQUE,
	"revision" integer DEFAULT 1 NOT NULL,
	"activated_by" uuid NOT NULL,
	"access_hash" text NOT NULL,
	"audience_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "mini_app_links_identity_uq" UNIQUE("organization_id","app_id","id","collection_id","mode"),
	CONSTRAINT "mini_app_link_handle_ck" CHECK ("handle_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_link_access_ck" CHECK ("access_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_links_window_ck" CHECK ("revision">0 and "audience_revision">=0 and "expires_at">"created_at" and "expires_at"<="created_at"+interval '7 days')
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_mounts" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"release_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"handle_hash" text NOT NULL CONSTRAINT "mini_app_mounts_handle_uq" UNIQUE,
	"access_hash" text NOT NULL,
	"audience_revision" integer NOT NULL,
	"last_call" integer DEFAULT 0 NOT NULL,
	"board_rights" jsonb DEFAULT '[]' NOT NULL,
	"subscriptions" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "mini_app_mount_handle_ck" CHECK ("handle_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_mount_access_ck" CHECK ("access_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_mounts_limits_ck" CHECK ("audience_revision">=0 and "last_call">=0 and jsonb_typeof("subscriptions")='array' and jsonb_array_length("subscriptions")<=8 and jsonb_typeof("board_rights")='array' and jsonb_array_length("board_rights")<=8)
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_policies" (
	"singleton" boolean PRIMARY KEY DEFAULT true,
	"generation" integer DEFAULT 1 NOT NULL,
	"policy_hash" text NOT NULL,
	"enabled" boolean NOT NULL,
	CONSTRAINT "mini_app_installation_policy_ck" CHECK ("policy_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_policies_generation_ck" CHECK ("singleton" and "generation">0)
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_receipts" (
	"organization_id" uuid,
	"app_id" uuid,
	"release_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"actor_hash" text,
	"request_id" uuid,
	"operation_hash" text NOT NULL,
	"row_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mini_app_receipts_pkey" PRIMARY KEY("organization_id","app_id","actor_hash","request_id"),
	CONSTRAINT "mini_app_receipt_actor_ck" CHECK ("actor_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_receipt_operation_ck" CHECK ("operation_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_receipts_limits_ck" CHECK ("version">0 and "expires_at"<="created_at"+interval '24 hours')
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_releases" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"version_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"approval_id" uuid NOT NULL CONSTRAINT "mini_app_releases_approval_uq" UNIQUE,
	"published_by" uuid NOT NULL,
	"bindings" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mini_app_releases_identity_uq" UNIQUE("organization_id","app_id","id"),
	CONSTRAINT "mini_app_releases_generation_uq" UNIQUE("organization_id","app_id","generation"),
	CONSTRAINT "mini_app_releases_version_uq" UNIQUE("organization_id","app_id","id","version_id"),
	CONSTRAINT "mini_app_releases_head_uq" UNIQUE("organization_id","app_id","id","generation"),
	CONSTRAINT "mini_app_releases_generation_ck" CHECK ("generation">0 and jsonb_typeof("bindings")='object')
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_retained" (
	"organization_id" uuid,
	"app_id" uuid,
	"collection_id" uuid,
	"row_id" uuid,
	"release_id" uuid,
	"author_id" uuid NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"bytes" integer NOT NULL,
	CONSTRAINT "mini_app_retained_pkey" PRIMARY KEY("organization_id","app_id","release_id","collection_id","row_id"),
	CONSTRAINT "mini_app_retained_bytes_ck" CHECK ("bytes" between 4 and 65536 and jsonb_typeof("before")='object' and jsonb_typeof("after")='object')
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_reviews" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"version_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"base_release_id" uuid,
	"approval_id" uuid CONSTRAINT "mini_app_reviews_approval_uq" UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'preview' NOT NULL,
	"request" jsonb NOT NULL,
	"impact" jsonb NOT NULL,
	"bindings" jsonb DEFAULT '{}' NOT NULL,
	"plan_hash" text NOT NULL,
	"policy_hash" text NOT NULL,
	"data_revision" integer NOT NULL,
	"audience_revision" integer NOT NULL,
	"reviewers" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	CONSTRAINT "mini_app_reviews_identity_uq" UNIQUE("organization_id","app_id","id"),
	CONSTRAINT "mini_app_review_plan_ck" CHECK ("plan_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_review_policy_ck" CHECK ("policy_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_reviews_type_ck" CHECK ("kind" in ('publish','migration','recovery','public') and "status" in ('preview','pending','approved','rejected','withdrawn','stale','expired')),
	CONSTRAINT "mini_app_reviews_payload_ck" CHECK ("data_revision">=0 and "audience_revision">=0 and jsonb_typeof("request")='object' and jsonb_typeof("impact")='object' and "expires_at">"created_at")
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_rights" (
	"organization_id" uuid,
	"app_id" uuid,
	"grant_id" uuid,
	"collection_id" uuid,
	"can_write" boolean NOT NULL,
	"can_export" boolean NOT NULL,
	"recipient" boolean NOT NULL,
	CONSTRAINT "mini_app_rights_pkey" PRIMARY KEY("organization_id","app_id","grant_id","collection_id"),
	CONSTRAINT "mini_app_rights_recipient_ck" CHECK (not "recipient" or not ("can_write" or "can_export"))
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_snapshots" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"review_id" uuid PRIMARY KEY,
	"release_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"payload" jsonb NOT NULL,
	"payload_hash" text NOT NULL,
	"installation" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mini_app_snapshots_identity_uq" UNIQUE("organization_id","app_id","review_id","release_id","collection_id","mode"),
	CONSTRAINT "mini_app_snapshot_payload_ck" CHECK ("payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_snapshots_shape_ck" CHECK ("mode" in ('read','submit') and "installation">0 and jsonb_typeof("payload")='object' and octet_length("payload"::text)<=2097152)
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_stages" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"author_id" uuid NOT NULL,
	"source_hash" text NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleting_at" timestamp with time zone,
	CONSTRAINT "mini_app_stages_identity_uq" UNIQUE("organization_id","app_id","author_id","id","source_hash"),
	CONSTRAINT "mini_app_stage_hash_ck" CHECK ("source_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_stages_size_ck" CHECK ("bytes" between 1 and 262144)
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_submissions" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"link_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"mode" text DEFAULT 'submit' NOT NULL,
	"attempt_hash" text NOT NULL CONSTRAINT "mini_app_submissions_once_uq" UNIQUE,
	"body" jsonb NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mini_app_submission_attempt_ck" CHECK ("attempt_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_submissions_body_ck" CHECK ("mode"='submit' and "bytes" between 2 and 32768 and jsonb_typeof("body")='object')
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_usage" (
	"organization_id" uuid,
	"app_id" uuid,
	"live_rows" integer DEFAULT 0 NOT NULL,
	"live_bytes" integer DEFAULT 0 NOT NULL,
	"recovery_bytes" integer DEFAULT 0 NOT NULL,
	"version_bytes" integer DEFAULT 0 NOT NULL,
	"versions" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "mini_app_usage_pkey" PRIMARY KEY("organization_id","app_id"),
	CONSTRAINT "mini_app_usage_quota_ck" CHECK ("live_rows" between 0 and 1000 and "live_bytes" between 0 and 8388608 and "recovery_bytes" between 0 and 8388608 and "version_bytes" between 0 and 33554432 and "versions" between 0 and 50)
);
--> statement-breakpoint
CREATE TABLE "app"."mini_app_versions" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"stage_id" uuid NOT NULL CONSTRAINT "mini_app_versions_stage_uq" UNIQUE,
	"author_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"digest" text NOT NULL,
	"source_hash" text NOT NULL,
	"schema_hash" text NOT NULL,
	"binding_hash" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"view" jsonb NOT NULL,
	"bytes" integer NOT NULL,
	CONSTRAINT "mini_app_versions_identity_uq" UNIQUE("organization_id","app_id","id"),
	CONSTRAINT "mini_app_versions_digest_uq" UNIQUE("organization_id","app_id","digest"),
	CONSTRAINT "mini_app_versions_author_uq" UNIQUE("organization_id","app_id","id","author_id"),
	CONSTRAINT "mini_app_version_digest_ck" CHECK ("digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_version_schema_ck" CHECK ("schema_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_version_binding_ck" CHECK ("binding_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mini_app_versions_payload_ck" CHECK ("bytes" between 1 and 33554432 and jsonb_typeof("manifest")='object' and jsonb_typeof("view")='array')
);
--> statement-breakpoint
CREATE TABLE "app"."mini_apps" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"audience_revision" integer DEFAULT 0 NOT NULL,
	"data_revision" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "mini_apps_org_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "mini_apps_revisions_ck" CHECK ("audience_revision">=0 and "data_revision">=0)
);
--> statement-breakpoint
CREATE INDEX "mini_app_attempts_live_idx" ON "app"."mini_app_attempts" ("organization_id","app_id","expires_at");--> statement-breakpoint
CREATE INDEX "mini_app_cursors_expiry_idx" ON "app"."mini_app_cursors" ("organization_id","app_id","expires_at");--> statement-breakpoint
CREATE INDEX "mini_app_documents_page_idx" ON "app"."mini_app_documents" ("organization_id","app_id","collection_id","id");--> statement-breakpoint
CREATE INDEX "mini_app_documents_owner_idx" ON "app"."mini_app_documents" ("organization_id","app_id","collection_id","author_id","id");--> statement-breakpoint
CREATE INDEX "mini_app_drafts_owner_idx" ON "app"."mini_app_drafts" ("organization_id","author_id","created_at");--> statement-breakpoint
CREATE INDEX "mini_app_drafts_agent_idx" ON "app"."mini_app_drafts" ("organization_id","agent_id","author_id","created_at");--> statement-breakpoint
CREATE INDEX "mini_app_grants_listing_idx" ON "app"."mini_app_grants" ("organization_id","target_kind","target_id");--> statement-breakpoint
CREATE INDEX "mini_app_links_active_idx" ON "app"."mini_app_links" ("organization_id","app_id","expires_at") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "mini_app_mounts_live_idx" ON "app"."mini_app_mounts" ("organization_id","app_id","expires_at") WHERE closed_at is null;--> statement-breakpoint
CREATE INDEX "mini_app_mounts_session_idx" ON "app"."mini_app_mounts" ("organization_id","session_id","expires_at") WHERE closed_at is null;--> statement-breakpoint
CREATE INDEX "mini_app_mounts_cleanup_idx" ON "app"."mini_app_mounts" ("expires_at");--> statement-breakpoint
CREATE INDEX "mini_app_receipts_expiry_idx" ON "app"."mini_app_receipts" ("organization_id","app_id","expires_at");--> statement-breakpoint
CREATE INDEX "mini_app_reviews_status_idx" ON "app"."mini_app_reviews" ("organization_id","app_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "mini_app_reviews_version_idx" ON "app"."mini_app_reviews" ("organization_id","version_id","status");--> statement-breakpoint
CREATE INDEX "mini_app_stages_cleanup_idx" ON "app"."mini_app_stages" ("created_at","id");--> statement-breakpoint
CREATE INDEX "mini_app_submissions_page_idx" ON "app"."mini_app_submissions" ("organization_id","app_id","collection_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_attempts" ADD CONSTRAINT "mini_app_attempts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_attempts" ADD CONSTRAINT "mini_app_attempts_link_fk" FOREIGN KEY ("organization_id","app_id","link_id","collection_id","mode") REFERENCES "app"."mini_app_links"("organization_id","app_id","id","collection_id","mode");--> statement-breakpoint
ALTER TABLE "app"."mini_app_cards" ADD CONSTRAINT "mini_app_cards_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_cards" ADD CONSTRAINT "mini_app_cards_version_fk" FOREIGN KEY ("organization_id","app_id","version_id") REFERENCES "app"."mini_app_versions"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_cards" ADD CONSTRAINT "mini_app_cards_release_fk" FOREIGN KEY ("organization_id","app_id","release_id","version_id") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id","version_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_cards" ADD CONSTRAINT "mini_app_cards_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_collections" ADD CONSTRAINT "mini_app_collections_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_collections" ADD CONSTRAINT "mini_app_collections_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."mini_apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_cursors" ADD CONSTRAINT "mini_app_cursors_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_cursors" ADD CONSTRAINT "mini_app_cursors_release_fk" FOREIGN KEY ("organization_id","app_id","release_id") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_cursors" ADD CONSTRAINT "mini_app_cursors_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_cursors" ADD CONSTRAINT "mini_app_cursors_collection_fk" FOREIGN KEY ("organization_id","app_id","collection_id") REFERENCES "app"."mini_app_collections"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_documents" ADD CONSTRAINT "mini_app_documents_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_documents" ADD CONSTRAINT "mini_app_documents_collection_fk" FOREIGN KEY ("organization_id","app_id","collection_id") REFERENCES "app"."mini_app_collections"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_documents" ADD CONSTRAINT "mini_app_documents_member_fk" FOREIGN KEY ("organization_id","author_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_drafts" ADD CONSTRAINT "mini_app_drafts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_drafts" ADD CONSTRAINT "mini_app_drafts_author_fk" FOREIGN KEY ("organization_id","app_id","version_id","author_id") REFERENCES "app"."mini_app_versions"("organization_id","app_id","id","author_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_drafts" ADD CONSTRAINT "mini_app_drafts_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_drafts" ADD CONSTRAINT "mini_app_drafts_turn_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "app"."agent_turns"("organization_id","event_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_drafts" ADD CONSTRAINT "mini_app_drafts_release_fk" FOREIGN KEY ("organization_id","app_id","base_release_id") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_grants" ADD CONSTRAINT "mini_app_grants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_grants" ADD CONSTRAINT "mini_app_grants_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."mini_apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_grants" ADD CONSTRAINT "mini_app_grants_member_fk" FOREIGN KEY ("organization_id","granted_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_heads" ADD CONSTRAINT "mini_app_heads_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_heads" ADD CONSTRAINT "mini_app_heads_release_fk" FOREIGN KEY ("organization_id","app_id","release_id","generation") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id","generation");--> statement-breakpoint
ALTER TABLE "app"."mini_app_links" ADD CONSTRAINT "mini_app_links_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_links" ADD CONSTRAINT "mini_app_links_member_fk" FOREIGN KEY ("organization_id","activated_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_links" ADD CONSTRAINT "mini_app_links_snapshot_fk" FOREIGN KEY ("organization_id","app_id","review_id","release_id","collection_id","mode") REFERENCES "app"."mini_app_snapshots"("organization_id","app_id","review_id","release_id","collection_id","mode");--> statement-breakpoint
ALTER TABLE "app"."mini_app_mounts" ADD CONSTRAINT "mini_app_mounts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_mounts" ADD CONSTRAINT "mini_app_mounts_release_fk" FOREIGN KEY ("organization_id","app_id","release_id") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_mounts" ADD CONSTRAINT "mini_app_mounts_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_receipts" ADD CONSTRAINT "mini_app_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_receipts" ADD CONSTRAINT "mini_app_receipts_release_fk" FOREIGN KEY ("organization_id","app_id","release_id") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_receipts" ADD CONSTRAINT "mini_app_receipts_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_receipts" ADD CONSTRAINT "mini_app_receipts_collection_fk" FOREIGN KEY ("organization_id","app_id","collection_id") REFERENCES "app"."mini_app_collections"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_releases" ADD CONSTRAINT "mini_app_releases_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_releases" ADD CONSTRAINT "mini_app_releases_version_fk" FOREIGN KEY ("organization_id","app_id","version_id") REFERENCES "app"."mini_app_versions"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_releases" ADD CONSTRAINT "mini_app_releases_approval_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_requests"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_releases" ADD CONSTRAINT "mini_app_releases_member_fk" FOREIGN KEY ("organization_id","published_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_retained" ADD CONSTRAINT "mini_app_retained_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_retained" ADD CONSTRAINT "mini_app_retained_collection_fk" FOREIGN KEY ("organization_id","app_id","collection_id") REFERENCES "app"."mini_app_collections"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_retained" ADD CONSTRAINT "mini_app_retained_member_fk" FOREIGN KEY ("organization_id","author_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_retained" ADD CONSTRAINT "mini_app_retained_release_fk" FOREIGN KEY ("organization_id","app_id","release_id") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_reviews" ADD CONSTRAINT "mini_app_reviews_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_reviews" ADD CONSTRAINT "mini_app_reviews_version_fk" FOREIGN KEY ("organization_id","app_id","version_id") REFERENCES "app"."mini_app_versions"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_reviews" ADD CONSTRAINT "mini_app_reviews_approval_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_requests"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_reviews" ADD CONSTRAINT "mini_app_reviews_member_fk" FOREIGN KEY ("organization_id","requested_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_reviews" ADD CONSTRAINT "mini_app_reviews_release_fk" FOREIGN KEY ("organization_id","app_id","base_release_id") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_rights" ADD CONSTRAINT "mini_app_rights_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_rights" ADD CONSTRAINT "mini_app_rights_collection_fk" FOREIGN KEY ("organization_id","app_id","collection_id") REFERENCES "app"."mini_app_collections"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_rights" ADD CONSTRAINT "mini_app_rights_grant_fk" FOREIGN KEY ("organization_id","app_id","grant_id") REFERENCES "app"."mini_app_grants"("organization_id","app_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_snapshots" ADD CONSTRAINT "mini_app_snapshots_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_snapshots" ADD CONSTRAINT "mini_app_snapshots_collection_fk" FOREIGN KEY ("organization_id","app_id","collection_id") REFERENCES "app"."mini_app_collections"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_snapshots" ADD CONSTRAINT "mini_app_snapshots_release_fk" FOREIGN KEY ("organization_id","app_id","release_id") REFERENCES "app"."mini_app_releases"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_snapshots" ADD CONSTRAINT "mini_app_snapshots_review_fk" FOREIGN KEY ("organization_id","app_id","review_id") REFERENCES "app"."mini_app_reviews"("organization_id","app_id","id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_stages" ADD CONSTRAINT "mini_app_stages_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_stages" ADD CONSTRAINT "mini_app_stages_member_fk" FOREIGN KEY ("organization_id","author_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."mini_app_submissions" ADD CONSTRAINT "mini_app_submissions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_submissions" ADD CONSTRAINT "mini_app_submissions_link_fk" FOREIGN KEY ("organization_id","app_id","link_id","collection_id","mode") REFERENCES "app"."mini_app_links"("organization_id","app_id","id","collection_id","mode");--> statement-breakpoint
ALTER TABLE "app"."mini_app_usage" ADD CONSTRAINT "mini_app_usage_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_usage" ADD CONSTRAINT "mini_app_usage_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."mini_apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_versions" ADD CONSTRAINT "mini_app_versions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_versions" ADD CONSTRAINT "mini_app_versions_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."mini_apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_app_versions" ADD CONSTRAINT "mini_app_versions_stage_fk" FOREIGN KEY ("organization_id","app_id","author_id","stage_id","source_hash") REFERENCES "app"."mini_app_stages"("organization_id","app_id","author_id","id","source_hash");--> statement-breakpoint
ALTER TABLE "app"."mini_apps" ADD CONSTRAINT "mini_apps_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mini_apps" ADD CONSTRAINT "mini_apps_creator_fk" FOREIGN KEY ("organization_id","created_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."agent_tool_calls" ADD CONSTRAINT "agent_tool_calls_mini_app_ck" CHECK ("tool" not in ('ocw_app_change','ocw_app_query','ocw_app_draft') or "source_kind"='builtin');--> statement-breakpoint
ALTER TABLE "app"."tool_call_approvals" ADD CONSTRAINT "tool_call_approvals_mini_app_ck" CHECK ("tool" not in ('ocw_app_change','ocw_app_query','ocw_app_draft') or "source_kind"='builtin');--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft','work_project','work_project_update','mini_app_draft','mini_app'));