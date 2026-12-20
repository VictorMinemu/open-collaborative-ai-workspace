CREATE TABLE "app"."local_folder_grants" (
	"organization_id" uuid,
	"owner_user_id" uuid NOT NULL,
	"folder_id" uuid,
	"origin_device_id" uuid NOT NULL,
	"agent_id" uuid,
	"rights" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "local_folder_grants_pkey" PRIMARY KEY("organization_id","folder_id","agent_id"),
	CONSTRAINT "lf_grant_rights_ck" CHECK (array_ndims(rights)=1 and cardinality(rights) between 1 and 4 and rights <@ array['list','read','search','write']::text[] and array_position(rights,null) is null)
);
--> statement-breakpoint
CREATE TABLE "app"."local_folder_leases" (
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"folder_id" uuid NOT NULL,
	"origin_device_id" uuid NOT NULL,
	"preparation_id" uuid PRIMARY KEY,
	"generation" integer NOT NULL,
	"service_device_id" uuid NOT NULL,
	"service_owner_id" uuid NOT NULL,
	"start_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"runtime" text NOT NULL,
	"model" text NOT NULL,
	"baseline" text NOT NULL,
	"audience_hash" text,
	"intent" jsonb,
	"phase" text DEFAULT 'preparing' NOT NULL,
	"disposition" text DEFAULT 'waiting' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"frozen_at" timestamp with time zone,
	"dispatched_at" timestamp with time zone,
	"stage_id" uuid,
	"session_id" uuid,
	"last_contact_at" timestamp with time zone,
	"stop_id" uuid,
	"stop_reason" text,
	"closing_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"handoff_id" uuid,
	"discarded_by" uuid,
	"release_id" uuid,
	"released_at" timestamp with time zone,
	"origin_released_at" timestamp with time zone,
	CONSTRAINT "lf_lease_generation_uq" UNIQUE("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation"),
	CONSTRAINT "lf_lease_start_uq" UNIQUE("organization_id","owner_user_id","start_id"),
	CONSTRAINT "lf_lease_sequence_uq" UNIQUE("organization_id","folder_id","generation"),
	CONSTRAINT "lf_lease_session_uq" UNIQUE("organization_id","session_id"),
	CONSTRAINT "lf_lease_identity_ck" CHECK (generation>0 and revision>0 and service_device_id<>origin_device_id and baseline ~ '^[0-9a-f]{64}$' and runtime in ('claude-code','codex') and char_length(model) between 1 and 256 and octet_length(coalesce(intent::text,''))<=32768),
	CONSTRAINT "lf_lease_phase_ck" CHECK (phase in ('preparing','staged','executing','closing','stopped','released') and disposition in ('waiting','pending','empty','applied','discarded','expired') and (phase='released')=(released_at is not null) and (released_at is null)=(release_id is null) and (phase<>'executing' or session_id is not null) and (phase not in ('preparing','staged') or session_id is null) and (phase not in ('staged','executing') or (stage_id is not null and dispatched_at is not null and frozen_at is not null)) and (phase not in ('closing','stopped') or stop_id is not null) and (phase<>'stopped' or stopped_at is not null) and (discarded_by is null or discarded_by=owner_user_id) and (released_at is null or (dispatched_at is null and session_id is null and disposition='discarded') or (stop_id is not null and stopped_at is not null and (handoff_id is not null or discarded_by is not null))))
);
--> statement-breakpoint
CREATE TABLE "app"."local_folder_operations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"folder_id" uuid NOT NULL,
	"origin_device_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"nonce" uuid NOT NULL,
	"action_hash" text NOT NULL,
	"kind" text NOT NULL,
	"approval_id" uuid,
	"approval_hash" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"body" jsonb,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "lf_operation_nonce_uq" UNIQUE("organization_id","nonce"),
	CONSTRAINT "lf_operation_ck" CHECK (revision>=1 and kind in ('read','write','review') and state in ('queued','claimed','committing','finished','cancelled') and action_hash ~ '^[0-9a-f]{64}$' and (approval_hash is null or approval_hash ~ '^[0-9a-f]{64}$') and (kind='read' or (approval_id is not null and approval_hash is not null)) and octet_length(coalesce(body::text,''))<=262144 and octet_length(coalesce(result::text,''))<=524288)
);
--> statement-breakpoint
CREATE TABLE "app"."local_folder_projects" (
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"folder_id" uuid NOT NULL,
	"origin_device_id" uuid NOT NULL,
	"preparation_id" uuid PRIMARY KEY,
	"generation" integer NOT NULL,
	"service_device_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "lf_project_uq" UNIQUE("organization_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "app"."local_folder_receipts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"folder_id" uuid NOT NULL,
	"origin_device_id" uuid NOT NULL,
	"preparation_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"service_device_id" uuid NOT NULL,
	"session_id" uuid,
	"kind" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"stop_id" uuid,
	"digest" text NOT NULL,
	"outcomes" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lf_receipt_operation_uq" UNIQUE("organization_id","operation_id","kind"),
	CONSTRAINT "lf_receipt_ck" CHECK (kind in ('frozen','staged','stopped','handoff','discard','released','applied','cleanup') and (kind not in ('stopped','handoff') or stop_id is not null) and digest ~ '^[0-9a-f]{64}$' and octet_length(coalesce(outcomes::text,''))<=524288)
);
--> statement-breakpoint
CREATE TABLE "app"."local_folder_results" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"folder_id" uuid NOT NULL,
	"origin_device_id" uuid NOT NULL,
	"preparation_id" uuid NOT NULL CONSTRAINT "lf_result_uq" UNIQUE,
	"generation" integer NOT NULL,
	"service_device_id" uuid NOT NULL,
	"handoff_id" uuid NOT NULL,
	"object_id" uuid,
	"sha256" text,
	"manifest_sha256" text,
	"bytes" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	CONSTRAINT "lf_handoff_uq" UNIQUE("organization_id","handoff_id"),
	CONSTRAINT "lf_result_ck" CHECK (bytes between 0 and 25165824 and (bytes=0 and object_id is null and sha256 is null and manifest_sha256 is null or bytes>0 and object_id is not null and sha256 is not null and sha256 ~ '^[0-9a-f]{64}$' and manifest_sha256 is not null and manifest_sha256 ~ '^[0-9a-f]{64}$'))
);
--> statement-breakpoint
CREATE TABLE "app"."local_folder_transfers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"folder_id" uuid NOT NULL,
	"origin_device_id" uuid NOT NULL,
	"preparation_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"service_device_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"operation_id" uuid NOT NULL,
	"object_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"direction" text NOT NULL,
	"bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"manifest_sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	CONSTRAINT "lf_transfer_operation_uq" UNIQUE("organization_id","operation_id"),
	CONSTRAINT "lf_transfer_ck" CHECK (revision>=1 and bytes between 1 and 25165824 and sha256 ~ '^[0-9a-f]{64}$' and manifest_sha256 ~ '^[0-9a-f]{64}$' and direction in ('upload','download') and purpose in ('snapshot','result') and (completed_at is null or claimed_at is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."local_folders" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"alias" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"nonce" uuid NOT NULL,
	"confirmed_revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "lf_root_uq" UNIQUE("organization_id","owner_user_id","id","device_id"),
	CONSTRAINT "lf_nonce_uq" UNIQUE("organization_id","nonce"),
	CONSTRAINT "lf_revision_ck" CHECK (revision >= 1 and confirmed_revision between 0 and revision),
	CONSTRAINT "lf_alias_ck" CHECK (char_length(alias) between 1 and 64 and alias=btrim(alias) and position('/' in alias)=0 and position(chr(92) in alias)=0 and alias !~ '[[:cntrl:]]')
);
--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "folder_capabilities" jsonb;--> statement-breakpoint
ALTER TABLE "app"."projects" ADD COLUMN "folder_preparation_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "folder_preparation_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turn_folder_uq" UNIQUE("organization_id","agent_id","user_id","event_id");--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_org_owner_id_uq" UNIQUE("organization_id","owner_user_id","id");--> statement-breakpoint
ALTER TABLE "app"."projects" ADD CONSTRAINT "project_folder_uq" UNIQUE("organization_id","id","device_id","folder_preparation_id");--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "session_folder_uq" UNIQUE("organization_id","id","device_id","created_by","folder_preparation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lf_lease_active_uq" ON "app"."local_folder_leases" ("organization_id","folder_id") WHERE released_at is null;--> statement-breakpoint
CREATE INDEX "lf_lease_service_idx" ON "app"."local_folder_leases" ("organization_id","service_device_id","phase");--> statement-breakpoint
CREATE UNIQUE INDEX "lf_write_approval_uq" ON "app"."local_folder_operations" ("organization_id","approval_id") WHERE kind='write';--> statement-breakpoint
CREATE INDEX "lf_operation_pending_idx" ON "app"."local_folder_operations" ("organization_id","origin_device_id","state","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "lf_receipt_proof_uq" ON "app"."local_folder_receipts" ("organization_id","preparation_id","kind") WHERE kind in ('stopped','handoff','released','discard','staged','frozen');--> statement-breakpoint
CREATE INDEX "lf_result_expiry_idx" ON "app"."local_folder_results" ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "lf_transfer_live_uq" ON "app"."local_folder_transfers" ("organization_id","preparation_id","purpose","direction") WHERE superseded_at is null and completed_at is null and purged_at is null;--> statement-breakpoint
CREATE INDEX "lf_transfer_expiry_idx" ON "app"."local_folder_transfers" ("organization_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "project_folder_reserved_uq" ON "app"."projects" ("folder_preparation_id") WHERE folder_preparation_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "session_folder_reserved_uq" ON "app"."work_sessions" ("folder_preparation_id") WHERE folder_preparation_id is not null;--> statement-breakpoint
ALTER TABLE "app"."local_folder_grants" ADD CONSTRAINT "local_folder_grants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_grants" ADD CONSTRAINT "lf_grant_root_fk" FOREIGN KEY ("organization_id","owner_user_id","folder_id","origin_device_id") REFERENCES "app"."local_folders"("organization_id","owner_user_id","id","device_id");--> statement-breakpoint
ALTER TABLE "app"."local_folder_grants" ADD CONSTRAINT "lf_grant_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_leases" ADD CONSTRAINT "local_folder_leases_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_leases" ADD CONSTRAINT "lf_lease_root_fk" FOREIGN KEY ("organization_id","owner_user_id","folder_id","origin_device_id") REFERENCES "app"."local_folders"("organization_id","owner_user_id","id","device_id");--> statement-breakpoint
ALTER TABLE "app"."local_folder_leases" ADD CONSTRAINT "lf_lease_service_fk" FOREIGN KEY ("organization_id","service_owner_id","service_device_id") REFERENCES "app"."devices"("organization_id","owner_user_id","id");--> statement-breakpoint
ALTER TABLE "app"."local_folder_leases" ADD CONSTRAINT "lf_lease_session_fk" FOREIGN KEY ("organization_id","session_id","service_device_id","owner_user_id","preparation_id") REFERENCES "app"."work_sessions"("organization_id","id","device_id","created_by","folder_preparation_id");--> statement-breakpoint
ALTER TABLE "app"."local_folder_operations" ADD CONSTRAINT "local_folder_operations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_operations" ADD CONSTRAINT "lf_operation_root_fk" FOREIGN KEY ("organization_id","owner_user_id","folder_id","origin_device_id") REFERENCES "app"."local_folders"("organization_id","owner_user_id","id","device_id");--> statement-breakpoint
ALTER TABLE "app"."local_folder_operations" ADD CONSTRAINT "lf_operation_bot_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_operations" ADD CONSTRAINT "lf_operation_turn_fk" FOREIGN KEY ("organization_id","agent_id","owner_user_id","event_id") REFERENCES "app"."agent_turns"("organization_id","agent_id","user_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_operations" ADD CONSTRAINT "lf_operation_approval_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_requests"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_projects" ADD CONSTRAINT "local_folder_projects_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_projects" ADD CONSTRAINT "lf_project_generation_fk" FOREIGN KEY ("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation") REFERENCES "app"."local_folder_leases"("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation");--> statement-breakpoint
ALTER TABLE "app"."local_folder_projects" ADD CONSTRAINT "lf_reserved_project_fk" FOREIGN KEY ("organization_id","project_id","service_device_id","preparation_id") REFERENCES "app"."projects"("organization_id","id","device_id","folder_preparation_id");--> statement-breakpoint
ALTER TABLE "app"."local_folder_receipts" ADD CONSTRAINT "local_folder_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_receipts" ADD CONSTRAINT "lf_receipt_generation_fk" FOREIGN KEY ("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation") REFERENCES "app"."local_folder_leases"("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation");--> statement-breakpoint
ALTER TABLE "app"."local_folder_results" ADD CONSTRAINT "local_folder_results_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_results" ADD CONSTRAINT "lf_result_generation_fk" FOREIGN KEY ("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation") REFERENCES "app"."local_folder_leases"("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation");--> statement-breakpoint
ALTER TABLE "app"."local_folder_transfers" ADD CONSTRAINT "local_folder_transfers_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folder_transfers" ADD CONSTRAINT "lf_transfer_generation_fk" FOREIGN KEY ("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation") REFERENCES "app"."local_folder_leases"("organization_id","owner_user_id","folder_id","origin_device_id","service_device_id","preparation_id","generation");--> statement-breakpoint
ALTER TABLE "app"."local_folders" ADD CONSTRAINT "local_folders_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."local_folders" ADD CONSTRAINT "lf_member_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."local_folders" ADD CONSTRAINT "lf_owner_device_fk" FOREIGN KEY ("organization_id","owner_user_id","device_id") REFERENCES "app"."devices"("organization_id","owner_user_id","id");