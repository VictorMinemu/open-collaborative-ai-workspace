-- ADR-0202: a member's own switch to send a WhatsApp when they ask for it in their chat, without a card. Off by
-- default; only meaningful while allow_send. Additive.
-- Rollback (as ocw_migrator): ALTER TABLE app.messaging_personal DROP COLUMN send_by_words, DROP COLUMN
-- send_by_words_at; and delete this migration's row.
ALTER TABLE "app"."messaging_personal" ADD COLUMN "send_by_words" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal" ADD COLUMN "send_by_words_at" timestamp with time zone;
