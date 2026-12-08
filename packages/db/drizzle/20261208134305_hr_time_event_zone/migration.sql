-- 07.20 review ME-07: every clock event keeps the zone its `local_date` and local times were read in, so a later change
-- of the person's (or the organization's) zone never reinterprets a recorded day. Rows recorded before this migration
-- take the zone in force now (the person's, else the organization's HR zone, else UTC): the best evidence there is.
ALTER TABLE "app"."hr_time_events" ADD COLUMN "time_zone" text;--> statement-breakpoint
ALTER TABLE "app"."hr_time_events" ADD CONSTRAINT "hr_time_events_time_zone_ck" CHECK ("time_zone" is null or char_length("time_zone") between 1 and 64);--> statement-breakpoint
UPDATE app.hr_time_events e
   SET time_zone = coalesce(p.time_zone, s.time_zone, 'UTC')
  FROM app.hr_people p
  LEFT JOIN app.hr_settings s ON s.organization_id = p.organization_id
 WHERE p.organization_id = e.organization_id AND p.id = e.person_id AND e.time_zone IS NULL;
