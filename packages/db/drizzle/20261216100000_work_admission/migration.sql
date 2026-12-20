CREATE TABLE "app"."work_host_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"key_generation" integer NOT NULL,
	"project_id" uuid NOT NULL,
	"team_unit_id" uuid,
	"runtime" text NOT NULL,
	"max_mode" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "host_grant_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "host_grant_mode_ck" CHECK ("max_mode" in ('default','acceptEdits','plan','auto','fullAccess')),
	CONSTRAINT "host_grant_scope_ck" CHECK (key_generation > 0 and revision > 0 and runtime in ('claude-code','codex'))
);
--> statement-breakpoint
CREATE TABLE "app"."work_session_admissions" (
	"organization_id" uuid,
	"session_id" uuid DEFAULT uuidv7(),
	"id" uuid DEFAULT uuidv7() NOT NULL,
	"requester_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"key_generation" integer NOT NULL,
	"project_id" uuid NOT NULL,
	"runtime" text NOT NULL,
	"permission_mode" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"operation_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"first_prompt_id" uuid,
	"intent" jsonb,
	"state" text DEFAULT 'pending' NOT NULL,
	"grant_id" uuid,
	"grant_revision" integer,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"activated_session_id" uuid,
	"expires_at" timestamp with time zone DEFAULT statement_timestamp() + interval '24 hours' NOT NULL,
	"created_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	CONSTRAINT "work_session_admissions_pkey" PRIMARY KEY("organization_id","session_id"),
	CONSTRAINT "admission_request_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "admission_operation_uq" UNIQUE("organization_id","requester_id","operation_id"),
	CONSTRAINT "admission_mode_ck" CHECK ("permission_mode" in ('default','acceptEdits','plan','auto','fullAccess')),
	CONSTRAINT "admission_scope_ck" CHECK (version=1 and revision>0 and key_generation>0 and runtime in ('claude-code','codex')
      and owner_user_id <> requester_id and fingerprint ~ '^[0-9a-f]{64}$'
      and expires_at <= created_at + interval '24 hours'),
	CONSTRAINT "admission_state_ck" CHECK (state in ('pending','accepted','promoting','activated','rejected','withdrawn','expired','failed')
      and (state='activated') = (activated_session_id is not null)
      and (activated_session_id is null or activated_session_id=session_id)
      and (grant_id is null)=(grant_revision is null) and (grant_revision is null or grant_revision>0)
      and (state='pending')=(decided_at is null)
      and (state<>'pending' or (decided_by is null and grant_id is null))
      and (state not in ('accepted','promoting','activated','rejected') or decided_by is not distinct from owner_user_id)
      and (state<>'withdrawn' or decided_by is not distinct from requester_id)),
	CONSTRAINT "admission_intent_ck" CHECK ((state in ('pending','accepted','promoting'))=(intent is not null)
      and (intent is null or (jsonb_typeof(intent)='object' and octet_length(intent::text)<=393216
        and ((intent ? 'prompt')=(first_prompt_id is not null)))))
);
--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "offline_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "host_grant_project_live_uq" ON "app"."work_host_grants" ("organization_id","device_id","owner_user_id","key_generation","project_id","runtime") WHERE revoked_at is null and team_unit_id is null;--> statement-breakpoint
CREATE UNIQUE INDEX "host_grant_team_live_uq" ON "app"."work_host_grants" ("organization_id","device_id","owner_user_id","key_generation","project_id","team_unit_id","runtime") WHERE revoked_at is null and team_unit_id is not null;--> statement-breakpoint
CREATE INDEX "admission_pending_host_idx" ON "app"."work_session_admissions" ("organization_id","owner_user_id","expires_at","id") WHERE state='pending';--> statement-breakpoint
CREATE INDEX "admission_grant_idx" ON "app"."work_session_admissions" ("organization_id","grant_id") WHERE grant_id is not null;--> statement-breakpoint
ALTER TABLE "app"."work_host_grants" ADD CONSTRAINT "work_host_grants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_host_grants" ADD CONSTRAINT "host_grant_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_host_grants" ADD CONSTRAINT "host_grant_repo_fk" FOREIGN KEY ("organization_id","project_id","device_id") REFERENCES "app"."projects"("organization_id","id","device_id");--> statement-breakpoint
ALTER TABLE "app"."work_host_grants" ADD CONSTRAINT "host_grant_team_fk" FOREIGN KEY ("organization_id","team_unit_id") REFERENCES "app"."org_units"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD CONSTRAINT "work_session_admissions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD CONSTRAINT "admission_requester_fk" FOREIGN KEY ("organization_id","requester_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD CONSTRAINT "admission_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD CONSTRAINT "admission_decider_fk" FOREIGN KEY ("organization_id","decided_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD CONSTRAINT "admission_repo_fk" FOREIGN KEY ("organization_id","project_id","device_id") REFERENCES "app"."projects"("organization_id","id","device_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD CONSTRAINT "admission_grant_fk" FOREIGN KEY ("organization_id","grant_id") REFERENCES "app"."work_host_grants"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_session_admissions" ADD CONSTRAINT "admission_activation_fk" FOREIGN KEY ("organization_id","activated_session_id") REFERENCES "app"."work_sessions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_sessions" ADD CONSTRAINT "work_sessions_activated_ck" CHECK (status <> 'draft');