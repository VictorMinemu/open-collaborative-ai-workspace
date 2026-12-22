CREATE TABLE "app"."work_connector_calls" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"prompt_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"requester_user_id" uuid NOT NULL,
	"sponsor_agent_id" uuid,
	"device_id" uuid NOT NULL,
	"generation" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"server_id" uuid,
	"tool_name" text,
	"logical_tool" text,
	"title" text,
	"read_only" boolean,
	"account_id" uuid,
	"account_label" text,
	"own_account" boolean,
	"state" text NOT NULL,
	"refusal_code" text,
	"approval_id" uuid,
	"arguments_canonical" text,
	"arguments_sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "work_connector_calls_request_uq" UNIQUE("organization_id","request_id"),
	CONSTRAINT "work_connector_calls_state_ck" CHECK ("state" in ('awaiting_approval','running','ok','refused','failed','unknown')),
	CONSTRAINT "work_connector_calls_code_ck" CHECK (("refusal_code" is not null) = ("state" in ('refused','failed'))
        and ("refusal_code" is null or "refusal_code" in ('not_connected','needs_reconnect','account_choice_required','account_not_found','approval_denied','approval_expired','plan_mode','cap_reached','insufficient_scope','blocked','error','invalid','denied','approval_required','unavailable','service_error'))),
	CONSTRAINT "work_connector_calls_finished_ck" CHECK (("finished_at" is null) = ("state" in ('awaiting_approval','running'))),
	CONSTRAINT "work_connector_calls_tool_ck" CHECK (num_nonnulls("server_id","tool_name","logical_tool","title","read_only") in (0,5)
        and ("title" is null or char_length("title") between 1 and 120)),
	CONSTRAINT "work_connector_calls_account_ck" CHECK (num_nonnulls("account_id","account_label","own_account") in (0,3)
        and ("account_label" is null or char_length("account_label") between 1 and 60)),
	CONSTRAINT "work_connector_calls_arguments_ck" CHECK ("arguments_canonical" is null
        or ("state" = 'awaiting_approval' and octet_length("arguments_canonical") <= 32768)),
	CONSTRAINT "work_connector_calls_arguments_sha256_ck" CHECK ("arguments_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX "work_connector_calls_prompt_idx" ON "app"."work_connector_calls" ("organization_id","work_session_id","prompt_id");--> statement-breakpoint
ALTER TABLE "app"."work_connector_calls" ADD CONSTRAINT "work_connector_calls_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_connector_calls" ADD CONSTRAINT "work_connector_calls_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_connector_calls" ADD CONSTRAINT "work_connector_calls_prompt_fk" FOREIGN KEY ("organization_id","work_session_id","prompt_id") REFERENCES "app"."work_prompts"("organization_id","work_session_id","id") ON DELETE CASCADE;