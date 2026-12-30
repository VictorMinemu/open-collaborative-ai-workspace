-- ADR-0190: a personal chat keeps its newest message key, sealed and without text, so a chat allowed later can ask the
-- phone for its older messages; and voice notes, stickers and other items without text are kept by kind. Additive.
-- Rollback (as ocw_migrator): delete the anchor secrets (kind messaging_credential referenced by anchor_id), DROP the
-- anchor_fk constraint and the anchor_id column, delete rows of kind audio/sticker/other and restore the previous
-- messaging_personal_message_check; and delete this migration's row.
ALTER TABLE "app"."messaging_personal_chats" ADD COLUMN "anchor_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_chats" ADD CONSTRAINT "messaging_personal_chats_anchor_fk" FOREIGN KEY ("organization_id","anchor_id") REFERENCES "app"."secrets"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_personal_messages" DROP CONSTRAINT "messaging_personal_message_check", ADD CONSTRAINT "messaging_personal_message_check" CHECK ("provider_key" ~ '^[0-9a-f]{64}$' and "kind" in ('text','photo','video','file','audio','sticker','other')
        and "source" in ('live','offline','history')
        and ("body" is null or char_length("body") <= 4096)
        and ("sender_name" is null or char_length("sender_name") between 1 and 80)
        and ("sender_handle" is null or "sender_handle" ~ '^[0-9a-f]{64}$')
        and ("revoked_at" is null or ("body" is null and "sender_name" is null)));