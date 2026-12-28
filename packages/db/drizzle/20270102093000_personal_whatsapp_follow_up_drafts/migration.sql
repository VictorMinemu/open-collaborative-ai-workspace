ALTER TABLE "app"."automation_drafts" ADD COLUMN "source_kind" text;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD COLUMN "source_language" text;--> statement-breakpoint
ALTER TABLE "app"."automation_drafts" ADD CONSTRAINT "automation_drafts_source_ck" CHECK (("source_kind" is null and "source_language" is null)
          or ("source_kind" = 'personal_whatsapp' and "target_kind" = 'dm' and "action_kind" = 'agent_turn'
            and "schedule_kind" = 'cron' and "source_language" in ('es','en')));