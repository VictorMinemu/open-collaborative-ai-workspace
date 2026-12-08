-- 07.20 review HI-01: a person's own clock start (the person-local day their account was first linked), set only by
-- `app.hr_person_clock_start` (post-migrate). People already linked count from the day their record was created (the
-- organization's `clock_from` floors it anyway, and no organization counted the clock before this phase).
ALTER TABLE "app"."hr_people" ADD COLUMN "clock_start" date;--> statement-breakpoint
UPDATE app.hr_people SET clock_start = (created_at AT TIME ZONE 'UTC')::date WHERE user_id IS NOT NULL AND clock_start IS NULL;
