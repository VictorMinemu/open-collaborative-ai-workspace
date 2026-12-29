CREATE TABLE "app"."sidebar_group_items" (
	"organization_id" uuid,
	"user_id" uuid,
	"conversation_id" uuid,
	"group_id" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sidebar_group_items_pkey" PRIMARY KEY("organization_id","user_id","conversation_id")
);
--> statement-breakpoint
CREATE TABLE "app"."sidebar_groups" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"area" text NOT NULL,
	"agent_id" uuid,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sidebar_groups_owner_uq" UNIQUE("organization_id","user_id","id"),
	CONSTRAINT "sidebar_groups_area_ck" CHECK ("area" in ('chats','agent')),
	CONSTRAINT "sidebar_groups_agent_ck" CHECK (("area" = 'agent') = ("agent_id" is not null)),
	CONSTRAINT "sidebar_groups_name_ck" CHECK (char_length("name") between 1 and 60)
);
--> statement-breakpoint
CREATE TABLE "app"."sidebar_sections" (
	"organization_id" uuid,
	"user_id" uuid,
	"key" text,
	"open" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sidebar_sections_pkey" PRIMARY KEY("organization_id","user_id","key"),
	CONSTRAINT "sidebar_sections_key_ck" CHECK ("key" ~ '^(wz:(needs|personal|settled|(unit|project|repo):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|chat:(org|ai|dms|more|unit:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|agent:(pinned|today|yesterday|week|older|archived)|group:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$')
);
--> statement-breakpoint
CREATE INDEX "sidebar_group_items_group_idx" ON "app"."sidebar_group_items" ("organization_id","user_id","group_id");--> statement-breakpoint
ALTER TABLE "app"."sidebar_group_items" ADD CONSTRAINT "sidebar_group_items_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."sidebar_group_items" ADD CONSTRAINT "sidebar_group_items_conversation_id_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "app"."conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."sidebar_group_items" ADD CONSTRAINT "sidebar_group_items_group_fk" FOREIGN KEY ("organization_id","user_id","group_id") REFERENCES "app"."sidebar_groups"("organization_id","user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."sidebar_groups" ADD CONSTRAINT "sidebar_groups_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."sidebar_groups" ADD CONSTRAINT "sidebar_groups_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "app"."agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."sidebar_sections" ADD CONSTRAINT "sidebar_sections_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;