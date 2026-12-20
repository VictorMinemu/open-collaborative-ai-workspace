-- Chained after 20261212185517_skills (re-chain before merge if feat/agentes-olas gains a migration; 07.30 runs in parallel)
-- Phase 07.28. bootstrap.sql installs the extension as the superuser. External installations must do the same
-- before any of the generated DDL runs. The application uses the public types in its own tenant transactions.
DO $$
DECLARE
  v text;
BEGIN
  SELECT extversion INTO v FROM pg_extension WHERE extname = 'vector' AND extnamespace = 'public'::regnamespace;
  IF v IS NULL OR string_to_array(v, '.')::int[] < ARRAY[0,8,0] THEN
    RAISE EXCEPTION 'install pgvector >= 0.8 as a superuser: CREATE EXTENSION vector';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "app"."research_notes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"sub_question_id" uuid NOT NULL,
	"web_source_id" uuid NOT NULL,
	"quote" varchar(600) NOT NULL,
	"finding" varchar(600) NOT NULL,
	"verified" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."research_runs" (
	"organization_id" uuid NOT NULL,
	"task_id" uuid PRIMARY KEY,
	"question" varchar(500) NOT NULL,
	"depth" text NOT NULL,
	"phase" text NOT NULL,
	"max_turns" integer NOT NULL,
	"max_searches" integer NOT NULL,
	"max_reads" integer NOT NULL,
	"max_minutes" integer NOT NULL,
	"searches_used" integer DEFAULT 0 NOT NULL,
	"reads_used" integer DEFAULT 0 NOT NULL,
	"end_reason" text,
	"stopped_by" uuid,
	"report_message_id" uuid,
	"report_attachment_id" uuid,
	"report_meta" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "research_runs_org_task_uq" UNIQUE("organization_id","task_id"),
	CONSTRAINT "research_runs_depth_check" CHECK ("depth" in ('quick','standard','deep')),
	CONSTRAINT "research_runs_phase_check" CHECK ("phase" in ('planning','researching','reflecting','writing','done','partial','stopped','failed')),
	CONSTRAINT "research_runs_end_reason_check" CHECK ("end_reason" in ('turns','searches','reads','minutes','deadline','stopped','error')),
	CONSTRAINT "research_runs_budget_check" CHECK (least("max_turns", "max_searches", "max_reads", "max_minutes") > 0
    and "searches_used" between 0 and "max_searches" and "reads_used" between 0 and "max_reads")
);
--> statement-breakpoint
CREATE TABLE "app"."research_subquestions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"ord" integer NOT NULL,
	"text" varchar(300) NOT NULL,
	"state" text NOT NULL,
	"added_in" text NOT NULL,
	CONSTRAINT "research_subquestions_org_task_id_uq" UNIQUE("organization_id","task_id","id"),
	CONSTRAINT "research_subquestions_task_ord_uq" UNIQUE("task_id","ord"),
	CONSTRAINT "research_subquestions_ord_check" CHECK ("ord" >= 1),
	CONSTRAINT "research_subquestions_state_check" CHECK ("state" in ('pending','active','done','unresolved','skipped')),
	CONSTRAINT "research_subquestions_added_in_check" CHECK ("added_in" in ('plan','reflect'))
);
--> statement-breakpoint
CREATE TABLE "app"."search_chunks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"message_id" uuid,
	"document_id" uuid,
	"memory_file_id" uuid,
	"conversation_id" uuid,
	"memory_scope_id" uuid,
	"owner_user_id" uuid,
	"source_version" integer NOT NULL,
	"chunk_no" integer NOT NULL,
	"model_id" text NOT NULL,
	"embedding" public.halfvec(1024) NOT NULL,
	"text" varchar(2048) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "search_chunks_source_kind_check" CHECK ("source_kind" in ('message','document','memory_file')),
	CONSTRAINT "search_chunks_source_check" CHECK (
    num_nonnulls("message_id","document_id","memory_file_id")=1
    and ("source_kind" = 'message') = ("message_id" is not null)
    and ("source_kind" = 'memory_file') = ("memory_file_id" is not null)
    and ("source_kind" = 'memory_file') = ("memory_scope_id" is not null)
    and ("message_id" is null or ("conversation_id" is not null and "owner_user_id" is null))
    and ("memory_file_id" is null or "conversation_id" is null)),
	CONSTRAINT "search_chunks_position_check" CHECK ("source_version" >= 1 and "chunk_no" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."search_documents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"attachment_id" uuid CONSTRAINT "search_documents_attachment_uq" UNIQUE,
	"saved_file_id" uuid CONSTRAINT "search_documents_saved_uq" UNIQUE,
	"card_message_id" uuid CONSTRAINT "search_documents_card_uq" UNIQUE,
	"conversation_id" uuid,
	"owner_user_id" uuid,
	"source_version" integer NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"extracted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "search_documents_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "search_documents_source_kind_check" CHECK ("source_kind" in ('attachment','saved_file','card')),
	CONSTRAINT "search_documents_source_check" CHECK (
    num_nonnulls("attachment_id","saved_file_id","card_message_id")=1
    and ("source_kind" = 'attachment') = ("attachment_id" is not null)
    and ("source_kind" = 'saved_file') = ("saved_file_id" is not null)
    and ("source_kind" = 'saved_file') = ("owner_user_id" is not null)
    and ("source_kind" = 'saved_file') = ("conversation_id" is null)),
	CONSTRAINT "search_documents_body_check" CHECK (char_length("body") <= 64000),
	CONSTRAINT "search_documents_version_check" CHECK ("source_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "app"."web_eval_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"status" text NOT NULL,
	"started_by" uuid NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 50 NOT NULL,
	"result" jsonb,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "web_eval_runs_status_check" CHECK ("status" in ('running','done','failed')),
	CONSTRAINT "web_eval_runs_progress_check" CHECK ("total"=50 and "done" between 0 and "total")
);
--> statement-breakpoint
CREATE TABLE "app"."web_page_cache" (
	"organization_id" uuid,
	"url_hash" text,
	"final_url" text NOT NULL,
	"host" text NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"content_type" text NOT NULL,
	"outcome" text NOT NULL,
	"archived_at" timestamp with time zone,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "web_page_cache_pkey" PRIMARY KEY("organization_id","url_hash"),
	CONSTRAINT "web_page_cache_hash_check" CHECK ("url_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "web_page_cache_bytes_check" CHECK (octet_length("text") <= 400000),
	CONSTRAINT "web_page_cache_outcome_check" CHECK ("outcome" in ('read','archived'))
);
--> statement-breakpoint
CREATE TABLE "app"."web_provider_stats" (
	"organization_id" uuid,
	"day" date,
	"provider" text,
	"engine" text DEFAULT '',
	"calls" integer DEFAULT 0 NOT NULL,
	"answered" integer DEFAULT 0 NOT NULL,
	"empty" integer DEFAULT 0 NOT NULL,
	"blocked" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"timeouts" integer DEFAULT 0 NOT NULL,
	"read_hits" integer DEFAULT 0 NOT NULL,
	"cited_hits" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "web_provider_stats_pkey" PRIMARY KEY("organization_id","day","provider","engine"),
	CONSTRAINT "web_provider_stats_provider_check" CHECK ("provider" in ('wikipedia','openalex','arxiv','crossref','pubmed','github','stackexchange','hackernews','npm','boe','nominatim','searxng','duckduckgo','direct')),
	CONSTRAINT "web_provider_stats_counts_check" CHECK (least("calls","answered","empty","blocked","errors","timeouts","read_hits","cited_hits") >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."web_research_settings" (
	"organization_id" uuid PRIMARY KEY,
	"disabled_providers" text[] DEFAULT '{}'::text[] NOT NULL,
	"first_engine" text DEFAULT 'duckduckgo' NOT NULL,
	"research_limits" jsonb DEFAULT '{}' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_research_settings_providers_check" CHECK ("disabled_providers" <@ array['wikipedia','openalex','arxiv','crossref','pubmed','github','stackexchange','hackernews','npm','boe','nominatim','searxng','duckduckgo']::text[]),
	CONSTRAINT "web_research_settings_first_engine_check" CHECK ("first_engine" in ('duckduckgo','searxng')),
	CONSTRAINT "web_research_settings_version_check" CHECK ("version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "app"."web_sources" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_key" text NOT NULL,
	"n" integer NOT NULL,
	"url" text NOT NULL,
	"url_hash" text NOT NULL,
	"host" text NOT NULL,
	"title" text NOT NULL,
	"provider" text NOT NULL,
	"read_outcome" text,
	"cited" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_sources_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "web_sources_scope_n_uq" UNIQUE("organization_id","scope_kind","scope_key","n"),
	CONSTRAINT "web_sources_scope_url_uq" UNIQUE("organization_id","scope_kind","scope_key","url_hash"),
	CONSTRAINT "web_sources_scope_kind_check" CHECK ("scope_kind" in ('turn','task','generation')),
	CONSTRAINT "web_sources_n_check" CHECK ("n" between 1 and 9999),
	CONSTRAINT "web_sources_hash_check" CHECK ("url_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "web_sources_provider_check" CHECK ("provider" in ('wikipedia','openalex','arxiv','crossref','pubmed','github','stackexchange','hackernews','npm','boe','nominatim','searxng','duckduckgo','direct')),
	CONSTRAINT "web_sources_read_outcome_check" CHECK ("read_outcome" in ('read','archived','blocked','needs_browser','failed','too_large','timeout','too_complex','private_address','too_many_redirects','insecure_http','disallowed_by_robots','unsupported_type'))
);
--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "web_searches" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "web_pages" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD COLUMN "search_calls" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."ai_generations" ADD COLUMN "read_sources" jsonb;--> statement-breakpoint
ALTER TABLE "app"."bot_tasks" ADD COLUMN "kind" text DEFAULT 'task' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."attachments" ADD CONSTRAINT "attachments_org_id_conv_uq" UNIQUE("organization_id","id","conversation_id");--> statement-breakpoint
ALTER TABLE "app"."board_cards" ADD CONSTRAINT "board_cards_org_message_conv_uq" UNIQUE("organization_id","message_id","conversation_id");--> statement-breakpoint
ALTER TABLE "app"."memory_files" ADD CONSTRAINT "memory_files_org_id_scope_uq" UNIQUE("organization_id","id","scope_id");--> statement-breakpoint
ALTER TABLE "app"."saved_files" ADD CONSTRAINT "saved_files_org_id_owner_uq" UNIQUE("organization_id","id","owner_user_id");--> statement-breakpoint
CREATE INDEX "research_notes_task_idx" ON "app"."research_notes" ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "search_chunks_source_uq" ON "app"."search_chunks" ("source_kind",coalesce("message_id", "document_id", "memory_file_id"),"model_id","chunk_no");--> statement-breakpoint
CREATE INDEX "search_chunks_hnsw" ON "app"."search_chunks" USING hnsw ("embedding" public.halfvec_cosine_ops) WITH (m=16, ef_construction=64);--> statement-breakpoint
CREATE INDEX "search_chunks_org_conv_idx" ON "app"."search_chunks" ("organization_id","conversation_id");--> statement-breakpoint
CREATE INDEX "search_chunks_org_scope_idx" ON "app"."search_chunks" ("organization_id","memory_scope_id");--> statement-breakpoint
CREATE INDEX "search_chunks_org_model_idx" ON "app"."search_chunks" ("organization_id","model_id");--> statement-breakpoint
CREATE INDEX "search_chunks_message_idx" ON "app"."search_chunks" ("message_id") WHERE message_id is not null;--> statement-breakpoint
CREATE INDEX "search_chunks_document_idx" ON "app"."search_chunks" ("document_id") WHERE document_id is not null;--> statement-breakpoint
CREATE INDEX "search_chunks_memory_idx" ON "app"."search_chunks" ("memory_file_id") WHERE memory_file_id is not null;--> statement-breakpoint
CREATE INDEX "search_documents_org_conv_idx" ON "app"."search_documents" ("organization_id","conversation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "web_eval_runs_one_running_uq" ON "app"."web_eval_runs" ("organization_id") WHERE status = 'running';--> statement-breakpoint
CREATE INDEX "web_page_cache_expires_idx" ON "app"."web_page_cache" ("expires_at");--> statement-breakpoint
ALTER TABLE "app"."research_notes" ADD CONSTRAINT "research_notes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."research_notes" ADD CONSTRAINT "research_notes_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "app"."research_runs"("organization_id","task_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."research_notes" ADD CONSTRAINT "research_notes_question_fk" FOREIGN KEY ("organization_id","task_id","sub_question_id") REFERENCES "app"."research_subquestions"("organization_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."research_notes" ADD CONSTRAINT "research_notes_source_fk" FOREIGN KEY ("organization_id","web_source_id") REFERENCES "app"."web_sources"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."research_runs" ADD CONSTRAINT "research_runs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."research_runs" ADD CONSTRAINT "research_runs_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "app"."bot_tasks"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."research_subquestions" ADD CONSTRAINT "research_subquestions_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."research_subquestions" ADD CONSTRAINT "research_subquestions_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "app"."research_runs"("organization_id","task_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_chunks" ADD CONSTRAINT "search_chunks_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_chunks" ADD CONSTRAINT "search_chunks_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_chunks" ADD CONSTRAINT "search_chunks_message_conv_fk" FOREIGN KEY ("message_id","conversation_id") REFERENCES "app"."messages"("id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_chunks" ADD CONSTRAINT "search_chunks_document_fk" FOREIGN KEY ("organization_id","document_id") REFERENCES "app"."search_documents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_chunks" ADD CONSTRAINT "search_chunks_memory_fk" FOREIGN KEY ("organization_id","memory_file_id","memory_scope_id") REFERENCES "app"."memory_files"("organization_id","id","scope_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_documents" ADD CONSTRAINT "search_documents_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_documents" ADD CONSTRAINT "search_documents_attachment_fk" FOREIGN KEY ("organization_id","attachment_id","conversation_id") REFERENCES "app"."attachments"("organization_id","id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_documents" ADD CONSTRAINT "search_documents_saved_fk" FOREIGN KEY ("organization_id","saved_file_id","owner_user_id") REFERENCES "app"."saved_files"("organization_id","id","owner_user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."search_documents" ADD CONSTRAINT "search_documents_card_fk" FOREIGN KEY ("organization_id","card_message_id","conversation_id") REFERENCES "app"."board_cards"("organization_id","message_id","conversation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."web_eval_runs" ADD CONSTRAINT "web_eval_runs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."web_page_cache" ADD CONSTRAINT "web_page_cache_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."web_provider_stats" ADD CONSTRAINT "web_provider_stats_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."web_research_settings" ADD CONSTRAINT "web_research_settings_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."web_sources" ADD CONSTRAINT "web_sources_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."ai_generations" ADD CONSTRAINT "ai_generations_read_sources_check" CHECK ("read_sources" is null or (jsonb_typeof("read_sources") = 'array' and jsonb_array_length("read_sources") <= 20));--> statement-breakpoint
ALTER TABLE "app"."bot_tasks" ADD CONSTRAINT "bot_tasks_kind_check" CHECK ("kind" in ('task','research'));
--> statement-breakpoint
-- Like messages.search_tsv, the stored search vector is SQL-only (ADR-0016). Weight exact words first.
ALTER TABLE app.search_documents ADD COLUMN search_tsv tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('app.ocw_simple', title || ' ' || body), 'A')
  || to_tsvector('app.ocw_es', title || ' ' || body)
  || to_tsvector('app.ocw_en', title || ' ' || body)
) STORED;
--> statement-breakpoint
CREATE INDEX search_documents_tsv_idx ON app.search_documents USING gin (search_tsv);
--> statement-breakpoint
-- Only the previously selected SearXNG engine needs a row. All other organizations retain the default.
INSERT INTO app.web_research_settings (organization_id, first_engine)
  SELECT organization_id, 'searxng' FROM app.bot_policies WHERE search_provider = 'searxng';
