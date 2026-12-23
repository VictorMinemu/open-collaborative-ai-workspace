CREATE TABLE "app"."api_connector_drafts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid,
	"event_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"connect_request_id" uuid,
	"server_id" uuid,
	"base_version_id" uuid,
	"payload" jsonb NOT NULL,
	"draft_sha256" text NOT NULL,
	"scan" jsonb DEFAULT '[]' NOT NULL,
	"source" jsonb NOT NULL,
	"outside_content" boolean NOT NULL,
	"state" text DEFAULT 'staged' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "api_connector_drafts_size_ck" CHECK (octet_length("payload"::text)<=65536),
	CONSTRAINT "api_connector_drafts_hash_ck" CHECK ("draft_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "api_connector_drafts_state_ck" CHECK ("state" in ('staged','saved','superseded','expired')),
	CONSTRAINT "api_connector_drafts_target_ck" CHECK (("server_id" is null) = ("base_version_id" is null))
);
--> statement-breakpoint
ALTER TABLE "app"."connect_requests" ADD CONSTRAINT "connect_requests_org_id_uq" UNIQUE("organization_id","id");--> statement-breakpoint
CREATE INDEX "api_connector_drafts_owner_idx" ON "app"."api_connector_drafts" ("organization_id","owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX "api_connector_drafts_event_idx" ON "app"."api_connector_drafts" ("organization_id","event_id");--> statement-breakpoint
ALTER TABLE "app"."api_connector_drafts" ADD CONSTRAINT "api_connector_drafts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."api_connector_drafts" ADD CONSTRAINT "api_connector_drafts_request_fk" FOREIGN KEY ("organization_id","connect_request_id") REFERENCES "app"."connect_requests"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."api_connector_drafts" ADD CONSTRAINT "api_connector_drafts_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."api_connector_drafts" ADD CONSTRAINT "api_connector_drafts_version_fk" FOREIGN KEY ("organization_id","server_id","base_version_id") REFERENCES "app"."api_connector_versions"("organization_id","server_id","id");--> statement-breakpoint
ALTER TABLE "app"."api_connector_drafts" ADD CONSTRAINT "api_connector_drafts_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE SET NULL ("agent_id");