-- ADR-0154: Start on an agent's proposal asks the owner of the device. The proposal remembers that private request, and
-- the owner gets a notice. Additive: earlier rows keep a null request.
ALTER TABLE "app"."work_zone_proposals" ADD COLUMN "admission_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "work_zone_proposals_admission_uq" ON "app"."work_zone_proposals" ("organization_id","admission_id") WHERE admission_id is not null;--> statement-breakpoint
ALTER TABLE "app"."work_zone_proposals" ADD CONSTRAINT "work_zone_proposals_admission_fk" FOREIGN KEY ("organization_id","admission_id") REFERENCES "app"."work_session_admissions"("organization_id","id");--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_kind_check", ADD CONSTRAINT "notices_kind_check" CHECK ("kind" in ('agent.notice','automation.run_failed','automation.paused','automation.budget_hit','automation.model_refused','automation.done','task.finished','task.stopped','reminder','system.account_needs_sign_in','system.setup_token_expiring','system.agent_chat_opened','connections.advanced_requested','digest.daily','follow_up.due','onboarding.paused','connector.proposed','connector.approved','connector.rejected','connector.expired','skill.offered','skill.required','skill.review_requested','skill.review_decided','approval.waiting','work_session.scratch_expiring','messaging.assigned','meeting.due','usage.budget','work_session.follow','work_session.host_request'));--> statement-breakpoint
ALTER TABLE "app"."notices" DROP CONSTRAINT "notices_link_check", ADD CONSTRAINT "notices_link_check" CHECK (("link_kind" is null and "link_conversation_id" is null and "link_ref_id" is null)
        or ("link_kind" is not null
          and (("link_kind" = 'conversation' and "link_conversation_id" is not null and "link_ref_id" is null)
            or ("link_kind" = 'message' and "link_conversation_id" is not null and "link_ref_id" is not null)
            or ("link_kind" in ('automation','scheduled','connector_proposal','connector','skill','skill_review','follow_up','approval','work_approval','work_session','messaging_thread','meeting','device_requests')
              and "link_conversation_id" is null and "link_ref_id" is not null)
            or ("link_kind" in ('account_pool','messaging_queue','usage','advanced_connections') and "link_conversation_id" is null and "link_ref_id" is null))));--> statement-breakpoint
-- The request is set once, by the person's Start, and never replaced. Everything else stays immutable.
CREATE OR REPLACE FUNCTION app.work_zone_proposal_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (to_jsonb(NEW) - 'work_session_id' - 'admission_id') IS DISTINCT FROM (to_jsonb(OLD) - 'work_session_id' - 'admission_id')
     OR (OLD.work_session_id IS NOT NULL AND NEW.work_session_id IS NOT NULL
         AND NEW.work_session_id IS DISTINCT FROM OLD.work_session_id)
     OR (OLD.admission_id IS NOT NULL AND NEW.admission_id IS DISTINCT FROM OLD.admission_id) THEN
    RAISE EXCEPTION 'work zone proposals are immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;--> statement-breakpoint
REVOKE ALL ON FUNCTION app.work_zone_proposal_immutable() FROM PUBLIC;
