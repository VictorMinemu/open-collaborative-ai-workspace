-- Phase 07.21 (D-02, D-20 … D-25, D-40, D-41, D-45, PD-07 … PD-12; ADR-0056): HR onboarding and agenda. Four new
-- tables: `app.hr_person_profile` (append-only versions of a person's profile values: proposed or confirmed, a
-- confirmation naming the proposal it confirms, by panel, agent, manager or import), `app.hr_imports` (one Excel
-- history import by file sha256: mapping, name resolutions, the stored preview ≤ 1 MiB and its hash; one applied import
-- per file and organization), `app.hr_import_templates` (saved mappings, one name per organization) and
-- `app.hr_agenda_runs` (what the month's agenda already did, once per ref and organization). New columns:
-- `hr_people.invitation_id`, `invited_at`, `invite_expires_at`, `invite_issue` (one invitation id per organization);
-- `hr_settings.profile_fields` (≤ 20 field objects, default '[]'), `raise_lead_days` (0-27, default 3);
-- `hr_pay_routes.chase_day` (1-31, null = the organization's); `hr_payouts.receipt_status`, `received_at`,
-- `received_note`, `receipt_attachment_id`, `receipt_request_id`; `hr_months.imported_at`, `import_id` (an imported
-- month is `closed` without a snapshot); one open `receipt_problem` question per payout. Widened checks:
-- `hr_ledger_source_ck` (+ `import`) and `hr_questions_kind_ck` (+ `receipt_problem`). People, routes, imports and
-- profile versions are referenced by composite (organization, id) foreign keys without a delete action; the import's
-- attachment is a plain key `ON DELETE SET NULL` on its own column. One data statement at the end gives organizations
-- set up on preset A (`hr_settings.preset = 'A'`, no field yet) the seven preset A profile fields (`HR_PROFILE_PRESET_A`
-- of the contracts; no bank field, D-02).
-- RLS: the generic tenant loop, the RESTRICTIVE own-person profile policies and `app.hr_profile_guard`, the
-- recipient-only receipt rule (`hr_user_update` and the extended `app.hr_payout_immutable`), the lens-only import,
-- template and agenda policies and the append-only revokes come from post-migrate.sql.
-- Additive only: new tables, nullable or defaulted columns, widened checks; no drop, no rename, no rewrite; the only
-- data update fills a column this migration adds. N-1 code keeps working (it never reads the new tables or columns and
-- never writes the new values).
-- Chained after 20261208135050_hr_time_ticked_at (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): drop the four tables in reverse FK order (ALTER TABLE app.hr_months DROP
-- CONSTRAINT hr_months_import_fk, then DROP TABLE app.hr_agenda_runs, app.hr_import_templates, app.hr_person_profile,
-- app.hr_imports; their policies and triggers go with them), drop the added columns (their checks and indexes go with
-- them), restore the narrower `hr_ledger_source_ck` and `hr_questions_kind_ck` once no `import` ledger row or
-- `receipt_problem` question exists, run the previous release's post-migrate (DROP FUNCTION app.hr_profile_guard first;
-- it restores `hr_operator_mark` and the 07.19 `app.hr_payout_immutable`; DROP POLICY hr_user_update ON
-- app.hr_payouts) and delete this migration's row from drizzle.__drizzle_migrations.
CREATE TABLE "app"."hr_agenda_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref" text NOT NULL,
	"period" text,
	"user_id" uuid,
	"person_id" uuid,
	"route_id" uuid,
	"payout_id" uuid,
	"rule_id" uuid,
	"effective_on" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_agenda_runs_ref_uq" UNIQUE("organization_id","ref"),
	CONSTRAINT "hr_agenda_runs_kind_ck" CHECK ("kind" in ('chase','receipt_reminder','raise_due','no_agent')),
	CONSTRAINT "hr_agenda_runs_ref_ck" CHECK (char_length("ref") between 1 and 160),
	CONSTRAINT "hr_agenda_runs_period_ck" CHECK ("period" is null or "period" ~ '^\d{4}-(0[1-9]|1[0-2])$')
);
--> statement-breakpoint
CREATE TABLE "app"."hr_import_templates" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"mapping" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_import_templates_name_uq" UNIQUE("organization_id","name"),
	CONSTRAINT "hr_import_templates_name_ck" CHECK (char_length("name") between 1 and 60),
	CONSTRAINT "hr_import_templates_mapping_ck" CHECK (jsonb_typeof("mapping") = 'object' and octet_length("mapping"::text) <= 32768)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_by" uuid,
	"source" text NOT NULL,
	"attachment_id" uuid,
	"file_sha256" text NOT NULL,
	"status" text DEFAULT 'parsed' NOT NULL,
	"mapping" jsonb,
	"resolutions" jsonb,
	"preview" jsonb,
	"preview_hash" text,
	"counts" jsonb,
	"applied_at" timestamp with time zone,
	"discarded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_imports_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_imports_source_ck" CHECK ("source" in ('attachment','direct')),
	CONSTRAINT "hr_imports_file_sha256_ck" CHECK ("file_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "hr_imports_status_ck" CHECK ("status" in ('parsed','previewed','applied','discarded')),
	CONSTRAINT "hr_imports_mapping_ck" CHECK ("mapping" is null or (jsonb_typeof("mapping") = 'object' and octet_length("mapping"::text) <= 32768)),
	CONSTRAINT "hr_imports_resolutions_ck" CHECK ("resolutions" is null or (jsonb_typeof("resolutions") = 'object' and octet_length("resolutions"::text) <= 262144)),
	CONSTRAINT "hr_imports_preview_ck" CHECK ("preview" is null or (jsonb_typeof("preview") = 'object' and octet_length("preview"::text) <= 1048576)),
	CONSTRAINT "hr_imports_preview_hash_ck" CHECK ("preview_hash" is null or "preview_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "hr_imports_counts_ck" CHECK ("counts" is null or (jsonb_typeof("counts") = 'object' and octet_length("counts"::text) <= 4096)),
	CONSTRAINT "hr_imports_applied_ck" CHECK (("status" = 'applied') = ("applied_at" is not null)),
	CONSTRAINT "hr_imports_discarded_ck" CHECK (("status" = 'discarded') = ("discarded_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."hr_person_profile" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"values" jsonb NOT NULL,
	"state" text NOT NULL,
	"confirms" uuid,
	"via" text NOT NULL,
	"created_by" uuid,
	"created_by_agent_id" uuid,
	"approval_request_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_person_profile_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_person_profile_values_ck" CHECK (jsonb_typeof("values") = 'object' and octet_length("values"::text) <= 8192),
	CONSTRAINT "hr_person_profile_state_ck" CHECK ("state" in ('proposed','confirmed')),
	CONSTRAINT "hr_person_profile_via_ck" CHECK ("via" in ('panel','agent','manager','import')),
	CONSTRAINT "hr_person_profile_confirms_ck" CHECK ("confirms" is null or ("state" = 'confirmed' and "via" = 'agent'))
);
--> statement-breakpoint
ALTER TABLE "app"."hr_months" ADD COLUMN "imported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."hr_months" ADD COLUMN "import_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."hr_pay_routes" ADD COLUMN "chase_day" smallint;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD COLUMN "receipt_status" text;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD COLUMN "received_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD COLUMN "received_note" text;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD COLUMN "receipt_attachment_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD COLUMN "receipt_request_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD COLUMN "invitation_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD COLUMN "invited_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD COLUMN "invite_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD COLUMN "invite_issue" text;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "profile_fields" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD COLUMN "raise_lead_days" smallint DEFAULT 3 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "hr_imports_applied_uq" ON "app"."hr_imports" ("organization_id","file_sha256") WHERE status = 'applied';--> statement-breakpoint
CREATE INDEX "hr_imports_status_idx" ON "app"."hr_imports" ("organization_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_people_invitation_uq" ON "app"."hr_people" ("organization_id","invitation_id") WHERE invitation_id is not null;--> statement-breakpoint
CREATE INDEX "hr_person_profile_person_idx" ON "app"."hr_person_profile" ("organization_id","person_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_questions_receipt_problem_uq" ON "app"."hr_questions" ("organization_id","ref") WHERE kind = 'receipt_problem' and status = 'open';--> statement-breakpoint
ALTER TABLE "app"."hr_agenda_runs" ADD CONSTRAINT "hr_agenda_runs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_agenda_runs" ADD CONSTRAINT "hr_agenda_runs_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_agenda_runs" ADD CONSTRAINT "hr_agenda_runs_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_agenda_runs" ADD CONSTRAINT "hr_agenda_runs_route_fk" FOREIGN KEY ("organization_id","route_id") REFERENCES "app"."hr_pay_routes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_import_templates" ADD CONSTRAINT "hr_import_templates_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_import_templates" ADD CONSTRAINT "hr_import_templates_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_imports" ADD CONSTRAINT "hr_imports_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_imports" ADD CONSTRAINT "hr_imports_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_imports" ADD CONSTRAINT "hr_imports_attachment_id_attachments_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "app"."attachments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_months" ADD CONSTRAINT "hr_months_import_fk" FOREIGN KEY ("organization_id","import_id") REFERENCES "app"."hr_imports"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_person_profile" ADD CONSTRAINT "hr_person_profile_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_person_profile" ADD CONSTRAINT "hr_person_profile_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_person_profile" ADD CONSTRAINT "hr_person_profile_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_person_profile" ADD CONSTRAINT "hr_person_profile_confirms_fk" FOREIGN KEY ("organization_id","confirms") REFERENCES "app"."hr_person_profile"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_months" ADD CONSTRAINT "hr_months_imported_ck" CHECK ("imported_at" is null or ("status" = 'closed' and "snapshot" is null));--> statement-breakpoint
ALTER TABLE "app"."hr_pay_routes" ADD CONSTRAINT "hr_pay_routes_chase_day_ck" CHECK ("chase_day" is null or "chase_day" between 1 and 31);--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_receipt_status_ck" CHECK ("receipt_status" is null or "receipt_status" in ('received','problem'));--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_received_note_ck" CHECK ("received_note" is null or char_length("received_note") between 1 and 500);--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_receipt_ck" CHECK ("receipt_status" is not null or ("received_at" is null and "received_note" is null and "receipt_attachment_id" is null));--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD CONSTRAINT "hr_people_invite_issue_ck" CHECK ("invite_issue" is null or "invite_issue" in ('not_allowed','already_member','account_exists','failed'));--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_profile_fields_ck" CHECK (jsonb_typeof("profile_fields") = 'array' and jsonb_array_length("profile_fields") <= 20
        and octet_length("profile_fields"::text) <= 16384
        and not jsonb_path_exists("profile_fields", '$[*] ? (@.type() != "object")'));--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_raise_lead_days_ck" CHECK ("raise_lead_days" between 0 and 27);--> statement-breakpoint
ALTER TABLE "app"."hr_ledger" DROP CONSTRAINT "hr_ledger_source_ck", ADD CONSTRAINT "hr_ledger_source_ck" CHECK ("source" in ('terms','input','invoice','adjustment','raise','fx','commission','time','import'));--> statement-breakpoint
ALTER TABLE "app"."hr_questions" DROP CONSTRAINT "hr_questions_kind_ck", ADD CONSTRAINT "hr_questions_kind_ck" CHECK ("kind" in ('fx_rate','missing_info','free','unclosed_day','absence_policy','receipt_problem'));--> statement-breakpoint
-- Preset A (D-21, PD-07): organizations set up on preset A before this release get its seven profile fields (the same
-- list as `HR_PROFILE_PRESET_A`); an organization that already chose fields, or another preset, is left alone.
UPDATE "app"."hr_settings" SET "profile_fields" = '[{"key":"legal_name","label":"Full legal name","kind":"text","required":true},{"key":"id_number","label":"ID document number","kind":"text","required":true},{"key":"address","label":"Address","kind":"textarea","required":true},{"key":"country","label":"Country","kind":"country","required":true},{"key":"phone","label":"Phone","kind":"phone","required":true},{"key":"birth_date","label":"Birth date","kind":"date","required":true},{"key":"emergency_contact","label":"Emergency contact (name and phone)","kind":"textarea","required":false}]'::jsonb WHERE "preset" = 'A' AND "profile_fields" = '[]'::jsonb;
