CREATE TABLE "app"."connection_providers" (
	"organization_id" uuid,
	"provider" text,
	"secret_id" uuid NOT NULL,
	"status" text NOT NULL,
	"tested_at" timestamp with time zone NOT NULL,
	"set_by" uuid NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connection_providers_pkey" PRIMARY KEY("organization_id","provider"),
	CONSTRAINT "connection_providers_provider_ck" CHECK ("provider" = 'composio'),
	CONSTRAINT "connection_providers_status_ck" CHECK ("status" in ('on','needs_key'))
);
--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ADD COLUMN "provider_external_id" text;--> statement-breakpoint
ALTER TABLE "app"."mcp_servers" ADD COLUMN "connection_provider" text;--> statement-breakpoint
ALTER TABLE "app"."mcp_servers" ADD COLUMN "provider_toolkit" text;--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ALTER COLUMN "aad_form" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_provider_external_uq" ON "app"."connector_accounts" ("organization_id","provider_external_id") WHERE provider_external_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_servers_provider_uq" ON "app"."mcp_servers" ("organization_id","connection_provider","provider_toolkit") WHERE connection_provider is not null;--> statement-breakpoint
ALTER TABLE "app"."connection_providers" ADD CONSTRAINT "connection_providers_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connection_providers" ADD CONSTRAINT "connection_providers_secret_fk" FOREIGN KEY ("organization_id","secret_id") REFERENCES "app"."secrets"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" ADD CONSTRAINT "connector_accounts_provider_ck" CHECK (case when "method" = 'provider'
        then "secret_id" is null and "aad_form" is null
          and coalesce("provider_external_id" ~ '^[A-Za-z0-9_-]{1,128}$', false)
        else "provider_external_id" is null and "aad_form" is not null end);--> statement-breakpoint
ALTER TABLE "app"."mcp_servers" ADD CONSTRAINT "mcp_servers_provider_ck" CHECK (case when "auth_mode" = 'provider_hosted'
        then coalesce("connection_provider" = 'composio' and "provider_toolkit" ~ '^[a-z0-9_]{1,64}$', false)
        else "connection_provider" is null and "provider_toolkit" is null end);--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" DROP CONSTRAINT "connector_accounts_method_ck", ADD CONSTRAINT "connector_accounts_method_ck" CHECK ("method" in ('oauth','secret','client_credentials','provider'));--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" DROP CONSTRAINT "connector_accounts_custody_coherence_ck", ADD CONSTRAINT "connector_accounts_custody_coherence_ck" CHECK (coalesce(
        ("custody" = 'member' and "audience_kind" = 'owner' and "owner_user_id" is not null
          and "agent_id" is null and ("method" = 'provider'
            or ("aad_form" in (1,2) and "method" in ('oauth','secret'))))
        or ("custody" = 'bot' and "audience_kind" = 'bot' and "agent_id" is not null
          and "owner_user_id" is null and "aad_form" = 5 and "method" in ('oauth','secret'))
        or ("custody" = 'org' and "audience_kind" in ('company','units','people') and "owner_user_id" is null
          and "agent_id" is null and (
            ("aad_form" in (3,4) and "method" in ('oauth','client_credentials'))
            or ("aad_form" = 4 and "method" = 'secret'))),
        false));--> statement-breakpoint
ALTER TABLE "app"."mcp_servers" DROP CONSTRAINT "mcp_servers_auth_mode_check", ADD CONSTRAINT "mcp_servers_auth_mode_check" CHECK ("auth_mode" in ('provider_hosted','org_secret','per_member_oauth','per_member_secret','org_oauth','org_client_credentials','inventory_public'));--> statement-breakpoint
ALTER TABLE "app"."secrets" DROP CONSTRAINT "secrets_kind_check", ADD CONSTRAINT "secrets_kind_check" CHECK ("kind" in ('connection_provider_key','provider_api_key','mcp_credential','user_model_credential','connector_credential','vault_item','browser_session','webhook_secret','pool_token','approval_push','messaging_credential','messaging_address','signin_profile','native_push','session_artifact_key'));