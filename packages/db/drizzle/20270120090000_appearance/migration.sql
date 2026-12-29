-- ADR-0163: how the app looks, for a person (six nullable columns) and for a company (one row per organization).
-- Additive: nothing is filled in, so everyone keeps the look they had. A rollback of the code ignores all of it.
CREATE TABLE "app"."organization_appearance" (
	"organization_id" uuid PRIMARY KEY,
	"theme" text,
	"accent" text,
	"font" text,
	"text_size" text,
	"chat_style" text,
	"clock" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_appearance_theme_ck" CHECK ("theme" in ('light','dark','system')),
	CONSTRAINT "organization_appearance_accent_ck" CHECK ("accent" ~ '^#[0-9a-f]{6}$'),
	CONSTRAINT "organization_appearance_font_ck" CHECK ("font" in ('geist','inter','atkinson','nunito','source_serif','system')),
	CONSTRAINT "organization_appearance_text_size_ck" CHECK ("text_size" in ('small','default','large','extra_large')),
	CONSTRAINT "organization_appearance_chat_style_ck" CHECK ("chat_style" in ('standard','column','column_bubbles','sides','sides_bubbles')),
	CONSTRAINT "organization_appearance_clock_ck" CHECK ("clock" in ('auto','h12','h24'))
);
--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD COLUMN "theme" text;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD COLUMN "accent" text;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD COLUMN "font" text;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD COLUMN "text_size" text;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD COLUMN "chat_style" text;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD COLUMN "clock" text;--> statement-breakpoint
ALTER TABLE "app"."organization_appearance" ADD CONSTRAINT "organization_appearance_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_theme_ck" CHECK ("theme" in ('light','dark','system'));--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_accent_ck" CHECK ("accent" ~ '^#[0-9a-f]{6}$');--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_font_ck" CHECK ("font" in ('geist','inter','atkinson','nunito','source_serif','system'));--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_text_size_ck" CHECK ("text_size" in ('small','default','large','extra_large'));--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_chat_style_ck" CHECK ("chat_style" in ('standard','column','column_bubbles','sides','sides_bubbles'));--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_clock_ck" CHECK ("clock" in ('auto','h12','h24'));