CREATE TABLE "app"."approval_policy_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"policy_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"commitment" text NOT NULL,
	"descriptor_id" text,
	"scope_unit_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_policy_revisions_0_uq" UNIQUE("organization_id","policy_id","revision"),
	CONSTRAINT "approval_policy_revisions_commitment_ck" CHECK ("commitment" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "approval_policy_revisions_revision_ck" CHECK ("revision">0)
);
--> statement-breakpoint
CREATE TABLE "app"."approval_review_bindings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"approval_id" uuid NOT NULL,
	"commitment" text NOT NULL,
	"eligible_ids" uuid[] NOT NULL,
	"obligations" jsonb NOT NULL,
	"requester_required" boolean DEFAULT false NOT NULL,
	"confirmed_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_review_bindings_0_uq" UNIQUE("organization_id","approval_id"),
	CONSTRAINT "approval_review_bindings_commitment_ck" CHECK ("commitment" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "approval_review_bindings_bounds_ck" CHECK (cardinality("eligible_ids") between 1 and 100 and not ("user_id"=any("eligible_ids")) and jsonb_typeof("obligations")='array' and jsonb_array_length("obligations")>0)
);
--> statement-breakpoint
CREATE TABLE "app"."approval_votes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"approval_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_votes_0_uq" UNIQUE("organization_id","approval_id","user_id"),
	CONSTRAINT "approval_votes_decision_ck" CHECK ("decision" in ('approve','deny'))
);
--> statement-breakpoint
CREATE TABLE "app"."key_import_receipts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"selection" text[] NOT NULL,
	"parser_revision" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"profile_expires_at" timestamp with time zone DEFAULT now()+interval '30 days' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_import_receipts_digest_ck" CHECK ("digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "key_import_receipts_bounds_ck" CHECK ("parser_revision">0 and cardinality("selection")<=500 and "expires_at"<="created_at"+interval '5 minutes'),
	CONSTRAINT "key_import_receipts_status_ck" CHECK ("status" in ('pending','consumed','cancelled','expired'))
);
--> statement-breakpoint
CREATE TABLE "app"."key_use_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"vault_item_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"request_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"grant_id" uuid,
	"claim_id" uuid,
	"result" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_use_events_revision_ck" CHECK ("revision">0),
	CONSTRAINT "key_use_events_result_claim_ck" CHECK ("result" not in ('claimed','consumed','unknown','failed') or "claim_id" is not null),
	CONSTRAINT "key_use_events_result_ck" CHECK ("result" in ('pending','granted','declined','revoked','expired','claimed','consumed','unknown','failed'))
);
--> statement-breakpoint
CREATE TABLE "app"."key_use_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"binding" text NOT NULL,
	"scope" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"claim_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_use_grants_0_uq" UNIQUE("organization_id","request_id"),
	CONSTRAINT "key_use_grants_binding_ck" CHECK ("binding" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "key_use_grants_hour_ck" CHECK ("scope"<>'hour' or "expires_at" is not null),
	CONSTRAINT "key_use_grants_once_ck" CHECK ("consumed_at" is null or ("scope"='once' and "claim_id" is not null)),
	CONSTRAINT "key_use_grants_scope_ck" CHECK ("scope" in ('once','task','hour','always'))
);
--> statement-breakpoint
CREATE TABLE "app"."key_use_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"vault_item_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"agent_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"task_id" uuid,
	"helper_id" uuid,
	"origin" text NOT NULL,
	"operation" text NOT NULL,
	"binding" text NOT NULL,
	"action_hash" text NOT NULL,
	"reusable_scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"continuation_id" uuid,
	"approval_id" uuid,
	"action_ref" uuid,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_use_requests_0_uq" UNIQUE("organization_id","id","user_id"),
	CONSTRAINT "key_use_requests_revision_ck" CHECK ("revision">0),
	CONSTRAINT "key_use_requests_binding_ck" CHECK ("binding" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "key_use_requests_action_hash_ck" CHECK ("action_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "key_use_requests_origin_ck" CHECK ("origin" ~ '^https?://[^/@?#[:space:]]+$'),
	CONSTRAINT "key_use_requests_scopes_ck" CHECK (cardinality("reusable_scopes")<=3 and "reusable_scopes" <@ array['task','hour','always']::text[]),
	CONSTRAINT "key_use_requests_operation_ck" CHECK ("operation" in ('GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS','mail')),
	CONSTRAINT "key_use_requests_status_ck" CHECK ("status" in ('pending','granted','declined','revoked','expired','consumed','unknown'))
);
--> statement-breakpoint
CREATE TABLE "app"."mcp_call_receipts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"caller" text NOT NULL,
	"invocation_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result_id" uuid,
	"work_session_id" uuid,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_call_receipts_0_uq" UNIQUE("organization_id","caller","invocation_id"),
	CONSTRAINT "mcp_call_receipts_caller_ck" CHECK ("caller" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mcp_call_receipts_digest_ck" CHECK ("digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mcp_call_receipts_status_ck" CHECK ("status" in ('pending','committed','unknown'))
);
--> statement-breakpoint
CREATE TABLE "app"."mcp_client_policies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"generation" integer NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"scopes" text[] NOT NULL,
	"resource_ids" uuid[] NOT NULL,
	"resource_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"cutoff" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_client_policies_0_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "mcp_client_policies_1_uq" UNIQUE("organization_id","client_id"),
	CONSTRAINT "mcp_client_policies_revision_ck" CHECK ("revision">0),
	CONSTRAINT "mcp_client_policies_valid_ck" CHECK ("generation">0 and char_length("client_id") between 1 and 128 and cardinality("scopes")<=10 and cardinality("resource_ids")<=100 and cardinality("resource_ids")=cardinality("resource_kinds") and array_position("resource_kinds",null) is null and "resource_kinds"<@array['conversation','agent','scope','saved','attachment','task']::text[])
);
--> statement-breakpoint
CREATE TABLE "app"."mcp_installation_state" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"singleton" boolean DEFAULT true NOT NULL CONSTRAINT "mcp_installation_state_0_uq" UNIQUE,
	"generation" integer NOT NULL,
	"operator_generation" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"enabled" boolean NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_installation_state_fingerprint_ck" CHECK ("fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mcp_installation_state_generation_ck" CHECK ("singleton" and "generation">0 and "operator_generation">=0)
);
--> statement-breakpoint
CREATE TABLE "app"."mcp_subject_links" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"policy_id" uuid NOT NULL,
	"policy_revision" integer NOT NULL,
	"generation" integer NOT NULL,
	"issuer" text NOT NULL,
	"subject_key" text NOT NULL,
	"resource" text NOT NULL,
	"client_id" text NOT NULL,
	"cutoff" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_subject_links_0_uq" UNIQUE("organization_id","id","user_id"),
	CONSTRAINT "mcp_subject_links_subject_key_ck" CHECK ("subject_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mcp_subject_links_valid_ck" CHECK ("generation">0 and "policy_revision">0 and "issuer" like 'https://%' and "resource" like 'https://%')
);
--> statement-breakpoint
CREATE TABLE "app"."mcp_user_consents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"scopes" text[] NOT NULL,
	"resource_ids" uuid[] NOT NULL,
	"resource_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"cutoff" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_user_consents_revision_ck" CHECK ("revision">0),
	CONSTRAINT "mcp_user_consents_bounds_ck" CHECK (cardinality("scopes") between 1 and 10 and cardinality("resource_ids")<=100 and cardinality("resource_ids")=cardinality("resource_kinds") and array_position("resource_kinds",null) is null and "resource_kinds"<@array['conversation','agent','scope','saved','attachment','task']::text[] and "expires_at">"cutoff")
);
--> statement-breakpoint
CREATE TABLE "app"."signin_mail_receipts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"generation" uuid NOT NULL,
	"correlation" text NOT NULL,
	"receipt" text,
	"consumed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signin_mail_receipts_0_uq" UNIQUE("organization_id","mailbox_id","correlation"),
	CONSTRAINT "signin_mail_receipts_2_uq" UNIQUE("organization_id","generation"),
	CONSTRAINT "signin_mail_receipts_correlation_ck" CHECK ("correlation" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "signin_mail_receipts_receipt_ck" CHECK ("receipt" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."signin_private_holds" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"request_id" uuid NOT NULL,
	"context_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"generation" uuid DEFAULT uuidv7() NOT NULL,
	"state" text DEFAULT 'reserving' NOT NULL,
	"factor_at" timestamp with time zone,
	"mail_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signin_private_holds_0_uq" UNIQUE("organization_id","id","user_id"),
	CONSTRAINT "signin_private_holds_2_uq" UNIQUE("organization_id","generation"),
	CONSTRAINT "signin_private_holds_revision_ck" CHECK ("revision">0),
	CONSTRAINT "signin_private_holds_state_ck" CHECK ("state" in ('reserving','private','verifying','factor','checking_factor','mail','checking_mail','ready','renewing','returning','closed','failed'))
);
--> statement-breakpoint
CREATE TABLE "app"."signin_profile_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"recipient_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signin_profile_grants_revision_ck" CHECK ("revision">0),
	CONSTRAINT "signin_profile_grants_distinct_ck" CHECK ("user_id"<>"recipient_id")
);
--> statement-breakpoint
CREATE TABLE "app"."signin_profiles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"alias" text NOT NULL,
	"origin" text NOT NULL,
	"service_id" text NOT NULL,
	"service_revision" integer NOT NULL,
	"secret_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"factor_enabled" boolean DEFAULT false NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signin_profiles_0_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "signin_profiles_1_uq" UNIQUE("organization_id","id","user_id"),
	CONSTRAINT "signin_profiles_2_uq" UNIQUE("organization_id","secret_id"),
	CONSTRAINT "signin_profiles_revision_ck" CHECK ("revision">0),
	CONSTRAINT "signin_profiles_valid_ck" CHECK ("service_revision">0 and char_length("alias") between 1 and 80 and "origin" ~ '^https://[^/@?#[:space:]]+$' and "expires_at">"issued_at" and "expires_at"<="issued_at"+interval '90 days'),
	CONSTRAINT "signin_profiles_kind_ck" CHECK ("kind" in ('personal','shared'))
);
--> statement-breakpoint
CREATE TABLE "app"."workspace_mcp_audience" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_mcp_audience_0_uq" UNIQUE("organization_id","work_session_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "app"."workspace_mcp_sources" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" uuid NOT NULL,
	"source_version" text NOT NULL,
	"parent_id" uuid,
	"source_type" text,
	"tainted" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_mcp_sources_0_uq" UNIQUE("organization_id","work_session_id","source_kind","source_id","source_version"),
	CONSTRAINT "workspace_mcp_sources_version_ck" CHECK (char_length("source_version") between 1 and 128),
	CONSTRAINT "workspace_mcp_sources_source_kind_ck" CHECK ("source_kind" in ('conversation','message','task','memory','file','scope','agent'))
);
--> statement-breakpoint
ALTER TABLE "app"."browser_contexts" ADD COLUMN "private_generation" uuid;--> statement-breakpoint
ALTER TABLE "app"."browser_contexts" ADD COLUMN "private_close_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" ADD COLUMN "profile_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" ADD COLUMN "profile_revision" integer;--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" ADD COLUMN "quorum" jsonb;--> statement-breakpoint
ALTER TABLE "app"."vault_items" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "mcp_tainted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "mcp_bound" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "mcp_generation" uuid;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD CONSTRAINT "browser_signin_requests_org_id_uq" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."tool_call_approvals" ADD CONSTRAINT "tool_call_approvals_org_id_uq" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."vault_items" ADD CONSTRAINT "vault_items_owner_item_uq" UNIQUE("organization_id","id","owner_user_id");--> statement-breakpoint
CREATE INDEX "approval_review_bindings_0_idx" ON "app"."approval_review_bindings" ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "approval_votes_0_idx" ON "app"."approval_votes" ("organization_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "browser_sessions_profile_idx" ON "app"."browser_sessions" ("organization_id","profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "key_import_receipts_0_uq" ON "app"."key_import_receipts" ("organization_id","user_id","session_id") WHERE status='pending';--> statement-breakpoint
CREATE INDEX "key_import_receipts_0_idx" ON "app"."key_import_receipts" ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "key_use_events_0_uq" ON "app"."key_use_events" ("organization_id","claim_id") WHERE result in ('consumed','unknown','failed');--> statement-breakpoint
CREATE UNIQUE INDEX "key_use_events_1_uq" ON "app"."key_use_events" ("organization_id","claim_id") WHERE result='claimed';--> statement-breakpoint
CREATE INDEX "key_use_events_0_idx" ON "app"."key_use_events" ("organization_id","user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "key_use_events_1_idx" ON "app"."key_use_events" ("organization_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "key_use_grants_1_uq" ON "app"."key_use_grants" ("organization_id","claim_id") WHERE claim_id is not null;--> statement-breakpoint
CREATE INDEX "key_use_grants_0_idx" ON "app"."key_use_grants" ("organization_id","user_id","binding");--> statement-breakpoint
CREATE INDEX "key_use_grants_1_idx" ON "app"."key_use_grants" ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "key_use_requests_1_uq" ON "app"."key_use_requests" ("organization_id","user_id","binding") WHERE status='pending';--> statement-breakpoint
CREATE UNIQUE INDEX "key_use_requests_2_uq" ON "app"."key_use_requests" ("organization_id","continuation_id") WHERE continuation_id is not null;--> statement-breakpoint
CREATE INDEX "key_use_requests_0_idx" ON "app"."key_use_requests" ("organization_id","user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "key_use_requests_1_idx" ON "app"."key_use_requests" ("organization_id","vault_item_id","revision");--> statement-breakpoint
CREATE INDEX "key_use_requests_2_idx" ON "app"."key_use_requests" ("organization_id","expires_at");--> statement-breakpoint
CREATE INDEX "mcp_call_receipts_0_idx" ON "app"."mcp_call_receipts" ("organization_id","user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_subject_links_1_uq" ON "app"."mcp_subject_links" ("issuer","resource","subject_key","client_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_subject_links_2_uq" ON "app"."mcp_subject_links" ("organization_id","user_id","policy_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "mcp_subject_links_0_idx" ON "app"."mcp_subject_links" ("organization_id","policy_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_user_consents_0_uq" ON "app"."mcp_user_consents" ("organization_id","link_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "mcp_user_consents_0_idx" ON "app"."mcp_user_consents" ("organization_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_user_consents_1_idx" ON "app"."mcp_user_consents" ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "signin_mail_receipts_1_uq" ON "app"."signin_mail_receipts" ("organization_id","mailbox_id","receipt") WHERE receipt is not null;--> statement-breakpoint
CREATE INDEX "signin_mail_receipts_0_idx" ON "app"."signin_mail_receipts" ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "signin_private_holds_1_uq" ON "app"."signin_private_holds" ("organization_id","context_id") WHERE closed_at is null;--> statement-breakpoint
CREATE INDEX "signin_private_holds_0_idx" ON "app"."signin_private_holds" ("organization_id","profile_id");--> statement-breakpoint
CREATE INDEX "signin_private_holds_1_idx" ON "app"."signin_private_holds" ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "signin_profile_grants_0_uq" ON "app"."signin_profile_grants" ("organization_id","profile_id","recipient_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "signin_profile_grants_0_idx" ON "app"."signin_profile_grants" ("organization_id","recipient_id","expires_at");--> statement-breakpoint
CREATE INDEX "signin_profile_grants_1_idx" ON "app"."signin_profile_grants" ("organization_id","expires_at");--> statement-breakpoint
CREATE INDEX "signin_profiles_0_idx" ON "app"."signin_profiles" ("organization_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "signin_profiles_1_idx" ON "app"."signin_profiles" ("organization_id","expires_at");--> statement-breakpoint
CREATE INDEX "workspace_mcp_audience_0_idx" ON "app"."workspace_mcp_audience" ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "workspace_mcp_sources_0_idx" ON "app"."workspace_mcp_sources" ("organization_id","source_kind","source_id");--> statement-breakpoint
CREATE INDEX "workspace_mcp_sources_1_idx" ON "app"."workspace_mcp_sources" ("organization_id","parent_id");--> statement-breakpoint
ALTER TABLE "app"."approval_policy_revisions" ADD CONSTRAINT "approval_policy_revisions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_policy_revisions" ADD CONSTRAINT "approval_policy_revisions_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_policy_revisions" ADD CONSTRAINT "approval_policy_revisions_scope_unit_fk" FOREIGN KEY ("organization_id","scope_unit_id") REFERENCES "app"."org_units"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_review_bindings" ADD CONSTRAINT "approval_review_bindings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_review_bindings" ADD CONSTRAINT "approval_review_bindings_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_review_bindings" ADD CONSTRAINT "approval_review_bindings_approval_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_requests"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_votes" ADD CONSTRAINT "approval_votes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_votes" ADD CONSTRAINT "approval_votes_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_votes" ADD CONSTRAINT "approval_votes_approval_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_review_bindings"("organization_id","approval_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" ADD CONSTRAINT "browser_sessions_profile_fk" FOREIGN KEY ("organization_id","profile_id") REFERENCES "app"."signin_profiles"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_import_receipts" ADD CONSTRAINT "key_import_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_import_receipts" ADD CONSTRAINT "key_import_receipts_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_events" ADD CONSTRAINT "key_use_events_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_events" ADD CONSTRAINT "key_use_events_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_grants" ADD CONSTRAINT "key_use_grants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_grants" ADD CONSTRAINT "key_use_grants_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_grants" ADD CONSTRAINT "key_use_grants_request_fk" FOREIGN KEY ("organization_id","request_id","user_id") REFERENCES "app"."key_use_requests"("organization_id","id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_vault_item_fk" FOREIGN KEY ("organization_id","vault_item_id","user_id") REFERENCES "app"."vault_items"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_event_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "app"."bot_tasks"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_approval_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_requests"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."key_use_requests" ADD CONSTRAINT "key_use_requests_action_ref_fk" FOREIGN KEY ("organization_id","action_ref") REFERENCES "app"."tool_call_approvals"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_call_receipts" ADD CONSTRAINT "mcp_call_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_call_receipts" ADD CONSTRAINT "mcp_call_receipts_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_call_receipts" ADD CONSTRAINT "mcp_call_receipts_work_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_client_policies" ADD CONSTRAINT "mcp_client_policies_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_client_policies" ADD CONSTRAINT "mcp_client_policies_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_subject_links" ADD CONSTRAINT "mcp_subject_links_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_subject_links" ADD CONSTRAINT "mcp_subject_links_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_subject_links" ADD CONSTRAINT "mcp_subject_links_policy_fk" FOREIGN KEY ("organization_id","policy_id") REFERENCES "app"."mcp_client_policies"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_user_consents" ADD CONSTRAINT "mcp_user_consents_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_user_consents" ADD CONSTRAINT "mcp_user_consents_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mcp_user_consents" ADD CONSTRAINT "mcp_user_consents_link_fk" FOREIGN KEY ("organization_id","link_id","user_id") REFERENCES "app"."mcp_subject_links"("organization_id","id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_mail_receipts" ADD CONSTRAINT "signin_mail_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_mail_receipts" ADD CONSTRAINT "signin_mail_receipts_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_mail_receipts" ADD CONSTRAINT "signin_mail_receipts_mailbox_fk" FOREIGN KEY ("organization_id","mailbox_id") REFERENCES "app"."mailboxes"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_private_holds" ADD CONSTRAINT "signin_private_holds_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_private_holds" ADD CONSTRAINT "signin_private_holds_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_private_holds" ADD CONSTRAINT "signin_private_holds_profile_fk" FOREIGN KEY ("organization_id","profile_id") REFERENCES "app"."signin_profiles"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_private_holds" ADD CONSTRAINT "signin_private_holds_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "app"."browser_signin_requests"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_private_holds" ADD CONSTRAINT "signin_private_holds_context_fk" FOREIGN KEY ("organization_id","context_id") REFERENCES "app"."browser_contexts"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_private_holds" ADD CONSTRAINT "signin_private_holds_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_profile_grants" ADD CONSTRAINT "signin_profile_grants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_profile_grants" ADD CONSTRAINT "signin_profile_grants_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_profile_grants" ADD CONSTRAINT "signin_profile_grants_profile_fk" FOREIGN KEY ("organization_id","profile_id","user_id") REFERENCES "app"."signin_profiles"("organization_id","id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_profile_grants" ADD CONSTRAINT "signin_profile_grants_recipient_fk" FOREIGN KEY ("organization_id","recipient_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_profiles" ADD CONSTRAINT "signin_profiles_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_profiles" ADD CONSTRAINT "signin_profiles_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."signin_profiles" ADD CONSTRAINT "signin_profiles_secret_fk" FOREIGN KEY ("organization_id","secret_id") REFERENCES "app"."secrets"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."workspace_mcp_audience" ADD CONSTRAINT "workspace_mcp_audience_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."workspace_mcp_audience" ADD CONSTRAINT "workspace_mcp_audience_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."workspace_mcp_audience" ADD CONSTRAINT "workspace_mcp_audience_work_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."workspace_mcp_sources" ADD CONSTRAINT "workspace_mcp_sources_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."workspace_mcp_sources" ADD CONSTRAINT "workspace_mcp_sources_work_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."browser_sessions" ADD CONSTRAINT "browser_sessions_profile_ck" CHECK (("profile_id" is null and "profile_revision" is null) or ("profile_id" is not null and "profile_revision" is not null and "profile_revision">0));--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" ADD CONSTRAINT "tool_approval_quorum_ck" CHECK ("version">0 and ("quorum" is null or ("mode"='always' and cardinality("reusable_scopes")=0 and jsonb_typeof("quorum")='object')));--> statement-breakpoint
ALTER TABLE "app"."vault_items" ADD CONSTRAINT "vault_items_revision_ck" CHECK ("revision">0);--> statement-breakpoint
ALTER TABLE "app"."secrets" DROP CONSTRAINT "secrets_kind_check", ADD CONSTRAINT "secrets_kind_check" CHECK ("kind" in ('provider_api_key','mcp_credential','user_model_credential','connector_credential','vault_item','browser_session','webhook_secret','pool_token','approval_push','messaging_credential','messaging_address','signin_profile'));
ALTER TABLE "app"."agent_turns" DROP CONSTRAINT "agent_turns_origin_kind_check", ADD CONSTRAINT "agent_turns_origin_kind_check" CHECK ("origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','workspace_mcp','task','chat_open','question_answer','onboarding','import'));--> statement-breakpoint
ALTER TABLE "app"."messages" DROP CONSTRAINT "messages_origin_kind_check", ADD CONSTRAINT "messages_origin_kind_check" CHECK ("origin_kind" is null or "origin_kind" in ('mention','reply_mode','automation','automation_item','consult','work_session','workspace_mcp','task','chat_open','question_answer','onboarding','import'));--> statement-breakpoint
ALTER TABLE "app"."memory_proposals" ADD COLUMN "workspace_review" jsonb;
