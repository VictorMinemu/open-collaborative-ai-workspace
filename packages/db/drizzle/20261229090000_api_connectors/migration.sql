CREATE TABLE "app"."api_connector_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"definition_sha256" text NOT NULL,
	"scan" jsonb DEFAULT '[]' NOT NULL,
	"origin" text NOT NULL,
	"outside_content" boolean DEFAULT false NOT NULL,
	"source" jsonb,
	"author_user_id" uuid NOT NULL,
	"author_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_connector_versions_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "api_connector_versions_server_id_uq" UNIQUE("organization_id","server_id","id"),
	CONSTRAINT "api_connector_versions_hash_uq" UNIQUE("server_id","definition_sha256"),
	CONSTRAINT "api_connector_versions_seq_uq" UNIQUE("server_id","seq"),
	CONSTRAINT "api_connector_versions_hash_ck" CHECK ("definition_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "api_connector_versions_definition_ck" CHECK (octet_length("definition"::text)<=65536),
	CONSTRAINT "api_connector_versions_origin_ck" CHECK ("origin" in ('agent','import','editor')),
	CONSTRAINT "api_connector_versions_seq_ck" CHECK ("seq">0)
);
--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ADD COLUMN "api_version_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."api_connector_versions" ADD CONSTRAINT "api_connector_versions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."api_connector_versions" ADD CONSTRAINT "api_connector_versions_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ADD CONSTRAINT "connector_accounts_api_version_fk" FOREIGN KEY ("organization_id","server_id","api_version_id") REFERENCES "app"."api_connector_versions"("organization_id","server_id","id");--> statement-breakpoint
ALTER TABLE "app"."mcp_servers" ADD CONSTRAINT "mcp_servers_api_ck" CHECK ("transport" <> 'http-api' or (
      "url" is not null and "headers" = '[]'::jsonb and "sandbox_server" is null
      and "auth_mode" in ('per_member_oauth','per_member_secret','org_oauth','org_client_credentials')
    ));--> statement-breakpoint
ALTER TABLE "app"."mcp_servers" DROP CONSTRAINT "mcp_servers_transport_check", ADD CONSTRAINT "mcp_servers_transport_check" CHECK ("transport" in ('streamable-http','sse','sandboxed-stdio','http-api'));