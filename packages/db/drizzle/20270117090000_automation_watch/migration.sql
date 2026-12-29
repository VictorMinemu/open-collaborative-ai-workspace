-- ADR-0157: watches. An automation may carry watch settings, and remembers what it already told its owner. Additive:
-- every existing automation and proposal keeps null and runs as before.
CREATE TABLE "app"."automation_watch_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"automation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"key_hash" text NOT NULL,
	"status_hash" text,
	"held_title" text,
	"held_reason" text,
	"told_run_id" uuid,
	"told_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_watch_items_key_uq" UNIQUE("automation_id","kind","key_hash"),
	CONSTRAINT "automation_watch_items_hash_ck" CHECK (key_hash ~ '^[0-9a-f]{64}$' and (status_hash is null or status_hash ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "automation_watch_items_state_ck" CHECK (kind in ('item','service','alert','summary') and (told_at is null)=(told_run_id is null) and
 (kind='item' or status_hash is null) and
 ((told_at is null and kind in ('item','service') and num_nonnulls(held_title,held_reason)=2 and char_length(held_title) between 1 and 160 and char_length(held_reason) between 1 and 300)
 or (told_at is not null and held_title is null and held_reason is null)))
);
--> statement-breakpoint
ALTER TABLE "app"."automation_watch_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "watch" jsonb;--> statement-breakpoint
ALTER TABLE "app"."automations" ADD COLUMN "watch" jsonb;--> statement-breakpoint
CREATE INDEX "automation_watch_items_told_idx" ON "app"."automation_watch_items" ("automation_id","told_at");--> statement-breakpoint
ALTER TABLE "app"."automation_watch_items" ADD CONSTRAINT "automation_watch_items_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_watch_items" ADD CONSTRAINT "automation_watch_items_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_watch_items" ADD CONSTRAINT "automation_watch_items_personal_fk" FOREIGN KEY ("organization_id","agent_id","user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_watch_items" ADD CONSTRAINT "automation_watch_items_automation_fk" FOREIGN KEY ("organization_id","automation_id","agent_id","user_id") REFERENCES "app"."automations"("organization_id","id","agent_id","run_as_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_watch_check" CHECK ("watch" is null or (jsonb_typeof("watch") = 'object' and "action_kind" = 'agent_turn'
          and "schedule_kind" = 'cron' and "target_kind" = 'dm'));--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_watch_check" CHECK ("watch" is null or (jsonb_typeof("watch") = 'object' and "action_kind" = 'agent_turn'
          and "trigger_kind" = 'schedule' and "schedule_kind" = 'cron' and "target_kind" = 'dm'
          and "dm_delivery" = 'new_chat'));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."automation_watch_items" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_personal" ON "app"."automation_watch_items" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (true) WITH CHECK (exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));