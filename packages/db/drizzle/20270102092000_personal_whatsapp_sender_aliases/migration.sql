CREATE TABLE "app"."messaging_personal_aliases" (
	"organization_id" uuid,
	"link_id" uuid,
	"owner_user_id" uuid NOT NULL,
	"alias_handle" text,
	"canonical_handle" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_personal_aliases_pkey" PRIMARY KEY("organization_id","link_id","alias_handle"),
	CONSTRAINT "messaging_personal_alias_check" CHECK ("alias_handle" ~ '^[0-9a-f]{64}$' and "canonical_handle" ~ '^[0-9a-f]{64}$'
        and "alias_handle" <> "canonical_handle")
);
--> statement-breakpoint
CREATE INDEX "messaging_personal_messages_sender_idx" ON "app"."messaging_personal_messages" ("organization_id","link_id","sender_handle") WHERE sender_handle is not null;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_aliases" ADD CONSTRAINT "messaging_personal_aliases_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_aliases" ADD CONSTRAINT "messaging_personal_aliases_link_fk" FOREIGN KEY ("organization_id","link_id","owner_user_id") REFERENCES "app"."messaging_links"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_aliases" ADD CONSTRAINT "messaging_personal_aliases_owner_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;