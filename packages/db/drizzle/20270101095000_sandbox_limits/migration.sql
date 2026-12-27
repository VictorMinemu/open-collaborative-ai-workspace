ALTER TABLE "app"."sandbox_policies" ALTER COLUMN "max_sandboxes" SET DEFAULT 40;--> statement-breakpoint
ALTER TABLE "app"."sandbox_policies" ALTER COLUMN "max_browsers" SET DEFAULT 20;--> statement-breakpoint
ALTER TABLE "app"."sandbox_policies" DROP CONSTRAINT "sandbox_policies_limits_check", ADD CONSTRAINT "sandbox_policies_limits_check" CHECK ("max_sandboxes" between 0 and 1000 and "max_browsers" between 0 and 1000
        and "cpu_minutes_per_day" between 1 and 100000 and "disk_per_bot_mb" between 64 and 102400
        and "disk_total_mb" between 64 and 1048576);