-- Phase 34 security review, follow-up of finding 1 (ADR-0145 §8). A group's subject is set by any of its members, so
-- it is never the member's own name for the chat (this corrects the comment of 20270122090000, which said a subject
-- comes from the member's side; that migration's body is unchanged). A new subject still replaces the shown name, and
-- the name stored before it is kept here until the member sends to the group with the change shown on the card
-- (`name_changed`) or the subject changes back. The API stores only names that pass `storedName` (no number, no
-- address). Existing rows start with NULL: nothing to backfill.
-- Rollback (as ocw_migrator): ALTER TABLE app.messaging_personal_chats DROP COLUMN previous_name;
ALTER TABLE "app"."messaging_personal_chats" ADD COLUMN "previous_name" text;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_chats" ADD CONSTRAINT "messaging_personal_chat_previous_name_check" CHECK ("previous_name" is null or char_length("previous_name") between 1 and 100);
