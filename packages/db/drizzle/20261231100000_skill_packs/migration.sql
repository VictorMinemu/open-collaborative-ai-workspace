CREATE TABLE "app"."skill_suggestion_dismissals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"skill_id" uuid,
	"pack_key" text,
	"dismissed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_suggestion_dismissals_one_check" CHECK (("skill_id" is null) <> ("pack_key" is null)),
	CONSTRAINT "skill_suggestion_dismissals_pack_check" CHECK ("pack_key" is null or "pack_key" ~ '^[a-z0-9][a-z0-9-]{0,63}$')
);
--> statement-breakpoint
ALTER TABLE "app"."skills" ADD COLUMN "catalog_key" text;--> statement-breakpoint
ALTER TABLE "app"."skills" ADD COLUMN "catalog_sha256" text;--> statement-breakpoint
ALTER TABLE "app"."skill_versions" ALTER COLUMN "author_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."skills" ALTER COLUMN "owner_user_id" DROP NOT NULL;--> statement-breakpoint
DROP INDEX "app"."skills_scoped_name_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "skills_scoped_name_uq" ON "app"."skills" ("organization_id","scope",coalesce("scope_unit_id", '00000000-0000-0000-0000-000000000000'::uuid),"name") WHERE scope <> 'personal' and catalog_key is null;--> statement-breakpoint
CREATE UNIQUE INDEX "skill_suggestion_dismissals_skill_uq" ON "app"."skill_suggestion_dismissals" ("organization_id","user_id","skill_id") WHERE skill_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "skill_suggestion_dismissals_pack_uq" ON "app"."skill_suggestion_dismissals" ("organization_id","user_id","pack_key") WHERE pack_key is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "skills_catalog_key_uq" ON "app"."skills" ("organization_id","catalog_key") WHERE catalog_key is not null;--> statement-breakpoint
ALTER TABLE "app"."skill_suggestion_dismissals" ADD CONSTRAINT "skill_suggestion_dismissals_NBQKO4vO6lHF_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_suggestion_dismissals" ADD CONSTRAINT "skill_suggestion_dismissals_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_versions" ADD CONSTRAINT "skill_versions_catalog_author_check" CHECK (("author_user_id" is null) = ("origin" = 'catalog'));--> statement-breakpoint
ALTER TABLE "app"."skills" ADD CONSTRAINT "skills_catalog_owner_check" CHECK (("owner_user_id" is null) = ("catalog_key" is not null));--> statement-breakpoint
ALTER TABLE "app"."skills" ADD CONSTRAINT "skills_catalog_scope_check" CHECK ("catalog_key" is null or ("scope" = 'org' and "scope_unit_id" is null));--> statement-breakpoint
ALTER TABLE "app"."skills" ADD CONSTRAINT "skills_catalog_sha_check" CHECK (("catalog_key" is null) = ("catalog_sha256" is null)
        and ("catalog_sha256" is null or "catalog_sha256" ~ '^[0-9a-f]{64}$'));--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr','question','profile','connector_offer','connector_setup','skill_draft','work_project','work_project_update','mini_app_draft','mini_app','connect','skill_suggestion'));--> statement-breakpoint
ALTER TABLE "app"."skill_versions" DROP CONSTRAINT "skill_versions_origin_check", ADD CONSTRAINT "skill_versions_origin_check" CHECK ("origin" in ('editor','agent','import','catalog'));