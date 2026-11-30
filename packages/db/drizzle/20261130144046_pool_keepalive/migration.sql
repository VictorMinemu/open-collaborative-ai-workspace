-- Phase 07.13.1.1.1 (D-06, D-07, D-08; ADR-0048): the real health of each subscription-pool account, for the
-- keep-alive jobs. `app.account_pool_accounts` gains `credential_expires_at` (a Claude token's sealing time + its
-- lifetime, a ChatGPT cell profile's expiry as the cell reports it; null for device slots), `last_refresh_at` (the last
-- refresh that succeeded, as its holder reported it), `refresh_failures` (consecutive transient failures, reset by any
-- success; 0..1000), `needs_sign_in_reason` (`PoolCredentialReason`, set with `credential_state = 'needs_sign_in'`) and
-- `expiry_warned_days` (the last expiry warning sent to admins: 30 or 7). A token row without `credential_expires_at`
-- is read as `created_at + 365 days` (no backfill). The cross-organization listers of the keep-alive jobs live in
-- post-migrate.sql (`app.pool_keepalive_orgs`, `app.expiring_pool_tokens`, `app.due_chatgpt_plan_credentials`).
-- Additive only: nullable columns, one not-null column with a default, and checks on new columns; no drop, no rename,
-- no rewrite, no data update, so N-1 code keeps working. Chained after 20261127204827_session_owners_rename (earlier
-- migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): ALTER TABLE app.account_pool_accounts DROP CONSTRAINT
-- account_pool_accounts_refresh_failures_ck, DROP CONSTRAINT account_pool_accounts_needs_sign_in_reason_ck, DROP
-- CONSTRAINT account_pool_accounts_expiry_warned_days_ck, DROP COLUMN credential_expires_at, DROP COLUMN
-- last_refresh_at, DROP COLUMN refresh_failures, DROP COLUMN needs_sign_in_reason, DROP COLUMN expiry_warned_days; and
-- delete this migration's row from drizzle.__drizzle_migrations.
ALTER TABLE "app"."account_pool_accounts" ADD COLUMN "credential_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" ADD COLUMN "last_refresh_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" ADD COLUMN "refresh_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" ADD COLUMN "needs_sign_in_reason" text;--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" ADD COLUMN "expiry_warned_days" integer;--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" ADD CONSTRAINT "account_pool_accounts_refresh_failures_ck" CHECK ("refresh_failures" between 0 and 1000);--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" ADD CONSTRAINT "account_pool_accounts_needs_sign_in_reason_ck" CHECK ("needs_sign_in_reason" is null or "needs_sign_in_reason" in ('auth_failed','refresh_failed','expired','signed_out'));--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" ADD CONSTRAINT "account_pool_accounts_expiry_warned_days_ck" CHECK ("expiry_warned_days" is null or "expiry_warned_days" in (30, 7));