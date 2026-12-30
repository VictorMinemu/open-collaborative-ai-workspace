-- ADR-0187: what each provider of an organization listed at its last good check (a new table). Additive.
-- Rollback (as ocw_migrator): DROP TABLE app.provider_model_lists; and delete this migration's row. Models the check
-- turned on stay in app.model_providers.allowed_models: an administrator takes them out in Settings.
CREATE TABLE "app"."provider_model_lists" (
	"organization_id" uuid,
	"provider" text,
	"models" jsonb DEFAULT '[]' NOT NULL,
	"auto_add" boolean DEFAULT true NOT NULL,
	"last_ok_at" timestamp with time zone,
	"last_try_at" timestamp with time zone,
	"error" text,
	"request_id" uuid,
	CONSTRAINT "provider_model_lists_pkey" PRIMARY KEY("organization_id","provider"),
	CONSTRAINT "provider_model_lists_models_ck" CHECK (jsonb_typeof("models") = 'array')
);
--> statement-breakpoint
ALTER TABLE "app"."provider_model_lists" ADD CONSTRAINT "provider_model_lists_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;