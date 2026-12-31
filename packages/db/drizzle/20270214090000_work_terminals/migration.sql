CREATE TABLE "app"."work_terminals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"work_session_id" uuid,
	"name" text NOT NULL,
	"state" text DEFAULT 'starting' NOT NULL,
	"exit_code" bigint,
	"busy" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_terminals_state_ck" CHECK ("state" in ('starting','running','exited')),
	CONSTRAINT "work_terminals_name_ck" CHECK (char_length("name") between 1 and 60)
);
--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "terminal_version" integer;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "terminal_available" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "terminal_opt_in" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."work_zone_policies" ADD COLUMN "allow_terminals" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "work_terminals_owner_idx" ON "app"."work_terminals" ("organization_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "work_terminals_device_idx" ON "app"."work_terminals" ("device_id");--> statement-breakpoint
ALTER TABLE "app"."work_terminals" ADD CONSTRAINT "work_terminals_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_terminals" ADD CONSTRAINT "work_terminals_device_id_devices_id_fkey" FOREIGN KEY ("device_id") REFERENCES "app"."devices"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_terminals" ADD CONSTRAINT "work_terminals_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "app"."projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_terminals" ADD CONSTRAINT "work_terminals_work_session_id_work_sessions_id_fkey" FOREIGN KEY ("work_session_id") REFERENCES "app"."work_sessions"("id") ON DELETE SET NULL;