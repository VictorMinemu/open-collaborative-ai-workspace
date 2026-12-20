CREATE TABLE "app"."background_evidence" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"follow_up_id" uuid,
	"mission_id" uuid,
	"criterion_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"revision" integer NOT NULL,
	"outcome" text NOT NULL,
	"source_refs" jsonb DEFAULT '[]' NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_version" text,
	"human_confirmed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "background_evidence_follow_uq" UNIQUE("organization_id","follow_up_id","revision","criterion_id"),
	CONSTRAINT "background_evidence_mission_uq" UNIQUE("organization_id","mission_id","revision","criterion_id"),
	CONSTRAINT "background_evidence_refs_ck" CHECK (version>0 and revision>0 and num_nonnulls(follow_up_id,mission_id)=1 and outcome in ('met','pending','review','changed')
 and jsonb_array_length(source_refs)<=5 and (outcome<>'met' or jsonb_array_length(source_refs)>0))
);
--> statement-breakpoint
ALTER TABLE "app"."background_evidence" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."background_executions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"admitted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"task_id" uuid,
	"parent_event_id" uuid,
	"helper_id" uuid,
	"occurrence_id" uuid,
	"event_id" uuid NOT NULL CONSTRAINT "background_executions_event_uq" UNIQUE,
	"ordinal" integer NOT NULL,
	"approval_id" uuid,
	"connection_id" uuid NOT NULL,
	"lane_id" uuid NOT NULL,
	"model_revision" text NOT NULL,
	"assessment" jsonb,
	CONSTRAINT "background_executions_ordinal_uq" UNIQUE("organization_id","task_id","helper_id","ordinal"),
	CONSTRAINT "background_executions_review_uq" UNIQUE("organization_id","occurrence_id"),
	CONSTRAINT "background_executions_approval_uq" UNIQUE("organization_id","approval_id"),
	CONSTRAINT "background_executions_state_ck" CHECK (state in ('queued','claimed','admitted','completed','cancelled','uncertain')
 and ((state in ('completed','cancelled','uncertain'))=(finished_at is not null))
 and (state not in ('admitted','uncertain') or admitted_at is not null)
 and (state not in ('claimed','admitted') or (lease_id is not null and lease_until is not null))),
	CONSTRAINT "background_executions_binding_ck" CHECK (ordinal between 1 and 5 and
 ((helper_id is not null and task_id is not null and parent_event_id is not null and parent_event_id<>event_id and occurrence_id is null and assessment is null)
 or (occurrence_id is not null and ordinal=1 and num_nonnulls(helper_id,task_id,parent_event_id,approval_id)=0)))
);
--> statement-breakpoint
ALTER TABLE "app"."background_executions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."background_failures" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"automation_id" uuid,
	"run_id" uuid,
	"occurrence_id" uuid,
	"cause" text NOT NULL,
	"connection_kind" text,
	"server_id" uuid,
	"connection_id" uuid,
	"repaired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "background_failures_run_uq" UNIQUE("organization_id","run_id"),
	CONSTRAINT "background_failures_occurrence_uq" UNIQUE("organization_id","occurrence_id"),
	CONSTRAINT "background_failures_identity_ck" CHECK (num_nonnulls(run_id,occurrence_id)=1 and (run_id is null)=(automation_id is null)
 and cause in ('connection_lost','managed_connection_lost','source_unavailable','model_not_allowed','budget_exhausted','timed_out','outcome_unknown','delivery_failed') and
 ((cause='connection_lost' and connection_kind='member' and num_nonnulls(connection_id,server_id,connection_kind)=3)
 or (cause='managed_connection_lost' and connection_kind in ('organization','bot') and num_nonnulls(connection_id,server_id,connection_kind)=3)
 or (cause not in ('connection_lost','managed_connection_lost') and num_nonnulls(connection_id,server_id,connection_kind)=0)))
);
--> statement-breakpoint
ALTER TABLE "app"."background_failures" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."background_occurrences" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"admitted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"event_id" uuid DEFAULT uuidv7() NOT NULL CONSTRAINT "background_occurrences_event_uq" UNIQUE,
	"pulse_id" uuid,
	"follow_up_id" uuid,
	"revision" integer NOT NULL,
	"limit_version" integer,
	"slot" text NOT NULL,
	"cause" text NOT NULL,
	"scheduled_at" timestamp with time zone NOT NULL,
	"source_version" text,
	"outcome" text,
	"result_id" uuid,
	CONSTRAINT "background_occurrences_pulse_uq" UNIQUE("organization_id","pulse_id","revision","slot"),
	CONSTRAINT "background_occurrences_review_uq" UNIQUE("organization_id","follow_up_id","revision","slot"),
	CONSTRAINT "background_occurrences_actor_uq" UNIQUE("organization_id","user_id","agent_id","id"),
	CONSTRAINT "background_occurrences_state_ck" CHECK (state in ('queued','claimed','admitted','completed','cancelled','uncertain')
 and ((state in ('completed','cancelled','uncertain'))=(finished_at is not null))
 and (state not in ('admitted','uncertain') or admitted_at is not null)
 and (state not in ('claimed','admitted') or (lease_id is not null and lease_until is not null))),
	CONSTRAINT "background_occurrences_type_ck" CHECK (num_nonnulls(pulse_id,follow_up_id)=1 and revision>0 and (limit_version is null or limit_version>0)
 and (pulse_id is null or (cause='pulse' and limit_version is not null)) and cause in ('calendar','event','reminder','manual','pulse') and char_length(slot) between 1 and 200
 and (outcome is null or outcome in ('checked','no_change','outside_hours','unknown_cost','limit','held','busy','source_unavailable','interrupted','needs_review','model_unavailable')) and (state<>'completed' or outcome is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."background_occurrences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."background_requests" (
	"organization_id" uuid,
	"user_id" uuid,
	"request_id" uuid,
	"action_hash" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "background_requests_pkey" PRIMARY KEY("organization_id","user_id","request_id"),
	CONSTRAINT "background_requests_hash_ck" CHECK (action_hash ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "app"."background_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."follow_up_revisions" (
	"organization_id" uuid,
	"user_id" uuid,
	"agent_id" uuid,
	"revision" integer,
	"action_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"follow_up_id" uuid,
	"terms" jsonb NOT NULL,
	"model" jsonb,
	CONSTRAINT "follow_up_revisions_pkey" PRIMARY KEY("organization_id","user_id","agent_id","follow_up_id","revision"),
	CONSTRAINT "follow_up_revisions_hash_ck" CHECK (revision>0 and action_hash ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "follow_up_revisions_shape_ck" CHECK (terms ?& array['source','criteria','objective','actions','timeZone','assessment','reviewDays','reminderDays','requiresApproval']
 and jsonb_array_length(terms->'criteria') between 1 and 8 and terms->'source'->>'kind' in ('date','board','mail','webhook'))
);
--> statement-breakpoint
ALTER TABLE "app"."follow_up_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."follow_ups" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" uuid,
	"confirmed_at" timestamp with time zone,
	"next_review_at" timestamp with time zone,
	"next_reminder_at" timestamp with time zone,
	"last_reminder_at" timestamp with time zone,
	"last_cursor" text,
	"pending_cursor" text,
	"pending_at" timestamp with time zone,
	"last_result" text,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "follow_ups_actor_uq" UNIQUE("organization_id","user_id","agent_id","id"),
	CONSTRAINT "follow_ups_terms_ck" CHECK (version>=revision and revision>0 and status in ('draft','active','paused','ready','closed','stopped')
 and source_kind in ('date','board','mail','webhook') and (source_kind='date')=(source_id is null)
 and (status not in ('active','ready','closed','paused') or confirmed_at is not null)
 and (status <> 'draft' or confirmed_at is null)
 and (status in ('active','ready') or num_nonnulls(next_review_at,next_reminder_at,pending_at)=0)
 and (pending_cursor is null)=(pending_at is null) and (last_result is null or last_result in ('checked','no_change','outside_hours','unknown_cost','limit','held','busy','source_unavailable','interrupted','needs_review','model_unavailable')))
);
--> statement-breakpoint
ALTER TABLE "app"."follow_ups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."helper_batches" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"parent_event_id" uuid NOT NULL,
	"ready_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "helper_batches_task_uq" UNIQUE("organization_id","task_id","parent_event_id","id"),
	CONSTRAINT "helper_batches_consumed_ck" CHECK (consumed_at is null or ready_at is not null)
);
--> statement-breakpoint
ALTER TABLE "app"."helper_batches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."mission_revisions" (
	"organization_id" uuid,
	"user_id" uuid,
	"agent_id" uuid,
	"revision" integer,
	"action_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"mission_id" uuid,
	"plan" jsonb NOT NULL,
	"max_turns" integer NOT NULL,
	"max_hours" integer NOT NULL,
	CONSTRAINT "mission_revisions_pkey" PRIMARY KEY("organization_id","user_id","agent_id","mission_id","revision"),
	CONSTRAINT "mission_revisions_hash_ck" CHECK (revision>0 and action_hash ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "mission_revisions_plan_ck" CHECK (max_turns>0 and max_hours>0 and plan ?& array['criteria','steps','objective','assumptions']
 and jsonb_array_length(plan->'criteria') between 3 and 5 and jsonb_array_length(plan->'steps') between 1 and 12 and jsonb_array_length(plan->'assumptions')<=8)
);
--> statement-breakpoint
ALTER TABLE "app"."mission_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."missions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"step" integer DEFAULT 1 NOT NULL,
	"root_message_id" uuid,
	"task_id" uuid,
	"proposed_by_event_id" uuid,
	"status" text DEFAULT 'draft' NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "missions_actor_uq" UNIQUE("organization_id","user_id","agent_id","id"),
	CONSTRAINT "missions_task_uq" UNIQUE("organization_id","task_id"),
	CONSTRAINT "missions_state_ck" CHECK (version>=revision and revision>0 and step between 1 and 12 and status in ('draft','declined','accepted')
 and (status='accepted')=(task_id is not null) and (status='draft')=(decided_at is null))
);
--> statement-breakpoint
ALTER TABLE "app"."missions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."pulse_days" (
	"organization_id" uuid,
	"user_id" uuid,
	"day" date,
	"held_micros" bigint DEFAULT 0 NOT NULL,
	"spent_micros" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "pulse_days_pkey" PRIMARY KEY("organization_id","user_id","day"),
	CONSTRAINT "pulse_days_balance_ck" CHECK (held_micros>=0 and spent_micros>=0 and held_micros+spent_micros<=9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."pulse_enrollments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"settings" jsonb NOT NULL,
	"meter_hash" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"next_due_at" timestamp with time zone,
	"last_slot" text,
	"last_checked_at" timestamp with time zone,
	"last_result" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_enrollments_actor_uq" UNIQUE("organization_id","user_id","agent_id"),
	CONSTRAINT "pulse_enrollments_id_uq" UNIQUE("organization_id","user_id","agent_id","id"),
	CONSTRAINT "pulse_enrollments_version_ck" CHECK (version>0 and enabled=(next_due_at is not null) and (last_result is null or last_result in ('checked','no_change','outside_hours','unknown_cost','limit','held','busy','source_unavailable','interrupted','needs_review','model_unavailable'))),
	CONSTRAINT "pulse_enrollments_settings_ck" CHECK (jsonb_typeof(settings)='object' and settings ?& array['start','end','days','timeZone','intervalMinutes']
 and jsonb_typeof(settings->'days')='array' and jsonb_array_length(settings->'days') between 1 and 7
 and (settings->>'intervalMinutes')::int between 5 and 1440 and settings->>'start' <> settings->>'end')
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."pulse_limits" (
	"organization_id" uuid,
	"user_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"daily_micros" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "pulse_limits_pkey" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "pulse_limits_bounds_ck" CHECK (version>0 and daily_micros between 0 and 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_limits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."pulse_reservations" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"generation_id" uuid PRIMARY KEY,
	"occurrence_id" uuid NOT NULL,
	"day" date NOT NULL,
	"price_revision" text NOT NULL,
	"model_revision" text NOT NULL,
	"limit_version" integer NOT NULL,
	"maximum_micros" bigint NOT NULL,
	"charged_micros" bigint DEFAULT 0 NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"state" text DEFAULT 'held' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "pulse_reservations_occurrence_uq" UNIQUE("organization_id","occurrence_id"),
	CONSTRAINT "pulse_reservations_amount_ck" CHECK (state in ('held','settled','released','uncertain') and limit_version>0 and maximum_micros between 1 and 9007199254740991
 and charged_micros between 0 and maximum_micros and (state='settled' or charged_micros=0)
 and (state in ('released','settled'))=(settled_at is not null)
 and ((state='settled' and num_nonnulls(input_tokens,output_tokens)=2 and input_tokens>=0 and output_tokens>=0) or (state<>'settled' and num_nonnulls(input_tokens,output_tokens)=0)))
);
--> statement-breakpoint
ALTER TABLE "app"."pulse_reservations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."routine_bindings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"template_id" text NOT NULL,
	"source_scope" text DEFAULT 'workspace' NOT NULL,
	"notify_done" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"request_id" uuid NOT NULL,
	"pending_approval_id" uuid,
	"automation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routine_bindings_template_uq" UNIQUE("organization_id","user_id","agent_id","template_id"),
	CONSTRAINT "routine_bindings_request_uq" UNIQUE("organization_id","user_id","request_id"),
	CONSTRAINT "routine_bindings_automation_uq" UNIQUE("organization_id","automation_id"),
	CONSTRAINT "routine_bindings_approval_uq" UNIQUE("organization_id","pending_approval_id"),
	CONSTRAINT "routine_bindings_template_ck" CHECK (version>0 and source_scope in ('workspace','memory') and template_id in ('morning','monday','ideas') and num_nonnulls(pending_approval_id,automation_id)=1)
);
--> statement-breakpoint
ALTER TABLE "app"."routine_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."task_helpers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"parent_event_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"slot" integer NOT NULL,
	"name" text NOT NULL,
	"normalized_name" text NOT NULL,
	"assignment" text NOT NULL,
	"source_refs" jsonb DEFAULT '[]' NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"recheck_at" timestamp with time zone DEFAULT now()+interval '1 minute' NOT NULL,
	"sequence" integer DEFAULT 0 NOT NULL,
	"mailbox" jsonb DEFAULT '[]' NOT NULL,
	"claims" jsonb DEFAULT '[]' NOT NULL,
	"approval_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_helpers_slot_uq" UNIQUE("organization_id","task_id","slot"),
	CONSTRAINT "task_helpers_name_uq" UNIQUE("organization_id","task_id","normalized_name"),
	CONSTRAINT "task_helpers_parent_uq" UNIQUE("organization_id","task_id","parent_event_id","id"),
	CONSTRAINT "task_helpers_limits_ck" CHECK (slot between 1 and 5 and sequence between 0 and 5 and status in ('queued','running','waiting','approval','complete','unresolved','interrupted','expired','stopped')
 and char_length(name) between 1 and 40 and char_length(normalized_name) between 1 and 120 and char_length(assignment) between 1 and 500
 and jsonb_array_length(source_refs)<=5 and jsonb_array_length(mailbox)<=8 and jsonb_array_length(claims)<=8
 and (status<>'complete' or jsonb_array_length(claims)>0) and (status<>'approval' or approval_id is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."task_helpers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "background_scope_hash" text;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "private_kind" text;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "routine_template" text;--> statement-breakpoint
ALTER TABLE "app"."bot_tasks" ADD COLUMN "mission_attached" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."bot_tasks" ADD COLUMN "helpers_attached" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_background_uq" UNIQUE("organization_id","agent_id","user_id","conversation_id","event_id");--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_helper_task_uq" UNIQUE("organization_id","agent_id","user_id","conversation_id","task_id","event_id");--> statement-breakpoint
ALTER TABLE "app"."agents" ADD CONSTRAINT "agents_background_owner_uq" UNIQUE("organization_id","id","owner_user_id");--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD CONSTRAINT "approval_requests_background_uq" UNIQUE("organization_id","id","requested_for_user_id","requested_by_agent_id");--> statement-breakpoint
ALTER TABLE "app"."automation_runs" ADD CONSTRAINT "automation_runs_background_uq" UNIQUE("organization_id","automation_id","id");--> statement-breakpoint
ALTER TABLE "app"."automations" ADD CONSTRAINT "automations_background_uq" UNIQUE("organization_id","id","agent_id","run_as_user_id");--> statement-breakpoint
ALTER TABLE "app"."bot_tasks" ADD CONSTRAINT "bot_tasks_background_uq" UNIQUE("organization_id","id","agent_id","requester_user_id","conversation_id");--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_background_anchor_uq" UNIQUE("organization_id","conversation_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "background_executions_active_uq" ON "app"."background_executions" ("organization_id","helper_id") WHERE state in ('queued','claimed','admitted');--> statement-breakpoint
CREATE INDEX "background_executions_leases_idx" ON "app"."background_executions" ("lease_until","id") WHERE state in ('queued','claimed','admitted');--> statement-breakpoint
CREATE INDEX "background_executions_age_idx" ON "app"."background_executions" ("finished_at");--> statement-breakpoint
CREATE INDEX "background_failures_history_idx" ON "app"."background_failures" ("organization_id","automation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "background_occurrences_active_pulse_uq" ON "app"."background_occurrences" ("organization_id","pulse_id") WHERE pulse_id is not null and state in ('queued','claimed','admitted');--> statement-breakpoint
CREATE UNIQUE INDEX "background_occurrences_active_uq" ON "app"."background_occurrences" ("organization_id","follow_up_id") WHERE state in ('queued','claimed','admitted');--> statement-breakpoint
CREATE INDEX "background_occurrences_leases_idx" ON "app"."background_occurrences" ("lease_until","id") WHERE state in ('queued','claimed','admitted');--> statement-breakpoint
CREATE INDEX "background_occurrences_history_idx" ON "app"."background_occurrences" ("organization_id","follow_up_id","finished_at");--> statement-breakpoint
CREATE INDEX "background_occurrences_age_idx" ON "app"."background_occurrences" ("finished_at");--> statement-breakpoint
CREATE INDEX "background_requests_age_idx" ON "app"."background_requests" ("created_at");--> statement-breakpoint
CREATE INDEX "follow_ups_due_idx" ON "app"."follow_ups" ((least(next_review_at,next_reminder_at,pending_at)),"id") WHERE status in ('active','ready');--> statement-breakpoint
CREATE INDEX "follow_ups_source_idx" ON "app"."follow_ups" ("organization_id","source_kind","source_id","id") WHERE status in ('active','ready');--> statement-breakpoint
CREATE INDEX "follow_ups_list_idx" ON "app"."follow_ups" ("organization_id","user_id","agent_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "helper_batches_pending_uq" ON "app"."helper_batches" ("organization_id","task_id") WHERE consumed_at is null;--> statement-breakpoint
CREATE INDEX "pulse_enrollments_due_idx" ON "app"."pulse_enrollments" ("next_due_at","id") WHERE enabled;--> statement-breakpoint
CREATE INDEX "pulse_reservations_reconcile_idx" ON "app"."pulse_reservations" ("organization_id","user_id","day","state");--> statement-breakpoint
CREATE INDEX "task_helpers_recheck_idx" ON "app"."task_helpers" ("recheck_at","id") WHERE status in ('queued','running','approval','waiting');--> statement-breakpoint
ALTER TABLE "app"."background_evidence" ADD CONSTRAINT "background_evidence_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_evidence" ADD CONSTRAINT "background_evidence_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_evidence" ADD CONSTRAINT "background_evidence_follow_fk" FOREIGN KEY ("organization_id","user_id","agent_id","follow_up_id","revision") REFERENCES "app"."follow_up_revisions"("organization_id","user_id","agent_id","follow_up_id","revision") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_evidence" ADD CONSTRAINT "background_evidence_mission_fk" FOREIGN KEY ("organization_id","user_id","agent_id","mission_id","revision") REFERENCES "app"."mission_revisions"("organization_id","user_id","agent_id","mission_id","revision") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_executions" ADD CONSTRAINT "background_executions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_executions" ADD CONSTRAINT "background_executions_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_executions" ADD CONSTRAINT "background_executions_occurrence_fk" FOREIGN KEY ("organization_id","user_id","agent_id","occurrence_id") REFERENCES "app"."background_occurrences"("organization_id","user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_executions" ADD CONSTRAINT "background_executions_task_fk" FOREIGN KEY ("organization_id","task_id","agent_id","user_id","conversation_id") REFERENCES "app"."bot_tasks"("organization_id","id","agent_id","requester_user_id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_executions" ADD CONSTRAINT "background_executions_task_turn_fk" FOREIGN KEY ("organization_id","agent_id","user_id","conversation_id","task_id","event_id") REFERENCES "app"."agent_turns"("organization_id","agent_id","user_id","conversation_id","task_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_executions" ADD CONSTRAINT "background_executions_approval_fk" FOREIGN KEY ("organization_id","approval_id","user_id","agent_id") REFERENCES "app"."approval_requests"("organization_id","id","requested_for_user_id","requested_by_agent_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_executions" ADD CONSTRAINT "background_executions_helper_fk" FOREIGN KEY ("organization_id","task_id","parent_event_id","helper_id") REFERENCES "app"."task_helpers"("organization_id","task_id","parent_event_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_executions" ADD CONSTRAINT "background_executions_event_fk" FOREIGN KEY ("organization_id","agent_id","user_id","conversation_id","event_id") REFERENCES "app"."agent_turns"("organization_id","agent_id","user_id","conversation_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_failures" ADD CONSTRAINT "background_failures_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_failures" ADD CONSTRAINT "background_failures_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_failures" ADD CONSTRAINT "background_failures_automation_fk" FOREIGN KEY ("organization_id","automation_id","agent_id","user_id") REFERENCES "app"."automations"("organization_id","id","agent_id","run_as_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_failures" ADD CONSTRAINT "background_failures_occurrence_fk" FOREIGN KEY ("organization_id","user_id","agent_id","occurrence_id") REFERENCES "app"."background_occurrences"("organization_id","user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_failures" ADD CONSTRAINT "background_failures_run_fk" FOREIGN KEY ("organization_id","automation_id","run_id") REFERENCES "app"."automation_runs"("organization_id","automation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_occurrences" ADD CONSTRAINT "background_occurrences_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_occurrences" ADD CONSTRAINT "background_occurrences_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_occurrences" ADD CONSTRAINT "background_occurrences_pulse_fk" FOREIGN KEY ("organization_id","user_id","agent_id","pulse_id") REFERENCES "app"."pulse_enrollments"("organization_id","user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_occurrences" ADD CONSTRAINT "background_occurrences_revision_fk" FOREIGN KEY ("organization_id","user_id","agent_id","follow_up_id","revision") REFERENCES "app"."follow_up_revisions"("organization_id","user_id","agent_id","follow_up_id","revision") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_requests" ADD CONSTRAINT "background_requests_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."background_requests" ADD CONSTRAINT "background_requests_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."follow_up_revisions" ADD CONSTRAINT "follow_up_revisions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."follow_up_revisions" ADD CONSTRAINT "follow_up_revisions_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."follow_up_revisions" ADD CONSTRAINT "follow_up_revisions_agreement_fk" FOREIGN KEY ("organization_id","user_id","agent_id","follow_up_id") REFERENCES "app"."follow_ups"("organization_id","user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."follow_ups" ADD CONSTRAINT "follow_ups_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."follow_ups" ADD CONSTRAINT "follow_ups_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."follow_ups" ADD CONSTRAINT "follow_ups_personal_fk" FOREIGN KEY ("organization_id","agent_id","user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."follow_ups" ADD CONSTRAINT "follow_ups_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."helper_batches" ADD CONSTRAINT "helper_batches_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."helper_batches" ADD CONSTRAINT "helper_batches_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."helper_batches" ADD CONSTRAINT "helper_batches_task_fk" FOREIGN KEY ("organization_id","task_id","agent_id","user_id","conversation_id") REFERENCES "app"."bot_tasks"("organization_id","id","agent_id","requester_user_id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."helper_batches" ADD CONSTRAINT "helper_batches_task_turn_fk" FOREIGN KEY ("organization_id","agent_id","user_id","conversation_id","task_id","parent_event_id") REFERENCES "app"."agent_turns"("organization_id","agent_id","user_id","conversation_id","task_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mission_revisions" ADD CONSTRAINT "mission_revisions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mission_revisions" ADD CONSTRAINT "mission_revisions_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."mission_revisions" ADD CONSTRAINT "mission_revisions_mission_fk" FOREIGN KEY ("organization_id","user_id","agent_id","mission_id") REFERENCES "app"."missions"("organization_id","user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."missions" ADD CONSTRAINT "missions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."missions" ADD CONSTRAINT "missions_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."missions" ADD CONSTRAINT "missions_conversation_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."missions" ADD CONSTRAINT "missions_task_fk" FOREIGN KEY ("organization_id","task_id","agent_id","user_id","conversation_id") REFERENCES "app"."bot_tasks"("organization_id","id","agent_id","requester_user_id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."missions" ADD CONSTRAINT "missions_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."missions" ADD CONSTRAINT "missions_root_fk" FOREIGN KEY ("organization_id","conversation_id","root_message_id") REFERENCES "app"."messages"("organization_id","conversation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."missions" ADD CONSTRAINT "missions_proposer_fk" FOREIGN KEY ("organization_id","agent_id","user_id","conversation_id","proposed_by_event_id") REFERENCES "app"."agent_turns"("organization_id","agent_id","user_id","conversation_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_days" ADD CONSTRAINT "pulse_days_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_days" ADD CONSTRAINT "pulse_days_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ADD CONSTRAINT "pulse_enrollments_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ADD CONSTRAINT "pulse_enrollments_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ADD CONSTRAINT "pulse_enrollments_personal_fk" FOREIGN KEY ("organization_id","agent_id","user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_enrollments" ADD CONSTRAINT "pulse_enrollments_limit_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."pulse_limits"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_limits" ADD CONSTRAINT "pulse_limits_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_limits" ADD CONSTRAINT "pulse_limits_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_reservations" ADD CONSTRAINT "pulse_reservations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_reservations" ADD CONSTRAINT "pulse_reservations_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_reservations" ADD CONSTRAINT "pulse_reservations_occurrence_fk" FOREIGN KEY ("organization_id","user_id","agent_id","occurrence_id") REFERENCES "app"."background_occurrences"("organization_id","user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."pulse_reservations" ADD CONSTRAINT "pulse_reservations_day_fk" FOREIGN KEY ("organization_id","user_id","day") REFERENCES "app"."pulse_days"("organization_id","user_id","day") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."routine_bindings" ADD CONSTRAINT "routine_bindings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."routine_bindings" ADD CONSTRAINT "routine_bindings_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."routine_bindings" ADD CONSTRAINT "routine_bindings_personal_fk" FOREIGN KEY ("organization_id","agent_id","user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."routine_bindings" ADD CONSTRAINT "routine_bindings_automation_fk" FOREIGN KEY ("organization_id","automation_id","agent_id","user_id") REFERENCES "app"."automations"("organization_id","id","agent_id","run_as_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."routine_bindings" ADD CONSTRAINT "routine_bindings_approval_fk" FOREIGN KEY ("organization_id","pending_approval_id","user_id","agent_id") REFERENCES "app"."approval_requests"("organization_id","id","requested_for_user_id","requested_by_agent_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."task_helpers" ADD CONSTRAINT "task_helpers_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."task_helpers" ADD CONSTRAINT "task_helpers_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."task_helpers" ADD CONSTRAINT "task_helpers_task_fk" FOREIGN KEY ("organization_id","task_id","agent_id","user_id","conversation_id") REFERENCES "app"."bot_tasks"("organization_id","id","agent_id","requester_user_id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."task_helpers" ADD CONSTRAINT "task_helpers_task_turn_fk" FOREIGN KEY ("organization_id","agent_id","user_id","conversation_id","task_id","parent_event_id") REFERENCES "app"."agent_turns"("organization_id","agent_id","user_id","conversation_id","task_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."task_helpers" ADD CONSTRAINT "task_helpers_approval_fk" FOREIGN KEY ("organization_id","approval_id","user_id","agent_id") REFERENCES "app"."approval_requests"("organization_id","id","requested_for_user_id","requested_by_agent_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."task_helpers" ADD CONSTRAINT "task_helpers_batch_fk" FOREIGN KEY ("organization_id","task_id","parent_event_id","batch_id") REFERENCES "app"."helper_batches"("organization_id","task_id","parent_event_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_private_ck" CHECK ("private_kind" is null or ("private_kind"='helper' and "task_id" is not null) or ("private_kind"='review' and "task_id" is null));--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_routine_ck" CHECK (routine_template is null or (routine_template in ('morning','monday','ideas') and target_kind='dm' and schedule_kind='cron' and ends_on is null and action_kind='agent_turn'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_source_ref_check", ADD CONSTRAINT "notices_source_ref_check" CHECK (("source_ref_type" is null) = ("source_ref_id" is null)
        and ("source_ref_type" is null or "source_ref_type" in ('agent_turn','automation','automation_run','bot_task','pool_account','conversation','follow_up')));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector','skill','skill_review','follow_up')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" = 'account_pool' and "link_conversation_id" is null and "link_ref_id" is null))));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."background_evidence" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."background_executions" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."background_failures" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."background_occurrences" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."background_requests" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."follow_up_revisions" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."follow_ups" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_personal" ON "app"."follow_ups" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (true) WITH CHECK (exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."helper_batches" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."mission_revisions" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."missions" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_days" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_enrollments" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_personal" ON "app"."pulse_enrollments" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (true) WITH CHECK (exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_limits" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."pulse_reservations" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."routine_bindings" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));--> statement-breakpoint
CREATE POLICY "background_personal" ON "app"."routine_bindings" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (true) WITH CHECK (exists(select 1 from app.agents a where a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     and a.id=agent_id and a.scope='personal' and a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid));--> statement-breakpoint
CREATE POLICY "background_owner" ON "app"."task_helpers" AS RESTRICTIVE FOR ALL TO "ocw_app" USING (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null)) WITH CHECK (user_id=nullif(current_setting('app.user_id',true),'')::uuid and exists (
 select 1 from app.org_members m where m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 and m.user_id=nullif(current_setting('app.user_id',true),'')::uuid and m.deactivated_at is null));