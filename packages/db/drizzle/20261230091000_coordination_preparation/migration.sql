CREATE TABLE "app"."preparation_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"briefs" jsonb DEFAULT '[]' NOT NULL,
	CONSTRAINT "preparation_once" UNIQUE("organization_id","owner_user_id","request_id"),
	CONSTRAINT "preparation_window" CHECK (expires_at > started_at and expires_at <= started_at + interval '30 minutes'),
	CONSTRAINT "preparation_quota" CHECK (jsonb_typeof(briefs) = 'array' and jsonb_array_length(briefs) <= 3)
);
--> statement-breakpoint
ALTER TABLE "app"."preparation_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."coordination_drafts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"payload" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "coordination_draft_slot" UNIQUE("organization_id","owner_id")
);
--> statement-breakpoint
ALTER TABLE "app"."coordination_drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."coordination_source_proofs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"source_kind" text,
	"source_id" uuid,
	"source_version" text,
	"case_version" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_proof_once" UNIQUE("organization_id","user_id","case_id"),
	CONSTRAINT "source_proof_valid" CHECK (case_version>0 and version>0 and ((source_kind is null and source_id is null and source_version is null)
 or (source_kind is not null and source_kind in ('board','mail','webhook') and source_id is not null)))
);
--> statement-breakpoint
ALTER TABLE "app"."coordination_source_proofs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "preparation_current" ON "app"."preparation_grants" ("organization_id","owner_user_id") WHERE revoked_at is null;--> statement-breakpoint
ALTER TABLE "app"."preparation_grants" ADD CONSTRAINT "preparation_member_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."preparation_grants" ADD CONSTRAINT "preparation_agent_fk" FOREIGN KEY ("organization_id","agent_id","owner_user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."coordination_drafts" ADD CONSTRAINT "coordination_draft_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."coordination_source_proofs" ADD CONSTRAINT "coordination_source_proofs_case_id_coordination_cases_id_fkey" FOREIGN KEY ("case_id") REFERENCES "app"."coordination_cases"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."coordination_source_proofs" ADD CONSTRAINT "source_proof_agent_fk" FOREIGN KEY ("organization_id","agent_id","user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "preparation_owner" ON "app"."preparation_grants" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)
    and exists (select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));--> statement-breakpoint
CREATE POLICY "draft_owner" ON "app"."coordination_drafts" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (owner_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (owner_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "source_proof_owner" ON "app"."coordination_source_proofs" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists(
 select 1 from app.coordination_cases c where c.id=case_id
 and c.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and nullif(current_setting('app.user_id',true),'')::uuid in (c.sender_id,c.recipient_id))) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists(
 select 1 from app.coordination_cases c where c.id=case_id
 and c.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and nullif(current_setting('app.user_id',true),'')::uuid in (c.sender_id,c.recipient_id)) and exists (select 1 from app.agents a where
 a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));