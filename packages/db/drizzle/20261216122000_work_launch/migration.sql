CREATE TABLE "app"."work_launch_follows" (
	"organization_id" uuid,
	"work_session_id" uuid,
	"user_id" uuid,
	"epoch" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"generation" uuid NOT NULL,
	CONSTRAINT "launch_follow_pk" PRIMARY KEY("organization_id","work_session_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "app"."work_launch_origins" (
	"source_kind" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"thread_root_id" uuid,
	"organization_id" uuid,
	"operation_id" uuid NOT NULL,
	"work_session_id" uuid,
	"message_id" uuid NOT NULL,
	"initiator_id" uuid NOT NULL,
	"generation" uuid DEFAULT uuidv7() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'info' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	"review_id" uuid NOT NULL,
	CONSTRAINT "launch_origin_pk" PRIMARY KEY("organization_id","work_session_id"),
	CONSTRAINT "launch_origin_op_uq" UNIQUE("organization_id","initiator_id","operation_id"),
	CONSTRAINT "launch_origin_message_uq" UNIQUE("organization_id","message_id"),
	CONSTRAINT "launch_origin_binding_uq" UNIQUE("organization_id","work_session_id","conversation_id","message_id","generation"),
	CONSTRAINT "launch_origin_source_ck" CHECK (source_kind in ('channel','thread','ai_chat') and (source_kind='thread')=(thread_root_id is not null)),
	CONSTRAINT "launch_origin_card_ck" CHECK (version>0 and status in ('info','running','succeeded','failed','cancelled') and message_id is distinct from thread_root_id)
);
--> statement-breakpoint
CREATE TABLE "app"."work_launch_readers" (
	"organization_id" uuid,
	"work_session_id" uuid,
	"user_id" uuid,
	"member_id" uuid NOT NULL,
	"template" text NOT NULL,
	"permissions" text[] NOT NULL,
	"source_access" text,
	"source_generation" text,
	CONSTRAINT "launch_reader_pk" PRIMARY KEY("organization_id","work_session_id","user_id"),
	CONSTRAINT "launch_reader_scope_ck" CHECK (template in ('owner','collaborator','viewer') and 'work_session.read'=any(permissions)
     and array_position(permissions,null) is null and cardinality(permissions) between 1 and 32
     and (source_access is null)=(source_generation is null) and (source_access is null or
       (source_access in ('owner','chat','view') and source_generation ~ '^[0-9a-f]{64}$'))
     and (template<>'viewer' or permissions=array['work_session.read']::text[]))
);
--> statement-breakpoint
CREATE TABLE "app"."work_launch_reviews" (
	"source_kind" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"thread_root_id" uuid,
	"origin_source" text DEFAULT 'unknown' NOT NULL,
	"client_kind" text,
	"origin_device_id" uuid,
	"organization_id" uuid,
	"id" uuid NOT NULL,
	"operation_id" uuid,
	"requester_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"session_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"host_generation" integer NOT NULL,
	"runtime" text NOT NULL,
	"settings" jsonb NOT NULL,
	"source_revision" text NOT NULL,
	"fingerprint" text NOT NULL,
	"readers" jsonb NOT NULL,
	"protected_input" jsonb,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"consumed_tx" text,
	CONSTRAINT "launch_review_pk" PRIMARY KEY("organization_id","requester_id","operation_id"),
	CONSTRAINT "launch_review_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "launch_review_session_uq" UNIQUE("organization_id","session_id"),
	CONSTRAINT "launch_review_binding_uq" UNIQUE("organization_id","id","requester_id","operation_id","session_id","conversation_id","source_kind"),
	CONSTRAINT "launch_review_source_ck" CHECK (source_kind in ('channel','thread','ai_chat') and (source_kind='thread')=(thread_root_id is not null)),
	CONSTRAINT "launch_review_scope_ck" CHECK (revision>0 and host_generation>0 and runtime in ('claude-code','codex')
    and source_revision ~ '^[0-9a-f]{64}$' and fingerprint ~ '^[0-9a-f]{64}$'
    and jsonb_typeof(settings)='object' and octet_length(settings::text)<=8192
    and jsonb_typeof(readers)='array' and jsonb_array_length(readers) between 1 and 100
    and octet_length(readers::text)<=131072
    and expires_at>created_at and expires_at<=created_at+interval '10 minutes'),
	CONSTRAINT "launch_review_client_ck" CHECK (client_kind is not null and client_kind in ('desktop','web','mobile')
    and (origin_source='unknown' or (origin_source in ('web','mobile') and origin_source=client_kind)
     or (origin_source in ('unpaired','verified_device') and client_kind='desktop'))
    and (origin_source='verified_device')=(origin_device_id is not null)
    and (origin_device_id is null or client_kind='desktop')),
	CONSTRAINT "launch_review_lifecycle_ck" CHECK (state in ('pending','consumed','rejected','expired')
    and (state='consumed')=(consumed_tx is not null)
    and (state='pending')=(closed_at is null) and (state='pending')=(protected_input is not null)
    and (protected_input is null or (jsonb_typeof(protected_input)='object'
      and protected_input ?& array['ciphertext','iv','tag']
      and protected_input - array['ciphertext','iv','tag'] = '{}'::jsonb
      and octet_length(protected_input::text)<=524288)))
);
--> statement-breakpoint
CREATE TABLE "app"."work_result_cards" (
	"source_kind" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"thread_root_id" uuid,
	"organization_id" uuid,
	"operation_id" uuid NOT NULL,
	"work_session_id" uuid NOT NULL,
	"message_id" uuid,
	"initiator_id" uuid NOT NULL,
	"generation" uuid DEFAULT uuidv7() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'info' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	"artifact_id" uuid NOT NULL,
	"artifact_version" integer NOT NULL,
	"launch_message_id" uuid,
	"launch_generation" uuid,
	CONSTRAINT "work_result_pk" PRIMARY KEY("organization_id","message_id"),
	CONSTRAINT "work_result_op_uq" UNIQUE("organization_id","initiator_id","operation_id"),
	CONSTRAINT "work_result_artifact_uq" UNIQUE("organization_id","artifact_id","artifact_version"),
	CONSTRAINT "work_result_source_ck" CHECK (source_kind in ('channel','thread','ai_chat') and (source_kind='thread')=(thread_root_id is not null)),
	CONSTRAINT "work_result_card_ck" CHECK (version>0 and status in ('info','running','succeeded','failed','cancelled') and message_id is distinct from thread_root_id),
	CONSTRAINT "work_result_ai_ck" CHECK ((source_kind='ai_chat')=(launch_message_id is not null)
    and (launch_message_id is null)=(launch_generation is null))
);
--> statement-breakpoint
ALTER TABLE "app"."org_members" ADD CONSTRAINT "launch_reader_member_uq" UNIQUE("organization_id","user_id","id");--> statement-breakpoint
ALTER TABLE "app"."session_artifacts" ADD CONSTRAINT "work_result_source_uq" UNIQUE("organization_id","work_session_id","id","version","actor_id");--> statement-breakpoint
ALTER TABLE "app"."work_session_follows" ADD CONSTRAINT "launch_follow_epoch_uq" UNIQUE("organization_id","work_session_id","user_id","epoch");--> statement-breakpoint
CREATE INDEX "launch_review_expiry_idx" ON "app"."work_launch_reviews" ("organization_id","expires_at") WHERE state='pending';--> statement-breakpoint
ALTER TABLE "app"."work_launch_follows" ADD CONSTRAINT "work_launch_follows_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_launch_follows" ADD CONSTRAINT "launch_follow_epoch_fk" FOREIGN KEY ("organization_id","work_session_id","user_id","epoch") REFERENCES "app"."work_session_follows"("organization_id","work_session_id","user_id","epoch") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_launch_follows" ADD CONSTRAINT "launch_follow_origin_fk" FOREIGN KEY ("organization_id","work_session_id","conversation_id","message_id","generation") REFERENCES "app"."work_launch_origins"("organization_id","work_session_id","conversation_id","message_id","generation") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_launch_origins" ADD CONSTRAINT "work_launch_origins_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_launch_origins" ADD CONSTRAINT "launch_origin_review_fk" FOREIGN KEY ("organization_id","review_id","initiator_id","operation_id","work_session_id","conversation_id","source_kind") REFERENCES "app"."work_launch_reviews"("organization_id","id","requester_id","operation_id","session_id","conversation_id","source_kind");--> statement-breakpoint
ALTER TABLE "app"."work_launch_origins" ADD CONSTRAINT "launch_origin_session_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_sessions"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_launch_origins" ADD CONSTRAINT "launch_origin_notice_fk" FOREIGN KEY ("organization_id","conversation_id","message_id") REFERENCES "app"."messages"("organization_id","conversation_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_launch_origins" ADD CONSTRAINT "launch_origin_root_fk" FOREIGN KEY ("organization_id","conversation_id","thread_root_id") REFERENCES "app"."messages"("organization_id","conversation_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_launch_readers" ADD CONSTRAINT "work_launch_readers_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_launch_readers" ADD CONSTRAINT "launch_reader_origin_fk" FOREIGN KEY ("organization_id","work_session_id") REFERENCES "app"."work_launch_origins"("organization_id","work_session_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_launch_readers" ADD CONSTRAINT "launch_reader_user_fk" FOREIGN KEY ("organization_id","user_id","member_id") REFERENCES "app"."org_members"("organization_id","user_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_launch_reviews" ADD CONSTRAINT "work_launch_reviews_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_launch_reviews" ADD CONSTRAINT "launch_review_actor_fk" FOREIGN KEY ("organization_id","requester_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."work_launch_reviews" ADD CONSTRAINT "launch_review_project_fk" FOREIGN KEY ("organization_id","project_id","device_id") REFERENCES "app"."projects"("organization_id","id","device_id");--> statement-breakpoint
ALTER TABLE "app"."work_launch_reviews" ADD CONSTRAINT "launch_review_origin_device_fk" FOREIGN KEY ("organization_id","origin_device_id") REFERENCES "app"."devices"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_launch_reviews" ADD CONSTRAINT "launch_review_chat_fk" FOREIGN KEY ("organization_id","conversation_id") REFERENCES "app"."conversations"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_launch_reviews" ADD CONSTRAINT "launch_review_root_fk" FOREIGN KEY ("organization_id","conversation_id","thread_root_id") REFERENCES "app"."messages"("organization_id","conversation_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_result_cards" ADD CONSTRAINT "work_result_cards_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."work_result_cards" ADD CONSTRAINT "work_result_source_fk" FOREIGN KEY ("organization_id","work_session_id","conversation_id","launch_message_id","launch_generation") REFERENCES "app"."work_launch_origins"("organization_id","work_session_id","conversation_id","message_id","generation");--> statement-breakpoint
ALTER TABLE "app"."work_result_cards" ADD CONSTRAINT "work_result_artifact_fk" FOREIGN KEY ("organization_id","work_session_id","artifact_id","artifact_version","initiator_id") REFERENCES "app"."session_artifacts"("organization_id","work_session_id","id","version","actor_id");--> statement-breakpoint
ALTER TABLE "app"."work_result_cards" ADD CONSTRAINT "work_result_notice_fk" FOREIGN KEY ("organization_id","conversation_id","message_id") REFERENCES "app"."messages"("organization_id","conversation_id","id");--> statement-breakpoint
ALTER TABLE "app"."work_result_cards" ADD CONSTRAINT "work_result_root_fk" FOREIGN KEY ("organization_id","conversation_id","thread_root_id") REFERENCES "app"."messages"("organization_id","conversation_id","id");