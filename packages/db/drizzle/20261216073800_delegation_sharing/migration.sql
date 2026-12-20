ALTER TABLE "app"."mcp_servers" DROP CONSTRAINT "mcp_servers_auth_mode_check", ADD CONSTRAINT "mcp_servers_auth_mode_check" CHECK ("auth_mode" in ('org_secret','per_member_oauth','per_member_secret','org_oauth','org_client_credentials','inventory_public'));--> statement-breakpoint
CREATE TABLE "app"."adaptive_activations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"review_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"family_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"approved_by" uuid NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "adaptive_activations_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_activations_review_uq" UNIQUE("organization_id","review_id"),
	CONSTRAINT "adaptive_activations_parent_uq" UNIQUE("organization_id","id","family_id"),
	CONSTRAINT "adaptive_activations_reason_ck" CHECK (reason in ('verified_history', 'reviewed_incidents')),
	CONSTRAINT "adaptive_activations_term_ck" CHECK (epoch>0 and expires_at>created_at and expires_at<=created_at+interval '30 days' and (ended_at is null or ended_at>=created_at))
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_claims" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"family_id" uuid NOT NULL,
	"activation_id" uuid NOT NULL,
	"prediction_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"execution_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"result" text,
	CONSTRAINT "adaptive_claims_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_claims_prediction_uq" UNIQUE("organization_id","prediction_id"),
	CONSTRAINT "adaptive_claims_execution_uq" UNIQUE("organization_id","execution_id"),
	CONSTRAINT "adaptive_claims_result_ck" CHECK (result in ('succeeded', 'failed', 'unknown', 'denied', 'timeout', 'revoked')),
	CONSTRAINT "adaptive_claims_term_ck" CHECK (epoch>0 and expires_at>created_at and expires_at<=created_at+interval '60 seconds'
 and (started_at is null or started_at>=created_at and started_at<expires_at)),
	CONSTRAINT "adaptive_claims_terminal_ck" CHECK ((result is null)=(settled_at is null) and (settled_at is null or settled_at>=coalesce(started_at,created_at))
 and (result<>'succeeded' or started_at is not null and settled_at<expires_at))
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_decisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"prediction_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"reviewer_id" uuid NOT NULL,
	"decision_ms" bigint NOT NULL,
	"action_digest" text NOT NULL,
	"outcome" text NOT NULL,
	CONSTRAINT "adaptive_decisions_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_decisions_prediction_uq" UNIQUE("organization_id","prediction_id"),
	CONSTRAINT "adaptive_decisions_action_sha_ck" CHECK (action_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_decisions_outcome_ck" CHECK (outcome in ('approved', 'denied')),
	CONSTRAINT "adaptive_decisions_latency_ck" CHECK (decision_ms between 0 and 7776000000)
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_effects" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"prediction_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"action_digest" text NOT NULL,
	"result" text NOT NULL,
	"execution_id" uuid,
	CONSTRAINT "adaptive_effects_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_effects_prediction_uq" UNIQUE("organization_id","prediction_id"),
	CONSTRAINT "adaptive_effects_execution_uq" UNIQUE("organization_id","execution_id"),
	CONSTRAINT "adaptive_effects_action_sha_ck" CHECK (action_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_effects_result_ck" CHECK (result in ('succeeded', 'failed', 'unknown', 'denied')),
	CONSTRAINT "adaptive_effects_result_source_ck" CHECK (result<>'succeeded' or execution_id is not null)
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_families" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requester_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"operation" text DEFAULT 'inventory_availability' NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "adaptive_families_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_families_scope_uq" UNIQUE("organization_id","requester_id","agent_id","operation"),
	CONSTRAINT "adaptive_families_identity_uq" UNIQUE("organization_id","id","requester_id","agent_id"),
	CONSTRAINT "adaptive_families_binding_ck" CHECK (operation='inventory_availability' and epoch>0)
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_feedback" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"prediction_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	CONSTRAINT "adaptive_feedback_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_feedback_incident_uq" UNIQUE("organization_id","prediction_id","kind"),
	CONSTRAINT "adaptive_feedback_kind_ck" CHECK (kind in ('undone', 'reported', 'feedback', 'changed'))
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_holds" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"family_id" uuid NOT NULL,
	"prediction_id" uuid,
	"source_digest" text NOT NULL,
	"epoch" integer NOT NULL,
	"reason" text NOT NULL,
	"releasable" boolean DEFAULT false NOT NULL,
	CONSTRAINT "adaptive_holds_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_holds_source_uq" UNIQUE("organization_id","family_id","source_digest"),
	CONSTRAINT "adaptive_holds_source_sha_ck" CHECK (source_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_holds_reason_ck" CHECK (reason in ('changed', 'excluded', 'veto', 'unresolved', 'suspended', 'reported', 'failed', 'denied', 'timeout', 'undone', 'feedback', 'expired')),
	CONSTRAINT "adaptive_holds_epoch_ck" CHECK (epoch>0)
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_predictions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rule_id" uuid NOT NULL,
	"partition_digest" text NOT NULL,
	"event_id" uuid NOT NULL,
	"approval_id" uuid,
	"action_digest" text NOT NULL,
	"occurrence_digest" text NOT NULL,
	"mode" text NOT NULL,
	"eligible" boolean NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "adaptive_predictions_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_predictions_approval_uq" UNIQUE("organization_id","approval_id"),
	CONSTRAINT "adaptive_predictions_occurrence_uq" UNIQUE("organization_id","occurrence_digest"),
	CONSTRAINT "adaptive_predictions_parent_uq" UNIQUE("organization_id","id","rule_id"),
	CONSTRAINT "adaptive_predictions_partition_sha_ck" CHECK (partition_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_predictions_action_sha_ck" CHECK (action_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_predictions_occurrence_sha_ck" CHECK (occurrence_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_predictions_mode_ck" CHECK (mode in ('manual', 'automatic')),
	CONSTRAINT "adaptive_predictions_origin_ck" CHECK ((mode='manual')=(approval_id is not null) and (not eligible or mode='manual') and reason ~ '^[a-z_]{1,40}$')
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_releases" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"hold_id" uuid NOT NULL,
	"activation_id" uuid NOT NULL,
	"acknowledged_by" uuid NOT NULL,
	CONSTRAINT "adaptive_releases_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_releases_release_uq" UNIQUE("organization_id","hold_id")
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_reviewers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rule_id" uuid NOT NULL,
	"reviewer_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "adaptive_reviewers_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_reviewers_member_uq" UNIQUE("organization_id","rule_id","reviewer_id"),
	CONSTRAINT "adaptive_reviewers_slot_uq" UNIQUE("organization_id","rule_id","position"),
	CONSTRAINT "adaptive_reviewers_position_ck" CHECK (position between 1 and 8)
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_reviews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rule_id" uuid NOT NULL,
	"admin_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"revision" integer NOT NULL,
	"evidence_digest" text NOT NULL,
	"commitment" text NOT NULL,
	"incidents" uuid[] NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "adaptive_reviews_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_reviews_intent_uq" UNIQUE("organization_id","id","rule_id","admin_id"),
	CONSTRAINT "adaptive_reviews_evidence_sha_ck" CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_reviews_commitment_ck" CHECK (commitment ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_reviews_term_ck" CHECK (length(session_id) between 1 and 128 and epoch>0 and revision>0 and cardinality(incidents)<=100 and array_position(incidents,null) is null
 and expires_at>created_at and expires_at<=created_at+interval '5 minutes' and valid_until>expires_at and valid_until<=created_at+interval '30 days'
 and (consumed_at is null or consumed_at>=created_at and consumed_at<expires_at))
);
--> statement-breakpoint
CREATE TABLE "app"."adaptive_rules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"family_id" uuid NOT NULL,
	"requester_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"installation_id" uuid NOT NULL,
	"record_id" integer NOT NULL,
	"endpoint_digest" text NOT NULL,
	"schema_digest" text NOT NULL,
	"account_digest" text NOT NULL,
	"authority_digest" text NOT NULL,
	"reviewer_digest" text NOT NULL,
	"audience_digest" text NOT NULL,
	"destination_digest" text NOT NULL,
	"operation_digest" text NOT NULL,
	"partition_digest" text NOT NULL,
	"disclosure_digest" text NOT NULL,
	"risk_version" integer DEFAULT 1 NOT NULL,
	"policy_revision" integer NOT NULL,
	"enrolled_by" uuid NOT NULL,
	"owner_session_id" text,
	"enrolled_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"suspended_at" timestamp with time zone,
	CONSTRAINT "adaptive_rules_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_rules_version_uq" UNIQUE("organization_id","family_id","version"),
	CONSTRAINT "adaptive_rules_parent_uq" UNIQUE("organization_id","id","family_id"),
	CONSTRAINT "adaptive_rules_binding_uq" UNIQUE("organization_id","id","partition_digest"),
	CONSTRAINT "adaptive_rules_endpoint_sha_ck" CHECK (endpoint_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_schema_sha_ck" CHECK (schema_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_account_sha_ck" CHECK (account_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_authority_sha_ck" CHECK (authority_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_reviewer_sha_ck" CHECK (reviewer_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_audience_sha_ck" CHECK (audience_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_destination_sha_ck" CHECK (destination_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_operation_sha_ck" CHECK (operation_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_partition_sha_ck" CHECK (partition_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_disclosure_sha_ck" CHECK (disclosure_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "adaptive_rules_scope_ck" CHECK (record_id>0 and version>0 and revision>0 and risk_version>0 and policy_revision>0),
	CONSTRAINT "adaptive_rules_term_ck" CHECK ((owner_session_id is null)=(enrolled_at is null) and length(owner_session_id) between 1 and 128
 or (owner_session_id is null and enrolled_at is null)),
	CONSTRAINT "adaptive_rules_dates_ck" CHECK ((enrolled_at is null or enrolled_at >= created_at) and (ended_at is null or ended_at >= coalesce(enrolled_at,created_at)))
);
--> statement-breakpoint
CREATE TABLE "app"."delegated_actions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"mandate_id" uuid NOT NULL,
	"mandate_revision" integer NOT NULL,
	"policy_revision" integer NOT NULL,
	"requester_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"approval_id" uuid NOT NULL,
	"target_id" uuid,
	"reserved_id" uuid,
	"target_revision" text NOT NULL,
	"input_digest" text NOT NULL,
	"before_digest" text NOT NULL,
	"authority_digest" text NOT NULL,
	"review" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_by" uuid,
	"result" text,
	"settled_at" timestamp with time zone,
	CONSTRAINT "delegated_actions_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "delegated_actions_event_uq" UNIQUE("organization_id","event_id"),
	CONSTRAINT "delegated_actions_approval_uq" UNIQUE("organization_id","approval_id"),
	CONSTRAINT "delegated_actions_target_uq" UNIQUE("organization_id","reserved_id"),
	CONSTRAINT "delegated_actions_input_sha_ck" CHECK (input_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "delegated_actions_before_sha_ck" CHECK (before_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "delegated_actions_authority_sha_ck" CHECK (authority_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "delegated_actions_result_ck" CHECK (result in ('applied', 'declined', 'expired', 'revoked', 'failed')),
	CONSTRAINT "delegated_actions_target_ck" CHECK (num_nonnulls(target_id,reserved_id)=1 and target_id is distinct from agent_id and reserved_id is distinct from agent_id and
 length(target_revision) between 1 and 128 and mandate_revision>0 and policy_revision>0 and length(session_id) between 1 and 128 and
 jsonb_typeof(review)='object' and octet_length(review::text) <= 16384),
	CONSTRAINT "delegated_actions_deadline_ck" CHECK (expires_at > created_at and expires_at <= created_at + interval '15 minutes'),
	CONSTRAINT "delegated_actions_terminal_ck" CHECK ((result is null) = (settled_at is null) and (settled_at is null or settled_at >= created_at) and
 (result <> 'applied' or (decided_by is not null and settled_at < expires_at)))
);
--> statement-breakpoint
CREATE TABLE "app"."delegated_mandates" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requester_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"unit_id" uuid,
	"target_id" uuid,
	"fields" text[] NOT NULL,
	"session_id" text NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"policy_revision" integer NOT NULL,
	"authority_digest" text,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "delegated_mandates_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "delegated_mandates_identity_uq" UNIQUE("organization_id","id","requester_id","agent_id"),
	CONSTRAINT "delegated_mandates_operation_ck" CHECK (operation in ('create', 'configure')),
	CONSTRAINT "delegated_mandates_status_ck" CHECK (status in ('requested', 'active', 'revoked', 'declined', 'expired')),
	CONSTRAINT "delegated_mandates_authority_sha_ck" CHECK (authority_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "delegated_mandates_scope_ck" CHECK (((operation = 'create' and target_id is null) or (operation = 'configure' and target_id is not null and target_id <> agent_id))
 and cardinality(fields) between 1 and 2 and fields <@ array['name','description']::text[] and array_position(fields,null) is null),
	CONSTRAINT "delegated_mandates_term_ck" CHECK (revision > 0 and policy_revision > 0 and length(session_id) between 1 and 128 and expires_at > created_at and expires_at <= created_at + interval '30 days'),
	CONSTRAINT "delegated_mandates_state_ck" CHECK ((confirmed_at is null) = (confirmed_by is null) and (authority_digest is null) = (confirmed_by is null)
 and (status <> 'active' or (confirmed_at >= created_at and confirmed_at < expires_at and confirmed_at is not null))
 and (status <> 'requested' or confirmed_at is null) and (status in ('revoked','declined','expired')) = (ended_at is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."delegated_targets" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"mandate_id" uuid NOT NULL,
	"username" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	CONSTRAINT "delegated_targets_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "delegated_targets_mandate_uq" UNIQUE("organization_id","id","mandate_id"),
	CONSTRAINT "delegated_targets_term_ck" CHECK (expires_at > created_at and expires_at <= created_at + interval '15 minutes' and length(username) between 1 and 64 and username = lower(username))
);
--> statement-breakpoint
CREATE TABLE "app"."delegated_turns" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requester_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	CONSTRAINT "delegated_turns_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "delegated_turns_event_uq" UNIQUE("organization_id","event_id"),
	CONSTRAINT "delegated_turns_scope_uq" UNIQUE("organization_id","event_id","requester_id","agent_id","conversation_id"),
	CONSTRAINT "delegated_turns_session_ck" CHECK (length(session_id) between 1 and 128)
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_chunks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"document_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"generation" integer NOT NULL,
	"model_id" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"embedding" halfvec(1024) NOT NULL,
	"text" text NOT NULL,
	CONSTRAINT "file_share_chunks_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_chunks_chunk_uq" UNIQUE("organization_id","item_id","model_id","chunk_no"),
	CONSTRAINT "file_share_chunks_chunk_ck" CHECK (version>0 and generation>0 and length(model_id) between 1 and 200 and chunk_no between 0 and 255 and length(text)<=2048)
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_documents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"item_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"generation" integer NOT NULL,
	"model_id" text NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "file_share_documents_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_documents_item_uq" UNIQUE("organization_id","item_id"),
	CONSTRAINT "file_share_documents_binding_uq" UNIQUE("organization_id","id","item_id","version","generation"),
	CONSTRAINT "file_share_documents_body_ck" CHECK (version>0 and generation>0 and length(model_id) between 1 and 200 and length(body)<=64000)
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_edges" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"grant_id" uuid NOT NULL,
	"reader_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "file_share_edges_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_edges_item_uq" UNIQUE("organization_id","item_id","reader_id")
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_edits" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"item_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"editor_id" uuid NOT NULL,
	"expected_version" integer NOT NULL,
	"digest" text NOT NULL,
	"bytes" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"committed_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "file_share_edits_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_edits_digest_ck" CHECK (digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "file_share_edits_term_ck" CHECK (owner_id<>editor_id and expected_version>0 and bytes>=0 and expires_at>created_at and expires_at<=created_at+interval '5 minutes'
 and num_nonnulls(committed_at,deleted_at)<=1 and (committed_at is null or committed_at<expires_at))
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_epochs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "file_share_epochs_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_epochs_revision_ck" CHECK (revision>0)
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"person_id" uuid,
	"team_id" uuid,
	"channel_id" uuid,
	"folder_id" uuid,
	"folder_generation" integer,
	"role" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "file_share_grants_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_grants_review_uq" UNIQUE("organization_id","review_id"),
	CONSTRAINT "file_share_grants_owner_uq" UNIQUE("organization_id","id","owner_id"),
	CONSTRAINT "file_share_grants_subject_kind_ck" CHECK (subject_kind in ('person', 'team', 'channel')),
	CONSTRAINT "file_share_grants_role_ck" CHECK (role in ('viewer', 'editor')),
	CONSTRAINT "file_share_grants_subject_ck" CHECK (num_nonnulls(person_id,team_id,channel_id)=1 and (subject_kind='person')=(person_id is not null)
 and (subject_kind='team')=(team_id is not null) and (subject_kind='channel')=(channel_id is not null) and person_id is distinct from owner_id),
	CONSTRAINT "file_share_grants_folder_ck" CHECK (revision>0 and (folder_id is null)=(folder_generation is null) and (folder_generation is null or folder_generation>0))
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"grant_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"root" text NOT NULL,
	"saved_file_id" uuid,
	"memory_file_id" uuid,
	"memory_scope_id" uuid,
	"attachment_id" uuid,
	"conversation_id" uuid,
	"source_digest" text NOT NULL,
	"ancestry" uuid[] NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"version" integer NOT NULL,
	"relative_folder" text DEFAULT '' NOT NULL,
	"retired_at" timestamp with time zone,
	"indexed_at" timestamp with time zone,
	"index_model" text,
	CONSTRAINT "file_share_items_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_items_parent_uq" UNIQUE("organization_id","id","grant_id"),
	CONSTRAINT "file_share_items_saved_uq" UNIQUE("organization_id","grant_id","saved_file_id"),
	CONSTRAINT "file_share_items_memory_uq" UNIQUE("organization_id","grant_id","memory_file_id"),
	CONSTRAINT "file_share_items_attachment_uq" UNIQUE("organization_id","grant_id","attachment_id"),
	CONSTRAINT "file_share_items_root_ck" CHECK (num_nonnulls(saved_file_id,memory_file_id,attachment_id)=1
 and (root='saved')=(saved_file_id is not null)
 and (root='memory')=(memory_file_id is not null) and (root='memory')=(memory_scope_id is not null)
 and (root='attachment')=(attachment_id is not null) and (root='attachment')=(conversation_id is not null)),
	CONSTRAINT "file_share_items_source_sha_ck" CHECK (source_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "file_share_items_version_ck" CHECK (version>0 and generation>0 and cardinality(ancestry)<=7 and array_position(ancestry,null) is null
 and (relative_folder='' or relative_folder ~ '^([^/]{1,64}/){1,7}$' and relative_folder !~ '(^|/)[.]{1,2}/' and strpos(relative_folder,chr(92))=0))
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_members" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"grant_id" uuid NOT NULL,
	"reader_id" uuid NOT NULL,
	"membership_digest" text NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "file_share_members_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_members_member_uq" UNIQUE("organization_id","grant_id","reader_id"),
	CONSTRAINT "file_share_members_membership_sha_ck" CHECK (membership_digest ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."file_share_reviews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"scope" text NOT NULL,
	"revision" integer NOT NULL,
	"selection_digest" text NOT NULL,
	"audience_digest" text NOT NULL,
	"commitment" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "file_share_reviews_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "file_share_reviews_owner_uq" UNIQUE("organization_id","id","owner_id"),
	CONSTRAINT "file_share_reviews_scope_ck" CHECK (scope in ('internal', 'public')),
	CONSTRAINT "file_share_reviews_selection_sha_ck" CHECK (selection_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "file_share_reviews_audience_sha_ck" CHECK (audience_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "file_share_reviews_commitment_ck" CHECK (commitment ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "file_share_reviews_term_ck" CHECK (revision>0 and length(session_id) between 1 and 128 and expires_at>created_at and expires_at<=created_at+interval '5 minutes'
 and (consumed_at is null or consumed_at>=created_at and consumed_at<expires_at))
);
--> statement-breakpoint
CREATE TABLE "app"."personal_export_attempts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"export_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"lease_id" uuid NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"heartbeat_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"result" text,
	CONSTRAINT "personal_export_attempts_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "personal_export_attempts_number_uq" UNIQUE("organization_id","export_id","attempt_no"),
	CONSTRAINT "personal_export_attempts_lease_uq" UNIQUE("organization_id","lease_id"),
	CONSTRAINT "personal_export_attempts_binding_uq" UNIQUE("organization_id","id","export_id","generation_id"),
	CONSTRAINT "personal_export_attempts_result_ck" CHECK (result in ('published', 'failed', 'cancelled', 'superseded', 'changed')),
	CONSTRAINT "personal_export_attempts_lease_ck" CHECK (attempt_no between 1 and 3 and heartbeat_at>=created_at and lease_until>heartbeat_at and lease_until<=heartbeat_at+interval '2 minutes'
 and (finished_at is null)=(result is null) and (finished_at is null or finished_at>=created_at))
);
--> statement-breakpoint
CREATE TABLE "app"."personal_export_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"export_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" uuid NOT NULL,
	"revision_digest" text NOT NULL,
	"provenance_digest" text NOT NULL,
	"permission_digest" text NOT NULL,
	CONSTRAINT "personal_export_items_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "personal_export_items_position_uq" UNIQUE("organization_id","export_id","ordinal"),
	CONSTRAINT "personal_export_items_source_uq" UNIQUE("organization_id","export_id","source_kind","source_id"),
	CONSTRAINT "personal_export_items_source_kind_ck" CHECK (source_kind in ('memory', 'saved', 'attachment', 'task', 'skill')),
	CONSTRAINT "personal_export_items_revision_sha_ck" CHECK (revision_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_export_items_provenance_sha_ck" CHECK (provenance_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_export_items_permission_sha_ck" CHECK (permission_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_export_items_ordinal_ck" CHECK (ordinal between 1 and 9999)
);
--> statement-breakpoint
CREATE TABLE "app"."personal_export_parts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempt_id" uuid NOT NULL,
	"export_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"part_no" integer NOT NULL,
	"bytes" integer NOT NULL,
	"digest" text NOT NULL,
	"write_until" timestamp with time zone NOT NULL,
	"written_at" timestamp with time zone,
	CONSTRAINT "personal_export_parts_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "personal_export_parts_number_uq" UNIQUE("organization_id","attempt_id","part_no"),
	CONSTRAINT "personal_export_parts_binding_uq" UNIQUE("organization_id","id","attempt_id","generation_id"),
	CONSTRAINT "personal_export_parts_digest_ck" CHECK (digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_export_parts_size_ck" CHECK (part_no between 1 and 128 and bytes between 1 and 4194304 and write_until>created_at and write_until<=created_at+interval '2 minutes'
 and (written_at is null or written_at>=created_at and written_at<=write_until))
);
--> statement-breakpoint
CREATE TABLE "app"."personal_export_receipts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"export_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"inventory_digest" text NOT NULL,
	"digest" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"result" text,
	CONSTRAINT "personal_export_receipts_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "personal_export_receipts_digest_uq" UNIQUE("organization_id","digest"),
	CONSTRAINT "personal_export_receipts_inventory_sha_ck" CHECK (inventory_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_export_receipts_digest_ck" CHECK (digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_export_receipts_result_ck" CHECK (result in ('completed', 'disconnected', 'failed')),
	CONSTRAINT "personal_export_receipts_term_ck" CHECK (length(session_id) between 1 and 128 and expires_at>created_at and expires_at<=created_at+interval '60 seconds'
 and (claimed_at is null or claimed_at>=created_at and claimed_at<expires_at)
 and (started_at is null or claimed_at is not null and started_at>=claimed_at)
 and (finished_at is null)=(result is null) and (finished_at is null or claimed_at is not null and finished_at>=claimed_at)
 and (result<>'completed' or started_at is not null and finished_at>=started_at))
);
--> statement-breakpoint
CREATE TABLE "app"."personal_export_tombstones" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"part_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"verify_after" timestamp with time zone NOT NULL,
	"last_checked_at" timestamp with time zone,
	"absent_at" timestamp with time zone,
	"retry_at" timestamp with time zone NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"first_absent_at" timestamp with time zone,
	CONSTRAINT "personal_export_tombstones_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "personal_export_tombstones_part_uq" UNIQUE("organization_id","part_id"),
	CONSTRAINT "personal_export_tombstones_proof_ck" CHECK (failures>=0 and verify_after>=created_at and (absent_at is null or first_absent_at is not null and last_checked_at is not null
 and absent_at>first_absent_at and last_checked_at>=verify_after and absent_at>=verify_after))
);
--> statement-breakpoint
CREATE TABLE "app"."personal_exports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"generation_id" uuid NOT NULL,
	"request_key" uuid NOT NULL,
	"request_digest" text NOT NULL,
	"selection_digest" text NOT NULL,
	"categories" text[] NOT NULL,
	"cutoff" timestamp with time zone NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"included" integer NOT NULL,
	"completed" integer DEFAULT 0 NOT NULL,
	"excluded" jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"published_attempt_id" uuid,
	"bytes" bigint,
	"archive_digest" text,
	"retired_at" timestamp with time zone,
	CONSTRAINT "personal_exports_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "personal_exports_request_uq" UNIQUE("organization_id","owner_id","session_id","request_key"),
	CONSTRAINT "personal_exports_generation_uq" UNIQUE("organization_id","id","generation_id"),
	CONSTRAINT "personal_exports_owner_uq" UNIQUE("organization_id","id","generation_id","owner_id"),
	CONSTRAINT "personal_exports_request_sha_ck" CHECK (request_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_exports_selection_sha_ck" CHECK (selection_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_exports_status_ck" CHECK (status in ('queued', 'preparing', 'ready', 'changed', 'failed', 'cancelled', 'expired', 'cleanup')),
	CONSTRAINT "personal_exports_reason_ck" CHECK (reason in ('too_large', 'changed', 'unavailable', 'expired', 'cancelled')),
	CONSTRAINT "personal_exports_archive_sha_ck" CHECK (archive_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "personal_exports_term_ck" CHECK (length(session_id) between 1 and 128 and cutoff<=created_at and deadline_at>cutoff and deadline_at<=cutoff+interval '1 hour'
 and (ready_at is null or ready_at>=cutoff and ready_at<deadline_at) and (expires_at is null or expires_at>ready_at and expires_at<=ready_at+interval '24 hours')),
	CONSTRAINT "personal_exports_ready_ck" CHECK ((status in ('queued','preparing','ready'))=(retired_at is null) and (retired_at is null)=(reason is null)
 and (status<>'ready' or (num_nonnulls(ready_at,expires_at,published_attempt_id,bytes,archive_digest)=5 and completed=included))
 and (status not in ('queued','preparing') or num_nonnulls(ready_at,expires_at,published_attempt_id,bytes,archive_digest)=0)),
	CONSTRAINT "personal_exports_size_ck" CHECK (included between 0 and 9999 and completed between 0 and included and (bytes is null or bytes between 1 and 536870912)
 and cardinality(categories) between 1 and 4 and categories <@ array['memory','files','tasks','skills']::text[] and array_position(categories,null) is null
 and jsonb_typeof(excluded)='array' and jsonb_array_length(excluded)<=5 and octet_length(excluded::text)<=1024)
);
--> statement-breakpoint
CREATE TABLE "app"."public_file_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"link_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"saved_file_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"generation" integer NOT NULL,
	"digest" text NOT NULL,
	CONSTRAINT "public_file_items_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "public_file_items_item_uq" UNIQUE("organization_id","link_id","saved_file_id"),
	CONSTRAINT "public_file_items_digest_ck" CHECK (digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "public_file_items_binding_ck" CHECK (version>0 and generation>0)
);
--> statement-breakpoint
CREATE TABLE "app"."public_file_links" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"policy_revision" integer NOT NULL,
	"folder_id" uuid,
	"folder_generation" integer,
	"token_digest" text NOT NULL,
	"set_digest" text NOT NULL,
	"total_bytes" bigint NOT NULL,
	"item_count" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "public_file_links_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "public_file_links_review_uq" UNIQUE("organization_id","review_id"),
	CONSTRAINT "public_file_links_owner_uq" UNIQUE("organization_id","id","owner_id"),
	CONSTRAINT "public_file_links_token_sha_ck" CHECK (token_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "public_file_links_set_sha_ck" CHECK (set_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "public_file_links_term_ck" CHECK (policy_revision>0 and (folder_id is null)=(folder_generation is null) and (folder_generation is null or folder_generation>0)
 and total_bytes between 0 and 104857600 and item_count between 1 and 25 and expires_at>created_at and expires_at<=created_at+interval '7 days')
);
--> statement-breakpoint
CREATE TABLE "app"."public_file_policies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"max_hours" integer DEFAULT 24 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" uuid NOT NULL,
	CONSTRAINT "public_file_policies_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "public_file_policies_bounds_ck" CHECK (revision>0 and max_hours between 1 and 168)
);
--> statement-breakpoint
CREATE TABLE "app"."public_file_streams" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"link_id" uuid NOT NULL,
	"bytes" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "public_file_streams_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "public_file_streams_bounds_ck" CHECK (bytes between 0 and 104857600 and expires_at>created_at and expires_at<=created_at+interval '1 hour')
);
--> statement-breakpoint
CREATE TABLE "app"."saved_file_provenance" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"saved_file_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"author_id" uuid,
	"editor_id" uuid,
	"version" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"digest" text NOT NULL,
	"origin" text NOT NULL,
	"source_id" uuid,
	"source_revision" integer,
	"source_digest" text,
	"inherited" boolean DEFAULT true NOT NULL,
	"trusted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "saved_file_provenance_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "saved_file_provenance_source_uq" UNIQUE("organization_id","saved_file_id","version"),
	CONSTRAINT "saved_file_provenance_digest_ck" CHECK (digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "saved_file_provenance_origin_ck" CHECK (origin in ('authored', 'upload', 'attachment', 'memory', 'copy', 'restore', 'edit', 'shared_edit', 'import', 'generated', 'unknown')),
	CONSTRAINT "saved_file_provenance_source_sha_ck" CHECK (source_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "saved_file_provenance_version_ck" CHECK (version>0 and revision>0 and (source_revision is null or source_revision>0)),
	CONSTRAINT "saved_file_provenance_trust_ck" CHECK (not trusted or (author_id is not null and author_id=owner_id and not inherited and origin in ('authored','upload','edit','restore','copy')
 and (editor_id is null or editor_id=owner_id)))
);
--> statement-breakpoint
CREATE TABLE "app"."saved_folders" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"path" text NOT NULL,
	"ancestors" uuid[] NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "saved_folders_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "saved_folders_owner_uq" UNIQUE("organization_id","id","owner_id"),
	CONSTRAINT "saved_folders_scope_ck" CHECK (generation>0 and cardinality(ancestors) between 0 and 6 and array_position(ancestors,null) is null and not (id=any(ancestors))
 and path ~ '^([^/]{1,64}/){1,7}$' and path !~ '(^|/)[.]{1,2}/' and strpos(path,chr(92))=0)
);
--> statement-breakpoint
CREATE TABLE "app"."transfer_origins" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"untrusted" boolean DEFAULT true NOT NULL,
	CONSTRAINT "transfer_origins_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "transfer_origins_message_uq" UNIQUE("organization_id","message_id"),
	CONSTRAINT "transfer_origins_delivery_uq" UNIQUE("organization_id","delivery_id"),
	CONSTRAINT "transfer_origins_kind_ck" CHECK (kind in ('invite', 'handoff')),
	CONSTRAINT "transfer_origins_trust_ck" CHECK (untrusted is true)
);
--> statement-breakpoint
CREATE TABLE "app"."transfer_receipts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"task_id" uuid,
	"source_revision" text NOT NULL,
	"audience_digest" text NOT NULL,
	"policy_digest" text NOT NULL,
	"text_digest" text NOT NULL,
	"commitment" text NOT NULL,
	"excerpts" jsonb NOT NULL,
	"references" jsonb NOT NULL,
	"kind" text NOT NULL,
	"recipient_id" uuid,
	"target_agent_id" uuid,
	"delivery_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"retain_until" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"destination_id" uuid,
	"message_id" uuid,
	CONSTRAINT "transfer_receipts_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "transfer_receipts_delivery_uq" UNIQUE("organization_id","delivery_id"),
	CONSTRAINT "transfer_receipts_message_uq" UNIQUE("organization_id","message_id"),
	CONSTRAINT "transfer_receipts_source_revision_ck" CHECK (source_revision ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transfer_receipts_audience_sha_ck" CHECK (audience_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transfer_receipts_policy_sha_ck" CHECK (policy_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transfer_receipts_text_sha_ck" CHECK (text_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transfer_receipts_commitment_ck" CHECK (commitment ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transfer_receipts_kind_ck" CHECK (kind in ('invite', 'handoff')),
	CONSTRAINT "transfer_receipts_destination_ck" CHECK (num_nonnulls(recipient_id,target_agent_id)=1 and (kind='invite')=(recipient_id is not null)
 and recipient_id is distinct from owner_id and destination_id is distinct from conversation_id),
	CONSTRAINT "transfer_receipts_term_ck" CHECK (length(session_id) between 1 and 128 and expires_at>created_at and expires_at<=created_at+interval '5 minutes'
 and retain_until>expires_at and retain_until<=created_at+interval '1 day'),
	CONSTRAINT "transfer_receipts_result_ck" CHECK ((consumed_at is null)=(destination_id is null) and (consumed_at is null)=(message_id is null)
 and (consumed_at is null or consumed_at>=created_at and consumed_at<expires_at and cancelled_at is null)),
	CONSTRAINT "transfer_receipts_selection_ck" CHECK (jsonb_typeof(excerpts)='array' and jsonb_array_length(excerpts)<=20 and octet_length(excerpts::text)<=4096
 and jsonb_typeof("references")='array' and jsonb_array_length("references")<=8 and octet_length("references"::text)<=2048)
);
--> statement-breakpoint
ALTER TABLE "app"."agent_tool_calls" ADD CONSTRAINT "agent_tool_calls_org_id_uq" UNIQUE("organization_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "adaptive_activations_live_uq" ON "app"."adaptive_activations" ("organization_id","family_id") WHERE ended_at is null;--> statement-breakpoint
CREATE INDEX "adaptive_activations_due_idx" ON "app"."adaptive_activations" ("organization_id","expires_at") WHERE ended_at is null;--> statement-breakpoint
CREATE INDEX "adaptive_claims_rate_idx" ON "app"."adaptive_claims" ("organization_id","family_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "adaptive_claims_open_uq" ON "app"."adaptive_claims" ("organization_id","family_id") WHERE settled_at is null;--> statement-breakpoint
CREATE INDEX "adaptive_claims_due_idx" ON "app"."adaptive_claims" ("organization_id","expires_at") WHERE settled_at is null;--> statement-breakpoint
CREATE INDEX "adaptive_holds_lineage_idx" ON "app"."adaptive_holds" ("organization_id","family_id","created_at","id");--> statement-breakpoint
CREATE INDEX "adaptive_predictions_window_idx" ON "app"."adaptive_predictions" ("organization_id","partition_digest","created_at","id");--> statement-breakpoint
CREATE INDEX "adaptive_predictions_by_rule_idx" ON "app"."adaptive_predictions" ("organization_id","rule_id","created_at","id");--> statement-breakpoint
CREATE INDEX "adaptive_reviewers_reviewer_idx" ON "app"."adaptive_reviewers" ("organization_id","reviewer_id","rule_id");--> statement-breakpoint
CREATE INDEX "adaptive_reviews_pending_idx" ON "app"."adaptive_reviews" ("organization_id","admin_id","expires_at");--> statement-breakpoint
CREATE INDEX "adaptive_rules_lookup_idx" ON "app"."adaptive_rules" ("organization_id","requester_id","agent_id","installation_id","record_id");--> statement-breakpoint
CREATE INDEX "adaptive_rules_member_idx" ON "app"."adaptive_rules" ("organization_id","requester_id","ended_at");--> statement-breakpoint
CREATE UNIQUE INDEX "adaptive_rules_current_uq" ON "app"."adaptive_rules" ("organization_id","family_id") WHERE ended_at is null;--> statement-breakpoint
CREATE INDEX "delegated_actions_rate_idx" ON "app"."delegated_actions" ("organization_id","requester_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "delegated_actions_pending_idx" ON "app"."delegated_actions" ("organization_id","mandate_id","expires_at") WHERE settled_at is null;--> statement-breakpoint
CREATE INDEX "delegated_mandates_actor_idx" ON "app"."delegated_mandates" ("organization_id","requester_id","agent_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "delegated_mandates_by_unit_idx" ON "app"."delegated_mandates" ("organization_id","unit_id","status");--> statement-breakpoint
CREATE INDEX "delegated_mandates_by_target_idx" ON "app"."delegated_mandates" ("organization_id","target_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "delegated_targets_username_uq" ON "app"."delegated_targets" ("organization_id","username") WHERE released_at is null;--> statement-breakpoint
CREATE INDEX "file_share_chunks_hnsw" ON "app"."file_share_chunks" USING hnsw ("embedding" halfvec_cosine_ops) WITH (m=16, ef_construction=64);--> statement-breakpoint
CREATE INDEX "file_share_chunks_model_idx" ON "app"."file_share_chunks" ("organization_id","model_id","item_id");--> statement-breakpoint
CREATE INDEX "file_share_documents_fts" ON "app"."file_share_documents" USING gin (to_tsvector('simple'::regconfig, "body"));--> statement-breakpoint
CREATE INDEX "file_share_edges_member_idx" ON "app"."file_share_edges" ("organization_id","grant_id","reader_id");--> statement-breakpoint
CREATE INDEX "file_share_edges_reader_idx" ON "app"."file_share_edges" ("organization_id","reader_id","item_id") WHERE removed_at is null;--> statement-breakpoint
CREATE INDEX "file_share_edits_due_idx" ON "app"."file_share_edits" ("organization_id","expires_at","id") WHERE committed_at is null and deleted_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "file_share_epochs_tenant_uq" ON "app"."file_share_epochs" ("organization_id");--> statement-breakpoint
CREATE INDEX "file_share_grants_issuer_idx" ON "app"."file_share_grants" ("organization_id","owner_id","revoked_at");--> statement-breakpoint
CREATE INDEX "file_share_grants_team_idx" ON "app"."file_share_grants" ("organization_id","team_id","revoked_at");--> statement-breakpoint
CREATE INDEX "file_share_grants_channel_idx" ON "app"."file_share_grants" ("organization_id","channel_id","revoked_at");--> statement-breakpoint
CREATE INDEX "file_share_grants_folder_idx" ON "app"."file_share_grants" ("organization_id","folder_id","revoked_at");--> statement-breakpoint
CREATE INDEX "file_share_items_source_saved_idx" ON "app"."file_share_items" ("organization_id","saved_file_id","retired_at");--> statement-breakpoint
CREATE INDEX "file_share_items_source_memory_idx" ON "app"."file_share_items" ("organization_id","memory_file_id","retired_at");--> statement-breakpoint
CREATE INDEX "file_share_items_source_attachment_idx" ON "app"."file_share_items" ("organization_id","attachment_id","retired_at");--> statement-breakpoint
CREATE INDEX "file_share_items_pending_idx" ON "app"."file_share_items" ("organization_id","created_at","id") WHERE retired_at is null and indexed_at is null;--> statement-breakpoint
CREATE INDEX "file_share_members_reader_idx" ON "app"."file_share_members" ("organization_id","reader_id","removed_at");--> statement-breakpoint
CREATE INDEX "file_share_reviews_pending_idx" ON "app"."file_share_reviews" ("organization_id","owner_id","expires_at") WHERE consumed_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "personal_export_attempts_live_uq" ON "app"."personal_export_attempts" ("organization_id","export_id") WHERE finished_at is null;--> statement-breakpoint
CREATE INDEX "personal_export_attempts_expiry_idx" ON "app"."personal_export_attempts" ("organization_id","lease_until") WHERE finished_at is null;--> statement-breakpoint
CREATE INDEX "personal_export_items_live_idx" ON "app"."personal_export_items" ("organization_id","source_kind","source_id");--> statement-breakpoint
CREATE INDEX "personal_export_receipts_rate_idx" ON "app"."personal_export_receipts" ("organization_id","owner_id","export_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "personal_export_receipts_live_uq" ON "app"."personal_export_receipts" ("organization_id","export_id") WHERE revoked_at is null and claimed_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "personal_export_receipts_stream_uq" ON "app"."personal_export_receipts" ("organization_id","export_id") WHERE claimed_at is not null and finished_at is null;--> statement-breakpoint
CREATE INDEX "personal_export_tombstones_retry_idx" ON "app"."personal_export_tombstones" ("organization_id","retry_at","id") WHERE absent_at is null;--> statement-breakpoint
CREATE INDEX "personal_exports_rate_idx" ON "app"."personal_exports" ("organization_id","owner_id","created_at");--> statement-breakpoint
CREATE INDEX "personal_exports_recovery_idx" ON "app"."personal_exports" ("organization_id","status","deadline_at","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "personal_exports_open_uq" ON "app"."personal_exports" ("organization_id","owner_id") WHERE status in ('queued','preparing','ready');--> statement-breakpoint
CREATE INDEX "public_file_items_source_idx" ON "app"."public_file_items" ("organization_id","saved_file_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "public_file_links_digest_uq" ON "app"."public_file_links" ("token_digest");--> statement-breakpoint
CREATE INDEX "public_file_links_issuer_idx" ON "app"."public_file_links" ("organization_id","owner_id","created_at");--> statement-breakpoint
CREATE INDEX "public_file_links_expiry_idx" ON "app"."public_file_links" ("organization_id","expires_at","revoked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "public_file_policies_tenant_uq" ON "app"."public_file_policies" ("organization_id");--> statement-breakpoint
CREATE INDEX "public_file_streams_budget_idx" ON "app"."public_file_streams" ("organization_id","link_id","created_at");--> statement-breakpoint
CREATE INDEX "saved_file_provenance_owner_idx" ON "app"."saved_file_provenance" ("organization_id","owner_id","saved_file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "saved_folders_live_uq" ON "app"."saved_folders" ("organization_id","owner_id","path") WHERE retired_at is null;--> statement-breakpoint
CREATE INDEX "transfer_origins_conversation_idx" ON "app"."transfer_origins" ("organization_id","conversation_id","kind");--> statement-breakpoint
CREATE INDEX "transfer_receipts_expiry_idx" ON "app"."transfer_receipts" ("organization_id","retain_until");--> statement-breakpoint
CREATE INDEX "transfer_receipts_pending_idx" ON "app"."transfer_receipts" ("organization_id","owner_id","expires_at") WHERE consumed_at is null and cancelled_at is null;--> statement-breakpoint
ALTER TABLE "app"."adaptive_activations" ADD CONSTRAINT "adaptive_activations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_activations" ADD CONSTRAINT "adaptive_activations_review_fk" FOREIGN KEY ("organization_id","review_id") REFERENCES "app"."adaptive_reviews"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_activations" ADD CONSTRAINT "adaptive_activations_review_binding_fk" FOREIGN KEY ("organization_id","review_id","rule_id","approved_by") REFERENCES "app"."adaptive_reviews"("organization_id","id","rule_id","admin_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_activations" ADD CONSTRAINT "adaptive_activations_rule_binding_fk" FOREIGN KEY ("organization_id","rule_id","family_id") REFERENCES "app"."adaptive_rules"("organization_id","id","family_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_activations" ADD CONSTRAINT "adaptive_activations_approved_by_fk" FOREIGN KEY ("organization_id","approved_by") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_claims" ADD CONSTRAINT "adaptive_claims_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_claims" ADD CONSTRAINT "adaptive_claims_family_fk" FOREIGN KEY ("organization_id","family_id") REFERENCES "app"."adaptive_families"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_claims" ADD CONSTRAINT "adaptive_claims_activation_fk" FOREIGN KEY ("organization_id","activation_id") REFERENCES "app"."adaptive_activations"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_claims" ADD CONSTRAINT "adaptive_claims_activation_binding_fk" FOREIGN KEY ("organization_id","activation_id","family_id") REFERENCES "app"."adaptive_activations"("organization_id","id","family_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_claims" ADD CONSTRAINT "adaptive_claims_prediction_fk" FOREIGN KEY ("organization_id","prediction_id") REFERENCES "app"."adaptive_predictions"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_claims" ADD CONSTRAINT "adaptive_claims_event_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_claims" ADD CONSTRAINT "adaptive_claims_execution_fk" FOREIGN KEY ("organization_id","execution_id") REFERENCES "app"."agent_tool_calls"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_decisions" ADD CONSTRAINT "adaptive_decisions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_decisions" ADD CONSTRAINT "adaptive_decisions_prediction_binding_fk" FOREIGN KEY ("organization_id","prediction_id","rule_id") REFERENCES "app"."adaptive_predictions"("organization_id","id","rule_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_decisions" ADD CONSTRAINT "adaptive_decisions_rule_binding_fk" FOREIGN KEY ("organization_id","rule_id","reviewer_id") REFERENCES "app"."adaptive_reviewers"("organization_id","rule_id","reviewer_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_effects" ADD CONSTRAINT "adaptive_effects_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_effects" ADD CONSTRAINT "adaptive_effects_prediction_fk" FOREIGN KEY ("organization_id","prediction_id") REFERENCES "app"."adaptive_predictions"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_effects" ADD CONSTRAINT "adaptive_effects_event_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_effects" ADD CONSTRAINT "adaptive_effects_execution_fk" FOREIGN KEY ("organization_id","execution_id") REFERENCES "app"."agent_tool_calls"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_families" ADD CONSTRAINT "adaptive_families_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_families" ADD CONSTRAINT "adaptive_families_requester_fk" FOREIGN KEY ("organization_id","requester_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_families" ADD CONSTRAINT "adaptive_families_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_feedback" ADD CONSTRAINT "adaptive_feedback_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_feedback" ADD CONSTRAINT "adaptive_feedback_prediction_fk" FOREIGN KEY ("organization_id","prediction_id") REFERENCES "app"."adaptive_predictions"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_feedback" ADD CONSTRAINT "adaptive_feedback_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_holds" ADD CONSTRAINT "adaptive_holds_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_holds" ADD CONSTRAINT "adaptive_holds_family_fk" FOREIGN KEY ("organization_id","family_id") REFERENCES "app"."adaptive_families"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_holds" ADD CONSTRAINT "adaptive_holds_prediction_fk" FOREIGN KEY ("organization_id","prediction_id") REFERENCES "app"."adaptive_predictions"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" ADD CONSTRAINT "adaptive_predictions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" ADD CONSTRAINT "adaptive_predictions_rule_fk" FOREIGN KEY ("organization_id","rule_id") REFERENCES "app"."adaptive_rules"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" ADD CONSTRAINT "adaptive_predictions_rule_binding_fk" FOREIGN KEY ("organization_id","rule_id","partition_digest") REFERENCES "app"."adaptive_rules"("organization_id","id","partition_digest") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" ADD CONSTRAINT "adaptive_predictions_event_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" ADD CONSTRAINT "adaptive_predictions_approval_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_requests"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_releases" ADD CONSTRAINT "adaptive_releases_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_releases" ADD CONSTRAINT "adaptive_releases_hold_fk" FOREIGN KEY ("organization_id","hold_id") REFERENCES "app"."adaptive_holds"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_releases" ADD CONSTRAINT "adaptive_releases_activation_fk" FOREIGN KEY ("organization_id","activation_id") REFERENCES "app"."adaptive_activations"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_releases" ADD CONSTRAINT "adaptive_releases_acknowledged_by_fk" FOREIGN KEY ("organization_id","acknowledged_by") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_reviewers" ADD CONSTRAINT "adaptive_reviewers_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_reviewers" ADD CONSTRAINT "adaptive_reviewers_rule_fk" FOREIGN KEY ("organization_id","rule_id") REFERENCES "app"."adaptive_rules"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_reviewers" ADD CONSTRAINT "adaptive_reviewers_reviewer_fk" FOREIGN KEY ("organization_id","reviewer_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_reviews" ADD CONSTRAINT "adaptive_reviews_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_reviews" ADD CONSTRAINT "adaptive_reviews_rule_fk" FOREIGN KEY ("organization_id","rule_id") REFERENCES "app"."adaptive_rules"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_reviews" ADD CONSTRAINT "adaptive_reviews_admin_fk" FOREIGN KEY ("organization_id","admin_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_rules" ADD CONSTRAINT "adaptive_rules_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_rules" ADD CONSTRAINT "adaptive_rules_family_binding_fk" FOREIGN KEY ("organization_id","family_id","requester_id","agent_id") REFERENCES "app"."adaptive_families"("organization_id","id","requester_id","agent_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_rules" ADD CONSTRAINT "adaptive_rules_installation_fk" FOREIGN KEY ("organization_id","installation_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_rules" ADD CONSTRAINT "adaptive_rules_enrolled_by_fk" FOREIGN KEY ("organization_id","enrolled_by") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_mandate_binding_fk" FOREIGN KEY ("organization_id","mandate_id","requester_id","agent_id") REFERENCES "app"."delegated_mandates"("organization_id","id","requester_id","agent_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_event_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_event_binding_fk" FOREIGN KEY ("organization_id","event_id","requester_id","agent_id","conversation_id") REFERENCES "app"."delegated_turns"("organization_id","event_id","requester_id","agent_id","conversation_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_approval_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_requests"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_target_fk" FOREIGN KEY ("organization_id","target_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_reserved_fk" FOREIGN KEY ("organization_id","reserved_id") REFERENCES "app"."delegated_targets"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_reserved_binding_fk" FOREIGN KEY ("organization_id","reserved_id","mandate_id") REFERENCES "app"."delegated_targets"("organization_id","id","mandate_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_actions" ADD CONSTRAINT "delegated_actions_decided_by_fk" FOREIGN KEY ("organization_id","decided_by") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_mandates" ADD CONSTRAINT "delegated_mandates_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."delegated_mandates" ADD CONSTRAINT "delegated_mandates_requester_fk" FOREIGN KEY ("organization_id","requester_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_mandates" ADD CONSTRAINT "delegated_mandates_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_mandates" ADD CONSTRAINT "delegated_mandates_unit_fk" FOREIGN KEY ("organization_id","unit_id") REFERENCES "app"."org_units"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_mandates" ADD CONSTRAINT "delegated_mandates_target_fk" FOREIGN KEY ("organization_id","target_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_mandates" ADD CONSTRAINT "delegated_mandates_confirmed_by_fk" FOREIGN KEY ("organization_id","confirmed_by") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_targets" ADD CONSTRAINT "delegated_targets_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."delegated_targets" ADD CONSTRAINT "delegated_targets_mandate_fk" FOREIGN KEY ("organization_id","mandate_id") REFERENCES "app"."delegated_mandates"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_turns" ADD CONSTRAINT "delegated_turns_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."delegated_turns" ADD CONSTRAINT "delegated_turns_requester_fk" FOREIGN KEY ("organization_id","requester_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_turns" ADD CONSTRAINT "delegated_turns_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_turns" ADD CONSTRAINT "delegated_turns_event_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_turns" ADD CONSTRAINT "delegated_turns_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."delegated_turns" ADD CONSTRAINT "delegated_turns_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."file_share_chunks" ADD CONSTRAINT "file_share_chunks_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_chunks" ADD CONSTRAINT "file_share_chunks_document_binding_fk" FOREIGN KEY ("organization_id","document_id","item_id","version","generation") REFERENCES "app"."file_share_documents"("organization_id","id","item_id","version","generation") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_documents" ADD CONSTRAINT "file_share_documents_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_documents" ADD CONSTRAINT "file_share_documents_item_fk" FOREIGN KEY ("organization_id","item_id") REFERENCES "app"."file_share_items"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_edges" ADD CONSTRAINT "file_share_edges_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_edges" ADD CONSTRAINT "file_share_edges_item_binding_fk" FOREIGN KEY ("organization_id","item_id","grant_id") REFERENCES "app"."file_share_items"("organization_id","id","grant_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_edges" ADD CONSTRAINT "file_share_edges_grant_binding_fk" FOREIGN KEY ("organization_id","grant_id","reader_id") REFERENCES "app"."file_share_members"("organization_id","grant_id","reader_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_edits" ADD CONSTRAINT "file_share_edits_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_edits" ADD CONSTRAINT "file_share_edits_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."file_share_edits" ADD CONSTRAINT "file_share_edits_editor_fk" FOREIGN KEY ("organization_id","editor_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."file_share_epochs" ADD CONSTRAINT "file_share_epochs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_grants" ADD CONSTRAINT "file_share_grants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_grants" ADD CONSTRAINT "file_share_grants_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."file_share_grants" ADD CONSTRAINT "file_share_grants_review_fk" FOREIGN KEY ("organization_id","review_id") REFERENCES "app"."file_share_reviews"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."file_share_grants" ADD CONSTRAINT "file_share_grants_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."file_share_grants" ADD CONSTRAINT "file_share_grants_team_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "app"."org_units"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_grants" ADD CONSTRAINT "file_share_grants_channel_fk" FOREIGN KEY ("organization_id","channel_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_grants" ADD CONSTRAINT "file_share_grants_folder_binding_fk" FOREIGN KEY ("organization_id","folder_id","owner_id") REFERENCES "app"."saved_folders"("organization_id","id","owner_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."file_share_items" ADD CONSTRAINT "file_share_items_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_items" ADD CONSTRAINT "file_share_items_grant_binding_fk" FOREIGN KEY ("organization_id","grant_id","owner_id") REFERENCES "app"."file_share_grants"("organization_id","id","owner_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_items" ADD CONSTRAINT "file_share_items_saved_file_binding_fk" FOREIGN KEY ("organization_id","saved_file_id","owner_id") REFERENCES "app"."saved_files"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_items" ADD CONSTRAINT "file_share_items_memory_file_binding_fk" FOREIGN KEY ("organization_id","memory_file_id","memory_scope_id") REFERENCES "app"."memory_files"("organization_id","id","scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_items" ADD CONSTRAINT "file_share_items_attachment_binding_fk" FOREIGN KEY ("organization_id","attachment_id","conversation_id") REFERENCES "app"."attachments"("organization_id","id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_members" ADD CONSTRAINT "file_share_members_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_members" ADD CONSTRAINT "file_share_members_grant_fk" FOREIGN KEY ("organization_id","grant_id") REFERENCES "app"."file_share_grants"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_members" ADD CONSTRAINT "file_share_members_reader_fk" FOREIGN KEY ("organization_id","reader_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."file_share_reviews" ADD CONSTRAINT "file_share_reviews_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."file_share_reviews" ADD CONSTRAINT "file_share_reviews_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."personal_export_attempts" ADD CONSTRAINT "personal_export_attempts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."personal_export_attempts" ADD CONSTRAINT "personal_export_attempts_export_binding_fk" FOREIGN KEY ("organization_id","export_id","generation_id") REFERENCES "app"."personal_exports"("organization_id","id","generation_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."personal_export_items" ADD CONSTRAINT "personal_export_items_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."personal_export_items" ADD CONSTRAINT "personal_export_items_export_binding_fk" FOREIGN KEY ("organization_id","export_id","generation_id") REFERENCES "app"."personal_exports"("organization_id","id","generation_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."personal_export_parts" ADD CONSTRAINT "personal_export_parts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."personal_export_parts" ADD CONSTRAINT "personal_export_parts_attempt_binding_fk" FOREIGN KEY ("organization_id","attempt_id","export_id","generation_id") REFERENCES "app"."personal_export_attempts"("organization_id","id","export_id","generation_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."personal_export_receipts" ADD CONSTRAINT "personal_export_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."personal_export_receipts" ADD CONSTRAINT "personal_export_receipts_export_binding_fk" FOREIGN KEY ("organization_id","export_id","generation_id","owner_id") REFERENCES "app"."personal_exports"("organization_id","id","generation_id","owner_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."personal_export_tombstones" ADD CONSTRAINT "personal_export_tombstones_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."personal_export_tombstones" ADD CONSTRAINT "personal_export_tombstones_part_binding_fk" FOREIGN KEY ("organization_id","part_id","attempt_id","generation_id") REFERENCES "app"."personal_export_parts"("organization_id","id","attempt_id","generation_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."personal_exports" ADD CONSTRAINT "personal_exports_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."personal_exports" ADD CONSTRAINT "personal_exports_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."public_file_items" ADD CONSTRAINT "public_file_items_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."public_file_items" ADD CONSTRAINT "public_file_items_link_binding_fk" FOREIGN KEY ("organization_id","link_id","owner_id") REFERENCES "app"."public_file_links"("organization_id","id","owner_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."public_file_items" ADD CONSTRAINT "public_file_items_saved_file_binding_fk" FOREIGN KEY ("organization_id","saved_file_id","owner_id") REFERENCES "app"."saved_files"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."public_file_links" ADD CONSTRAINT "public_file_links_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."public_file_links" ADD CONSTRAINT "public_file_links_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."public_file_links" ADD CONSTRAINT "public_file_links_review_fk" FOREIGN KEY ("organization_id","review_id") REFERENCES "app"."file_share_reviews"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."public_file_links" ADD CONSTRAINT "public_file_links_folder_binding_fk" FOREIGN KEY ("organization_id","folder_id","owner_id") REFERENCES "app"."saved_folders"("organization_id","id","owner_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."public_file_policies" ADD CONSTRAINT "public_file_policies_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."public_file_policies" ADD CONSTRAINT "public_file_policies_updated_by_fk" FOREIGN KEY ("organization_id","updated_by") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."public_file_streams" ADD CONSTRAINT "public_file_streams_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."public_file_streams" ADD CONSTRAINT "public_file_streams_link_fk" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."public_file_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."saved_file_provenance" ADD CONSTRAINT "saved_file_provenance_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."saved_file_provenance" ADD CONSTRAINT "saved_file_provenance_saved_file_binding_fk" FOREIGN KEY ("organization_id","saved_file_id","owner_id") REFERENCES "app"."saved_files"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."saved_file_provenance" ADD CONSTRAINT "saved_file_provenance_author_fk" FOREIGN KEY ("organization_id","author_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."saved_file_provenance" ADD CONSTRAINT "saved_file_provenance_editor_fk" FOREIGN KEY ("organization_id","editor_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."saved_folders" ADD CONSTRAINT "saved_folders_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."saved_folders" ADD CONSTRAINT "saved_folders_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_origins" ADD CONSTRAINT "transfer_origins_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."transfer_origins" ADD CONSTRAINT "transfer_origins_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_origins" ADD CONSTRAINT "transfer_origins_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_receipts" ADD CONSTRAINT "transfer_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."transfer_receipts" ADD CONSTRAINT "transfer_receipts_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_receipts" ADD CONSTRAINT "transfer_receipts_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_receipts" ADD CONSTRAINT "transfer_receipts_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "app"."bot_tasks"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_receipts" ADD CONSTRAINT "transfer_receipts_recipient_fk" FOREIGN KEY ("organization_id","recipient_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_receipts" ADD CONSTRAINT "transfer_receipts_target_agent_fk" FOREIGN KEY ("organization_id","target_agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_receipts" ADD CONSTRAINT "transfer_receipts_destination_fk" FOREIGN KEY ("organization_id","destination_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."transfer_receipts" ADD CONSTRAINT "transfer_receipts_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE RESTRICT;
--> statement-breakpoint
-- Preserve a complete Bots-off decision at the same subject and scope. A partial set remains custom.
WITH disabled AS (
  SELECT organization_id,scope_unit_id,subject_kind,subject_id
  FROM app.permission_rules
  WHERE effect='deny' AND tool IS NULL AND path_prefix IS NULL
    AND permission IN ('bot.read','bot.create_personal','bot.configure','bot.internet','bot.tool.use',
      'connector.connect','vault.use','automation.create','automation.webhook','agent.message')
  GROUP BY organization_id,scope_unit_id,subject_kind,subject_id
  HAVING count(DISTINCT permission)=10
), inserted AS (
INSERT INTO app.permission_rules (organization_id,scope_unit_id,subject_kind,subject_id,permission,effect)
SELECT d.organization_id,d.scope_unit_id,d.subject_kind,d.subject_id,grain.permission,'deny'
FROM disabled d CROSS JOIN (VALUES ('bot.delegate_propose'),('bot.delegate_create'),('bot.delegate_configure')) AS grain(permission)
WHERE NOT EXISTS (
  SELECT FROM app.permission_rules r
  WHERE r.organization_id=d.organization_id AND r.scope_unit_id IS NOT DISTINCT FROM d.scope_unit_id
    AND r.subject_kind=d.subject_kind AND r.subject_id IS NOT DISTINCT FROM d.subject_id
    AND r.permission=grain.permission AND r.effect='deny' AND r.tool IS NULL AND r.path_prefix IS NULL
)
RETURNING *
)
-- Only rows inserted here are attributable to the old module switch. Existing direct denies keep their provenance.
INSERT INTO app.audit_events (organization_id,actor_kind,resource_type,resource_id,action,result,metadata)
SELECT organization_id,'system','permission_rule',id::text,'permission_rule.created','success',
  jsonb_build_object('module','bots','via','module_access_backfill','rule',jsonb_build_object(
    'id',id,'scopeUnitId',scope_unit_id,'subjectKind',subject_kind,'subjectId',subject_id,
    'permission',permission,'effect',effect,'tool',tool,'pathPrefix',path_prefix,
    'createdBy',created_by,'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
FROM inserted;
--> statement-breakpoint
CREATE TABLE "app"."adaptive_nominations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requester_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"installation_id" uuid NOT NULL,
	"record_id" integer NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "adaptive_nominations_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "adaptive_nominations_period_ck" CHECK (record_id>0 and (ended_at is null or ended_at>=created_at))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "adaptive_nominations_current_uq" ON "app"."adaptive_nominations" ("organization_id","requester_id","agent_id") WHERE ended_at is null;--> statement-breakpoint
CREATE INDEX "adaptive_nominations_pending_idx" ON "app"."adaptive_nominations" ("organization_id","created_at") WHERE ended_at is null;--> statement-breakpoint
ALTER TABLE "app"."adaptive_nominations" ADD CONSTRAINT "adaptive_nominations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."adaptive_nominations" ADD CONSTRAINT "adaptive_nominations_requester_fk" FOREIGN KEY ("organization_id","requester_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_nominations" ADD CONSTRAINT "adaptive_nominations_actor_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "app"."adaptive_nominations" ADD CONSTRAINT "adaptive_nominations_server_fk" FOREIGN KEY ("organization_id","installation_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" ADD COLUMN "retired_review_digest" text;--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" ADD CONSTRAINT "adaptive_predictions_retired_uq" UNIQUE("organization_id","retired_review_digest");--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" ADD CONSTRAINT "adaptive_predictions_review_ck" CHECK ((retired_review_digest is null or (approval_id is null and mode='manual' and eligible and retired_review_digest ~ '^[0-9a-f]{64}$')));--> statement-breakpoint
ALTER TABLE "app"."adaptive_predictions" DROP CONSTRAINT "adaptive_predictions_origin_ck", ADD CONSTRAINT "adaptive_predictions_origin_ck" CHECK ((mode='manual')=(approval_id is not null or retired_review_digest is not null) and (not eligible or mode='manual') and reason ~ '^[a-z_]{1,40}$');
--> statement-breakpoint
ALTER TABLE "app"."transfer_origins" ADD COLUMN "links" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."transfer_origins" ADD CONSTRAINT "transfer_origins_links_ck" CHECK (jsonb_typeof(links)='array' and jsonb_array_length(links)<=8);
--> statement-breakpoint
ALTER TABLE "app"."file_share_edits" ADD COLUMN "saved_file_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."file_share_edits" ADD COLUMN "expected_generation" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."file_share_edits" DROP CONSTRAINT "file_share_edits_term_ck", ADD CONSTRAINT "file_share_edits_term_ck" CHECK (owner_id<>editor_id and expected_generation>0 and expected_version>0 and bytes>=0 and expires_at>created_at and expires_at<=created_at+interval '5 minutes'
 and num_nonnulls(committed_at,deleted_at)<=1 and (committed_at is null or committed_at<expires_at));
--> statement-breakpoint
ALTER TABLE "app"."message_file_refs" ADD COLUMN "shared_item_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."message_file_refs" ADD COLUMN "shared_generation" integer;--> statement-breakpoint
ALTER TABLE "app"."message_file_refs" ADD COLUMN "shared_version" integer;--> statement-breakpoint
ALTER TABLE "app"."message_file_refs" ADD CONSTRAINT "message_file_refs_shared_check" CHECK (case when "root"='shared' then
     "shared_item_id" is not null and "shared_generation" is not null and "shared_generation">0
     and "shared_version" is not null and "shared_version">0 and "name"='Shared file'
     else "shared_item_id" is null and "shared_generation" is null and "shared_version" is null end);--> statement-breakpoint
ALTER TABLE "app"."message_file_refs" DROP CONSTRAINT "message_file_refs_root_check", ADD CONSTRAINT "message_file_refs_root_check" CHECK ("root" in ('memory','sandbox','attachment','saved','shared'));--> statement-breakpoint
ALTER TABLE "app"."message_file_refs" DROP CONSTRAINT "message_file_refs_locator_check", ADD CONSTRAINT "message_file_refs_locator_check" CHECK (("root" = 'shared' and "memory_file_id" is null and "memory_scope_id" is null
          and "path" is null and "agent_id" is null and "attachment_id" is null and "saved_file_id" is null)
        or ("root" = 'memory' and "memory_file_id" is not null and "memory_scope_id" is not null
          and "path" is not null and "agent_id" is null and "attachment_id" is null and "saved_file_id" is null)
        or ("root" = 'sandbox' and "agent_id" is not null and "path" is not null and "memory_file_id" is null
          and "memory_scope_id" is null and "attachment_id" is null and "saved_file_id" is null)
        or ("root" = 'attachment' and "attachment_id" is not null and "memory_file_id" is null
          and "memory_scope_id" is null and "agent_id" is null and "path" is null and "saved_file_id" is null)
        or ("root" = 'saved' and "saved_file_id" is not null and "attachment_id" is not null
          and "memory_file_id" is null and "memory_scope_id" is null and "agent_id" is null and "path" is null));
--> statement-breakpoint
ALTER TABLE "app"."public_file_policies" ADD COLUMN "site_digest" text;--> statement-breakpoint
ALTER TABLE "app"."public_file_policies" ADD CONSTRAINT "public_file_policies_site_ck" CHECK (site_digest is null or site_digest ~ '^[0-9a-f]{64}$');
