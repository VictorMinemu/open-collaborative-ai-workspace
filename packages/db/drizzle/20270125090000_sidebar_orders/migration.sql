CREATE TABLE "app"."sidebar_orders" (
	"organization_id" uuid,
	"user_id" uuid,
	"key" text,
	"items" text[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sidebar_orders_pkey" PRIMARY KEY("organization_id","user_id","key"),
	CONSTRAINT "sidebar_orders_key_ck" CHECK ("key" ~ '^wz:(sections|personal|(unit|project|repo|session):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
	CONSTRAINT "sidebar_orders_items_ck" CHECK (cardinality("items") between 1 and 500 and array_position("items", null) is null and array_to_string("items", ',') ~ '^(personal|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(,(personal|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))*$')
);
--> statement-breakpoint
ALTER TABLE "app"."sidebar_orders" ADD CONSTRAINT "sidebar_orders_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;