-- ADR-0188: a sign-in card says when it ended without a proof that the person is in, or because the site refuses the
-- platform's browser. The steps of cards that wait are at most 15 minutes old and their shape changed: a card from before
-- goes on in the live view. Additive.
-- Rollback (as ocw_migrator): ALTER TABLE app.browser_signin_requests DROP COLUMN end_note; and delete this migration's row.
ALTER TABLE "app"."browser_signin_requests" ADD COLUMN "end_note" text;--> statement-breakpoint
ALTER TABLE "app"."browser_signin_requests" ADD CONSTRAINT "browser_signin_requests_end_note_check" CHECK ("end_note" is null or "end_note" in ('unconfirmed','blocked'));