CREATE TABLE "app"."advanced_connection_admin_cards" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"admin_user_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "advanced_connection_admin_cards_user_uq" UNIQUE("request_id","admin_user_id")
);
--> statement-breakpoint
CREATE TABLE "app"."advanced_connection_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"closed_reason" text,
	"closed_by" uuid,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "advanced_connection_requests_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "advanced_connection_requests_status_ck" CHECK (coalesce(
    (status='open' and closed_reason is null and closed_at is null and closed_by is null)
    or (status='closed' and closed_at is not null and closed_reason in ('key_saved','turned_off','no_waiters')
      and (closed_reason='key_saved')=(closed_by is not null)),false))
);
--> statement-breakpoint
CREATE TABLE "app"."advanced_connection_waiters" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"toolkit" text NOT NULL,
	"connect_request_id" uuid,
	"status" text DEFAULT 'waiting' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "advanced_connection_waiters_user_toolkit_uq" UNIQUE("request_id","user_id","toolkit"),
	CONSTRAINT "advanced_connection_waiters_toolkit_ck" CHECK (toolkit ~ '^[a-z0-9_]{1,64}$'),
	CONSTRAINT "advanced_connection_waiters_status_ck" CHECK (status in ('waiting','released','cancelled','expired') and (status='waiting')=(ended_at is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "advanced_connection_requests_open_uq" ON "app"."advanced_connection_requests" ("organization_id") WHERE status='open';--> statement-breakpoint
CREATE INDEX "advanced_connection_waiters_due_idx" ON "app"."advanced_connection_waiters" ("created_at") WHERE status='waiting';--> statement-breakpoint
ALTER TABLE "app"."advanced_connection_admin_cards" ADD CONSTRAINT "advanced_connection_admin_cards_TO5PLYj2o13h_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."advanced_connection_admin_cards" ADD CONSTRAINT "advanced_connection_admin_cards_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "app"."advanced_connection_requests"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."advanced_connection_admin_cards" ADD CONSTRAINT "advanced_connection_admin_cards_message_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."messages"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."advanced_connection_requests" ADD CONSTRAINT "advanced_connection_requests_527jX9PON8BI_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."advanced_connection_waiters" ADD CONSTRAINT "advanced_connection_waiters_AAbQ2R3oWr5n_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."advanced_connection_waiters" ADD CONSTRAINT "advanced_connection_waiters_KcHmdbYhtZwS_fkey" FOREIGN KEY ("connect_request_id") REFERENCES "app"."connect_requests"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "app"."advanced_connection_waiters" ADD CONSTRAINT "advanced_connection_waiters_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "app"."advanced_connection_requests"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."connect_requests" DROP CONSTRAINT "connect_requests_widget_ck", ADD CONSTRAINT "connect_requests_widget_ck" CHECK ("widget" in ('choice','sign_in','secret','confirm','receipt','waiting_admin','turn_on'));--> statement-breakpoint
ALTER TABLE "app"."connect_requests" DROP CONSTRAINT "connect_requests_way_in_ck", ADD CONSTRAINT "connect_requests_way_in_ck" CHECK ("way_in" is null or "way_in" in ('direct','company_app','key','advanced'));--> statement-breakpoint
ALTER TABLE "app"."connect_session_cards" DROP CONSTRAINT "connect_session_cards_widget_ck", ADD CONSTRAINT "connect_session_cards_widget_ck" CHECK ("widget" in ('choice','sign_in','secret','confirm','receipt','waiting_admin','turn_on'));--> statement-breakpoint
ALTER TABLE "app"."connector_accounts" DROP CONSTRAINT "connector_accounts_custody_coherence_ck", ADD CONSTRAINT "connector_accounts_custody_coherence_ck" CHECK (coalesce(
        ("custody" = 'member' and "audience_kind" = 'owner' and "owner_user_id" is not null
          and "agent_id" is null and ("method" = 'provider'
            or ("aad_form" in (1,2) and "method" in ('oauth','secret'))))
        or ("custody" = 'bot' and "audience_kind" = 'bot' and "agent_id" is not null
          and "owner_user_id" is null and ("method" = 'provider'
            or ("aad_form" = 5 and "method" in ('oauth','secret'))))
        or ("custody" = 'org' and "audience_kind" in ('company','units','people') and "owner_user_id" is null
          and "agent_id" is null and (
            "method" = 'provider' or ("aad_form" in (3,4) and "method" in ('oauth','client_credentials'))
            or ("aad_form" = 4 and "method" = 'secret'))),
        false));--> statement-breakpoint
ALTER TABLE "app"."notice_mutes" DROP CONSTRAINT "notice_mutes_kind_check", ADD CONSTRAINT "notice_mutes_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','system.agent_chat_opened','connections.advanced_requested','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','work_session.scratch_expiring','messaging.assigned','meeting.due','usage.budget','work_session.follow'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','connections.advanced_requested','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','approval.waiting','work_session.scratch_expiring','messaging.assigned','meeting.due','usage.budget','work_session.follow'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector','skill','skill_review','follow_up','approval','work_approval','work_session','messaging_thread','meeting')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" in ('account_pool','messaging_queue','usage','advanced_connections') and "link_conversation_id" is null and "link_ref_id" is null))));