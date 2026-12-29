ALTER TABLE "app"."person_preferences" ADD COLUMN "tour_state" text;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD COLUMN "tour_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_tour_state_check" CHECK ("tour_state" is null or "tour_state" in ('done', 'skipped'));--> statement-breakpoint
ALTER TABLE "app"."person_preferences" ADD CONSTRAINT "person_preferences_tour_pair_check" CHECK (("tour_state" is null) = ("tour_at" is null));