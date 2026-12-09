-- Phase 07.18.1 (D-02, D-03, D-08, D-10; ADR-0057): the model proxy for the account pool. Three additions:
-- `app.account_pool_accounts` accepts kind `server_chatgpt` (a ChatGPT sign-in the server holds, its token bundle a
-- sealed `pool_token` secret; provider `chatgpt`, no device, slot or cell profile, a secret unless removed; kind and
-- shape checks widened), `app.devices.model_proxy_version` (the proxy version the daemon announced in its own hello,
-- null = the 07.18 path, check 1..100), and the `work_zone` usage shape on `app.ai_usage_records` (`work_session_id`,
-- `pool_account_id`, ids only and no foreign key like the table's other ids; a subject and a work session, no generation
-- or conversation; index `ai_usage_records_work_session_idx`). The append-only revokes of `ai_usage_records`, tenant
-- isolation and the lister `app.due_server_chatgpt_accounts` come from post-migrate.sql.
-- Additive only: three nullable columns, one index and four widened checks (each admits every existing row); no drop,
-- no rename, no rewrite, no data update, so N-1 code keeps working (it never reads the new columns and never writes the
-- new kinds).
-- Also (review pool WR-03): `needs_sign_in_reason` admits `plan_usage_disabled` (a server-held ChatGPT account whose
-- refresh came back without plan usage).
-- Chained after 20261208173310_hr_profile_confirms_uq (earlier migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): once no `server_chatgpt` account and no `work_zone` usage row exists, DROP
-- FUNCTION app.due_server_chatgpt_accounts(integer, timestamptz); DROP INDEX app.ai_usage_records_work_session_idx;
-- restore `account_pool_accounts_kind_ck`, `account_pool_accounts_shape_ck`, `account_pool_accounts_needs_sign_in_reason_ck` and `ai_usage_records_kind_check` to their
-- 20261124150907_account_pool / 07.6 definitions; ALTER TABLE app.ai_usage_records DROP COLUMN work_session_id, DROP
-- COLUMN pool_account_id; ALTER TABLE app.devices DROP CONSTRAINT devices_model_proxy_version_ck, DROP COLUMN
-- model_proxy_version; delete this migration's row from drizzle.__drizzle_migrations.
ALTER TABLE "app"."ai_usage_records" ADD COLUMN "work_session_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" ADD COLUMN "pool_account_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."devices" ADD COLUMN "model_proxy_version" integer;--> statement-breakpoint
CREATE INDEX "ai_usage_records_work_session_idx" ON "app"."ai_usage_records" ("organization_id","work_session_id","created_at");--> statement-breakpoint
ALTER TABLE "app"."devices" ADD CONSTRAINT "devices_model_proxy_version_ck" CHECK ("model_proxy_version" is null or "model_proxy_version" between 1 and 100);--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" DROP CONSTRAINT "account_pool_accounts_kind_ck", ADD CONSTRAINT "account_pool_accounts_kind_ck" CHECK ("kind" in ('token','device_slot','cell_profile','server_chatgpt'));--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" DROP CONSTRAINT "account_pool_accounts_needs_sign_in_reason_ck", ADD CONSTRAINT "account_pool_accounts_needs_sign_in_reason_ck" CHECK ("needs_sign_in_reason" is null or "needs_sign_in_reason" in ('auth_failed','refresh_failed','expired','signed_out','plan_usage_disabled'));--> statement-breakpoint
ALTER TABLE "app"."account_pool_accounts" DROP CONSTRAINT "account_pool_accounts_shape_ck", ADD CONSTRAINT "account_pool_accounts_shape_ck" CHECK (case "kind"
        when 'token' then "provider" = 'claude' and "device_id" is null and "cell_profile_id" is null and ("secret_id" is not null or "removed_at" is not null)
        when 'device_slot' then "provider" = 'chatgpt' and "device_id" is not null and "slot_id" is not null
        when 'cell_profile' then "provider" = 'chatgpt' and "cell_profile_id" is not null
        when 'server_chatgpt' then "provider" = 'chatgpt' and "device_id" is null and "slot_id" is null and "cell_profile_id" is null and ("secret_id" is not null or "removed_at" is not null)
        else false end);--> statement-breakpoint
ALTER TABLE "app"."ai_usage_records" DROP CONSTRAINT "ai_usage_records_kind_check", ADD CONSTRAINT "ai_usage_records_kind_check" CHECK (("kind" in ('chat','title') and "generation_id" is not null and "conversation_id" is not null)
        or ("kind" in ('digest','session_summary') and "subject_id" is not null and "generation_id" is null)
        or ("kind" = 'work_zone' and "subject_id" is not null and "work_session_id" is not null and "generation_id" is null and "conversation_id" is null));