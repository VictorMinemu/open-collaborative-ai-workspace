-- Phase 07.20 (D-20 … D-35, D-42, PD-08, PD-11 … PD-13, PD-17, PD-20, PD-21, PD-31; ADR-0055): HR time and absences.
-- Seven new tables: `app.hr_time_events` (append-only clock taps and correction facts: server instant, person-local
-- day, break type, source, idempotent client key, `void` markers naming a voided event), `app.hr_time_corrections`
-- (every correction request kept: the day before, events to add and void, required reason, who asked and how, status
-- and the confirming step), `app.hr_absence_types` (organization types; the four built-ins are constants),
-- `app.hr_absence_policies` (allowance per type and group, organization fallback), `app.hr_absences` (proposed →
-- requested → approved | rejected | cancelled), `app.hr_calendars` and `app.hr_holidays` (soft-removed, one live
-- holiday per calendar and date). New columns: `hr_people.time_zone`; `hr_groups.work_days`, `daily_minutes`,
-- `calendar_id`; `hr_terms.weekly_minutes`; `hr_settings.time_check_time`, `break_types`, `min_worked_minutes`,
-- `weekly_deviation_percent`, `long_day_minutes`, `long_break_minutes`, `calendar_id`, `workers_conversation_id`,
-- `time_digest_on`, `clock_from`; `hr_questions.day`, `ref`, `escalated_at` with one unclosed-day question per person
-- and day and one open absence-policy question per ref. Widened checks: `hr_questions_kind_ck` (+ `unclosed_day`,
-- `absence_policy`) and `hr_ledger_source_ck` (+ `time`). People, corrections and calendars are referenced by
-- composite (organization, id) foreign keys without a delete action; the groups' and settings' calendar and the
-- settings' workers conversation keys are narrowed to `SET NULL ("calendar_id")` / `SET NULL
-- ("workers_conversation_id")`, so a deleted row never nulls `organization_id`.
-- RLS: the generic tenant loop, the RESTRICTIVE own-person and HR-lens policies, the guard triggers, the append-only
-- revokes and the functions `app.hr_needs_manager` and `app.due_hr_time_orgs` come from post-migrate.sql.
-- Additive only: new tables, nullable or defaulted columns, widened checks; no drop, no rename, no rewrite, no data
-- update, so N-1 code keeps working (it never reads the new tables or columns and never writes the new values).
-- Chained after 20261207174939_hr_core (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): drop the seven tables in reverse FK order (DROP TABLE app.hr_time_events,
-- app.hr_time_corrections, app.hr_absences, app.hr_absence_policies, app.hr_absence_types, then drop the
-- `hr_groups_calendar_fk` / `hr_settings_calendar_fk` constraints and DROP TABLE app.hr_holidays, app.hr_calendars;
-- their policies and triggers go with them), drop the added columns, restore the narrower `hr_questions_kind_ck` and
-- `hr_ledger_source_ck` once no `time` ledger row or new question kind exists, run the previous release's post-migrate
-- (DROP FUNCTION app.hr_needs_manager, app.due_hr_time_orgs, app.hr_time_event_guard, app.hr_correction_guard and
-- app.hr_absence_guard first) and delete this migration's row from drizzle.__drizzle_migrations.
CREATE TABLE "app"."hr_absence_policies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"type_key" text NOT NULL,
	"group_id" uuid,
	"days_per_year_halves" integer,
	"accrual" text DEFAULT 'upfront' NOT NULL,
	"carry_over_cap_halves" integer,
	"year_start_month" smallint DEFAULT 1 NOT NULL,
	"reduces_monthly" boolean DEFAULT true NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_absence_policies_type_key_ck" CHECK ("type_key" ~ '^[a-z][a-z0-9_]{1,31}$'),
	CONSTRAINT "hr_absence_policies_days_per_year_halves_ck" CHECK ("days_per_year_halves" is null or "days_per_year_halves" between 0 and 730),
	CONSTRAINT "hr_absence_policies_accrual_ck" CHECK ("accrual" in ('upfront','monthly')),
	CONSTRAINT "hr_absence_policies_carry_over_cap_halves_ck" CHECK ("carry_over_cap_halves" is null or "carry_over_cap_halves" between 0 and 730),
	CONSTRAINT "hr_absence_policies_year_start_month_ck" CHECK ("year_start_month" between 1 and 12)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_absence_types" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"paid" boolean NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_absence_types_key_uq" UNIQUE("organization_id","key"),
	CONSTRAINT "hr_absence_types_key_ck" CHECK ("key" ~ '^[a-z][a-z0-9_]{1,31}$' and "key" not in ('vacation','sick','personal','unpaid')),
	CONSTRAINT "hr_absence_types_label_ck" CHECK (char_length("label") between 1 and 40)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_absences" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"type_key" text NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"half_start" boolean DEFAULT false NOT NULL,
	"half_end" boolean DEFAULT false NOT NULL,
	"note" text,
	"status" text NOT NULL,
	"via" text NOT NULL,
	"tainted" boolean DEFAULT false NOT NULL,
	"requested_by_user_id" uuid,
	"requested_by_agent_id" uuid,
	"decided_by_user_id" uuid,
	"decided_at" timestamp with time zone,
	"approval_request_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_absences_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_absences_type_key_ck" CHECK ("type_key" ~ '^[a-z][a-z0-9_]{1,31}$'),
	CONSTRAINT "hr_absences_dates_ck" CHECK ("to_date" >= "from_date" and "to_date" - "from_date" <= 365),
	CONSTRAINT "hr_absences_note_ck" CHECK ("note" is null or char_length("note") between 1 and 300),
	CONSTRAINT "hr_absences_status_ck" CHECK ("status" in ('proposed','requested','approved','rejected','cancelled')),
	CONSTRAINT "hr_absences_via_ck" CHECK ("via" in ('panel','agent','manager'))
);
--> statement-breakpoint
CREATE TABLE "app"."hr_calendars" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_calendars_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_calendars_name_ck" CHECK (char_length("name") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_holidays" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"calendar_id" uuid NOT NULL,
	"date" date NOT NULL,
	"name" text NOT NULL,
	"removed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_holidays_name_ck" CHECK (char_length("name") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_time_corrections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"local_date" date NOT NULL,
	"before" jsonb NOT NULL,
	"add" jsonb DEFAULT '[]' NOT NULL,
	"void_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"reason" text NOT NULL,
	"requested_by_user_id" uuid,
	"requested_by_agent_id" uuid,
	"via" text NOT NULL,
	"tainted" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"step" text,
	"approval_request_id" uuid,
	"person_confirmed_at" timestamp with time zone,
	"decided_by_user_id" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_time_corrections_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_time_corrections_before_ck" CHECK (jsonb_typeof("before") = 'object' and octet_length("before"::text) <= 16384),
	CONSTRAINT "hr_time_corrections_add_ck" CHECK (jsonb_typeof("add") = 'array' and jsonb_array_length("add") <= 8),
	CONSTRAINT "hr_time_corrections_void_ids_ck" CHECK (cardinality("void_ids") <= 16),
	CONSTRAINT "hr_time_corrections_reason_ck" CHECK (char_length("reason") between 1 and 300),
	CONSTRAINT "hr_time_corrections_via_ck" CHECK ("via" in ('panel','agent','job')),
	CONSTRAINT "hr_time_corrections_status_ck" CHECK ("status" in ('pending','applied','rejected','cancelled')),
	CONSTRAINT "hr_time_corrections_step_ck" CHECK (("step" is null) = ("status" <> 'pending') and ("step" is null or "step" in ('person','manager')))
);
--> statement-breakpoint
CREATE TABLE "app"."hr_time_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"local_date" date NOT NULL,
	"break_type" text,
	"source" text NOT NULL,
	"client_at" timestamp with time zone,
	"client_key" text,
	"voids" uuid,
	"correction_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_time_events_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_time_events_kind_ck" CHECK ("kind" in ('clock_in','break_start','break_end','clock_out','void')),
	CONSTRAINT "hr_time_events_break_type_ck" CHECK (("break_type" is null) = ("kind" <> 'break_start') and ("break_type" is null or char_length("break_type") between 1 and 24)),
	CONSTRAINT "hr_time_events_source_ck" CHECK ("source" in ('sidebar','panel','agent','correction')),
	CONSTRAINT "hr_time_events_client_key_ck" CHECK ("client_key" is null or "client_key" ~ '^[A-Za-z0-9_-]{8,64}$'),
	CONSTRAINT "hr_time_events_voids_ck" CHECK (("voids" is null) = ("kind" <> 'void')),
	CONSTRAINT "hr_time_events_correction_ck" CHECK (("correction_id" is null) = ("source" <> 'correction') and ("kind" <> 'void' or "source" = 'correction'))
);
--> statement-breakpoint
ALTER TABLE "app"."hr_groups" ADD COLUMN "work_days" smallint[] DEFAULT '{1,2,3,4,5}'::smallint[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_groups" ADD COLUMN "daily_minutes" integer DEFAULT 480 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_groups" ADD COLUMN "calendar_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD COLUMN "time_zone" text;--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD COLUMN "day" date;--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD COLUMN "ref" text;--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD COLUMN "escalated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "time_check_time" text DEFAULT '09:00' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "break_types" jsonb DEFAULT '["Break","Meal","Personal"]' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "min_worked_minutes" integer DEFAULT 240 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "weekly_deviation_percent" integer DEFAULT 15 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "long_day_minutes" integer DEFAULT 720 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "long_break_minutes" integer DEFAULT 120 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "calendar_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "workers_conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "time_digest_on" date;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "clock_from" date;--> statement-breakpoint
ALTER TABLE "app"."hr_terms" ADD COLUMN "weekly_minutes" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "hr_absence_policies_type_group_uq" ON "app"."hr_absence_policies" ("organization_id","type_key","group_id") WHERE group_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "hr_absence_policies_type_org_uq" ON "app"."hr_absence_policies" ("organization_id","type_key") WHERE group_id is null;--> statement-breakpoint
CREATE INDEX "hr_absences_person_idx" ON "app"."hr_absences" ("organization_id","person_id","from_date");--> statement-breakpoint
CREATE INDEX "hr_absences_range_idx" ON "app"."hr_absences" ("organization_id","from_date","to_date") WHERE status in ('requested','approved');--> statement-breakpoint
CREATE UNIQUE INDEX "hr_holidays_live_uq" ON "app"."hr_holidays" ("calendar_id","date") WHERE removed_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "hr_questions_unclosed_day_uq" ON "app"."hr_questions" ("organization_id","person_id","day") WHERE kind = 'unclosed_day';--> statement-breakpoint
CREATE UNIQUE INDEX "hr_questions_absence_policy_uq" ON "app"."hr_questions" ("organization_id","ref") WHERE kind = 'absence_policy' and status = 'open';--> statement-breakpoint
CREATE INDEX "hr_time_corrections_person_idx" ON "app"."hr_time_corrections" ("organization_id","person_id","local_date");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_time_events_client_key_uq" ON "app"."hr_time_events" ("organization_id","person_id","client_key") WHERE client_key is not null;--> statement-breakpoint
CREATE INDEX "hr_time_events_person_day_idx" ON "app"."hr_time_events" ("organization_id","person_id","local_date");--> statement-breakpoint
CREATE INDEX "hr_time_events_day_idx" ON "app"."hr_time_events" ("organization_id","local_date");--> statement-breakpoint
ALTER TABLE "app"."hr_absence_policies" ADD CONSTRAINT "hr_absence_policies_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_absence_policies" ADD CONSTRAINT "hr_absence_policies_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_absence_policies" ADD CONSTRAINT "hr_absence_policies_group_fk" FOREIGN KEY ("organization_id","group_id") REFERENCES "app"."hr_groups"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_absence_types" ADD CONSTRAINT "hr_absence_types_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_absences" ADD CONSTRAINT "hr_absences_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_absences" ADD CONSTRAINT "hr_absences_requested_by_user_id_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_absences" ADD CONSTRAINT "hr_absences_decided_by_user_id_user_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_absences" ADD CONSTRAINT "hr_absences_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_calendars" ADD CONSTRAINT "hr_calendars_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_groups" ADD CONSTRAINT "hr_groups_calendar_fk" FOREIGN KEY ("organization_id","calendar_id") REFERENCES "app"."hr_calendars"("organization_id","id") ON DELETE SET NULL ("calendar_id");--> statement-breakpoint
ALTER TABLE "app"."hr_holidays" ADD CONSTRAINT "hr_holidays_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_holidays" ADD CONSTRAINT "hr_holidays_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_holidays" ADD CONSTRAINT "hr_holidays_calendar_fk" FOREIGN KEY ("organization_id","calendar_id") REFERENCES "app"."hr_calendars"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_calendar_fk" FOREIGN KEY ("organization_id","calendar_id") REFERENCES "app"."hr_calendars"("organization_id","id") ON DELETE SET NULL ("calendar_id");--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_workers_conversation_fk" FOREIGN KEY ("organization_id","workers_conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE SET NULL ("workers_conversation_id");--> statement-breakpoint
ALTER TABLE "app"."hr_time_corrections" ADD CONSTRAINT "hr_time_corrections_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_time_corrections" ADD CONSTRAINT "hr_time_corrections_requested_by_user_id_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_time_corrections" ADD CONSTRAINT "hr_time_corrections_decided_by_user_id_user_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_time_corrections" ADD CONSTRAINT "hr_time_corrections_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_time_events" ADD CONSTRAINT "hr_time_events_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_time_events" ADD CONSTRAINT "hr_time_events_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_time_events" ADD CONSTRAINT "hr_time_events_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_time_events" ADD CONSTRAINT "hr_time_events_voids_fk" FOREIGN KEY ("organization_id","voids") REFERENCES "app"."hr_time_events"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_time_events" ADD CONSTRAINT "hr_time_events_correction_fk" FOREIGN KEY ("organization_id","correction_id") REFERENCES "app"."hr_time_corrections"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_groups" ADD CONSTRAINT "hr_groups_work_days_ck" CHECK ("work_days" <@ '{1,2,3,4,5,6,7}'::smallint[] and cardinality("work_days") between 1 and 7);--> statement-breakpoint
ALTER TABLE "app"."hr_groups" ADD CONSTRAINT "hr_groups_daily_minutes_ck" CHECK ("daily_minutes" between 1 and 1440);--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD CONSTRAINT "hr_people_time_zone_ck" CHECK ("time_zone" is null or char_length("time_zone") between 1 and 64);--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD CONSTRAINT "hr_questions_ref_ck" CHECK ("ref" is null or char_length("ref") between 1 and 120);--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_time_check_time_ck" CHECK ("time_check_time" ~ '^([01]\d|2[0-3]):[0-5]\d$');--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_break_types_ck" CHECK (jsonb_typeof("break_types") = 'array' and jsonb_array_length("break_types") between 1 and 6
        and not jsonb_path_exists("break_types", '$[*] ? (@.type() != "string" || !(@ like_regex "^.{1,24}$"))'));--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_min_worked_minutes_ck" CHECK ("min_worked_minutes" between 0 and 1440);--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_weekly_deviation_percent_ck" CHECK ("weekly_deviation_percent" between 1 and 100);--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_long_day_minutes_ck" CHECK ("long_day_minutes" between 60 and 1440);--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_long_break_minutes_ck" CHECK ("long_break_minutes" between 15 and 1440);--> statement-breakpoint
ALTER TABLE "app"."hr_terms" ADD CONSTRAINT "hr_terms_weekly_minutes_ck" CHECK ("weekly_minutes" is null or "weekly_minutes" between 60 and 6000);--> statement-breakpoint
ALTER TABLE "app"."hr_ledger" DROP CONSTRAINT "hr_ledger_source_ck", ADD CONSTRAINT "hr_ledger_source_ck" CHECK ("source" in ('terms','input','invoice','adjustment','raise','fx','commission','time'));--> statement-breakpoint
ALTER TABLE "app"."hr_questions" DROP CONSTRAINT "hr_questions_kind_ck", ADD CONSTRAINT "hr_questions_kind_ck" CHECK ("kind" in ('fx_rate','missing_info','free','unclosed_day','absence_policy'));