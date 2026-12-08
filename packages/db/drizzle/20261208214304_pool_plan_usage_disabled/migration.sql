-- Phase 07.18.1 review pool WR-03 (D-03; ADR-0055): a server-held ChatGPT account whose refresh comes back without
-- plan usage (`chatgpt.tokens.use.direct`) needs a new sign-in for that reason, so `needs_sign_in_reason` also admits
-- `plan_usage_disabled` (`@ocw/contracts` `PoolCredentialReason`). The check is widened (it admits every existing row);
-- no column, no rewrite, no data update. N-1 code never writes the new value; an N-1 reader of a row that has it is the
-- accepted all-at-once rollout of this phase (review pool IN-02). Chained after 20261208154800_model_proxy (earlier
-- migrations are never edited).
-- Forward-only. Rollback (as ocw_migrator): once no row has `needs_sign_in_reason = 'plan_usage_disabled'`, restore
-- `account_pool_accounts_needs_sign_in_reason_ck` to its 20261130144046_pool_keepalive definition and delete this
-- migration's row from drizzle.__drizzle_migrations.
ALTER TABLE "app"."account_pool_accounts" DROP CONSTRAINT "account_pool_accounts_needs_sign_in_reason_ck", ADD CONSTRAINT "account_pool_accounts_needs_sign_in_reason_ck" CHECK ("needs_sign_in_reason" is null or "needs_sign_in_reason" in ('auth_failed','refresh_failed','expired','signed_out','plan_usage_disabled'));
