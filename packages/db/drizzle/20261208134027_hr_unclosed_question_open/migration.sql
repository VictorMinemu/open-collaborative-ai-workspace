-- 07.20 review LO-02: one OPEN unclosed-day question per person and day, so a day answered and then opened again by a
-- correction (its clock-out voided) is asked about again. Questions only close once their day derives closed.
DROP INDEX "app"."hr_questions_unclosed_day_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "hr_questions_unclosed_day_uq" ON "app"."hr_questions" ("organization_id","person_id","day") WHERE kind = 'unclosed_day' and status = 'open';