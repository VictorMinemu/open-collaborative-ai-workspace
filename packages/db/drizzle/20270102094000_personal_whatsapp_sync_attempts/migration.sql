ALTER TABLE "app"."messaging_personal" ADD COLUMN "sync_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal" ADD COLUMN "sync_failures" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal" ADD CONSTRAINT "messaging_personal_sync_failures_check" CHECK ("sync_failures" between 0 and 100);