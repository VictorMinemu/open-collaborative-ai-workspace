-- Phase 07.13.1.1.5 (D-02, D-03, D-05; ADR-0052): voice dictation storage. `app.dictation_settings` holds each
-- organization's dictation engine, model, default language (Spanish), the per-member daily minutes cap and, per cloud
-- engine, where its key comes from (a `SecretReference` to a sealed `app.secrets` row, or the key in Settings › Models;
-- never plaintext). `app.dictation_user_preferences` holds a member's own dictation language.
-- `app.dictation_usage_records` holds one immutable record per transcription (length of the audio, engine, metered;
-- never text or audio).
-- Additive only: three new tables; no drop, no rename, no rewrite, no data update, so N-1 code keeps working (it never
-- reads them).
-- RLS: the generic tenant loop, the owner-only policy (`personal_owner_only` on the member's language) and the
-- append-only grants (usage records) are applied by post-migrate.sql.
-- Chained after 20261202162741_work_zone_user_preferences (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): DROP TABLE app.dictation_usage_records, app.dictation_user_preferences,
-- app.dictation_settings; (their policies go with them), then DELETE FROM app.secrets WHERE kind = 'provider_api_key'
-- AND name IN ('Groq dictation key', 'OpenAI dictation key'); (the keys sealed for dictation), then delete this
-- migration's row from drizzle.__drizzle_migrations.
CREATE TABLE "app"."dictation_settings" (
	"organization_id" uuid PRIMARY KEY,
	"engine" text,
	"model" text,
	"default_language" text DEFAULT 'es' NOT NULL,
	"daily_minutes_cap" integer DEFAULT 60 NOT NULL,
	"groq_key_source" text DEFAULT 'own' NOT NULL,
	"openai_key_source" text DEFAULT 'own' NOT NULL,
	"groq_secret_ref" jsonb,
	"openai_secret_ref" jsonb,
	"groq_key_hint" text,
	"openai_key_hint" text,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dictation_settings_engine_ck" CHECK ("engine" in ('groq','openai','self_hosted')),
	CONSTRAINT "dictation_settings_language_ck" CHECK ("default_language" ~ '^[a-z]{2}$'),
	CONSTRAINT "dictation_settings_cap_ck" CHECK ("daily_minutes_cap" between 1 and 1440),
	CONSTRAINT "dictation_settings_groq_source_ck" CHECK ("groq_key_source" in ('own','models')),
	CONSTRAINT "dictation_settings_openai_source_ck" CHECK ("openai_key_source" in ('own','models'))
);
--> statement-breakpoint
CREATE TABLE "app"."dictation_usage_records" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"engine" text NOT NULL,
	"model" text NOT NULL,
	"audio_ms" integer NOT NULL,
	"metered" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dictation_usage_records_engine_ck" CHECK ("engine" in ('groq','openai','self_hosted')),
	CONSTRAINT "dictation_usage_records_audio_ms_ck" CHECK ("audio_ms" > 0)
);
--> statement-breakpoint
CREATE TABLE "app"."dictation_user_preferences" (
	"organization_id" uuid,
	"user_id" uuid,
	"language" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dictation_user_preferences_pkey" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "dictation_user_preferences_language_ck" CHECK ("language" ~ '^[a-z]{2}$' or "language" = 'auto')
);
--> statement-breakpoint
CREATE INDEX "dictation_usage_records_user_time_idx" ON "app"."dictation_usage_records" ("organization_id","user_id","created_at");--> statement-breakpoint
ALTER TABLE "app"."dictation_settings" ADD CONSTRAINT "dictation_settings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."dictation_usage_records" ADD CONSTRAINT "dictation_usage_records_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."dictation_user_preferences" ADD CONSTRAINT "dictation_user_preferences_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;