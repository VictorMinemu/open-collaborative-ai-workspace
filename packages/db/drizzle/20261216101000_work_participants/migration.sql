CREATE TABLE "app"."work_session_participants" (
	"organization_id" uuid,
	"work_session_id" uuid,
	"principal_kind" text,
	"principal_id" uuid,
	"member_id" uuid GENERATED ALWAYS AS (case when principal_kind = 'user' then principal_id end) STORED,
	"agent_id" uuid GENERATED ALWAYS AS (case when principal_kind = 'agent' then principal_id end) STORED,
	"template" text NOT NULL,
	"revision" integer,
	"assigned_by" uuid NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "work_participant_pk" PRIMARY KEY("organization_id","work_session_id","principal_kind","principal_id","revision"),
	CONSTRAINT "work_participant_subject_ck" CHECK (principal_kind in ('user', 'agent')),
	CONSTRAINT "work_participant_template_ck" CHECK (template in ('owner', 'collaborator', 'reviewer', 'viewer')),
	CONSTRAINT "work_participant_history_ck" CHECK (revision > 0 and (retired_at is null or retired_at >= assigned_at))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "work_participant_current_uq" ON "app"."work_session_participants" ("organization_id","work_session_id","principal_kind","principal_id") WHERE retired_at is null;--> statement-breakpoint
CREATE INDEX "work_participant_subject_idx" ON "app"."work_session_participants" ("organization_id","principal_kind","principal_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_participants" ADD CONSTRAINT "work_session_participants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_participants" ADD CONSTRAINT "work_participant_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_session_participants" ADD CONSTRAINT "work_participant_member_fk" FOREIGN KEY ("organization_id","member_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_participants" ADD CONSTRAINT "work_participant_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_session_participants" ADD CONSTRAINT "work_participant_assigner_fk" FOREIGN KEY ("organization_id","assigned_by") REFERENCES "app"."org_members"("organization_id","user_id");