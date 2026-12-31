-- ADR-0189: a WhatsApp draft made while sending was off turns sending on when the owner approves it. Additive.
-- Rollback (as ocw_migrator): ALTER TABLE app.messaging_personal_drafts DROP COLUMN enable_send; and delete this
-- migration's row.
ALTER TABLE "app"."messaging_personal_drafts" ADD COLUMN "enable_send" boolean DEFAULT false NOT NULL;