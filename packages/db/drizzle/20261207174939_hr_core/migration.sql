-- Phase 07.19 (D-24, D-26, D-27, D-39, D-40, PD-07, PD-13, PD-14; ADR-0054): HR core and the month. Fifteen new tables:
-- `app.hr_settings` (one per organization: the HR agent, timezone, calculation and chase instants, FX deviation
-- threshold, preset, `next_run_at`, managers' conversation), `app.hr_groups`, `app.hr_pay_routes` (direct, via an
-- intermediary with funding currency, FX source and commission, or invoice), `app.hr_people` (with or without a
-- workspace account), `app.hr_person_groups`, `app.hr_terms` and `app.hr_raise_rules` (append-only timelines),
-- `app.hr_monthly_inputs`, `app.hr_months` (draft → proposed → confirmed → paying → closed, snapshot and its sha256),
-- `app.hr_ledger` (append-only agreed and confirmed lines), `app.hr_fx_rates` (append-only, as the source gave them),
-- `app.hr_fundings` and `app.hr_payouts` (one live row per route / person and month, void frees the key),
-- `app.hr_questions` and `app.hr_proposals`; and `message_cards_kind_check` accepts `hr` (the platform-owned card of
-- one route step). Amounts are integer minor units (`bigint`). People, routes and months are referenced by composite
-- (organization, id) foreign keys without a delete action: they are archived, never deleted. The settings' bot and
-- managers' conversation keys are narrowed to `SET NULL ("agent_id")` / `SET NULL ("managers_conversation_id")`, so a
-- deleted bot or conversation never nulls `organization_id`.
-- RLS: the generic tenant loop, the RESTRICTIVE person / operator / HR-lens policies, the append-only revokes (terms,
-- raise rules, ledger, FX rates), the TRUNCATE revokes and the functions `app.due_hr_orgs` and `app.hr_month_progress`
-- come from post-migrate.sql.
-- Additive only: new tables and a widened card kind check; no drop, no rename, no rewrite, no data update, so N-1 code
-- keeps working (it never reads the new tables and never writes an `hr` card).
-- Chained after 20261203225848_dictation (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): drop the hr tables in reverse FK order (DROP TABLE app.hr_proposals,
-- app.hr_questions, app.hr_payouts, app.hr_fundings, app.hr_fx_rates, app.hr_ledger, app.hr_months,
-- app.hr_monthly_inputs, app.hr_raise_rules, app.hr_terms, app.hr_person_groups, app.hr_people, app.hr_groups,
-- app.hr_pay_routes, app.hr_settings; their policies go with them), restore the kind check without 'hr' once no `hr`
-- card row exists, run the previous release's post-migrate (this one's `app.due_hr_orgs` and `app.hr_month_progress`
-- read the tables: DROP FUNCTION them first) and delete this migration's row from drizzle.__drizzle_migrations.
CREATE TABLE "app"."hr_fundings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"month_id" uuid NOT NULL,
	"route_id" uuid NOT NULL,
	"confirmation_seq" integer NOT NULL,
	"payer_user_id" uuid,
	"intermediary_user_id" uuid,
	"currency" text NOT NULL,
	"counter_value_minor" bigint,
	"commission_minor" bigint,
	"total_minor" bigint,
	"fx_rate_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"sent_at" timestamp with time zone,
	"sent_by" uuid,
	"received_at" timestamp with time zone,
	"received_by" uuid,
	"received_minor" bigint,
	"problem_note" text,
	"send_request_id" uuid,
	"receive_request_id" uuid,
	"send_card_message_id" uuid,
	"receive_card_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_fundings_confirmation_seq_ck" CHECK ("confirmation_seq" >= 1),
	CONSTRAINT "hr_fundings_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_fundings_status_ck" CHECK ("status" in ('awaiting_rate','pending','sent','received','problem','void')),
	CONSTRAINT "hr_fundings_amounts_ck" CHECK (("counter_value_minor" is null or "counter_value_minor" >= 0)
        and ("commission_minor" is null or "commission_minor" >= 0)
        and ("total_minor" is null or "total_minor" >= 0)
        and ("received_minor" is null or "received_minor" >= 0)),
	CONSTRAINT "hr_fundings_problem_note_ck" CHECK ("problem_note" is null or char_length("problem_note") between 1 and 500)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_fx_rates" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"base" text NOT NULL,
	"quote" text NOT NULL,
	"rate" text NOT NULL,
	"source" text NOT NULL,
	"rate_at" timestamp with time zone NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payload" text,
	"evidence_url" text,
	"entered_by" uuid,
	"route_id" uuid,
	"month_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_fx_rates_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_fx_rates_pair_ck" CHECK ("base" ~ '^[A-Z]{3}$' and "quote" ~ '^[A-Z]{3}$' and "base" <> "quote"),
	CONSTRAINT "hr_fx_rates_rate_ck" CHECK (case when "rate" ~ '^\d{1,9}(\.\d{1,12})?$' then "rate"::numeric > 0 else false end),
	CONSTRAINT "hr_fx_rates_source_ck" CHECK ("source" in ('airwallex','ecb','manual')),
	CONSTRAINT "hr_fx_rates_payload_ck" CHECK ("payload" is null or char_length("payload") <= 65536),
	CONSTRAINT "hr_fx_rates_evidence_url_ck" CHECK ("evidence_url" is null or (char_length("evidence_url") <= 500 and "evidence_url" ~ '^https://'))
);
--> statement-breakpoint
CREATE TABLE "app"."hr_groups" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"default_route_id" uuid,
	"time_policy" text DEFAULT 'monitor' NOT NULL,
	"currency" text,
	"ladder" jsonb DEFAULT '[]' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_groups_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_groups_name_ck" CHECK ("name" is null or char_length("name") between 1 and 80),
	CONSTRAINT "hr_groups_time_policy_ck" CHECK ("time_policy" in ('monitor','deduct')),
	CONSTRAINT "hr_groups_currency_ck" CHECK ("currency" is null or "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_groups_ladder_ck" CHECK (jsonb_typeof("ladder") = 'array' and jsonb_array_length("ladder") <= 10)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_ledger" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"month_id" uuid,
	"period" text NOT NULL,
	"person_id" uuid,
	"route_id" uuid,
	"kind" text NOT NULL,
	"stage" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"breakdown" text NOT NULL,
	"source" text NOT NULL,
	"confirmation_seq" integer,
	"corrects_month_id" uuid,
	"reason" text,
	"created_by" uuid,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_ledger_period_ck" CHECK ("period" ~ '^\d{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "hr_ledger_kind_ck" CHECK ("kind" in ('base','adjustment','bonus','deduction','invoice','counter_value','commission')),
	CONSTRAINT "hr_ledger_stage_ck" CHECK ("stage" in ('agreed','confirmed')),
	CONSTRAINT "hr_ledger_confirmed_ck" CHECK ("stage" <> 'confirmed' or ("month_id" is not null and "confirmation_seq" is not null)),
	CONSTRAINT "hr_ledger_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_ledger_breakdown_ck" CHECK (char_length("breakdown") between 1 and 500),
	CONSTRAINT "hr_ledger_source_ck" CHECK ("source" in ('terms','input','invoice','adjustment','raise','fx','commission')),
	CONSTRAINT "hr_ledger_reason_ck" CHECK ("reason" is null or char_length("reason") between 1 and 120)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_monthly_inputs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"period" text NOT NULL,
	"days" jsonb DEFAULT '[]' NOT NULL,
	"hours" jsonb DEFAULT '[]' NOT NULL,
	"units" jsonb DEFAULT '[]' NOT NULL,
	"absences" jsonb DEFAULT '[]' NOT NULL,
	"missed_days" text,
	"invoice_minor" bigint,
	"invoice_currency" text,
	"invoice_attachment_id" uuid,
	"invoice_note" text,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_monthly_inputs_period_uq" UNIQUE("person_id","period"),
	CONSTRAINT "hr_monthly_inputs_period_ck" CHECK ("period" ~ '^\d{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "hr_monthly_inputs_entries_ck" CHECK (jsonb_typeof("days") = 'array' and jsonb_typeof("hours") = 'array'
        and jsonb_typeof("units") = 'array' and jsonb_typeof("absences") = 'array'),
	CONSTRAINT "hr_monthly_inputs_missed_days_ck" CHECK ("missed_days" is null or "missed_days" ~ '^\d{1,6}(\.\d{1,2})?$'),
	CONSTRAINT "hr_monthly_inputs_invoice_ck" CHECK (("invoice_minor" is null) = ("invoice_currency" is null) and ("invoice_minor" is null or "invoice_minor" >= 0)),
	CONSTRAINT "hr_monthly_inputs_invoice_currency_ck" CHECK ("invoice_currency" is null or "invoice_currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_monthly_inputs_invoice_note_ck" CHECK ("invoice_note" is null or char_length("invoice_note") between 1 and 300)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_months" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"period" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"build_seq" integer DEFAULT 0 NOT NULL,
	"snapshot" jsonb,
	"snapshot_hash" text,
	"output" jsonb,
	"built_at" timestamp with time zone,
	"proposed_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"confirmed_by" uuid,
	"closed_at" timestamp with time zone,
	"confirmation_seq" integer DEFAULT 0 NOT NULL,
	"approval_request_id" uuid,
	"card_message_id" uuid,
	"conversation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_months_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_months_period_uq" UNIQUE("organization_id","period"),
	CONSTRAINT "hr_months_period_ck" CHECK ("period" ~ '^\d{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "hr_months_status_ck" CHECK ("status" in ('draft','proposed','confirmed','paying','closed')),
	CONSTRAINT "hr_months_build_seq_ck" CHECK ("build_seq" >= 0),
	CONSTRAINT "hr_months_confirmation_seq_ck" CHECK ("confirmation_seq" >= 0),
	CONSTRAINT "hr_months_snapshot_hash_ck" CHECK ("snapshot_hash" is null or "snapshot_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."hr_pay_routes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"payer_user_id" uuid,
	"intermediary_user_id" uuid,
	"pay_currency" text NOT NULL,
	"funding_currency" text,
	"fx_source" text,
	"commission_percent" text,
	"commission_fixed_minor" bigint,
	"pay_by_day" smallint DEFAULT 28 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_pay_routes_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_pay_routes_name_ck" CHECK ("name" is null or char_length("name") between 1 and 80),
	CONSTRAINT "hr_pay_routes_kind_ck" CHECK ("kind" in ('direct','via_intermediary','invoice')),
	CONSTRAINT "hr_pay_routes_pay_currency_ck" CHECK ("pay_currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_pay_routes_funding_currency_ck" CHECK ("funding_currency" is null or "funding_currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_pay_routes_fx_source_ck" CHECK ("fx_source" is null or ("fx_source" in ('airwallex','ecb','manual') and "funding_currency" is not null)),
	CONSTRAINT "hr_pay_routes_commission_percent_ck" CHECK ("commission_percent" is null or "commission_percent" ~ '^\d{1,3}(\.\d{1,4})?$'),
	CONSTRAINT "hr_pay_routes_commission_fixed_minor_ck" CHECK ("commission_fixed_minor" is null or "commission_fixed_minor" >= 0),
	CONSTRAINT "hr_pay_routes_pay_by_day_ck" CHECK ("pay_by_day" between 1 and 28)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_payouts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"month_id" uuid NOT NULL,
	"route_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"confirmation_seq" integer NOT NULL,
	"payee_label" text NOT NULL,
	"operator_user_id" uuid,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"paid_at" timestamp with time zone,
	"paid_by" uuid,
	"problem_note" text,
	"request_id" uuid,
	"card_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_payouts_confirmation_seq_ck" CHECK ("confirmation_seq" >= 1),
	CONSTRAINT "hr_payouts_payee_label_ck" CHECK ("payee_label" is null or char_length("payee_label") between 1 and 120),
	CONSTRAINT "hr_payouts_amount_minor_ck" CHECK ("amount_minor" >= 0),
	CONSTRAINT "hr_payouts_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_payouts_status_ck" CHECK ("status" in ('pending','paid','problem','void')),
	CONSTRAINT "hr_payouts_problem_note_ck" CHECK ("problem_note" is null or char_length("problem_note") between 1 and 500)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_people" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid,
	"display_name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date,
	"notes" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_people_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "hr_people_display_name_ck" CHECK ("display_name" is null or char_length("display_name") between 1 and 120),
	CONSTRAINT "hr_people_status_ck" CHECK ("status" in ('onboarding','active','left')),
	CONSTRAINT "hr_people_end_date_ck" CHECK ("end_date" is null or "end_date" >= "start_date"),
	CONSTRAINT "hr_people_notes_ck" CHECK ("notes" is null or char_length("notes") between 1 and 2000)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_person_groups" (
	"organization_id" uuid NOT NULL,
	"person_id" uuid,
	"group_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_person_groups_pkey" PRIMARY KEY("person_id","group_id")
);
--> statement-breakpoint
CREATE TABLE "app"."hr_proposals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"person_id" uuid,
	"requested_by_agent_id" uuid NOT NULL,
	"requested_for_user_id" uuid,
	"event_id" uuid,
	"tainted" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"approval_request_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "hr_proposals_kind_ck" CHECK ("kind" ~ '^[a-z_]{1,20}\.[a-z_]{1,20}$'),
	CONSTRAINT "hr_proposals_payload_ck" CHECK (jsonb_typeof("payload") = 'object' and octet_length("payload"::text) <= 16384),
	CONSTRAINT "hr_proposals_status_ck" CHECK ("status" in ('pending','applied','denied','failed','gone'))
);
--> statement-breakpoint
CREATE TABLE "app"."hr_questions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"person_id" uuid,
	"target_user_id" uuid,
	"asked_by_user_id" uuid,
	"asked_by_agent_id" uuid,
	"route_id" uuid,
	"month_id" uuid,
	"text" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"conversation_id" uuid,
	"message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "hr_questions_kind_ck" CHECK ("kind" in ('fx_rate','missing_info','free')),
	CONSTRAINT "hr_questions_text_ck" CHECK (char_length("text") between 1 and 500),
	CONSTRAINT "hr_questions_status_ck" CHECK ("status" in ('open','answered','closed'))
);
--> statement-breakpoint
CREATE TABLE "app"."hr_raise_rules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"person_id" uuid,
	"group_id" uuid,
	"kind" text NOT NULL,
	"months" smallint,
	"on_date" date,
	"amount_minor" bigint,
	"delta_minor" bigint,
	"currency" text NOT NULL,
	"level_name" text,
	"requires_approval" boolean DEFAULT false NOT NULL,
	"supersedes" uuid,
	"disabled" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_raise_rules_target_ck" CHECK (("person_id" is null) <> ("group_id" is null)),
	CONSTRAINT "hr_raise_rules_kind_ck" CHECK ("kind" in ('after_months','every_months','on_date')),
	CONSTRAINT "hr_raise_rules_months_ck" CHECK ("months" is null or "months" between 1 and 600),
	CONSTRAINT "hr_raise_rules_shape_ck" CHECK ("disabled" or ("kind" = 'after_months' and "months" is not null and "amount_minor" is not null)
        or ("kind" = 'every_months' and "months" is not null and "delta_minor" is not null)
        or ("kind" = 'on_date' and "on_date" is not null and "amount_minor" is not null)),
	CONSTRAINT "hr_raise_rules_amount_minor_ck" CHECK ("amount_minor" is null or "amount_minor" >= 0),
	CONSTRAINT "hr_raise_rules_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_raise_rules_level_name_ck" CHECK ("level_name" is null or char_length("level_name") between 1 and 40)
);
--> statement-breakpoint
CREATE TABLE "app"."hr_settings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL CONSTRAINT "hr_settings_org_uq" UNIQUE,
	"agent_id" uuid,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"calc_day" smallint DEFAULT 24 NOT NULL,
	"calc_time" text DEFAULT '09:00' NOT NULL,
	"chase_day" smallint DEFAULT 29 NOT NULL,
	"chase_time" text DEFAULT '09:00' NOT NULL,
	"fx_deviation_percent" text DEFAULT '5' NOT NULL,
	"preset" text,
	"next_run_at" timestamp with time zone,
	"managers_conversation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_settings_time_zone_ck" CHECK (char_length("time_zone") between 1 and 64),
	CONSTRAINT "hr_settings_calc_day_ck" CHECK ("calc_day" between 1 and 28),
	CONSTRAINT "hr_settings_calc_time_ck" CHECK ("calc_time" ~ '^([01]\d|2[0-3]):[0-5]\d$'),
	CONSTRAINT "hr_settings_chase_day_ck" CHECK ("chase_day" between 1 and 31),
	CONSTRAINT "hr_settings_chase_time_ck" CHECK ("chase_time" ~ '^([01]\d|2[0-3]):[0-5]\d$'),
	CONSTRAINT "hr_settings_fx_deviation_percent_ck" CHECK ("fx_deviation_percent" ~ '^\d{1,3}(\.\d{1,4})?$'),
	CONSTRAINT "hr_settings_preset_ck" CHECK ("preset" is null or "preset" in ('A'))
);
--> statement-breakpoint
CREATE TABLE "app"."hr_terms" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"basis" text NOT NULL,
	"amount_minor" bigint,
	"currency" text NOT NULL,
	"per_km_minor" bigint,
	"route_id" uuid,
	"paid_vacations" boolean DEFAULT false NOT NULL,
	"paid_holidays" boolean DEFAULT false NOT NULL,
	"time_policy" text,
	"reason" text,
	"corrects" uuid,
	"from_raise_rule_id" uuid,
	"raise_step_on" date,
	"created_by" uuid,
	"created_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hr_terms_basis_ck" CHECK ("basis" in ('monthly','daily','hourly','per_unit','invoice')),
	CONSTRAINT "hr_terms_amount_minor_ck" CHECK (("amount_minor" is null) = ("basis" = 'invoice') and ("amount_minor" is null or "amount_minor" >= 0)),
	CONSTRAINT "hr_terms_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "hr_terms_per_km_minor_ck" CHECK ("per_km_minor" is null or "per_km_minor" >= 0),
	CONSTRAINT "hr_terms_time_policy_ck" CHECK ("time_policy" is null or "time_policy" in ('monitor','deduct')),
	CONSTRAINT "hr_terms_reason_ck" CHECK ("reason" is null or char_length("reason") between 1 and 300),
	CONSTRAINT "hr_terms_raise_step_ck" CHECK (("from_raise_rule_id" is null) = ("raise_step_on" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "hr_fundings_one_live_idx" ON "app"."hr_fundings" ("month_id","route_id") WHERE status <> 'void';--> statement-breakpoint
CREATE INDEX "hr_fundings_payer_idx" ON "app"."hr_fundings" ("organization_id","payer_user_id");--> statement-breakpoint
CREATE INDEX "hr_fundings_intermediary_idx" ON "app"."hr_fundings" ("organization_id","intermediary_user_id");--> statement-breakpoint
CREATE INDEX "hr_fx_rates_pair_idx" ON "app"."hr_fx_rates" ("organization_id","base","quote","rate_at");--> statement-breakpoint
CREATE INDEX "hr_ledger_month_idx" ON "app"."hr_ledger" ("organization_id","month_id","confirmation_seq");--> statement-breakpoint
CREATE INDEX "hr_ledger_person_idx" ON "app"."hr_ledger" ("organization_id","person_id","period");--> statement-breakpoint
CREATE INDEX "hr_monthly_inputs_org_period_idx" ON "app"."hr_monthly_inputs" ("organization_id","period");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_payouts_one_live_idx" ON "app"."hr_payouts" ("month_id","person_id","route_id") WHERE status <> 'void';--> statement-breakpoint
CREATE INDEX "hr_payouts_operator_idx" ON "app"."hr_payouts" ("organization_id","operator_user_id");--> statement-breakpoint
CREATE INDEX "hr_payouts_person_idx" ON "app"."hr_payouts" ("organization_id","person_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hr_people_user_idx" ON "app"."hr_people" ("organization_id","user_id") WHERE user_id is not null;--> statement-breakpoint
CREATE INDEX "hr_person_groups_group_idx" ON "app"."hr_person_groups" ("organization_id","group_id");--> statement-breakpoint
CREATE INDEX "hr_proposals_status_idx" ON "app"."hr_proposals" ("organization_id","status");--> statement-breakpoint
CREATE INDEX "hr_questions_target_idx" ON "app"."hr_questions" ("organization_id","target_user_id") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "hr_raise_rules_person_idx" ON "app"."hr_raise_rules" ("organization_id","person_id") WHERE person_id is not null;--> statement-breakpoint
CREATE INDEX "hr_raise_rules_group_idx" ON "app"."hr_raise_rules" ("organization_id","group_id") WHERE group_id is not null;--> statement-breakpoint
CREATE INDEX "hr_settings_next_run_idx" ON "app"."hr_settings" ("next_run_at") WHERE next_run_at is not null;--> statement-breakpoint
CREATE INDEX "hr_terms_person_idx" ON "app"."hr_terms" ("organization_id","person_id","effective_from");--> statement-breakpoint
ALTER TABLE "app"."hr_fundings" ADD CONSTRAINT "hr_fundings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_fundings" ADD CONSTRAINT "hr_fundings_payer_user_id_user_id_fkey" FOREIGN KEY ("payer_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_fundings" ADD CONSTRAINT "hr_fundings_intermediary_user_id_user_id_fkey" FOREIGN KEY ("intermediary_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_fundings" ADD CONSTRAINT "hr_fundings_sent_by_user_id_fkey" FOREIGN KEY ("sent_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_fundings" ADD CONSTRAINT "hr_fundings_received_by_user_id_fkey" FOREIGN KEY ("received_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_fundings" ADD CONSTRAINT "hr_fundings_month_fk" FOREIGN KEY ("organization_id","month_id") REFERENCES "app"."hr_months"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_fundings" ADD CONSTRAINT "hr_fundings_route_fk" FOREIGN KEY ("organization_id","route_id") REFERENCES "app"."hr_pay_routes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_fundings" ADD CONSTRAINT "hr_fundings_fx_rate_fk" FOREIGN KEY ("organization_id","fx_rate_id") REFERENCES "app"."hr_fx_rates"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_fx_rates" ADD CONSTRAINT "hr_fx_rates_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_fx_rates" ADD CONSTRAINT "hr_fx_rates_entered_by_user_id_fkey" FOREIGN KEY ("entered_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_fx_rates" ADD CONSTRAINT "hr_fx_rates_route_fk" FOREIGN KEY ("organization_id","route_id") REFERENCES "app"."hr_pay_routes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_fx_rates" ADD CONSTRAINT "hr_fx_rates_month_fk" FOREIGN KEY ("organization_id","month_id") REFERENCES "app"."hr_months"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_groups" ADD CONSTRAINT "hr_groups_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_groups" ADD CONSTRAINT "hr_groups_default_route_fk" FOREIGN KEY ("organization_id","default_route_id") REFERENCES "app"."hr_pay_routes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_ledger" ADD CONSTRAINT "hr_ledger_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_ledger" ADD CONSTRAINT "hr_ledger_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_ledger" ADD CONSTRAINT "hr_ledger_month_fk" FOREIGN KEY ("organization_id","month_id") REFERENCES "app"."hr_months"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_ledger" ADD CONSTRAINT "hr_ledger_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_ledger" ADD CONSTRAINT "hr_ledger_route_fk" FOREIGN KEY ("organization_id","route_id") REFERENCES "app"."hr_pay_routes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_ledger" ADD CONSTRAINT "hr_ledger_corrects_month_fk" FOREIGN KEY ("organization_id","corrects_month_id") REFERENCES "app"."hr_months"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_monthly_inputs" ADD CONSTRAINT "hr_monthly_inputs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_monthly_inputs" ADD CONSTRAINT "hr_monthly_inputs_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_monthly_inputs" ADD CONSTRAINT "hr_monthly_inputs_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_months" ADD CONSTRAINT "hr_months_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_months" ADD CONSTRAINT "hr_months_confirmed_by_user_id_fkey" FOREIGN KEY ("confirmed_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_pay_routes" ADD CONSTRAINT "hr_pay_routes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_pay_routes" ADD CONSTRAINT "hr_pay_routes_payer_user_id_user_id_fkey" FOREIGN KEY ("payer_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_pay_routes" ADD CONSTRAINT "hr_pay_routes_intermediary_user_id_user_id_fkey" FOREIGN KEY ("intermediary_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_operator_user_id_user_id_fkey" FOREIGN KEY ("operator_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_paid_by_user_id_fkey" FOREIGN KEY ("paid_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_month_fk" FOREIGN KEY ("organization_id","month_id") REFERENCES "app"."hr_months"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_route_fk" FOREIGN KEY ("organization_id","route_id") REFERENCES "app"."hr_pay_routes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_payouts" ADD CONSTRAINT "hr_payouts_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD CONSTRAINT "hr_people_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD CONSTRAINT "hr_people_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_people" ADD CONSTRAINT "hr_people_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_person_groups" ADD CONSTRAINT "hr_person_groups_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_person_groups" ADD CONSTRAINT "hr_person_groups_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_person_groups" ADD CONSTRAINT "hr_person_groups_group_fk" FOREIGN KEY ("organization_id","group_id") REFERENCES "app"."hr_groups"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_proposals" ADD CONSTRAINT "hr_proposals_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_proposals" ADD CONSTRAINT "hr_proposals_requested_for_user_id_user_id_fkey" FOREIGN KEY ("requested_for_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_proposals" ADD CONSTRAINT "hr_proposals_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD CONSTRAINT "hr_questions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD CONSTRAINT "hr_questions_target_user_id_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD CONSTRAINT "hr_questions_asked_by_user_id_user_id_fkey" FOREIGN KEY ("asked_by_user_id") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD CONSTRAINT "hr_questions_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD CONSTRAINT "hr_questions_route_fk" FOREIGN KEY ("organization_id","route_id") REFERENCES "app"."hr_pay_routes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_questions" ADD CONSTRAINT "hr_questions_month_fk" FOREIGN KEY ("organization_id","month_id") REFERENCES "app"."hr_months"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_raise_rules" ADD CONSTRAINT "hr_raise_rules_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_raise_rules" ADD CONSTRAINT "hr_raise_rules_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_raise_rules" ADD CONSTRAINT "hr_raise_rules_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_raise_rules" ADD CONSTRAINT "hr_raise_rules_group_fk" FOREIGN KEY ("organization_id","group_id") REFERENCES "app"."hr_groups"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE SET NULL ("agent_id");--> statement-breakpoint
ALTER TABLE "app"."hr_settings" ADD CONSTRAINT "hr_settings_managers_conversation_fk" FOREIGN KEY ("organization_id","managers_conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE SET NULL ("managers_conversation_id");--> statement-breakpoint
ALTER TABLE "app"."hr_terms" ADD CONSTRAINT "hr_terms_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."hr_terms" ADD CONSTRAINT "hr_terms_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."hr_terms" ADD CONSTRAINT "hr_terms_person_fk" FOREIGN KEY ("organization_id","person_id") REFERENCES "app"."hr_people"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."hr_terms" ADD CONSTRAINT "hr_terms_route_fk" FOREIGN KEY ("organization_id","route_id") REFERENCES "app"."hr_pay_routes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."message_cards" DROP CONSTRAINT "message_cards_kind_check", ADD CONSTRAINT "message_cards_kind_check" CHECK ("kind" in ('work_zone','approval','report','artifact','automation','deployment','pr','generic','browser','task','hr'));