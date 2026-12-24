CREATE TABLE "app"."coordination_cases" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"sender_id" uuid NOT NULL,
	"recipient_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"kind" text NOT NULL,
	"due_at" timestamp with time zone,
	"state" text NOT NULL,
	"events" jsonb DEFAULT '[]' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coordination_once" UNIQUE("organization_id","sender_id","request_id"),
	CONSTRAINT "different_participants" CHECK (sender_id <> recipient_id)
);
--> statement-breakpoint
ALTER TABLE "app"."coordination_cases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "coordination_sender_recent" ON "app"."coordination_cases" ("organization_id","sender_id","updated_at");--> statement-breakpoint
CREATE INDEX "coordination_recipient_recent" ON "app"."coordination_cases" ("organization_id","recipient_id","updated_at");--> statement-breakpoint
ALTER TABLE "app"."coordination_cases" ADD CONSTRAINT "coordination_sender_fk" FOREIGN KEY ("organization_id","sender_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."coordination_cases" ADD CONSTRAINT "coordination_recipient_fk" FOREIGN KEY ("organization_id","recipient_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE POLICY "case_participants" ON "app"."coordination_cases" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (nullif(current_setting('app.user_id',true),'')::uuid in (sender_id,recipient_id)
 and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (nullif(current_setting('app.user_id',true),'')::uuid in (sender_id,recipient_id)
 and exists(select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));