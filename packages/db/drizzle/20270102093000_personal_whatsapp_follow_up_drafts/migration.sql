ALTER TABLE "app"."automation_drafts" ADD COLUMN "source_kind" text;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "source_language" text;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_source_ck" CHECK (("source_kind" is null and "source_language" is null)
          or coalesce("source_kind" = 'personal_whatsapp' and "target_kind" = 'dm' and "action_kind" = 'agent_turn'
            and "schedule_kind" = 'cron' and "source_language" in ('es','en'), false));--> statement-breakpoint
ALTER TABLE "app"."automations" DROP CONSTRAINT "automations_fan_out_check", ADD CONSTRAINT "automations_fan_out_check" CHECK (not "fan_out_enabled" or ("action_kind" = 'agent_turn' and "trigger_kind" = 'schedule'
          and ("target_kind" in ('channel','board')
            or (coalesce("source_kind" = 'personal_whatsapp', false) and "target_kind" = 'dm'))));