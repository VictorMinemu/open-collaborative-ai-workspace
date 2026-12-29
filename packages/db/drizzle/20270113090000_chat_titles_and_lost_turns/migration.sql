ALTER TABLE "app"."agent_chats" ADD COLUMN "title_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."agent_chats" ADD COLUMN "title_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "lost_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "agent_chats_title_retry_idx" ON "app"."agent_chats" ("title_retry_at") WHERE title_retry_at is not null;--> statement-breakpoint
CREATE INDEX "agent_turns_open_idx" ON "app"."agent_turns" ("created_at") WHERE done_at is null and stopped_at is null and lost_at is null;--> statement-breakpoint
-- ADR-0156: chats named by rule while no model could be asked are asked about again. Which of the `auto` titles are
-- that is decided by the sweep (the title is still exactly the rule's answer), so a title a model gave is never redone.
UPDATE "app"."agent_chats"
   SET "title_retry_at" = now()
 WHERE "title_source" = 'auto' AND "last_activity_at" > now() - interval '90 days';--> statement-breakpoint
-- The agent's own DM (the first chat) always stays in the list: one archived before that rule comes back.
UPDATE "app"."agent_chats" SET "archived_at" = NULL WHERE "origin_kind" = 'dm' AND "archived_at" IS NOT NULL;
