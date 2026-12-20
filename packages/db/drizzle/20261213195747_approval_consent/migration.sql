CREATE TABLE "app"."approval_consents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"approval_id" uuid NOT NULL,
	"action_hash" text NOT NULL,
	"binding" text NOT NULL,
	"tool" text NOT NULL,
	"scope" text NOT NULL,
	"task_id" uuid,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "approval_consents_request_uq" UNIQUE("organization_id","approval_id"),
	CONSTRAINT "approval_consents_scope_ck" CHECK (("scope"='task' and "task_id" is not null and "expires_at" is null)
   or ("scope"='hour' and "task_id" is null and "expires_at" is not null and "expires_at"<="created_at"+interval '1 hour')
   or ("scope"='always' and "task_id" is null and "expires_at" is null)),
	CONSTRAINT "approval_consents_hash_ck" CHECK ("binding" ~ '^[0-9a-f]{64}$' and "action_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."approval_push_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"endpoint_hash" text NOT NULL,
	"secret_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_push_endpoint_uq" UNIQUE("organization_id","user_id","endpoint_hash"),
	CONSTRAINT "approval_push_hash_ck" CHECK ("endpoint_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."approval_subagent_turns" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"event_id" uuid PRIMARY KEY,
	"parent_event_id" uuid NOT NULL,
	"subagent_id" uuid NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "approval_subagent_link_ck" CHECK ("event_id" <> "parent_event_id" and char_length("name") between 1 and 80)
);
--> statement-breakpoint
CREATE TABLE "app"."automation_tool_consents" (
	"organization_id" uuid,
	"user_id" uuid,
	"automation_id" uuid,
	"tool" text,
	"binding" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_tool_consents_pkey" PRIMARY KEY("organization_id","user_id","automation_id","tool"),
	CONSTRAINT "automation_tool_consents_named_ck" CHECK ("tool" ~ '^m[0-9a-f]{8}__[a-zA-Z0-9_.:-]+$' and "binding" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "app"."connector_approval_preferences" (
	"organization_id" uuid,
	"user_id" uuid,
	"agent_id" uuid,
	"server_id" uuid,
	"tool" text,
	"preference" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "connector_approval_preferences_pkey" PRIMARY KEY("organization_id","user_id","agent_id","server_id","tool"),
	CONSTRAINT "connector_preferences_choice_ck" CHECK ("preference" in ('default','ask','allow') and "version">0)
);
--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD COLUMN "shadow_reason" text;--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD COLUMN "reported_edited_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD COLUMN "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" ADD COLUMN "reusable_scopes" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."tool_call_approvals" ADD COLUMN "consent_binding" text;--> statement-breakpoint
ALTER TABLE "app"."work_approvals" ADD COLUMN "prompt_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."agent_turns" ADD CONSTRAINT "agent_turns_org_event_uq" UNIQUE("organization_id","event_id");--> statement-breakpoint
CREATE INDEX "agent_tool_calls_approval_idx" ON "app"."agent_tool_calls" ("organization_id","approval_id") WHERE approval_id is not null;--> statement-breakpoint
CREATE INDEX "approval_consents_lookup_idx" ON "app"."approval_consents" ("organization_id","user_id","action_hash") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "approval_requests_decisions_idx" ON "app"."approval_requests" ("organization_id","requested_for_user_id","decided_at") WHERE decided_at is not null;--> statement-breakpoint
ALTER TABLE "app"."approval_consents" ADD CONSTRAINT "approval_consents_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_consents" ADD CONSTRAINT "approval_consents_request_fk" FOREIGN KEY ("organization_id","approval_id") REFERENCES "app"."approval_requests"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_consents" ADD CONSTRAINT "approval_consents_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_consents" ADD CONSTRAINT "approval_consents_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_consents" ADD CONSTRAINT "approval_consents_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "app"."bot_tasks"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_push_subscriptions" ADD CONSTRAINT "approval_push_subscriptions_Sgu9rnxiEIsx_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_push_subscriptions" ADD CONSTRAINT "approval_push_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_push_subscriptions" ADD CONSTRAINT "approval_push_secret_fk" FOREIGN KEY ("organization_id","secret_id") REFERENCES "app"."secrets"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_subagent_turns" ADD CONSTRAINT "approval_subagent_turns_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_subagent_turns" ADD CONSTRAINT "approval_subagent_child_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_subagent_turns" ADD CONSTRAINT "approval_subagent_parent_fk" FOREIGN KEY ("organization_id","parent_event_id") REFERENCES "app"."agent_turns"("organization_id","event_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_subagent_turns" ADD CONSTRAINT "approval_subagent_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_tool_consents" ADD CONSTRAINT "automation_tool_consents_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_tool_consents" ADD CONSTRAINT "automation_tool_consents_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."automation_tool_consents" ADD CONSTRAINT "automation_tool_consents_task_fk" FOREIGN KEY ("organization_id","automation_id") REFERENCES "app"."automations"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_approval_preferences" ADD CONSTRAINT "connector_approval_preferences_K1KdYwqjBqJg_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_approval_preferences" ADD CONSTRAINT "connector_preferences_agent_fk" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_approval_preferences" ADD CONSTRAINT "connector_preferences_owner_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connector_approval_preferences" ADD CONSTRAINT "connector_preferences_server_fk" FOREIGN KEY ("organization_id","server_id") REFERENCES "app"."mcp_servers"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."approval_requests" ADD CONSTRAINT "approval_requests_shadow_ck" CHECK ("shadow_reason" is null or "shadow_reason" in ('eligible','excluded','incidents','external_feedback'));--> statement-breakpoint
ALTER TABLE "app"."tool_approval_policies" ADD CONSTRAINT "tool_approval_reuse_ck" CHECK (cardinality("reusable_scopes")=0 or
      ("mode"='always' and "approver_kind"='requester' and cardinality("reusable_scopes")<=3
      and "reusable_scopes" <@ array['task','hour','always']::text[]));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','approval.waiting'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector','skill','skill_review','follow_up','approval','work_approval')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" = 'account_pool' and "link_conversation_id" is null and "link_ref_id" is null))));--> statement-breakpoint
ALTER TABLE "app"."secrets" DROP CONSTRAINT "secrets_kind_check", ADD CONSTRAINT "secrets_kind_check" CHECK ("kind" in ('provider_api_key','mcp_credential','user_model_credential','connector_credential','vault_item','browser_session','webhook_secret','pool_token','approval_push'));