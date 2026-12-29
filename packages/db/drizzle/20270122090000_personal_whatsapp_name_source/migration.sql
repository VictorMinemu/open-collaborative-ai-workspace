-- Phase 34 security review, finding 1 (ADR-0145 §7, §8): where a personal chat's name came from. `contact` is the
-- member's own name for the contact and `subject` a group's subject, both from the member's side; `push` is the name
-- the other person chose for themselves (a push name, a username). The API never lets a push name replace a stored
-- name, and a `whatsapp.send` card to a chat named by a push name (or by an unknown source) warns the owner.
-- Names stored before this column keep a NULL source, which the card treats like a push name, except group names:
-- a group is named only from its history subject (a group first seen live has no name), so those are `subject`.
-- Rollback (as ocw_migrator): ALTER TABLE app.messaging_personal_chats DROP COLUMN name_source;
ALTER TABLE "app"."messaging_personal_chats" ADD COLUMN "name_source" text;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_chats" ADD CONSTRAINT "messaging_personal_chat_name_source_check" CHECK ("name_source" is null or "name_source" in ('contact', 'subject', 'push'));--> statement-breakpoint
UPDATE "app"."messaging_personal_chats" SET "name_source" = 'subject' WHERE "is_group" AND "name" IS NOT NULL;
