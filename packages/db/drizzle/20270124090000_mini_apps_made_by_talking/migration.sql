CREATE TABLE "app"."app_collections" (
	"organization_id" uuid,
	"app_id" uuid,
	"key" text,
	"sees" text NOT NULL,
	"changes" text NOT NULL,
	"adds" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "app_collections_pkey" PRIMARY KEY("organization_id","app_id","key"),
	CONSTRAINT "app_collections_ck" CHECK ("key" ~ '^[a-z][a-z0-9_]{0,39}$' and "sees" in ('everyone','author_and_editors','author') and "changes" in ('everyone','author_and_editors','author','editors') and "adds" in ('everyone','editors'))
);
--> statement-breakpoint
CREATE TABLE "app"."app_rows" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"collection" text NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"author_id" uuid NOT NULL,
	"agent_id" uuid,
	"values" jsonb NOT NULL,
	"bytes" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "app_rows_ck" CHECK ("version">0 and "bytes" between 2 and 65536 and jsonb_typeof("values")='object')
);
--> statement-breakpoint
CREATE TABLE "app"."app_shares" (
	"organization_id" uuid,
	"app_id" uuid,
	"target_kind" text,
	"target_id" uuid,
	"role" text NOT NULL,
	"granted_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_shares_pkey" PRIMARY KEY("organization_id","app_id","target_kind","target_id"),
	CONSTRAINT "app_shares_ck" CHECK ("target_kind" in ('person','team','organization') and "role" in ('view','use','edit') and ("target_kind"<>'organization' or ("target_id"="organization_id" and "role"<>'edit')))
);
--> statement-breakpoint
CREATE TABLE "app"."app_usage" (
	"organization_id" uuid,
	"app_id" uuid,
	"rows" integer DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "app_usage_pkey" PRIMARY KEY("organization_id","app_id"),
	CONSTRAINT "app_usage_ck" CHECK ("rows" between 0 and 50000 and "bytes" between 0 and 268435456)
);
--> statement-breakpoint
CREATE TABLE "app"."app_versions" (
	"organization_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"number" integer NOT NULL,
	"author_id" uuid NOT NULL,
	"made_by" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"collections" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_versions_number_uq" UNIQUE("organization_id","app_id","number"),
	CONSTRAINT "app_versions_size_ck" CHECK ("number">0 and octet_length("source") between 1 and 524288 and char_length("note")<=300 and jsonb_typeof("collections")='array' and jsonb_array_length("collections")<=20),
	CONSTRAINT "app_versions_made_by_ck" CHECK ("made_by" in ('person','agent','work_zone'))
);
--> statement-breakpoint
CREATE TABLE "app"."apps" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"icon" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"version_id" uuid,
	"problems" jsonb DEFAULT '[]' NOT NULL,
	"outside_source" boolean DEFAULT false NOT NULL,
	"outside_data" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "apps_org_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "apps_text_ck" CHECK (char_length("name") between 1 and 60 and char_length("icon") between 1 and 16 and char_length("description")<=300),
	CONSTRAINT "apps_problems_ck" CHECK (jsonb_typeof("problems")='array' and jsonb_array_length("problems")<=10 and octet_length("problems"::text)<=16384)
);
--> statement-breakpoint
CREATE INDEX "app_rows_page_idx" ON "app"."app_rows" ("organization_id","app_id","collection","created_at","id");--> statement-breakpoint
CREATE INDEX "app_rows_changed_idx" ON "app"."app_rows" ("organization_id","app_id","collection","updated_at");--> statement-breakpoint
CREATE INDEX "app_rows_deleted_idx" ON "app"."app_rows" ("deleted_at") WHERE deleted_at is not null;--> statement-breakpoint
CREATE INDEX "app_shares_target_idx" ON "app"."app_shares" ("organization_id","target_kind","target_id");--> statement-breakpoint
CREATE INDEX "apps_owner_idx" ON "app"."apps" ("organization_id","owner_id");--> statement-breakpoint
ALTER TABLE "app"."app_collections" ADD CONSTRAINT "app_collections_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_collections" ADD CONSTRAINT "app_collections_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_rows" ADD CONSTRAINT "app_rows_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_rows" ADD CONSTRAINT "app_rows_collection_fk" FOREIGN KEY ("organization_id","app_id","collection") REFERENCES "app"."app_collections"("organization_id","app_id","key") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_rows" ADD CONSTRAINT "app_rows_author_fk" FOREIGN KEY ("organization_id","author_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."app_rows" ADD CONSTRAINT "app_rows_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."app_shares" ADD CONSTRAINT "app_shares_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_shares" ADD CONSTRAINT "app_shares_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_shares" ADD CONSTRAINT "app_shares_granted_by_fk" FOREIGN KEY ("organization_id","granted_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."app_usage" ADD CONSTRAINT "app_usage_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_usage" ADD CONSTRAINT "app_usage_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_versions" ADD CONSTRAINT "app_versions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_versions" ADD CONSTRAINT "app_versions_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_versions" ADD CONSTRAINT "app_versions_author_fk" FOREIGN KEY ("organization_id","author_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."apps" ADD CONSTRAINT "apps_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."apps" ADD CONSTRAINT "apps_owner_fk" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id");