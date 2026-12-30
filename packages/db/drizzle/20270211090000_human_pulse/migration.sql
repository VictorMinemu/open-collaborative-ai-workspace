-- ADR-0198 (37-01): a Pulse like a person. The company's switch (off everywhere), one row per person that keeps their
-- decision whatever agents they have, and one row per wake. Additive.
-- `pulse_enrollments.stopped_at` tells two causes of a switched-off row apart. Its owner's stop is audited as
-- `background.pulse_disable` with the version it wrote; `app.suspend_background` (lost access, disabled agent) raises
-- the version, writes last_result 'interrupted' and is not audited against the row. No other code switches one off, and
-- none is created off. Only the first is a no.
-- Rollback (as ocw_migrator): DROP TABLE app.pulse_wakes, app.pulse_people; drop the functions app.claim_pulse_looks,
-- app.pulse_candidates and app.pulse_actor, the columns pulse_enrollments.stopped_at and bot_policies.pulse_enabled, put
-- back the previous app.suspend_background, and delete this migration's row.
CREATE TABLE "app"."pulse_people" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid,
	"state" text NOT NULL,
	"decided_by" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"plan" jsonb NOT NULL,
	"conversation_id" uuid,
	"look_at" timestamp with time zone,
	"wake_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_people_person_uq" UNIQUE("organization_id","user_id"),
	CONSTRAINT "pulse_people_id_uq" UNIQUE("organization_id","user_id","id"),
	CONSTRAINT "pulse_people_state_ck" CHECK (version>0 and decided_by in ('default','person') and case state
 when 'off' then decided_by='person' and look_at is null and wake_at is null
 when 'waiting' then agent_id is not null and look_at is not null
 when 'on' then agent_id is not null and look_at is not null
 else false end),
	CONSTRAINT "pulse_people_plan_ck" CHECK (jsonb_typeof(plan)='object' and plan ?& array['days','start','end','timeZone','messagesPerDay','wakesPerDay']
 and (plan->>'messagesPerDay')::int between 1 and 10 and (plan->>'wakesPerDay')::int between 1 and 12)
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_people" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."pulse_wakes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"pulse_id" uuid NOT NULL,
	"cause" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"day" date NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "pulse_wakes_state_ck" CHECK (cause in ('introduction','planned','news') and state in ('queued','running','done','failed','cancelled')
 and ((state in ('done','failed','cancelled'))=(finished_at is not null)) and (reason is null or reason ~ '^[a-z_]{1,40}$'))
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."bot_policies" ADD COLUMN "pulse_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ADD COLUMN "stopped_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "pulse_people_look_idx" ON "app"."pulse_people" ("look_at","id") WHERE look_at is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "pulse_wakes_open_uq" ON "app"."pulse_wakes" ("organization_id","user_id") WHERE state in ('queued','running');--> statement-breakpoint
CREATE INDEX "pulse_wakes_day_idx" ON "app"."pulse_wakes" ("organization_id","user_id","day");--> statement-breakpoint
ALTER TABLE "app"."pulse_people" ADD CONSTRAINT "pulse_people_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_people" ADD CONSTRAINT "pulse_people_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ADD CONSTRAINT "pulse_wakes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ADD CONSTRAINT "pulse_wakes_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ADD CONSTRAINT "pulse_wakes_personal_fk" FOREIGN KEY ("organization_id","agent_id","user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_wakes" ADD CONSTRAINT "pulse_wakes_person_fk" FOREIGN KEY ("organization_id","user_id","pulse_id") REFERENCES "app"."pulse_people"("organization_id","user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ADD CONSTRAINT "pulse_enrollments_stopped_ck" CHECK (not enabled or stopped_at is null);--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_people" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "pulse_people_agent" ON "app"."pulse_people" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (true) WITH CHECK (agent_id is null or exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_wakes" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_personal" ON "app"."pulse_wakes" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (true) WITH CHECK (exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));--> statement-breakpoint
UPDATE app.pulse_enrollments e SET stopped_at = now()
WHERE NOT e.enabled AND (
  e.last_result IS DISTINCT FROM 'interrupted'
  OR EXISTS (
    SELECT FROM app.audit_events a
    WHERE a.organization_id = e.organization_id AND a.action = 'background.pulse_disable' AND a.result = 'success'
      AND a.resource_id = e.id::text AND a.metadata->>'version' = e.version::text));
