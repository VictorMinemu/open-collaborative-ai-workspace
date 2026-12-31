-- ADR-0201 follow-up: how many incoming messages of a personal link could not be decrypted and were not told to its
-- owner yet (a count, never which chat), so the number survives an API restart. Additive; independent of every other
-- pending migration (any order). Rollback (as ocw_migrator): DROP the messaging_personal_undecrypted_check constraint
-- and the undecrypted_untold column; delete this migration's row.
ALTER TABLE "app"."messaging_personal" ADD COLUMN "undecrypted_untold" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."messaging_personal" ADD CONSTRAINT "messaging_personal_undecrypted_check" CHECK ("undecrypted_untold" between 0 and 1000000);
