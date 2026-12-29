CREATE TABLE "app"."app_files" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"uploader_id" uuid NOT NULL,
	"row_id" uuid,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"size" integer NOT NULL,
	"sha256" text,
	"image" boolean DEFAULT false NOT NULL,
	"width" integer,
	"height" integer,
	"ready_at" timestamp with time zone,
	"loose_at" timestamp with time zone DEFAULT now(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_files_ck" CHECK (char_length("name") between 1 and 255 and char_length("type") between 3 and 127 and "size" between 1 and 26214400 and ("row_id" is null)=("loose_at" is not null) and ("row_id" is null or "ready_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."app_share_requests" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"requested_by" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"role" text NOT NULL,
	"agent_id" uuid,
	"event_id" uuid,
	"conversation_id" uuid,
	"approval_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "app_share_requests_ck" CHECK ("target_kind" in ('person','team','organization') and "role" in ('view','use','edit') and ("target_kind"<>'organization' or ("target_id"="organization_id" and "role"<>'edit')) and ("agent_id" is null)=("event_id" is null) and ("agent_id" is null)=("conversation_id" is null) and ("agent_id" is not null or "target_kind"='organization'))
);
--> statement-breakpoint
ALTER TABLE "app"."app_usage" ADD COLUMN "file_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "app_files_row_idx" ON "app"."app_files" ("organization_id","app_id","row_id");--> statement-breakpoint
CREATE INDEX "app_files_loose_idx" ON "app"."app_files" ("loose_at") WHERE loose_at is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "app_share_requests_approval_uq" ON "app"."app_share_requests" ("approval_id");--> statement-breakpoint
CREATE UNIQUE INDEX "app_share_requests_open_uq" ON "app"."app_share_requests" ("organization_id","app_id") WHERE closed_at is null and agent_id is null;--> statement-breakpoint
CREATE INDEX "app_share_requests_event_idx" ON "app"."app_share_requests" ("organization_id","event_id");--> statement-breakpoint
ALTER TABLE "app"."app_files" ADD CONSTRAINT "app_files_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_files" ADD CONSTRAINT "app_files_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_files" ADD CONSTRAINT "app_files_uploader_fk" FOREIGN KEY ("organization_id","uploader_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."app_share_requests" ADD CONSTRAINT "app_share_requests_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_share_requests" ADD CONSTRAINT "app_share_requests_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_share_requests" ADD CONSTRAINT "app_share_requests_owner_fk" FOREIGN KEY ("organization_id","requested_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."app_usage" ADD CONSTRAINT "app_usage_files_ck" CHECK ("file_bytes" between 0 and 2147483648);