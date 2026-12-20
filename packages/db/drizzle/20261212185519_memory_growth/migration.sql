CREATE TABLE "app"."memory_growth_completions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"last_local_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_completion_receipt_uq" UNIQUE("organization_id","work_session_id","last_local_seq"),
	CONSTRAINT "growth_completion_seq_ck" CHECK ("last_local_seq">=0)
);
--> statement-breakpoint
CREATE TABLE "app"."memory_growth_evidence" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"message_id" uuid,
	"work_prompt_id" uuid,
	"revision" integer NOT NULL,
	"scope_id" uuid,
	"skill_id" uuid,
	"skill_version_id" uuid,
	"signal" text,
	"reaction_id" uuid,
	"reacted_at" timestamp with time zone,
	"source_digest" text NOT NULL,
	"pattern_key" text,
	"observed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '30 days' NOT NULL,
	CONSTRAINT "growth_evidence_shape_ck" CHECK (num_nonnulls("message_id","work_prompt_id")=1 and "revision">0 and "expires_at">"created_at" and "purpose" in ('private','style','shared','completion')
 and (("purpose"='shared')=("scope_id" is not null)) and ("signal" is null or "signal" in ('correction','instruction','edit','down'))
 and (("skill_id" is null)=("skill_version_id" is null)) and (("signal" is null)=("skill_id" is null))
 and (("reaction_id" is null)=("reacted_at" is null)) and (("signal" is not distinct from 'down')=("reaction_id" is not null))),
	CONSTRAINT "growth_evidence_digest_ck" CHECK ("source_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "growth_evidence_pattern_ck" CHECK ("pattern_key" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."memory_growth_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"trigger" text NOT NULL,
	"window_start" timestamp with time zone,
	"window_end" timestamp with time zone,
	"work_session_id" uuid,
	"last_local_seq" bigint,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"skipped_windows" integer DEFAULT 0 NOT NULL,
	"changes" jsonb DEFAULT '[]' NOT NULL,
	"source_digest" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_at" timestamp with time zone,
	CONSTRAINT "growth_runs_owner_id_uq" UNIQUE("organization_id","owner_user_id","agent_id","id"),
	CONSTRAINT "growth_runs_source_ck" CHECK (("trigger"='nightly' and "window_start" is not null and "window_end" is not null and "window_end">"window_start" and "window_end"<="window_start"+interval '24 hours' and "work_session_id" is null and "last_local_seq" is null)
   or ("trigger"='completion' and "window_start" is null and "window_end" is null and "work_session_id" is not null and "last_local_seq" is not null)),
	CONSTRAINT "growth_runs_state_ck" CHECK ("state" in ('queued','running','completed','skipped','stale','incomplete','deferred','refused') and "revision">0 and "skipped_windows">=0 and jsonb_typeof("changes")='array' and jsonb_array_length("changes")<=32),
	CONSTRAINT "growth_runs_digest_ck" CHECK ("source_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "growth_runs_reason_ck" CHECK ("reason" in ('no_sources','model_unavailable','policy_changed','quota','consent_changed','interrupted','invalid_output','source_changed','access_lost','limit','expired','no_examples','conflict','no_delivery','unsafe','deferred'))
);
--> statement-breakpoint
CREATE TABLE "app"."memory_growth_settings" (
	"organization_id" uuid,
	"owner_user_id" uuid,
	"agent_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"memory" boolean DEFAULT false NOT NULL,
	"style" boolean DEFAULT false NOT NULL,
	"patterns" boolean DEFAULT false NOT NULL,
	"skills" boolean DEFAULT false NOT NULL,
	"completions" boolean DEFAULT false NOT NULL,
	"shared_scope_id" uuid,
	"model" jsonb,
	"allow_metered" boolean DEFAULT false NOT NULL,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"enrolled_at" timestamp with time zone,
	"next_run" timestamp with time zone,
	"reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_growth_settings_pkey" PRIMARY KEY("organization_id","owner_user_id","agent_id"),
	CONSTRAINT "growth_settings_model_ck" CHECK ("model" is null or coalesce(jsonb_typeof("model")='object' and "model"->>'backend' in ('org_key','mock') and char_length("model"->>'provider') between 1 and 64 and char_length("model"->>'modelId') between 1 and 256 and octet_length("model"::text)<=1024 and ("model" - 'backend' - 'provider' - 'modelId')='{}'::jsonb,false)),
	CONSTRAINT "growth_settings_consent_ck" CHECK ("revision">0 and char_length("time_zone") between 1 and 100 and (not "enabled" or
  ("model" is not null and "enrolled_at" is not null and "next_run" is not null and
  ("model"->>'backend'='mock' or "allow_metered") and (not "completions" or "skills")
  and ("memory" or "style" or "patterns" or "skills" or "shared_scope_id" is not null)))),
	CONSTRAINT "growth_settings_reason_ck" CHECK ("reason" in ('no_sources','model_unavailable','policy_changed','quota','consent_changed','interrupted','invalid_output','source_changed','access_lost','limit','expired','no_examples','conflict','no_delivery','unsafe','deferred'))
);
--> statement-breakpoint
CREATE TABLE "app"."memory_growth_steps" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"day" date NOT NULL,
	"model" jsonb NOT NULL,
	"source_digest" text NOT NULL,
	"state" text DEFAULT 'reserved' NOT NULL,
	"reason" text,
	"usage" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_step_run_purpose_uq" UNIQUE("run_id","purpose"),
	CONSTRAINT "growth_step_owner_run_id_uq" UNIQUE("organization_id","owner_user_id","agent_id","run_id","id"),
	CONSTRAINT "growth_step_shape_ck" CHECK ("purpose" in ('private','style','shared','completion','baseline','candidate') and "state" in ('reserved','dispatching','accounted','completed','incomplete','refused') and coalesce(jsonb_typeof("model")='object' and "model"->>'backend' in ('org_key','mock') and char_length("model"->>'provider') between 1 and 64 and char_length("model"->>'modelId') between 1 and 256 and octet_length("model"::text)<=1024 and ("model" - 'backend' - 'provider' - 'modelId')='{}'::jsonb,false) and ("usage" is null or (jsonb_typeof("usage")='object' and octet_length("usage"::text)<=512 and ("usage"-'inputTokens'-'outputTokens'-'estimated'-'cachedInputTokens'-'reasoningTokens')='{}'::jsonb))),
	CONSTRAINT "growth_step_digest_ck" CHECK ("source_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "growth_step_reason_ck" CHECK ("reason" in ('no_sources','model_unavailable','policy_changed','quota','consent_changed','interrupted','invalid_output','source_changed','access_lost','limit','expired','no_examples','conflict','no_delivery','unsafe','deferred'))
);
--> statement-breakpoint
CREATE TABLE "app"."memory_growth_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"action" text NOT NULL,
	"scope_id" uuid,
	"skill_id" uuid,
	"base_version_id" uuid,
	"dedupe_key" text NOT NULL,
	"digest" text NOT NULL,
	"evidence_ids" uuid[] NOT NULL,
	"observations" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"payload" jsonb,
	"approval_request_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '30 days' NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "growth_suggestions_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "growth_suggestions_owner_run_id_uq" UNIQUE("organization_id","owner_user_id","agent_id","run_id","id"),
	CONSTRAINT "growth_suggestions_shape_ck" CHECK ("action" in ('memory','style','skill','automation','improvement') and "state" in ('pending','declined','expired','applied','stale','incomplete') and "expires_at">"created_at" and "observations">=0 and cardinality("evidence_ids")<=300 and ("state"<>'pending' or cardinality("evidence_ids")>0)
   and (("action"='improvement')=("skill_id" is not null)) and (("skill_id" is null)=("base_version_id" is null))
   and ("action" not in ('skill','automation') or "observations">=3)
   and ("payload" is null or (jsonb_typeof("payload")='object' and octet_length("payload"::text)<=131072))),
	CONSTRAINT "growth_suggestions_key_ck" CHECK ("dedupe_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "growth_suggestions_digest_ck" CHECK ("digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."memory_spill_links" (
	"organization_id" uuid,
	"scope_id" uuid NOT NULL,
	"root_file_id" uuid,
	"root_version" integer,
	"topic_file_id" uuid NOT NULL,
	"topic_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_spill_links_pkey" PRIMARY KEY("organization_id","root_file_id","root_version"),
	CONSTRAINT "memory_spill_topic_uq" UNIQUE("organization_id","topic_file_id"),
	CONSTRAINT "memory_spill_shape_ck" CHECK ("root_file_id"<>"topic_file_id" and "root_version">0 and "topic_version"=1)
);
--> statement-breakpoint
CREATE TABLE "app"."skill_growth_evaluations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"suggestion_id" uuid NOT NULL CONSTRAINT "growth_eval_suggestion_uq" UNIQUE,
	"skill_id" uuid NOT NULL,
	"base_version_id" uuid NOT NULL,
	"base_hash" text NOT NULL,
	"candidate_hash" text NOT NULL,
	"example_revision" integer NOT NULL,
	"example_ids" uuid[] NOT NULL,
	"model" jsonb NOT NULL,
	"baseline_step_id" uuid,
	"candidate_step_id" uuid,
	"scores" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_eval_base_ck" CHECK ("base_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "growth_eval_candidate_ck" CHECK ("candidate_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "growth_eval_shape_ck" CHECK ("example_revision">=0 and cardinality("example_ids")<=8 and coalesce(jsonb_typeof("model")='object' and "model"->>'backend' in ('org_key','mock') and char_length("model"->>'provider') between 1 and 64 and char_length("model"->>'modelId') between 1 and 256 and octet_length("model"::text)<=1024 and ("model" - 'backend' - 'provider' - 'modelId')='{}'::jsonb,false) and jsonb_typeof("scores")='object' and octet_length("scores"::text)<=8192 and ("scores"->>'status' in ('incomplete','no_examples','stale') or ("scores"->>'status'='complete' and "baseline_step_id" is not null and "candidate_step_id" is not null and "baseline_step_id"<>"candidate_step_id")))
);
--> statement-breakpoint
CREATE TABLE "app"."skill_growth_examples" (
	"organization_id" uuid,
	"skill_id" uuid,
	"author_user_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"examples" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_growth_examples_pkey" PRIMARY KEY("organization_id","skill_id"),
	CONSTRAINT "growth_examples_shape_ck" CHECK ("revision">0 and jsonb_typeof("examples")='array' and jsonb_array_length("examples")<=8 and octet_length("examples"::text)<=65536)
);
--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "growth_suggestion_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."memory_proposals" ADD COLUMN "growth_suggestion_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."memory_proposals" ADD COLUMN "spill" jsonb;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "learning_input" text;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "learning_feedback" text;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "learning_invocation_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD COLUMN "growth_suggestion_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."skill_reviews" ADD COLUMN "growth_suggestion_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."skill_uses" ADD COLUMN "message_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."skill_uses" ADD COLUMN "work_prompt_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "learning_input" text;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "learning_feedback" text;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "learning_skill_version_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD COLUMN "applied_skill_version_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ALTER COLUMN "event_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agents" ADD CONSTRAINT "agents_growth_owner_uq" UNIQUE("organization_id","id","owner_user_id");--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD CONSTRAINT "approval_requests_org_id_uq" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."memory_scopes" ADD CONSTRAINT "memory_scopes_org_id_uq" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_versions" ADD CONSTRAINT "skill_versions_org_skill_id_uq" UNIQUE("organization_id","skill_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompts_org_id_uq" UNIQUE("organization_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_drafts_growth_uq" ON "app"."automation_drafts" ("organization_id","growth_suggestion_id") WHERE growth_suggestion_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_evidence_source_uq" ON "app"."memory_growth_evidence" ("run_id","purpose",coalesce("message_id","work_prompt_id"),coalesce("pattern_key",''));--> statement-breakpoint
CREATE INDEX "growth_evidence_pattern_idx" ON "app"."memory_growth_evidence" ("organization_id","owner_user_id","agent_id","pattern_key","observed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_runs_night_uq" ON "app"."memory_growth_runs" ("organization_id","owner_user_id","agent_id","window_end") WHERE trigger='nightly';--> statement-breakpoint
CREATE UNIQUE INDEX "growth_runs_completion_uq" ON "app"."memory_growth_runs" ("organization_id","owner_user_id","work_session_id","last_local_seq") WHERE trigger='completion';--> statement-breakpoint
CREATE INDEX "growth_runs_owner_history_idx" ON "app"."memory_growth_runs" ("organization_id","owner_user_id","agent_id","created_at","id");--> statement-breakpoint
CREATE INDEX "growth_settings_due_idx" ON "app"."memory_growth_settings" ("next_run","agent_id") WHERE enabled;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_step_daily_purpose_uq" ON "app"."memory_growth_steps" ("organization_id","owner_user_id","day","purpose");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_suggestions_pending_uq" ON "app"."memory_growth_suggestions" ("organization_id","owner_user_id","agent_id","action","dedupe_key") WHERE state='pending';--> statement-breakpoint
CREATE UNIQUE INDEX "growth_suggestions_approval_uq" ON "app"."memory_growth_suggestions" ("organization_id","approval_request_id") WHERE approval_request_id is not null;--> statement-breakpoint
CREATE INDEX "growth_suggestions_skill_idx" ON "app"."memory_growth_suggestions" ("organization_id","skill_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_proposals_growth_uq" ON "app"."memory_proposals" ("organization_id","growth_suggestion_id") WHERE growth_suggestion_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "skill_drafts_growth_uq" ON "app"."skill_drafts" ("organization_id","growth_suggestion_id") WHERE growth_suggestion_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "skill_reviews_growth_uq" ON "app"."skill_reviews" ("organization_id","growth_suggestion_id") WHERE growth_suggestion_id is not null;--> statement-breakpoint
CREATE INDEX "skill_uses_message_idx" ON "app"."skill_uses" ("organization_id","message_id") WHERE message_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "skill_uses_prompt_uq" ON "app"."skill_uses" ("organization_id","work_prompt_id","version_id") WHERE work_prompt_id is not null;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_growth_fk" FOREIGN KEY ("organization_id","growth_suggestion_id") REFERENCES "app"."memory_growth_suggestions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."memory_growth_completions" ADD CONSTRAINT "memory_growth_completions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_completions" ADD CONSTRAINT "growth_completion_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_evidence" ADD CONSTRAINT "memory_growth_evidence_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_evidence" ADD CONSTRAINT "growth_evidence_run_fk" FOREIGN KEY ("organization_id","owner_user_id","agent_id","run_id") REFERENCES "app"."memory_growth_runs"("organization_id","owner_user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_evidence" ADD CONSTRAINT "growth_evidence_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_evidence" ADD CONSTRAINT "growth_evidence_reaction_fk" FOREIGN KEY ("organization_id","reaction_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_evidence" ADD CONSTRAINT "growth_evidence_prompt_fk" FOREIGN KEY ("organization_id","work_prompt_id") REFERENCES "app"."work_prompts"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_evidence" ADD CONSTRAINT "growth_evidence_scope_fk" FOREIGN KEY ("organization_id","scope_id") REFERENCES "app"."memory_scopes"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_evidence" ADD CONSTRAINT "growth_evidence_skill_fk" FOREIGN KEY ("organization_id","skill_id","skill_version_id") REFERENCES "app"."skill_versions"("organization_id","skill_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_runs" ADD CONSTRAINT "memory_growth_runs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_runs" ADD CONSTRAINT "growth_runs_agent_fk" FOREIGN KEY ("organization_id","agent_id","owner_user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id");--> statement-breakpoint
ALTER TABLE "app"."memory_growth_runs" ADD CONSTRAINT "growth_runs_completion_fk" FOREIGN KEY ("organization_id","work_session_id","last_local_seq") REFERENCES "app"."memory_growth_completions"("organization_id","work_session_id","last_local_seq") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_settings" ADD CONSTRAINT "memory_growth_settings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_settings" ADD CONSTRAINT "growth_settings_agent_fk" FOREIGN KEY ("organization_id","agent_id","owner_user_id") REFERENCES "app"."agents"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_settings" ADD CONSTRAINT "growth_settings_member_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_settings" ADD CONSTRAINT "growth_settings_scope_fk" FOREIGN KEY ("organization_id","shared_scope_id") REFERENCES "app"."memory_scopes"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_steps" ADD CONSTRAINT "memory_growth_steps_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_steps" ADD CONSTRAINT "growth_step_run_fk" FOREIGN KEY ("organization_id","owner_user_id","agent_id","run_id") REFERENCES "app"."memory_growth_runs"("organization_id","owner_user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_suggestions" ADD CONSTRAINT "memory_growth_suggestions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_suggestions" ADD CONSTRAINT "growth_suggestions_run_fk" FOREIGN KEY ("organization_id","owner_user_id","agent_id","run_id") REFERENCES "app"."memory_growth_runs"("organization_id","owner_user_id","agent_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_growth_suggestions" ADD CONSTRAINT "growth_suggestions_skill_fk" FOREIGN KEY ("organization_id","skill_id","base_version_id") REFERENCES "app"."skill_versions"("organization_id","skill_id","id");--> statement-breakpoint
ALTER TABLE "app"."memory_growth_suggestions" ADD CONSTRAINT "growth_suggestions_scope_fk" FOREIGN KEY ("organization_id","scope_id") REFERENCES "app"."memory_scopes"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."memory_growth_suggestions" ADD CONSTRAINT "growth_suggestions_approval_fk" FOREIGN KEY ("organization_id","approval_request_id") REFERENCES "app"."approval_requests"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."memory_proposals" ADD CONSTRAINT "memory_proposals_growth_fk" FOREIGN KEY ("organization_id","growth_suggestion_id") REFERENCES "app"."memory_growth_suggestions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."memory_spill_links" ADD CONSTRAINT "memory_spill_links_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_spill_links" ADD CONSTRAINT "memory_spill_root_fk" FOREIGN KEY ("organization_id","root_file_id","scope_id") REFERENCES "app"."memory_files"("organization_id","id","scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_spill_links" ADD CONSTRAINT "memory_spill_root_version_fk" FOREIGN KEY ("root_file_id","root_version") REFERENCES "app"."memory_file_revisions"("file_id","version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_spill_links" ADD CONSTRAINT "memory_spill_topic_fk" FOREIGN KEY ("organization_id","topic_file_id","scope_id") REFERENCES "app"."memory_files"("organization_id","id","scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."memory_spill_links" ADD CONSTRAINT "memory_spill_topic_version_fk" FOREIGN KEY ("topic_file_id","topic_version") REFERENCES "app"."memory_file_revisions"("file_id","version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_learning_invocation_fk" FOREIGN KEY ("organization_id","learning_invocation_id") REFERENCES "app"."messages"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_drafts" ADD CONSTRAINT "skill_drafts_growth_fk" FOREIGN KEY ("organization_id","growth_suggestion_id") REFERENCES "app"."memory_growth_suggestions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_growth_evaluations" ADD CONSTRAINT "skill_growth_evaluations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_growth_evaluations" ADD CONSTRAINT "growth_eval_suggestion_fk" FOREIGN KEY ("organization_id","owner_user_id","agent_id","run_id","suggestion_id") REFERENCES "app"."memory_growth_suggestions"("organization_id","owner_user_id","agent_id","run_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_growth_evaluations" ADD CONSTRAINT "growth_eval_base_fk" FOREIGN KEY ("organization_id","skill_id","base_version_id") REFERENCES "app"."skill_versions"("organization_id","skill_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_growth_evaluations" ADD CONSTRAINT "growth_eval_baseline_step_fk" FOREIGN KEY ("organization_id","owner_user_id","agent_id","run_id","baseline_step_id") REFERENCES "app"."memory_growth_steps"("organization_id","owner_user_id","agent_id","run_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_growth_evaluations" ADD CONSTRAINT "growth_eval_candidate_step_fk" FOREIGN KEY ("organization_id","owner_user_id","agent_id","run_id","candidate_step_id") REFERENCES "app"."memory_growth_steps"("organization_id","owner_user_id","agent_id","run_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_growth_examples" ADD CONSTRAINT "skill_growth_examples_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_growth_examples" ADD CONSTRAINT "growth_examples_skill_fk" FOREIGN KEY ("organization_id","skill_id") REFERENCES "app"."skills"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_growth_examples" ADD CONSTRAINT "growth_examples_author_fk" FOREIGN KEY ("organization_id","author_user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."skill_reviews" ADD CONSTRAINT "skill_reviews_growth_fk" FOREIGN KEY ("organization_id","growth_suggestion_id") REFERENCES "app"."memory_growth_suggestions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."skill_uses" ADD CONSTRAINT "skill_uses_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."skill_uses" ADD CONSTRAINT "skill_uses_prompt_fk" FOREIGN KEY ("organization_id","work_prompt_id") REFERENCES "app"."work_prompts"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompts_learning_version_fk" FOREIGN KEY ("organization_id","learning_skill_version_id") REFERENCES "app"."skill_versions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompts_applied_version_fk" FOREIGN KEY ("organization_id","applied_skill_version_id") REFERENCES "app"."skill_versions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_origin_ck" CHECK (num_nonnulls("event_id", "growth_suggestion_id")=1);--> statement-breakpoint
ALTER TABLE "app"."memory_proposals" ADD CONSTRAINT "memory_proposals_spill_ck" CHECK ("spill" is null or coalesce((lower("path")='memory.md' and jsonb_typeof("spill")='object' and ("spill"->>'path') ~ '^topics/main-[0-9a-f-]{36}[.]md$' and octet_length("content")<=8192 and octet_length("spill"->>'content') between 1 and 262144),false));--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_learning_ck" CHECK (("learning_input" is null or "learning_input" in ('typed','excluded')) and (("learning_feedback" is null and "learning_invocation_id" is null) or ("learning_input" is not distinct from 'typed' and "learning_feedback" is not null and "learning_feedback" in ('correction','instruction') and "learning_invocation_id" is not null)));--> statement-breakpoint
ALTER TABLE "app"."skill_uses" ADD CONSTRAINT "skill_uses_source_ck" CHECK (("message_id" is null or ("surface"='bot' and "conversation_id" is not null)) and ("work_prompt_id" is null or ("surface"='work_zone' and "work_session_id" is not null)));--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompts_applied_ck" CHECK ("applied_skill_version_id" is null or ("learning_skill_version_id" is not null and "learning_skill_version_id"="applied_skill_version_id"));--> statement-breakpoint
ALTER TABLE "app"."work_prompts" ADD CONSTRAINT "work_prompts_learning_ck" CHECK (("learning_input" is null or "learning_input" in ('typed','excluded')) and (("learning_feedback" is null and "learning_skill_version_id" is null) or ("learning_input" is not distinct from 'typed' and "learning_feedback" is not null and "learning_feedback" in ('correction','instruction') and "learning_skill_version_id" is not null)));--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" DROP CONSTRAINT "ai_usage_records_kind_check", ADD CONSTRAINT "ai_usage_records_kind_check" CHECK (("kind" in ('chat','title') and "generation_id" is not null and "conversation_id" is not null)
        or ("kind" in ('memory_review','skill_evaluation') and "subject_id" is not null and "generation_id" is null and "conversation_id" is null and "backend" in ('org_key','mock'))
        or ("kind" in ('digest','session_summary') and "subject_id" is not null and "generation_id" is null)
        or ("kind" = 'work_zone' and "subject_id" is not null and "work_session_id" is not null and "generation_id" is null and "conversation_id" is null)
        or ("kind" = 'agent_chat_title' and "subject_id" is not null and "generation_id" is null));