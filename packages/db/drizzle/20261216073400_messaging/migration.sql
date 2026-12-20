CREATE TABLE "app"."messaging_acl" (
	"organization_id" uuid,
	"link_id" uuid,
	"user_id" uuid,
	"operator" boolean DEFAULT false NOT NULL,
	"dispatcher" boolean DEFAULT false NOT NULL,
	"inbox" boolean DEFAULT false NOT NULL,
	CONSTRAINT "messaging_acl_pkey" PRIMARY KEY("organization_id","link_id","user_id"),
	CONSTRAINT "messaging_acl_right" CHECK (operator or dispatcher or inbox)
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_aliases" (
	"organization_id" uuid,
	"link_id" uuid,
	"thread_id" uuid NOT NULL,
	"handle" text,
	CONSTRAINT "messaging_aliases_pkey" PRIMARY KEY("organization_id","link_id","handle")
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_commands" (
	"organization_id" uuid,
	"link_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"command_id" uuid,
	"actor_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_commands_pkey" PRIMARY KEY("organization_id","command_id")
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_credentials" (
	"organization_id" uuid,
	"link_id" uuid,
	"generation" integer,
	"kind" text,
	"handle" text,
	"secret_id" uuid NOT NULL,
	CONSTRAINT "messaging_credentials_pkey" PRIMARY KEY("organization_id","link_id","generation","kind","handle"),
	CONSTRAINT "messaging_secret_ref" UNIQUE("organization_id","secret_id")
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_days" (
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"day" date NOT NULL,
	"thread_id" uuid,
	"admitted" integer DEFAULT 0 NOT NULL,
	"held" bigint DEFAULT 0 NOT NULL,
	"spent" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "messaging_ledger_day" UNIQUE NULLS NOT DISTINCT("organization_id","link_id","day","thread_id"),
	CONSTRAINT "messaging_totals" CHECK (admitted>=0 and held between 0 and 9007199254740991 and spent between 0 and 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_generations" (
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"event_id" uuid NOT NULL UNIQUE,
	"input_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"cell_id" uuid NOT NULL,
	"operation_id" uuid UNIQUE,
	"credential_id" text,
	"claim_until" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"epoch" integer NOT NULL,
	"policy_revision" integer NOT NULL,
	"assignment" integer NOT NULL,
	"quote" jsonb NOT NULL,
	"local_day" date NOT NULL,
	"bot_day" date NOT NULL,
	"maximum" bigint NOT NULL,
	"state" text DEFAULT 'reserved' NOT NULL,
	"attempted_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_one_generation" UNIQUE("organization_id","input_id"),
	CONSTRAINT "messaging_generation_ref" UNIQUE("organization_id","link_id","thread_id","id"),
	CONSTRAINT "messaging_reservation" CHECK (cell_id = organization_id and maximum between 0 and 9007199254740991 and state in ('reserved','claimed','attempted','unknown','settled','released') and ((state in ('attempted','unknown','settled')) = (attempted_at is not null)))
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_key_receipts" (
	"organization_id" uuid,
	"link_id" uuid,
	"generation" integer,
	"operation" uuid,
	"revision" integer NOT NULL,
	"digest" text NOT NULL,
	CONSTRAINT "messaging_key_receipts_pkey" PRIMARY KEY("organization_id","link_id","generation","operation"),
	CONSTRAINT "messaging_key_revision" UNIQUE("organization_id","link_id","generation","revision")
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_links" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"provider" text NOT NULL,
	"mode" text NOT NULL,
	"label" text NOT NULL,
	"fingerprint" text,
	"masked" text,
	"claimed" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'setup' NOT NULL,
	"reason" text,
	"verified_at" timestamp with time zone,
	"enabled" boolean DEFAULT false NOT NULL,
	"automatic" boolean DEFAULT false NOT NULL,
	"drained" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"epoch" integer DEFAULT 0 NOT NULL,
	"writer" uuid,
	"lease_until" timestamp with time zone,
	"key_revision" integer DEFAULT 0 NOT NULL,
	"retention_days" smallint,
	"retention_by" uuid,
	"retention_at" timestamp with time zone,
	"retention_revision" integer,
	"risk_by" uuid,
	"risk_at" timestamp with time zone,
	"next_update" bigint,
	"last_poll" timestamp with time zone,
	"last_update" timestamp with time zone,
	"retry_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_links_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "messaging_link_history" UNIQUE("organization_id","provider","fingerprint"),
	CONSTRAINT "messaging_link_transport" CHECK (provider in ('whatsapp','telegram') and mode in ('shared','public') and char_length(label) between 1 and 80),
	CONSTRAINT "messaging_link_status" CHECK (status in ('setup','pairing','syncing','connected','paused','attention','disconnected') and epoch >= 0 and generation > 0 and revision > 0 and key_revision >= 0 and (writer is null) = (lease_until is null)),
	CONSTRAINT "messaging_retention" CHECK ((retention_days is null and retention_by is null and retention_at is null and retention_revision is null) or
 (retention_days is not null and retention_days between 1 and 30 and retention_at is not null and retention_by is not null and retention_revision is not null and retention_revision between 1 and revision)),
	CONSTRAINT "messaging_active" CHECK ((not enabled or (claimed and retention_days is not null and (provider='telegram' or (risk_by is not null and risk_at is not null)))) and (not claimed or fingerprint is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_messages" (
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"direction" text NOT NULL,
	"body" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_message_ref" UNIQUE("organization_id","link_id","thread_id","id"),
	CONSTRAINT "messaging_text" CHECK (direction in ('in','human','automatic') and (body is null or char_length(body) between 1 and 4096))
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_outbox" (
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"message_id" uuid NOT NULL,
	"generation_id" uuid,
	"human_id" uuid,
	"command_id" uuid,
	"assignment" integer NOT NULL,
	"policy_revision" integer NOT NULL,
	"epoch" integer NOT NULL,
	"digest" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempt_id" uuid UNIQUE,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone,
	"attempted_at" timestamp with time zone,
	"provider_key" text,
	"acknowledged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_reply_once" UNIQUE("organization_id","message_id"),
	CONSTRAINT "messaging_auto_once" UNIQUE("organization_id","generation_id"),
	CONSTRAINT "messaging_human_once" UNIQUE("organization_id","command_id"),
	CONSTRAINT "messaging_send_receipt" UNIQUE("organization_id","link_id","thread_id","provider_key"),
	CONSTRAINT "messaging_sender" CHECK ((human_id is null) = (command_id is null) and (generation_id is null) <> (command_id is null)),
	CONSTRAINT "messaging_outcome" CHECK (state in ('queued','attempting','submitted','delivered','failed','unknown','cancelled') and attempts >= 0 and (state not in ('submitted','delivered') or provider_key is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_profiles" (
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"agent_id" uuid NOT NULL,
	"owner_id" uuid,
	"created_by" uuid NOT NULL,
	"revision" integer NOT NULL,
	"scope" jsonb NOT NULL,
	"consent" text NOT NULL,
	"decision_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_profile_ref" UNIQUE("organization_id","link_id","id"),
	CONSTRAINT "messaging_profile_consent" CHECK (consent in ('pending','approved','declined','withdrawn') and revision > 0 and jsonb_typeof(scope)='object')
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_receipts" (
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"thread_id" uuid,
	"provider_key" text NOT NULL,
	"digest" text NOT NULL,
	"disposition" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_receipt_once" UNIQUE("organization_id","link_id","provider_key")
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_routes" (
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"kind" text NOT NULL,
	"match" text NOT NULL,
	"priority" integer NOT NULL,
	"thread_id" uuid,
	"user_id" uuid,
	"profile_id" uuid NOT NULL,
	CONSTRAINT "messaging_route_match" UNIQUE("organization_id","link_id","kind","match"),
	CONSTRAINT "messaging_rule" CHECK (kind in ('pin','owner','keyword','menu','default') and (kind <> 'default' or match = '') and (kind = 'owner') = (user_id is not null) and (kind in ('pin','owner')) = (thread_id is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_threads" (
	"organization_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"peer" text NOT NULL,
	"address_id" uuid,
	"profile_id" uuid,
	"route" text,
	"assignee" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"waiting" boolean DEFAULT false NOT NULL,
	"person" boolean DEFAULT false NOT NULL,
	"reason" text,
	"suppressed" boolean DEFAULT false NOT NULL,
	"stopped_at" timestamp with time zone,
	"resume_after" timestamp with time zone,
	"disputed" boolean DEFAULT false NOT NULL,
	"fresh" boolean DEFAULT false NOT NULL,
	"last_inbound_at" timestamp with time zone,
	"last_taken_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disclosure_id" uuid,
	"disclosed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_peer" UNIQUE("organization_id","link_id","peer"),
	CONSTRAINT "messaging_thread_ref" UNIQUE("organization_id","link_id","id"),
	CONSTRAINT "messaging_suppression" CHECK (revision > 0 and (not suppressed or (stopped_at is not null and not fresh)))
);
--> statement-breakpoint
CREATE TABLE "app"."messaging_usage" (
	"organization_id" uuid,
	"link_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"generation_id" uuid,
	"micro_eur" bigint NOT NULL,
	"input" integer NOT NULL,
	"output" integer NOT NULL,
	"reasoning" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_usage_pkey" PRIMARY KEY("organization_id","generation_id"),
	CONSTRAINT "messaging_charges" CHECK (micro_eur>=0 and input>=0 and output>=0 and reasoning>=0)
);
--> statement-breakpoint
CREATE INDEX "messaging_acl_person" ON "app"."messaging_acl" ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "messaging_bot_day" ON "app"."messaging_generations" ("organization_id","agent_id","bot_day","state");--> statement-breakpoint
CREATE INDEX "messaging_generation_pending" ON "app"."messaging_generations" ("organization_id","link_id","state","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_active_identity" ON "app"."messaging_links" ("provider","fingerprint") WHERE claimed;--> statement-breakpoint
CREATE INDEX "messaging_recovery" ON "app"."messaging_links" ("checked_at","lease_until","id");--> statement-breakpoint
CREATE INDEX "messaging_transcript" ON "app"."messaging_messages" ("organization_id","thread_id","id");--> statement-breakpoint
CREATE INDEX "messaging_expiry" ON "app"."messaging_messages" ("expires_at") WHERE body is not null;--> statement-breakpoint
CREATE INDEX "messaging_delivery_pending" ON "app"."messaging_outbox" ("organization_id","link_id","state","retry_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messaging_profile_active" ON "app"."messaging_profiles" ("organization_id","link_id","agent_id") WHERE superseded_at is null;--> statement-breakpoint
CREATE INDEX "messaging_queue" ON "app"."messaging_threads" ("organization_id","link_id","updated_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "messaging_assignee" ON "app"."messaging_threads" ("organization_id","assignee","updated_at" DESC NULLS LAST,"id");--> statement-breakpoint
ALTER TABLE "app"."messaging_acl" ADD CONSTRAINT "messaging_acl_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_acl" ADD CONSTRAINT "messaging_acl_iktQPKTLzHRz_fkey" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."messaging_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_acl" ADD CONSTRAINT "messaging_acl_Tz3p4uKw6SGg_fkey" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_aliases" ADD CONSTRAINT "messaging_aliases_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_aliases" ADD CONSTRAINT "messaging_aliases_kuw3eVFSSQEN_fkey" FOREIGN KEY ("organization_id","link_id","thread_id") REFERENCES "app"."messaging_threads"("organization_id","link_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_commands" ADD CONSTRAINT "messaging_commands_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_commands" ADD CONSTRAINT "messaging_commands_Craju4wJXiO9_fkey" FOREIGN KEY ("organization_id","link_id","thread_id") REFERENCES "app"."messaging_threads"("organization_id","link_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_commands" ADD CONSTRAINT "messaging_commands_p7i0se1fpg1m_fkey" FOREIGN KEY ("organization_id","actor_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_credentials" ADD CONSTRAINT "messaging_credentials_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_credentials" ADD CONSTRAINT "messaging_credentials_E2NZS0FaDD2r_fkey" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."messaging_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_credentials" ADD CONSTRAINT "messaging_credentials_KjYmLEEw8Bn0_fkey" FOREIGN KEY ("organization_id","secret_id") REFERENCES "app"."secrets"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_days" ADD CONSTRAINT "messaging_days_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_days" ADD CONSTRAINT "messaging_days_vHnGHp5Q9dyi_fkey" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."messaging_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_days" ADD CONSTRAINT "messaging_days_zgwPdctgIL9m_fkey" FOREIGN KEY ("organization_id","link_id","thread_id") REFERENCES "app"."messaging_threads"("organization_id","link_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_generations" ADD CONSTRAINT "messaging_generations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_generations" ADD CONSTRAINT "messaging_generations_e6BmGyh1P3Zc_fkey" FOREIGN KEY ("organization_id","link_id","thread_id") REFERENCES "app"."messaging_threads"("organization_id","link_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_generations" ADD CONSTRAINT "messaging_generations_yQUReTDSUgYZ_fkey" FOREIGN KEY ("organization_id","link_id","thread_id","input_id") REFERENCES "app"."messaging_messages"("organization_id","link_id","thread_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_generations" ADD CONSTRAINT "messaging_generations_C8zg5TZ2UYqo_fkey" FOREIGN KEY ("organization_id","link_id","profile_id") REFERENCES "app"."messaging_profiles"("organization_id","link_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_generations" ADD CONSTRAINT "messaging_generations_BSSl0llH2Vsx_fkey" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_key_receipts" ADD CONSTRAINT "messaging_key_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_key_receipts" ADD CONSTRAINT "messaging_key_receipts_KSzjjt6NTUEk_fkey" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."messaging_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_links" ADD CONSTRAINT "messaging_links_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_links" ADD CONSTRAINT "messaging_links_Atg7I8Z3EIJ6_fkey" FOREIGN KEY ("organization_id","created_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_links" ADD CONSTRAINT "messaging_links_du35si4MX3Hi_fkey" FOREIGN KEY ("organization_id","retention_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_links" ADD CONSTRAINT "messaging_links_J3xJWcgXcvRn_fkey" FOREIGN KEY ("organization_id","risk_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_messages" ADD CONSTRAINT "messaging_messages_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_messages" ADD CONSTRAINT "messaging_messages_UtfuK9qqbktV_fkey" FOREIGN KEY ("organization_id","link_id","thread_id") REFERENCES "app"."messaging_threads"("organization_id","link_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_outbox" ADD CONSTRAINT "messaging_outbox_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_outbox" ADD CONSTRAINT "messaging_outbox_yUuOYH0JElcg_fkey" FOREIGN KEY ("organization_id","link_id","thread_id") REFERENCES "app"."messaging_threads"("organization_id","link_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_outbox" ADD CONSTRAINT "messaging_outbox_j3aZ6iYcbmAH_fkey" FOREIGN KEY ("organization_id","human_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_outbox" ADD CONSTRAINT "messaging_outbox_wFHaiZ5Nb2Oq_fkey" FOREIGN KEY ("organization_id","command_id") REFERENCES "app"."messaging_commands"("organization_id","command_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_outbox" ADD CONSTRAINT "messaging_outbox_wXO82UGTUVeo_fkey" FOREIGN KEY ("organization_id","link_id","thread_id","message_id") REFERENCES "app"."messaging_messages"("organization_id","link_id","thread_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_outbox" ADD CONSTRAINT "messaging_outbox_kAdEI4fhQs8i_fkey" FOREIGN KEY ("organization_id","link_id","thread_id","generation_id") REFERENCES "app"."messaging_generations"("organization_id","link_id","thread_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_profiles" ADD CONSTRAINT "messaging_profiles_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_profiles" ADD CONSTRAINT "messaging_profiles_1ut3i5aebaEp_fkey" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."messaging_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_profiles" ADD CONSTRAINT "messaging_profiles_ZCpizcMaIZhw_fkey" FOREIGN KEY ("organization_id","agent_id") REFERENCES "app"."agents"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_profiles" ADD CONSTRAINT "messaging_profiles_FjXYODvSrun9_fkey" FOREIGN KEY ("organization_id","created_by") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_profiles" ADD CONSTRAINT "messaging_profiles_TKW0ikZraVni_fkey" FOREIGN KEY ("organization_id","owner_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_receipts" ADD CONSTRAINT "messaging_receipts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_receipts" ADD CONSTRAINT "messaging_receipts_Cek2dIdEaRUw_fkey" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."messaging_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_receipts" ADD CONSTRAINT "messaging_receipts_cVPjrjnZlp2O_fkey" FOREIGN KEY ("organization_id","link_id","thread_id") REFERENCES "app"."messaging_threads"("organization_id","link_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_routes" ADD CONSTRAINT "messaging_routes_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_routes" ADD CONSTRAINT "messaging_routes_IW9S0kiuTFgT_fkey" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."messaging_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_routes" ADD CONSTRAINT "messaging_routes_mpKkzzV5mwR9_fkey" FOREIGN KEY ("organization_id","link_id","profile_id") REFERENCES "app"."messaging_profiles"("organization_id","link_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_routes" ADD CONSTRAINT "messaging_routes_kl8yAsLraRx7_fkey" FOREIGN KEY ("organization_id","link_id","thread_id") REFERENCES "app"."messaging_threads"("organization_id","link_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_routes" ADD CONSTRAINT "messaging_routes_6fDXbeasQqKi_fkey" FOREIGN KEY ("organization_id","user_id") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_threads" ADD CONSTRAINT "messaging_threads_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_threads" ADD CONSTRAINT "messaging_threads_IhkhwOwOAoTS_fkey" FOREIGN KEY ("organization_id","link_id") REFERENCES "app"."messaging_links"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_threads" ADD CONSTRAINT "messaging_threads_gnoufbAoZfCX_fkey" FOREIGN KEY ("organization_id","address_id") REFERENCES "app"."secrets"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_threads" ADD CONSTRAINT "messaging_threads_VzSBdrpo09Nh_fkey" FOREIGN KEY ("organization_id","assignee") REFERENCES "app"."org_members"("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "app"."messaging_threads" ADD CONSTRAINT "messaging_threads_szuHFavZgcTy_fkey" FOREIGN KEY ("organization_id","link_id","profile_id") REFERENCES "app"."messaging_profiles"("organization_id","link_id","id");--> statement-breakpoint
ALTER TABLE "app"."messaging_usage" ADD CONSTRAINT "messaging_usage_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "app"."messaging_usage" ADD CONSTRAINT "messaging_usage_bEU6Nwfr2FJU_fkey" FOREIGN KEY ("organization_id","link_id","thread_id","generation_id") REFERENCES "app"."messaging_generations"("organization_id","link_id","thread_id","id");--> statement-breakpoint
ALTER TABLE "app"."notice_mutes" DROP CONSTRAINT "notice_mutes_kind_check", ADD CONSTRAINT "notice_mutes_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','system.agent_chat_opened','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','work_session.scratch_expiring','messaging.assigned'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','approval.waiting','work_session.scratch_expiring','messaging.assigned'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector','skill','skill_review','follow_up','approval','work_approval','work_session','messaging_thread')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" in ('account_pool','messaging_queue') and "link_conversation_id" is null and "link_ref_id" is null))));--> statement-breakpoint
ALTER TABLE "app"."secrets" DROP CONSTRAINT "secrets_kind_check", ADD CONSTRAINT "secrets_kind_check" CHECK ("kind" in ('provider_api_key','mcp_credential','user_model_credential','connector_credential','vault_item','browser_session','webhook_secret','pool_token','approval_push','messaging_credential','messaging_address'));