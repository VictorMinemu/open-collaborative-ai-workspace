CREATE TABLE "app"."work_prompt_operations" (
	"organization_id" uuid,
	"user_id" uuid,
	"actor_kind" text,
	"actor_id" uuid,
	"operation_id" uuid,
	"verb" text NOT NULL,
	"target_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"work_session_id" uuid NOT NULL,
	"prompt_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_prompt_operations_pk" PRIMARY KEY("organization_id","user_id","actor_kind","actor_id","operation_id"),
	CONSTRAINT "work_operation_actor_ck" CHECK ((actor_kind='user' and actor_id=user_id) or actor_kind='agent'),
	CONSTRAINT "work_operation_action_ck" CHECK (verb in ('submit','start','edit','cancel','move','reorder','priority','run_next','steer','interrupt') and fingerprint ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."work_prompt_revisions" (
	"organization_id" uuid,
	"work_session_id" uuid,
	"prompt_id" uuid,
	"version" integer,
	"queue_revision" integer NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"body" text NOT NULL,
	"priority" text NOT NULL,
	"position" integer NOT NULL,
	"run_next" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_prompt_revisions_pk" PRIMARY KEY("organization_id","work_session_id","prompt_id","version"),
	CONSTRAINT "work_revision_ck" CHECK (version>=1 and queue_revision>=1 and priority in ('low','normal','high') and length(body) between 1 and 50000)
);
--> statement-breakpoint
CREATE TABLE "app"."work_session_allowances" (
	"organization_id" uuid,
	"work_session_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"device_generation" integer NOT NULL,
	"approval_id" uuid,
	"granted_by" uuid NOT NULL,
	"tool" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"retirement_command_id" uuid,
	CONSTRAINT "work_allowance_pk" PRIMARY KEY("organization_id","approval_id"),
	CONSTRAINT "work_allowance_revocation_ck" CHECK ((revoked_at is null and revoked_by is null and retirement_command_id is null) or (revoked_at is not null and retirement_command_id is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."work_session_retirements" (
	"organization_id" uuid,
	"work_session_id" uuid,
	"device_id" uuid,
	"device_generation" integer,
	"command_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "work_retirement_pk" PRIMARY KEY("organization_id","work_session_id","device_id","device_generation","command_id"),
	CONSTRAINT "work_retirement_command_uq" UNIQUE("organization_id","command_id"),
	CONSTRAINT "work_retirement_generation_ck" CHECK (device_generation>0)
);
--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD COLUMN "attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD COLUMN "device_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD COLUMN "device_generation" integer;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD COLUMN "tool" text;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD COLUMN "deadline" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD COLUMN "decision_command_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "origin_source" text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "client_kind" text;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "operation_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "execution_device_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "requested_mode" text;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "execution_mode" text;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "priority" text DEFAULT 'normal' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "run_next" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD COLUMN "origin_source" text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD COLUMN "client_kind" text;--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD COLUMN "origin_device_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "queue_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."device_commands" ADD CONSTRAINT "device_commands_scope_uq" UNIQUE("organization_id","work_session_id","device_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD CONSTRAINT "work_approval_identity_uq" UNIQUE("organization_id","work_session_id","device_id","device_generation","id");--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompt_session_id_uq" UNIQUE("organization_id","work_session_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_org_host_uq" UNIQUE("organization_id","id","device_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_approval_command_uq" ON "app"."work_approvals" ("organization_id","decision_command_id") WHERE decision_command_id is not null;--> statement-breakpoint
CREATE INDEX "work_approval_deadline_idx" ON "app"."work_approvals" ("organization_id","deadline","id") WHERE status='pending' and deadline is not null;--> statement-breakpoint
CREATE INDEX "work_operation_prompt_idx" ON "app"."work_prompt_operations" ("organization_id","work_session_id","prompt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_prompt_run_next_uq" ON "app"."work_prompts" ("organization_id","work_session_id") WHERE status='queued' and run_next;--> statement-breakpoint
CREATE INDEX "work_prompt_waiting_idx" ON "app"."work_prompts" ("organization_id","work_session_id","priority","position","created_at","id") WHERE status='queued';--> statement-breakpoint
CREATE INDEX "work_allowance_live_idx" ON "app"."work_session_allowances" ("organization_id","work_session_id","tool") WHERE revoked_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "work_retirement_pending_uq" ON "app"."work_session_retirements" ("organization_id","work_session_id","device_id","device_generation") WHERE confirmed_at is null;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD CONSTRAINT "work_approval_device_fk" FOREIGN KEY ("organization_id","work_session_id","device_id") REFERENCES "app"."work_sessions"("organization_id","id","device_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD CONSTRAINT "work_approval_command_fk" FOREIGN KEY ("organization_id","work_session_id","device_id","decision_command_id") REFERENCES "app"."device_commands"("organization_id","work_session_id","device_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_prompt_operations" ADD CONSTRAINT "work_prompt_operations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_prompt_operations" ADD CONSTRAINT "work_operation_prompt_fk" FOREIGN KEY ("organization_id","work_session_id","prompt_id") REFERENCES "app"."work_prompts"("organization_id","work_session_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_prompt_operations" ADD CONSTRAINT "work_operation_requester_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_prompt_revisions" ADD CONSTRAINT "work_prompt_revisions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_prompt_revisions" ADD CONSTRAINT "work_revision_prompt_fk" FOREIGN KEY ("organization_id","work_session_id","prompt_id") REFERENCES "app"."work_prompts"("organization_id","work_session_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_prompt_revisions" ADD CONSTRAINT "work_revision_actor_fk" FOREIGN KEY ("organization_id","actor_user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompt_execution_fk" FOREIGN KEY ("organization_id","work_session_id","execution_device_id") REFERENCES "app"."work_sessions"("organization_id","id","device_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompt_origin_fk" FOREIGN KEY ("organization_id","origin_device_id") REFERENCES "app"."devices"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD CONSTRAINT "admission_prompt_origin_fk" FOREIGN KEY ("organization_id","origin_device_id") REFERENCES "app"."devices"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_session_allowances" ADD CONSTRAINT "work_session_allowances_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_allowances" ADD CONSTRAINT "work_allowance_source_fk" FOREIGN KEY ("organization_id","work_session_id","device_id","device_generation","approval_id") REFERENCES "app"."work_approvals"("organization_id","work_session_id","device_id","device_generation","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_allowances" ADD CONSTRAINT "work_allowance_actor_fk" FOREIGN KEY ("organization_id","granted_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_allowances" ADD CONSTRAINT "work_allowance_revoker_fk" FOREIGN KEY ("organization_id","revoked_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_allowances" ADD CONSTRAINT "work_allowance_retirement_fk" FOREIGN KEY ("organization_id","work_session_id","device_id","device_generation","retirement_command_id") REFERENCES "app"."work_session_retirements"("organization_id","work_session_id","device_id","device_generation","command_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_retirements" ADD CONSTRAINT "work_session_retirements_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_retirements" ADD CONSTRAINT "work_retirement_host_fk" FOREIGN KEY ("organization_id","work_session_id","device_id") REFERENCES "app"."work_sessions"("organization_id","id","device_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_retirements" ADD CONSTRAINT "work_retirement_command_fk" FOREIGN KEY ("organization_id","work_session_id","device_id","command_id") REFERENCES "app"."device_commands"("organization_id","work_session_id","device_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD CONSTRAINT "work_approval_attempt_ck" CHECK ((attempt_id is null and device_id is null and device_generation is null and tool is null and deadline is null and decision_command_id is null)
      or (attempt_id is not null and prompt_id is not null and device_id is not null and device_generation is not null and device_generation>0 and tool is not null and length(tool) between 1 and 512 and deadline is not null));--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompt_version_ck" CHECK (version >= 1);--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompt_priority_ck" CHECK (priority in ('low','normal','high'));--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompt_delivery_ck" CHECK ((requested_mode is null or requested_mode in ('queue','steer','interrupt')) and (execution_mode is null or execution_mode in ('queue','steer','interrupt')));--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompt_identity_ck" CHECK ((operation_id is null and origin_source='unknown' and client_kind is null and execution_device_id is null and requested_mode is null)
      or (operation_id is not null and requested_mode is not null and execution_device_id is not null and client_kind is not null
      and ((origin_source='verified_device' and client_kind='desktop' and origin_device_id is not null)
       or (origin_device_id is null and ((origin_source='unpaired' and client_kind='desktop') or
         (origin_source in ('web','mobile','agent','system') and client_kind=origin_source))))));--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_queue_revision_ck" CHECK (queue_revision >= 1);