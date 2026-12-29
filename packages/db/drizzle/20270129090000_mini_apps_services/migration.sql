CREATE TABLE "app"."app_service_grants" (
	"organization_id" uuid,
	"app_id" uuid,
	"user_id" uuid,
	"server_id" uuid,
	"account_id" uuid NOT NULL,
	"tools" text[] NOT NULL,
	"author_ids" uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_service_grants_pkey" PRIMARY KEY("organization_id","app_id","user_id","server_id"),
	CONSTRAINT "app_service_grants_tools_ck" CHECK (cardinality("tools") between 1 and 20)
);
--> statement-breakpoint
ALTER TABLE "app"."app_versions" ADD COLUMN "services" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."app_service_grants" ADD CONSTRAINT "app_service_grants_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_service_grants" ADD CONSTRAINT "app_service_grants_app_fk" FOREIGN KEY ("organization_id","app_id") REFERENCES "app"."apps"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_service_grants" ADD CONSTRAINT "app_service_grants_user_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_service_grants" ADD CONSTRAINT "app_service_grants_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_service_grants" ADD CONSTRAINT "app_service_grants_account_fk" FOREIGN KEY ("organization_id","account_id") REFERENCES "app"."connector_accounts"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."app_versions" ADD CONSTRAINT "app_versions_services_ck" CHECK (jsonb_typeof("services")='array' and jsonb_array_length("services")<=5 and octet_length("services"::text)<=32768);