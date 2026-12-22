DROP TABLE "app"."connector_bot_connections";--> statement-breakpoint
DROP TABLE "app"."connector_connections";--> statement-breakpoint
DROP TABLE "app"."connector_org_connections";--> statement-breakpoint
-- 07.40 (D-05): the clearing functions and the one-way mirror trigger functions of the dropped tables go with them.
DROP FUNCTION IF EXISTS "app"."clear_connector_connections"(uuid);--> statement-breakpoint
DROP FUNCTION IF EXISTS "app"."clear_connector_bot_connections"(uuid, uuid);--> statement-breakpoint
DROP FUNCTION IF EXISTS "app"."mirror_connector_connection"();--> statement-breakpoint
DROP FUNCTION IF EXISTS "app"."mirror_connector_org_connection"();--> statement-breakpoint
DROP FUNCTION IF EXISTS "app"."mirror_connector_bot_connection"();
