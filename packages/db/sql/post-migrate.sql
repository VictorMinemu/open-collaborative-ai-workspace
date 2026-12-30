-- Idempotent post-migration step, run as ocw_migrator after every `migrate`.
-- drizzle-kit never emits FORCE ROW LEVEL SECURITY, so tenant isolation is applied here generically:
-- every table in schema `app` with an `organization_id` column gets ENABLE + FORCE RLS and the
-- `tenant_isolation` policy. New tables are covered automatically (and by the enumerator test).

GRANT USAGE ON SCHEMA app TO ocw_app, ocw_auth;
GRANT USAGE ON SCHEMA auth TO ocw_auth;
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM ocw_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO ocw_auth;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO ocw_app;

-- Append-only logs.
REVOKE UPDATE, DELETE, TRUNCATE ON app.audit_events FROM ocw_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app.stream_events FROM ocw_app;
-- Message edit/delete history (CHAT-06): the app role may only add versions, never rewrite them.
REVOKE UPDATE, DELETE, TRUNCATE ON app.message_versions FROM ocw_app;
-- AI chat usage (Phase 5, D-06 / AICHAT-07): one immutable record per generation; never rewritten or erased.
REVOKE UPDATE, DELETE, TRUNCATE ON app.ai_usage_records FROM ocw_app;
-- Dictation usage (Phase 07.13.1.1.5, D-05): one immutable record per transcription; the daily cap cannot be dodged.
REVOKE UPDATE, DELETE, TRUNCATE ON app.dictation_usage_records FROM ocw_app;

-- Identity plane writes its audit rows and the org_members projection in the same transaction.
GRANT SELECT, INSERT ON app.audit_events TO ocw_auth;
GRANT SELECT, INSERT, UPDATE ON app.org_members TO ocw_auth;

-- Schema-version guard (SELF-03, plan 07-02): the API reads the applied migration names + hashes at boot and refuses
-- to start on a mismatch. Read-only, one table; ocw_migrator stays the only writer.
GRANT USAGE ON SCHEMA drizzle TO ocw_app;
GRANT SELECT ON drizzle.__drizzle_migrations TO ocw_app;

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.oid::regclass AS tbl
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped
    WHERE c.relkind IN ('r', 'p') AND n.nspname = 'app'
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t.tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t.tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t.tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL '
      'USING (organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid) '
      'WITH CHECK (organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid)',
      t.tbl);
  END LOOP;
END
$$;

DROP POLICY IF EXISTS auth_plane ON app.audit_events;
CREATE POLICY auth_plane ON app.audit_events AS PERMISSIVE FOR ALL TO ocw_auth USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS auth_plane ON app.org_members;
CREATE POLICY auth_plane ON app.org_members AS PERMISSIVE FOR ALL TO ocw_auth USING (true) WITH CHECK (true);

-- Scoped memory (Phase 07.2, MEM-01 / MEM-07 / D-08). Layered ON TOP of the tenant loop above, never instead of it.
--
-- History is append-only (ADR-0023): the app role may add revisions and proposals but never rewrite them. DELETE
-- stays granted: FK cascades (a deleted bot, scope or file) and a person's "forget" of their own personal memory.
REVOKE UPDATE, TRUNCATE ON app.memory_file_revisions FROM ocw_app;
REVOKE UPDATE, TRUNCATE ON app.memory_proposals FROM ocw_app;

-- Per-tool approvals and Work Zone proposals (Phase 07.5): the stored action behind a `tool.call` approval and a
-- proposal are immutable by trigger (UPDATE only), and triggers do not fire on TRUNCATE, which also ignores RLS. The app
-- role never truncates them; DELETE stays granted for the cascades of a bot, project or device (ADR-0026).
REVOKE TRUNCATE ON app.tool_call_approvals FROM ocw_app;
REVOKE TRUNCATE ON app.work_zone_proposals FROM ocw_app;

-- Bot Work Zone orchestration (Phase 07.16, D-16): TRUNCATE ignores RLS (and the session audience backstop below), so the
-- app role never truncates a bot's profile, its projects, the device consents or the bot side of a session. The generic
-- grant above never includes TRUNCATE; this states it explicitly, as for 07.5. DELETE stays granted for the cascades of
-- a bot, device, project, session or conversation, and for the API's own profile and consent changes.
REVOKE TRUNCATE ON app.bot_work_zone_profiles, app.bot_work_zone_profile_projects, app.device_bot_consents, app.bot_work_sessions FROM ocw_app;

-- Automation fan-out (Phase 07.17, D-03): TRUNCATE ignores RLS, and the opened rows are the dedupe history that keeps an
-- item from ever being opened twice, so the app role never truncates them (stated explicitly, as for 07.16). DELETE stays
-- granted for the cascades of an automation, a run or a conversation.
REVOKE TRUNCATE ON app.automation_conversations FROM ocw_app;

-- Long bot tasks (Phase 07.17.1.1.2, D-01): TRUNCATE ignores RLS, so the app role never truncates every organization's
-- tasks or the processes they wait for (stated explicitly, as for 07.16). DELETE stays granted for the cascades of a bot,
-- a conversation or a task.
REVOKE TRUNCATE ON app.bot_tasks, app.bot_task_processes FROM ocw_app;

-- Subscription account pool (Phase 07.18, D-03, D-13): TRUNCATE ignores RLS, so the app role never truncates every
-- organization's pool accounts or strategies (stated explicitly, as for 07.16). DELETE stays granted for the device
-- cascade (a deleted device deletes its slots) and the API's own writes.
REVOKE TRUNCATE ON app.account_pool_accounts, app.account_pool_policies FROM ocw_app;

-- Work Zone browser (Phase 07.13, D-23, PD-03, PD-04): TRUNCATE ignores RLS (the owner-only policy on the sign-ins and the
-- session audience backstop on the session browsers below), so the app role never truncates every organization's
-- session browsers or every member's sealed sign-ins (stated explicitly, as for 07.16). DELETE stays granted for the
-- cascades of a session, a secret or a sign-in and for the API's own writes.
REVOKE TRUNCATE ON app.work_browsers, app.work_browser_signins FROM ocw_app;
-- Work Zone start preferences (Phase 07.13.1.1.3, D-01): TRUNCATE ignores RLS (the owner-only policy below).
REVOKE TRUNCATE ON app.work_zone_user_preferences FROM ocw_app;
-- Dictation settings and languages (Phase 07.13.1.1.5, D-02, D-03): TRUNCATE ignores RLS (the owner-only policy below).
REVOKE TRUNCATE ON app.dictation_settings, app.dictation_user_preferences FROM ocw_app;

-- ADR-0010 ("the human can see and clear the notes; admins cannot" / admins "can never read its chat, memory or
-- instructions"): every memory row of a personal scope, or of a personal bot's notebook, carries
-- `personal_owner_user_id`. These SECURITY DEFINER trigger functions (owner ocw_migrator, which bypasses RLS to read the
-- parent row; fixed search_path; no arguments; they only write NEW's owner column) derive it from the parent row on
-- every INSERT and on every UPDATE that could change it, ignoring whatever the application sent, so no code path can
-- store a personal row as shared. A parent outside the row's organization is refused (the plain FK alone would not).
CREATE OR REPLACE FUNCTION app.memory_scope_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- A scope's identity is fixed at creation: its rows' owner derives from it.
  IF TG_OP = 'UPDATE' AND (NEW.organization_id, NEW.kind, NEW.agent_id, NEW.owner_user_id, NEW.unit_id)
      IS DISTINCT FROM (OLD.organization_id, OLD.kind, OLD.agent_id, OLD.owner_user_id, OLD.unit_id) THEN
    RAISE EXCEPTION 'memory scope identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.agent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.agents a WHERE a.id = NEW.agent_id AND a.organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'memory scope agent not found in this organization' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.kind = 'personal' THEN
    NEW.personal_owner_user_id := NEW.owner_user_id;
  ELSIF NEW.kind = 'agent' THEN
    -- A personal bot's notebook is its owner's (personal bots never change owner or scope); a team bot's is shared.
    NEW.personal_owner_user_id := (
      SELECT a.owner_user_id FROM app.agents a
      WHERE a.id = NEW.agent_id AND a.organization_id = NEW.organization_id AND a.scope = 'personal'
    );
  ELSE
    NEW.personal_owner_user_id := NULL;
  END IF;
  RETURN NEW;
END
$fn$;

-- Files and proposals take their scope's owner.
CREATE OR REPLACE FUNCTION app.memory_scoped_row_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  owner uuid;
BEGIN
  SELECT s.personal_owner_user_id INTO owner FROM app.memory_scopes s
  WHERE s.id = NEW.scope_id AND s.organization_id = NEW.organization_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'memory scope not found in this organization' USING ERRCODE = 'foreign_key_violation';
  END IF;
  NEW.personal_owner_user_id := owner;
  RETURN NEW;
END
$fn$;

-- Revisions take their file's owner, and must be filed under their file's scope (a personal file's history filed
-- under a shared scope would otherwise read as shared).
CREATE OR REPLACE FUNCTION app.memory_revision_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  file_scope uuid;
  owner uuid;
BEGIN
  SELECT f.scope_id, f.personal_owner_user_id INTO file_scope, owner FROM app.memory_files f
  WHERE f.id = NEW.file_id AND f.organization_id = NEW.organization_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'memory file not found in this organization' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.scope_id IS DISTINCT FROM file_scope THEN
    RAISE EXCEPTION 'memory revision scope mismatch' USING ERRCODE = 'check_violation';
  END IF;
  NEW.personal_owner_user_id := owner;
  RETURN NEW;
END
$fn$;

REVOKE ALL ON FUNCTION app.memory_scope_owner() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.memory_scoped_row_owner() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.memory_revision_owner() FROM PUBLIC;

-- Column lists keep FK actions (ON DELETE SET NULL of `file_id` / `approval_request_id` during a cascade, when the
-- parent may already be gone) from re-running the lookups.
CREATE OR REPLACE TRIGGER memory_owner BEFORE INSERT OR UPDATE ON app.memory_scopes
  FOR EACH ROW EXECUTE FUNCTION app.memory_scope_owner();
CREATE OR REPLACE TRIGGER memory_owner BEFORE INSERT OR UPDATE OF organization_id, scope_id, personal_owner_user_id
  ON app.memory_files FOR EACH ROW EXECUTE FUNCTION app.memory_scoped_row_owner();
CREATE OR REPLACE TRIGGER memory_owner BEFORE INSERT OR UPDATE OF organization_id, scope_id, personal_owner_user_id
  ON app.memory_proposals FOR EACH ROW EXECUTE FUNCTION app.memory_scoped_row_owner();
CREATE OR REPLACE TRIGGER memory_owner
  BEFORE INSERT OR UPDATE OF organization_id, file_id, scope_id, personal_owner_user_id
  ON app.memory_file_revisions FOR EACH ROW EXECUTE FUNCTION app.memory_revision_owner();

-- ADR-0010, enforced by the database as defence in depth under the resolver: a personal row is visible to, and
-- writable by, only the session whose `app.user_id` (set transaction-locally by withTenant) is its owner. RESTRICTIVE,
-- so it ANDs with tenant_isolation: an admin of the same organization, a cell route without a user and any other
-- member read 0 rows and cannot insert one. FK cascades are not subject to it (memory-privacy.int.test.ts proves a
-- bot deletion still removes its memory).
DROP POLICY IF EXISTS personal_owner_only ON app.memory_scopes;
CREATE POLICY personal_owner_only ON app.memory_scopes AS RESTRICTIVE FOR ALL
  USING (personal_owner_user_id IS NULL
         OR personal_owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (personal_owner_user_id IS NULL
         OR personal_owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS personal_owner_only ON app.memory_files;
CREATE POLICY personal_owner_only ON app.memory_files AS RESTRICTIVE FOR ALL
  USING (personal_owner_user_id IS NULL
         OR personal_owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (personal_owner_user_id IS NULL
         OR personal_owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS personal_owner_only ON app.memory_file_revisions;
CREATE POLICY personal_owner_only ON app.memory_file_revisions AS RESTRICTIVE FOR ALL
  USING (personal_owner_user_id IS NULL
         OR personal_owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (personal_owner_user_id IS NULL
         OR personal_owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS personal_owner_only ON app.memory_proposals;
CREATE POLICY personal_owner_only ON app.memory_proposals AS RESTRICTIVE FOR ALL
  USING (personal_owner_user_id IS NULL
         OR personal_owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (personal_owner_user_id IS NULL
         OR personal_owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Keychain (Phase 07.4, D-04, D-06): a personal key is its owner's alone, as personal memory is. Same RESTRICTIVE shape
-- (ANDed with tenant_isolation) on the row's own `owner_user_id` (scope 'personal' always has one, by CHECK): an admin
-- of the same organization, a cell route without a user and any other member read 0 personal keys and cannot write
-- one. Unit keys (scope 'unit') stay under tenant isolation only; the API decides `vault.manage` on them.
DROP POLICY IF EXISTS personal_owner_only ON app.vault_items;
CREATE POLICY personal_owner_only ON app.vault_items AS RESTRICTIVE FOR ALL
  USING (scope <> 'personal'
         OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (scope <> 'personal'
         OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Grants of keys to bots (Phase 07.4, WINDOWS #182): a grant on a personal key says which bots its owner gave it to,
-- so it is the owner's alone, as the key is. RESTRICTIVE (ANDed with tenant_isolation): a grant is visible and
-- writable only while its key is visible to the session, i.e. through `vault_items`' own owner-only policy (another
-- member, an admin of the same organization and a session without a user see no grant on someone's personal key and
-- cannot write one); grants on unit keys stay under tenant isolation only. FK cascades (a deleted bot or key) are not
-- subject to it.
DROP POLICY IF EXISTS personal_owner_only ON app.agent_vault_grants;
CREATE POLICY personal_owner_only ON app.agent_vault_grants AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM app.vault_items v WHERE v.id = agent_vault_grants.vault_item_id))
  WITH CHECK (EXISTS (SELECT 1 FROM app.vault_items v WHERE v.id = agent_vault_grants.vault_item_id));

-- The cell's `alsoAllow` path over every grant (07.4-11, WINDOWS #182): `/agent-channel/v1/cell` runs without a user and
-- must still know which bots hold some key, so it can list `ocw_http_request` for them. SECURITY DEFINER as
-- ocw_migrator (BYPASSRLS), fixed search_path, scoped to the CALLER's organization; it returns agent ids only (never a
-- key, a handle, an owner or which key a bot holds).
CREATE OR REPLACE FUNCTION app.vault_grant_agents()
RETURNS TABLE (agent_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT DISTINCT g.agent_id FROM app.agent_vault_grants g
  WHERE g.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
$fn$;
REVOKE ALL ON FUNCTION app.vault_grant_agents() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.vault_grant_agents() TO ocw_app;

-- Sealed browser sessions (Phase 07.8, D-08, F-10, P-09): a member's sign-in to a site with a bot (the id of its sealed
-- `browser_session` secret, the site, the expiry) is its owner's alone, as a member connector connection is. Same
-- RESTRICTIVE shape, ANDed with tenant_isolation, on the row's own `user_id`: an admin of the same organization, a
-- session without a user (cell routes) and any other member read 0 rows and cannot insert, update or delete one. The
-- API answers 404 to anyone else. FK cascades (a deleted bot or secret) are not subject to it.
DROP POLICY IF EXISTS personal_owner_only ON app.browser_sessions;
CREATE POLICY personal_owner_only ON app.browser_sessions AS RESTRICTIVE FOR ALL
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Work Zone sign-ins (Phase 07.13, D-23, D-30, PD-03): a member's sealed sign-in to a site for their Work Zone sessions
-- is theirs alone, exactly as a bot browser session above. Same RESTRICTIVE shape on the row's own `user_id`: an admin,
-- another member and a user-less session (Device Link, the sweeps) read 0 rows and cannot insert, update or delete one;
-- the sweeps cross it only through `purge_work_browser_signins` below. FK cascades (a deleted secret) are not subject to
-- it.
DROP POLICY IF EXISTS personal_owner_only ON app.work_browser_signins;
CREATE POLICY personal_owner_only ON app.work_browser_signins AS RESTRICTIVE FOR ALL
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Work Zone start preferences (Phase 07.13.1.1.3, D-01; ADR-0050): a member's Work Zone preference is theirs alone, as
-- their Work Zone sign-ins are. Same RESTRICTIVE shape on the row's own `user_id`: an admin, another member and a
-- session without a user read 0 rows and cannot insert, update or delete one. FK cascades (a deleted organization) are
-- not subject to it.
DROP POLICY IF EXISTS personal_owner_only ON app.work_zone_user_preferences;
CREATE POLICY personal_owner_only ON app.work_zone_user_preferences AS RESTRICTIVE FOR ALL
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Dictation language (Phase 07.13.1.1.5, D-03; ADR-0052): a member's dictation language is theirs alone, as their Work
-- Zone start preference is. Same RESTRICTIVE shape on the row's own `user_id`: an admin, another member and a session
-- without a user read 0 rows and cannot insert, update or delete one. FK cascades (a deleted organization) are not
-- subject to it.
DROP POLICY IF EXISTS personal_owner_only ON app.dictation_user_preferences;
CREATE POLICY personal_owner_only ON app.dictation_user_preferences AS RESTRICTIVE FOR ALL
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- The browser sweep (07.8-21; D-08, R7, R9): sign-in cards that waited 15 minutes expire, and sessions expired for 7
-- days are removed; since 07.8-28 (WINDOWS #271) takeover leases left by a dead API instance are cleared. The sweep runs without a user, across organizations:
-- - `browser_sweep_organizations` lists the organizations that have such work (ids only, keyset-paged by id); the API
--   then works inside each organization's own withTenant() transaction;
-- - `purge_browser_sessions` deletes, in the CALLER's organization only (`app.organization_id` of the tenant
--   transaction, never an argument), the sessions that expired before `p_before`, past the owner-only policy no
--   user-less session could cross. Their sealed secrets go with them (`browser_session_secret_cleanup`). It returns the
--   ids, the owner, the bot and the site for the audit only: never a secret id or any sealed value.
CREATE OR REPLACE FUNCTION app.browser_sweep_organizations(
  p_now timestamptz, p_before timestamptz, p_after uuid, p_limit integer)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT o.organization_id FROM (
    SELECT r.organization_id FROM app.browser_signin_requests r
    WHERE r.status IN ('waiting', 'signing_in') AND r.expires_at <= p_now
    UNION
    SELECT b.organization_id FROM app.browser_sessions b WHERE b.expires_at < p_before
    UNION
    SELECT c.organization_id FROM app.browser_contexts c WHERE c.private_close_pending AND c.closed_at IS NOT NULL
    UNION
    SELECT s.organization_id FROM app.browser_sessions s JOIN app.signin_profiles p
      ON p.organization_id=s.organization_id AND p.id=s.profile_id
     WHERE least(s.expires_at,p.expires_at)<=p_now OR p.revoked_at IS NOT NULL OR p.revision<>s.profile_revision
       OR (p.user_id<>s.user_id AND NOT EXISTS(SELECT FROM app.signin_profile_grants g
         WHERE g.organization_id=p.organization_id AND g.profile_id=p.id AND g.recipient_id=s.user_id
           AND g.revision=p.revision AND g.revoked_at IS NULL AND g.expires_at>p_now))
    UNION
    -- 07.8-28 (WINDOWS #271, #244): a takeover lease whose holding API instance died (nobody released it).
    SELECT c.organization_id FROM app.browser_contexts c
    WHERE c.controller_user_id IS NOT NULL AND c.closed_at IS NULL AND c.lease_expires_at <= p_now
  ) o
  WHERE p_after IS NULL OR o.organization_id > p_after
  ORDER BY o.organization_id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
CREATE OR REPLACE FUNCTION app.purge_browser_sessions(p_before timestamptz)
RETURNS TABLE (id uuid, user_id uuid, agent_id uuid, site_key text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DELETE FROM app.browser_sessions b
  WHERE b.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND b.expires_at < p_before
  RETURNING b.id, b.user_id, b.agent_id, b.site_key
$fn$;
-- 07.8-28 (WINDOWS #287): a bot's deletion is a soft delete (`agents.deleted_at`), so the FK cascade that takes its
-- sessions on a hard delete never fires. `purge_deleted_bot_browser_sessions` deletes, in the CALLER's organization
-- only, every member's sealed session with that bot, past the owner-only policy (the person deleting the bot, an admin
-- or its owner, reads none of the other members' rows), and only once the bot is deleted: a live bot's sessions are
-- never touched. Their secrets go with them (`browser_session_secret_cleanup`). Returns ids, owner, bot and site for the
-- audit only.
CREATE OR REPLACE FUNCTION app.purge_deleted_bot_browser_sessions(p_agent uuid)
RETURNS TABLE (id uuid, user_id uuid, agent_id uuid, site_key text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DELETE FROM app.browser_sessions b
  WHERE b.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND b.agent_id = p_agent
    AND EXISTS (SELECT 1 FROM app.agents a
                 WHERE a.organization_id = b.organization_id AND a.id = p_agent AND a.deleted_at IS NOT NULL)
  RETURNING b.id, b.user_id, b.agent_id, b.site_key
$fn$;
REVOKE ALL ON FUNCTION app.purge_deleted_bot_browser_sessions(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_deleted_bot_browser_sessions(uuid) TO ocw_app;
REVOKE ALL ON FUNCTION app.browser_sweep_organizations(timestamptz, timestamptz, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.purge_browser_sessions(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.browser_sweep_organizations(timestamptz, timestamptz, uuid, integer) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.purge_browser_sessions(timestamptz) TO ocw_app;

-- The Work Zone browser sweep (Phase 07.13, D-20, D-23, PD-14), the same shape as the bots' above. It runs without a
-- user, across organizations:
-- - `work_browser_sweep_organizations` lists the organizations that have a Work Zone sign-in that expired before
--   `p_before` or a session browser's takeover lease that lapsed at `p_now` (its holding API instance died, nobody
--   released it); ids only, keyset-paged by id, at most 1000. The API then works inside each organization's own
--   withTenant() transaction. The API passes the lease cutoff (now minus the dead-lease grace) as `p_now` and the
--   sign-in cutoff (now) as `p_before` (07.13 review LO-05: the names are kept, a rename needs a DROP FUNCTION);
-- - `purge_work_browser_signins` deletes, in the CALLER's organization only (`app.organization_id` of the tenant
--   transaction, never an argument), the member sign-ins that expired before `p_before`, past the owner-only policy no
--   user-less session could cross. Their sealed secrets go with them (`work_browser_signin_secret_cleanup`) and a
--   session browser that had one loaded only unlinks it. It returns the ids, the owner and the site for the audit only:
--   never a secret id or any sealed value.
CREATE OR REPLACE FUNCTION app.work_browser_sweep_organizations(
  p_now timestamptz, p_before timestamptz, p_after uuid, p_limit integer)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT o.organization_id FROM (
    SELECT s.organization_id FROM app.work_browser_signins s WHERE s.expires_at < p_before
    UNION
    SELECT w.organization_id FROM app.work_browsers w
    WHERE w.lease_id IS NOT NULL AND w.lease_expires_at <= p_now
  ) o
  WHERE p_after IS NULL OR o.organization_id > p_after
  ORDER BY o.organization_id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
CREATE OR REPLACE FUNCTION app.purge_work_browser_signins(p_before timestamptz)
RETURNS TABLE (id uuid, user_id uuid, site_key text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DELETE FROM app.work_browser_signins s
  WHERE s.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND s.expires_at < p_before
  RETURNING s.id, s.user_id, s.site_key
$fn$;
REVOKE ALL ON FUNCTION app.work_browser_sweep_organizations(timestamptz, timestamptz, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.purge_work_browser_signins(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_browser_sweep_organizations(timestamptz, timestamptz, uuid, integer) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.purge_work_browser_signins(timestamptz) TO ocw_app;

-- Historical unbound devices keep their IDs for an owner-approved upgrade.
-- Drop the obsolete function and its grants on both earlier and fresh installations.
DROP FUNCTION IF EXISTS app.lookup_device_token(text);

-- ADR-0104 transition mode only: an unbound device's `ocwd_` token hash → its ids. Never a bound, upgraded
-- or revoked device (the devices_identity_ck check keeps unbound = generation 0 with a token hash). The API
-- rechecks the row, its owner and `device.link` inside the device's tenant before it issues anything.
CREATE OR REPLACE FUNCTION app.lookup_legacy_device_token(p_token_hash text)
RETURNS TABLE (device_id uuid, organization_id uuid, owner_user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT d.id, d.organization_id, d.owner_user_id FROM app.devices d
  WHERE d.token_hash = p_token_hash AND d.identity_state = 'unbound' AND d.key_generation = 0
    AND d.key_fingerprint IS NULL AND d.revoked_at IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.lookup_legacy_device_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_legacy_device_token(text) TO ocw_app;

-- Pre-tenant lookups. Return only the fields needed to open withTenant().
CREATE OR REPLACE FUNCTION app.lookup_agent_credential(p_token_hash text)
RETURNS TABLE (credential_id uuid, organization_id uuid, agent_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT c.id, c.organization_id, c.agent_id FROM app.agent_credentials c
  WHERE c.token_hash = p_token_hash AND c.revoked_at IS NULL
$fn$;

CREATE OR REPLACE FUNCTION app.lookup_device_enrollment(p_code_hash text)
RETURNS TABLE (organization_id uuid, user_id uuid, expires_at timestamptz, consumed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT e.organization_id, e.user_id, e.expires_at, e.consumed_at FROM app.device_enrollments e
  WHERE e.code_hash = p_code_hash
$fn$;

REVOKE ALL ON FUNCTION app.lookup_agent_credential(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.lookup_device_enrollment(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_agent_credential(text) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.lookup_device_enrollment(text) TO ocw_app;

-- Attachment sweeper (Plan 04-04): ids of attachments whose objects are due for deletion across organizations
-- (pending/rejected for 24 h, deleted for 30 days). Ids only, like the lookups above; the sweeper re-checks each
-- row inside its own organization's withTenant() transaction. p_now lets tests inject the clock.
-- Phase 07.25 (D-33): plus server-made copies never sent (ready, `copied_from_kind` set, no message, no work prompt)
-- for 24 h; a browser upload (`copied_from_kind` null) keeps the two arms above.
CREATE OR REPLACE FUNCTION app.due_attachment_sweeps(p_limit integer, p_now timestamptz DEFAULT now())
RETURNS TABLE (id uuid, organization_id uuid, conversation_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT a.id, a.organization_id, a.conversation_id FROM app.attachments a
  WHERE a.purged_at IS NULL
    AND (
      (a.status IN ('pending', 'rejected') AND a.created_at < p_now - interval '24 hours')
      OR (a.status = 'deleted' AND coalesce(a.deleted_at, a.created_at) < p_now - interval '30 days')
      OR (a.status = 'ready' AND a.copied_from_kind IS NOT NULL AND a.message_id IS NULL AND a.work_prompt_id IS NULL
          AND a.created_at < p_now - interval '24 hours')
    )
  ORDER BY a.created_at
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_attachment_sweeps(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_attachment_sweeps(integer, timestamptz) TO ocw_app;

-- AI generation sweeper (Plan 05-06, D-05): running generations whose heartbeat is older than p_before (their API
-- process died or stalled). Ids only; the sweeper re-checks and finalizes each row as `interrupted` inside its own
-- organization's withTenant() transaction.
CREATE OR REPLACE FUNCTION app.stale_ai_generations(p_limit integer, p_before timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT g.id, g.organization_id FROM app.ai_generations g
  WHERE g.status = 'running' AND g.heartbeat_at < p_before
  ORDER BY g.heartbeat_at
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.stale_ai_generations(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.stale_ai_generations(integer, timestamptz) TO ocw_app;

-- AI chat queue pickup (Plan 06-06, P-08): conversations with an addressed, unanswered, unskipped message and no
-- running generation (a crash between a finalize and the next start, or a requester at the concurrency cap). Ids
-- only; the sweeper starts each queue inside that organization's withTenant() transaction, under the stream lock.
CREATE OR REPLACE FUNCTION app.pending_ai_queues(p_limit integer)
RETURNS TABLE (organization_id uuid, conversation_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT c.organization_id, c.conversation_id
  FROM app.ai_message_context c
  JOIN app.messages m ON m.id = c.message_id AND m.deleted_at IS NULL
  JOIN app.conversations conv ON conv.id = c.conversation_id AND conv.archived_at IS NULL
  WHERE c.author_kind = 'user' AND c.addressed AND c.answered_by_generation_id IS NULL AND c.skip_reason IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM app.ai_generations g WHERE g.conversation_id = c.conversation_id AND g.status = 'running'
    )
  GROUP BY c.organization_id, c.conversation_id
  ORDER BY min(c.created_at)
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.pending_ai_queues(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pending_ai_queues(integer) TO ocw_app;

-- Sandbox policy re-push (07.8 policy fix; D-09, the kill switch): sandboxd keeps every organization's policy in memory
-- only and refuses to start anything without one, so after it restarts the API's events consumer pushes the policy of
-- every organization that has a sandbox row. Organization ids only, keyset-paged by id; the consumer then reads each
-- policy inside that organization's own withTenant() transaction.
CREATE OR REPLACE FUNCTION app.sandbox_organizations(p_after uuid, p_limit integer)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT DISTINCT b.organization_id FROM app.bot_sandboxes b
  WHERE p_after IS NULL OR b.organization_id > p_after
  ORDER BY b.organization_id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.sandbox_organizations(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sandbox_organizations(uuid, integer) TO ocw_app;

-- Shared Work Zone projects and session audiences (Phase 07.9; C-01, D-02, D-04, D-09, D-11, D-12; P-03, ADR-0030).
-- THIS IS THE ONLY COPY OF THE AUDIENCE RULE. The resolver's facts (work-session/facts.ts), the readable lists and
-- counts, the live fan-out and the RLS backstop (plan 12, RESTRICTIVE `audience_backstop`) all call these functions;
-- nothing re-implements them in TypeScript or in another policy. They are SECURITY DEFINER as ocw_migrator (BYPASSRLS),
-- so a policy that calls them never recurses through the grant tables' own policies, and therefore each one scopes every
-- read to the CALLER's organization itself (`app.organization_id` of the tenant transaction, never an argument): an id
-- of another organization finds nothing. Fixed search_path, every table schema-qualified; none returns a title, a path
-- or a person's name (team names only, units being visible to the whole organization).
--
-- - Project access (D-02), `work_project_access(unit, user)`: `lead` / `member` = a direct membership of the project
--   unit; `team` = an assigned team (or department) on the path of one of the user's memberships of a team or
--   department, so a department assignment covers its teams, and never through a membership of a project nested under
--   the assigned team (D-14: projects are leaves, `ALLOWED_PARENT_KINDS`, so excluding project memberships excludes
--   every project descendant; the same holds for a `teams` audience); `admin` = an active admin (a fact for the backstop only: the resolver's admin rule is
--   its own explicit, audited precondition, P-03). People who are not active members of the organization have none.
-- - Personal projects (a repo no team project links): access is the use of the device, owner ∪ `shared` ∪ an active
--   user grant ∪ an active unit grant on a membership path. This is the SQL twin of `deviceModeCap(...) !== null`
--   (apps/api/src/modules/device/access.ts: revoked rows never match, `shared` applies to everyone); plan 05 proves
--   the parity on generated fixtures. Any change here changes there, in the same commit. Or an active grant on this one
--   folder (ADR-0127, `_work_project_granted`; its twin is `onProject`). A private folder (ADR-0106) takes only that one.
-- - Session facts (D-04, D-11, D-12), `work_session_access(session, user)`: `viewer` when the person has project access
--   (admins excluded) and the audience includes them: `project`; `teams` = an active unit grant whose team is still
--   assigned and on one of their membership paths; `people` = an active user grant; `owner` adds nobody. Entries outside
--   project access (a person who left, a team no longer assigned, a deleted unit) grant nothing, although their rows
--   stay. `creator` (personal project, or team project with access) / `creator_left` (team project without access);
--   `device_owner` always; `admin`; `project_lead` = a lead membership of the project unit. '{}' = no relation.
-- - Who can see a session, `work_session_viewers(session)`: every active member whose facts include `creator`,
--   `creator_left`, `device_owner` or `viewer`, computed by calling `work_session_access` itself, with one reason each
--   (`owner`, `owner_left`, `device_owner`, `lead`, `member`, `team` + the team it comes through, `device`). Admins are
--   never enumerated for being admins; `project_lead` alone does not let anyone see an `owner` session.
CREATE OR REPLACE FUNCTION app.work_project_access(p_unit uuid, p_user uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  me AS (
    SELECT om.role FROM org
    JOIN app.org_members om ON om.organization_id = org.id AND om.user_id = p_user AND om.deactivated_at IS NULL
  ),
  proj AS (
    SELECT u.id FROM org
    JOIN app.org_units u ON u.organization_id = org.id AND u.id = p_unit AND u.kind = 'project'
  ),
  direct AS (
    SELECT um.role FROM proj
    JOIN app.unit_memberships um
      ON um.organization_id = (SELECT id FROM org) AND um.unit_id = proj.id AND um.user_id = p_user
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM me) OR NOT EXISTS (SELECT 1 FROM proj) THEN NULL
    WHEN EXISTS (SELECT 1 FROM direct WHERE role = 'lead') THEN 'lead'
    WHEN EXISTS (SELECT 1 FROM direct) THEN 'member'
    WHEN EXISTS (
      SELECT 1 FROM app.work_project_teams t
      JOIN app.unit_memberships um ON um.organization_id = t.organization_id AND um.user_id = p_user
      JOIN app.org_units ou ON ou.organization_id = um.organization_id AND ou.id = um.unit_id AND ou.kind <> 'project'
      WHERE t.organization_id = (SELECT id FROM org) AND t.project_unit_id = p_unit AND t.team_unit_id = ANY (ou.path)
    ) THEN 'team'
    WHEN (SELECT role FROM me) = 'admin' THEN 'admin'
  END
$fn$;

-- Earlier upgrade fixtures install this prefix before the launch relations exist.
-- The full post-migration pass replaces the empty restriction below in the same transaction.
CREATE OR REPLACE FUNCTION app._work_launch_ceiling(p_session uuid,p_user uuid)
RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT '{}'::text[]
$fn$;
REVOKE ALL ON FUNCTION app._work_launch_ceiling(uuid,uuid) FROM PUBLIC, ocw_app;

-- ADR-0106: the same prefix pattern. The ADR-0106 section at the end replaces this empty restriction.
CREATE OR REPLACE FUNCTION app._work_personal_hidden(p_session uuid,p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT false
$fn$;
REVOKE ALL ON FUNCTION app._work_personal_hidden(uuid,uuid) FROM PUBLIC, ocw_app;

-- ADR-0127: a folder its device's owner shares with this person (or one of their units). Replaced in the same section.
CREATE OR REPLACE FUNCTION app._work_project_granted(p_project uuid,p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT false
$fn$;
REVOKE ALL ON FUNCTION app._work_project_granted(uuid,uuid) FROM PUBLIC, ocw_app;

-- The creator shortcut also applies to a new row, before work_session_access can see it.
-- Restrict the same caller on a reserved id, even when no session is visible yet.
CREATE OR REPLACE FUNCTION app.work_launch_creator_allowed(p_session uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT NOT ('launch_blocked'=ANY(app._work_launch_ceiling(p_session,
    nullif(current_setting('app.user_id',true),'')::uuid)))
$fn$;
REVOKE ALL ON FUNCTION app.work_launch_creator_allowed(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_launch_creator_allowed(uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.work_session_access(p_session uuid, p_user uuid)
RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  s AS (
    SELECT ws.id, ws.visibility, ws.created_by, ws.device_id, ws.project_id, ws.mcp_bound, r.unit_id, d.owner_user_id, d.shared, p.kind,
      app._work_launch_ceiling(p_session,p_user) AS ceiling
    FROM org
    JOIN app.work_sessions ws ON ws.organization_id = org.id AND ws.id = p_session
    JOIN app.projects p ON p.organization_id = ws.organization_id AND p.id = ws.project_id
    JOIN app.devices d ON d.organization_id = ws.organization_id AND d.id = ws.device_id
    LEFT JOIN app.work_project_repos r ON r.organization_id = ws.organization_id AND r.project_id = ws.project_id
  ),
  me AS (
    SELECT om.role FROM org
    JOIN app.org_members om ON om.organization_id = org.id AND om.user_id = p_user AND om.deactivated_at IS NULL
  ),
  paths AS (
    SELECT ou.path, ou.kind FROM org
    JOIN app.unit_memberships um ON um.organization_id = org.id AND um.user_id = p_user
    JOIN app.org_units ou ON ou.organization_id = um.organization_id AND ou.id = um.unit_id
  ),
  acc AS (
    SELECT CASE
      -- Team project: lead, member or team (an admin's access is the resolver's explicit rule, not a viewer).
      WHEN s.unit_id IS NOT NULL THEN nullif(app.work_project_access(s.unit_id, p_user), 'admin')
      -- Personal project: the use of the device (deviceModeCap(...) !== null).
      WHEN s.owner_user_id = p_user OR s.shared OR EXISTS (
        SELECT 1 FROM app.device_grants g
        WHERE g.organization_id = (SELECT id FROM org) AND g.device_id = s.device_id AND g.revoked_at IS NULL
          AND ((g.principal_kind = 'user' AND g.principal_id = p_user)
               OR (g.principal_kind = 'unit' AND EXISTS (SELECT 1 FROM paths p WHERE g.principal_id = ANY (p.path))))
      ) THEN 'device'
      -- Or this one folder, shared by the device's owner (ADR-0127).
      WHEN app._work_project_granted(s.project_id, p_user) THEN 'project_grant'
    END AS level
    FROM s
  )
  SELECT coalesce((
    SELECT CASE WHEN 'launch_blocked'=ANY(s.ceiling) THEN ARRAY['launch_blocked']::text[]
      WHEN s.mcp_bound AND NOT EXISTS (
      SELECT FROM app.workspace_mcp_audience a WHERE a.organization_id=(SELECT id FROM org)
        AND a.work_session_id=s.id AND a.user_id=p_user
    ) THEN ARRAY['mcp_blocked']::text[] ELSE array_remove(ARRAY[
      CASE WHEN s.mcp_bound THEN 'mcp_bound' END,
      CASE WHEN s.created_by = p_user AND (s.unit_id IS NULL OR acc.level IS NOT NULL) THEN 'creator' END,
      CASE WHEN s.created_by = p_user AND s.unit_id IS NOT NULL AND acc.level IS NULL THEN 'creator_left' END,
      CASE WHEN s.owner_user_id = p_user THEN 'device_owner' END,
      CASE WHEN me.role = 'admin' THEN 'admin' END,
      CASE WHEN acc.level IS NOT NULL AND (
        s.visibility = 'project'
        OR (s.visibility = 'teams' AND EXISTS (
          SELECT 1 FROM app.work_session_grants g
          JOIN app.work_project_teams t
            ON t.organization_id = g.organization_id AND t.project_unit_id = s.unit_id AND t.team_unit_id = g.subject_id
          WHERE g.organization_id = (SELECT id FROM org) AND g.work_session_id = s.id AND g.subject_kind = 'unit'
            AND g.revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM paths p WHERE p.kind <> 'project' AND g.subject_id = ANY (p.path))
        ))
        OR (s.visibility = 'people' AND EXISTS (
          SELECT 1 FROM app.work_session_grants g
          WHERE g.organization_id = (SELECT id FROM org) AND g.work_session_id = s.id AND g.subject_kind = 'user'
            AND g.subject_id = p_user AND g.revoked_at IS NULL
        ))
      ) THEN 'viewer' END,
      CASE WHEN s.unit_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM app.unit_memberships um
        WHERE um.organization_id = (SELECT id FROM org) AND um.unit_id = s.unit_id AND um.user_id = p_user
          AND um.role = 'lead'
      ) THEN 'project_lead' END
    ], NULL::text) || s.ceiling END
    FROM s CROSS JOIN me CROSS JOIN acc
    WHERE (s.kind <> 'scratch' OR s.created_by = p_user)
      -- ADR-0106: a personal project's sessions belong to its creator alone, even on a shared device.
      AND NOT app._work_personal_hidden(p_session, p_user)
  ), '{}'::text[])
$fn$;

-- The team through which a person reaches a team project (for `team` reasons): an assigned team on one of their
-- membership paths, preferring (for a `teams` audience) one the session selects. Same joins as the `team` branch above.
CREATE OR REPLACE FUNCTION app.work_project_team_via(p_unit uuid, p_user uuid, p_session uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT t.team_unit_id FROM app.work_project_teams t
  JOIN app.unit_memberships um ON um.organization_id = t.organization_id AND um.user_id = p_user
  JOIN app.org_units ou ON ou.organization_id = um.organization_id AND ou.id = um.unit_id AND ou.kind <> 'project'
  WHERE t.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND t.project_unit_id = p_unit AND t.team_unit_id = ANY (ou.path)
  ORDER BY (p_session IS NOT NULL AND EXISTS (
    SELECT 1 FROM app.work_session_grants g
    WHERE g.organization_id = t.organization_id AND g.work_session_id = p_session AND g.subject_kind = 'unit'
      AND g.subject_id = t.team_unit_id AND g.revoked_at IS NULL
  )) DESC, t.team_unit_id
  LIMIT 1
$fn$;

CREATE OR REPLACE FUNCTION app.work_project_people(p_unit uuid)
RETURNS TABLE (user_id uuid, reason text, via uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT a.user_id, a.level,
         CASE WHEN a.level = 'team' THEN app.work_project_team_via(p_unit, a.user_id) END
  FROM (
    SELECT om.user_id, app.work_project_access(p_unit, om.user_id) AS level
    FROM app.org_members om
    WHERE om.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND om.deactivated_at IS NULL
  ) a
  WHERE a.level IN ('lead', 'member', 'team')
$fn$;

CREATE OR REPLACE FUNCTION app.work_session_viewers(p_session uuid)
RETURNS TABLE (user_id uuid, reason text, via uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  s AS (
    SELECT ws.id, ws.visibility, r.unit_id
    FROM org
    JOIN app.work_sessions ws ON ws.organization_id = org.id AND ws.id = p_session
    LEFT JOIN app.work_project_repos r ON r.organization_id = ws.organization_id AND r.project_id = ws.project_id
  ),
  f AS (
    SELECT om.user_id, app.work_session_access(s.id, om.user_id) AS facts, s.unit_id, s.visibility
    FROM s
    JOIN app.org_members om ON om.organization_id = (SELECT id FROM org) AND om.deactivated_at IS NULL
  ),
  r AS (
    SELECT f.user_id, f.unit_id, f.visibility, CASE
      WHEN 'creator' = ANY (f.facts) THEN 'owner'
      WHEN 'creator_left' = ANY (f.facts) THEN 'owner_left'
      WHEN 'device_owner' = ANY (f.facts) THEN 'device_owner'
      WHEN f.unit_id IS NULL THEN 'device'
      ELSE app.work_project_access(f.unit_id, f.user_id)
    END AS reason
    FROM f
    WHERE f.facts && ARRAY['creator', 'creator_left', 'device_owner', 'viewer']::text[]
  )
  SELECT r.user_id, r.reason,
         CASE WHEN r.reason = 'team' THEN
           app.work_project_team_via(r.unit_id, r.user_id, CASE WHEN r.visibility = 'teams' THEN p_session END)
         END
  FROM r
$fn$;

-- The list DTO's summary (UI-SPEC R1, § 1.5): the audience kind, how many of its selected entries still count (teams
-- still assigned; people other than the creator who still see it through the rule above), whether it differs from the
-- project's default (absent settings = `project`; a personal project compares with `project`), the first active team's
-- name, and the team project. Never a person's name.
CREATE OR REPLACE FUNCTION app.work_session_visibility_summary(p_session uuid)
RETURNS TABLE (kind text, active_count integer, differs_from_default boolean, first_team_name text,
               team_project_id uuid, team_project_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  s AS (
    SELECT ws.id, ws.visibility, ws.created_by, r.unit_id, pu.name AS unit_name,
           coalesce(ps.default_visibility, 'project') AS default_visibility
    FROM org
    JOIN app.work_sessions ws ON ws.organization_id = org.id AND ws.id = p_session
    LEFT JOIN app.work_project_repos r ON r.organization_id = ws.organization_id AND r.project_id = ws.project_id
    LEFT JOIN app.org_units pu ON pu.organization_id = r.organization_id AND pu.id = r.unit_id
    LEFT JOIN app.work_project_settings ps ON ps.organization_id = r.organization_id AND ps.unit_id = r.unit_id
  ),
  teams AS (
    SELECT tu.id, tu.name FROM s
    JOIN app.work_session_grants g
      ON g.organization_id = (SELECT id FROM org) AND g.work_session_id = s.id AND g.subject_kind = 'unit'
         AND g.revoked_at IS NULL
    JOIN app.work_project_teams t
      ON t.organization_id = g.organization_id AND t.project_unit_id = s.unit_id AND t.team_unit_id = g.subject_id
    JOIN app.org_units tu ON tu.organization_id = t.organization_id AND tu.id = t.team_unit_id
  ),
  people AS (
    SELECT g.subject_id FROM s
    JOIN app.work_session_grants g
      ON g.organization_id = (SELECT id FROM org) AND g.work_session_id = s.id AND g.subject_kind = 'user'
         AND g.revoked_at IS NULL AND g.subject_id <> s.created_by
    WHERE 'viewer' = ANY (app.work_session_access(s.id, g.subject_id))
  )
  SELECT s.visibility,
         CASE s.visibility
           WHEN 'teams' THEN (SELECT count(*)::int FROM teams)
           WHEN 'people' THEN (SELECT count(*)::int FROM people)
           ELSE 0
         END,
         s.visibility <> CASE WHEN s.unit_id IS NULL THEN 'project' ELSE s.default_visibility END,
         CASE WHEN s.visibility = 'teams' THEN (SELECT name FROM teams ORDER BY lower(name), id LIMIT 1) END,
         s.unit_id, s.unit_name
  FROM s
$fn$;

-- Unlink impact (D-09, UI-SPEC "Unlink" dialog): how many non-archived sessions a repo has, whatever the caller can see
-- (a number only; the backstop would otherwise hide the sessions outside the caller's audience).
CREATE OR REPLACE FUNCTION app.work_project_repo_session_count(p_project uuid)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT count(*)::int FROM app.work_sessions ws
  WHERE ws.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND ws.project_id = p_project AND ws.status <> 'archived'
$fn$;

-- The resolver's session shape (07.9-12): the device's owner and revocation and the team project's unit path, whatever
-- the caller can see. `sessionFactsForUsers` decides OTHER people on a session (who still reads it after an audience
-- change, the live fan-out), so these facts must not depend on the caller's own audience under the backstop. Ids and
-- one flag only (never a title, a path or a name).
CREATE OR REPLACE FUNCTION app.work_session_shape(p_session uuid)
RETURNS TABLE (owner uuid, revoked boolean, unit_path uuid[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT d.owner_user_id, d.revoked_at IS NOT NULL, ou.path
  FROM app.work_sessions ws
  JOIN app.devices d ON d.organization_id = ws.organization_id AND d.id = ws.device_id
  LEFT JOIN app.work_project_repos r ON r.organization_id = ws.organization_id AND r.project_id = ws.project_id
  LEFT JOIN app.org_units ou ON ou.organization_id = r.organization_id AND ou.id = r.unit_id
  WHERE ws.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid AND ws.id = p_session
$fn$;

-- Whether a session exists in the CALLER's organization, whatever the caller can see (07.9-12): the live `ws:`
-- re-decision tells someone the audience just removed why they lost the view (`cause` = visibility), although the
-- backstop now hides the row from them. A boolean only (never a title or a person); a subscription that never was
-- allowed gets no cause, so an id is never confirmed to someone who had not seen it.
CREATE OR REPLACE FUNCTION app.work_session_exists(p_session uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM app.work_sessions ws
    WHERE ws.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid AND ws.id = p_session
  )
$fn$;

-- A bot's start caps (Phase 07.16, D-15, PD-10), whatever the sponsor can see: the start runs in the sponsor's
-- transaction, where the backstop hides other people's sessions, but the caps count every one of the caller's
-- organization. Counts and one flag only (never a title, a person or a prompt): this bot's active sessions, the
-- organization's active bot sessions, this bot's prompts of the last hour, and whether an active session works on the
-- project's own tree (`worktree = false`). `p_states` are the API's active states (`ACTIVE_STATES`, one copy).
-- It bypasses RLS and backs every cap, so it fails closed (07.16 code review WR-10): without a tenant setting it
-- raises instead of counting zero and letting every cap pass.
-- Phase 07.17.1.1 (D-06, PD-12): each file transfer the API enqueued for the bot (a `bot_work_session_files` row) is one
-- unit of the same hourly prompt budget, whatever its outcome, so `bot_prompts_hour` counts the bot's prompts and its
-- ledger rows of the last hour (a failed move is never a free retry).
CREATE OR REPLACE FUNCTION app.bot_work_session_load(p_agent uuid, p_project uuid, p_states text[])
RETURNS TABLE (bot_active integer, org_active integer, bot_prompts_hour integer, tree_busy boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'tenant context required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT
    (SELECT count(*)::int FROM app.work_sessions ws
      WHERE ws.organization_id = v_org AND ws.started_by_agent_id = p_agent AND ws.status = ANY (p_states)),
    (SELECT count(*)::int FROM app.work_sessions ws
      WHERE ws.organization_id = v_org AND ws.started_by_agent_id IS NOT NULL AND ws.status = ANY (p_states)),
    (SELECT count(*)::int FROM app.work_prompts wp
      WHERE wp.organization_id = v_org AND wp.author_agent_id = p_agent AND wp.created_at > now() - interval '1 hour')
    + (SELECT count(*)::int FROM app.bot_work_session_files f
      WHERE f.organization_id = v_org AND f.agent_id = p_agent AND f.created_at > now() - interval '1 hour'),
    EXISTS (SELECT 1 FROM app.work_sessions ws
      WHERE ws.organization_id = v_org AND ws.project_id = p_project AND NOT ws.worktree
        AND ws.status = ANY (p_states));
END
$fn$;

REVOKE ALL ON FUNCTION app.work_project_access(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.work_session_access(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.work_project_team_via(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.work_project_people(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.work_session_viewers(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.work_session_visibility_summary(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.work_project_repo_session_count(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.work_session_exists(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.work_session_shape(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.bot_work_session_load(uuid, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_project_access(uuid, uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.work_session_access(uuid, uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.work_project_people(uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.work_session_viewers(uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.work_session_visibility_summary(uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.work_project_repo_session_count(uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.work_session_exists(uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.work_session_shape(uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.bot_work_session_load(uuid, uuid, text[]) TO ocw_app;

-- The audience backstop (Phase 07.9, D-09, D-13, P-10; ADR-0030): the database's second line of defence under the
-- resolver, so a route that forgets the resolver still cannot read or change a session outside the user's relations.
-- RESTRICTIVE, so it ANDs with tenant_isolation (which stays as it is) and never widens anything.
-- - The rule's only copy is `app.work_session_access` above (C-01, P-03). A user request sees a session when the rule
--   gives it a seeing relation: `creator`, `creator_left` (D-12), `device_owner` (D-11), `viewer`, or `admin` (the
--   admin rule is the resolver's explicit, audited precondition; the database only lets the rows through). A
--   `project_lead` fact alone sees nothing, as in `work_session_viewers` (the resolver denies it every grain).
-- - Both clauses also pass the creator's own row by `created_by` first: the rule always gives an active creator
--   `creator` or `creator_left`, but it cannot find a row that does not exist yet, and PostgreSQL judges a new row of
--   `INSERT … RETURNING` by USING as well (a deactivated member's requests never reach the database). It is also the
--   cheap test that spares the function call on the creator's own rows. On UPDATE the rule reads the row as it was before the statement, so a lead may narrow a session in one
--   statement that leaves them outside it; USING then hides it from every later read.
-- - The prompts, approvals and audience grants of a session are visible and writable while the session itself is
--   (the `agent_vault_grants` EXISTS precedent). The function is SECURITY DEFINER (BYPASSRLS), so the policies never
--   recurse through each other (Pitfall 1).
-- - LIMIT (D-13): it judges user requests only. A transaction without a user (`app.user_id` = '', set by withTenant
--   for Device Link, the re-authorization sweeps and cell routes) passes explicitly, because those paths write
--   sessions; they stay under tenant isolation only. The follow-up is an explicit system actor (ADR-0030).
-- - Not covered: `device_commands` (read and acked only by user-less device paths; user paths only enqueue) and
--   `stream_events` (generic for every topic, hot append path; `ws:` topics are gated by the topic authorizer).
-- - FK cascades are not subject to RLS (a deleted device or project still removes its sessions).
DROP POLICY IF EXISTS audience_backstop ON app.work_sessions;
CREATE POLICY audience_backstop ON app.work_sessions AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR (NOT mcp_bound AND created_by = nullif(current_setting('app.user_id', true), '')::uuid
             AND app.work_launch_creator_allowed(id))
         OR app.work_session_access(id, nullif(current_setting('app.user_id', true), '')::uuid)
            && ARRAY['creator', 'creator_left', 'device_owner', 'viewer', 'admin']::text[])
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR (NOT mcp_bound AND created_by = nullif(current_setting('app.user_id', true), '')::uuid
             AND app.work_launch_creator_allowed(id))
         OR app.work_session_access(id, nullif(current_setting('app.user_id', true), '')::uuid)
            && ARRAY['creator', 'creator_left', 'device_owner', 'viewer', 'admin']::text[]);
DROP POLICY IF EXISTS audience_backstop ON app.work_prompts;
CREATE POLICY audience_backstop ON app.work_prompts AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_prompts.work_session_id))
  WITH CHECK (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_prompts.work_session_id));
DROP POLICY IF EXISTS audience_backstop ON app.work_approvals;
CREATE POLICY audience_backstop ON app.work_approvals AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_approvals.work_session_id))
  WITH CHECK (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_approvals.work_session_id));
DROP POLICY IF EXISTS audience_backstop ON app.work_session_grants;
CREATE POLICY audience_backstop ON app.work_session_grants AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_session_grants.work_session_id))
  WITH CHECK (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_session_grants.work_session_id));
-- Phase 07.6 (D-11): a session's memory summary state follows its session, as its prompts and approvals do.
DROP POLICY IF EXISTS audience_backstop ON app.work_session_memory;
CREATE POLICY audience_backstop ON app.work_session_memory AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_session_memory.work_session_id))
  WITH CHECK (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_session_memory.work_session_id));
-- Phase 07.16 (D-05, D-16): the bot side of a bot-started session (origin, card, wake state) follows its session's
-- audience, as its prompts do: a user request sees and writes it only while it sees the session; a user-less system
-- transaction (the wake job, Device Link, the cell routes) passes through the session policy's own rule.
DROP POLICY IF EXISTS audience_backstop ON app.bot_work_sessions;
CREATE POLICY audience_backstop ON app.bot_work_sessions AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = bot_work_sessions.work_session_id))
  WITH CHECK (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = bot_work_sessions.work_session_id));
-- Phase 07.13 (PD-04): a session's local browser (state, origin, lease, loaded sign-in, pending upload) follows its
-- session's audience, as its prompts do; a user-less system transaction (Device Link, the sweeps) passes through the
-- session policy's own rule.
DROP POLICY IF EXISTS audience_backstop ON app.work_browsers;
CREATE POLICY audience_backstop ON app.work_browsers AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_browsers.work_session_id))
  WITH CHECK (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_browsers.work_session_id));

-- Automations and watched records (Phase 07.6; D-02, D-04, D-07, P-10, Pitfalls 3 and 6; ADR-0028).
--
-- Watched-record history is append-only (D-04): the app role may add a change, never rewrite or erase one. FK cascades
-- are not subject to the grant, so a deleted watched record (or its card, board, bot or connector) still takes its
-- history with it (automations-schema.int.test.ts proves it as ocw_app).
REVOKE UPDATE, DELETE ON app.watched_record_changes FROM ocw_app;
REVOKE TRUNCATE ON app.watched_record_changes FROM ocw_app;

-- The pre-tenant reads of the job ticks and the public webhook route (D-07). Same shape as `stale_ai_generations`:
-- SECURITY DEFINER as ocw_migrator (BYPASSRLS), fixed search_path, schema-qualified tables, limit clamped to 1..1000,
-- across organizations by design. Each returns ids only (the webhook lookup adds one boolean); the caller re-reads
-- every row by id inside that organization's own withTenant() transaction, where RLS applies again. Never a name, a
-- schedule, an instruction, a sender or any inbound content.
-- - `due_automations`: active scheduled automations whose `next_run_at` has come (the `automation.tick` cron).
-- - `stale_automation_runs`: runs handed to the cell (`delivered`) and unanswered since before `p_before` (`no_reply`).
-- - `due_mailboxes`: mailboxes to poll now, of active automations: `active` and `unreachable` ones when due,
--   `auth_failed` ones after their back-off (`next_poll_at`, 30 minutes) or as soon as their Keychain item changed after
--   the failure (07.6-11: a new password resumes the mailbox); `paused` ones wait for their owner.
-- - `due_watched_records`: watched records whose next scheduled check has come.
-- - `lookup_webhook_endpoint`: the endpoint and organization behind a public id. `active` is false for a tombstoned
--   (`deleted_at`) or unlinked endpoint, so the route answers 410 instead of 404 (Pitfall 4); an unknown id has no row.
-- - `expired_automation_events`: inbound items whose content is due for the 30-day purge (Pitfall 3).
-- - `day_waiting_automation_items` (07.17 code review WR-02): opened items of active automations waiting for the bot's
--   daily limit since before their automation's local midnight (`automations.time_zone`, else UTC), at most the
--   automation's `fan_out_per_day` per automation (the `automation.tick` cron queues them again).
CREATE OR REPLACE FUNCTION app.due_automations(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT a.id, a.organization_id FROM app.automations a
  WHERE a.status = 'active' AND a.trigger_kind = 'schedule' AND a.next_run_at <= p_now
  ORDER BY a.next_run_at, a.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_automations(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_automations(integer, timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.stale_automation_runs(p_limit integer, p_before timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT r.id, r.organization_id FROM app.automation_runs r
  WHERE r.status = 'delivered' AND r.delivered_at < p_before
  ORDER BY r.delivered_at, r.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.stale_automation_runs(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.stale_automation_runs(integer, timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.due_mailboxes(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT m.id, m.organization_id FROM app.mailboxes m
  JOIN app.automations a ON a.organization_id = m.organization_id AND a.id = m.automation_id
  WHERE a.status = 'active' AND (
    (m.status IN ('active', 'unreachable', 'auth_failed') AND m.next_poll_at <= p_now)
    OR (m.status = 'auth_failed' AND EXISTS (
      SELECT 1 FROM app.vault_items v
      WHERE v.organization_id = m.organization_id AND v.id = m.vault_item_id AND v.updated_at > m.updated_at
    ))
  )
  ORDER BY m.next_poll_at, m.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_mailboxes(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_mailboxes(integer, timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.due_watched_records(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT w.id, w.organization_id FROM app.watched_records w
  WHERE w.next_check_at <= p_now
  ORDER BY w.next_check_at, w.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_watched_records(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_watched_records(integer, timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.lookup_webhook_endpoint(p_public_id text)
RETURNS TABLE (endpoint_id uuid, organization_id uuid, active boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT e.id, e.organization_id, (e.deleted_at IS NULL AND e.automation_id IS NOT NULL)
  FROM app.webhook_endpoints e
  WHERE e.public_id = p_public_id
$fn$;
REVOKE ALL ON FUNCTION app.lookup_webhook_endpoint(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_webhook_endpoint(text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.expired_automation_events(p_limit integer, p_before timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT e.id, e.organization_id FROM app.automation_events e
  WHERE e.content_purged_at IS NULL AND e.received_at < p_before
  ORDER BY e.received_at, e.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.expired_automation_events(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expired_automation_events(integer, timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.day_waiting_automation_items(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT w.id, w.organization_id FROM (
    SELECT c.id, c.organization_id, c.updated_at, a.fan_out_per_day,
      row_number() OVER (PARTITION BY c.automation_id ORDER BY c.updated_at, c.id) AS n
    FROM app.automation_conversations c
    JOIN app.automations a ON a.organization_id = c.organization_id AND a.id = c.automation_id
    WHERE c.status = 'waiting' AND c.reason = 'agent_daily_limit' AND a.status = 'active'
      AND c.updated_at < (date_trunc('day', p_now AT TIME ZONE coalesce(a.time_zone, 'UTC'))
        AT TIME ZONE coalesce(a.time_zone, 'UTC'))
  ) w
  WHERE w.n <= w.fan_out_per_day
  ORDER BY w.updated_at, w.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.day_waiting_automation_items(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.day_waiting_automation_items(integer, timestamptz) TO ocw_app;

-- Phase 07.7 (A2A-03, D-04, D-11, ADR-0027): the pre-tenant read of the `consult.tick` job (one global cron, every
-- minute, UTC). Same shape as the 07.6 tick functions above: pending agent-to-agent hops whose deadline has passed,
-- across organizations by design, oldest deadline first, ids and organization ids only (never a question, an answer,
-- an agent or a chain). The tick re-reads every hop by id inside its organization's own withTenant() transaction, as
-- the chain's human, where RLS applies again, and times it out there with a conditional `pending →` update.
CREATE OR REPLACE FUNCTION app.expired_agent_chain_hops(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT h.id, h.organization_id FROM app.agent_chain_hops h
  WHERE h.status = 'pending' AND h.deadline_at < p_now
  ORDER BY h.deadline_at, h.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.expired_agent_chain_hops(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expired_agent_chain_hops(integer, timestamptz) TO ocw_app;

-- Phase 07.7 review (CR-A-06): the `consult.tick`'s second pre-tenant read. A chain whose last pending thing was lost
-- (a done the cell never sent) must still end: active chains with no pending hop whose chain row and hops have not
-- changed since `p_before` (the tick passes now − 10 minutes), least recently touched first, ids and organization ids
-- only. The tick completes each inside its organization's own withTenant() transaction, under the chain's row lock,
-- with the same completion rule as a done (`completeChain`).
CREATE OR REPLACE FUNCTION app.idle_agent_chains(p_limit integer, p_before timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT c.id, c.organization_id FROM app.agent_chains c
  WHERE c.status = 'active' AND c.updated_at < p_before
    AND NOT EXISTS (
      SELECT 1 FROM app.agent_chain_hops h
      WHERE h.chain_id = c.id AND (h.status = 'pending' OR h.updated_at >= p_before)
    )
  ORDER BY c.updated_at, c.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.idle_agent_chains(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.idle_agent_chains(integer, timestamptz) TO ocw_app;

-- Phase 07.17.1.1.2 (D-02, D-12, PD-06, PD-09; ADR-0042): the pre-tenant read of the `bot_task.tick` job (one global
-- cron, every minute, UTC). Same shape as the chain listers above: active long tasks the tick must look at, across
-- organizations by design, ids and organization ids only (never a goal, progress, a wait reference or a person): a
-- waiting task whose wake is more than 60 s overdue (its job was lost), a running task unchanged for 30 minutes (its
-- turn was lost), a task past its deadline, and a task whose bot is disabled or archived (soft-deleted). Oldest wake (or
-- change) first. The tick re-reads every task by id inside its organization's own withTenant() transaction, where RLS
-- applies again, and decides there under the task's row lock. Code review IN-04: a null `p_now` (what the tick passes)
-- is the database's own clock, the one every decision reads (Pitfall 7); a time is only ever passed by tests.
CREATE OR REPLACE FUNCTION app.due_bot_tasks(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT t.id, t.organization_id FROM app.bot_tasks t
  JOIN app.agents a ON a.organization_id = t.organization_id AND a.id = t.agent_id
  CROSS JOIN (SELECT coalesce(p_now, now()) AS at) c
  WHERE t.status IN ('running', 'waiting')
    AND ((t.status = 'waiting' AND t.wake_at <= c.at - interval '60 seconds')
      OR (t.status = 'running' AND t.updated_at <= c.at - interval '30 minutes')
      OR t.deadline_at <= c.at
      OR a.status = 'disabled'
      OR a.deleted_at IS NOT NULL)
  ORDER BY coalesce(t.wake_at, t.updated_at), t.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_bot_tasks(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_bot_tasks(integer, timestamptz) TO ocw_app;

-- Phase 07.13.1.1.1 (D-06, D-07, D-09; ADR-0048): the pre-tenant reads of the pool keep-alive jobs. Same shape as the
-- listers above: SECURITY DEFINER as ocw_migrator, fixed search_path, schema-qualified tables, limit clamped to
-- 1..1000, across organizations by design, ids and organization ids only (never a label, a profile id, a token, an
-- e-mail or a plan). Every handler re-reads each row by id inside its organization's own withTenant() transaction,
-- where RLS applies again, and decides there. A null `p_now` is the database's own clock; a time is only passed by tests.
-- - `pool_keepalive_orgs`: organizations with a live, enabled ChatGPT `cell_profile` account (the
--   `account_pool.keepalive_tick` sends one `account_pool.keepalive` job per organization; the cell refreshes).
-- - `expiring_pool_tokens`: live, enabled Claude `token` accounts still `ok` whose expiry (`credential_expires_at`, else
--   `created_at` + 365 days: no backfill) is within 30 days or past, soonest first (the `account_pool.daily` warnings
--   and expiry).
-- - `due_chatgpt_plan_credentials`: members' own ChatGPT sign-ins (ADR-0017) still usable (`connected` or
--   `plan_usage_disabled`) with a sealed secret, untouched for 3 days or whose access token expires within 24 hours,
--   oldest first (the `chatgpt_plan.keepalive_tick` sends one job per credential; the refresh stays serialized).
-- - `due_server_chatgpt_accounts` (07.18.1 D-03, D-08; ADR-0057): live, enabled `server_chatgpt` pool accounts still
--   `ok` whose last refresh (else `created_at`) is 3 days old or whose access token expires within 24 hours, oldest
--   first (the server refreshes the sealed token bundle itself, one job per account; never a model call).
CREATE OR REPLACE FUNCTION app.pool_keepalive_orgs(p_limit integer, p_now timestamptz)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT DISTINCT a.organization_id FROM app.account_pool_accounts a
  WHERE a.kind = 'cell_profile' AND a.enabled AND a.removed_at IS NULL
  ORDER BY a.organization_id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.pool_keepalive_orgs(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pool_keepalive_orgs(integer, timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.expiring_pool_tokens(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT a.id, a.organization_id FROM app.account_pool_accounts a
  CROSS JOIN (SELECT coalesce(p_now, now()) AS at) c
  WHERE a.kind = 'token' AND a.enabled AND a.removed_at IS NULL AND a.credential_state = 'ok'
    AND coalesce(a.credential_expires_at, a.created_at + interval '365 days') <= c.at + interval '30 days'
  ORDER BY coalesce(a.credential_expires_at, a.created_at + interval '365 days'), a.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.expiring_pool_tokens(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expiring_pool_tokens(integer, timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.due_chatgpt_plan_credentials(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT u.id, u.organization_id, u.user_id FROM app.user_model_credentials u
  CROSS JOIN (SELECT coalesce(p_now, now()) AS at) c
  WHERE u.provider = 'chatgpt_plan' AND u.status IN ('connected', 'plan_usage_disabled')
    AND u.secret_id IS NOT NULL
    AND (u.updated_at <= c.at - interval '3 days' OR u.access_expires_at <= c.at + interval '24 hours')
  ORDER BY u.updated_at, u.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_chatgpt_plan_credentials(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_chatgpt_plan_credentials(integer, timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.due_server_chatgpt_accounts(p_limit integer, p_now timestamptz)
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT a.id, a.organization_id FROM app.account_pool_accounts a
  CROSS JOIN (SELECT coalesce(p_now, now()) AS at) c
  WHERE a.kind = 'server_chatgpt' AND a.enabled AND a.removed_at IS NULL AND a.credential_state = 'ok'
    AND (coalesce(a.last_refresh_at, a.created_at) <= c.at - interval '3 days'
      OR a.credential_expires_at <= c.at + interval '24 hours')
  ORDER BY coalesce(a.last_refresh_at, a.created_at), a.id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_server_chatgpt_accounts(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_server_chatgpt_accounts(integer, timestamptz) TO ocw_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- 07.19 HR (ADR-0054; D-24, D-28, D-40, PD-07 … PD-09, PD-13, PD-14). Layered ON TOP of the tenant loop above, never
-- instead of it: every policy here is RESTRICTIVE, so it ANDs with `tenant_isolation` and never widens anything. The
-- database's second line of defence under the resolver, keyed on three predicates:
-- - user-less: `app.user_id` is empty (jobs, the cell's first transaction, Device Link): passes, as `audience_backstop`
--   does; those paths stay under tenant isolation only (PD-10: proactive HR posts run user-less).
-- - the HR lens: `app.hr_lens = 'manage'`. Only `withHrLens` (apps/api/src/modules/hr/access.ts) sets it, after the
--   resolver allowed `hr.manage` for the transaction's user in the same transaction (PD-08). The database only trusts it.
-- - me: `app.user_id` as a uuid; a person's own rows are the ones whose `hr_people.user_id` is theirs (D-24).
-- FK cascades and checks are not subject to RLS. The EXISTS subqueries read `app.hr_people` under its own policy, which
-- references no other table, so the policies never recurse.

-- Append-only history (D-24, spec principle 4): terms, raise rules, ledger lines and FX rates are only ever added; a
-- correction is a new row. TRUNCATE ignores RLS, so the app role truncates no HR table. DELETE stays granted on the
-- others for the API's own writes (a person's groups, a void row is an UPDATE).
REVOKE UPDATE, DELETE, TRUNCATE ON app.hr_terms, app.hr_raise_rules, app.hr_ledger, app.hr_fx_rates FROM ocw_app;
REVOKE TRUNCATE ON app.hr_settings, app.hr_groups, app.hr_pay_routes, app.hr_people, app.hr_person_groups,
  app.hr_monthly_inputs, app.hr_months, app.hr_fundings, app.hr_payouts, app.hr_questions, app.hr_proposals FROM ocw_app;

-- Writes (D-24, D-40, PD-08): every HR row is written only through the lens or by a user-less transaction (jobs,
-- Confirm's and a reopen's own writes), except an operator's mark on a funding or a payout below. Reads and writes are
-- separate policies on purpose: a FOR ALL policy's USING would also let a person DELETE their own rows (WITH CHECK never
-- applies to DELETE).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hr_settings', 'hr_groups', 'hr_pay_routes', 'hr_people', 'hr_person_groups', 'hr_terms',
                           'hr_raise_rules', 'hr_monthly_inputs', 'hr_months', 'hr_ledger', 'hr_fx_rates',
                           'hr_fundings', 'hr_payouts', 'hr_questions', 'hr_proposals'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_insert ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_update ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_delete ON app.%I', t);
    EXECUTE format(
      'CREATE POLICY hr_manage_insert ON app.%I AS RESTRICTIVE FOR INSERT '
      'WITH CHECK (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
    EXECUTE format(
      'CREATE POLICY hr_manage_delete ON app.%I AS RESTRICTIVE FOR DELETE '
      'USING (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
    IF t NOT IN ('hr_fundings', 'hr_payouts') THEN
      EXECUTE format(
        'CREATE POLICY hr_manage_update ON app.%I AS RESTRICTIVE FOR UPDATE '
        'USING (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
        'OR current_setting(''app.hr_lens'', true) = ''manage'') '
        'WITH CHECK (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
        'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
    END IF;
  END LOOP;
END
$$;

-- Reads. Configuration every member reads (D-24: the panel and the agent show routes, groups and rates to anyone with
-- `hr.read`): `hr_settings`, `hr_groups`, `hr_pay_routes` and `hr_fx_rates` have no read policy beyond the tenant's.

-- A person (D-02, D-24): a member reads only the row whose `user_id` is theirs.
DROP POLICY IF EXISTS hr_read ON app.hr_people;
CREATE POLICY hr_read ON app.hr_people AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Rows about one person (D-24): their groups, terms, raise rules, monthly inputs and ledger lines are readable by that
-- person's user. A row without a person (a route's counter-value or commission line) is the managers' only; a group's
-- raise rule is read by that group's members too (below).
DROP POLICY IF EXISTS hr_read ON app.hr_person_groups;
CREATE POLICY hr_read ON app.hr_person_groups AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_person_groups.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid));
DROP POLICY IF EXISTS hr_read ON app.hr_terms;
CREATE POLICY hr_read ON app.hr_terms AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_terms.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid));
-- Raise rules (code review WR-01): a person also reads the rules of the groups they belong to, because the engine applies
-- them to their pay; without them a member's own calc and simulation would differ from the month. Another group's rule
-- stays the managers'. Reads `hr_person_groups` and `hr_people` under their own policies, which never reference
-- `hr_raise_rules`, so this never recurses.
DROP POLICY IF EXISTS hr_read ON app.hr_raise_rules;
CREATE POLICY hr_read ON app.hr_raise_rules AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_raise_rules.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid)
         OR (hr_raise_rules.person_id IS NULL
             AND EXISTS (SELECT 1 FROM app.hr_person_groups pg
                         JOIN app.hr_people p ON p.id = pg.person_id
                         WHERE pg.group_id = hr_raise_rules.group_id
                           AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid)));
DROP POLICY IF EXISTS hr_read ON app.hr_monthly_inputs;
CREATE POLICY hr_read ON app.hr_monthly_inputs AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_monthly_inputs.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid));
DROP POLICY IF EXISTS hr_read ON app.hr_ledger;
CREATE POLICY hr_read ON app.hr_ledger AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_ledger.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid));

-- Questions (D-13, D-34): the person asked reads theirs.
DROP POLICY IF EXISTS hr_read ON app.hr_questions;
CREATE POLICY hr_read ON app.hr_questions AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR target_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Months and the agent's proposals (D-27, D-39): managers only. A person sees their own pay through ledger lines and
-- payouts; an operator's mark never writes a month (`app.hr_month_progress` below derives paying/closed, PD-09).
DROP POLICY IF EXISTS hr_read ON app.hr_months;
CREATE POLICY hr_read ON app.hr_months AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage');
DROP POLICY IF EXISTS hr_read ON app.hr_proposals;
CREATE POLICY hr_read ON app.hr_proposals AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage');

-- Fundings (D-05, D-39, PD-14): the route's payer and intermediary, snapshotted on the row at Confirm, read and mark it
-- (send / receive / problem). Creating and deleting one stays Confirm's and a reopen's (the write policies above).
DROP POLICY IF EXISTS hr_read ON app.hr_fundings;
CREATE POLICY hr_read ON app.hr_fundings AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR payer_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR intermediary_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS hr_operator_mark ON app.hr_fundings;
CREATE POLICY hr_operator_mark ON app.hr_fundings AS RESTRICTIVE FOR UPDATE
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR payer_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR intermediary_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR payer_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR intermediary_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- Payouts (D-39, PD-14, Pitfall 12): the operator (`operator_user_id`: the intermediary on a via route, the payer on a
-- direct one) reads and marks the payouts they operate and cannot hand one to someone else; the paid person reads
-- their own. Creating and deleting one stays Confirm's and a reopen's (the write policies above).
DROP POLICY IF EXISTS hr_read ON app.hr_payouts;
CREATE POLICY hr_read ON app.hr_payouts AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR operator_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_payouts.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid));
-- Phase 07.21 (D-24, PD-10; ADR-0056) widened the 07.19 `hr_operator_mark` into `hr_user_update`: the operator updates
-- the payouts they operate, and the paid person updates their own payout once it is `paid` (to answer its receipt).
-- Which columns each of them may change is the trigger's (`app.hr_payout_immutable` below); another member updates
-- nothing, and the paid person nothing on a payout that is not paid yet.
DROP POLICY IF EXISTS hr_operator_mark ON app.hr_payouts;
DROP POLICY IF EXISTS hr_user_update ON app.hr_payouts;
CREATE POLICY hr_user_update ON app.hr_payouts AS RESTRICTIVE FOR UPDATE
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR operator_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR (status = 'paid'
             AND EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_payouts.person_id
                         AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid)))
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR operator_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR (status = 'paid'
             AND EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_payouts.person_id
                         AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid)));

-- Code review WR-08: the operator policies above choose which rows an operator updates, not which columns. These
-- BEFORE UPDATE triggers keep the money and routing columns of a payout or a funding as Confirm (or a manager) wrote
-- them: a user's transaction without the HR lens (an operator's mark or problem) changes only the status, who and
-- when, the note and the approval request. User-less transactions (Confirm, a reopen, the notify job) and the lens
-- pass. A referential action (ON DELETE SET NULL of a deleted user's id) runs nested in its RI trigger
-- (`pg_trigger_depth() > 1`) and passes too. SECURITY INVOKER (the funding trigger reads settings only).
-- Phase 07.21 (D-24, PD-10, T-07.21-02-04/-05; 07.19 WR-08 extended): for a user without the lens, the mark columns
-- (status, paid_at, paid_by, problem_note, request_id, card_message_id) change only when the caller is the payout's
-- operator, and the receipt columns (receipt_status, received_at, received_note, receipt_attachment_id,
-- receipt_request_id) only when the caller is the payout's person, on a payout that is and stays `paid`, not yet
-- `received` (a problem may later become received; received is final), never back to no answer. A user who is both
-- (an operator paid on their own route) gets both sets; the money and routing columns stay frozen for everyone. The
-- recipient check reads `hr_people` under the caller's own policy (a member reads only their own person). The row's
-- `id` is frozen with the money columns (07.21 review IN-03), for payouts and fundings alike.
CREATE OR REPLACE FUNCTION app.hr_payout_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_me uuid := nullif(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF pg_trigger_depth() <> 1 OR v_me IS NULL OR coalesce(current_setting('app.hr_lens', true), '') = 'manage' THEN
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.organization_id, NEW.month_id, NEW.route_id, NEW.person_id, NEW.confirmation_seq, NEW.payee_label,
      NEW.operator_user_id, NEW.amount_minor, NEW.currency, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.organization_id, OLD.month_id, OLD.route_id, OLD.person_id, OLD.confirmation_seq, OLD.payee_label,
      OLD.operator_user_id, OLD.amount_minor, OLD.currency, OLD.created_at) THEN
    RAISE EXCEPTION 'hr: operators only mark status' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.status, NEW.paid_at, NEW.paid_by, NEW.problem_note, NEW.request_id, NEW.card_message_id)
     IS DISTINCT FROM (OLD.status, OLD.paid_at, OLD.paid_by, OLD.problem_note, OLD.request_id, OLD.card_message_id)
     AND OLD.operator_user_id IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'hr: only the operator marks a payout' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.receipt_status, NEW.received_at, NEW.received_note, NEW.receipt_attachment_id, NEW.receipt_request_id)
     IS DISTINCT FROM
     (OLD.receipt_status, OLD.received_at, OLD.received_note, OLD.receipt_attachment_id, OLD.receipt_request_id) THEN
    IF NOT EXISTS (SELECT 1 FROM app.hr_people p
                    WHERE p.organization_id = OLD.organization_id AND p.id = OLD.person_id AND p.user_id = v_me) THEN
      RAISE EXCEPTION 'hr: only the recipient answers a receipt' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.status <> 'paid' OR NEW.status <> 'paid' THEN
      RAISE EXCEPTION 'hr: a receipt answers a paid payout' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.receipt_status = 'received' THEN
      RAISE EXCEPTION 'hr: a received payout is final' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.receipt_status IS NULL THEN
      RAISE EXCEPTION 'hr: a receipt is received or a problem' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE OR REPLACE FUNCTION app.hr_funding_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF pg_trigger_depth() = 1
     AND nullif(current_setting('app.user_id', true), '') IS NOT NULL
     AND coalesce(current_setting('app.hr_lens', true), '') <> 'manage'
     AND (NEW.id, NEW.organization_id, NEW.month_id, NEW.route_id, NEW.confirmation_seq, NEW.payer_user_id,
          NEW.intermediary_user_id, NEW.currency, NEW.counter_value_minor, NEW.commission_minor, NEW.total_minor,
          NEW.fx_rate_id, NEW.created_at)
         IS DISTINCT FROM
         (OLD.id, OLD.organization_id, OLD.month_id, OLD.route_id, OLD.confirmation_seq, OLD.payer_user_id,
          OLD.intermediary_user_id, OLD.currency, OLD.counter_value_minor, OLD.commission_minor, OLD.total_minor,
          OLD.fx_rate_id, OLD.created_at) THEN
    RAISE EXCEPTION 'hr: operators only mark status' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.hr_payout_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.hr_funding_immutable() FROM PUBLIC;
CREATE OR REPLACE TRIGGER hr_immutable BEFORE UPDATE ON app.hr_payouts
  FOR EACH ROW EXECUTE FUNCTION app.hr_payout_immutable();
CREATE OR REPLACE TRIGGER hr_immutable BEFORE UPDATE ON app.hr_fundings
  FOR EACH ROW EXECUTE FUNCTION app.hr_funding_immutable();

-- The pre-tenant read of the `hr.tick` minute job (D-28): organizations whose next HR run has come. Same shape as
-- `due_automations`: SECURITY DEFINER as ocw_migrator, fixed search_path, limit clamped to 1..1000, across
-- organizations by design, organization ids only; the tick re-reads each row inside that organization's own
-- withTenant() transaction, where RLS applies again, and computes the next run from the scheduled instant.
CREATE OR REPLACE FUNCTION app.due_hr_orgs(p_limit integer, p_now timestamptz)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT s.organization_id FROM app.hr_settings s
  WHERE s.next_run_at IS NOT NULL AND s.next_run_at <= p_now
  ORDER BY s.next_run_at, s.organization_id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_hr_orgs(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_hr_orgs(integer, timestamptz) TO ocw_app;

-- A month's progress after a mark (D-27, PD-09): an operator's mark never needs write access to `hr_months`. Only the
-- caller's tenant (`app.organization_id`; any other month, or no tenant, returns null and changes nothing). From
-- `confirmed` or `paying`: every live (non-void) payout paid, at least one → `closed` (+ `closed_at`); else money moved
-- (a payout paid, a funding sent or received, or a funding whose problem came after it was sent) moves `confirmed` →
-- `paying`. A reported problem alone is not money moved (07.19 review WR-04): the month stays reopenable. Never goes
-- back.
-- Returns the month's status. SECURITY DEFINER as ocw_migrator (BYPASSRLS), fixed search_path, schema-qualified tables;
-- it derives the status only from payout and funding rows of that month.
CREATE OR REPLACE FUNCTION app.hr_month_progress(p_month uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
  v_status text;
  v_live integer;
  v_unpaid integer;
BEGIN
  IF v_org IS NULL OR p_month IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT m.status INTO v_status FROM app.hr_months m
   WHERE m.id = p_month AND m.organization_id = v_org
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_status NOT IN ('confirmed', 'paying') THEN
    RETURN v_status;
  END IF;
  SELECT count(*)::int, (count(*) FILTER (WHERE p.status <> 'paid'))::int INTO v_live, v_unpaid
    FROM app.hr_payouts p
   WHERE p.organization_id = v_org AND p.month_id = p_month AND p.status <> 'void';
  IF v_live > 0 AND v_unpaid = 0 THEN
    UPDATE app.hr_months SET status = 'closed', closed_at = now(), updated_at = now()
     WHERE id = p_month AND organization_id = v_org;
    RETURN 'closed';
  END IF;
  IF v_status = 'confirmed' AND (
       EXISTS (SELECT 1 FROM app.hr_payouts p
                WHERE p.organization_id = v_org AND p.month_id = p_month
                  AND (p.status = 'paid' OR p.paid_at IS NOT NULL))
       OR EXISTS (SELECT 1 FROM app.hr_fundings f
                   WHERE f.organization_id = v_org AND f.month_id = p_month AND f.status <> 'void'
                     AND (f.status IN ('sent', 'received') OR f.sent_at IS NOT NULL))) THEN
    UPDATE app.hr_months SET status = 'paying', updated_at = now()
     WHERE id = p_month AND organization_id = v_org;
    RETURN 'paying';
  END IF;
  RETURN v_status;
END
$fn$;
REVOKE ALL ON FUNCTION app.hr_month_progress(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.hr_month_progress(uuid) TO ocw_app;

-- The period of the months whose money a route operator moves (D-05, D-39; 07.19-14): a payer or an intermediary
-- reads `hr_months` through no policy (months are the managers', PD-08), but the step cards and `GET /hr/payouts/mine`
-- name the pay run ("December 2026"). Returns (id, period) only, for months of the caller's tenant where the caller
-- operates a payout or pays or relays a funding (a user-less job: every asked month of the tenant). Never the
-- snapshot, the output or the status. SECURITY DEFINER as ocw_migrator, fixed search_path, schema-qualified tables.
CREATE OR REPLACE FUNCTION app.hr_operator_month_periods(p_months uuid[])
RETURNS TABLE (id uuid, period text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT m.id, m.period FROM app.hr_months m
   WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND m.id = ANY (p_months)
     AND (nullif(current_setting('app.user_id', true), '') IS NULL
          OR EXISTS (SELECT 1 FROM app.hr_payouts p
                      WHERE p.organization_id = m.organization_id AND p.month_id = m.id
                        AND p.operator_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
          OR EXISTS (SELECT 1 FROM app.hr_fundings f
                      WHERE f.organization_id = m.organization_id AND f.month_id = m.id
                        AND (f.payer_user_id = nullif(current_setting('app.user_id', true), '')::uuid
                             OR f.intermediary_user_id = nullif(current_setting('app.user_id', true), '')::uuid)))
   LIMIT 1000
$fn$;
REVOKE ALL ON FUNCTION app.hr_operator_month_periods(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.hr_operator_month_periods(uuid[]) TO ocw_app;

-- The confirmation in force of each month (07.19 review WR-11): a person reads their own confirmed ledger lines but
-- not `hr_months` (the managers', PD-08), so history cannot tell a reopened month (back to draft, its payouts void)
-- from a confirmed one. Returns (id, confirmation_seq) only, for months of the caller's tenant in `confirmed`,
-- `paying` or `closed`: every asked month for a user-less job or under the HR lens, else only months holding a
-- confirmed line of the caller's own HR record. Never the snapshot, the output or an amount. SECURITY DEFINER as
-- ocw_migrator, fixed search_path, schema-qualified tables.
CREATE OR REPLACE FUNCTION app.hr_confirmed_months(p_months uuid[])
RETURNS TABLE (id uuid, confirmation_seq integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT m.id, m.confirmation_seq FROM app.hr_months m
   WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND m.id = ANY (p_months)
     AND m.status IN ('confirmed', 'paying', 'closed')
     AND (nullif(current_setting('app.user_id', true), '') IS NULL
          OR current_setting('app.hr_lens', true) = 'manage'
          OR EXISTS (SELECT 1 FROM app.hr_ledger l
                       JOIN app.hr_people p ON p.id = l.person_id AND p.organization_id = l.organization_id
                      WHERE l.organization_id = m.organization_id AND l.month_id = m.id
                        AND l.stage = 'confirmed'
                        AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid))
   LIMIT 1000
$fn$;
REVOKE ALL ON FUNCTION app.hr_confirmed_months(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.hr_confirmed_months(uuid[]) TO ocw_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- 07.20 HR time and absences (ADR-0055; D-21, D-26, D-35, D-42, PD-08, PD-09, PD-11, PD-17, PD-21). Layered ON TOP of
-- the tenant loop like 07.19's section: every policy here is RESTRICTIVE (ANDs with `tenant_isolation`, never widens),
-- keyed on the same three predicates (user-less, the HR lens, me). The 07.19 lens-only write loop above is untouched:
-- these seven tables are outside it, because a person writes their own clock taps and requests (D-35).

-- Append-only history (D-20, D-21, PD-08, PD-17): a clock event is never updated or deleted (a correction appends facts
-- and void markers); a correction, an absence and a holiday are never deleted (status moves; a holiday is
-- soft-removed). TRUNCATE ignores RLS, so the app role truncates none of the seven.
REVOKE UPDATE, DELETE, TRUNCATE ON app.hr_time_events FROM ocw_app;
REVOKE DELETE, TRUNCATE ON app.hr_time_corrections, app.hr_absences, app.hr_holidays FROM ocw_app;
REVOKE TRUNCATE ON app.hr_absence_types, app.hr_absence_policies, app.hr_calendars FROM ocw_app;

-- Configuration (D-28, D-30, D-41, PD-12, PD-13, PD-17): absence types, policies, calendars and holidays are read by
-- every member (the balance, the request dialog and the calendar show them; no read policy beyond the tenant's) and
-- written only through the lens or by a user-less transaction (setup, jobs). Separate write policies, as 07.19's.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hr_absence_types', 'hr_absence_policies', 'hr_calendars', 'hr_holidays'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_insert ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_update ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_delete ON app.%I', t);
    EXECUTE format(
      'CREATE POLICY hr_manage_insert ON app.%I AS RESTRICTIVE FOR INSERT '
      'WITH CHECK (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
    EXECUTE format(
      'CREATE POLICY hr_manage_update ON app.%I AS RESTRICTIVE FOR UPDATE '
      'USING (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'') '
      'WITH CHECK (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
    EXECUTE format(
      'CREATE POLICY hr_manage_delete ON app.%I AS RESTRICTIVE FOR DELETE '
      'USING (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
  END LOOP;
END
$$;

-- Own-person tables (D-21, D-35, PD-27): clock events, corrections and absences are read by the person whose
-- `hr_people.user_id` is the caller, by the lens and by user-less transactions. Separate per command (07.19's reason: a
-- FOR ALL policy's USING would let a person DELETE; DELETE is revoked anyway). A person inserts only their own rows:
-- a tap from the sidebar or the panel, or a fact of their own correction (the guard below decides whether they may
-- apply it); a correction they request (pending, undecided); an absence they propose or request (never approved).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hr_time_events', 'hr_time_corrections', 'hr_absences'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS hr_own_read ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_own_insert ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_own_update ON app.%I', t);
    EXECUTE format(
      'CREATE POLICY hr_own_read ON app.%1$I AS RESTRICTIVE FOR SELECT '
      'USING (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'' '
      'OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = %1$I.person_id '
      'AND p.user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid))', t);
  END LOOP;
END
$$;
CREATE POLICY hr_own_insert ON app.hr_time_events AS RESTRICTIVE FOR INSERT
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR (((source IN ('sidebar', 'panel') AND kind <> 'void' AND voids IS NULL AND correction_id IS NULL)
              OR (source = 'correction' AND correction_id IS NOT NULL))
             AND EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_time_events.person_id
                         AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid)));
CREATE POLICY hr_own_insert ON app.hr_time_corrections AS RESTRICTIVE FOR INSERT
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR (status = 'pending' AND decided_by_user_id IS NULL
             AND requested_by_user_id = nullif(current_setting('app.user_id', true), '')::uuid
             AND EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_time_corrections.person_id
                         AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid)));
CREATE POLICY hr_own_insert ON app.hr_absences AS RESTRICTIVE FOR INSERT
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR (status IN ('proposed', 'requested') AND decided_by_user_id IS NULL
             AND requested_by_user_id = nullif(current_setting('app.user_id', true), '')::uuid
             AND EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_absences.person_id
                         AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid)));
-- Updates choose rows only (own, lens, user-less); which transitions a person may make is the guards' (below).
CREATE POLICY hr_own_update ON app.hr_time_corrections AS RESTRICTIVE FOR UPDATE
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_time_corrections.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid))
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_time_corrections.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid));
CREATE POLICY hr_own_update ON app.hr_absences AS RESTRICTIVE FOR UPDATE
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_absences.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid))
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_absences.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid));

-- Whether a person's day needs a manager to apply a correction (D-42, PD-09): their effective time policy that day is
-- `deduct`, or the terms in force that day are hourly (pay depends on the clock). Effective policy: the terms in force
-- (latest `effective_from` on or before the day, then `created_at`, then `id`, skipping a row another row corrects, as
-- the engine does: review ME-04) when they set one, else the person's
-- first group by id, else `monitor`. The database backstop of the correction guards and the API's authority;
-- `needsManagerApproval` in the contracts states the same rule. Only rows of the caller's tenant
-- (`app.organization_id`; another tenant's person, or no tenant, is `false` = nothing found). SECURITY DEFINER as
-- ocw_migrator (a person reads their own terms and groups anyway; the guard runs under any caller), fixed search_path,
-- schema-qualified tables, a boolean only.
CREATE OR REPLACE FUNCTION app.hr_needs_manager(p_person uuid, p_day date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH terms AS (
    SELECT t.basis, t.time_policy FROM app.hr_terms t
     WHERE t.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
       AND t.person_id = p_person AND t.effective_from <= p_day
       AND NOT EXISTS (SELECT 1 FROM app.hr_terms c
                        WHERE c.organization_id = t.organization_id AND c.corrects = t.id)
     ORDER BY t.effective_from DESC, t.created_at DESC, t.id DESC
     LIMIT 1
  ), grp AS (
    SELECT g.time_policy FROM app.hr_person_groups pg
      JOIN app.hr_groups g ON g.organization_id = pg.organization_id AND g.id = pg.group_id
     WHERE pg.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
       AND pg.person_id = p_person
     ORDER BY g.id
     LIMIT 1
  )
  SELECT coalesce((SELECT time_policy FROM terms), (SELECT time_policy FROM grp), 'monitor') = 'deduct'
      OR coalesce((SELECT basis = 'hourly' FROM terms), false)
$fn$;
REVOKE ALL ON FUNCTION app.hr_needs_manager(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.hr_needs_manager(uuid, date) TO ocw_app;

-- Clock event integrity (D-21, PD-08, PD-09; threats T-07.20-02-03, -06). BEFORE INSERT, for everyone (the lens
-- included): a void names an event of the same person and day that is not itself a void; a correction's fact names a
-- pending correction of the same person and is written on the corrected day. A user's transaction without the lens
-- applies only a correction at the person's step on a day that needs no manager (`app.hr_needs_manager`): a deduct or
-- hourly day is applied by a manager; and it writes only the facts the correction states (its voids, its additions by
-- kind and break type, each once; review LO-03). A user's own tap (sidebar or panel, without the lens) is a plain tap:
-- never a void or a correction fact (also the insert policy's and the checks'), recorded at the server's time (PD-03:
-- `at` within a minute of `clock_timestamp()`, LO-06) on today's person-local day (the server's UTC date −2 … +1 days
-- covers every zone and a session started up to 16 h earlier, PD-04). The lens and user-less transactions (a manager's
-- record, jobs) are free.
-- SECURITY INVOKER: it reads the voided event and the correction under the caller's own policies, so a member never
-- even sees another person's rows.
CREATE OR REPLACE FUNCTION app.hr_time_event_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_person uuid;
  v_kind text;
  v_day date;
  v_status text;
  v_step text;
  v_add jsonb;
  v_void_ids uuid[];
  v_today date := (now() AT TIME ZONE 'UTC')::date;
  v_self boolean := nullif(current_setting('app.user_id', true), '') IS NOT NULL
                    AND coalesce(current_setting('app.hr_lens', true), '') <> 'manage';
BEGIN
  IF v_self AND NEW.source <> 'correction' THEN
    IF NEW.kind = 'void' OR NEW.voids IS NOT NULL OR NEW.correction_id IS NOT NULL THEN
      RAISE EXCEPTION 'hr: a tap is never a correction' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Review LO-06: the statement's clock, not the transaction start; the API stamps `at` after the person's clock lock,
    -- so a tap that waited behind a slow correction is still on time.
    IF NEW.at < clock_timestamp() - interval '1 minute' OR NEW.at > clock_timestamp() + interval '1 minute' THEN
      RAISE EXCEPTION 'hr: a tap is recorded at the server''s time' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.local_date < v_today - 2 OR NEW.local_date > v_today + 1 THEN
      RAISE EXCEPTION 'hr: a tap belongs to today' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF v_self AND NEW.source = 'correction' AND NEW.correction_id IS NULL THEN
    RAISE EXCEPTION 'hr: a correction fact names its correction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.voids IS NOT NULL THEN
    SELECT e.person_id, e.kind, e.local_date INTO v_person, v_kind, v_day FROM app.hr_time_events e
     WHERE e.organization_id = NEW.organization_id AND e.id = NEW.voids;
    IF NOT FOUND OR v_person <> NEW.person_id OR v_kind = 'void' OR v_day <> NEW.local_date THEN
      RAISE EXCEPTION 'hr: a void names an event of the same person and day' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.correction_id IS NOT NULL THEN
    SELECT c.person_id, c.local_date, c.status, c.step, c.add, c.void_ids
      INTO v_person, v_day, v_status, v_step, v_add, v_void_ids
      FROM app.hr_time_corrections c
     WHERE c.organization_id = NEW.organization_id AND c.id = NEW.correction_id;
    IF NOT FOUND OR v_person <> NEW.person_id OR v_status <> 'pending' OR v_day <> NEW.local_date THEN
      RAISE EXCEPTION 'hr: a correction fact names a pending correction of the same person and day'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_self AND (v_step <> 'person' OR app.hr_needs_manager(NEW.person_id, v_day)) THEN
      RAISE EXCEPTION 'hr: a manager applies this correction' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Review LO-03: a person writes only what their correction states: a void of an event it names, once; an addition
    -- of a kind (and break type) it adds, no more times than it adds it. Facts already written by this statement or
    -- transaction count (a row-level BEFORE trigger sees the rows inserted before it).
    IF v_self THEN
      IF NEW.kind = 'void' THEN
        IF NOT (NEW.voids = ANY (v_void_ids))
           OR EXISTS (SELECT 1 FROM app.hr_time_events e
                       WHERE e.organization_id = NEW.organization_id AND e.correction_id = NEW.correction_id
                         AND e.voids = NEW.voids) THEN
          RAISE EXCEPTION 'hr: a correction fact is one its correction states' USING ERRCODE = 'insufficient_privilege';
        END IF;
      ELSIF (SELECT count(*) FROM jsonb_array_elements(v_add) a
              WHERE a ->> 'kind' = NEW.kind AND (a ->> 'breakType') IS NOT DISTINCT FROM NEW.break_type)
            <= (SELECT count(*) FROM app.hr_time_events e
                 WHERE e.organization_id = NEW.organization_id AND e.correction_id = NEW.correction_id
                   AND e.kind = NEW.kind AND e.break_type IS NOT DISTINCT FROM NEW.break_type) THEN
        RAISE EXCEPTION 'hr: a correction fact is one its correction states' USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

-- Corrections are history (D-21, PD-08, PD-09; T-07.20-02-03, -05). BEFORE UPDATE: the content never changes for
-- anyone; a decided correction (applied, rejected, cancelled) never changes; a pending one moves to applied, rejected or
-- cancelled. A user's transaction without the lens (the person) may only: apply their own at the person's step when the
-- day needs no manager; send it to a manager when it does (confirming, `person_confirmed_at`); reject or cancel it at
-- the person's step; cancel it at the manager's step (a cancel only of a request of their own or a job's proposal, never a
-- manager's, review ME-01); never name someone else as the decider. A referential action
-- (ON DELETE SET NULL of a deleted user's id) runs nested in its RI trigger (`pg_trigger_depth() > 1`) and passes.
CREATE OR REPLACE FUNCTION app.hr_correction_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_me uuid := nullif(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  IF (NEW.organization_id, NEW.person_id, NEW.local_date, NEW.before, NEW.add, NEW.void_ids, NEW.reason,
      NEW.requested_by_user_id, NEW.requested_by_agent_id, NEW.via, NEW.tainted, NEW.created_at)
     IS DISTINCT FROM
     (OLD.organization_id, OLD.person_id, OLD.local_date, OLD.before, OLD.add, OLD.void_ids, OLD.reason,
      OLD.requested_by_user_id, OLD.requested_by_agent_id, OLD.via, OLD.tainted, OLD.created_at) THEN
    RAISE EXCEPTION 'hr: a correction''s content never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status <> 'pending' THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'hr: a decided correction never changes' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  IF v_me IS NULL OR coalesce(current_setting('app.hr_lens', true), '') = 'manage' THEN
    RETURN NEW;
  END IF;
  IF NEW.decided_by_user_id IS DISTINCT FROM OLD.decided_by_user_id AND NEW.decided_by_user_id IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'hr: a person decides only as themselves' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Review ME-01: a correction someone else asked for (a manager's, through the panel or the HR agent) is theirs to
  -- withdraw, at either step; the person withdraws only their own requests and the job's proposals (no requester).
  IF NEW.status = 'cancelled' AND OLD.requested_by_user_id IS NOT NULL AND OLD.requested_by_user_id <> v_me THEN
    RAISE EXCEPTION 'hr: only the person who asked withdraws this correction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.step = 'manager' THEN
    IF NEW.status = 'cancelled'
       OR (NEW.status = 'pending' AND NEW.step = 'manager'
           AND NEW.person_confirmed_at IS NOT DISTINCT FROM OLD.person_confirmed_at
           AND NEW.decided_by_user_id IS NOT DISTINCT FROM OLD.decided_by_user_id
           AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'hr: a manager applies this correction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- At the person's step.
  IF NEW.status = 'applied' AND app.hr_needs_manager(OLD.person_id, OLD.local_date) THEN
    RAISE EXCEPTION 'hr: a manager applies this correction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'pending' AND NEW.step = 'manager'
     AND (NOT app.hr_needs_manager(OLD.person_id, OLD.local_date) OR NEW.person_confirmed_at IS NULL) THEN
    RAISE EXCEPTION 'hr: this correction needs no manager' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;

-- Absences are history (D-28, PD-11; T-07.20-02-04, -05). BEFORE UPDATE: the content never changes for anyone;
-- rejected and cancelled never change; the only moves are proposed → requested | cancelled, requested → approved |
-- rejected | cancelled, approved → cancelled. A user's transaction without the lens (the person) may only confirm a
-- proposal (→ requested) or cancel their own proposed or requested absence, never decide it, never name someone else as
-- the decider. Referential actions pass (`pg_trigger_depth() > 1`).
CREATE OR REPLACE FUNCTION app.hr_absence_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_me uuid := nullif(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  IF (NEW.organization_id, NEW.person_id, NEW.type_key, NEW.from_date, NEW.to_date, NEW.half_start, NEW.half_end,
      NEW.note, NEW.via, NEW.tainted, NEW.requested_by_user_id, NEW.requested_by_agent_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.organization_id, OLD.person_id, OLD.type_key, OLD.from_date, OLD.to_date, OLD.half_start, OLD.half_end,
      OLD.note, OLD.via, OLD.tainted, OLD.requested_by_user_id, OLD.requested_by_agent_id, OLD.created_at) THEN
    RAISE EXCEPTION 'hr: an absence''s content never changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status IN ('rejected', 'cancelled') THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'hr: a decided absence never changes' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status
     AND (OLD.status, NEW.status) NOT IN (('proposed', 'requested'), ('proposed', 'cancelled'),
                                          ('requested', 'approved'), ('requested', 'rejected'),
                                          ('requested', 'cancelled'), ('approved', 'cancelled')) THEN
    RAISE EXCEPTION 'hr: this absence cannot move there' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_me IS NULL OR coalesce(current_setting('app.hr_lens', true), '') = 'manage' THEN
    RETURN NEW;
  END IF;
  IF NEW.decided_by_user_id IS DISTINCT FROM OLD.decided_by_user_id AND NEW.decided_by_user_id IS DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'hr: a person decides only as themselves' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'approved' OR NEW.status IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'hr: a manager decides this absence' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.hr_time_event_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.hr_correction_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.hr_absence_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER hr_time_event_guard BEFORE INSERT ON app.hr_time_events
  FOR EACH ROW EXECUTE FUNCTION app.hr_time_event_guard();
CREATE OR REPLACE TRIGGER hr_correction_guard BEFORE UPDATE ON app.hr_time_corrections
  FOR EACH ROW EXECUTE FUNCTION app.hr_correction_guard();
CREATE OR REPLACE TRIGGER hr_absence_guard BEFORE UPDATE ON app.hr_absences
  FOR EACH ROW EXECUTE FUNCTION app.hr_absence_guard();

-- A person's own clock start (07.20 review HI-01). BEFORE INSERT OR UPDATE OF user_id on `hr_people`: the first time a
-- record gets an account, `clock_start` becomes that day in the person's zone (else the organization's HR zone, else
-- UTC); once set a re-link keeps it (the API never writes the column). The engine counts the person's clock from the
-- earlier of it and their first tap, never before the organization's `clock_from`, so the days before someone could
-- clock are never missed work. SECURITY INVOKER: it reads the tenant's own settings row under the writer's policies
-- (the lens or a user-less transaction).
CREATE OR REPLACE FUNCTION app.hr_person_clock_start() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_zone text;
BEGIN
  IF NEW.user_id IS NOT NULL AND NEW.clock_start IS NULL THEN
    SELECT s.time_zone INTO v_zone FROM app.hr_settings s WHERE s.organization_id = NEW.organization_id;
    NEW.clock_start := (now() AT TIME ZONE coalesce(NEW.time_zone, v_zone, 'UTC'))::date;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.hr_person_clock_start() FROM PUBLIC;
CREATE OR REPLACE TRIGGER hr_person_clock_start BEFORE INSERT OR UPDATE OF user_id ON app.hr_people
  FOR EACH ROW EXECUTE FUNCTION app.hr_person_clock_start();

-- The pre-tenant read of the `hr.time_tick` 15-minute job (D-26, PD-21): organizations with HR settings. Review CR-01:
-- every one of them, agent or not, since the tails of confirmed months settle pay without the agent (the tick follows
-- up unclosed days and posts time notices only where an HR agent lives). Review ME-05: the least recently ticked first
-- (`time_ticked_at`, set by each organization's tick; never ticked first), so past the batch limit every organization
-- still gets its turn. Same shape as `due_hr_orgs`: SECURITY DEFINER as ocw_migrator, fixed search_path, limit clamped
-- to 1..1000, across organizations by design, organization ids only; the tick re-reads each organization inside its own
-- withTenant() transaction, where RLS applies again.
CREATE OR REPLACE FUNCTION app.due_hr_time_orgs(p_limit integer)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT s.organization_id FROM app.hr_settings s
  ORDER BY s.time_ticked_at ASC NULLS FIRST, s.organization_id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_hr_time_orgs(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_hr_time_orgs(integer) TO ocw_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- 07.21 HR onboarding and agenda (ADR-0056; D-21, D-24, D-25, D-40, PD-07, PD-08, PD-10, PD-12). Layered ON TOP of the
-- tenant loop like the 07.19 and 07.20 sections: every policy here is RESTRICTIVE (ANDs with `tenant_isolation`, never
-- widens), keyed on the same three predicates (user-less, the HR lens, me). The recipient-only receipt rule lives with
-- the 07.19 payout objects it widens (`hr_user_update` and `app.hr_payout_immutable` above).

-- Append-only history (D-21, D-40, PD-07, PD-11): a profile version and an agenda run are never updated or deleted (a
-- change is a new version; a run is a once-only marker); an import is never deleted (it is discarded); TRUNCATE ignores
-- RLS, so the app role truncates none of the four.
REVOKE UPDATE, DELETE, TRUNCATE ON app.hr_person_profile, app.hr_agenda_runs FROM ocw_app;
REVOKE DELETE, TRUNCATE ON app.hr_imports FROM ocw_app;
REVOKE TRUNCATE ON app.hr_import_templates FROM ocw_app;

-- Managers' tables (D-25, D-40, PD-11, PD-12; T-07.21-02-06): imports (their previews carry names and amounts),
-- templates and agenda runs are read and written only through the lens or by a user-less transaction (jobs), never by
-- a member. Separate per command, as 07.19's.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hr_imports', 'hr_import_templates', 'hr_agenda_runs'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS hr_read ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_insert ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_update ON app.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS hr_manage_delete ON app.%I', t);
    EXECUTE format(
      'CREATE POLICY hr_read ON app.%I AS RESTRICTIVE FOR SELECT '
      'USING (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
    EXECUTE format(
      'CREATE POLICY hr_manage_insert ON app.%I AS RESTRICTIVE FOR INSERT '
      'WITH CHECK (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
    EXECUTE format(
      'CREATE POLICY hr_manage_update ON app.%I AS RESTRICTIVE FOR UPDATE '
      'USING (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'') '
      'WITH CHECK (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
    EXECUTE format(
      'CREATE POLICY hr_manage_delete ON app.%I AS RESTRICTIVE FOR DELETE '
      'USING (nullif(current_setting(''app.user_id'', true), '''') IS NULL '
      'OR current_setting(''app.hr_lens'', true) = ''manage'')', t);
  END LOOP;
END
$$;

-- Profile versions (D-21, D-22, PD-07, PD-08; T-07.21-02-01, -03): read by the person whose `hr_people.user_id` is the
-- caller, by the lens and by user-less transactions; never by an operator or another member. A person adds versions
-- only of their own person, only as themselves (`created_by`), and only of three shapes: their panel save (confirmed
-- at once, no agent, no approval), an agent's proposal (proposed), or their confirmation of a proposal (confirmed,
-- naming it). A manager's edit and an import (`via manager` / `import`) are the lens's or a job's (the guard below).
DROP POLICY IF EXISTS hr_own_read ON app.hr_person_profile;
DROP POLICY IF EXISTS hr_own_insert ON app.hr_person_profile;
CREATE POLICY hr_own_read ON app.hr_person_profile AS RESTRICTIVE FOR SELECT
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_person_profile.person_id
                    AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid));
CREATE POLICY hr_own_insert ON app.hr_person_profile AS RESTRICTIVE FOR INSERT
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR current_setting('app.hr_lens', true) = 'manage'
         OR (created_by = nullif(current_setting('app.user_id', true), '')::uuid
             AND ((via = 'panel' AND state = 'confirmed' AND confirms IS NULL
                   AND created_by_agent_id IS NULL AND approval_request_id IS NULL)
                  OR (via = 'agent' AND state = 'proposed' AND confirms IS NULL)
                  OR (via = 'agent' AND state = 'confirmed' AND confirms IS NOT NULL))
             AND EXISTS (SELECT 1 FROM app.hr_people p WHERE p.id = hr_person_profile.person_id
                         AND p.user_id = nullif(current_setting('app.user_id', true), '')::uuid)));

-- Profile integrity (D-21, PD-07; T-07.21-02-03). BEFORE INSERT, for everyone (the lens included): a confirmation names
-- a `proposed` version of the same person that no other version confirmed yet. A user's transaction without the lens
-- never writes a manager's edit or an import (`via manager` / `import`). SECURITY INVOKER: it reads the named proposal
-- under the caller's own policies, so a member never even sees another person's versions.
CREATE OR REPLACE FUNCTION app.hr_profile_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_person uuid;
  v_state text;
BEGIN
  IF NEW.via IN ('manager', 'import')
     AND nullif(current_setting('app.user_id', true), '') IS NOT NULL
     AND coalesce(current_setting('app.hr_lens', true), '') <> 'manage' THEN
    RAISE EXCEPTION 'hr: a manager writes this profile version' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.confirms IS NOT NULL THEN
    SELECT v.person_id, v.state INTO v_person, v_state FROM app.hr_person_profile v
     WHERE v.organization_id = NEW.organization_id AND v.id = NEW.confirms;
    IF NOT FOUND OR v_person <> NEW.person_id OR v_state <> 'proposed' THEN
      RAISE EXCEPTION 'hr: a confirmation names a proposed version of the same person'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM app.hr_person_profile v
                WHERE v.organization_id = NEW.organization_id AND v.confirms = NEW.confirms) THEN
      RAISE EXCEPTION 'hr: this proposal is already confirmed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.hr_profile_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER hr_profile_guard BEFORE INSERT ON app.hr_person_profile
  FOR EACH ROW EXECUTE FUNCTION app.hr_profile_guard();

-- ---------------------------------------------------------------------------------------------------------------------
-- 07.22 Work Zone for everyone (ADR-0058; D-14, D-21; T-07.22-04-02). Layered ON TOP of the tenant loop: the policy
-- here is RESTRICTIVE (ANDs with `tenant_isolation`, never widens).

-- A project creation (the device, the name, the clone host) is its requester's business (D-21): a member reads, writes
-- and removes only the creations they requested, and inserts one only as themselves; another member and an admin of the
-- same organization read 0 rows. A user-less transaction (the `work_project.creation_expire` job, the device result
-- handler on the Device Link) sees and settles every creation of its tenant. FK cascades (a deleted unit, device or
-- folder row) are not subject to it. TRUNCATE ignores RLS, so the app role never truncates creations; DELETE stays
-- granted for the cascades. `invitation_units` stays under `tenant_isolation` only: the API writes it after its own
-- resolver decision on the unit.
DROP POLICY IF EXISTS requester_only ON app.work_project_creations;
CREATE POLICY requester_only ON app.work_project_creations AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR requested_by = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR requested_by = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE TRUNCATE ON app.work_project_creations, app.invitation_units FROM ocw_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- 07.23 Agent section (ADR-0059; D-02; Pitfall 4; T-07.23-03-02, -03). Layered ON TOP of the tenant loop: the policies
-- here are RESTRICTIVE (they AND with `tenant_isolation`, never widen it).

-- An agent chat is its owner's business only (D-02: "RLS owner-only … admins get no new read path"): a user reads,
-- writes and removes only the chats they own, and inserts one only as its owner; another member and an admin of the same
-- organization read 0 rows. A user-less transaction (the cell's routes, the jobs, the wakes, the bot's posts through the
-- Agent Channel API) sees and settles every chat of its tenant. FK cascades (a deleted conversation or agent) are not
-- subject to it. TRUNCATE ignores RLS, so the app role never truncates agent chats; DELETE stays granted for cascades.
DROP POLICY IF EXISTS agent_chats_owner_backstop ON app.agent_chats;
CREATE POLICY agent_chats_owner_backstop ON app.agent_chats AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE TRUNCATE ON app.agent_chats FROM ocw_app;

-- The `agent_chat` conversation row itself is visible only to its owner (and user-less transactions), so a list, a
-- search or a lookup by id that forgets the resolver still finds nothing of someone else's agent chat.
-- - SELECT only: the owner's INSERT of the conversation passes (no WITH CHECK), and every later read passes once the
--   `agent_chats` row exists. PostgreSQL judges an `INSERT … RETURNING` by the SELECT policies too, so a user's insert
--   of an agent_chat conversation must not ask for RETURNING (it is refused: the chat row does not exist yet);
--   `createAgentChat` inserts with a pre-generated id. UPDATE and DELETE read the row through it, so another member or
--   an admin change 0 rows.
-- - Every other kind short-circuits on `kind <> 'agent_chat'` (no lookup): channels, DMs, groups, AI chats, threads and
--   Work Zone conversations are exactly as before. The personal agent's first chat is its DM (`kind = 'dm'`, D-02),
--   which keeps the DM's own protection.
-- - Admin-run system operations (bot disable or delete, member deactivation, organization cleanup: Pitfall 4) never
--   need agent chat rows: posting is refused by the bot's status, and cascades are not subject to RLS.
-- - The messages of an agent chat stay guarded by the resolver like a DM's (`channel.read` on a private conversation
--   for its members): a `messages` backstop would tax the hottest read path (research A5; T-07.23-03-06 accepted).
DROP POLICY IF EXISTS conversations_agent_chat_owner_backstop ON app.conversations;
CREATE POLICY conversations_agent_chat_owner_backstop ON app.conversations AS RESTRICTIVE FOR SELECT
  USING (kind <> 'agent_chat'
         OR nullif(current_setting('app.user_id', true), '') IS NULL
         OR EXISTS (SELECT 1 FROM app.agent_chats ac
                     WHERE ac.conversation_id = conversations.id
                       AND ac.owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid));

-- The members of an agent chat are fixed (D-02, Pitfall 4, T-07.23-03-03): its owner (as a user) and its agent (as an
-- agent), nobody else, for every writer (the owner, another member, a user-less transaction, the migrator). BEFORE INSERT,
-- and BEFORE an UPDATE that could change who a row is (a read cursor, a pin or a notification level never re-runs it).
-- The conversation is looked up within the row's own organization, so a conversation of another tenant reveals nothing
-- (its insert is refused by `tenant_isolation` and the foreign key as before); a conversation of any other kind passes
-- untouched. An agent_chat conversation without its `agent_chats` row admits nobody (`createAgentChat` writes the chat
-- row before the members). SECURITY DEFINER (owner ocw_migrator, BYPASSRLS): it reads the conversation and the chat row
-- whoever the caller is; fixed search_path, no arguments, it only reads.
CREATE OR REPLACE FUNCTION app.agent_chat_members_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_owner uuid;
  v_agent uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.conversations c
                  WHERE c.id = NEW.conversation_id AND c.organization_id = NEW.organization_id
                    AND c.kind = 'agent_chat') THEN
    RETURN NEW;
  END IF;
  SELECT ac.owner_user_id, ac.agent_id INTO v_owner, v_agent FROM app.agent_chats ac
   WHERE ac.conversation_id = NEW.conversation_id AND ac.organization_id = NEW.organization_id;
  IF NOT FOUND
     OR NOT ((NEW.member_kind = 'user' AND NEW.member_id = v_owner)
             OR (NEW.member_kind = 'agent' AND NEW.member_id = v_agent)) THEN
    RAISE EXCEPTION 'agent_chat_members_fixed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.agent_chat_members_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER agent_chat_members_guard
  BEFORE INSERT OR UPDATE OF organization_id, conversation_id, member_kind, member_id
  ON app.conversation_members FOR EACH ROW EXECUTE FUNCTION app.agent_chat_members_guard();

-- A chat row names a live personal agent of its owner, and either an `agent_chat` conversation or that agent's DM with
-- its owner (the backfilled first chat, `dm_key` 'agent:<agent>|user:<owner>'), so the member guard above can never be
-- pointed at someone else's agent (a member writing a chat row "of their own" with another person's agent, a team bot
-- or a deleted one is refused). Its identity (organization, conversation, agent, owner) never changes after the insert;
-- title, emoji, pin, archive, taint and activity stay writable. A row for another tenant passes through to
-- `tenant_isolation` and a missing conversation to the composite foreign key, so neither reveals anything. SECURITY
-- DEFINER (owner ocw_migrator) like the guard above; it only reads.
CREATE OR REPLACE FUNCTION app.agent_chat_agent_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_kind text;
  v_dm_key text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.organization_id, NEW.conversation_id, NEW.agent_id, NEW.owner_user_id)
       IS DISTINCT FROM (OLD.organization_id, OLD.conversation_id, OLD.agent_id, OLD.owner_user_id) THEN
      RAISE EXCEPTION 'agent_chat_agent_mismatch' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF nullif(current_setting('app.organization_id', true), '') IS NOT NULL
     AND NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id', true), '')::uuid THEN
    RETURN NEW;
  END IF;
  SELECT c.kind, c.dm_key INTO v_kind, v_dm_key FROM app.conversations c
   WHERE c.id = NEW.conversation_id AND c.organization_id = NEW.organization_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.agents a
                  WHERE a.id = NEW.agent_id AND a.organization_id = NEW.organization_id AND a.scope = 'personal'
                    AND a.owner_user_id = NEW.owner_user_id AND a.deleted_at IS NULL)
     OR NOT (v_kind = 'agent_chat'
             OR (v_kind = 'dm'
                 AND v_dm_key = 'agent:' || NEW.agent_id::text || '|user:' || NEW.owner_user_id::text)) THEN
    RAISE EXCEPTION 'agent_chat_agent_mismatch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.agent_chat_agent_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER agent_chat_agent_guard
  BEFORE INSERT OR UPDATE OF organization_id, conversation_id, agent_id, owner_user_id
  ON app.agent_chats FOR EACH ROW EXECUTE FUNCTION app.agent_chat_agent_guard();

-- ---------------------------------------------------------------------------------------------------------------------
-- 07.24 Approvals, notices and questions (ADR-0060; D-05, D-07, D-08, D-11, D-29, D-32, D-33; T-0724-07-I, -E, -D).
-- Layered ON TOP of the tenant loop: the policies here are RESTRICTIVE (they AND with `tenant_isolation`, never widen
-- it).

-- A notice is its owner's alone (D-05, D-29: "never visible to admins"): only the session whose `app.user_id` is the
-- owner reads, updates or deletes it, and never hands it to someone else (WITH CHECK). STRICT: unlike the backstops
-- below, a user-less transaction reads nothing either; the jobs (unsnooze, digest, purge) and the producers that run
-- with no user or as another person write through the SECURITY DEFINER functions further down, never through a read.
-- Another member and an admin of the same organization read 0 rows. FK set-null (a deleted agent) is not subject to it.
DROP POLICY IF EXISTS notices_owner_only ON app.notices;
CREATE POLICY notices_owner_only ON app.notices AS RESTRICTIVE FOR ALL
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
-- Every notice is written by `app.insert_notice` (D-29), which decides membership, mute, digest silence and dedupe in
-- one place: the app role inserts none directly. TRUNCATE ignores RLS, so the app role never truncates notices.
REVOKE INSERT, TRUNCATE ON app.notices FROM ocw_app;

-- A person's notice preferences (zone, digest on/off and time: D-08, D-32) and muted kinds (D-07) are theirs: a member
-- reads and writes only their own row and inserts one only as themselves; another member and an admin read 0 rows. A
-- user-less transaction (the digest sweep, `app.insert_notice`'s callers that run with no user) reads every row of its
-- tenant, as `agent_chats_owner_backstop` allows.
DROP POLICY IF EXISTS person_preferences_owner_backstop ON app.person_preferences;
CREATE POLICY person_preferences_owner_backstop ON app.person_preferences AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS notice_mutes_owner_backstop ON app.notice_mutes;
CREATE POLICY notice_mutes_owner_backstop ON app.notice_mutes AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- A question follows its conversation (D-11): a user session sees, writes and asks one only where it can see the
-- question's conversation under `app.conversations`' own policies (evaluated as the caller), so a question asked in
-- another person's agent chat (07.23 `conversations_agent_chat_owner_backstop`) is invisible to every other member and
-- to admins. A user-less transaction (the Agent Channel API, the expiry job) sees every question of its tenant. Within
-- a visible conversation the resolver decides the rest (who answers: only the asked person), as for `message_cards`.
DROP POLICY IF EXISTS agent_questions_audience ON app.agent_questions;
CREATE POLICY agent_questions_audience ON app.agent_questions AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL
         OR EXISTS (SELECT 1 FROM app.conversations c
                     WHERE c.id = agent_questions.conversation_id
                       AND c.organization_id = agent_questions.organization_id))
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR EXISTS (SELECT 1 FROM app.conversations c
                     WHERE c.id = agent_questions.conversation_id
                       AND c.organization_id = agent_questions.organization_id));
REVOKE TRUNCATE ON app.person_preferences, app.notice_mutes, app.agent_questions FROM ocw_app;

-- The one way a notice is written (D-29; T-0724-07-E). Producers that run with no user (scheduler, jobs, pool health),
-- as the owner, or as another person (a moderator stopping a task) write a notice in the same transaction as their
-- fact, and never read anyone's notices to do it. Within the caller's tenant only (`app.organization_id`; none set →
-- no row). No row, silently, when:
-- - `p_user` is not an active member of that tenant (no member row, or deactivated);
-- - `p_agent` is given and is not an agent of that tenant;
-- - `p_kind` is mutable and the person muted it (D-07). Mutability is decided here, before the mute lookup, so a
--   reminder, a security kind or the daily summary is always written;
-- - the person already holds a notice with `p_dedupe_key` (producers are idempotent per person; D-33's digest key).
-- `silent` (D-08) = the person's digest is on (false without a preferences row) and the kind is digestible: it arrives
-- with no live event and is summed up in the next daily summary. Everything else (an unknown kind or source, a bad
-- title, link or reference) is refused by the table's named checks. SECURITY DEFINER as ocw_migrator (BYPASSRLS), fixed
-- search_path, schema-qualified names; it returns only the new id and its silence.
-- The two kind lists below mirror NOTICE_KINDS in packages/contracts/src/notices.ts (test-enforced:
-- notices-schema.int.test.ts compares them with the contracts flags, kind by kind).
CREATE OR REPLACE FUNCTION app.insert_notice(
  p_user uuid, p_kind text, p_source text, p_agent uuid, p_source_ref_type text, p_source_ref_id uuid, p_title text,
  p_body text, p_link_kind text, p_link_conversation uuid, p_link_ref uuid, p_dedupe_key text)
RETURNS TABLE (id uuid, silent boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH ctx AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS org)
  INSERT INTO app.notices AS n (organization_id, user_id, agent_id, kind, source, source_ref_type, source_ref_id, title,
                                body, link_kind, link_conversation_id, link_ref_id, silent, dedupe_key)
  SELECT ctx.org, p_user, p_agent, p_kind, p_source, p_source_ref_type, p_source_ref_id, p_title, p_body, p_link_kind,
         p_link_conversation, p_link_ref,
         -- Digestible kinds (mirrors NOTICE_KINDS[kind].digestible).
         p_kind = ANY (ARRAY['agent.notice', 'automation.run_failed', 'automation.paused', 'automation.budget_hit',
                             'automation.model_refused', 'automation.done', 'task.finished', 'task.stopped',
                             'system.agent_chat_opened', 'onboarding.paused', 'connector.proposed',
                             'connector.expired', 'skill.required', 'skill.review_requested','work_session.scratch_expiring', 'messaging.assigned','meeting.due','usage.budget',
                             'connections.advanced_requested','work_session.follow']::text[])
           AND coalesce((SELECT pp.digest_enabled FROM app.person_preferences pp
                          WHERE pp.organization_id = ctx.org AND pp.user_id = p_user), false),
         p_dedupe_key
  FROM ctx
  WHERE ctx.org IS NOT NULL
    AND EXISTS (SELECT 1 FROM app.org_members m
                 WHERE m.organization_id = ctx.org AND m.user_id = p_user AND m.deactivated_at IS NULL)
    AND (p_agent IS NULL
         OR EXISTS (SELECT 1 FROM app.agents a WHERE a.id = p_agent AND a.organization_id = ctx.org))
    -- Mutable kinds (mirrors NOTICE_KINDS[kind].mutable): only these consult the person's mutes.
    AND NOT (p_kind = ANY (ARRAY['agent.notice', 'automation.run_failed', 'automation.paused', 'automation.budget_hit',
                                 'automation.model_refused', 'automation.done', 'task.finished', 'task.stopped',
                                 'system.agent_chat_opened', 'onboarding.paused', 'connector.proposed',
                                 'connector.approved', 'connector.rejected', 'connector.expired', 'skill.offered',
                                 'skill.required', 'skill.review_requested', 'skill.review_decided', 'work_session.scratch_expiring', 'messaging.assigned','meeting.due','usage.budget',
                                 'connections.advanced_requested','work_session.follow']::text[])
             AND EXISTS (SELECT 1 FROM app.notice_mutes nm
                          WHERE nm.organization_id = ctx.org AND nm.user_id = p_user AND nm.kind = p_kind))
  -- Deduplicate on the producer key and, for follow, the original occurrence across epochs.
  ON CONFLICT DO NOTHING
  RETURNING n.id, n.silent
$fn$;
REVOKE ALL ON FUNCTION app.insert_notice(uuid, text, text, uuid, text, uuid, text, text, text, uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.insert_notice(uuid, text, text, uuid, text, uuid, text, text, text, uuid, uuid, text)
  TO ocw_app;

-- A snoozed notice comes back at its time (D-07): the `notice.unsnooze` job (payload `{organizationId, noticeId}`,
-- user-less) reopens it, unseen, only when it is still snoozed and its time has come, within the caller's tenant; any
-- other state or a later snooze (the person moved it again) is a no-op, so a stale or repeated job changes nothing.
-- Returns the owner (for the realtime event on their stream), nothing else.
CREATE OR REPLACE FUNCTION app.unsnooze_notice(p_notice uuid)
RETURNS TABLE (user_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  UPDATE app.notices n
     SET state = 'open', snoozed_until = NULL, seen_at = NULL, updated_at = now()
   WHERE n.id = p_notice
     AND n.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND n.state = 'snoozed' AND n.snoozed_until <= now()
  RETURNING n.user_id
$fn$;
REVOKE ALL ON FUNCTION app.unsnooze_notice(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.unsnooze_notice(uuid) TO ocw_app;

-- The people whose daily summary is due (D-08, D-33; the `notice.digest` sweep every 15 minutes), across organizations
-- like `due_automations`: digest on, an active member, the local time (their zone, UTC when unset or unknown to this
-- server, so one bad row never fails the sweep) at or past their digest time, and no summary recorded for today's local
-- date yet (`last_digest_on`). Ids and the local date only (the idempotency key `digest:<date>`); the oldest summaries
-- first, so a full page never starves anyone. At least one row, at most 1000.
CREATE OR REPLACE FUNCTION app.due_notice_digests(p_limit integer)
RETURNS TABLE (organization_id uuid, user_id uuid, local_date date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT d.organization_id, d.user_id, d.local_now::date
  FROM (
    SELECT pp.organization_id, pp.user_id, pp.digest_time, pp.last_digest_on,
           now() AT TIME ZONE coalesce(tz.name, 'UTC') AS local_now
    FROM app.person_preferences pp
    JOIN app.org_members m
      ON m.organization_id = pp.organization_id AND m.user_id = pp.user_id AND m.deactivated_at IS NULL
    LEFT JOIN pg_catalog.pg_timezone_names tz ON tz.name = pp.time_zone
    WHERE pp.digest_enabled
  ) d
  WHERE to_char(d.local_now, 'HH24:MI') >= d.digest_time
    AND (d.last_digest_on IS NULL OR d.last_digest_on < d.local_now::date)
  ORDER BY d.last_digest_on NULLS FIRST, d.organization_id, d.user_id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_notice_digests(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_notice_digests(integer) TO ocw_app;

-- Done notices are kept 30 days (D-07; the daily `notice.purge` job), across organizations: deletes at most `p_limit`
-- of them (at least one, at most 1000; the oldest first) and returns how many, so the job repeats while a page is full.
-- Open, seen and snoozed notices are never purged.
CREATE OR REPLACE FUNCTION app.purge_done_notices(p_limit integer)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH gone AS (
    DELETE FROM app.notices n
     WHERE n.id IN (SELECT d.id FROM app.notices d
                     WHERE d.state = 'done' AND d.done_at < now() - interval '30 days'
                     ORDER BY d.done_at, d.id
                     LIMIT least(greatest(p_limit, 1), 1000))
    RETURNING 1)
  SELECT count(*)::integer FROM gone
$fn$;
REVOKE ALL ON FUNCTION app.purge_done_notices(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_done_notices(integer) TO ocw_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- 07.25 Files (D-03, D-07, D-20, D-33, D-38; T-0725-02-I, -E). `app.saved_files` and `app.message_file_refs` carry
-- `organization_id`, so the loop at the top already gave them ENABLE + FORCE RLS and `tenant_isolation`. The policy here
-- is RESTRICTIVE (it ANDs with `tenant_isolation`, never widens it). The copy arm of `app.due_attachment_sweeps` (D-33)
-- lives in that function above.

-- A Saved file is its owner's alone (D-07: "admins cannot read them"): only the session whose `app.user_id` is the owner
-- reads, changes or deletes it, and never hands it to someone else (WITH CHECK). STRICT like `notices_owner_only`: a
-- user-less transaction reads nothing either; a departed member's rows are removed through `app.purge_saved_files_of`
-- below, never through a read. Another member and an admin of the same organization read 0 rows.
DROP POLICY IF EXISTS saved_files_owner_only ON app.saved_files;
CREATE POLICY saved_files_owner_only ON app.saved_files AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
-- TRUNCATE ignores RLS: the app role never truncates either table.
REVOKE TRUNCATE ON app.saved_files, app.message_file_refs FROM ocw_app;

-- A departed member's Saved files (D-07, D-38; T-0725-02-E), called by the member-deactivation flow in the same
-- transaction: deletes, in the CALLER's organization only (`app.organization_id`), every Saved row of `p_user`, past the
-- owner-only policy (the admin deactivating reads none of them), and only once that member is deactivated there; for an
-- active member, a non-member or no tenant context it raises and deletes nothing. Returns ids, object keys and sizes so
-- the caller removes the objects after commit and audits counts (never names). SECURITY DEFINER as ocw_migrator
-- (BYPASSRLS), fixed search_path with pg_temp last, schema-qualified names.
CREATE OR REPLACE FUNCTION app.purge_saved_files_of(p_user uuid)
RETURNS TABLE (id uuid, object_key text, size_bytes bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
BEGIN
  IF v_org IS NULL OR NOT EXISTS (
    SELECT 1 FROM app.org_members m
     WHERE m.organization_id = v_org AND m.user_id = p_user AND m.deactivated_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'purge_saved_files_member_active' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    DELETE FROM app.saved_files s
     WHERE s.organization_id = v_org AND s.owner_user_id = p_user
    RETURNING s.id, s.object_key, s.size_bytes;
END
$fn$;
REVOKE ALL ON FUNCTION app.purge_saved_files_of(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_saved_files_of(uuid) TO ocw_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- 07.26 Bootstrap and connect (D-02, D-20, D-29, D-45, D-58; T-0726-04-I, -E). `app.agent_onboarding`,
-- `app.assistant_imports`, `app.assistant_import_files` and `app.connector_proposals` carry `organization_id`, so the
-- loop at the top already gave them ENABLE + FORCE RLS and `tenant_isolation`. Bots' fixed accounts are bot-custody
-- `connector_accounts` rows (07.40 section below), tenant-readable as before (D-29, D-31).

-- An interview, an import and an import's file rows are their owner's alone (D-02, D-20): another member, an admin of the
-- same organization and a user-less session read 0 rows and cannot write one. Two policies per table:
-- `<t>_owner_only` (PERMISSIVE) carries the tenant condition AND the owner, so ORing it with `tenant_isolation` can never
-- widen what that policy admits; `<t>_owner_restrict` (RESTRICTIVE, the `saved_files_owner_only` shape) ANDs the owner
-- onto every permissive policy. Effective rule: tenant AND owner, strict (a user-less transaction reads nothing; the
-- sweeps below read across organizations through SECURITY DEFINER functions, ids only). FK cascades are not subject to
-- them.
DROP POLICY IF EXISTS agent_onboarding_owner_only ON app.agent_onboarding;
CREATE POLICY agent_onboarding_owner_only ON app.agent_onboarding AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS agent_onboarding_owner_restrict ON app.agent_onboarding;
CREATE POLICY agent_onboarding_owner_restrict ON app.agent_onboarding AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS assistant_imports_owner_only ON app.assistant_imports;
CREATE POLICY assistant_imports_owner_only ON app.assistant_imports AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS assistant_imports_owner_restrict ON app.assistant_imports;
CREATE POLICY assistant_imports_owner_restrict ON app.assistant_imports AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS assistant_import_files_owner_only ON app.assistant_import_files;
CREATE POLICY assistant_import_files_owner_only ON app.assistant_import_files AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS assistant_import_files_owner_restrict ON app.assistant_import_files;
CREATE POLICY assistant_import_files_owner_restrict ON app.assistant_import_files AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- A proposal is its proposer's (D-58): only the session whose `app.user_id` is the proposer reads, changes or withdraws
-- it, and never hands it to someone else (WITH CHECK). STRICT: an admin of the same organization, another member and a
-- user-less session read 0 rows; admins read the organization's proposals only through
-- `app.connector_proposals_for_admin` below, after the resolver allowed `mcp.manage`.
DROP POLICY IF EXISTS connector_proposals_proposer_only ON app.connector_proposals;
CREATE POLICY connector_proposals_proposer_only ON app.connector_proposals AS RESTRICTIVE FOR ALL
  USING (proposer_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (proposer_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
-- TRUNCATE ignores RLS: the app role never truncates any of the four tables.
REVOKE TRUNCATE ON app.agent_onboarding, app.assistant_imports, app.assistant_import_files, app.connector_proposals
  FROM ocw_app;

-- The admins' lens over proposals (D-58, the HR lens pattern): the CALLER's organization's proposals only
-- (`app.organization_id` of the tenant transaction, never an argument), filtered by status when one is given, newest
-- first, at most 500. Called only after the resolver allowed `mcp.manage`; a null tenant returns nothing. SECURITY
-- DEFINER as ocw_migrator (BYPASSRLS), fixed search_path with pg_temp last, schema-qualified names, read-only.
CREATE OR REPLACE FUNCTION app.connector_proposals_for_admin(p_status text DEFAULT NULL)
RETURNS SETOF app.connector_proposals
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p.* FROM app.connector_proposals p
   WHERE p.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND (p_status IS NULL OR p.status = p_status)
   ORDER BY p.created_at DESC, p.id DESC
   LIMIT 500
$fn$;
REVOKE ALL ON FUNCTION app.connector_proposals_for_admin(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.connector_proposals_for_admin(text) TO ocw_app;

-- The hourly `onboarding.sweep` (D-03): an interview idle for 14 days (no interview turn since, or since its start)
-- becomes `skipped`. Across organizations by design (the tick has no tenant, and the owner-only policy hides every row
-- from a user-less transaction), like `app.due_bot_tasks`: at most 500 rows per call, oldest first, rows another sweep
-- holds skipped; returns ids only (organization, row, agent, owner, chat) so the caller writes each `onboarding.paused`
-- notice in the owner's own tenant transaction. A second call returns nothing. A null `p_now` is the database's clock.
CREATE OR REPLACE FUNCTION app.expire_onboarding(p_now timestamptz DEFAULT NULL)
RETURNS TABLE (organization_id uuid, id uuid, agent_id uuid, owner_user_id uuid, conversation_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH due AS (
    SELECT o.id FROM app.agent_onboarding o
     WHERE o.status = 'running'
       AND coalesce(o.last_turn_at, o.started_at) < coalesce(p_now, now()) - interval '14 days'
     ORDER BY coalesce(o.last_turn_at, o.started_at), o.id
     LIMIT 500
     FOR UPDATE SKIP LOCKED)
  UPDATE app.agent_onboarding o
     SET status = 'skipped', updated_at = coalesce(p_now, now())
    FROM due
   WHERE o.id = due.id
  RETURNING o.organization_id, o.id, o.agent_id, o.owner_user_id, o.conversation_id
$fn$;
REVOKE ALL ON FUNCTION app.expire_onboarding(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expire_onboarding(timestamptz) TO ocw_app;

-- The `assistant_import.sweep` (D-20): what is due, across organizations (same reason as above), read-only: `raw` = an
-- import whose raw upload is still stored 24 h after it started; `preview` = a `ready` import parsed more than 7 days
-- ago (its preview expires); `files` = an `applied` import older than 30 days that still lists the files it wrote (the
-- undo window is over). Oldest first, at most 500, ids only (organization, owner, import, kind): the caller acts on
-- each in the owner's own tenant transaction.
CREATE OR REPLACE FUNCTION app.due_assistant_import_sweeps(p_now timestamptz DEFAULT NULL)
RETURNS TABLE (organization_id uuid, owner_user_id uuid, id uuid, kind text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT d.organization_id, d.owner_user_id, d.id, d.kind FROM (
    SELECT i.organization_id, i.owner_user_id, i.id, 'raw'::text AS kind, i.created_at AS since
      FROM app.assistant_imports i
     WHERE i.raw_object_key IS NOT NULL
       AND i.created_at < coalesce(p_now, now()) - interval '24 hours'
    UNION ALL
    SELECT i.organization_id, i.owner_user_id, i.id, 'preview'::text, coalesce(i.parsed_at, i.created_at)
      FROM app.assistant_imports i
     WHERE i.status = 'ready'
       AND coalesce(i.parsed_at, i.created_at) < coalesce(p_now, now()) - interval '7 days'
    UNION ALL
    SELECT i.organization_id, i.owner_user_id, i.id, 'files'::text, i.applied_at
      FROM app.assistant_imports i
     WHERE i.status = 'applied'
       AND i.applied_at < coalesce(p_now, now()) - interval '30 days'
       AND EXISTS (SELECT 1 FROM app.assistant_import_files f WHERE f.import_id = i.id)
  ) d
  ORDER BY d.since, d.id, d.kind
  LIMIT 500
$fn$;
REVOKE ALL ON FUNCTION app.due_assistant_import_sweeps(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_assistant_import_sweeps(timestamptz) TO ocw_app;

-- The `connector_proposal.expire` tick (D-27): a pending proposal past its expiry (30 days) becomes `expired`. Across
-- organizations (the tick has no tenant and the proposer-only policy hides every row from a user-less transaction): at
-- most 500 rows per call, oldest expiry first, rows another tick holds skipped; returns the organization, the proposal,
-- its proposer and its URL (the proposer's own data, for the `connector.expired` notice written in the proposer's
-- tenant transaction). A second call returns nothing.
CREATE OR REPLACE FUNCTION app.expire_connector_proposals(p_now timestamptz DEFAULT NULL)
RETURNS TABLE (organization_id uuid, id uuid, proposer_user_id uuid, url text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH due AS (
    SELECT p.id FROM app.connector_proposals p
     WHERE p.status = 'pending' AND p.expires_at <= coalesce(p_now, now())
     ORDER BY p.expires_at, p.id
     LIMIT 500
     FOR UPDATE SKIP LOCKED)
  UPDATE app.connector_proposals p
     SET status = 'expired', updated_at = coalesce(p_now, now())
    FROM due
   WHERE p.id = due.id
  RETURNING p.organization_id, p.id, p.proposer_user_id, p.url
$fn$;
REVOKE ALL ON FUNCTION app.expire_connector_proposals(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expire_connector_proposals(timestamptz) TO ocw_app;

-- 07.27 Skills (D-04, D-05, D-06, D-07, D-08, D-20, D-21, D-22, D-37, D-38; T-0727-04-I, -E, -T). The sixteen tables
-- (`skills`, `skill_versions`, `skill_files`, `skill_shares`, `skill_share_offers`, `skill_installs`, `skill_reviews`,
-- `skill_uses`, `skill_bundles`, `skill_drafts`, `skill_working_copies`, `skill_working_files`, `skill_imports`,
-- `skill_import_items`, `skill_import_files`, `conversation_compactions`) carry `organization_id`, so the loop at the
-- top already gave them ENABLE + FORCE RLS and `tenant_isolation`. `skill_bundles` and `conversation_compactions` stay
-- tenant-only (ids and digests; the API decides who loads a bundle or compacts a chat).
-- TRUNCATE ignores RLS: the app role never truncates any of the sixteen.
REVOKE TRUNCATE ON app.skills, app.skill_versions, app.skill_files, app.skill_shares, app.skill_share_offers,
  app.skill_installs, app.skill_reviews, app.skill_uses, app.skill_bundles, app.skill_drafts, app.skill_working_copies,
  app.skill_working_files, app.skill_imports, app.skill_import_items, app.skill_import_files,
  app.conversation_compactions FROM ocw_app;

-- A version and its files are immutable once written (D-04): a new edit is a new version. The one UPDATE a version
-- admits is the outside-content review (D-37): `outside_content` true → false with `reviewed_at` and `reviewed_by` set
-- and every other column unchanged. Both raise `check_violation` with a fixed message, never row data. Deletes (the
-- skill's cascade) are not updates and pass.
CREATE OR REPLACE FUNCTION app.skill_versions_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF OLD.outside_content AND NOT NEW.outside_content
     AND NEW.reviewed_at IS NOT NULL AND NEW.reviewed_by IS NOT NULL
     AND (to_jsonb(NEW) - ARRAY['outside_content', 'reviewed_at', 'reviewed_by'])
         = (to_jsonb(OLD) - ARRAY['outside_content', 'reviewed_at', 'reviewed_by']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'skill version is immutable' USING ERRCODE = 'check_violation';
END
$fn$;
CREATE OR REPLACE FUNCTION app.skill_files_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'skill file is immutable' USING ERRCODE = 'check_violation';
END
$fn$;
REVOKE ALL ON FUNCTION app.skill_versions_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.skill_files_immutable() FROM PUBLIC;
CREATE OR REPLACE TRIGGER skill_versions_immutable BEFORE UPDATE ON app.skill_versions
  FOR EACH ROW EXECUTE FUNCTION app.skill_versions_immutable();
CREATE OR REPLACE TRIGGER skill_files_immutable BEFORE UPDATE ON app.skill_files
  FOR EACH ROW EXECUTE FUNCTION app.skill_files_immutable();

-- The readable set (D-05, D-06), decided once for every query path. SECURITY DEFINER as ocw_migrator (BYPASSRLS, so the
-- policies below can call it without recursing), fixed search_path with pg_temp last, schema-qualified names, the
-- CALLER's organization only (`app.organization_id` of the tenant transaction, never an argument): a null tenant, an
-- unknown skill or a person who is not an active member of the organization answers NULL. Precedence:
-- - `owner`: the person who created or published it.
-- - `maintainer` (unit, org and project skills only): an admin for unit and company skills; a lead of the scope unit or
--   of an ancestor (`org_units.path`); a project's creator while still a direct member (`project_creator`, 07.22). An
--   admin maintains a project skill (`app.skill_maintainer`) but is never in its audience for being an admin (D-06).
-- - `editor` / `shared`: an `edit` / `use` share to the person, or to a unit on the path of one of their non-project
--   memberships (a share to a project unit reaches its direct members).
-- - then the scope's reach, active skills only: `org` for every member; `unit` for a member of the scope unit's
--   subtree through a non-project membership (ADR-0047 D-14); `project` when `app.work_project_access` answers lead,
--   member or team (never admin).
-- A personal skill answers only owner, editor or shared: never by role, never by reviewing it. An archived skill answers
-- only its owner, maintainers and editors.
CREATE OR REPLACE FUNCTION app.skill_access(p_skill uuid, p_user uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  me AS (
    SELECT om.role FROM org
    JOIN app.org_members om ON om.organization_id = org.id AND om.user_id = p_user AND om.deactivated_at IS NULL
  ),
  s AS (
    SELECT k.id, k.owner_user_id, k.scope, k.scope_unit_id, k.state, u.path AS unit_path, u.created_by AS unit_creator
    FROM org
    JOIN app.skills k ON k.organization_id = org.id AND k.id = p_skill
    LEFT JOIN app.org_units u ON u.organization_id = k.organization_id AND u.id = k.scope_unit_id
  ),
  mem AS (
    SELECT um.unit_id, um.role, ou.kind, ou.path FROM org
    JOIN app.unit_memberships um ON um.organization_id = org.id AND um.user_id = p_user
    JOIN app.org_units ou ON ou.organization_id = um.organization_id AND ou.id = um.unit_id
  ),
  shared AS (
    SELECT max(CASE sh.access WHEN 'edit' THEN 2 ELSE 1 END) AS level
    FROM s JOIN app.skill_shares sh ON sh.organization_id = (SELECT org.id FROM org) AND sh.skill_id = s.id
    WHERE sh.grantee_user_id = p_user
       OR EXISTS (SELECT 1 FROM mem
                   WHERE (mem.kind <> 'project' AND sh.grantee_unit_id = ANY (mem.path))
                      OR (mem.kind = 'project' AND sh.grantee_unit_id = mem.unit_id))
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM me) OR NOT EXISTS (SELECT 1 FROM s) THEN NULL
    WHEN (SELECT s.owner_user_id FROM s) = p_user THEN 'owner'
    WHEN (SELECT s.scope FROM s) <> 'personal' AND (
      ((SELECT me.role FROM me) = 'admin' AND (SELECT s.scope FROM s) IN ('unit', 'org'))
      OR EXISTS (SELECT 1 FROM s, mem WHERE mem.role = 'lead' AND mem.unit_id = ANY (s.unit_path))
      OR EXISTS (SELECT 1 FROM s, mem
                  WHERE s.scope = 'project' AND s.unit_creator = p_user AND mem.unit_id = s.scope_unit_id)
    ) THEN 'maintainer'
    WHEN (SELECT shared.level FROM shared) = 2 THEN 'editor'
    WHEN (SELECT s.state FROM s) <> 'active' THEN NULL
    WHEN (SELECT shared.level FROM shared) = 1 THEN 'shared'
    WHEN (SELECT s.scope FROM s) = 'org' THEN 'org'
    WHEN (SELECT s.scope FROM s) = 'unit'
         AND EXISTS (SELECT 1 FROM s, mem WHERE mem.kind <> 'project' AND s.scope_unit_id = ANY (mem.path)) THEN 'unit'
    WHEN (SELECT s.scope FROM s) = 'project'
         AND app.work_project_access((SELECT s.scope_unit_id FROM s), p_user) IN ('lead', 'member', 'team') THEN 'project'
  END
$fn$;

-- Who may change a skill (D-05): personal → its owner and `edit` grantees; unit → its owner, the leads of the unit or an
-- ancestor, admins; org → its owner, admins; project → its owner, the project's creator, the leads managing it, admins.
-- Archived skills included (they are restored or deleted by a maintainer). Never NULL.
CREATE OR REPLACE FUNCTION app.skill_maintainer(p_skill uuid, p_user uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT coalesce(app.skill_access(p_skill, p_user) IN ('owner', 'maintainer', 'editor'), false)
      OR EXISTS (
        SELECT 1 FROM app.skills k
        JOIN app.org_members om ON om.organization_id = k.organization_id AND om.user_id = p_user
                               AND om.deactivated_at IS NULL AND om.role = 'admin'
        WHERE k.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
          AND k.id = p_skill AND k.scope = 'project')
$fn$;

-- The test the child tables' policies apply to their skill (by `p_skill`, or through `p_version`'s skill): a row of a
-- unit, org or project skill passes; a row of a personal skill passes only for the session's own `app.user_id` when it
-- reads the skill (`p_write` false) or maintains it (`p_write` true). A user-less session therefore reads no personal
-- row. Called from policies only (the app role needs EXECUTE for that); answers false for anything not found.
CREATE OR REPLACE FUNCTION app.skill_row_allowed(p_skill uuid, p_version uuid, p_write boolean)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  me AS (SELECT nullif(current_setting('app.user_id', true), '')::uuid AS id),
  k AS (
    SELECT s.id, s.scope FROM org
    JOIN app.skills s ON s.organization_id = org.id
     AND s.id = coalesce(p_skill, (SELECT v.skill_id FROM app.skill_versions v
                                    WHERE v.organization_id = org.id AND v.id = p_version))
  )
  SELECT coalesce((
    SELECT k.scope <> 'personal'
        OR CASE WHEN p_write THEN app.skill_maintainer(k.id, (SELECT me.id FROM me))
                ELSE app.skill_access(k.id, (SELECT me.id FROM me)) IS NOT NULL END
    FROM k), false)
$fn$;

-- Personal skills are private (D-06), the `personal_owner_only` shape as defence in depth under the API: RESTRICTIVE,
-- so it ANDs with tenant_isolation. A personal skill is visible only to a session whose `app.user_id` owns it (read
-- from the row itself, so a fresh INSERT … RETURNING passes) or reads it (editor, use grantee): an admin of the same
-- organization, any other member and a user-less session read 0 rows. WITH
-- CHECK: only its owner creates one (for herself), the owner keeps it (never hands it to someone else), an editor changes
-- it but never its owner, a use grantee changes nothing. FK cascades are not subject to it.
DROP POLICY IF EXISTS skills_personal_private ON app.skills;
CREATE POLICY skills_personal_private ON app.skills AS RESTRICTIVE FOR ALL
  USING (scope <> 'personal'
         OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR app.skill_access(id, nullif(current_setting('app.user_id', true), '')::uuid) IS NOT NULL)
  WITH CHECK (scope <> 'personal'
         OR CASE app.skill_access(id, nullif(current_setting('app.user_id', true), '')::uuid)
              WHEN 'owner' THEN owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid
              WHEN 'editor' THEN coalesce(app.skill_access(id, owner_user_id) = 'owner', false)
              WHEN 'shared' THEN false
              ELSE coalesce(owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid, false)
            END);
-- The rows hanging from a skill follow it (RESTRICTIVE, through `app.skill_row_allowed`, so no policy recursion):
-- whoever does not read a personal skill reads none of its versions, files, shares, installs, reviews or uses. Versions,
-- files, shares and reviews of a personal skill are written only by its maintainers; installs and uses by its readers
-- (a grantee installs it and records her own use). Deleting a share or an install is the API's decision.
DROP POLICY IF EXISTS skill_versions_skill_private ON app.skill_versions;
CREATE POLICY skill_versions_skill_private ON app.skill_versions AS RESTRICTIVE FOR ALL
  USING (app.skill_row_allowed(skill_id, NULL, false))
  WITH CHECK (app.skill_row_allowed(skill_id, NULL, true));
DROP POLICY IF EXISTS skill_files_skill_private ON app.skill_files;
CREATE POLICY skill_files_skill_private ON app.skill_files AS RESTRICTIVE FOR ALL
  USING (app.skill_row_allowed(NULL, version_id, false))
  WITH CHECK (app.skill_row_allowed(NULL, version_id, true));
DROP POLICY IF EXISTS skill_shares_skill_private ON app.skill_shares;
CREATE POLICY skill_shares_skill_private ON app.skill_shares AS RESTRICTIVE FOR ALL
  USING (app.skill_row_allowed(skill_id, NULL, false))
  WITH CHECK (app.skill_row_allowed(skill_id, NULL, true));
DROP POLICY IF EXISTS skill_reviews_skill_private ON app.skill_reviews;
CREATE POLICY skill_reviews_skill_private ON app.skill_reviews AS RESTRICTIVE FOR ALL
  USING (app.skill_row_allowed(skill_id, NULL, false))
  WITH CHECK (app.skill_row_allowed(skill_id, NULL, true));
DROP POLICY IF EXISTS skill_installs_skill_private ON app.skill_installs;
CREATE POLICY skill_installs_skill_private ON app.skill_installs AS RESTRICTIVE FOR ALL
  USING (app.skill_row_allowed(skill_id, NULL, false))
  WITH CHECK (app.skill_row_allowed(skill_id, NULL, false));
DROP POLICY IF EXISTS skill_uses_skill_private ON app.skill_uses;
CREATE POLICY skill_uses_skill_private ON app.skill_uses AS RESTRICTIVE FOR ALL
  USING (app.skill_row_allowed(skill_id, NULL, false))
  WITH CHECK (app.skill_row_allowed(skill_id, NULL, false));

-- A share offer is its recipient's, and visible to the skill's maintainers who sent it (D-15, D-38).
DROP POLICY IF EXISTS skill_share_offers_recipient ON app.skill_share_offers;
CREATE POLICY skill_share_offers_recipient ON app.skill_share_offers AS RESTRICTIVE FOR ALL
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR app.skill_maintainer(skill_id, nullif(current_setting('app.user_id', true), '')::uuid))
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid
         OR app.skill_maintainer(skill_id, nullif(current_setting('app.user_id', true), '')::uuid));

-- Agent drafts, working copies and their files, imports with their items and files are their owner's alone (D-38, D-59):
-- the 07.26 owner pair, `<t>_owner_only` (PERMISSIVE, tenant AND owner, so ORing it with `tenant_isolation` never
-- widens it) and `<t>_owner_restrict` (RESTRICTIVE, ANDs the owner onto every permissive policy). Another member, an
-- admin of the same organization and a user-less session read 0 rows and write none. Jobs that touch these rows open
-- their tenant transaction as the row's owner (no `withPersonalOwner` site is added); the sweeps below are SECURITY
-- DEFINER. FK cascades are not subject to them.
DROP POLICY IF EXISTS skill_drafts_owner_only ON app.skill_drafts;
CREATE POLICY skill_drafts_owner_only ON app.skill_drafts AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_drafts_owner_restrict ON app.skill_drafts;
CREATE POLICY skill_drafts_owner_restrict ON app.skill_drafts AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_working_copies_owner_only ON app.skill_working_copies;
CREATE POLICY skill_working_copies_owner_only ON app.skill_working_copies AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_working_copies_owner_restrict ON app.skill_working_copies;
CREATE POLICY skill_working_copies_owner_restrict ON app.skill_working_copies AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_working_files_owner_only ON app.skill_working_files;
CREATE POLICY skill_working_files_owner_only ON app.skill_working_files AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_working_files_owner_restrict ON app.skill_working_files;
CREATE POLICY skill_working_files_owner_restrict ON app.skill_working_files AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_imports_owner_only ON app.skill_imports;
CREATE POLICY skill_imports_owner_only ON app.skill_imports AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_imports_owner_restrict ON app.skill_imports;
CREATE POLICY skill_imports_owner_restrict ON app.skill_imports AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_import_items_owner_only ON app.skill_import_items;
CREATE POLICY skill_import_items_owner_only ON app.skill_import_items AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_import_items_owner_restrict ON app.skill_import_items;
CREATE POLICY skill_import_items_owner_restrict ON app.skill_import_items AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_import_files_owner_only ON app.skill_import_files;
CREATE POLICY skill_import_files_owner_only ON app.skill_import_files AS PERMISSIVE FOR ALL
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS skill_import_files_owner_restrict ON app.skill_import_files;
CREATE POLICY skill_import_files_owner_restrict ON app.skill_import_files AS RESTRICTIVE FOR ALL
  USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);


-- The one resolver behind `app.effective_skills` and `app.agent_effective_skills` (D-07, D-08, D-20, D-22), for a person
-- (`p_user`, an active member) or a live team bot (`p_agent`). Candidates: the organization's rules; the rules of every
-- unit on the path of the person's non-project memberships (ADR-0047 D-14) or of the bot's unit; the rule of
-- `p_project_unit` (a person's Work Zone session only); the subject's own installs. Active skills only; rules and a
-- bot's installs never load a personal skill; a person's own install counts while she still reads the skill. The
-- version is the install's pin, else its channel's pointer (candidate falls back to stable); no version, no row. One row
-- per skill (its strongest install), at most 15 mandatory skills (the oldest rules first, D-08), then per name: mandatory
-- beats installed, a deeper unit beats a shallower one and the company, then the newer install; the losers are answered
-- with `hidden_by` = the winner. Not granted to the app role: only the two wrappers call it. Phase 07.45 replaces it in
-- the guarded "07.45 Built-in skill packs" block at the end of this file (a catalog row loses first, D-34, WR-03).
CREATE OR REPLACE FUNCTION app.skill_effective_rows(p_user uuid, p_agent uuid, p_project_unit uuid)
RETURNS TABLE (skill_id uuid, version_id uuid, reason text, mandatory boolean, required_unit_id uuid, hidden_by uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  subj AS (
    SELECT org.id AS org FROM org
     WHERE (p_agent IS NULL
            AND EXISTS (SELECT 1 FROM app.org_members om
                         WHERE om.organization_id = org.id AND om.user_id = p_user AND om.deactivated_at IS NULL))
        OR (p_agent IS NOT NULL
            AND EXISTS (SELECT 1 FROM app.agents a
                         WHERE a.organization_id = org.id AND a.id = p_agent AND a.scope = 'team'
                           AND a.deleted_at IS NULL))
  ),
  covered AS (
    SELECT x.unit_id FROM subj
    JOIN app.unit_memberships um ON p_agent IS NULL AND um.organization_id = subj.org AND um.user_id = p_user
    JOIN app.org_units ou ON ou.organization_id = um.organization_id AND ou.id = um.unit_id AND ou.kind <> 'project'
    CROSS JOIN LATERAL unnest(ou.path) AS x(unit_id)
    UNION
    SELECT x.unit_id FROM subj
    JOIN app.agents a ON p_agent IS NOT NULL AND a.organization_id = subj.org AND a.id = p_agent
    JOIN app.org_units ou ON ou.organization_id = a.organization_id AND ou.id = a.unit_id
    CROSS JOIN LATERAL unnest(ou.path) AS x(unit_id)
  ),
  cand AS (
    SELECT i.id AS install_id, i.skill_id, i.subject, i.subject_id, i.channel, i.pinned_version_id, i.mandatory,
           i.created_at
    FROM subj JOIN app.skill_installs i ON i.organization_id = subj.org
    WHERE i.subject = 'org'
       OR (i.subject = 'unit' AND i.subject_id IN (SELECT c.unit_id FROM covered c))
       OR (i.subject = 'project' AND p_agent IS NULL AND i.subject_id = p_project_unit)
       OR (i.subject = 'user' AND p_agent IS NULL AND i.subject_id = p_user)
       OR (i.subject = 'agent' AND i.subject_id = p_agent)
  ),
  resolved AS (
    SELECT c.install_id, c.skill_id, c.mandatory, c.created_at, s.name, v.id AS vid,
           CASE c.subject WHEN 'org' THEN 'mandatory_org' WHEN 'unit' THEN 'mandatory_unit'
                          WHEN 'project' THEN 'mandatory_project' ELSE 'installed' END AS why,
           CASE WHEN c.subject IN ('unit', 'project') THEN c.subject_id END AS unit_id,
           coalesce((SELECT cardinality(ou.path) FROM app.org_units ou
                      WHERE c.subject IN ('unit', 'project')
                        AND ou.organization_id = s.organization_id AND ou.id = c.subject_id
                        AND (c.subject = 'unit') = (ou.kind <> 'project')), 0) AS depth
    FROM cand c
    JOIN app.skills s ON s.organization_id = (SELECT subj.org FROM subj) AND s.id = c.skill_id AND s.state = 'active'
    JOIN app.skill_versions v ON v.organization_id = s.organization_id AND v.skill_id = s.id
     AND v.id = CASE WHEN c.pinned_version_id IS NOT NULL THEN c.pinned_version_id
                     WHEN c.channel = 'candidate' THEN coalesce(s.candidate_version_id, s.stable_version_id)
                     ELSE s.stable_version_id END
    WHERE CASE WHEN c.subject = 'user' THEN app.skill_access(s.id, p_user) IS NOT NULL
               ELSE s.scope <> 'personal' END
  ),
  per_skill AS (
    SELECT DISTINCT ON (r.skill_id) r.* FROM resolved r
    ORDER BY r.skill_id, r.mandatory DESC, r.depth DESC, r.created_at DESC, r.install_id DESC
  ),
  capped AS (
    SELECT p.* FROM per_skill p
    WHERE NOT p.mandatory
       OR p.install_id IN (SELECT m.install_id FROM per_skill m WHERE m.mandatory
                            ORDER BY m.created_at, m.install_id LIMIT 15)
  ),
  ranked AS (
    SELECT c.*, first_value(c.skill_id) OVER w AS winner, row_number() OVER w AS rk
    FROM capped c
    WINDOW w AS (PARTITION BY c.name ORDER BY c.mandatory DESC, c.depth DESC, c.created_at DESC, c.skill_id DESC)
  )
  SELECT r.skill_id, r.vid, r.why, r.mandatory, r.unit_id, CASE WHEN r.rk > 1 THEN r.winner END
  FROM ranked r
$fn$;

-- A person's effective skills (D-07): with `p_project_unit`, inside that project's Work Zone session.
CREATE OR REPLACE FUNCTION app.effective_skills(p_user uuid, p_project_unit uuid DEFAULT NULL)
RETURNS TABLE (skill_id uuid, version_id uuid, reason text, mandatory boolean, required_unit_id uuid, hidden_by uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT e.skill_id, e.version_id, e.reason, e.mandatory, e.required_unit_id, e.hidden_by
    FROM app.skill_effective_rows(p_user, NULL, p_project_unit) e
   WHERE p_user IS NOT NULL
$fn$;

-- A team bot's effective skills (D-22): the organization's rules, its unit's (and ancestors') rules, the skills
-- installed on it. A personal agent answers nothing here: it gets its owner's set through `app.effective_skills`.
CREATE OR REPLACE FUNCTION app.agent_effective_skills(p_agent uuid)
RETURNS TABLE (skill_id uuid, version_id uuid, reason text, mandatory boolean, required_unit_id uuid, hidden_by uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT e.skill_id, e.version_id, e.reason, e.mandatory, e.required_unit_id, e.hidden_by
    FROM app.skill_effective_rows(NULL, p_agent, NULL) e
   WHERE p_agent IS NOT NULL
$fn$;

-- The audience rule (D-21, RESEARCH Q8): of `p_skills`, the active ones of the caller's organization a turn may list,
-- read or invoke. An unbounded audience (a public channel, a unit or org grant) keeps company skills only; otherwise a
-- skill is kept when every one of `p_users` reads it (`app.skill_access` not null); an empty audience keeps nothing.
CREATE OR REPLACE FUNCTION app.skills_for_audience(p_skills uuid[], p_users uuid[], p_unbounded boolean)
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT s.id FROM app.skills s
   WHERE s.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND s.id = ANY (p_skills)
     AND s.state = 'active'
     AND CASE WHEN coalesce(p_unbounded, false) THEN s.scope = 'org'
              ELSE coalesce(cardinality(p_users), 0) > 0
                   AND NOT EXISTS (SELECT 1 FROM unnest(p_users) AS u(id)
                                    WHERE app.skill_access(s.id, u.id) IS NULL)
         END
$fn$;

-- Whether a rule on (`p_kind`, `p_unit`) covers a person: `org` everyone; `unit` a non-project membership whose path
-- holds the unit; `project` the project's audience (lead, member or team). Any other kind covers nobody. Membership
-- of the organization is the caller's concern. Not granted to the app role: only `app.skill_rule_impact` calls it.
CREATE OR REPLACE FUNCTION app.skill_rule_covers(p_kind text, p_unit uuid, p_user uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE p_kind
    WHEN 'org' THEN p_unit IS NULL
    WHEN 'unit' THEN EXISTS (
      SELECT 1 FROM app.unit_memberships um
      JOIN app.org_units ou ON ou.organization_id = um.organization_id AND ou.id = um.unit_id AND ou.kind <> 'project'
      WHERE um.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND um.user_id = p_user AND p_unit = ANY (ou.path))
    WHEN 'project' THEN coalesce(app.work_project_access(p_unit, p_user) IN ('lead', 'member', 'team'), false)
    ELSE false
  END
$fn$;

-- What a new required rule would change (UI-SPEC § 2.6): the active members of the caller's organization the target
-- (`org` with a null unit, `unit`, `project`) covers and no existing rule of the same skill covers yet. A skill of
-- another organization (or none) answers 0.
CREATE OR REPLACE FUNCTION app.skill_rule_impact(p_skill uuid, p_target_kind text, p_unit uuid)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id)
  SELECT count(*)::integer
    FROM org JOIN app.org_members om ON om.organization_id = org.id AND om.deactivated_at IS NULL
   WHERE EXISTS (SELECT 1 FROM app.skills k WHERE k.organization_id = org.id AND k.id = p_skill)
     AND app.skill_rule_covers(p_target_kind, p_unit, om.user_id)
     AND NOT EXISTS (
       SELECT 1 FROM app.skill_installs i
        WHERE i.organization_id = org.id AND i.skill_id = p_skill AND i.mandatory
          AND app.skill_rule_covers(i.subject, i.subject_id, om.user_id))
$fn$;

-- A review's files for its deciders (D-27, D-28): the reviewed version's files, only while the review is `pending` and
-- only in the caller's organization. Called only after the resolver allowed the viewer to decide (§ 0 rec. 13): the
-- deciders never read the author's personal rows through their own identity.
CREATE OR REPLACE FUNCTION app.skill_review_files(p_review uuid)
RETURNS TABLE (path text, kind text, "text" text, object_key text, bytes integer, sha256 text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT f.path, f.kind, f.text, f.object_key, f.bytes, f.sha256
    FROM app.skill_reviews r
    JOIN app.skill_files f ON f.organization_id = r.organization_id AND f.version_id = r.version_id
   WHERE r.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND r.id = p_review AND r.status = 'pending'
   ORDER BY f.path
$fn$;

-- The skills sweep (D-46, CD-3), in the caller's organization only (the job runs a user-less tenant transaction; the
-- owner-only policies hide these rows from it): a pending agent draft past its expiry becomes `expired`, an upload,
-- parse or preview past its expiry becomes `expired`. Returns ids only (kind, row, owner) so the caller cleans each in
-- the owner's own transaction; an expired import that still holds its raw object or items is answered again until that
-- cleanup finished. At most 500 rows of each kind per call, oldest expiry first, rows another sweep holds skipped. A null
-- `p_now` is the database's clock.
CREATE OR REPLACE FUNCTION app.skill_expire_staged(p_now timestamptz DEFAULT NULL)
RETURNS TABLE (kind text, id uuid, owner_user_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  drafts AS (
    UPDATE app.skill_drafts d SET state = 'expired', decided_at = coalesce(p_now, now())
     WHERE d.id IN (SELECT x.id FROM app.skill_drafts x
                     WHERE x.organization_id = (SELECT org.id FROM org) AND x.state = 'pending'
                       AND x.expires_at <= coalesce(p_now, now())
                     ORDER BY x.expires_at, x.id
                     LIMIT 500
                     FOR UPDATE OF x SKIP LOCKED)
    RETURNING 'draft'::text AS kind, d.id, d.owner_user_id),
  imports AS (
    UPDATE app.skill_imports i SET status = 'expired'
     WHERE i.id IN (SELECT x.id FROM app.skill_imports x
                     WHERE x.organization_id = (SELECT org.id FROM org)
                       AND x.status IN ('uploading', 'parsing', 'ready')
                       AND x.expires_at <= coalesce(p_now, now())
                     ORDER BY x.expires_at, x.id
                     LIMIT 500
                     FOR UPDATE OF x SKIP LOCKED)
    RETURNING 'import'::text AS kind, i.id, i.owner_user_id),
  unfinished AS (
    SELECT 'import'::text AS kind, i.id, i.owner_user_id FROM app.skill_imports i
     WHERE i.organization_id = (SELECT org.id FROM org) AND i.status = 'expired'
       AND (i.raw_object_key IS NOT NULL
            OR EXISTS (SELECT 1 FROM app.skill_import_items it
                        WHERE it.organization_id = i.organization_id AND it.import_id = i.id))
     ORDER BY i.expires_at, i.id
     LIMIT 500)
  SELECT d.kind, d.id, d.owner_user_id FROM drafts d
  UNION
  SELECT n.kind, n.id, n.owner_user_id FROM imports n
  UNION
  SELECT u.kind, u.id, u.owner_user_id FROM unfinished u
$fn$;

-- The review expiry (D-27, 14 days), in the caller's organization only: a pending review past its expiry becomes
-- `expired`. Returns the review, its skill and its requester (ids only) for the audit, notice and frame written in the
-- requester's transaction. At most 500 per call, oldest first, rows another call holds skipped; a second call returns
-- nothing.
CREATE OR REPLACE FUNCTION app.expire_skill_reviews(p_now timestamptz DEFAULT NULL)
RETURNS TABLE (id uuid, skill_id uuid, requested_by uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH due AS (
    SELECT r.id FROM app.skill_reviews r
     WHERE r.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
       AND r.status = 'pending' AND r.expires_at <= coalesce(p_now, now())
     ORDER BY r.expires_at, r.id
     LIMIT 500
     FOR UPDATE SKIP LOCKED)
  UPDATE app.skill_reviews r
     SET status = 'expired', decided_at = coalesce(p_now, now())
    FROM due
   WHERE r.id = due.id
  RETURNING r.id, r.skill_id, r.requested_by
$fn$;

-- The object sweep's guard (D-46): of `p_keys`, the ones a row of the caller's organization still references (a version
-- file, a working file, an import file, an import's raw upload, a Work Zone bundle). Only the others may be removed.
CREATE OR REPLACE FUNCTION app.skill_object_live(p_keys text[])
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id)
  SELECT DISTINCT k.key FROM org, unnest(p_keys) AS k(key)
   WHERE EXISTS (SELECT 1 FROM app.skill_files f WHERE f.organization_id = org.id AND f.object_key = k.key)
      OR EXISTS (SELECT 1 FROM app.skill_working_files w WHERE w.organization_id = org.id AND w.object_key = k.key)
      OR EXISTS (SELECT 1 FROM app.skill_import_files f WHERE f.organization_id = org.id AND f.object_key = k.key)
      OR EXISTS (SELECT 1 FROM app.skill_imports i WHERE i.organization_id = org.id AND i.raw_object_key = k.key)
      OR EXISTS (SELECT 1 FROM app.skill_bundles b WHERE b.organization_id = org.id AND b.object_key = k.key)
$fn$;

REVOKE ALL ON FUNCTION app.skill_access(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skill_access(uuid, uuid) TO ocw_app;
REVOKE ALL ON FUNCTION app.skill_maintainer(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skill_maintainer(uuid, uuid) TO ocw_app;
REVOKE ALL ON FUNCTION app.skill_row_allowed(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skill_row_allowed(uuid, uuid, boolean) TO ocw_app;
REVOKE ALL ON FUNCTION app.skill_effective_rows(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.effective_skills(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.effective_skills(uuid, uuid) TO ocw_app;
REVOKE ALL ON FUNCTION app.agent_effective_skills(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.agent_effective_skills(uuid) TO ocw_app;
REVOKE ALL ON FUNCTION app.skills_for_audience(uuid[], uuid[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skills_for_audience(uuid[], uuid[], boolean) TO ocw_app;
REVOKE ALL ON FUNCTION app.skill_rule_covers(text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.skill_rule_impact(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skill_rule_impact(uuid, text, uuid) TO ocw_app;
REVOKE ALL ON FUNCTION app.skill_review_files(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skill_review_files(uuid) TO ocw_app;
REVOKE ALL ON FUNCTION app.skill_expire_staged(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skill_expire_staged(timestamptz) TO ocw_app;
REVOKE ALL ON FUNCTION app.expire_skill_reviews(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expire_skill_reviews(timestamptz) TO ocw_app;
REVOKE ALL ON FUNCTION app.skill_object_live(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skill_object_live(text[]) TO ocw_app;

-- 07.27-12 (D-18, D-36; T-0727-12-I3): who a `skill_offer.fanout` job acts as. The job carries ids only (organization,
-- share) and runs user-less, where the personal-skill policies hide the share and its skill. This answers the shared
-- skill's owner (the person who always reads it) so the job opens the owner's own transaction; it answers one id and
-- nothing else, NULL without a tenant, for another organization's share or for a share that is gone.
CREATE OR REPLACE FUNCTION app.skill_share_actor(p_share uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT k.owner_user_id
    FROM app.skill_shares sh
    JOIN app.skills k ON k.organization_id = sh.organization_id AND k.id = sh.skill_id
   WHERE sh.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND sh.id = p_share
$fn$;
REVOKE ALL ON FUNCTION app.skill_share_actor(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.skill_share_actor(uuid) TO ocw_app;

-- Unified search (07.28). Tenant isolation above covers every table. Personal memory and saved files keep
-- their owner's RLS even after extraction or embedding, including in admin and user-less transactions.
REVOKE TRUNCATE ON app.web_page_cache, app.web_sources, app.web_provider_stats, app.web_research_settings,
  app.web_eval_runs, app.search_documents, app.search_chunks, app.research_runs, app.research_subquestions,
  app.research_notes FROM ocw_app;

DROP POLICY IF EXISTS search_documents_owner_only ON app.search_documents;
CREATE POLICY search_documents_owner_only ON app.search_documents AS RESTRICTIVE FOR ALL
  USING (owner_user_id IS NULL OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id IS NULL OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS search_chunks_owner_only ON app.search_chunks;
CREATE POLICY search_chunks_owner_only ON app.search_chunks AS RESTRICTIVE FOR ALL
  USING (owner_user_id IS NULL OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_user_id IS NULL OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- A job can finish after a source changes. Lock and recheck the live parent under the writer's RLS.
-- A ready upload is eligible only once sent on a live chat message in the same conversation.
CREATE OR REPLACE FUNCTION app.search_document_source() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = app, pg_temp AS $fn$
BEGIN
  IF NEW.saved_file_id IS NOT NULL THEN
    PERFORM 1 FROM app.saved_files f
     WHERE f.organization_id = NEW.organization_id AND f.id = NEW.saved_file_id
       AND f.owner_user_id = NEW.owner_user_id AND f.version = NEW.source_version FOR SHARE;
  ELSIF NEW.attachment_id IS NOT NULL THEN
    PERFORM 1 FROM app.attachments a
      JOIN app.messages m ON m.organization_id = a.organization_id AND m.id = a.message_id
                         AND m.conversation_id = a.conversation_id
      JOIN app.conversations c ON c.organization_id = m.organization_id AND c.id = m.conversation_id
     WHERE a.organization_id = NEW.organization_id AND a.id = NEW.attachment_id
       AND a.conversation_id = NEW.conversation_id AND NEW.source_version = 1 AND a.work_prompt_id IS NULL
       AND a.status = 'ready' AND a.deleted_at IS NULL AND a.purged_at IS NULL
       AND m.deleted_at IS NULL AND m.status IN ('sent', 'completed') AND c.kind <> 'work_session'
     FOR SHARE OF a, m, c;
  ELSE
    PERFORM 1 FROM app.board_cards b
      JOIN app.messages m ON m.organization_id = b.organization_id AND m.id = b.message_id
                         AND m.conversation_id = b.conversation_id
      JOIN app.conversations c ON c.organization_id = m.organization_id AND c.id = m.conversation_id
     WHERE b.organization_id = NEW.organization_id AND b.message_id = NEW.card_message_id
       AND b.conversation_id = NEW.conversation_id AND b.version = NEW.source_version
       AND m.deleted_at IS NULL AND m.status IN ('sent', 'completed') AND c.kind <> 'work_session'
     FOR SHARE OF b, m, c;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'search document source unavailable' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.search_document_source() FROM PUBLIC;
CREATE OR REPLACE TRIGGER search_document_source AFTER INSERT OR UPDATE ON app.search_documents
  FOR EACH ROW EXECUTE FUNCTION app.search_document_source();

-- Composite FKs bind the tenant and the non-null source keys. A nullable owner or conversation in an FK
-- would bypass the check when NULL. Compare these to the actual parent under the writer's own RLS, and
-- lock against concurrent changes of that parent until this insert commits.
CREATE OR REPLACE FUNCTION app.search_chunk_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = app, pg_temp AS $fn$
DECLARE
  owner uuid;
  conversation uuid;
BEGIN
  IF NEW.document_id IS NOT NULL THEN
    SELECT d.owner_user_id, d.conversation_id INTO owner, conversation FROM app.search_documents d
     WHERE d.organization_id = NEW.organization_id AND d.id = NEW.document_id
       AND d.source_version = NEW.source_version FOR SHARE;
  ELSIF NEW.memory_file_id IS NOT NULL THEN
    SELECT f.personal_owner_user_id INTO owner FROM app.memory_files f
      JOIN app.memory_scopes s ON s.organization_id = f.organization_id AND s.id = f.scope_id
                              AND s.personal_owner_user_id IS NOT DISTINCT FROM f.personal_owner_user_id
     WHERE f.organization_id = NEW.organization_id AND f.id = NEW.memory_file_id
       AND f.scope_id = NEW.memory_scope_id AND f.deleted_at IS NULL AND f.version = NEW.source_version
     FOR SHARE OF f, s;
  ELSE
    SELECT m.conversation_id INTO conversation FROM app.messages m
      JOIN app.conversations c ON c.organization_id = m.organization_id AND c.id = m.conversation_id
     WHERE m.organization_id = NEW.organization_id AND m.id = NEW.message_id AND c.kind <> 'work_session'
       AND m.deleted_at IS NULL AND m.body <> '' AND m.status IN ('sent', 'completed')
     FOR SHARE OF m, c;
    -- A concurrent edit can commit while FOR SHARE waits. Its revision is a different row, so
    -- read it in a fresh statement after locking the message, outside the locking query's snapshot.
    IF FOUND THEN
      PERFORM 1 WHERE NEW.source_version = 1 + coalesce((
        SELECT max(v.version) FROM app.message_versions v
         WHERE v.organization_id = NEW.organization_id AND v.message_id = NEW.message_id
      ), 0);
    END IF;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'search chunk source unavailable' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.owner_user_id IS DISTINCT FROM owner OR NEW.conversation_id IS DISTINCT FROM conversation THEN
    RAISE EXCEPTION 'search chunk scope mismatch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.search_chunk_scope() FROM PUBLIC;
CREATE OR REPLACE TRIGGER search_chunk_scope AFTER INSERT OR UPDATE ON app.search_chunks
  FOR EACH ROW EXECUTE FUNCTION app.search_chunk_scope();

-- Forget indexed text in the editing transaction, even on system edits without a user. Hard deletes
-- cascade via the FKs. Tombstoning a message also hides its card and sent files.
CREATE OR REPLACE FUNCTION app.search_forget_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
BEGIN
  IF TG_TABLE_NAME = 'messages' THEN
    DELETE FROM app.search_chunks WHERE organization_id = OLD.organization_id AND message_id = OLD.id;
    IF NEW.deleted_at IS NOT NULL OR NEW.status NOT IN ('sent', 'completed') THEN
      DELETE FROM app.search_documents WHERE organization_id = OLD.organization_id AND card_message_id = OLD.id;
      DELETE FROM app.search_documents d USING app.attachments a
       WHERE d.organization_id = OLD.organization_id AND d.attachment_id = a.id
         AND a.organization_id = OLD.organization_id AND a.message_id = OLD.id;
    END IF;
  ELSIF TG_TABLE_NAME = 'memory_files' THEN
    DELETE FROM app.search_chunks WHERE organization_id = OLD.organization_id AND memory_file_id = OLD.id;
  ELSIF TG_TABLE_NAME = 'attachments' THEN
    DELETE FROM app.search_documents WHERE organization_id = OLD.organization_id AND attachment_id = OLD.id;
  ELSIF TG_TABLE_NAME = 'board_cards' THEN
    DELETE FROM app.search_documents WHERE organization_id = OLD.organization_id AND card_message_id = OLD.message_id;
  ELSIF TG_TABLE_NAME = 'saved_files' THEN
    DELETE FROM app.search_documents WHERE organization_id = OLD.organization_id AND saved_file_id = OLD.id;
  ELSIF TG_TABLE_NAME = 'search_documents' THEN
    DELETE FROM app.search_chunks WHERE organization_id = OLD.organization_id AND document_id = OLD.id;
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.search_forget_source() FROM PUBLIC;
CREATE OR REPLACE TRIGGER search_forget_source AFTER UPDATE OF body, deleted_at, status ON app.messages
  FOR EACH ROW WHEN (OLD.body IS DISTINCT FROM NEW.body OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
                     OR OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION app.search_forget_source();
CREATE OR REPLACE TRIGGER search_forget_source AFTER UPDATE OF content, deleted_at, path, version ON app.memory_files
  FOR EACH ROW WHEN ((OLD.content, OLD.deleted_at, OLD.path, OLD.version)
                     IS DISTINCT FROM (NEW.content, NEW.deleted_at, NEW.path, NEW.version))
  EXECUTE FUNCTION app.search_forget_source();
CREATE OR REPLACE TRIGGER search_forget_source
  AFTER UPDATE OF status, message_id, deleted_at, purged_at, filename ON app.attachments
  FOR EACH ROW WHEN ((OLD.status, OLD.message_id, OLD.deleted_at, OLD.purged_at, OLD.filename)
                     IS DISTINCT FROM (NEW.status, NEW.message_id, NEW.deleted_at, NEW.purged_at, NEW.filename))
  EXECUTE FUNCTION app.search_forget_source();
CREATE OR REPLACE TRIGGER search_forget_source AFTER UPDATE OF title, description, fields, version ON app.board_cards
  FOR EACH ROW WHEN ((OLD.title, OLD.description, OLD.fields, OLD.version)
                     IS DISTINCT FROM (NEW.title, NEW.description, NEW.fields, NEW.version))
  EXECUTE FUNCTION app.search_forget_source();
CREATE OR REPLACE TRIGGER search_forget_source AFTER UPDATE OF version, name ON app.saved_files
  FOR EACH ROW WHEN (OLD.version IS DISTINCT FROM NEW.version OR OLD.name IS DISTINCT FROM NEW.name)
  EXECUTE FUNCTION app.search_forget_source();
CREATE OR REPLACE TRIGGER search_forget_source
  AFTER UPDATE OF title, body, source_version, attachment_id, saved_file_id, card_message_id, owner_user_id, conversation_id
  ON app.search_documents FOR EACH ROW
  WHEN ((OLD.title, OLD.body, OLD.source_version, OLD.attachment_id, OLD.saved_file_id, OLD.card_message_id,
         OLD.owner_user_id, OLD.conversation_id)
        IS DISTINCT FROM
        (NEW.title, NEW.body, NEW.source_version, NEW.attachment_id, NEW.saved_file_id, NEW.card_message_id,
         NEW.owner_user_id, NEW.conversation_id))
  EXECUTE FUNCTION app.search_forget_source();

-- The global tick has neither a tenant nor a user. It only gets a count and can delete expired pages only.
CREATE OR REPLACE FUNCTION app.purge_web_cache(p_limit int) RETURNS int
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
  WITH due AS (
    SELECT c.organization_id, c.url_hash FROM app.web_page_cache c
     WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
       AND nullif(current_setting('app.user_id', true), '') IS NULL
       AND c.expires_at <= now()
     ORDER BY c.expires_at, c.organization_id, c.url_hash
     LIMIT least(greatest(p_limit, 0), 1000) FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM app.web_page_cache c USING due d
     WHERE c.organization_id = d.organization_id AND c.url_hash = d.url_hash RETURNING 1
  )
  SELECT count(*)::int FROM removed
$fn$;
REVOKE ALL ON FUNCTION app.purge_web_cache(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_web_cache(int) TO ocw_app;

-- One internal relation for the sweep, the cursor walk and the four aggregate counts. Only their DEFINERs
-- can call it. No stored text, embeddings or owner ids leave it. Messages and memory already have words.
-- An extracted document replaces the original key for the embedding job. An empty model means words only.
CREATE OR REPLACE FUNCTION app.search_index_state(p_org uuid, p_model text)
RETURNS TABLE (corpus text, kind text, id uuid, source_version int, words boolean, meaning_indexed boolean)
LANGUAGE sql STABLE SECURITY INVOKER AS $fn$
  WITH live_messages AS NOT MATERIALIZED (
    SELECT m.id, m.organization_id, m.conversation_id, m.body <> '' AS has_body
      FROM app.messages m
      JOIN app.conversations c ON c.organization_id = m.organization_id AND c.id = m.conversation_id
     WHERE m.organization_id = p_org AND c.kind <> 'work_session'
       AND m.deleted_at IS NULL AND m.status IN ('sent', 'completed')
  ), documents(corpus, kind, id, version, document_id) AS (
    SELECT 'files', 'attachment', a.id, 1, d.id
      FROM app.attachments a
      JOIN live_messages m ON m.organization_id = a.organization_id AND m.id = a.message_id
                          AND m.conversation_id = a.conversation_id
      LEFT JOIN app.search_documents d ON d.organization_id = a.organization_id AND d.attachment_id = a.id
                                      AND d.source_version = 1
     WHERE a.organization_id = p_org AND a.status = 'ready' AND a.work_prompt_id IS NULL
       AND a.deleted_at IS NULL AND a.purged_at IS NULL
    UNION ALL
    SELECT 'files', 'saved_file', f.id, f.version, d.id
      FROM app.saved_files f
      LEFT JOIN app.search_documents d ON d.organization_id = f.organization_id AND d.saved_file_id = f.id
                                      AND d.source_version = f.version
     WHERE f.organization_id = p_org
    UNION ALL
    SELECT 'cards', 'card', b.message_id, b.version, d.id
      FROM app.board_cards b
      JOIN live_messages m ON m.organization_id = b.organization_id AND m.id = b.message_id
                          AND m.conversation_id = b.conversation_id
      LEFT JOIN app.search_documents d ON d.organization_id = b.organization_id AND d.card_message_id = b.message_id
                                      AND d.source_version = b.version
     WHERE b.organization_id = p_org
  ), sources(corpus, kind, id, version, words) AS (
    SELECT d.corpus, CASE WHEN d.document_id IS NULL THEN d.kind ELSE 'document' END,
           coalesce(d.document_id, d.id), d.version, d.document_id IS NOT NULL
      FROM documents d
    UNION ALL
    SELECT 'messages', 'message', m.id,
           1 + coalesce((SELECT max(v.version) FROM app.message_versions v
                          WHERE v.organization_id = m.organization_id AND v.message_id = m.id), 0), true
      FROM live_messages m WHERE m.has_body
    UNION ALL
    SELECT 'memory', 'memory_file', f.id, f.version, true
      FROM app.memory_files f
      JOIN app.memory_scopes s ON s.organization_id = f.organization_id AND s.id = f.scope_id
                              AND s.personal_owner_user_id IS NOT DISTINCT FROM f.personal_owner_user_id
     WHERE f.organization_id = p_org AND f.deleted_at IS NULL
  )
  SELECT s.corpus, s.kind, s.id, s.version, s.words,
         s.words AND nullif(p_model, '') IS NOT NULL AND EXISTS (
           SELECT 1 FROM app.search_chunks c
            WHERE c.organization_id = p_org AND c.source_kind = s.kind
              AND coalesce(c.message_id, c.document_id, c.memory_file_id) = s.id
              AND c.model_id = p_model AND c.source_version = s.version)
    FROM sources s
$fn$;
REVOKE ALL ON FUNCTION app.search_index_state(uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.search_index_counts(p_org uuid, p_model text)
RETURNS TABLE (corpus text, words int, meaning_indexed int, total int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
  SELECT c.corpus, count(*) FILTER (WHERE s.words)::int, count(*) FILTER (WHERE s.meaning_indexed)::int,
         count(s.id)::int
    FROM (VALUES ('messages'), ('cards'), ('files'), ('memory')) c(corpus)
    LEFT JOIN app.search_index_state(p_org, p_model) s ON s.corpus = c.corpus
   WHERE p_org = nullif(current_setting('app.organization_id', true), '')::uuid
   GROUP BY c.corpus
$fn$;
REVOKE ALL ON FUNCTION app.search_index_counts(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_index_counts(uuid, text) TO ocw_app;

-- Only the tenant-less sweep can enumerate organizations, and only those with work remaining.
CREATE OR REPLACE FUNCTION app.search_pending_orgs(p_model text, p_limit int)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
  SELECT o.id FROM auth.organization o
   WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
     AND nullif(current_setting('app.user_id', true), '') IS NULL
     AND EXISTS (SELECT 1 FROM app.search_index_state(o.id, p_model) s
                  WHERE NOT s.words OR (nullif(p_model, '') IS NOT NULL AND NOT s.meaning_indexed))
   ORDER BY o.id LIMIT least(greatest(p_limit, 0), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.search_pending_orgs(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_pending_orgs(text, int) TO ocw_app;

-- The two worker lookups run in a user-less transaction for the job's tenant. A member request cannot
-- enumerate private source ids or their owners. Jobs re-enter withTenant as that owner to read any text.
CREATE OR REPLACE FUNCTION app.search_backfill_batch(p_org uuid, p_model text, p_after text, p_limit int)
RETURNS TABLE (kind text, id uuid, source_version int, cursor text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
  SELECT s.kind, s.id, s.source_version, (s.kind || ':' || s.id::text) COLLATE "C" AS cursor
    FROM app.search_index_state(p_org, p_model) s
   WHERE p_org = nullif(current_setting('app.organization_id', true), '')::uuid
     AND nullif(current_setting('app.user_id', true), '') IS NULL
     AND (NOT s.words OR (nullif(p_model, '') IS NOT NULL AND NOT s.meaning_indexed))
     AND (s.kind || ':' || s.id::text) COLLATE "C" > coalesce(p_after, '')
   ORDER BY cursor LIMIT least(greatest(p_limit, 0), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.search_backfill_batch(uuid, text, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_backfill_batch(uuid, text, text, int) TO ocw_app;

CREATE OR REPLACE FUNCTION app.search_source_owner(p_org uuid, p_kind text, p_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
  SELECT CASE p_kind
    WHEN 'saved_file' THEN (SELECT f.owner_user_id FROM app.saved_files f
                             WHERE f.organization_id = p_org AND f.id = p_id)
    WHEN 'memory_file' THEN (
      SELECT f.personal_owner_user_id FROM app.memory_files f
        JOIN app.memory_scopes s ON s.organization_id = f.organization_id AND s.id = f.scope_id
                                AND s.personal_owner_user_id = f.personal_owner_user_id
       WHERE f.organization_id = p_org AND f.id = p_id AND f.deleted_at IS NULL)
    WHEN 'document' THEN (
      SELECT f.owner_user_id FROM app.search_documents d
        JOIN app.saved_files f ON f.organization_id = d.organization_id AND f.id = d.saved_file_id
                              AND f.owner_user_id = d.owner_user_id AND f.version = d.source_version
       WHERE d.organization_id = p_org AND d.id = p_id)
  END
  WHERE p_org = nullif(current_setting('app.organization_id', true), '')::uuid
    AND nullif(current_setting('app.user_id', true), '') IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.search_source_owner(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_source_owner(uuid, text, uuid) TO ocw_app;

-- ADR-0067. Owner consent, subscriptions and child attribution are private even from user-less jobs.
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['approval_consents','connector_approval_preferences','automation_tool_consents',
    'approval_push_subscriptions','approval_subagent_turns'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS personal_owner_only ON app.%I',tbl);
    EXECUTE format(
      'CREATE POLICY personal_owner_only ON app.%I AS RESTRICTIVE FOR ALL '
      'USING (user_id = nullif(current_setting(''app.user_id'',true),'''')::uuid) '
      'WITH CHECK (user_id = nullif(current_setting(''app.user_id'',true),'''')::uuid)',tbl);
  END LOOP;
END
$$;
REVOKE UPDATE ON app.approval_consents, app.approval_subagent_turns, app.automation_tool_consents FROM ocw_app;
GRANT UPDATE (revoked_at) ON app.approval_consents TO ocw_app;

-- ADR-0067. A decision settles every original decider's alert, even after a change in membership.
-- The owning records, never the caller, determine whether it is time. An expiry job may be early,
-- duplicated, or refer to a different tenant. This function returns only the changed ids.
CREATE OR REPLACE FUNCTION app.resolve_approval_notices(p_kind text, p_id uuid)
RETURNS TABLE (notice_id uuid, user_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH ctx AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS org)
  UPDATE app.notices n
     SET state = 'done', done_at = now(), snoozed_until = NULL, updated_at = now()
    FROM ctx
   WHERE n.organization_id = ctx.org AND n.kind = 'approval.waiting' AND n.state <> 'done'
     AND n.link_kind = p_kind AND n.dedupe_key = p_kind || ':' || p_id::text
     AND ((p_kind = 'approval' AND n.link_ref_id = p_id AND EXISTS (
              SELECT 1 FROM app.approval_requests a WHERE a.organization_id = ctx.org AND a.id = p_id
               AND (a.status <> 'pending' OR a.expires_at <= now())))
       OR (p_kind = 'work_approval' AND EXISTS (
              SELECT 1 FROM app.work_approvals w WHERE w.organization_id = ctx.org AND w.id = p_id
               AND w.work_session_id = n.link_ref_id AND w.status <> 'pending')))
  RETURNING n.id, n.user_id
$fn$;
REVOKE ALL ON FUNCTION app.resolve_approval_notices(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_approval_notices(text, uuid) TO ocw_app;

-- ADR-0069. A person's queue, settings and attached ids are visible only to that person.
-- The sweep and cell callbacks have no user. Tenant isolation still applies to them.
DROP POLICY IF EXISTS bot_chat_queue_owner_backstop ON app.bot_chat_queue;
CREATE POLICY bot_chat_queue_owner_backstop ON app.bot_chat_queue AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL OR author_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL OR author_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE TRUNCATE ON app.bot_chat_queue FROM ocw_app;
DROP POLICY IF EXISTS bot_chat_settings_owner_backstop ON app.bot_chat_settings;
CREATE POLICY bot_chat_settings_owner_backstop ON app.bot_chat_settings AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL OR user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL OR user_id = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE TRUNCATE ON app.bot_chat_settings FROM ocw_app;
DROP POLICY IF EXISTS message_context_refs_owner_backstop ON app.message_context_refs;
CREATE POLICY message_context_refs_owner_backstop ON app.message_context_refs AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL OR author_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL OR author_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
REVOKE TRUNCATE ON app.message_context_refs FROM ocw_app;

-- A pre-tenant tick discovers only ids. The worker rechecks under the chat lock as the author.
-- Replaced at the end of this file where the schema knows lost turns (ADR-0156).
CREATE OR REPLACE FUNCTION app.due_bot_chat_queues(p_now timestamptz DEFAULT NULL, p_limit integer DEFAULT 200)
RETURNS TABLE (organization_id uuid, agent_id uuid, conversation_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT q.organization_id, q.agent_id, q.conversation_id
  FROM app.bot_chat_queue q
  CROSS JOIN (SELECT coalesce(p_now, now()) AS at) c
  WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
    AND nullif(current_setting('app.user_id', true), '') IS NULL
    AND q.state IN ('queued','steering')
    AND ((q.state = 'steering' AND q.steer_requested_at <= c.at - interval '2 minutes')
      OR q.created_at <= c.at - interval '24 hours'
      OR (q.state = 'queued' AND NOT EXISTS (
        SELECT 1 FROM app.agent_turns t
        WHERE t.organization_id = q.organization_id AND t.agent_id = q.agent_id
          AND t.conversation_id = q.conversation_id AND t.private_kind IS NULL
          AND t.done_at IS NULL AND t.stopped_at IS NULL
          AND t.created_at > c.at - interval '30 minutes')))
  GROUP BY q.organization_id, q.agent_id, q.conversation_id
  ORDER BY min(q.updated_at), q.conversation_id
  LIMIT least(greatest(p_limit, 1), 1000)
$fn$;
REVOKE ALL ON FUNCTION app.due_bot_chat_queues(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_bot_chat_queues(timestamptz, integer) TO ocw_app;

-- 07.30, ADR-0066. Tenant isolation AND ownership, including for organization admins.
DROP POLICY IF EXISTS saved_file_revisions_owner_only ON app.saved_file_revisions;
CREATE POLICY saved_file_revisions_owner_only ON app.saved_file_revisions AS RESTRICTIVE FOR ALL
 USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
 WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS connector_member_notes_owner_only ON app.connector_member_notes;
CREATE POLICY connector_member_notes_owner_only ON app.connector_member_notes AS RESTRICTIVE FOR ALL
 USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
 WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS tool_approval_policies_personal_owner_only ON app.tool_approval_policies;
CREATE POLICY tool_approval_policies_personal_owner_only ON app.tool_approval_policies AS RESTRICTIVE FOR ALL
 USING (scope_user_id IS NULL OR scope_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
 WITH CHECK (scope_user_id IS NULL OR scope_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS work_project_proposals_owner_only ON app.work_project_proposals;
CREATE POLICY work_project_proposals_owner_only ON app.work_project_proposals AS RESTRICTIVE FOR ALL
 USING (requested_by = nullif(current_setting('app.user_id', true), '')::uuid)
 WITH CHECK (requested_by = nullif(current_setting('app.user_id', true), '')::uuid);
DROP POLICY IF EXISTS scratch_owner_only ON app.projects;
CREATE POLICY scratch_owner_only ON app.projects AS RESTRICTIVE FOR ALL
 USING (kind <> 'scratch' OR nullif(current_setting('app.user_id', true), '') IS NULL OR created_by = nullif(current_setting('app.user_id', true), '')::uuid)
 WITH CHECK (kind <> 'scratch' OR nullif(current_setting('app.user_id', true), '') IS NULL OR created_by = nullif(current_setting('app.user_id', true), '')::uuid);

CREATE OR REPLACE FUNCTION app.purge_saved_file_revisions_of(p_user uuid)
RETURNS TABLE (id uuid, object_key text, size_bytes bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
BEGIN
  IF v_org IS NULL OR NOT EXISTS (
    SELECT 1 FROM app.org_members m
     WHERE m.organization_id = v_org AND m.user_id = p_user AND m.deactivated_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'purge_saved_files_member_active' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    DELETE FROM app.saved_file_revisions s
     WHERE s.organization_id = v_org AND s.owner_user_id = p_user
    RETURNING s.id, s.object_key, s.bytes;
END
$fn$;
REVOKE ALL ON FUNCTION app.purge_saved_file_revisions_of(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_saved_file_revisions_of(uuid) TO ocw_app;

REVOKE TRUNCATE ON app.file_renditions, app.saved_file_revisions, app.connector_member_notes,
  app.mcp_server_audiences, app.work_project_proposals, app.tool_approval_policies, app.projects FROM ocw_app;

-- The server must exist in this tenant. Deleting a target unit must never open a restricted server to everyone.
CREATE OR REPLACE FUNCTION app.mcp_target_matches(p_org uuid, p_user uuid, p_kind text, p_target uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT (p_kind='user' AND p_target=p_user) OR (p_kind='unit' AND EXISTS (
   SELECT 1 FROM app.unit_memberships um JOIN app.org_units u ON u.organization_id=um.organization_id AND u.id=um.unit_id
   WHERE um.organization_id=p_org AND um.user_id=p_user AND p_target=ANY(u.path)
 ))
$fn$;
REVOKE ALL ON FUNCTION app.mcp_target_matches(uuid,uuid,text,uuid) FROM PUBLIC;
CREATE OR REPLACE FUNCTION app.mcp_server_usable(p_server uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT EXISTS (
   SELECT 1 FROM app.mcp_servers s
   JOIN app.org_members m ON m.organization_id=s.organization_id AND m.user_id=p_user AND m.deactivated_at IS NULL
   WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.id=p_server
   AND (NOT EXISTS (SELECT 1 FROM app.mcp_server_audiences a WHERE a.organization_id=s.organization_id AND a.server_id=s.id)
     OR EXISTS (
       SELECT 1 FROM app.mcp_server_audiences a WHERE a.organization_id=s.organization_id AND a.server_id=s.id
       AND app.mcp_target_matches(s.organization_id,p_user,a.kind,a.target_id)
     ))
 )
$fn$;
-- Personal rules are private under RLS. Only deletion of the corresponding server can clean up every owner's rules.
CREATE OR REPLACE FUNCTION app.delete_personal_server_rules() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
 DELETE FROM app.tool_approval_policies WHERE organization_id=OLD.organization_id AND scope_user_id IS NOT NULL
 AND starts_with(tool_pattern,OLD.safe_name || '__');
 RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION app.delete_personal_server_rules() FROM PUBLIC;
DROP TRIGGER IF EXISTS delete_personal_server_rules ON app.mcp_servers;
CREATE TRIGGER delete_personal_server_rules AFTER DELETE ON app.mcp_servers
 FOR EACH ROW EXECUTE FUNCTION app.delete_personal_server_rules();

CREATE OR REPLACE FUNCTION app.connector_rule_people(p_server uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT count(DISTINCT p.scope_user_id)::int FROM app.tool_approval_policies p
 JOIN app.mcp_servers s ON s.id=p_server AND s.organization_id=p.organization_id
 JOIN app.org_members m ON m.organization_id=p.organization_id AND m.user_id=nullif(current_setting('app.user_id',true),'')::uuid
 WHERE p.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 AND m.role='admin' AND m.deactivated_at IS NULL AND p.scope_user_id IS NOT NULL
 AND starts_with(p.tool_pattern,s.safe_name || '__')
$fn$;
REVOKE ALL ON FUNCTION app.connector_rule_people(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.connector_rule_people(uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.personal_rule_counts() RETURNS TABLE(tool_pattern text, people int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT p.tool_pattern, count(DISTINCT p.scope_user_id)::int FROM app.tool_approval_policies p
 JOIN app.org_members m ON m.organization_id=p.organization_id AND m.user_id=nullif(current_setting('app.user_id',true),'')::uuid
 WHERE p.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 AND m.role='admin' AND m.deactivated_at IS NULL AND p.scope_user_id IS NOT NULL GROUP BY p.tool_pattern
$fn$;
REVOKE ALL ON FUNCTION app.mcp_server_usable(uuid,uuid), app.personal_rule_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_server_usable(uuid,uuid), app.personal_rule_counts() TO ocw_app;

-- ADR-0066. The daily worker discovers tenant ids only. Each eviction still uses withTenant and checks the cutoff.
CREATE OR REPLACE FUNCTION app.due_file_rendition_orgs(p_after uuid)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT DISTINCT r.organization_id FROM app.file_renditions r
  WHERE r.last_used_at < now() - interval '30 days'
    AND (p_after IS NULL OR r.organization_id > p_after)
  ORDER BY r.organization_id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.due_file_rendition_orgs(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_file_rendition_orgs(uuid) TO ocw_app;

-- ADR-0066. A reservation on a service device must count other people's private folders too.
-- Only the numerator is returned. User requests still decide device.use or work_zone.manage before displaying it.
CREATE OR REPLACE FUNCTION app.scratch_live(p_device uuid) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT count(*)::int FROM app.projects p
   WHERE p.organization_id = nullif(current_setting('app.organization_id',true),'')::uuid
     AND p.device_id = p_device AND p.kind = 'scratch' AND p.removed_at IS NULL
     AND EXISTS (SELECT 1 FROM app.org_members m WHERE m.organization_id=p.organization_id
       AND m.user_id=nullif(current_setting('app.user_id',true),'')::uuid AND m.deactivated_at IS NULL)
$fn$;

CREATE OR REPLACE FUNCTION app.due_scratch_orgs(p_after uuid)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT DISTINCT p.organization_id FROM app.projects p
   WHERE p.kind='scratch' AND p.expires_at <= now() + interval '2 days'
     AND p.scratch_removed_at IS NULL
     AND (p_after IS NULL OR p.organization_id > p_after)
   ORDER BY p.organization_id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.scratch_live(uuid), app.due_scratch_orgs(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.scratch_live(uuid), app.due_scratch_orgs(uuid) TO ocw_app;

-- ADR-0065. These are in addition to tenant_isolation. No user-less job, workspace administrator,
-- team reviewer or second personal bot inherits a person's evidence or candidate bytes.
DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['memory_growth_settings','memory_growth_runs','memory_growth_steps',
                              'memory_growth_evidence','memory_growth_suggestions','skill_growth_evaluations']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS growth_owner ON app.%I', name);
    EXECUTE format($policy$
      CREATE POLICY growth_owner ON app.%I AS RESTRICTIVE FOR ALL
      USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
      WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    $policy$, name);
  END LOOP;
END
$$;

DROP POLICY IF EXISTS growth_worker ON app.memory_growth_completions;
CREATE POLICY growth_worker ON app.memory_growth_completions AS RESTRICTIVE FOR ALL
  USING (nullif(current_setting('app.user_id', true), '') IS NULL)
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL);

DROP POLICY IF EXISTS growth_spill_owner ON app.memory_spill_links;
CREATE POLICY growth_spill_owner ON app.memory_spill_links AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM app.memory_scopes s WHERE s.id = scope_id))
  WITH CHECK (EXISTS (SELECT 1 FROM app.memory_scopes s WHERE s.id = scope_id));

-- Personal examples are private even if an editor has a use share. Shared examples are maintained
-- by the current skill owner and the responsible leads. The API also decides module access.
DROP POLICY IF EXISTS growth_examples ON app.skill_growth_examples;
CREATE POLICY growth_examples ON app.skill_growth_examples AS RESTRICTIVE FOR ALL
  USING (app.skill_access(skill_id, nullif(current_setting('app.user_id', true), '')::uuid) IN ('owner','maintainer'))
  WITH CHECK (app.skill_access(skill_id, nullif(current_setting('app.user_id', true), '')::uuid) IN ('owner','maintainer')
              AND author_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

REVOKE TRUNCATE ON app.memory_growth_settings, app.memory_growth_runs, app.memory_growth_steps,
 app.memory_growth_evidence, app.memory_growth_suggestions, app.skill_growth_examples,
 app.skill_growth_evaluations, app.memory_growth_completions, app.memory_spill_links FROM ocw_app;
REVOKE UPDATE ON app.memory_spill_links, app.memory_growth_completions, app.memory_growth_evidence,
 app.skill_growth_evaluations FROM ocw_app;
REVOKE DELETE ON app.memory_growth_steps, app.memory_growth_runs, app.memory_growth_completions,
 app.memory_spill_links FROM ocw_app;

-- Only the background scheduler may cross the tenant boundary and it gets no content or settings.
CREATE OR REPLACE FUNCTION app.memory_growth_due(p_limit integer, p_now timestamptz)
RETURNS TABLE(organization_id uuid, owner_user_id uuid, agent_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT s.organization_id, s.owner_user_id, s.agent_id
  FROM app.memory_growth_settings s
  WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
    AND nullif(current_setting('app.user_id', true), '') IS NULL
    AND s.enabled AND s.next_run <= p_now
  ORDER BY s.next_run, s.agent_id
  LIMIT least(greatest(p_limit, 1), 100)
$fn$;
REVOKE ALL ON FUNCTION app.memory_growth_due(integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.memory_growth_due(integer, timestamptz) TO ocw_app;

-- Expiry must also run for paused preferences. No caller can supply a clock or target owner.
CREATE OR REPLACE FUNCTION app.memory_growth_expired(p_limit integer)
RETURNS TABLE(organization_id uuid, owner_user_id uuid, agent_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT d.organization_id,d.owner_user_id,d.agent_id
  FROM (
    SELECT e.organization_id,e.owner_user_id,e.agent_id FROM app.memory_growth_evidence e
       WHERE e.expires_at<=now()
    UNION
    SELECT g.organization_id,g.owner_user_id,g.agent_id FROM app.memory_growth_suggestions g
       WHERE g.expires_at<=now() AND (g.payload IS NOT NULL OR cardinality(g.evidence_ids)>0)
  ) d
  WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
    AND nullif(current_setting('app.user_id', true), '') IS NULL
  ORDER BY 1,2,3 LIMIT least(greatest(p_limit,1),100)
$fn$;
REVOKE ALL ON FUNCTION app.memory_growth_expired(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.memory_growth_expired(integer) TO ocw_app;

-- The shared skill list needs an immutable owner binding before the API can re-enter as the
-- proposer to verify evidence. This function never returns the evidence or the proposed text.
CREATE OR REPLACE FUNCTION app.growth_skill_candidates(p_skill uuid)
RETURNS TABLE(id uuid, owner_user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT g.id, g.owner_user_id FROM app.memory_growth_suggestions g
  JOIN app.skills k ON k.organization_id=g.organization_id AND k.id=g.skill_id
  WHERE g.organization_id = nullif(current_setting('app.organization_id',true),'')::uuid
    AND g.skill_id=p_skill AND g.action='improvement'
    AND (k.scope <> 'personal' OR g.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid)
    AND app.skill_access(p_skill,nullif(current_setting('app.user_id',true),'')::uuid) IN ('owner','maintainer')
  ORDER BY g.created_at DESC,g.id DESC LIMIT 50
$fn$;
REVOKE ALL ON FUNCTION app.growth_skill_candidates(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.growth_skill_candidates(uuid) TO ocw_app;

-- A rejected, unclassified or imported draft can never be promoted to an eligible original.
CREATE OR REPLACE FUNCTION app.growth_origin_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (OLD.learning_input IS DISTINCT FROM 'typed' AND NEW.learning_input='typed')
     OR (NEW.learning_input='typed' AND NEW.learning_feedback IS DISTINCT FROM OLD.learning_feedback) THEN
    RAISE EXCEPTION 'immutable_learning_origin' USING ERRCODE='check_violation';
  END IF;
  IF TG_TABLE_NAME='messages' THEN
    IF NEW.learning_input='typed' AND (NEW.learning_invocation_id IS DISTINCT FROM OLD.learning_invocation_id
       OR NEW.author_id IS DISTINCT FROM OLD.author_id OR NEW.author_kind IS DISTINCT FROM OLD.author_kind
       OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id) THEN
      RAISE EXCEPTION 'immutable_learning_source' USING ERRCODE='check_violation';
    END IF;
  ELSE
    IF (NEW.learning_input='typed' AND (NEW.learning_skill_version_id IS DISTINCT FROM OLD.learning_skill_version_id
        OR NEW.author_user_id IS DISTINCT FROM OLD.author_user_id OR NEW.work_session_id IS DISTINCT FROM OLD.work_session_id
        OR NEW.body IS DISTINCT FROM OLD.body))
       OR (OLD.applied_skill_version_id IS NOT NULL AND NEW.applied_skill_version_id IS DISTINCT FROM OLD.applied_skill_version_id) THEN
      RAISE EXCEPTION 'immutable_learning_receipt' USING ERRCODE='check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.growth_origin_immutable() FROM PUBLIC;
CREATE OR REPLACE TRIGGER growth_origin BEFORE UPDATE ON app.messages
 FOR EACH ROW EXECUTE FUNCTION app.growth_origin_immutable();
CREATE OR REPLACE TRIGGER growth_origin BEFORE UPDATE ON app.work_prompts
 FOR EACH ROW EXECUTE FUNCTION app.growth_origin_immutable();

CREATE OR REPLACE FUNCTION app.growth_step_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text || ':' ||
      NEW.owner_user_id::text || ':' || (NEW.day - date '2000-01-01')::text, 729));
    IF NEW.state <> 'reserved' OR (SELECT count(*) FROM app.memory_growth_steps s
      WHERE s.owner_user_id=NEW.owner_user_id AND s.organization_id=NEW.organization_id AND s.day=NEW.day) >= 5 THEN
      RAISE EXCEPTION 'growth_daily_limit' USING ERRCODE='check_violation';
    END IF;
  ELSIF ROW(NEW.id,NEW.organization_id,NEW.owner_user_id,NEW.agent_id,NEW.run_id,NEW.day,NEW.purpose,
            NEW.model,NEW.source_digest,NEW.created_at)
        IS DISTINCT FROM ROW(OLD.id,OLD.organization_id,OLD.owner_user_id,OLD.agent_id,OLD.run_id,OLD.day,OLD.purpose,
            OLD.model,OLD.source_digest,OLD.created_at)
    OR (OLD.usage IS NOT NULL AND OLD.usage IS DISTINCT FROM NEW.usage)
    -- ADR-0115: the pool account and model a pool step ran on are written once, with its measurement.
    OR (OLD.usage IS NOT NULL AND ROW(OLD.pool_account_id,OLD.pool_model_id)
        IS DISTINCT FROM ROW(NEW.pool_account_id,NEW.pool_model_id))
    OR NOT (NEW.state=OLD.state OR (OLD.state='reserved' AND NEW.state IN ('dispatching','refused','incomplete'))
      OR (OLD.state='dispatching' AND NEW.state IN ('accounted','incomplete'))
      OR (OLD.state='accounted' AND NEW.state IN ('completed','refused','incomplete'))
      OR (OLD.state='incomplete' AND NEW.state='accounted' AND NEW.usage IS NOT NULL)) THEN
    RAISE EXCEPTION 'immutable_growth_dispatch' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.growth_step_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER growth_step_guard BEFORE INSERT OR UPDATE ON app.memory_growth_steps
 FOR EACH ROW EXECUTE FUNCTION app.growth_step_guard();

CREATE OR REPLACE FUNCTION app.growth_proof_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF ROW(NEW.id,NEW.organization_id,NEW.owner_user_id,NEW.agent_id,NEW.run_id,NEW.action,
         NEW.scope_id,NEW.skill_id,NEW.base_version_id,NEW.dedupe_key,NEW.digest,NEW.observations,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id,OLD.organization_id,OLD.owner_user_id,OLD.agent_id,OLD.run_id,OLD.action,
         OLD.scope_id,OLD.skill_id,OLD.base_version_id,OLD.dedupe_key,OLD.digest,OLD.observations,OLD.created_at)
     OR (NEW.payload IS NOT NULL AND NEW.payload IS DISTINCT FROM OLD.payload)
     OR (cardinality(NEW.evidence_ids)>0 AND NEW.evidence_ids IS DISTINCT FROM OLD.evidence_ids)
     OR NEW.expires_at>OLD.expires_at
     OR (OLD.approval_request_id IS NOT NULL AND NEW.approval_request_id IS DISTINCT FROM OLD.approval_request_id)
     OR (OLD.state<>'pending' AND NEW.state<>OLD.state) THEN
    RAISE EXCEPTION 'immutable_growth_proof' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.growth_proof_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER growth_proof_guard BEFORE UPDATE ON app.memory_growth_suggestions
 FOR EACH ROW EXECUTE FUNCTION app.growth_proof_guard();

-- ADR-0068. The dispatcher discovers due IDs without a tenant or user. A tenant-only lookup
-- supplies the actor for one ID. A worker must then re-enter as that owner and recheck policy.
REVOKE UPDATE, DELETE, TRUNCATE ON app.follow_up_revisions, app.mission_revisions, app.background_requests FROM ocw_app;
REVOKE DELETE, TRUNCATE ON app.pulse_days, app.pulse_reservations, app.background_failures, app.task_helpers, app.background_executions FROM ocw_app;
REVOKE UPDATE ON app.background_failures FROM ocw_app;
GRANT UPDATE (repaired_at) ON app.background_failures TO ocw_app;

CREATE OR REPLACE FUNCTION app.background_due(p_limit integer, p_now timestamptz)
RETURNS TABLE(organization_id uuid, kind text, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  -- Apply eligibility before each limit. Deactivated owners cannot fill the first page.
  SELECT d.organization_id,d.kind,d.id FROM (
    (SELECT p.organization_id,'pulse' AS kind,p.id,p.next_due_at AS due,p.user_id,p.agent_id
     FROM app.pulse_enrollments p
     JOIN app.org_members m ON m.organization_id=p.organization_id AND m.user_id=p.user_id AND m.deactivated_at IS NULL
     JOIN app.agents a ON a.organization_id=p.organization_id AND a.id=p.agent_id AND a.deleted_at IS NULL AND a.status<>'disabled'
     WHERE p.enabled AND p.next_due_at<=p_now
       AND NOT EXISTS (SELECT FROM app.background_occurrences w WHERE w.organization_id=p.organization_id AND w.pulse_id=p.id AND w.state IN ('queued','claimed','admitted'))
     ORDER BY p.next_due_at,p.id LIMIT greatest(1,least(200,p_limit)))
    UNION ALL
    (SELECT f.organization_id,'follow_up',f.id,least(f.next_review_at,f.next_reminder_at,f.pending_at),f.user_id,f.agent_id
     FROM app.follow_ups f
     JOIN app.org_members m ON m.organization_id=f.organization_id AND m.user_id=f.user_id AND m.deactivated_at IS NULL
     JOIN app.agents a ON a.organization_id=f.organization_id AND a.id=f.agent_id AND a.deleted_at IS NULL AND a.status<>'disabled'
     WHERE f.status IN ('active','ready') AND least(f.next_review_at,f.next_reminder_at,f.pending_at)<=p_now
       AND NOT EXISTS (SELECT FROM app.background_occurrences w WHERE w.organization_id=f.organization_id AND w.follow_up_id=f.id AND w.state IN ('queued','claimed','admitted'))
     ORDER BY least(f.next_review_at,f.next_reminder_at,f.pending_at),f.id LIMIT greatest(1,least(200,p_limit)))
    UNION ALL
    (SELECT o.organization_id,'occurrence',o.id,o.lease_until,o.user_id,o.agent_id FROM app.background_occurrences o
     JOIN app.org_members m ON m.organization_id=o.organization_id AND m.user_id=o.user_id AND m.deactivated_at IS NULL
     JOIN app.agents a ON a.organization_id=o.organization_id AND a.id=o.agent_id AND a.deleted_at IS NULL AND a.status<>'disabled'
     WHERE o.state IN ('queued','claimed','admitted') AND o.lease_until<=p_now
     ORDER BY o.lease_until,o.id LIMIT greatest(1,least(200,p_limit)))
    UNION ALL
    (SELECT h.organization_id,'helper',h.id,h.recheck_at,h.user_id,h.agent_id FROM app.task_helpers h
     JOIN app.org_members m ON m.organization_id=h.organization_id AND m.user_id=h.user_id AND m.deactivated_at IS NULL
     JOIN app.agents a ON a.organization_id=h.organization_id AND a.id=h.agent_id AND a.deleted_at IS NULL AND a.status<>'disabled'
     WHERE h.status IN ('queued','running','approval','waiting') AND h.recheck_at<=p_now
     ORDER BY h.recheck_at,h.id LIMIT greatest(1,least(200,p_limit)))
    UNION ALL
    (SELECT e.organization_id,'execution',e.id,e.lease_until,e.user_id,e.agent_id FROM app.background_executions e
     JOIN app.org_members m ON m.organization_id=e.organization_id AND m.user_id=e.user_id AND m.deactivated_at IS NULL
     JOIN app.agents a ON a.organization_id=e.organization_id AND a.id=e.agent_id AND a.deleted_at IS NULL AND a.status<>'disabled'
     WHERE e.state IN ('queued','claimed','admitted') AND e.lease_until<=p_now
     ORDER BY e.lease_until,e.id LIMIT greatest(1,least(200,p_limit)))
  ) d
  WHERE nullif(current_setting('app.organization_id',true),'') IS NULL AND nullif(current_setting('app.user_id',true),'') IS NULL
  ORDER BY d.due,d.id LIMIT greatest(1,least(200,p_limit))
$fn$;
REVOKE ALL ON FUNCTION app.background_due(integer,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.background_due(integer,timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.background_actor(p_kind text,p_id uuid)
RETURNS TABLE(user_id uuid,agent_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT x.user_id,x.agent_id FROM (
    SELECT p.organization_id,p.user_id,p.agent_id FROM app.pulse_enrollments p WHERE p_kind='pulse' AND p.id=p_id
    UNION ALL SELECT f.organization_id,f.user_id,f.agent_id FROM app.follow_ups f WHERE p_kind='follow_up' AND f.id=p_id
    UNION ALL SELECT o.organization_id,o.user_id,o.agent_id FROM app.background_occurrences o WHERE p_kind='occurrence' AND o.id=p_id
    UNION ALL SELECT e.organization_id,e.user_id,e.agent_id FROM app.background_executions e WHERE p_kind='execution' AND e.id=p_id
    UNION ALL SELECT h.organization_id,h.user_id,h.agent_id FROM app.task_helpers h WHERE p_kind='helper' AND h.id=p_id
  ) x
  JOIN app.org_members m ON m.organization_id=x.organization_id AND m.user_id=x.user_id AND m.deactivated_at IS NULL
  JOIN app.agents a ON a.organization_id=x.organization_id AND a.id=x.agent_id AND a.deleted_at IS NULL AND a.status<>'disabled'
  WHERE x.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
  AND nullif(current_setting('app.user_id',true),'') IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.background_actor(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.background_actor(text,uuid) TO ocw_app;

-- A source write only wakes an already confirmed agreement in the same tenant. No private
-- agreement details or actor IDs are exposed to the transaction which recorded the event.
CREATE OR REPLACE FUNCTION app.background_source(p_kind text,p_id uuid,p_after uuid)
RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT f.id FROM app.follow_ups f WHERE f.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
  AND nullif(current_setting('app.user_id',true),'') IS NULL AND p_kind IN ('board','mail','webhook')
  AND f.source_kind=p_kind AND f.source_id=p_id AND f.status IN ('active','ready') AND (p_after IS NULL OR f.id>p_after)
  ORDER BY f.id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.background_source(text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.background_source(text,uuid,uuid) TO ocw_app;

-- The agreement and its immutable revision are inserted together. Defer the back edge to commit.
CREATE OR REPLACE FUNCTION app.check_background_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE body jsonb;
BEGIN
  IF TG_TABLE_NAME='follow_ups' THEN
    SELECT r.terms INTO body FROM app.follow_up_revisions r WHERE r.organization_id=NEW.organization_id
      AND r.user_id=NEW.user_id AND r.agent_id=NEW.agent_id AND r.follow_up_id=NEW.id AND r.revision=NEW.revision;
    IF body IS NULL OR body->'source'->>'kind' IS DISTINCT FROM NEW.source_kind OR (body->'source'->>'id')::uuid IS DISTINCT FROM NEW.source_id THEN
      RAISE EXCEPTION 'follow-up revision mismatch' USING ERRCODE='foreign_key_violation';
    END IF;
  ELSE
    SELECT r.plan INTO body FROM app.mission_revisions r WHERE r.organization_id=NEW.organization_id
      AND r.user_id=NEW.user_id AND r.agent_id=NEW.agent_id AND r.mission_id=NEW.id AND r.revision=NEW.revision;
    IF body IS NULL OR NEW.step>jsonb_array_length(body->'steps') THEN
      RAISE EXCEPTION 'mission revision mismatch' USING ERRCODE='foreign_key_violation';
    END IF;
    IF NEW.task_id IS NOT NULL AND NOT EXISTS (SELECT FROM app.bot_tasks b WHERE b.organization_id=NEW.organization_id
      AND b.id=NEW.task_id AND b.kind='task' AND b.thread_root_id IS NOT DISTINCT FROM NEW.root_message_id) THEN
      RAISE EXCEPTION 'mission task mismatch' USING ERRCODE='foreign_key_violation';
    END IF;
  END IF;
  IF (SELECT count(*)<>count(DISTINCT item->>'id') OR count(*)<>count(DISTINCT lower(trim(item->>'label')))
       FROM jsonb_array_elements(body->'criteria') item) THEN
    RAISE EXCEPTION 'invalid criteria' USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.check_background_revision() FROM PUBLIC;
DROP TRIGGER IF EXISTS follow_up_reviewed_revision ON app.follow_ups;
CREATE CONSTRAINT TRIGGER follow_up_reviewed_revision AFTER INSERT OR UPDATE OF revision,source_kind,source_id,agent_id,user_id ON app.follow_ups
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_background_revision();
DROP TRIGGER IF EXISTS mission_reviewed_revision ON app.missions;
CREATE CONSTRAINT TRIGGER mission_reviewed_revision AFTER INSERT OR UPDATE OF revision,task_id,root_message_id,step,agent_id,user_id ON app.missions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_background_revision();

CREATE OR REPLACE FUNCTION app.check_background_execution() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (SELECT FROM app.agent_turns t WHERE t.organization_id=NEW.organization_id AND t.event_id=NEW.event_id
    AND t.private_kind=CASE WHEN NEW.helper_id IS NOT NULL THEN 'helper' ELSE 'review' END)
    OR (NEW.helper_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM app.agent_turns p JOIN app.bot_tasks b ON b.organization_id=p.organization_id AND b.id=p.task_id
      WHERE p.organization_id=NEW.organization_id AND p.event_id=NEW.parent_event_id AND p.private_kind IS NULL
        AND p.task_id=NEW.task_id AND b.kind='task'))
    OR (NEW.occurrence_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM app.background_occurrences o JOIN app.follow_ups f ON f.organization_id=o.organization_id AND f.id=o.follow_up_id
      WHERE o.organization_id=NEW.organization_id AND o.id=NEW.occurrence_id AND o.event_id=NEW.event_id AND f.conversation_id=NEW.conversation_id)) THEN
    RAISE EXCEPTION 'private turn identity mismatch' USING ERRCODE='foreign_key_violation';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.check_background_execution() FROM PUBLIC;
DROP TRIGGER IF EXISTS background_execution_identity ON app.background_executions;
CREATE TRIGGER background_execution_identity AFTER INSERT OR UPDATE OF event_id,helper_id,occurrence_id,task_id,parent_event_id,conversation_id
 ON app.background_executions FOR EACH ROW EXECUTE FUNCTION app.check_background_execution();


-- ADR-0072. Even administrators and userless workers cannot enumerate roots,
-- private objects, operation bodies or reviews. Device routes enter with the
-- authenticated owner's identity only after verifying their exact binding.
DO $folder$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['local_folders','local_folder_grants','local_folder_operations',
      'local_folder_leases','local_folder_projects','local_folder_transfers',
      'local_folder_results','local_folder_receipts'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS local_folder_owner ON app.%I', t);
    EXECUTE format($policy$CREATE POLICY local_folder_owner ON app.%I AS RESTRICTIVE FOR ALL
        USING (owner_user_id = nullif(current_setting('app.user_id',true),'')::uuid)
        WITH CHECK (owner_user_id = nullif(current_setting('app.user_id',true),'')::uuid)$policy$,t);
    EXECUTE format('REVOKE TRUNCATE ON app.%I FROM ocw_app', t);
  END LOOP;
END
$folder$;
REVOKE DELETE ON app.local_folders, app.local_folder_leases, app.local_folder_projects,
  app.local_folder_transfers, app.local_folder_results, app.local_folder_receipts FROM ocw_app;
REVOKE UPDATE ON app.local_folder_receipts FROM ocw_app;

CREATE OR REPLACE FUNCTION app.folder_revision_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP='INSERT' AND session_user='ocw_app' AND
     NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.revision<>1 OR NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'folder initial revision'; END IF;
  ELSIF ROW(NEW.id,NEW.organization_id,NEW.owner_user_id,NEW.device_id,NEW.alias)
         IS DISTINCT FROM ROW(OLD.id,OLD.organization_id,OLD.owner_user_id,OLD.device_id,OLD.alias)
    OR OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
    OR NEW.confirmed_revision<OLD.confirmed_revision
    OR NOT ((NEW.revision=OLD.revision AND NEW.nonce=OLD.nonce AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at)
      OR (NEW.revision=OLD.revision+1 AND NEW.nonce<>OLD.nonce AND OLD.revoked_at IS NULL))
  THEN RAISE EXCEPTION 'folder stale consent'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.folder_revision_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER folder_revision BEFORE INSERT OR UPDATE ON app.local_folders
  FOR EACH ROW EXECUTE FUNCTION app.folder_revision_guard();

CREATE OR REPLACE FUNCTION app.folder_lease_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- Let the generic RLS check refuse a cross-tenant insert.
  IF NEW.organization_id<>nullif(current_setting('app.organization_id',true),'')::uuid THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    PERFORM 1 FROM app.local_folders WHERE id=NEW.folder_id AND organization_id=NEW.organization_id
      AND owner_user_id=NEW.owner_user_id AND device_id=NEW.origin_device_id AND revision=NEW.revision
      AND revoked_at IS NULL FOR UPDATE;
    IF NOT FOUND OR NEW.phase<>'preparing' OR NEW.disposition<>'waiting' OR NEW.stop_id IS NOT NULL
      OR NEW.dispatched_at IS NOT NULL OR NEW.handoff_id IS NOT NULL OR NEW.stopped_at IS NOT NULL
      OR NEW.discarded_by IS NOT NULL OR NEW.frozen_at IS NOT NULL OR NEW.stage_id IS NOT NULL
      OR NEW.generation<>1+coalesce((SELECT max(generation) FROM app.local_folder_leases
        WHERE organization_id=NEW.organization_id AND folder_id=NEW.folder_id),0)
      OR NOT EXISTS(SELECT 1 FROM app.devices d WHERE d.id=NEW.service_device_id
        AND d.organization_id=NEW.organization_id AND d.host_kind='service' AND d.revoked_at IS NULL)
    THEN RAISE EXCEPTION 'folder preparation refused'; END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.organization_id,NEW.owner_user_id,NEW.folder_id,NEW.origin_device_id,NEW.service_device_id,
      NEW.service_owner_id,NEW.preparation_id,NEW.generation,NEW.revision,NEW.start_id,NEW.baseline,NEW.runtime,NEW.model,NEW.audience_hash)
      IS DISTINCT FROM ROW(OLD.organization_id,OLD.owner_user_id,OLD.folder_id,OLD.origin_device_id,OLD.service_device_id,
      OLD.service_owner_id,OLD.preparation_id,OLD.generation,OLD.revision,OLD.start_id,OLD.baseline,OLD.runtime,OLD.model,OLD.audience_hash)
    OR OLD.session_id IS NOT NULL AND NEW.session_id IS DISTINCT FROM OLD.session_id
    OR OLD.session_id IS NULL AND NEW.session_id IS NOT NULL AND NOT (OLD.phase='staged' AND NEW.phase='executing')
    OR OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at
    OR OLD.frozen_at IS NOT NULL AND NEW.frozen_at IS DISTINCT FROM OLD.frozen_at
    OR OLD.stage_id IS NOT NULL AND NEW.stage_id IS DISTINCT FROM OLD.stage_id
    OR OLD.stop_id IS NOT NULL AND NEW.stop_id IS DISTINCT FROM OLD.stop_id
    OR OLD.stopped_at IS NOT NULL AND NEW.stopped_at IS DISTINCT FROM OLD.stopped_at
    OR OLD.handoff_id IS NOT NULL AND NEW.handoff_id IS DISTINCT FROM OLD.handoff_id
    OR OLD.discarded_by IS NOT NULL AND NEW.discarded_by IS DISTINCT FROM OLD.discarded_by
    OR OLD.release_id IS NOT NULL AND NEW.release_id IS DISTINCT FROM OLD.release_id
    OR OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at
    OR OLD.phase<>NEW.phase AND NOT (
      OLD.phase='preparing' AND (NEW.phase IN ('staged','closing') OR
        (NEW.phase='released' AND OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NULL))
      OR OLD.phase='staged' AND NEW.phase IN ('executing','closing')
      OR OLD.phase='executing' AND NEW.phase='closing'
      OR OLD.phase='closing' AND NEW.phase='stopped'
      OR OLD.phase='stopped' AND NEW.phase='released')
    OR OLD.disposition<>NEW.disposition AND NOT (
      OLD.disposition='waiting' AND NEW.disposition IN ('pending','empty','discarded') OR
      OLD.disposition='pending' AND NEW.disposition IN ('applied','discarded','expired') AND OLD.phase='released')
  THEN RAISE EXCEPTION 'folder invalid transition'; END IF;
  IF NEW.stopped_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.local_folder_receipts r WHERE r.preparation_id=NEW.preparation_id AND r.kind='stopped'
      AND r.stop_id=NEW.stop_id AND r.session_id IS NOT DISTINCT FROM NEW.session_id)
  THEN RAISE EXCEPTION 'folder stop unproved'; END IF;
  IF NEW.handoff_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.local_folder_receipts r JOIN app.local_folder_results b ON b.preparation_id=r.preparation_id
      AND b.handoff_id=r.operation_id WHERE r.preparation_id=NEW.preparation_id AND r.kind='handoff'
      AND r.operation_id=NEW.handoff_id AND r.stop_id=NEW.stop_id AND r.session_id IS NOT DISTINCT FROM NEW.session_id)
  THEN RAISE EXCEPTION 'folder handoff unproved'; END IF;
  IF NEW.discarded_by IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.local_folder_receipts r WHERE r.preparation_id=NEW.preparation_id AND r.kind='discard'
      AND r.session_id IS NOT DISTINCT FROM NEW.session_id)
  THEN RAISE EXCEPTION 'folder discard unproved'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.folder_lease_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER folder_lease BEFORE INSERT OR UPDATE ON app.local_folder_leases
  FOR EACH ROW EXECUTE FUNCTION app.folder_lease_guard();

CREATE OR REPLACE FUNCTION app.folder_receipt_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.organization_id<>nullif(current_setting('app.organization_id',true),'')::uuid THEN RETURN NEW; END IF;
  PERFORM 1 FROM app.local_folder_leases l WHERE l.preparation_id=NEW.preparation_id
    AND l.organization_id=NEW.organization_id AND l.session_id IS NOT DISTINCT FROM NEW.session_id
    AND (NEW.kind NOT IN ('stopped','handoff') OR (l.stop_id=NEW.stop_id AND l.phase IN ('closing','stopped')))
    AND (NEW.kind NOT IN ('released','applied','cleanup') OR l.phase='released')
    AND (NEW.kind NOT IN ('frozen','staged') OR l.phase='preparing') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'folder stale receipt'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.folder_receipt_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER folder_receipt BEFORE INSERT ON app.local_folder_receipts
 FOR EACH ROW EXECUTE FUNCTION app.folder_receipt_guard();

-- Ordinary project catalog sync, bot profiles and team grants cannot acquire
-- the inert history marker. Look at the marker directly, even without a user.
CREATE OR REPLACE FUNCTION app.folder_project_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP='INSERT' AND session_user='ocw_app' AND
     NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF TG_OP='DELETE' THEN
    -- Preserve history for a live tenant, including direct migrator deletes.
    -- ON DELETE CASCADE reaches this trigger after removing the owning organization.
    IF OLD.folder_preparation_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM auth.organization WHERE id=OLD.organization_id)
    THEN RAISE EXCEPTION 'private history'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND NEW.folder_preparation_id IS DISTINCT FROM OLD.folder_preparation_id
  THEN RAISE EXCEPTION 'private marker'; END IF;
  IF NEW.folder_preparation_id IS NULL THEN
    IF NEW.local_id LIKE 'folder:%' THEN RAISE EXCEPTION 'reserved local id'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF (to_jsonb(NEW)-'removed_at') IS DISTINCT FROM (to_jsonb(OLD)-'removed_at')
      OR OLD.removed_at IS NOT NULL AND NEW.removed_at IS DISTINCT FROM OLD.removed_at
      OR NOT EXISTS (SELECT 1 FROM app.local_folder_leases l WHERE l.preparation_id=NEW.folder_preparation_id AND l.phase='released')
    THEN RAISE EXCEPTION 'private project'; END IF;
  ELSIF NEW.name<>'Private folder' OR NEW.git IS DISTINCT FROM false OR NEW.git_remote IS NOT NULL
    OR NEW.default_branch IS NOT NULL OR NEW.local_id<>'folder:'||NEW.folder_preparation_id::text
    OR NOT EXISTS(SELECT 1 FROM app.local_folder_leases l WHERE l.organization_id=NEW.organization_id
      AND l.service_device_id=NEW.device_id AND l.preparation_id=NEW.folder_preparation_id
      AND l.owner_user_id=NEW.created_by AND l.phase='staged'
      AND l.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid)
  THEN RAISE EXCEPTION 'private reservation'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.folder_project_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER folder_project BEFORE INSERT OR UPDATE OR DELETE ON app.projects
 FOR EACH ROW EXECUTE FUNCTION app.folder_project_guard();

CREATE OR REPLACE FUNCTION app.folder_session_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE marker uuid;
BEGIN
  IF TG_OP='DELETE' THEN
    -- Preserve history for a live tenant, including direct migrator deletes.
    -- ON DELETE CASCADE reaches this trigger after removing the owning organization.
    IF OLD.folder_preparation_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM auth.organization WHERE id=OLD.organization_id)
    THEN RAISE EXCEPTION 'private session history'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND OLD.folder_preparation_id IS NULL AND NEW.folder_preparation_id IS NULL
    AND NEW.project_id=OLD.project_id THEN RETURN NEW; END IF;
  SELECT folder_preparation_id INTO marker FROM app.projects WHERE id=NEW.project_id;
  IF marker IS DISTINCT FROM NEW.folder_preparation_id OR
    TG_OP='UPDATE' AND NEW.folder_preparation_id IS DISTINCT FROM OLD.folder_preparation_id
    THEN RAISE EXCEPTION 'private session marker'; END IF;
  IF marker IS NULL THEN RETURN NEW; END IF;
  IF NEW.visibility<>'owner' OR NEW.worktree OR NEW.started_by_agent_id IS NOT NULL OR NEW.branch IS NOT NULL
    OR NEW.permission_mode='fullAccess'
    OR TG_OP='UPDATE' AND ROW(NEW.created_by,NEW.device_id,NEW.organization_id,NEW.project_id,NEW.conversation_id,NEW.runtime,NEW.model)
       IS DISTINCT FROM ROW(OLD.created_by,OLD.device_id,OLD.organization_id,OLD.project_id,OLD.conversation_id,OLD.runtime,OLD.model)
  THEN RAISE EXCEPTION 'private session authority'; END IF;
  IF TG_OP='INSERT' THEN
    UPDATE app.local_folder_leases l SET phase='executing',session_id=NEW.id
      WHERE l.organization_id=NEW.organization_id AND l.preparation_id=marker AND l.owner_user_id=NEW.created_by
        AND l.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid
        AND l.service_device_id=NEW.device_id AND l.session_id IS NULL AND l.phase='staged'
        AND l.runtime=NEW.runtime AND l.model=NEW.model AND EXISTS (
          SELECT 1 FROM app.local_folder_projects p WHERE p.preparation_id=marker AND p.project_id=NEW.project_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'private binding refused'; END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.folder_session_guard() FROM PUBLIC;
CREATE OR REPLACE TRIGGER folder_session AFTER INSERT OR UPDATE OR DELETE ON app.work_sessions
 FOR EACH ROW EXECUTE FUNCTION app.folder_session_guard();

CREATE OR REPLACE FUNCTION app.folder_private_edge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP='INSERT' AND session_user='ocw_app' AND
     NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME IN ('work_project_repos','bot_work_zone_profile_projects') THEN
    IF EXISTS (SELECT 1 FROM app.projects WHERE id=NEW.project_id AND folder_preparation_id IS NOT NULL)
    THEN RAISE EXCEPTION 'private project edge'; END IF;
  ELSIF EXISTS (SELECT 1 FROM app.work_sessions WHERE id=NEW.work_session_id AND folder_preparation_id IS NOT NULL)
    THEN RAISE EXCEPTION 'private session edge'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.folder_private_edge() FROM PUBLIC;
CREATE OR REPLACE TRIGGER folder_edge BEFORE INSERT OR UPDATE ON app.work_project_repos FOR EACH ROW EXECUTE FUNCTION app.folder_private_edge();
CREATE OR REPLACE TRIGGER folder_edge BEFORE INSERT OR UPDATE ON app.bot_work_zone_profile_projects FOR EACH ROW EXECUTE FUNCTION app.folder_private_edge();
CREATE OR REPLACE TRIGGER folder_edge BEFORE INSERT OR UPDATE ON app.work_session_grants FOR EACH ROW EXECUTE FUNCTION app.folder_private_edge();
CREATE OR REPLACE TRIGGER folder_edge BEFORE INSERT OR UPDATE ON app.bot_work_sessions FOR EACH ROW EXECUTE FUNCTION app.folder_private_edge();

-- ADR-0070. The tenant barrier above is always active, including for jobs. A signed-in
-- manager can configure links without seeing contact text. Inbox access ends at transfer.
REVOKE UPDATE, DELETE, TRUNCATE ON app.messaging_key_receipts, app.messaging_receipts,
 app.messaging_commands, app.messaging_usage, app.messaging_aliases FROM ocw_app;
REVOKE DELETE, TRUNCATE ON app.messaging_threads, app.messaging_links, app.messaging_outbox,
 app.messaging_generations, app.messaging_days, app.messaging_profiles FROM ocw_app;
REVOKE UPDATE ON app.messaging_profiles FROM ocw_app;
GRANT UPDATE (consent, decision_at, superseded_at) ON app.messaging_profiles TO ocw_app;
REVOKE UPDATE ON app.messaging_messages FROM ocw_app;
GRANT UPDATE (body, expires_at) ON app.messaging_messages TO ocw_app;

DROP POLICY IF EXISTS messaging_assignee ON app.messaging_messages;
CREATE POLICY messaging_assignee ON app.messaging_messages AS RESTRICTIVE FOR ALL
 USING (nullif(current_setting('app.user_id',true),'') IS NULL OR
   (expires_at > statement_timestamp() AND EXISTS (
     SELECT 1 FROM app.messaging_threads t
     JOIN app.messaging_acl a ON a.organization_id=t.organization_id AND a.link_id=t.link_id AND a.user_id=t.assignee AND a.inbox
     JOIN app.org_members m ON m.organization_id=a.organization_id AND m.user_id=a.user_id AND m.deactivated_at IS NULL
     WHERE t.organization_id=messaging_messages.organization_id AND t.link_id=messaging_messages.link_id
       AND t.id=messaging_messages.thread_id AND t.assignee=nullif(current_setting('app.user_id',true),'')::uuid
   )));
DROP POLICY IF EXISTS messaging_operators ON app.messaging_credentials;
CREATE POLICY messaging_operators ON app.messaging_credentials AS RESTRICTIVE FOR ALL
 USING (nullif(current_setting('app.user_id',true),'') IS NULL OR EXISTS (
   SELECT 1 FROM app.messaging_acl a JOIN app.org_members m ON m.organization_id=a.organization_id AND m.user_id=a.user_id
    WHERE a.organization_id=messaging_credentials.organization_id AND a.link_id=messaging_credentials.link_id
      AND a.user_id=nullif(current_setting('app.user_id',true),'')::uuid AND a.operator AND m.deactivated_at IS NULL
 ));

-- The sweeper only discovers opaque ids and then opens a fresh withTenant transaction.
CREATE OR REPLACE FUNCTION app.messaging_due(p_limit integer)
RETURNS TABLE(organization_id uuid, link_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 WITH due AS (
   SELECT id FROM app.messaging_links WHERE checked_at IS NULL OR checked_at < now()-interval '30 seconds'
   ORDER BY checked_at NULLS FIRST,id LIMIT least(greatest(p_limit,1),100) FOR UPDATE SKIP LOCKED
 )
 UPDATE app.messaging_links l SET checked_at=now() FROM due WHERE l.id=due.id RETURNING l.organization_id,l.id
$fn$;
REVOKE ALL ON FUNCTION app.messaging_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.messaging_due(integer) TO ocw_app;

CREATE OR REPLACE FUNCTION app.messaging_monotone()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
 IF TG_TABLE_NAME='messaging_outbox' THEN
   IF (OLD.state IN ('failed','cancelled','delivered') AND NEW.state<>OLD.state) OR
      (OLD.state='unknown' AND NEW.state<>'unknown' AND NOT (NEW.state='delivered' AND OLD.provider_key IS NOT NULL AND NEW.provider_key IS NOT DISTINCT FROM OLD.provider_key)) OR
      (OLD.state='submitted' AND NEW.state NOT IN ('submitted','delivered')) OR
      (OLD.state='attempting' AND NEW.state='queued' AND (NEW.retry_at IS NULL OR NEW.attempts>=3)) THEN
     RAISE EXCEPTION 'invalid delivery transition';
   END IF;
 ELSIF TG_TABLE_NAME='messaging_generations' THEN
   IF (OLD.state IN ('released','settled') AND NEW.state<>OLD.state) OR
      (OLD.attempted_at IS NOT NULL AND (NEW.attempted_at IS DISTINCT FROM OLD.attempted_at OR NEW.state NOT IN ('unknown','settled','attempted'))) OR
      (OLD.state='unknown' AND NEW.state='attempted') OR (OLD.stopped_at IS NOT NULL AND NEW.stopped_at IS NULL) THEN
     RAISE EXCEPTION 'invalid generation transition';
   END IF;
 ELSIF TG_TABLE_NAME='messaging_links' THEN
   IF OLD.provider<>NEW.provider OR OLD.created_by<>NEW.created_by OR OLD.mode<>NEW.mode OR OLD.generation>NEW.generation OR OLD.epoch>NEW.epoch
     OR OLD.revision>NEW.revision OR (OLD.fingerprint IS NOT NULL AND OLD.fingerprint IS DISTINCT FROM NEW.fingerprint) THEN
     RAISE EXCEPTION 'invalid account transition';
   END IF;
 ELSIF TG_TABLE_NAME='messaging_threads' THEN
   IF (OLD.suppressed AND NOT NEW.suppressed AND (
         NEW.resume_after IS NULL OR NEW.fresh OR
         NEW.resume_after<=greatest(OLD.stopped_at,NEW.stopped_at,OLD.resume_after,OLD.last_inbound_at)))
     OR (OLD.resume_after IS NOT NULL AND (NEW.resume_after IS NULL OR NEW.resume_after<OLD.resume_after))
     OR (OLD.stopped_at IS NOT NULL AND (NEW.stopped_at IS NULL OR NEW.stopped_at<OLD.stopped_at))
     OR (OLD.last_inbound_at IS NOT NULL AND (NEW.last_inbound_at IS NULL OR NEW.last_inbound_at<OLD.last_inbound_at))
     OR OLD.revision>NEW.revision OR OLD.peer<>NEW.peer OR OLD.link_id<>NEW.link_id THEN
     RAISE EXCEPTION 'invalid conversation transition';
   END IF;
 ELSIF TG_TABLE_NAME='messaging_messages' THEN
   IF NEW.expires_at>OLD.expires_at OR (NEW.body IS NOT NULL AND NEW.body IS DISTINCT FROM OLD.body) THEN
     RAISE EXCEPTION 'invalid retention transition';
   END IF;
 END IF;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.messaging_monotone() FROM PUBLIC;
DO $$
DECLARE tbl text;
BEGIN
 FOREACH tbl IN ARRAY ARRAY['messaging_outbox','messaging_generations','messaging_threads','messaging_links','messaging_messages'] LOOP
   EXECUTE format('DROP TRIGGER IF EXISTS seal_messaging ON app.%I',tbl);
   EXECUTE format('CREATE TRIGGER seal_messaging BEFORE UPDATE ON app.%I FOR EACH ROW EXECUTE FUNCTION app.messaging_monotone()',tbl);
 END LOOP;
END
$$;

-- Changing the retention decision cannot expand the audience or extend the lifetime of any previous text.
CREATE OR REPLACE FUNCTION app.trim_messaging_expiry()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
 IF NEW.retention_days < OLD.retention_days THEN
   UPDATE app.messaging_messages m SET expires_at=least(m.expires_at,m.created_at+make_interval(days=>NEW.retention_days))
    WHERE m.organization_id=NEW.organization_id AND m.link_id=NEW.id AND m.body IS NOT NULL;
 END IF;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.trim_messaging_expiry() FROM PUBLIC;
DROP TRIGGER IF EXISTS trim_messaging ON app.messaging_links;
CREATE TRIGGER trim_messaging AFTER UPDATE OF retention_days ON app.messaging_links
 FOR EACH ROW EXECUTE FUNCTION app.trim_messaging_expiry();

-- A cancelled draft has no further purpose. A sender losing access cannot delay erasure.
CREATE OR REPLACE FUNCTION app.erase_messaging_draft()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
 UPDATE app.messaging_messages m SET body=NULL
  WHERE m.id=NEW.message_id AND m.organization_id=NEW.organization_id
    AND m.link_id=NEW.link_id AND m.thread_id=NEW.thread_id AND m.direction IN ('automatic','human');
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.erase_messaging_draft() FROM PUBLIC;
DROP TRIGGER IF EXISTS erase_messaging_draft ON app.messaging_outbox;
CREATE TRIGGER erase_messaging_draft AFTER UPDATE OF state ON app.messaging_outbox
 FOR EACH ROW WHEN (OLD.state='queued' AND NEW.state='cancelled')
 EXECUTE FUNCTION app.erase_messaging_draft();

-- ADR-0071. Restrictive policies also exclude a tenant worker, a deactivated principal
-- and an administrator acting without a personal right. They supplement tenant_isolation.
CREATE OR REPLACE FUNCTION app.private_actor() RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT user_id FROM app.org_members
  WHERE organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND user_id = nullif(current_setting('app.user_id', true), '')::uuid AND deactivated_at IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.private_actor() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.private_actor() TO ocw_app;

DO $keys$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['key_use_requests','key_use_grants','key_use_events','key_import_receipts',
    'signin_profiles','signin_profile_grants','signin_private_holds','signin_mail_receipts',
    'approval_policy_revisions','mcp_call_receipts','mcp_subject_links','mcp_user_consents']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS private_owner ON app.%I', tbl);
    EXECUTE format('CREATE POLICY private_owner ON app.%I AS RESTRICTIVE FOR ALL TO ocw_app
      USING (user_id=(SELECT app.private_actor())) WITH CHECK (user_id=(SELECT app.private_actor()))', tbl);
  END LOOP;
END
$keys$;

REVOKE UPDATE, DELETE, TRUNCATE ON app.key_use_events, app.approval_policy_revisions, app.approval_votes,
  app.workspace_mcp_sources, app.workspace_mcp_audience FROM ocw_app;
REVOKE UPDATE, DELETE, TRUNCATE ON app.approval_review_bindings FROM ocw_app;
GRANT UPDATE (confirmed_at, invalidated_at) ON app.approval_review_bindings TO ocw_app;
ALTER TABLE app.mcp_installation_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.mcp_installation_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app.mcp_installation_state FROM ocw_app, ocw_auth, PUBLIC;

DROP POLICY IF EXISTS profile_material ON app.secrets;
CREATE POLICY profile_material ON app.secrets AS RESTRICTIVE FOR ALL TO ocw_app
  USING (kind <> 'signin_profile' OR created_by=(SELECT app.private_actor()))
  WITH CHECK (kind <> 'signin_profile' OR created_by=(SELECT app.private_actor()));
DROP POLICY IF EXISTS named_use ON app.signin_profile_grants;
CREATE POLICY named_use ON app.signin_profile_grants AS RESTRICTIVE FOR ALL TO ocw_app USING (true)
  WITH CHECK (revoked_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM app.signin_profiles p
    JOIN app.org_members m ON m.organization_id=p.organization_id AND m.user_id=recipient_id
    WHERE p.organization_id=signin_profile_grants.organization_id AND p.id=profile_id
      AND p.user_id=signin_profile_grants.user_id AND p.kind='shared' AND p.revoked_at IS NULL
      AND p.revision=signin_profile_grants.revision AND p.expires_at>=signin_profile_grants.expires_at
      AND m.deactivated_at IS NULL));

-- A use-only projection. Never returns a material reference, another person's identity or a private field.
CREATE OR REPLACE FUNCTION app.signin_profile_options()
RETURNS TABLE(id uuid, alias text, origin text, service_id text, service_revision integer,
  revision integer, expires_at timestamptz, factor_enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p.id,p.alias,p.origin,p.service_id,p.service_revision,p.revision,
         least(p.expires_at,g.expires_at,p.issued_at + make_interval(days=>coalesce(
           (SELECT s.browser_session_max_days FROM app.sandbox_policies s WHERE s.organization_id=p.organization_id),30))),p.factor_enabled
  FROM app.signin_profiles p JOIN app.signin_profile_grants g
    ON g.organization_id=p.organization_id AND g.profile_id=p.id AND g.user_id=p.user_id AND g.revision=p.revision
  JOIN app.org_members own ON own.organization_id=p.organization_id AND own.user_id=p.user_id
  WHERE p.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    AND g.recipient_id=app.private_actor() AND p.kind='shared' AND own.deactivated_at IS NULL
    AND g.revoked_at IS NULL AND p.revoked_at IS NULL AND least(p.expires_at,g.expires_at)>statement_timestamp()
$fn$;
REVOKE ALL ON FUNCTION app.signin_profile_options() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.signin_profile_options() TO ocw_app;

DROP POLICY IF EXISTS review_audience ON app.approval_review_bindings;
CREATE POLICY review_audience ON app.approval_review_bindings AS RESTRICTIVE FOR ALL TO ocw_app
  USING (user_id=(SELECT app.private_actor()) OR app.private_actor()=ANY(eligible_ids))
  WITH CHECK (user_id=(SELECT app.private_actor()) OR app.private_actor()=ANY(eligible_ids));
DROP POLICY IF EXISTS review_creator ON app.approval_review_bindings;
CREATE POLICY review_creator ON app.approval_review_bindings AS RESTRICTIVE FOR INSERT TO ocw_app
  WITH CHECK (user_id=(SELECT app.private_actor()) AND confirmed_at IS NULL
    AND EXISTS (SELECT 1 FROM app.approval_requests a
      WHERE a.organization_id=approval_review_bindings.organization_id AND a.id=approval_id
        AND a.requested_for_user_id=approval_review_bindings.user_id AND a.status='pending'));
DROP POLICY IF EXISTS vote_audience ON app.approval_votes;
CREATE POLICY vote_audience ON app.approval_votes AS RESTRICTIVE FOR ALL TO ocw_app
  USING (EXISTS (SELECT 1 FROM app.approval_review_bindings b
    WHERE b.organization_id=approval_votes.organization_id AND b.approval_id=approval_votes.approval_id))
  WITH CHECK (user_id=(SELECT app.private_actor()) AND EXISTS (
    SELECT 1 FROM app.approval_review_bindings b JOIN app.approval_requests a
      ON a.organization_id=b.organization_id AND a.id=b.approval_id
    WHERE b.organization_id=approval_votes.organization_id AND b.approval_id=approval_votes.approval_id
      AND approval_votes.user_id=ANY(b.eligible_ids) AND b.invalidated_at IS NULL
      AND a.status='pending' AND a.expires_at>clock_timestamp()));

DO $keys$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['workspace_mcp_sources','workspace_mcp_audience']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS session_readers ON app.%I',tbl);
    EXECUTE format('CREATE POLICY session_readers ON app.%I AS RESTRICTIVE FOR ALL TO ocw_app
      USING (app.private_actor() IS NOT NULL AND app.work_session_access(work_session_id, app.private_actor())
        && ARRAY[''creator'',''device_owner'',''viewer'',''admin'']::text[])',tbl);
  END LOOP;
END
$keys$;
DROP POLICY IF EXISTS client_manager ON app.mcp_client_policies;
CREATE POLICY client_manager ON app.mcp_client_policies AS RESTRICTIVE FOR ALL TO ocw_app
  USING (EXISTS (SELECT 1 FROM app.org_members m WHERE m.organization_id=mcp_client_policies.organization_id
    AND m.user_id=app.private_actor() AND m.role='admin'))
  WITH CHECK (user_id=app.private_actor() AND EXISTS (SELECT 1 FROM app.org_members m
    WHERE m.organization_id=mcp_client_policies.organization_id AND m.user_id=app.private_actor() AND m.role='admin'));

-- Pre-tenant route by an already verified, keyed subject. The caller must re-enter withTenant and check
-- the current link, consent, scopes and exact installation and client generations again on every operation.
CREATE OR REPLACE FUNCTION app.mcp_link_route(p_issuer text,p_resource text,p_subject_key text,p_client_id text)
RETURNS TABLE(organization_id uuid,user_id uuid,link_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT l.organization_id,l.user_id,l.id
  FROM app.mcp_subject_links l
    JOIN app.mcp_client_policies p ON p.organization_id=l.organization_id AND p.id=l.policy_id
    JOIN app.mcp_installation_state s ON s.generation=p.generation AND s.enabled
    JOIN app.org_members m ON m.organization_id=l.organization_id AND m.user_id=l.user_id
  WHERE nullif(current_setting('app.organization_id',true),'') IS NULL
    AND nullif(current_setting('app.user_id',true),'') IS NULL
    AND p_subject_key ~ '^[0-9a-f]{64}$' AND l.issuer=p_issuer AND l.resource=p_resource
    AND l.subject_key=p_subject_key AND l.client_id=p_client_id AND p.client_id=l.client_id
    AND l.revoked_at IS NULL AND p.enabled AND p.revision=l.policy_revision
    AND l.generation=s.generation AND m.deactivated_at IS NULL
    AND EXISTS(SELECT 1 FROM app.mcp_user_consents c WHERE c.organization_id=l.organization_id
      AND c.user_id=l.user_id AND c.link_id=l.id AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())
$fn$;
REVOKE ALL ON FUNCTION app.mcp_link_route(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_link_route(text,text,text,text) TO ocw_app;

-- 07.35. No reviewer may synthesize the owner's confirmation or reactivate a retired binding.
CREATE OR REPLACE FUNCTION app.guard_review_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
 IF (OLD.invalidated_at IS NOT NULL AND NEW.invalidated_at IS DISTINCT FROM OLD.invalidated_at)
    OR (NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at AND
       (OLD.confirmed_at IS NOT NULL OR OLD.invalidated_at IS NOT NULL OR NOT OLD.requester_required
        OR OLD.user_id IS DISTINCT FROM app.private_actor())) THEN
   RAISE EXCEPTION 'invalid review transition' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_review_transition() FROM PUBLIC;
DROP TRIGGER IF EXISTS guard_review_transition ON app.approval_review_bindings;
CREATE TRIGGER guard_review_transition BEFORE UPDATE ON app.approval_review_bindings
 FOR EACH ROW EXECUTE FUNCTION app.guard_review_transition();

-- Removing a member, their active role or lead right invalidates outstanding assignments at the source.
-- No later restoration can revive a past vote. These triggers return no data and only narrow access.
CREATE OR REPLACE FUNCTION app.retire_review_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
 IF TG_TABLE_SCHEMA <> 'app' OR TG_TABLE_NAME NOT IN ('org_members','unit_memberships') THEN
   RAISE EXCEPTION 'invalid review source' USING ERRCODE='42501';
 END IF;
 IF TG_OP='UPDATE' THEN
   IF TG_TABLE_NAME='org_members' THEN
     IF OLD.role=NEW.role AND OLD.deactivated_at IS NOT DISTINCT FROM NEW.deactivated_at THEN RETURN NEW; END IF;
   ELSIF OLD.role=NEW.role AND OLD.unit_id=NEW.unit_id THEN RETURN NEW;
   END IF;
 END IF;
 WITH retired AS (
  UPDATE app.approval_review_bindings b SET invalidated_at=clock_timestamp()
   WHERE b.organization_id=OLD.organization_id AND b.invalidated_at IS NULL
    AND (b.user_id=OLD.user_id OR OLD.user_id=ANY(b.eligible_ids))
    AND EXISTS(SELECT 1 FROM app.approval_requests a WHERE a.organization_id=b.organization_id AND a.id=b.approval_id
      AND a.status IN ('pending','approved') AND a.consumed_at IS NULL)
   RETURNING b.approval_id
 )
 UPDATE app.approval_requests a SET expires_at=least(a.expires_at,clock_timestamp()),result_code='review_changed'
 WHERE a.organization_id=OLD.organization_id AND a.id IN (SELECT approval_id FROM retired)
   AND a.status IN ('pending','approved') AND a.consumed_at IS NULL;
 RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_review_member() FROM PUBLIC;
DROP TRIGGER IF EXISTS retire_review_member ON app.org_members;
CREATE TRIGGER retire_review_member AFTER UPDATE OF role,deactivated_at OR DELETE ON app.org_members
 FOR EACH ROW EXECUTE FUNCTION app.retire_review_member();
DROP TRIGGER IF EXISTS retire_review_lead ON app.unit_memberships;
CREATE TRIGGER retire_review_lead AFTER UPDATE OF role,unit_id OR DELETE ON app.unit_memberships
 FOR EACH ROW EXECUTE FUNCTION app.retire_review_member();

-- Grant and profile changes retire only state derived from this owner's profile, including
-- separate recipient sessions. No open-session details or sealed material leave this function.
CREATE OR REPLACE FUNCTION app.retire_profile_state(p_id uuid)
RETURNS TABLE(context_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := app.private_actor();
BEGIN
  PERFORM 1 FROM app.signin_profiles p WHERE p.organization_id=org AND p.id=p_id AND p.user_id=actor FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    SELECT c.id FROM app.browser_contexts c
    WHERE c.organization_id=org AND c.closed_at IS NULL AND (
      EXISTS(SELECT FROM app.browser_sessions s WHERE s.organization_id=org AND s.profile_id=p_id AND s.id=c.session_id)
      OR EXISTS(SELECT FROM app.signin_private_holds h WHERE h.organization_id=org AND h.profile_id=p_id
        AND h.context_id=c.id AND h.closed_at IS NULL)) ORDER BY c.id FOR UPDATE;
  UPDATE app.signin_private_holds h SET state='closed',closed_at=clock_timestamp()
    WHERE h.organization_id=org AND h.profile_id=p_id AND h.closed_at IS NULL;
  WITH retired AS (
    DELETE FROM app.browser_sessions s WHERE s.organization_id=org AND s.profile_id=p_id
    RETURNING s.secret_id,s.user_id
  )
  DELETE FROM app.secrets x USING retired r
    WHERE x.organization_id=org AND x.id=r.secret_id AND x.kind='browser_session' AND x.created_by=r.user_id;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_profile_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.retire_profile_state(uuid) TO ocw_app;

-- The application role cannot sweep another person's holds directly. A crash,
-- Stop, policy closure or expiry of the underlying page retires its single epoch.
CREATE OR REPLACE FUNCTION app.end_private_context() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF OLD.private_generation IS NOT NULL AND OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL THEN
   UPDATE app.signin_private_holds SET state='failed',closed_at=clock_timestamp()
     WHERE organization_id=OLD.organization_id AND context_id=OLD.id
       AND generation=OLD.private_generation AND closed_at IS NULL;
 END IF;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.end_private_context() FROM PUBLIC,ocw_app,ocw_auth;
DROP TRIGGER IF EXISTS end_private_context ON app.browser_contexts;
CREATE TRIGGER end_private_context AFTER UPDATE OF closed_at ON app.browser_contexts
 FOR EACH ROW EXECUTE FUNCTION app.end_private_context();

-- Use-only grants can lock the exact current revision while the service checks
-- the corresponding reservation. The projection discloses no material or owner.
CREATE OR REPLACE FUNCTION app.lock_signin_choice(p_id uuid,p_revision integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE
 org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
 actor uuid:=app.private_actor();
 profile app.signin_profiles%rowtype;
BEGIN
 IF actor IS NULL THEN RETURN false; END IF;
 SELECT p.* INTO profile FROM app.signin_profiles p WHERE p.organization_id=org AND p.id=p_id
  AND p.revision=p_revision AND p.revoked_at IS NULL AND p.expires_at>clock_timestamp()
  AND (p.user_id=actor OR (p.kind='shared' AND EXISTS (
   SELECT 1 FROM app.signin_profile_grants g WHERE g.organization_id=org AND g.profile_id=p.id AND g.user_id=p.user_id
    AND g.recipient_id=actor AND g.revision=p.revision AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp())))
  FOR SHARE;
 IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.org_members m WHERE m.organization_id=org
   AND m.user_id=profile.user_id AND m.deactivated_at IS NULL) THEN RETURN false; END IF;
 IF profile.user_id=actor THEN RETURN true; END IF;
 PERFORM 1 FROM app.signin_profile_grants g WHERE g.organization_id=org AND g.profile_id=p_id
  AND g.user_id=profile.user_id AND g.recipient_id=actor AND g.revision=p_revision
  AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp() FOR SHARE;
 RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.lock_signin_choice(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_signin_choice(uuid,integer) TO ocw_app;

-- Only the current, personally confirmed reservation can resolve the server-side
-- owner for the verifier. No secret, address or external identity is returned.
CREATE OR REPLACE FUNCTION app.signin_held_owner(p_generation uuid,p_session uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT p.user_id FROM app.signin_private_holds h
 JOIN app.signin_profiles p ON p.organization_id=h.organization_id AND p.id=h.profile_id AND p.revision=h.revision
 JOIN app.browser_contexts c ON c.organization_id=h.organization_id AND c.id=h.context_id
 JOIN app.browser_signin_requests r ON r.organization_id=h.organization_id AND r.id=h.request_id AND r.context_id=c.id
 JOIN app.agent_turns t ON t.organization_id=h.organization_id AND t.event_id=r.event_id AND t.stopped_at IS NULL
 WHERE h.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND h.user_id=app.private_actor() AND h.session_id=p_session AND h.generation=p_generation
   AND h.state IN ('verifying','checking_factor','checking_mail') AND h.closed_at IS NULL
   AND c.private_generation=h.generation AND c.controller_user_id=h.user_id AND c.closed_at IS NULL
   AND c.requested_for_user_id=h.user_id AND r.requester_user_id=h.user_id AND r.status='signing_in'
   AND c.agent_id=h.agent_id AND r.agent_id=h.agent_id AND t.agent_id=h.agent_id AND t.user_id=h.user_id
   AND c.host=r.host AND p.origin='https://'||c.host AND c.secure AND p.revoked_at IS NULL
   AND least(h.expires_at,p.expires_at,c.lease_expires_at,r.expires_at)>clock_timestamp()
   AND (p.user_id=h.user_id OR (p.kind='shared' AND EXISTS (
     SELECT 1 FROM app.signin_profile_grants g WHERE g.organization_id=p.organization_id
      AND g.profile_id=p.id AND g.revision=p.revision AND g.user_id=p.user_id AND g.recipient_id=h.user_id
      AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp())))
$fn$;
REVOKE ALL ON FUNCTION app.signin_held_owner(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.signin_held_owner(uuid,uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.signin_session_active(p_session uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT EXISTS(
  SELECT FROM app.browser_sessions s
  JOIN app.signin_profiles p ON p.organization_id=s.organization_id AND p.id=s.profile_id AND p.revision=s.profile_revision
  JOIN app.sandbox_policies b ON b.organization_id=s.organization_id AND b.enabled AND b.killed_at IS NULL
  JOIN app.org_members o ON o.organization_id=s.organization_id AND o.user_id=p.user_id AND o.deactivated_at IS NULL
  JOIN app.org_members a ON a.organization_id=s.organization_id AND a.user_id=s.user_id AND a.deactivated_at IS NULL
  WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.user_id=app.private_actor()
    AND s.id=p_session AND p.origin='https://'||s.site_key AND p.revoked_at IS NULL
    AND p.service_id='ocw-signin-fixture' AND p.service_revision=1
    AND least(s.expires_at,p.expires_at,p.issued_at + make_interval(days=>b.browser_session_max_days),
      s.created_at + make_interval(days=>b.browser_session_max_days))>clock_timestamp()
    AND (p.user_id=s.user_id OR (p.kind='shared' AND EXISTS (
      SELECT FROM app.signin_profile_grants g WHERE g.organization_id=p.organization_id AND g.profile_id=p.id
       AND g.user_id=p.user_id AND g.recipient_id=s.user_id AND g.revision=p.revision
       AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp())))
 )
$fn$;
REVOKE ALL ON FUNCTION app.signin_session_active(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.signin_session_active(uuid) TO ocw_app;

-- A Work Zone seal and a bot seal use different AAD. Also refuse a misplaced
-- reference at the row boundary, including writes, replacement and deletion.
DROP POLICY IF EXISTS work_browser_material ON app.work_browser_signins;
CREATE POLICY work_browser_material ON app.work_browser_signins AS RESTRICTIVE FOR ALL TO ocw_app
  USING (EXISTS (SELECT FROM app.secrets x WHERE x.organization_id=work_browser_signins.organization_id
    AND x.id=work_browser_signins.secret_id AND x.created_by=work_browser_signins.user_id
    AND x.kind='browser_session' AND x.name='work_browser_signin'));

-- Retain an idempotent physical close until the broker acknowledges it. This is
-- also armed by an FK cascade when its derived session vanishes first.
CREATE OR REPLACE FUNCTION app.track_private_close() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL AND (OLD.private_generation IS NOT NULL OR EXISTS(
   SELECT FROM app.browser_sessions s WHERE s.organization_id=OLD.organization_id AND s.id=OLD.session_id
     AND (s.profile_id IS NOT NULL OR s.pending))) THEN
   NEW.private_close_pending := true;
 END IF;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.track_private_close() FROM PUBLIC,ocw_app,ocw_auth;
DROP TRIGGER IF EXISTS track_private_close ON app.browser_contexts;
CREATE TRIGGER track_private_close BEFORE UPDATE OF closed_at ON app.browser_contexts
 FOR EACH ROW EXECUTE FUNCTION app.track_private_close();

CREATE OR REPLACE FUNCTION app.end_derived_contexts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF OLD.profile_id IS NOT NULL OR OLD.pending THEN
   UPDATE app.browser_contexts SET state='ended',end_reason='access_lost',closed_at=clock_timestamp(),
     paused_for=NULL,held_until=NULL,controller_user_id=NULL,lease_expires_at=NULL,lease_input=false,
     private_close_pending=true
     WHERE organization_id=OLD.organization_id AND session_id=OLD.id AND closed_at IS NULL;
 END IF;
 RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION app.end_derived_contexts() FROM PUBLIC,ocw_app,ocw_auth;
DROP TRIGGER IF EXISTS end_derived_contexts ON app.browser_sessions;
CREATE TRIGGER end_derived_contexts BEFORE DELETE ON app.browser_sessions
 FOR EACH ROW EXECUTE FUNCTION app.end_derived_contexts();

-- ADR-0152: a sign-in request that ends, on any path, keeps nothing of what the person was typing. Its step goes, its
-- sealed draft goes, and its placeholder session goes, which first closes the page (`end_derived_contexts`): a page where
-- something was typed never stays open for a sign-in that did not succeed. A success has already moved the page to the
-- site's own session, so no placeholder is left to close it. Never touches a session that is not a placeholder.
CREATE OR REPLACE FUNCTION app.end_signin_request() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF TG_OP='UPDATE' THEN
   IF OLD.status NOT IN ('waiting','signing_in') OR NEW.status IN ('waiting','signing_in') THEN RETURN NULL; END IF;
   UPDATE app.browser_signin_requests SET step=NULL,claimed_at=NULL
    WHERE organization_id=OLD.organization_id AND id=OLD.id;
 END IF;
 DELETE FROM app.browser_sessions s
  WHERE s.organization_id=OLD.organization_id AND s.pending AND s.user_id=OLD.requester_user_id
    AND s.id=CASE WHEN TG_OP='UPDATE' THEN NEW.session_id ELSE OLD.session_id END;
 DELETE FROM app.secrets x
  WHERE x.organization_id=OLD.organization_id AND x.kind='signin_profile' AND x.created_by=OLD.requester_user_id
    AND x.id=CASE WHEN TG_OP='UPDATE' THEN NEW.draft_secret_id ELSE OLD.draft_secret_id END;
 RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.end_signin_request() FROM PUBLIC,ocw_app,ocw_auth;
DROP TRIGGER IF EXISTS end_signin_request ON app.browser_signin_requests;
CREATE TRIGGER end_signin_request AFTER UPDATE OF status OR DELETE ON app.browser_signin_requests
 FOR EACH ROW EXECUTE FUNCTION app.end_signin_request();

-- Internal only. The preceding triggers retire the page and its lease before
-- foreign keys can detach the session. No ordinary member sign-in is touched.
CREATE OR REPLACE FUNCTION app.retire_stale_signins(org uuid,cutoff timestamptz,disable boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE n integer;
BEGIN
 UPDATE app.browser_contexts c SET state='ended',end_reason='access_lost',closed_at=clock_timestamp(),
   paused_for=NULL,held_until=NULL,controller_user_id=NULL,lease_expires_at=NULL,lease_input=false,
   private_close_pending=true
 WHERE c.organization_id=org AND c.closed_at IS NULL AND c.private_generation IS NOT NULL
 AND EXISTS(SELECT FROM app.signin_private_holds h
    JOIN app.signin_profiles p ON p.organization_id=h.organization_id AND p.id=h.profile_id
    WHERE h.organization_id=org AND h.context_id=c.id AND h.generation=c.private_generation
    AND (disable OR p.revoked_at IS NOT NULL OR p.revision<>h.revision OR p.expires_at<=cutoff
      OR (h.user_id<>p.user_id AND NOT EXISTS(SELECT FROM app.signin_profile_grants g
       WHERE g.organization_id=org AND g.profile_id=p.id AND g.revision=p.revision AND g.recipient_id=h.user_id
         AND g.revoked_at IS NULL AND g.expires_at>cutoff))));
 WITH retired AS (
   DELETE FROM app.browser_sessions s USING app.signin_profiles p
    WHERE s.organization_id=org AND p.organization_id=org AND p.id=s.profile_id
    AND (disable OR p.revoked_at IS NOT NULL OR p.revision<>s.profile_revision
      OR least(s.expires_at,p.expires_at)<=cutoff
      OR (s.user_id<>p.user_id AND NOT EXISTS(SELECT FROM app.signin_profile_grants g
        WHERE g.organization_id=org AND g.profile_id=p.id AND g.revision=p.revision AND g.recipient_id=s.user_id
          AND g.revoked_at IS NULL AND g.expires_at>cutoff)))
    RETURNING s.secret_id,s.user_id
 )
 DELETE FROM app.secrets x USING retired r
  WHERE x.organization_id=org AND x.id=r.secret_id AND x.kind='browser_session' AND x.created_by=r.user_id;
 GET DIAGNOSTICS n = ROW_COUNT;
 RETURN n;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_stale_signins(uuid,timestamptz,boolean) FROM PUBLIC,ocw_app,ocw_auth;

CREATE OR REPLACE FUNCTION app.expire_derived_sessions(p_now timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
BEGIN
 IF org IS NULL OR nullif(current_setting('app.user_id',true),'') IS NOT NULL THEN RETURN 0; END IF;
 RETURN app.retire_stale_signins(org,p_now,false);
END
$fn$;
REVOKE ALL ON FUNCTION app.expire_derived_sessions(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expire_derived_sessions(timestamptz) TO ocw_app;

-- Rights lost at deactivation or an earlier cutoff never return by changing
-- policy back or reactivating a membership.
CREATE OR REPLACE FUNCTION app.retire_signin_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF TG_OP='DELETE' OR (NEW.deactivated_at IS NOT NULL AND OLD.deactivated_at IS NULL) THEN
   UPDATE app.signin_profiles SET revoked_at=clock_timestamp()
    WHERE organization_id=OLD.organization_id AND user_id=OLD.user_id AND revoked_at IS NULL;
   UPDATE app.signin_profile_grants SET revoked_at=clock_timestamp()
    WHERE organization_id=OLD.organization_id AND (recipient_id=OLD.user_id OR user_id=OLD.user_id)
     AND revoked_at IS NULL;
   PERFORM app.retire_stale_signins(OLD.organization_id,clock_timestamp(),false);
 END IF;
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_signin_member() FROM PUBLIC,ocw_app,ocw_auth;
DROP TRIGGER IF EXISTS retire_signin_member ON app.org_members;
CREATE TRIGGER retire_signin_member BEFORE UPDATE OF deactivated_at OR DELETE ON app.org_members
 FOR EACH ROW EXECUTE FUNCTION app.retire_signin_member();

CREATE OR REPLACE FUNCTION app.reduce_signin_cutoff() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid := COALESCE(NEW.organization_id,OLD.organization_id);
BEGIN
 IF TG_OP='DELETE' THEN
   PERFORM app.retire_stale_signins(org,clock_timestamp(),true);
   RETURN OLD;
 END IF;
 IF TG_OP='INSERT' OR NEW.browser_session_max_days<OLD.browser_session_max_days THEN
   UPDATE app.signin_profiles SET expires_at=issued_at+make_interval(days=>NEW.browser_session_max_days)
    WHERE organization_id=org AND expires_at>issued_at+make_interval(days=>NEW.browser_session_max_days);
   UPDATE app.signin_profile_grants g SET expires_at=p.expires_at FROM app.signin_profiles p
    WHERE p.organization_id=org AND g.organization_id=org AND g.profile_id=p.id AND g.expires_at>p.expires_at;
   UPDATE app.browser_sessions s
    SET expires_at=least(p.expires_at,s.created_at+make_interval(days=>NEW.browser_session_max_days))
    FROM app.signin_profiles p WHERE s.organization_id=org AND p.organization_id=org AND p.id=s.profile_id
     AND s.expires_at>least(p.expires_at,s.created_at+make_interval(days=>NEW.browser_session_max_days));
 END IF;
 PERFORM app.retire_stale_signins(org,clock_timestamp(),NOT NEW.enabled OR NEW.killed_at IS NOT NULL);
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.reduce_signin_cutoff() FROM PUBLIC,ocw_app,ocw_auth;
DROP TRIGGER IF EXISTS reduce_signin_cutoff ON app.sandbox_policies;
CREATE TRIGGER reduce_signin_cutoff AFTER INSERT OR UPDATE OF browser_session_max_days,enabled,killed_at OR DELETE
 ON app.sandbox_policies FOR EACH ROW EXECUTE FUNCTION app.reduce_signin_cutoff();

-- ADR-0071. Membership in the original reader set is necessary for every role, including
-- creators and administrators. The application must also reauthorize every version below.
-- Session actors can populate the initial ceiling exactly once, before mcp_bound turns true.
DROP POLICY IF EXISTS freeze_readers ON app.workspace_mcp_audience;
CREATE POLICY freeze_readers ON app.workspace_mcp_audience AS RESTRICTIVE FOR INSERT TO ocw_app
  WITH CHECK (EXISTS (SELECT FROM app.work_sessions s
    WHERE s.id=work_session_id AND s.organization_id=workspace_mcp_audience.organization_id
      AND NOT s.mcp_bound));

CREATE OR REPLACE FUNCTION app.mcp_source_refs(p_session uuid, p_viewer uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('sourceKind',r.source_kind,'sourceId',r.source_id,
      'sourceType',r.source_type,'sourceVersion',r.source_version,'parentId',r.parent_id,'tainted',r.tainted))
    FROM app.workspace_mcp_sources r WHERE r.organization_id=s.organization_id AND r.work_session_id=s.id),'[]'::jsonb)
    FROM app.work_sessions s
    WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.id=p_session AND s.mcp_bound
      AND 'mcp_bound'=ANY(app.work_session_access(p_session,p_viewer))
      AND (nullif(current_setting('app.user_id',true),'') IS NULL OR
        app.work_session_access(p_session,app.private_actor()) && ARRAY['creator','creator_left','viewer','device_owner','admin']);
$fn$;
REVOKE ALL ON FUNCTION app.mcp_source_refs(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_source_refs(uuid, uuid) TO ocw_app;

-- The owning module needs the ids to hold subscriptions in its own change transaction.
CREATE OR REPLACE FUNCTION app.mcp_dependents(p_kind text, p_id uuid)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT DISTINCT r.work_session_id FROM app.workspace_mcp_sources r
    WHERE r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND ((r.source_kind=p_kind AND r.source_id=p_id)
        OR (p_kind='conversation' AND r.source_kind IN ('message','task','agent','file') AND r.parent_id=p_id)
        OR (p_kind='scope' AND r.source_kind IN ('file','memory') AND r.parent_id=p_id)
        OR (p_kind='message' AND (
          (r.source_kind='task' AND EXISTS(SELECT FROM app.bot_tasks t WHERE t.organization_id=r.organization_id AND t.id=r.source_id AND t.thread_root_id=p_id))
          OR (r.source_kind='file' AND r.source_type='attachment' AND EXISTS (
            SELECT FROM app.attachments a LEFT JOIN app.messages m ON m.organization_id=a.organization_id AND m.id=a.message_id
            WHERE a.organization_id=r.organization_id AND a.id=r.source_id AND (a.message_id=p_id OR m.thread_id=p_id))))));
$fn$;
REVOKE ALL ON FUNCTION app.mcp_dependents(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_dependents(text, uuid) TO ocw_app;

-- A removal is monotone. Rejoining never reinstates access to the retained transcript.
CREATE OR REPLACE FUNCTION app.mcp_narrow_readers(p_session uuid, p_keep uuid[])
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH lost AS (
    DELETE FROM app.workspace_mcp_audience a
    WHERE a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND a.work_session_id=p_session
      AND NOT (a.user_id=ANY(p_keep))
      AND app.work_session_access(p_session,app.private_actor()) && ARRAY['creator','viewer','device_owner','admin','project_lead']
    RETURNING a.organization_id, a.work_session_id
  )
  UPDATE app.work_sessions s SET mcp_generation=NULL FROM lost
   WHERE s.id=lost.work_session_id AND s.organization_id=lost.organization_id AND s.mcp_generation IS NOT NULL;
$fn$;
REVOKE ALL ON FUNCTION app.mcp_narrow_readers(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_narrow_readers(uuid, uuid[]) TO ocw_app;

CREATE OR REPLACE FUNCTION app.mcp_member_lost()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE removed uuid;
BEGIN
  IF TG_TABLE_NAME='conversation_members' THEN
    IF OLD.member_kind<>'user' THEN RETURN OLD; END IF;
    removed:=OLD.member_id;
    WITH lost AS (
      DELETE FROM app.workspace_mcp_audience a
        WHERE a.organization_id=OLD.organization_id AND a.user_id=removed
          AND EXISTS (SELECT FROM app.workspace_mcp_sources r WHERE r.organization_id=a.organization_id
            AND r.work_session_id=a.work_session_id
            AND ((r.source_kind='conversation' AND r.source_id=OLD.conversation_id)
              OR (r.source_kind IN ('message','task','agent','file') AND r.parent_id=OLD.conversation_id)))
        RETURNING a.organization_id,a.work_session_id
    )
    UPDATE app.work_sessions s SET mcp_generation=NULL FROM lost
      WHERE s.organization_id=lost.organization_id AND s.id=lost.work_session_id AND s.mcp_generation IS NOT NULL;
  ELSE
    WITH lost AS (
      DELETE FROM app.workspace_mcp_audience a WHERE a.organization_id=OLD.organization_id AND a.user_id=OLD.user_id
        RETURNING a.organization_id,a.work_session_id
    )
    UPDATE app.work_sessions s SET mcp_generation=NULL FROM lost
      WHERE s.organization_id=lost.organization_id AND s.id=lost.work_session_id AND s.mcp_generation IS NOT NULL;
  END IF;
  RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION app.mcp_member_lost() FROM PUBLIC;
DROP TRIGGER IF EXISTS mcp_member_lost ON app.conversation_members;
CREATE TRIGGER mcp_member_lost AFTER DELETE ON app.conversation_members
  FOR EACH ROW EXECUTE FUNCTION app.mcp_member_lost();
DROP TRIGGER IF EXISTS mcp_member_lost ON app.org_members;
CREATE TRIGGER mcp_member_lost AFTER UPDATE OF deactivated_at ON app.org_members
  FOR EACH ROW WHEN (NEW.deactivated_at IS NOT NULL) EXECUTE FUNCTION app.mcp_member_lost();

CREATE OR REPLACE FUNCTION app.retain_mcp_ceiling()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF OLD.mcp_bound AND NOT NEW.mcp_bound OR OLD.mcp_tainted AND NOT NEW.mcp_tainted THEN
    RAISE EXCEPTION 'Workspace context cannot be widened';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.retain_mcp_ceiling() FROM PUBLIC;
DROP TRIGGER IF EXISTS retain_mcp_ceiling ON app.work_sessions;
CREATE TRIGGER retain_mcp_ceiling BEFORE UPDATE OF mcp_bound,mcp_tainted ON app.work_sessions
  FOR EACH ROW EXECUTE FUNCTION app.retain_mcp_ceiling();

-- The ordinary stream authorizer still decides all subscriptions. A direct user read of
-- a retained transcript must also remain inside its original ceiling, just like its prompts.
CREATE OR REPLACE FUNCTION app.mcp_stream_reader(p_topic text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE WHEN nullif(current_setting('app.user_id',true),'') IS NULL
    OR p_topic !~ '^ws:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN true
  ELSE NOT EXISTS (
    SELECT FROM app.work_sessions s WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND s.id=substring(p_topic from 4)::uuid AND s.mcp_bound
      AND NOT (app.work_session_access(s.id,app.private_actor()) && ARRAY['creator','creator_left','viewer','device_owner','admin'])
  ) END;
$fn$;
REVOKE ALL ON FUNCTION app.mcp_stream_reader(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_stream_reader(text) TO ocw_app;
DROP POLICY IF EXISTS retained_session ON app.stream_events;
CREATE POLICY retained_session ON app.stream_events AS RESTRICTIVE FOR SELECT TO ocw_app
  USING (stream_id NOT LIKE 'ws:%' OR app.mcp_stream_reader(stream_id));

-- A projection cannot silently adopt a new body or parent. A version loss retires
-- the original transcript for all its readers and clears the executing generation.
CREATE OR REPLACE FUNCTION app.retire_mcp_message()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  WITH lost AS (
    DELETE FROM app.workspace_mcp_audience a WHERE a.organization_id=OLD.organization_id
      AND EXISTS (SELECT FROM app.workspace_mcp_sources r WHERE r.organization_id=a.organization_id
        AND r.work_session_id=a.work_session_id AND (
          (r.source_kind='message' AND r.source_id=OLD.id)
          OR (r.source_kind='task' AND EXISTS(SELECT FROM app.bot_tasks t WHERE t.organization_id=r.organization_id AND t.id=r.source_id AND t.thread_root_id=OLD.id))
          OR (r.source_kind='file' AND r.source_type='attachment' AND EXISTS(
            SELECT FROM app.attachments f LEFT JOIN app.messages m ON m.organization_id=f.organization_id AND m.id=f.message_id
            WHERE f.organization_id=r.organization_id AND f.id=r.source_id AND (f.message_id=OLD.id OR m.thread_id=OLD.id)))))
      RETURNING a.organization_id,a.work_session_id
  )
  UPDATE app.work_sessions s SET mcp_generation=NULL FROM lost
    WHERE s.organization_id=lost.organization_id AND s.id=lost.work_session_id AND s.mcp_generation IS NOT NULL;
  RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_mcp_message() FROM PUBLIC;
DROP TRIGGER IF EXISTS retire_mcp_message ON app.messages;
CREATE TRIGGER retire_mcp_message AFTER UPDATE OF body,edited_at,deleted_at,thread_id,conversation_id,status OR DELETE
  ON app.messages FOR EACH ROW EXECUTE FUNCTION app.retire_mcp_message();

-- A delayed approval still needs the same local link and resource. The caller is
-- always the proposal's original member. Return only the approving manager's ID.
CREATE OR REPLACE FUNCTION app.mcp_active_consent(
 p_link uuid,p_revision integer,p_policy uuid,p_generation integer,p_scope text,p_resource uuid)
RETURNS uuid LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT p.user_id FROM app.mcp_subject_links l
 JOIN app.mcp_client_policies p ON p.organization_id=l.organization_id AND p.id=l.policy_id AND p.client_id=l.client_id
 JOIN app.mcp_installation_state s ON s.generation=p.generation AND s.enabled
 JOIN app.org_members m ON m.organization_id=p.organization_id AND m.user_id=p.user_id
 JOIN app.mcp_user_consents c ON c.organization_id=l.organization_id AND c.user_id=l.user_id AND c.link_id=l.id
 WHERE l.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND l.user_id=app.private_actor() AND l.id=p_link AND l.policy_id=p_policy AND l.generation=p_generation
   AND l.generation=s.generation AND l.policy_revision=p.revision AND l.revoked_at IS NULL
   AND m.role='admin' AND m.deactivated_at IS NULL AND p.enabled
   AND c.revision=p_revision AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()
   AND c.cutoff>=greatest(p.cutoff,l.cutoff) AND p_scope=ANY(c.scopes) AND p_scope=ANY(p.scopes)
   AND EXISTS(SELECT FROM unnest(c.resource_ids,c.resource_kinds) r(id,k) WHERE r.id=p_resource AND r.k='scope')
   AND EXISTS(SELECT FROM unnest(p.resource_ids,p.resource_kinds) r(id,k) WHERE r.id=p_resource AND r.k='scope')
 FOR SHARE OF p,l,c,m,s
$fn$;
REVOKE ALL ON FUNCTION app.mcp_active_consent(uuid,integer,uuid,integer,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_active_consent(uuid,integer,uuid,integer,text,uuid) TO ocw_app;

-- A changed or removed note permanently retires that projection, just as editing
-- a message does. Reusing the name or restoring an older revision cannot reopen it.
CREATE OR REPLACE FUNCTION app.retire_mcp_dependency()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 WITH lost AS (
   DELETE FROM app.workspace_mcp_audience a WHERE a.organization_id=OLD.organization_id
    AND EXISTS(SELECT FROM app.workspace_mcp_sources r WHERE r.organization_id=a.organization_id
      AND r.work_session_id=a.work_session_id AND r.source_kind=TG_ARGV[0] AND r.source_id=OLD.id)
    RETURNING a.organization_id,a.work_session_id
 )
 UPDATE app.work_sessions s SET mcp_generation=NULL FROM lost
  WHERE s.organization_id=lost.organization_id AND s.id=lost.work_session_id AND s.mcp_generation IS NOT NULL;
 RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_mcp_dependency() FROM PUBLIC;
DROP TRIGGER IF EXISTS retire_mcp_note ON app.memory_files;
CREATE TRIGGER retire_mcp_note AFTER UPDATE OF version,path,scope_id,deleted_at,content OR DELETE ON app.memory_files
 FOR EACH ROW EXECUTE FUNCTION app.retire_mcp_dependency('memory');

DROP TRIGGER IF EXISTS retire_mcp_saved ON app.saved_files;
CREATE TRIGGER retire_mcp_saved AFTER UPDATE OF version, name, object_key, sha256 OR DELETE ON app.saved_files
 FOR EACH ROW EXECUTE FUNCTION app.retire_mcp_dependency('file');
DROP TRIGGER IF EXISTS retire_mcp_upload ON app.attachments;
CREATE TRIGGER retire_mcp_upload AFTER UPDATE OF message_id, conversation_id, status, deleted_at, purged_at, sha256 OR DELETE ON app.attachments
 FOR EACH ROW EXECUTE FUNCTION app.retire_mcp_dependency('file');
DROP TRIGGER IF EXISTS retire_mcp_task ON app.bot_tasks;
CREATE TRIGGER retire_mcp_task AFTER UPDATE OF conversation_id,thread_root_id,agent_id,requester_user_id,kind OR DELETE ON app.bot_tasks
 FOR EACH ROW EXECUTE FUNCTION app.retire_mcp_dependency('task');

-- Mini apps (ADR-0073). Every policy is restrictive on top of tenant_isolation. A NULL actor
-- cannot enumerate even app names. These helpers only test the current actor and this tenant.
CREATE OR REPLACE FUNCTION app.mini_app_actor(p_admin boolean DEFAULT false)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT user_id FROM app.org_members
  WHERE organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    AND user_id=nullif(current_setting('app.user_id',true),'')::uuid
    AND deactivated_at IS NULL AND (NOT p_admin OR role='admin')
$$;

CREATE OR REPLACE FUNCTION app.mini_app_target(p_kind text,p_target uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH me AS (SELECT app.mini_app_actor() actor, nullif(current_setting('app.organization_id',true),'')::uuid org)
  SELECT actor IS NOT NULL AND CASE p_kind
    WHEN 'person' THEN p_target=actor
    WHEN 'organization' THEN p_target=org
    WHEN 'team' THEN EXISTS (
      SELECT 1 FROM app.unit_memberships m JOIN app.org_units u ON u.organization_id=m.organization_id AND u.id=m.unit_id
      WHERE m.organization_id=org AND m.unit_id=p_target AND m.user_id=actor AND u.kind='team')
    ELSE false END FROM me
$$;

-- Mode and the original author are rechecked for BOTH row images of a write. Author fields are
-- never taken from a JSON value. Reviewers and admins have no implicit collection rights.
CREATE OR REPLACE FUNCTION app.mini_app_right(p_app uuid,p_collection uuid,p_operation text,p_author uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH me AS (SELECT app.mini_app_actor() actor, nullif(current_setting('app.organization_id',true),'')::uuid org)
  SELECT EXISTS(
    SELECT 1 FROM me JOIN app.mini_app_heads h ON h.organization_id=org AND h.app_id=p_app AND h.active
    JOIN app.mini_app_grants g ON g.organization_id=org AND g.app_id=p_app
    JOIN app.mini_app_rights r ON r.organization_id=org AND r.app_id=p_app AND r.grant_id=g.id AND r.collection_id=p_collection
    JOIN app.mini_app_collections c ON c.organization_id=org AND c.app_id=p_app AND c.id=p_collection AND c.active
    WHERE app.mini_app_target(g.target_kind,g.target_id) AND CASE
      WHEN p_operation='receive' THEN c.source='submissions' AND r.recipient
      WHEN p_operation='read' THEN c.source='documents' AND NOT r.recipient AND (c.mode<>'personal' OR p_author=actor)
      WHEN p_operation='write' THEN c.source='documents' AND NOT r.recipient AND r.can_write AND (c.mode='shared' OR p_author=actor)
      ELSE false END)
$$;

CREATE OR REPLACE FUNCTION app.mini_app_reviewer(p_app uuid,p_version uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT EXISTS(SELECT 1 FROM app.mini_app_reviews r
    WHERE r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND r.app_id=p_app
    AND (p_version IS NULL OR r.version_id=p_version) AND r.status='pending' AND r.expires_at>statement_timestamp()
    AND r.requested_by<>app.mini_app_actor() AND app.mini_app_actor(true)=ANY(r.reviewers))
$$;

CREATE OR REPLACE FUNCTION app.mini_app_visible(p_app uuid,p_version uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  WITH me AS (SELECT app.mini_app_actor() actor, nullif(current_setting('app.organization_id',true),'')::uuid org)
  SELECT actor IS NOT NULL AND (
    app.mini_app_reviewer(p_app,p_version)
    OR (p_version IS NULL AND EXISTS (SELECT 1 FROM app.mini_apps a WHERE a.organization_id=org AND a.id=p_app AND a.created_by=actor))
    OR EXISTS (SELECT 1 FROM app.mini_app_heads h JOIN app.mini_app_releases r ON r.organization_id=h.organization_id AND r.app_id=h.app_id
      WHERE h.organization_id=org AND h.app_id=p_app AND (p_version IS NULL OR r.version_id=p_version)
        AND (app.mini_app_actor(true) IS NOT NULL OR
          (h.active AND r.id=h.release_id AND (
             EXISTS (SELECT 1 FROM app.mini_apps a WHERE a.organization_id=org AND a.id=p_app AND a.created_by=actor)
             OR EXISTS (SELECT 1 FROM app.mini_app_grants g
               WHERE g.organization_id=org AND g.app_id=p_app AND app.mini_app_target(g.target_kind,g.target_id))))))
  ) FROM me
$$;

CREATE OR REPLACE FUNCTION app.mini_app_stage_review(p_app uuid,p_stage uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT EXISTS(SELECT 1 FROM app.mini_app_versions v
    WHERE v.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND v.app_id=p_app AND v.stage_id=p_stage AND app.mini_app_reviewer(p_app,v.id))
$$;

-- No direct read of retained values, attempts, or installation and usage
-- counters. Narrow procedures below own these rows. Keep SELECT for an empty RLS-protected result.
DO $$
DECLARE
  spec record;
  fn regprocedure;
BEGIN
  FOR fn IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='app' AND p.proname IN ('mini_app_actor','mini_app_target','mini_app_right','mini_app_reviewer',
                                        'mini_app_visible','mini_app_stage_review')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ocw_app',fn);
  END LOOP;
  FOR spec IN SELECT * FROM (VALUES
    ('mini_apps','created_by=app.mini_app_actor() OR app.mini_app_visible(id)','created_by=app.mini_app_actor() OR app.mini_app_actor(true) IS NOT NULL'),
    ('mini_app_stages','author_id=app.mini_app_actor() OR app.mini_app_stage_review(app_id,id)','author_id=app.mini_app_actor()'),
    ('mini_app_versions','author_id=app.mini_app_actor() OR app.mini_app_visible(app_id,id)','author_id=app.mini_app_actor() AND app.mini_app_visible(app_id)'),
    ('mini_app_drafts','author_id=app.mini_app_actor() OR app.mini_app_reviewer(app_id,version_id)','author_id=app.mini_app_actor() OR app.mini_app_reviewer(app_id,version_id)'),
    ('mini_app_reviews','requested_by=app.mini_app_actor() OR app.mini_app_actor(true)=ANY(reviewers)','requested_by=app.mini_app_actor() OR app.mini_app_actor(true)=ANY(reviewers)'),
    ('mini_app_releases','app.mini_app_visible(app_id,version_id) OR app.mini_app_reviewer(app_id,NULL)','published_by=app.mini_app_actor(true)'),
    ('mini_app_heads','app.mini_app_visible(app_id)','app.mini_app_actor(true) IS NOT NULL'),
    ('mini_app_collections','app.mini_app_visible(app_id)','app.mini_app_actor(true) IS NOT NULL'),
    ('mini_app_grants','app.mini_app_actor(true) IS NOT NULL OR app.mini_app_target(target_kind,target_id)','granted_by=app.mini_app_actor(true)'),
    ('mini_app_rights','app.mini_app_actor(true) IS NOT NULL OR EXISTS (SELECT 1 FROM app.mini_app_grants g WHERE g.id=grant_id AND g.app_id=mini_app_rights.app_id)','app.mini_app_actor(true) IS NOT NULL'),
    ('mini_app_mounts','user_id=app.mini_app_actor()','user_id=app.mini_app_actor() AND app.mini_app_visible(app_id)'),
    ('mini_app_receipts','user_id=app.mini_app_actor()','user_id=app.mini_app_actor() AND app.mini_app_visible(app_id)'),
    ('mini_app_cursors','user_id=app.mini_app_actor()','user_id=app.mini_app_actor() AND app.mini_app_visible(app_id)'),
    ('mini_app_cards','(kind=''mini_app'' AND app.mini_app_visible(app_id)) OR app.mini_app_reviewer(app_id,version_id) OR EXISTS (SELECT 1 FROM app.mini_app_drafts d WHERE d.version_id=mini_app_cards.version_id AND d.author_id=app.mini_app_actor())','app.mini_app_actor() IS NOT NULL'),
    ('mini_app_links','false','false'),
    ('mini_app_snapshots','false','false'),
    ('mini_app_submissions','app.mini_app_right(app_id,collection_id,''receive'',NULL)','false'),
    ('mini_app_retained','false','false'),
    ('mini_app_usage','false','false'),
    ('mini_app_attempts','false','false')
  ) AS p(tbl,access,write_check)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS mini_app_scope ON app.%I',spec.tbl);
    EXECUTE format('CREATE POLICY mini_app_scope ON app.%I AS RESTRICTIVE FOR ALL USING (%s) WITH CHECK (%s)',
      spec.tbl,spec.access,spec.write_check);
  END LOOP;
END
$$;

DROP POLICY IF EXISTS mini_app_read ON app.mini_app_documents;
CREATE POLICY mini_app_read ON app.mini_app_documents AS RESTRICTIVE FOR SELECT
  USING (app.mini_app_right(app_id,collection_id,'read',author_id));
DROP POLICY IF EXISTS mini_app_create ON app.mini_app_documents;
CREATE POLICY mini_app_create ON app.mini_app_documents AS RESTRICTIVE FOR INSERT
  WITH CHECK (author_id=app.mini_app_actor() AND version=1 AND app.mini_app_right(app_id,collection_id,'write',author_id));
DROP POLICY IF EXISTS mini_app_change ON app.mini_app_documents;
CREATE POLICY mini_app_change ON app.mini_app_documents AS RESTRICTIVE FOR UPDATE
  USING (app.mini_app_right(app_id,collection_id,'write',author_id))
  WITH CHECK (app.mini_app_right(app_id,collection_id,'write',author_id));
DROP POLICY IF EXISTS mini_app_remove ON app.mini_app_documents;
CREATE POLICY mini_app_remove ON app.mini_app_documents AS RESTRICTIVE FOR DELETE
  USING (app.mini_app_right(app_id,collection_id,'write',author_id));
-- DELETE has no WITH CHECK. A grantee is never a grant administrator.
DROP POLICY IF EXISTS mini_app_admin_remove ON app.mini_app_grants;
CREATE POLICY mini_app_admin_remove ON app.mini_app_grants AS RESTRICTIVE FOR DELETE USING (app.mini_app_actor(true) IS NOT NULL);
DROP POLICY IF EXISTS mini_app_admin_remove ON app.mini_app_rights;
CREATE POLICY mini_app_admin_remove ON app.mini_app_rights AS RESTRICTIVE FOR DELETE USING (app.mini_app_actor(true) IS NOT NULL);

REVOKE UPDATE, DELETE, TRUNCATE ON app.mini_app_versions,app.mini_app_releases,app.mini_app_retained,app.mini_app_stages,
  app.mini_app_submissions,app.mini_app_snapshots,app.mini_app_cards,app.mini_app_receipts,app.mini_app_cursors,
  app.mini_app_usage,app.mini_app_policies,app.mini_app_attempts FROM ocw_app;
REVOKE DELETE, TRUNCATE ON app.mini_apps,app.mini_app_heads,app.mini_app_collections,app.mini_app_reviews,
  app.mini_app_drafts,app.mini_app_links,app.mini_app_mounts FROM ocw_app;
REVOKE UPDATE ON app.mini_app_grants,app.mini_app_rights FROM ocw_app;

-- One installation policy protects every tenant, including before the first organization exists.
ALTER TABLE app.mini_app_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.mini_app_policies FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app.mini_app_policies FROM ocw_app, ocw_auth, PUBLIC;


-- Inputs are flat objects with primitive typed values. Compute canonical UTF-8 bytes independently
-- from the caller (jsonb's display text inserts spaces between members).
CREATE OR REPLACE FUNCTION app.mini_app_body_size(p_body jsonb)
RETURNS integer LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,app AS $$
  SELECT 2+coalesce(sum(octet_length(to_jsonb(key)::text)+1+octet_length(value::text)),0)::integer
          +greatest(count(*)::integer-1,0) FROM jsonb_each(p_body)
$$;
REVOKE ALL ON FUNCTION app.mini_app_body_size(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_body_size(jsonb) TO ocw_app;

-- A single locked usage row serializes last-unit claims. An overrun fails the triggering write
-- and its audit, release, receipt, and events with it. No application role may write the counters.
CREATE OR REPLACE FUNCTION app.mini_app_charge()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE
  org uuid; target uuid; before_bytes integer:=0; after_bytes integer:=0; row_delta integer:=0;
BEGIN
  IF TG_TABLE_NAME='mini_apps' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('mini-app-count:'||NEW.organization_id,0));
    IF (SELECT count(*) FROM app.mini_apps WHERE organization_id=NEW.organization_id)>100 THEN
      RAISE EXCEPTION 'mini_app_quota' USING ERRCODE='23514';
    END IF;
    INSERT INTO app.mini_app_usage(organization_id,app_id) VALUES(NEW.organization_id,NEW.id);
    RETURN NULL;
  ELSIF TG_TABLE_NAME='mini_app_drafts' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('mini-app-drafts:'||NEW.organization_id||':'||NEW.author_id,0));
    IF (SELECT count(*) FROM app.mini_app_drafts WHERE organization_id=NEW.organization_id AND author_id=NEW.author_id
       AND state IN ('private','pending','rejected'))>10 THEN
      RAISE EXCEPTION 'mini_app_quota' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
  ELSIF TG_TABLE_NAME='mini_app_versions' THEN
    PERFORM 1 FROM app.mini_app_stages WHERE organization_id=NEW.organization_id AND app_id=NEW.app_id
      AND id=NEW.stage_id AND deleting_at IS NULL AND source_hash=NEW.source_hash AND author_id=NEW.author_id
      AND bytes<=NEW.bytes FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'mini_app_stage_unavailable' USING ERRCODE='23514'; END IF;
    UPDATE app.mini_app_usage SET version_bytes=version_bytes+NEW.bytes,versions=versions+1
     WHERE organization_id=NEW.organization_id AND app_id=NEW.app_id;
    RETURN NULL;
  ELSIF TG_TABLE_NAME='mini_app_retained' THEN
    UPDATE app.mini_app_usage SET recovery_bytes=recovery_bytes+NEW.bytes WHERE organization_id=NEW.organization_id AND app_id=NEW.app_id;
    RETURN NULL;
  END IF;
  IF TG_OP<>'INSERT' THEN
    org:=OLD.organization_id; target:=OLD.app_id; before_bytes:=OLD.bytes; row_delta:=-1;
  END IF;
  IF TG_OP<>'DELETE' THEN
    org:=NEW.organization_id; target:=NEW.app_id; after_bytes:=app.mini_app_body_size(NEW.body); row_delta:=row_delta+1;
    IF after_bytes<>NEW.bytes OR EXISTS (SELECT 1 FROM jsonb_each(NEW.body) j
      WHERE jsonb_typeof(j.value) NOT IN ('string','number','boolean')) THEN
      RAISE EXCEPTION 'mini_app_row_invalid' USING ERRCODE='23514';
    END IF;
  END IF;
  UPDATE app.mini_apps SET data_revision=data_revision+1 WHERE organization_id=org AND id=target;
  UPDATE app.mini_app_usage SET live_rows=live_rows+row_delta,live_bytes=live_bytes+after_bytes-before_bytes
   WHERE organization_id=org AND app_id=target;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app.mini_app_charge() FROM PUBLIC;
CREATE OR REPLACE TRIGGER mini_app_charge AFTER INSERT ON app.mini_apps FOR EACH ROW EXECUTE FUNCTION app.mini_app_charge();
CREATE OR REPLACE TRIGGER mini_app_charge AFTER INSERT ON app.mini_app_versions FOR EACH ROW EXECUTE FUNCTION app.mini_app_charge();
CREATE OR REPLACE TRIGGER mini_app_charge AFTER INSERT ON app.mini_app_drafts FOR EACH ROW EXECUTE FUNCTION app.mini_app_charge();
CREATE OR REPLACE TRIGGER mini_app_charge AFTER INSERT ON app.mini_app_retained FOR EACH ROW EXECUTE FUNCTION app.mini_app_charge();
CREATE OR REPLACE TRIGGER mini_app_charge AFTER INSERT OR UPDATE OR DELETE ON app.mini_app_documents FOR EACH ROW EXECUTE FUNCTION app.mini_app_charge();
CREATE OR REPLACE TRIGGER mini_app_charge AFTER INSERT ON app.mini_app_submissions FOR EACH ROW EXECUTE FUNCTION app.mini_app_charge();

-- Only explicitly mutable columns may change. In particular even a shared editor cannot assign a
-- record or change its collection, draft author, original bound mount, or the submitted review.
CREATE OR REPLACE FUNCTION app.mini_app_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,app AS $$
BEGIN
  IF (to_jsonb(OLD)-TG_ARGV) IS DISTINCT FROM (to_jsonb(NEW)-TG_ARGV) THEN
    RAISE EXCEPTION 'mini_app_identity' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='mini_app_documents' THEN
    IF NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'mini_app_version' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='mini_apps' THEN
    IF current_user='ocw_app' AND (NEW.data_revision<>OLD.data_revision OR app.mini_app_actor(true) IS NULL
       OR NEW.audience_revision<>OLD.audience_revision+1) THEN
      RAISE EXCEPTION 'mini_app_revision' USING ERRCODE='23514';
    END IF;
  ELSIF TG_TABLE_NAME='mini_app_heads' THEN
    IF NOT ((NEW.generation=OLD.generation+1 AND NEW.release_id<>OLD.release_id AND NEW.active)
      OR (NEW.generation=OLD.generation AND NEW.release_id=OLD.release_id AND OLD.active AND NOT NEW.active)) THEN
      RAISE EXCEPTION 'mini_app_head' USING ERRCODE='23514';
    END IF;
  ELSIF TG_TABLE_NAME='mini_app_mounts' THEN
    IF OLD.closed_at IS NOT NULL OR (NEW.audience_revision<>OLD.audience_revision AND (current_user='ocw_app' OR NEW.audience_revision<OLD.audience_revision)) OR NEW.last_call NOT BETWEEN OLD.last_call AND OLD.last_call+1
      OR NEW.expires_at>clock_timestamp()+interval '5 minutes' THEN
      RAISE EXCEPTION 'mini_app_mount' USING ERRCODE='23514';
    END IF;
  ELSIF TG_TABLE_NAME='mini_app_reviews' THEN
    IF NOT ((OLD.status='preview' AND NEW.status='pending' AND OLD.approval_id IS NULL AND NEW.approval_id IS NOT NULL)
      OR (OLD.status='preview' AND NEW.status IN ('stale','expired','withdrawn') AND NEW.approval_id IS NULL AND NEW.reviewers=OLD.reviewers)
      OR (OLD.status='pending' AND NEW.status IN ('approved','rejected','withdrawn','stale','expired')
         AND NEW.approval_id=OLD.approval_id AND NEW.reviewers=OLD.reviewers)) THEN
      RAISE EXCEPTION 'mini_app_review' USING ERRCODE='23514';
    END IF;
  ELSIF TG_TABLE_NAME='mini_app_links' THEN
    IF OLD.revoked_at IS NOT NULL OR NOT (
        (NEW.revoked_at IS NOT NULL AND NEW.handle_hash=OLD.handle_hash AND NEW.revision=OLD.revision)
        OR (current_user <> 'ocw_app' AND NEW.revoked_at IS NULL AND NEW.handle_hash<>OLD.handle_hash AND NEW.revision=OLD.revision+1)
      ) THEN
      RAISE EXCEPTION 'mini_app_link' USING ERRCODE='23514';
    END IF;
  ELSIF TG_TABLE_NAME='mini_app_drafts' THEN
    IF NOT ((OLD.state IN ('private','rejected') AND NEW.state IN ('pending','discarded'))
      OR (OLD.state='pending' AND NEW.state IN ('published','private','rejected'))) THEN
      RAISE EXCEPTION 'mini_app_draft' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.mini_app_immutable() FROM PUBLIC;
CREATE OR REPLACE TRIGGER mini_app_freeze BEFORE UPDATE ON app.mini_apps FOR EACH ROW EXECUTE FUNCTION app.mini_app_immutable('audience_revision','data_revision');
CREATE OR REPLACE TRIGGER mini_app_freeze BEFORE UPDATE ON app.mini_app_documents FOR EACH ROW EXECUTE FUNCTION app.mini_app_immutable('version','body','bytes','updated_at');
CREATE OR REPLACE TRIGGER mini_app_freeze BEFORE UPDATE ON app.mini_app_collections FOR EACH ROW EXECUTE FUNCTION app.mini_app_immutable('active','mode');
CREATE OR REPLACE TRIGGER mini_app_freeze BEFORE UPDATE ON app.mini_app_heads FOR EACH ROW EXECUTE FUNCTION app.mini_app_immutable('generation','release_id','active');
CREATE OR REPLACE TRIGGER mini_app_freeze BEFORE UPDATE ON app.mini_app_reviews FOR EACH ROW EXECUTE FUNCTION app.mini_app_immutable('status','approval_id','reviewers');
CREATE OR REPLACE TRIGGER mini_app_freeze BEFORE UPDATE ON app.mini_app_drafts FOR EACH ROW EXECUTE FUNCTION app.mini_app_immutable('state');
CREATE OR REPLACE TRIGGER mini_app_freeze BEFORE UPDATE ON app.mini_app_links FOR EACH ROW EXECUTE FUNCTION app.mini_app_immutable('revoked_at','handle_hash','revision');
CREATE OR REPLACE TRIGGER mini_app_freeze BEFORE UPDATE ON app.mini_app_mounts FOR EACH ROW EXECUTE FUNCTION app.mini_app_immutable('closed_at','expires_at','last_call','subscriptions','audience_revision');


-- The sweep sees an organization id before entering the tenant and a bounded batch of
-- generated object identities only after claiming expired orphans. It never sees an upload URL.
-- Only ephemeral metadata is eligible for collection. Bound approvals, releases,
-- submitted rows and immutable version objects are independent historical records.
CREATE OR REPLACE FUNCTION app.due_mini_app_sweep_orgs()
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  WITH due AS (
    SELECT s.organization_id, s.created_at+interval '24 hours' AS deadline FROM app.mini_app_stages s
     WHERE s.created_at <= now()-interval '24 hours'
       AND NOT EXISTS(SELECT 1 FROM app.mini_app_versions v WHERE v.stage_id=s.id)
    UNION ALL
    SELECT m.organization_id,m.expires_at FROM app.mini_app_mounts m WHERE m.expires_at<=now()
    UNION ALL
    SELECT c.organization_id,c.expires_at FROM app.mini_app_cursors c WHERE c.expires_at<=now()
    UNION ALL
    SELECT r.organization_id,r.expires_at FROM app.mini_app_receipts r WHERE r.expires_at<=now()
    UNION ALL
    SELECT a.organization_id,a.expires_at FROM app.mini_app_attempts a WHERE a.expires_at<=now()
    UNION ALL
    SELECT p.organization_id,p.expires_at FROM app.mini_app_reviews p
      WHERE p.approval_id IS NULL AND p.status IN ('preview','stale','withdrawn','expired') AND p.expires_at<=now()
  )
  SELECT due.organization_id FROM due
    WHERE nullif(current_setting('app.organization_id',true),'') IS NULL
      AND nullif(current_setting('app.user_id',true),'') IS NULL
    GROUP BY due.organization_id ORDER BY min(due.deadline),due.organization_id LIMIT 32
$fn$;

CREATE OR REPLACE FUNCTION app.sweep_mini_app_metadata()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
        removed integer;
BEGIN
  IF org IS NULL OR nullif(current_setting('app.user_id',true),'') IS NOT NULL THEN RETURN 0; END IF;
  -- ctid is used only inside this statement, while the selected tuples are locked.
  WITH mounts AS (
    DELETE FROM app.mini_app_mounts m WHERE m.organization_id=org AND m.ctid IN (
      SELECT x.ctid FROM app.mini_app_mounts x WHERE x.organization_id=org AND x.expires_at<=now()
      ORDER BY x.expires_at,x.id LIMIT 1024 FOR UPDATE SKIP LOCKED
    ) RETURNING 1
  ), cursors AS (
    DELETE FROM app.mini_app_cursors c WHERE c.organization_id=org AND c.ctid IN (
      SELECT x.ctid FROM app.mini_app_cursors x WHERE x.organization_id=org AND x.expires_at<=now()
      ORDER BY x.expires_at,x.handle_hash LIMIT 1024 FOR UPDATE SKIP LOCKED
    ) RETURNING 1
  ), receipts AS (
    DELETE FROM app.mini_app_receipts r WHERE r.organization_id=org AND r.ctid IN (
      SELECT x.ctid FROM app.mini_app_receipts x WHERE x.organization_id=org AND x.expires_at<=now()
      ORDER BY x.expires_at,x.request_id LIMIT 1024 FOR UPDATE SKIP LOCKED
    ) RETURNING 1
  ), attempts AS (
    DELETE FROM app.mini_app_attempts a WHERE a.organization_id=org AND a.ctid IN (
      SELECT x.ctid FROM app.mini_app_attempts x WHERE x.organization_id=org AND x.expires_at<=now()
      ORDER BY x.expires_at,x.attempt_hash LIMIT 1024 FOR UPDATE SKIP LOCKED
    ) RETURNING 1
  ), previews AS (
    DELETE FROM app.mini_app_reviews p WHERE p.organization_id=org AND p.ctid IN (
      SELECT x.ctid FROM app.mini_app_reviews x WHERE x.organization_id=org AND x.expires_at<=now()
        AND x.approval_id IS NULL AND x.status IN ('preview','stale','withdrawn','expired')
      ORDER BY x.expires_at,x.id LIMIT 1024 FOR UPDATE SKIP LOCKED
    ) RETURNING 1
  ) SELECT (SELECT count(*) FROM mounts)+(SELECT count(*) FROM cursors)+(SELECT count(*) FROM receipts)
      +(SELECT count(*) FROM attempts)+(SELECT count(*) FROM previews) INTO removed;
  RETURN removed;
END
$fn$;
REVOKE ALL ON FUNCTION app.sweep_mini_app_metadata() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sweep_mini_app_metadata() TO ocw_app;

CREATE OR REPLACE FUNCTION app.claim_mini_app_stages()
RETURNS TABLE (id uuid,app_id uuid,source_hash text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
        stage uuid;
BEGIN
  IF org IS NULL OR nullif(current_setting('app.user_id',true),'') IS NOT NULL THEN RETURN; END IF;
  FOR stage IN SELECT s.id FROM app.mini_app_stages s
    WHERE s.organization_id=org AND s.created_at <= now()-interval '24 hours'
      AND NOT EXISTS(SELECT 1 FROM app.mini_app_versions v WHERE v.stage_id=s.id)
    ORDER BY s.created_at,s.id LIMIT 20 FOR UPDATE OF s SKIP LOCKED
  LOOP
    -- A second statement takes a fresh snapshot after acquiring the same lock as version promotion.
    RETURN QUERY UPDATE app.mini_app_stages s SET deleting_at=coalesce(s.deleting_at,now())
      WHERE s.id=stage AND s.organization_id=org AND s.created_at<=now()-interval '24 hours'
        AND NOT EXISTS(SELECT 1 FROM app.mini_app_versions v WHERE v.stage_id=s.id)
      RETURNING s.id,s.app_id,s.source_hash;
  END LOOP;
END
$fn$;

CREATE OR REPLACE FUNCTION app.finish_mini_app_stage(p_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  DELETE FROM app.mini_app_stages s
    WHERE s.id=p_id AND s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND nullif(current_setting('app.user_id',true),'') IS NULL AND s.deleting_at IS NOT NULL
      AND s.created_at<=now()-interval '24 hours'
      AND NOT EXISTS(SELECT 1 FROM app.mini_app_versions v WHERE v.stage_id=s.id);
  RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.due_mini_app_sweep_orgs(), app.claim_mini_app_stages(), app.finish_mini_app_stage(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_mini_app_sweep_orgs(), app.claim_mini_app_stages(), app.finish_mini_app_stage(uuid) TO ocw_app;


-- Permission and publication changes can only retire a dependency. The caller obtains
-- already-obsolete platform approval ids, never a person's candidate, payload, or votes.
CREATE OR REPLACE FUNCTION app.retire_mini_app_authority(p_kind text,p_id uuid)
RETURNS TABLE (approval_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
        candidate record;
BEGIN
  IF org IS NULL OR app.mini_app_actor() IS NULL OR p_kind NOT IN ('member','team','policy','app','audience')
    OR (p_kind IN ('app','audience') AND app.mini_app_actor(true) IS NULL) THEN RETURN; END IF;
  IF p_kind='member' AND NOT EXISTS(SELECT 1 FROM app.org_members m WHERE m.user_id=p_id AND m.organization_id=org) THEN RETURN; END IF;

  FOR candidate IN SELECT r.id,r.approval_id,r.app_id,r.version_id
    FROM app.mini_app_reviews r WHERE r.organization_id=org AND r.status IN ('pending','preview')
      AND (p_kind='policy' OR (p_kind='member' AND (r.requested_by=p_id OR p_id=ANY(r.reviewers)))
        OR (p_kind IN ('app','audience') AND r.app_id=p_id)
        OR (p_kind='team' AND EXISTS(SELECT 1 FROM app.mini_app_grants g WHERE g.organization_id=org
            AND g.app_id=r.app_id AND g.target_kind='team' AND g.target_id=p_id)))
    ORDER BY r.approval_id,r.id
  LOOP
    IF candidate.approval_id IS NOT NULL THEN
      PERFORM 1 FROM app.approval_requests a WHERE a.organization_id=org AND a.id=candidate.approval_id FOR UPDATE;
    END IF;
    UPDATE app.mini_app_reviews r SET status='stale'
      WHERE r.organization_id=org AND r.id=candidate.id AND r.status IN ('preview','pending')
        AND r.approval_id IS NOT DISTINCT FROM candidate.approval_id;
    IF FOUND AND candidate.approval_id IS NOT NULL THEN
      UPDATE app.mini_app_drafts d SET state='private'
        WHERE d.organization_id=org AND d.version_id=candidate.version_id AND d.state='pending';
      approval_id:=candidate.approval_id;
      RETURN NEXT;
    END IF;
  END LOOP;

  UPDATE app.mini_app_links l SET revoked_at=clock_timestamp()
    WHERE l.organization_id=org AND l.revoked_at IS NULL AND
      (p_kind='policy' OR (p_kind='member' AND (l.activated_by=p_id OR EXISTS(
          SELECT 1 FROM app.mini_app_reviews r WHERE r.organization_id=l.organization_id AND r.id=l.review_id AND p_id=ANY(r.reviewers))))
       OR (p_kind IN ('app','audience') AND l.app_id=p_id)
       OR (p_kind='team' AND EXISTS(SELECT 1 FROM app.mini_app_grants g WHERE g.organization_id=org
          AND g.app_id=l.app_id AND g.target_kind='team' AND g.target_id=p_id)));
END
$fn$;

CREATE OR REPLACE FUNCTION app.mini_app_review_gone(p_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT EXISTS(SELECT 1 FROM app.mini_app_reviews r
    WHERE r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND r.approval_id=p_id AND r.status IN ('stale','withdrawn','expired'))
$fn$;
REVOKE ALL ON FUNCTION app.retire_mini_app_authority(text,uuid), app.mini_app_review_gone(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.retire_mini_app_authority(text,uuid), app.mini_app_review_gone(uuid) TO ocw_app;


-- A permission change may retire mounts. It never returns their viewer, handle, subscriptions
-- or contents. An administrative audience edit also advances surviving mounts without reissuing them.
CREATE OR REPLACE FUNCTION app.has_mini_app_dependents()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT app.mini_app_actor() IS NOT NULL AND EXISTS(
    SELECT 1 FROM app.mini_app_mounts m WHERE m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND m.closed_at IS NULL AND m.expires_at>clock_timestamp())
$fn$;

CREATE OR REPLACE FUNCTION app.retire_mini_app_mounts(p_kind text,p_id uuid,p_target uuid,p_allowed uuid[])
RETURNS TABLE (mount_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
BEGIN
  IF org IS NULL OR app.mini_app_actor() IS NULL OR p_kind NOT IN ('member','policy','boards','app','person','team','organization')
    OR (p_kind NOT IN ('member','policy','boards') AND app.mini_app_actor(true) IS NULL) THEN RETURN; END IF;
  IF p_kind='boards' THEN
    RETURN QUERY UPDATE app.mini_app_mounts m SET closed_at=clock_timestamp()
      WHERE m.organization_id=org AND m.closed_at IS NULL AND m.id=ANY(p_allowed)
        AND m.board_rights<>'[]'::jsonb RETURNING m.id;
    RETURN;
  END IF;
  IF p_kind IN ('member','policy') THEN
    UPDATE app.mini_app_mounts m SET closed_at=clock_timestamp()
    WHERE m.organization_id=org AND m.closed_at IS NULL AND
      ((p_kind='member' AND m.user_id=p_id) OR (p_kind='policy' AND p_allowed IS NOT NULL AND NOT m.user_id=ANY(p_allowed)));
    RETURN;
  END IF;
  RETURN QUERY WITH changed AS (
    UPDATE app.mini_app_mounts m SET audience_revision=a.audience_revision,
      closed_at=CASE WHEN p_kind IN ('app','organization') OR (p_kind='person' AND p_target=m.user_id)
        OR (p_kind='team' AND EXISTS(SELECT 1 FROM app.unit_memberships u WHERE u.user_id=m.user_id
             AND u.organization_id=org AND u.unit_id=p_target)) THEN clock_timestamp() ELSE NULL END
      FROM app.mini_apps a WHERE a.organization_id=org AND a.id=p_id AND m.organization_id=org AND m.app_id=p_id
        AND m.closed_at IS NULL AND (p_kind='app' OR m.audience_revision<a.audience_revision)
      RETURNING m.id,m.closed_at
  ) SELECT c.id FROM changed c WHERE c.closed_at IS NOT NULL;
END
$fn$;

-- A deletion followed by an immediate rejoin must never revive a previous authority fingerprint.
-- Direct team membership is a structural dependency, independent of inherited module restrictions.
CREATE OR REPLACE FUNCTION app.mini_app_team_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=coalesce(NEW.organization_id,OLD.organization_id);
        member_id uuid:=coalesce(NEW.user_id,OLD.user_id);
        team uuid:=coalesce(NEW.unit_id,OLD.unit_id);
BEGIN
  IF NOT EXISTS(SELECT 1 FROM app.mini_app_grants g WHERE g.organization_id=org
    AND g.target_kind='team' AND g.target_id=team) THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app-issuance:'||org,0));
  UPDATE app.mini_app_mounts m SET closed_at=clock_timestamp()
    WHERE m.organization_id=org AND m.user_id=member_id AND m.closed_at IS NULL AND EXISTS(
      SELECT 1 FROM app.mini_app_grants g WHERE g.organization_id=org AND g.app_id=m.app_id
        AND g.target_kind='team' AND g.target_id=team);
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.has_mini_app_dependents(), app.retire_mini_app_mounts(text,uuid,uuid,uuid[]),
  app.mini_app_team_change() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.has_mini_app_dependents(), app.retire_mini_app_mounts(text,uuid,uuid,uuid[]) TO ocw_app;
CREATE OR REPLACE TRIGGER mini_app_team_change AFTER DELETE OR INSERT ON app.unit_memberships
  FOR EACH ROW EXECUTE FUNCTION app.mini_app_team_change();


-- Receipts are keyed by human and acting agent, independent of the channel carrying the retry.
-- The advisory lock also covers replicas and is shared with the owner's mutation path.
CREATE OR REPLACE FUNCTION app.mini_app_receipt_limit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app:'||NEW.organization_id||':'||NEW.app_id,0));
  DELETE FROM app.mini_app_receipts r WHERE r.organization_id=NEW.organization_id AND r.app_id=NEW.app_id
    AND r.expires_at<=clock_timestamp();
  IF NEW.expires_at<=clock_timestamp() OR
     (SELECT count(*) FROM app.mini_app_receipts r WHERE r.organization_id=NEW.organization_id AND r.app_id=NEW.app_id)
     +(SELECT count(*) FROM app.mini_app_attempts a WHERE a.organization_id=NEW.organization_id AND a.app_id=NEW.app_id
         AND a.expires_at>clock_timestamp())>=10000 THEN
    RAISE EXCEPTION 'mini_app_quota' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_receipt_limit() FROM PUBLIC;
CREATE OR REPLACE TRIGGER mini_app_receipt_limit BEFORE INSERT ON app.mini_app_receipts
  FOR EACH ROW EXECUTE FUNCTION app.mini_app_receipt_limit();


-- Session identity comes from the session middleware, never a mount request body.
CREATE OR REPLACE FUNCTION app.mini_app_live_session(p_session uuid,p_client text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT EXISTS(SELECT 1 FROM auth.session s WHERE s.id=p_session
    AND s.user_id=app.mini_app_actor() AND s.active_organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    AND s.expires_at>clock_timestamp() AND p_client IN ('web','desktop','mobile')
    AND (s.client_kind IS NULL OR s.client_kind=p_client))
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_live_session(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_live_session(uuid,text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.mini_app_mount_limit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app:'||NEW.organization_id||':'||NEW.app_id,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app-session:'||NEW.organization_id||':'||NEW.session_id,0));
  IF NEW.expires_at>clock_timestamp()+interval '5 minutes' OR
    (SELECT count(*) FROM app.mini_app_mounts m WHERE m.organization_id=NEW.organization_id AND m.app_id=NEW.app_id
      AND m.closed_at IS NULL AND m.expires_at>clock_timestamp())>=200 OR
    (SELECT count(*) FROM app.mini_app_mounts m WHERE m.organization_id=NEW.organization_id AND m.session_id=NEW.session_id
      AND m.closed_at IS NULL AND m.expires_at>clock_timestamp())>=10 THEN
    RAISE EXCEPTION 'mini_app_quota' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_mount_limit() FROM PUBLIC;
CREATE OR REPLACE TRIGGER mini_app_mount_limit BEFORE INSERT ON app.mini_app_mounts
  FOR EACH ROW EXECUTE FUNCTION app.mini_app_mount_limit();


-- A document change can identify active watchers only for a collection this writer may
-- change. A personal write never touches the stream of any other user.
CREATE OR REPLACE FUNCTION app.mini_app_watchers(p_app uuid,p_collection uuid,p_alias text)
RETURNS TABLE (mount_id uuid,user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT m.id,m.user_id
  FROM app.mini_app_mounts m
  JOIN app.mini_app_heads h ON h.organization_id=m.organization_id AND h.app_id=m.app_id AND h.release_id=m.release_id AND h.active
  JOIN app.mini_app_collections c ON c.organization_id=m.organization_id AND c.app_id=m.app_id AND c.id=p_collection
  JOIN app.mini_apps a ON a.organization_id=m.organization_id AND a.id=m.app_id AND a.audience_revision=m.audience_revision
  JOIN app.org_members u ON u.organization_id=m.organization_id AND u.user_id=m.user_id AND u.deactivated_at IS NULL
  JOIN auth.session s ON s.id=m.session_id AND s.user_id=m.user_id AND s.active_organization_id=m.organization_id AND s.expires_at>clock_timestamp()
  WHERE m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND m.app_id=p_app
    AND app.mini_app_right(p_app,p_collection,'write',app.mini_app_actor())
    AND c.active AND c.source='documents' AND (c.mode<>'personal' OR m.user_id=app.mini_app_actor())
    AND m.closed_at IS NULL AND m.expires_at>clock_timestamp() AND m.subscriptions ? p_alias
    AND EXISTS (SELECT 1 FROM app.mini_app_grants g
      JOIN app.mini_app_rights r ON r.organization_id=g.organization_id AND r.grant_id=g.id AND r.app_id=g.app_id
      WHERE g.organization_id=m.organization_id AND g.app_id=m.app_id AND r.collection_id=p_collection AND NOT r.recipient
        AND ((g.target_kind='organization' AND g.target_id=m.organization_id)
          OR (g.target_kind='person' AND g.target_id=m.user_id)
          OR (g.target_kind='team' AND EXISTS(SELECT 1 FROM app.unit_memberships t
            JOIN app.org_units t2 ON t2.organization_id=t.organization_id AND t2.id=t.unit_id AND t2.kind='team'
            WHERE t.organization_id=m.organization_id AND t.unit_id=g.target_id AND t.user_id=m.user_id))))
  ORDER BY m.id LIMIT 200
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_watchers(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_watchers(uuid,uuid,text) TO ocw_app;


-- Migration and recovery never project hidden values out of the database. The two internal functions
-- only accept typed manifests from immutable versions. Unknown rules fail the review.
CREATE OR REPLACE FUNCTION app.mini_app_field_valid(f jsonb,v jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE s text:=v#>>'{}'; n numeric;
BEGIN
  IF v IS NULL THEN RETURN NOT (f->>'required')::boolean; END IF;
  CASE f->>'type'
    WHEN 'text' THEN
      -- Count UTF-16 code units, matching the contract in the browser and the API.
      RETURN jsonb_typeof(v)='string' AND
        length(s)+length(regexp_replace(s,U&'[^\+010000-\+10FFFF]','','g'))<=(f->>'maxLength')::int AND
        (NOT (f->>'required')::boolean OR
          btrim(s,U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')<>'');
    WHEN 'choice' THEN RETURN jsonb_typeof(v)='string' AND (f->'choices') ? s;
    WHEN 'boolean' THEN RETURN jsonb_typeof(v)='boolean';
    WHEN 'date' THEN
      IF jsonb_typeof(v)<>'string' OR s!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR left(s,4)='0000' THEN RETURN false; END IF;
      RETURN make_date(left(s,4)::int,substring(s,6,2)::int,right(s,2)::int) IS NOT NULL;
    WHEN 'number' THEN
      IF jsonb_typeof(v)<>'number' THEN RETURN false; END IF;
      n:=s::numeric;
      RETURN n BETWEEN (f->>'min')::numeric AND (f->>'max')::numeric AND n=round(n,(f->>'precision')::int);
    ELSE RETURN false;
  END CASE;
EXCEPTION WHEN data_exception THEN RETURN false;
END
$fn$;

CREATE OR REPLACE FUNCTION app.mini_app_transform_row(
  original jsonb, old_fields jsonb, new_fields jsonb, rules jsonb, prior jsonb, migrated jsonb
)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE field jsonb; rule jsonb; key text; src text; v jsonb; s text; output jsonb:='{}'::jsonb;
BEGIN
  IF old_fields IS NULL OR new_fields IS NULL OR jsonb_typeof(rules) IS DISTINCT FROM 'array'
    OR jsonb_array_length(new_fields)<>jsonb_array_length(rules) THEN RETURN NULL; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_object_keys(original) k
      WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(old_fields) f WHERE f->>'id'=k))
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(old_fields) f
      WHERE app.mini_app_field_valid(f,original->(f->>'id')) IS NOT TRUE) THEN RETURN NULL; END IF;
  FOR field,rule IN SELECT f.value,r.value FROM jsonb_array_elements(new_fields) WITH ORDINALITY f
       JOIN jsonb_array_elements(rules) WITH ORDINALITY r USING (ordinality)
  LOOP
    key:=field->>'id'; src:=rule->>'source';
    IF rule->>'id' IS DISTINCT FROM key THEN RETURN NULL; END IF;
    v:=original->src;
    IF prior ? key AND (src IS NULL OR v IS NOT DISTINCT FROM migrated->src) THEN
      v:=prior->key;
    ELSIF v IS NULL THEN
      v:=rule->'fallback';
    ELSIF rule->>'operation'='map' THEN
      SELECT pair->'to' INTO v FROM jsonb_array_elements(rule->'values') pair WHERE pair->'from'=v;
      IF v IS NULL THEN RETURN NULL; END IF;
    ELSIF rule->>'operation'='convert' THEN
      s:=v#>>'{}';
      CASE field->>'type'
        WHEN 'text' THEN v:=to_jsonb(s);
        WHEN 'boolean' THEN
          IF s NOT IN ('true','false') THEN RETURN NULL; END IF;
          v:=to_jsonb(s='true');
        WHEN 'number' THEN
          IF length(s)>24 OR s!~'^-?(0|[1-9][0-9]*)(\.[0-9]{0,5}[1-9])?$' OR s='-0' THEN RETURN NULL; END IF;
          v:=to_jsonb(s::numeric);
        WHEN 'date','choice' THEN v:=to_jsonb(s);
        ELSE RETURN NULL;
      END CASE;
    ELSIF rule->>'operation' IS DISTINCT FROM 'copy' THEN RETURN NULL;
    END IF;
    IF app.mini_app_field_valid(field,v) IS NOT TRUE THEN RETURN NULL; END IF;
    IF v IS NOT NULL THEN output:=output||jsonb_build_object(key,v); END IF;
  END LOOP;
  IF app.mini_app_body_size(output)>32768 THEN RETURN NULL; END IF;
  RETURN output;
EXCEPTION WHEN data_exception THEN RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_field_valid(jsonb,jsonb),
  app.mini_app_transform_row(jsonb,jsonb,jsonb,jsonb,jsonb,jsonb) FROM PUBLIC;


-- Owner-only primitive, called by exactly the count projection and the approved release transaction.
-- Resolve descriptors from the stored chain, never from a caller-supplied field definition.
CREATE OR REPLACE FUNCTION app.mini_app_transition(org uuid, target uuid, base uuid, version_id_final uuid, steps jsonb, applying uuid)
RETURNS TABLE(affected integer,rejected integer,retained integer,fits boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE v0 uuid; v1 uuid; spec jsonb; source jsonb; dest jsonb; entry record; program jsonb:='{}'::jsonb;
  f0 jsonb; f1 jsonb; item record; projected jsonb; saved jsonb; previous jsonb; next_bytes int; rev_bytes int;
  live_delta integer:=0; kept integer:=0;
BEGIN
  IF jsonb_typeof(steps) IS DISTINCT FROM 'array' OR jsonb_array_length(steps)>50
    OR octet_length(steps::text)>2097152 THEN RETURN; END IF;
  IF base IS NOT NULL THEN
    SELECT r.version_id INTO v0 FROM app.mini_app_releases r
      WHERE r.organization_id=org AND r.app_id=target AND r.id=base;
    IF v0 IS NULL THEN RETURN; END IF;
  ELSE
    IF jsonb_array_length(steps)<>0 THEN RETURN; END IF;
    v0:=version_id_final;
  END IF;
  FOR spec IN SELECT value FROM jsonb_array_elements(steps) LOOP
    v1:=(spec->>'to')::uuid;
    IF (spec->>'from')::uuid IS DISTINCT FROM v0 OR jsonb_typeof(spec->'rules') IS DISTINCT FROM 'object' THEN RETURN; END IF;
    SELECT v.manifest->'collections' INTO source FROM app.mini_app_versions v
      WHERE v.organization_id=org AND v.app_id=target AND v.id=v0;
    SELECT v.manifest->'collections' INTO dest FROM app.mini_app_versions v
      WHERE v.organization_id=org AND v.app_id=target AND v.id=v1;
    IF source IS NULL OR dest IS NULL THEN RETURN; END IF;
    IF spec->>'restore' IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.mini_app_releases r
        WHERE r.organization_id=org AND r.app_id=target AND r.id=(spec->>'restore')::uuid AND r.version_id=v0) THEN RETURN; END IF;
    FOR entry IN SELECT * FROM jsonb_each(spec->'rules') LOOP
      SELECT c->'fields' INTO f0 FROM jsonb_array_elements(source) c
        WHERE c->>'id'=entry.key AND c#>>'{source,kind}'='documents';
      SELECT c->'fields' INTO f1 FROM jsonb_array_elements(dest) c
        WHERE c->>'id'=entry.key AND c#>>'{source,kind}'='documents';
      IF f0 IS NULL OR f1 IS NULL THEN RETURN; END IF;
      program:=jsonb_set(program,ARRAY[entry.key],coalesce(program->entry.key,'[]'::jsonb)||
        jsonb_build_array(jsonb_build_object('before',f0,'after',f1,'rules',entry.value,'restore',spec->'restore')));
    END LOOP;
    v0:=v1;
  END LOOP;
  IF v0 IS DISTINCT FROM version_id_final THEN RETURN; END IF;
  affected:=0; rejected:=0; retained:=0;
  FOR item IN SELECT d.collection_id,d.id,d.author_id,d.body,d.bytes,d.version
    FROM app.mini_app_documents d
    WHERE d.organization_id=org AND d.app_id=target AND program ? d.collection_id::text
    ORDER BY d.collection_id,d.id
  LOOP
    affected:=affected+1;
    projected:=item.body;
    FOR spec IN SELECT value FROM jsonb_array_elements(program->(item.collection_id::text)) LOOP
      saved:=NULL; previous:=NULL;
      IF spec->>'restore' IS NOT NULL THEN
        SELECT h.before,h.after INTO saved,previous FROM app.mini_app_retained h
          WHERE h.organization_id=org AND h.app_id=target AND h.collection_id=item.collection_id
            AND h.release_id=(spec->>'restore')::uuid AND h.row_id=item.id AND h.author_id=item.author_id;
      END IF;
      projected:=app.mini_app_transform_row(projected,spec->'before',spec->'after',spec->'rules',saved,previous);
      EXIT WHEN projected IS NULL;
    END LOOP;
    IF projected IS NULL THEN
      rejected:=rejected+1;
    ELSIF projected<>item.body THEN
      next_bytes:=app.mini_app_body_size(projected);
      rev_bytes:=item.bytes+next_bytes;
      live_delta:=live_delta+next_bytes-item.bytes;
      kept:=kept+rev_bytes;
      retained:=retained+1;
      IF applying IS NOT NULL THEN
        INSERT INTO app.mini_app_retained(organization_id,app_id,collection_id,row_id,release_id,author_id,before,after,bytes)
          VALUES(org,target,item.collection_id,item.id,applying,item.author_id,item.body,projected,rev_bytes);
        UPDATE app.mini_app_documents d SET body=projected,bytes=next_bytes,version=d.version+1,updated_at=clock_timestamp()
          WHERE d.organization_id=org AND d.app_id=target AND d.collection_id=item.collection_id
            AND d.id=item.id AND d.author_id=item.author_id AND d.version=item.version;
        IF NOT FOUND THEN RAISE EXCEPTION 'mini_app_changed' USING ERRCODE='23514'; END IF;
      END IF;
    END IF;
  END LOOP;
  SELECT u.live_bytes+(CASE WHEN applying IS NULL THEN live_delta ELSE 0 END)<=8388608 AND
    u.recovery_bytes+(CASE WHEN applying IS NULL THEN kept ELSE 0 END)<=8388608
    INTO fits FROM app.mini_app_usage u WHERE u.organization_id=org AND u.app_id=target;
  IF applying IS NOT NULL AND (rejected>0 OR fits IS NOT TRUE) THEN
    RAISE EXCEPTION 'mini_app_changed' USING ERRCODE='23514';
  END IF;
  RETURN NEXT;
END
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_transition(uuid,uuid,uuid,uuid,jsonb,uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.mini_app_impact(p_app uuid,p_version uuid,p_base uuid,p_recovery uuid,p_steps jsonb,p_preview uuid)
RETURNS TABLE(affected integer,rejected integer,retained integer,fits boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; actor uuid:=app.mini_app_actor();
BEGIN
  IF actor IS NULL OR org IS NULL OR p_version IS NULL THEN RETURN; END IF;
  IF (SELECT h.release_id FROM app.mini_app_heads h WHERE h.organization_id=org AND h.app_id=p_app)
      IS DISTINCT FROM p_base THEN RETURN; END IF;
  IF p_preview IS NOT NULL THEN
    IF NOT EXISTS(SELECT 1 FROM app.mini_app_reviews r
       WHERE r.organization_id=org AND r.id=p_preview AND r.app_id=p_app AND r.version_id=p_version
         AND r.base_release_id IS NOT DISTINCT FROM p_base AND r.bindings->'steps'=p_steps
         AND r.status IN ('preview','pending') AND r.expires_at>clock_timestamp()
         AND (r.requested_by=actor OR (r.status='pending' AND app.mini_app_actor(true)=ANY(r.reviewers)))) THEN RETURN; END IF;
  ELSIF p_recovery IS NOT NULL THEN
    IF app.mini_app_actor(true) IS NULL OR NOT EXISTS(SELECT 1 FROM app.mini_app_releases r
        WHERE r.organization_id=org AND r.app_id=p_app AND r.id=p_recovery AND r.version_id=p_version) THEN RETURN; END IF;
  ELSIF NOT EXISTS(SELECT 1 FROM app.mini_app_drafts d
      WHERE d.organization_id=org AND d.app_id=p_app AND d.version_id=p_version AND d.author_id=actor
        AND d.base_release_id IS NOT DISTINCT FROM p_base AND d.state IN ('private','rejected')) THEN RETURN;
  END IF;
  RETURN QUERY SELECT * FROM app.mini_app_transition(org,p_app,p_base,p_version,p_steps,NULL);
END
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_impact(uuid,uuid,uuid,uuid,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_impact(uuid,uuid,uuid,uuid,jsonb,uuid) TO ocw_app;


-- Only the final eligible human decision can install a generation. Normal app-role INSERT or
-- UPDATE rights on the release chain are unnecessary, including for privileged members.
REVOKE INSERT, UPDATE ON app.mini_app_releases, app.mini_app_heads, app.mini_app_collections FROM ocw_app;

CREATE OR REPLACE FUNCTION app.mini_app_consumed(p_review uuid,p_hash text,p_commitment text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT EXISTS(
    SELECT 1 FROM app.mini_app_reviews r
    JOIN app.approval_requests a ON a.organization_id=r.organization_id AND a.id=r.approval_id
    JOIN app.approval_review_bindings b ON b.organization_id=a.organization_id AND b.approval_id=a.id
    JOIN app.approval_votes v ON v.organization_id=a.organization_id AND v.approval_id=a.id AND v.user_id=a.decided_by
    JOIN app.mini_apps m ON m.organization_id=r.organization_id AND m.id=r.app_id
    LEFT JOIN app.mini_app_heads h ON h.organization_id=m.organization_id AND h.app_id=m.id
    WHERE r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND r.id=p_review AND r.status='pending' AND r.expires_at>clock_timestamp()
      AND r.data_revision=m.data_revision AND r.audience_revision=m.audience_revision
      AND r.base_release_id IS NOT DISTINCT FROM h.release_id
      AND (r.bindings->>'active')::boolean IS NOT DISTINCT FROM coalesce(h.active,false)
      AND a.status='approved' AND a.consumed_at IS NOT NULL AND a.expires_at>clock_timestamp()
      AND a.kind='mini_app.'||r.kind AND a.mode='server_apply' AND a.action_hash=p_hash
      AND a.resource_type='mini_app_review' AND a.resource_id=r.id AND a.requested_for_user_id=r.requested_by
      AND a.requested_by_agent_id IS NULL AND a.event_id IS NULL AND a.card_message_id IS NULL
      AND a.decided_by=app.mini_app_actor(true) AND a.decided_by<>r.requested_by AND a.decided_by=ANY(r.reviewers)
      AND NOT b.requester_required AND b.eligible_ids=r.reviewers AND b.user_id=r.requested_by
      AND b.commitment=p_commitment AND b.invalidated_at IS NULL AND v.decision='approve'
      AND NOT EXISTS(SELECT 1 FROM app.approval_votes n WHERE n.organization_id=a.organization_id
        AND n.approval_id=a.id AND n.decision='deny'))
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_consumed(uuid,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.activate_mini_app_release(p_review uuid,p_hash text,p_commitment text,p_release uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=app.mini_app_actor(true); r app.mini_app_reviews%ROWTYPE;
  manifest jsonb; step jsonb; new_generation int; totals record;
BEGIN
  IF org IS NULL OR actor IS NULL THEN RETURN false; END IF;
  SELECT * INTO r FROM app.mini_app_reviews WHERE organization_id=org AND id=p_review
    AND status='pending' AND kind IN ('publish','migration','recovery') AND actor=ANY(reviewers);
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app:'||org||':'||r.app_id,0));
  PERFORM 1 FROM app.mini_apps WHERE organization_id=org AND id=r.app_id FOR UPDATE;
  PERFORM 1 FROM app.mini_app_collections WHERE organization_id=org AND app_id=r.app_id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM app.mini_app_documents WHERE organization_id=org AND app_id=r.app_id ORDER BY collection_id,id FOR UPDATE;
  IF NOT app.mini_app_consumed(p_review,p_hash,p_commitment)
    OR (r.impact->>'rejected')::int IS DISTINCT FROM 0 OR (r.impact->>'reversible')::boolean IS NOT TRUE THEN RETURN false; END IF;
  SELECT v.manifest INTO manifest FROM app.mini_app_versions v
    WHERE v.organization_id=org AND v.app_id=r.app_id AND v.id=r.version_id AND v.digest=r.bindings->>'target'
      AND v.source_hash=r.bindings->>'source' AND v.schema_hash=r.bindings->>'schema'
      AND v.binding_hash=r.bindings->>'sources' AND v.manifest->>'abi'='1';
  IF manifest IS NULL THEN RETURN false; END IF;
  SELECT coalesce((SELECT h.generation FROM app.mini_app_heads h WHERE h.organization_id=org AND h.app_id=r.app_id),0)+1
    INTO new_generation;
  IF r.kind='recovery' THEN
    IF NOT EXISTS(SELECT 1 FROM app.mini_app_releases h WHERE h.organization_id=org AND h.app_id=r.app_id
        AND h.id=(r.request->>'releaseId')::uuid AND h.version_id=r.version_id
        AND (h.generation<new_generation-1 OR (h.generation=new_generation-1 AND h.id=r.base_release_id
          AND (r.bindings->>'active')::boolean IS FALSE AND r.bindings->'steps'='[]'::jsonb
          AND r.request->'transforms'='[]'::jsonb))) THEN RETURN false; END IF;
  ELSE
    UPDATE app.mini_app_drafts d SET state='published' WHERE d.organization_id=org AND d.app_id=r.app_id
      AND d.version_id=r.version_id AND d.author_id=r.requested_by AND d.state='pending'
      AND d.base_release_id IS NOT DISTINCT FROM r.base_release_id;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  INSERT INTO app.mini_app_releases(organization_id,app_id,id,version_id,generation,approval_id,published_by,bindings)
    VALUES(org,r.app_id,p_release,r.version_id,new_generation,r.approval_id,actor,
      jsonb_build_object('inverse',r.bindings->'inverse','boards',coalesce(r.bindings->'boards','{}'::jsonb)));
  SELECT * INTO totals FROM app.mini_app_transition(org,r.app_id,r.base_release_id,r.version_id,r.bindings->'steps',p_release);
  IF NOT FOUND OR totals.fits IS NOT TRUE OR totals.rejected<>0
      OR totals.affected IS DISTINCT FROM (r.impact->>'affected')::int
      OR totals.retained IS DISTINCT FROM (r.impact->>'retained')::int THEN
    RAISE EXCEPTION 'mini_app_changed' USING ERRCODE='23514';
  END IF;
  UPDATE app.mini_app_collections c SET active=false WHERE c.organization_id=org AND c.app_id=r.app_id AND c.active
    AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(manifest->'collections') x WHERE x->>'id'=c.id::text);
  FOR step IN SELECT value FROM jsonb_array_elements(manifest->'collections') ORDER BY value->>'id' LOOP
    INSERT INTO app.mini_app_collections AS c (organization_id,app_id,id,source,mode)
      VALUES(org,r.app_id,(step->>'id')::uuid,step#>>'{source,kind}',step->>'mode')
    ON CONFLICT(organization_id,app_id,id) DO UPDATE SET active=true,mode=excluded.mode
      WHERE c.source=excluded.source AND (c.mode<>'personal' OR excluded.mode='personal')
        AND (c.mode<>'edit_own' OR excluded.mode<>'shared');
    IF NOT FOUND THEN RAISE EXCEPTION 'mini_app_changed' USING ERRCODE='23514'; END IF;
  END LOOP;
  INSERT INTO app.mini_app_heads(organization_id,app_id,release_id,generation,active)
    VALUES(org,r.app_id,p_release,new_generation,true)
    ON CONFLICT(organization_id,app_id) DO UPDATE SET release_id=excluded.release_id,generation=excluded.generation,active=true;
  UPDATE app.mini_app_reviews SET status='approved' WHERE organization_id=org AND id=p_review AND status='pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'mini_app_changed' USING ERRCODE='23514'; END IF;
  UPDATE app.mini_app_links SET revoked_at=clock_timestamp() WHERE organization_id=org AND app_id=r.app_id AND revoked_at IS NULL;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION app.activate_mini_app_release(uuid,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.activate_mini_app_release(uuid,text,text,uuid) TO ocw_app;


-- An administrator can retire the exact published generation, never reactivate an earlier one.
CREATE OR REPLACE FUNCTION app.unpublish_mini_app(p_app uuid,p_release uuid,p_generation integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
BEGIN
  IF org IS NULL OR app.mini_app_actor(true) IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app:'||org||':'||p_app,0));
  UPDATE app.mini_app_heads SET active=false WHERE organization_id=org AND app_id=p_app
    AND release_id=p_release AND generation=p_generation AND active;
  RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.unpublish_mini_app(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.unpublish_mini_app(uuid,uuid,integer) TO ocw_app;


-- Chat already authorized the channel change. Match current projections in this tenant only.
-- No card, template label, private field value or app manifest is returned to the dispatcher.
CREATE OR REPLACE FUNCTION app.mini_app_board_watchers(
  p_board uuid, p_kind text, p_fields jsonb, p_user uuid, p_destination uuid
) RETURNS TABLE (mount_id uuid,user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  matches uuid[];
BEGIN
  IF org IS NULL OR app.mini_app_actor() IS NULL OR p_kind NOT IN ('rows','fields','access','destination')
    OR NOT EXISTS(SELECT 1 FROM app.boards b WHERE b.organization_id=org AND b.conversation_id=p_board)
    THEN RETURN; END IF;
  IF p_kind IN ('rows','fields') AND NOT EXISTS(
    SELECT 1 FROM app.conversations ch WHERE ch.organization_id=org AND ch.id=p_board AND ch.archived_at IS NULL
      AND (ch.visibility='public' OR EXISTS(SELECT 1 FROM app.conversation_members cm
        WHERE cm.organization_id=org AND cm.conversation_id=p_board AND cm.member_kind='user' AND cm.member_id=app.mini_app_actor()))
    ) THEN RETURN; END IF;
  IF p_kind='destination' AND p_destination IS DISTINCT FROM (
      SELECT bc.id FROM app.board_columns bc WHERE bc.organization_id=org AND bc.conversation_id=p_board
      ORDER BY (bc.category='backlog') DESC,bc.rank COLLATE "C",bc.id LIMIT 1
    ) THEN RETURN; END IF;
  SELECT array_agg(DISTINCT m.id ORDER BY m.id) INTO matches
    FROM app.mini_app_mounts m
    JOIN app.mini_app_heads h ON h.organization_id=m.organization_id AND h.app_id=m.app_id AND h.release_id=m.release_id AND h.active
    JOIN app.mini_apps a ON a.organization_id=m.organization_id AND a.id=m.app_id AND a.audience_revision=m.audience_revision
    JOIN app.mini_app_releases rel ON rel.organization_id=m.organization_id AND rel.app_id=m.app_id AND rel.id=m.release_id
    JOIN app.mini_app_versions v ON v.organization_id=m.organization_id AND v.app_id=m.app_id AND v.id=rel.version_id
    JOIN app.org_members u ON u.organization_id=m.organization_id AND u.user_id=m.user_id AND u.deactivated_at IS NULL
    JOIN auth.session s ON s.id=m.session_id AND s.user_id=m.user_id AND s.active_organization_id=m.organization_id AND s.expires_at>clock_timestamp()
    CROSS JOIN LATERAL jsonb_array_elements(v.manifest->'collections') c
    WHERE m.organization_id=org AND (p_user IS NULL OR m.user_id=p_user)
      AND m.board_rights @> jsonb_build_array(jsonb_build_object('channelId',p_board,'alias',c->>'alias'))
      AND m.closed_at IS NULL AND m.expires_at>clock_timestamp()
      AND c->'source'->>'kind'='board' AND c->'source'->>'channelId'=p_board::text
      AND rel.bindings->'boards'->(c->>'alias')->>'channelId'=p_board::text
      AND ((p_kind='access' AND (
            (p_user IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.conversation_members cm
              WHERE cm.organization_id=org AND cm.conversation_id=p_board AND cm.member_kind='user' AND cm.member_id=p_user))
            OR EXISTS(SELECT 1 FROM app.conversations ch WHERE ch.organization_id=org AND ch.id=p_board AND ch.archived_at IS NOT NULL)
            OR EXISTS(SELECT 1 FROM app.boards b WHERE b.organization_id=org AND b.conversation_id=p_board
              AND b.template_id::text IS DISTINCT FROM c->'source'->>'templateId')))
        OR (p_kind='destination' AND c->'operations' ? 'create'
          AND rel.bindings->'boards'->(c->>'alias')->>'defaultColumn' IS DISTINCT FROM p_destination::text)
        OR (p_kind IN ('rows','fields') AND m.subscriptions ? (c->>'alias') AND c->'operations' ? 'subscribe'
          AND (p_kind='rows' OR EXISTS(SELECT 1 FROM jsonb_array_elements(c->'fields') f WHERE p_fields ? (f->>'id')))))
      AND EXISTS(SELECT 1 FROM app.mini_app_grants g
        JOIN app.mini_app_rights r ON r.organization_id=g.organization_id AND r.grant_id=g.id AND r.app_id=g.app_id
        WHERE g.organization_id=m.organization_id AND g.app_id=m.app_id AND r.collection_id=(c->>'id')::uuid AND NOT r.recipient
          AND ((g.target_kind='organization' AND g.target_id=m.organization_id)
            OR (g.target_kind='person' AND g.target_id=m.user_id)
            OR (g.target_kind='team' AND EXISTS(SELECT 1 FROM app.unit_memberships t
              JOIN app.org_units t2 ON t2.organization_id=t.organization_id AND t2.id=t.unit_id AND t2.kind='team'
              WHERE t.organization_id=m.organization_id AND t.unit_id=g.target_id AND t.user_id=m.user_id))));
  IF matches IS NULL THEN RETURN; END IF;
  IF p_kind IN ('access','destination') THEN
    -- Same order as app retirement, even when multiple applications use this board.
    PERFORM 1 FROM app.mini_app_mounts m WHERE m.organization_id=org AND m.id=ANY(matches) ORDER BY m.id FOR UPDATE;
    RETURN QUERY UPDATE app.mini_app_mounts m SET closed_at=clock_timestamp()
      WHERE m.organization_id=org AND m.id=ANY(matches) AND m.closed_at IS NULL RETURNING m.id,NULL::uuid;
  ELSE
    RETURN QUERY SELECT m.id,m.user_id FROM app.mini_app_mounts m
      WHERE m.organization_id=org AND m.id=ANY(matches) AND m.closed_at IS NULL ORDER BY m.id;
  END IF;
END $fn$;
REVOKE ALL ON FUNCTION app.mini_app_board_watchers(uuid,text,jsonb,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_board_watchers(uuid,text,jsonb,uuid,uuid) TO ocw_app;

-- Only the source ids and capabilities of existing sessions, never records or handles.
-- A writer whose Chat permission is removed must reopen even if a policy is then restored.
CREATE OR REPLACE FUNCTION app.mini_app_board_dependents(p_board uuid)
RETURNS TABLE (mount_id uuid,user_id uuid,channel_id uuid,writable boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT m.id,m.user_id,(b->>'channelId')::uuid,bool_or((b->>'write')::boolean)
    FROM app.mini_app_mounts m CROSS JOIN LATERAL jsonb_array_elements(m.board_rights) b
    WHERE m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND app.mini_app_actor() IS NOT NULL AND m.closed_at IS NULL AND m.expires_at>clock_timestamp()
      AND (p_board IS NULL OR b->>'channelId'=p_board::text)
    GROUP BY m.id,m.user_id,(b->>'channelId')::uuid ORDER BY 3,1
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_board_dependents(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_board_dependents(uuid) TO ocw_app;

-- A deployment transition is serialized and fenced across API replicas. An old process
-- cannot validate a link with a later installation generation, even if the sites match again.
CREATE OR REPLACE FUNCTION app.observe_mini_app_policy(p_hash text,p_enabled boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE state app.mini_app_policies%ROWTYPE;
BEGIN
  IF nullif(current_setting('app.organization_id',true),'') IS NOT NULL
    OR nullif(current_setting('app.user_id',true),'') IS NOT NULL
    OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' OR p_enabled IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app-installation-v1',0));
  SELECT * INTO state FROM app.mini_app_policies WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO app.mini_app_policies(singleton,policy_hash,enabled) VALUES(true,p_hash,p_enabled) RETURNING * INTO state;
  ELSIF state.policy_hash<>p_hash OR state.enabled<>p_enabled THEN
    UPDATE app.mini_app_policies SET generation=generation+1,policy_hash=p_hash,enabled=p_enabled WHERE singleton RETURNING * INTO state;
    UPDATE app.mini_app_links SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
  END IF;
  RETURN state.generation;
END $fn$;
REVOKE ALL ON FUNCTION app.observe_mini_app_policy(text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.observe_mini_app_policy(text,boolean) TO ocw_app;

CREATE OR REPLACE FUNCTION app.mini_app_policy_current(p_generation integer,p_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  PERFORM 1 FROM app.mini_app_policies s WHERE s.singleton AND s.enabled
    AND s.generation=p_generation AND s.policy_hash=p_hash FOR SHARE;
  RETURN FOUND;
END $fn$;
REVOKE ALL ON FUNCTION app.mini_app_policy_current(integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_policy_current(integer,text) TO ocw_app;

-- Only current public managers may test whether a proposed administrator can also
-- see the chosen source. Submission schemas convey no right to view prior answers.
CREATE OR REPLACE FUNCTION app.mini_app_source_grants(p_app uuid,p_collection uuid,p_user uuid,p_mode text)
RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT CASE WHEN p_mode='submit' AND c.source='submissions' THEN '{}'::uuid[]
    WHEN p_mode='read' AND c.source='documents' THEN
      (SELECT array_agg(g.id ORDER BY g.id)
        FROM app.mini_app_grants g
        JOIN app.mini_app_rights r ON r.organization_id=g.organization_id AND r.app_id=g.app_id AND r.grant_id=g.id
        WHERE g.organization_id=c.organization_id AND g.app_id=p_app AND r.collection_id=c.id AND NOT r.recipient
          AND ((g.target_kind='person' AND g.target_id=p_user)
            OR (g.target_kind='organization' AND g.target_id=c.organization_id)
            OR (g.target_kind='team' AND EXISTS(SELECT 1 FROM app.unit_memberships t
              JOIN app.org_units u ON u.organization_id=t.organization_id AND u.id=t.unit_id AND u.kind='team'
              WHERE t.organization_id=g.organization_id AND t.unit_id=g.target_id AND t.user_id=p_user)))) END
    FROM app.mini_app_collections c JOIN app.org_members m ON m.organization_id=c.organization_id
    WHERE c.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND c.id=p_collection AND c.app_id=p_app AND c.active AND c.mode='shared'
      AND m.user_id=p_user AND m.role='admin' AND m.deactivated_at IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_source_grants(uuid,uuid,uuid,text) FROM PUBLIC,ocw_app;

CREATE OR REPLACE FUNCTION app.mini_app_public_grants(p_app uuid,p_collection uuid,p_user uuid,p_mode text)
RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT app.mini_app_source_grants(p_app,p_collection,p_user,p_mode)
    WHERE app.mini_app_actor(true) IS NOT NULL
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_public_grants(uuid,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_public_grants(uuid,uuid,uuid,text) TO ocw_app;

-- The one server_apply materialization. The canonical UTF-8 bytes must be exactly those
-- committed by the reviewed action. Neither the link nor its secret exists at this point.
CREATE OR REPLACE FUNCTION app.approve_mini_app_public(
  p_review uuid,p_hash text,p_commitment text,p_policy text,p_payload text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
        r app.mini_app_reviews%ROWTYPE; b jsonb; payload jsonb; h text;
BEGIN
  IF org IS NULL OR app.mini_app_actor(true) IS NULL OR p_payload IS NULL OR octet_length(p_payload)>2097152
     OR NOT app.mini_app_consumed(p_review,p_hash,p_commitment) THEN RETURN false; END IF;
  SELECT * INTO r FROM app.mini_app_reviews WHERE organization_id=org AND id=p_review AND kind='public'
    AND status='pending' AND base_release_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  b:=r.bindings->'public';
  payload:=p_payload::jsonb;
  h:=encode(sha256(convert_to('ocw/mini-apps/abi-1/public-copy','UTF8')||decode('00','hex')||convert_to(p_payload,'UTF8')),'hex');
  IF b IS NULL OR NOT app.mini_app_policy_current((b->>'installation')::integer,p_policy)
    OR h IS DISTINCT FROM b->>'payloadHash' OR payload->>'mode' IS DISTINCT FROM b->>'mode'
    OR payload->>'expiresAt' IS DISTINCT FROM b->>'expiresAt' OR (b->>'expiresAt')::timestamptz<=clock_timestamp()
    OR r.request->'proposal'->>'collectionId' IS DISTINCT FROM b->>'collectionId'
    OR r.request->'proposal'->>'mode' IS DISTINCT FROM b->>'mode'
    OR app.mini_app_public_grants(r.app_id,(b->>'collectionId')::uuid,r.requested_by,b->>'mode') IS NULL
    OR app.mini_app_public_grants(r.app_id,(b->>'collectionId')::uuid,app.mini_app_actor(true),b->>'mode') IS NULL
    OR NOT EXISTS(SELECT 1 FROM app.mini_app_heads hd JOIN app.mini_app_releases rel
        ON rel.organization_id=hd.organization_id AND rel.app_id=hd.app_id AND rel.id=hd.release_id
      WHERE hd.organization_id=org AND hd.app_id=r.app_id AND hd.active AND hd.release_id=r.base_release_id AND rel.version_id=r.version_id)
    THEN RETURN false; END IF;
  -- Bound the entire management response, including unused approvals belonging
  -- to different issuers. The caller already holds the per-app issuance lock.
  IF (SELECT count(*) FROM app.mini_app_snapshots s
      JOIN app.mini_app_reviews rev ON rev.organization_id=org AND rev.id=s.review_id AND rev.app_id=s.app_id
      LEFT JOIN app.mini_app_links l ON l.organization_id=org AND l.app_id=s.app_id AND l.review_id=rev.id
      WHERE s.organization_id=org AND s.app_id=r.app_id AND s.release_id=r.base_release_id
        AND s.installation=(b->>'installation')::integer AND rev.status='approved'
        AND rev.audience_revision=r.audience_revision AND (s.payload->>'expiresAt')::timestamptz>clock_timestamp()
        AND ((l.id IS NULL AND rev.expires_at>clock_timestamp() AND rev.data_revision=r.data_revision)
          OR (l.id IS NOT NULL AND l.revoked_at IS NULL AND l.expires_at>clock_timestamp())))>=50
    THEN RETURN false; END IF;
  INSERT INTO app.mini_app_snapshots(organization_id,app_id,review_id,release_id,collection_id,mode,payload,payload_hash,installation)
    VALUES(org,r.app_id,r.id,r.base_release_id,(b->>'collectionId')::uuid,b->>'mode',payload,h,(b->>'installation')::integer);
  UPDATE app.mini_app_reviews SET status='approved' WHERE organization_id=org AND id=p_review AND status='pending';
  RETURN FOUND;
END $fn$;
REVOKE ALL ON FUNCTION app.approve_mini_app_public(uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.approve_mini_app_public(uuid,text,text,text,text) TO ocw_app;

-- Only the identifier and expiry of an approved action or active link appear in management.
-- The first-disclosure secret can never be recovered from these results.
CREATE OR REPLACE FUNCTION app.mini_app_public_list(p_app uuid,p_release uuid,p_generation integer)
RETURNS TABLE (review_id uuid,link_id uuid,revision integer,mode text,destination text,expires_at timestamptz,can_rotate boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT s.review_id,l.id,l.revision,s.mode,s.payload->>'destination',(s.payload->>'expiresAt')::timestamptz,r.requested_by=app.mini_app_actor(true)
    FROM app.mini_app_snapshots s
    JOIN app.mini_app_reviews r ON r.organization_id=s.organization_id AND r.id=s.review_id AND r.app_id=s.app_id
    JOIN app.approval_requests a ON a.organization_id=r.organization_id AND a.id=r.approval_id AND a.status='applied' AND a.consumed_at IS NOT NULL
    JOIN app.approval_review_bindings b ON b.organization_id=a.organization_id AND b.approval_id=a.id AND b.invalidated_at IS NULL
    JOIN app.mini_apps m ON m.organization_id=r.organization_id AND m.id=r.app_id AND m.audience_revision=r.audience_revision
    JOIN app.mini_app_heads h ON h.organization_id=r.organization_id AND h.app_id=r.app_id AND h.active AND h.release_id=s.release_id
    JOIN app.mini_app_policies p ON p.singleton AND p.enabled AND p.generation=s.installation
    LEFT JOIN app.mini_app_links l ON l.organization_id=s.organization_id AND l.app_id=s.app_id AND l.review_id=s.review_id
    WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND s.app_id=p_app AND s.release_id=p_release AND s.installation=p_generation AND app.mini_app_actor(true) IS NOT NULL
      AND r.kind='public' AND r.status='approved' AND (s.payload->>'expiresAt')::timestamptz>clock_timestamp()
      AND ((l.id IS NULL AND r.requested_by=app.mini_app_actor(true) AND r.data_revision=m.data_revision AND r.expires_at>clock_timestamp())
        OR (l.id IS NOT NULL AND l.revoked_at IS NULL AND l.expires_at>clock_timestamp()))
    ORDER BY s.created_at DESC,s.review_id
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_public_list(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_public_list(uuid,uuid,integer) TO ocw_app;

CREATE OR REPLACE FUNCTION app.activate_mini_app_public(
  p_app uuid,p_release uuid,p_review uuid,p_generation integer,p_policy text,p_access text,p_link uuid,p_handle text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
        actor uuid:=app.mini_app_actor(true); r app.mini_app_reviews%ROWTYPE;
BEGIN
  IF org IS NULL OR actor IS NULL OR NOT app.mini_app_policy_current(p_generation,p_policy) THEN RETURN false; END IF;
  SELECT * INTO r FROM app.mini_app_reviews WHERE organization_id=org AND app_id=p_app AND base_release_id=p_release
    AND id=p_review AND status='approved' AND kind='public' AND requested_by=actor FOR UPDATE;
  IF NOT FOUND OR r.bindings->'public'->>'accessHash' IS DISTINCT FROM p_access OR NOT EXISTS(
    SELECT 1 FROM app.mini_app_public_list(p_app,p_release,p_generation) q WHERE q.review_id=p_review AND q.link_id IS NULL)
    OR app.mini_app_public_grants(p_app,(r.bindings->'public'->>'collectionId')::uuid,actor,r.bindings->'public'->>'mode') IS NULL
    THEN RETURN false; END IF;
  INSERT INTO app.mini_app_links(organization_id,app_id,id,review_id,release_id,collection_id,mode,handle_hash,
    activated_by,access_hash,audience_revision,expires_at)
    SELECT org,p_app,p_link,p_review,p_release,s.collection_id,s.mode,p_handle,actor,p_access,r.audience_revision,(s.payload->>'expiresAt')::timestamptz
    FROM app.mini_app_snapshots s WHERE s.organization_id=org AND s.review_id=p_review AND s.app_id=p_app AND s.release_id=p_release
      AND s.installation=p_generation AND s.payload_hash=r.bindings->'public'->>'payloadHash' ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $fn$;
REVOKE ALL ON FUNCTION app.activate_mini_app_public(uuid,uuid,uuid,integer,text,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.activate_mini_app_public(uuid,uuid,uuid,integer,text,text,uuid,text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.change_mini_app_public(
  p_app uuid,p_release uuid,p_link uuid,p_revision integer,p_generation integer,p_policy text,p_handle text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
BEGIN
  IF org IS NULL OR app.mini_app_actor(true) IS NULL OR NOT app.mini_app_policy_current(p_generation,p_policy)
    OR NOT EXISTS(SELECT 1 FROM app.mini_app_public_list(p_app,p_release,p_generation) l
      WHERE l.link_id=p_link AND l.revision=p_revision)
    THEN RETURN false; END IF;
  IF p_handle IS NULL THEN
    UPDATE app.mini_app_links SET revoked_at=clock_timestamp()
      WHERE organization_id=org AND id=p_link AND app_id=p_app AND release_id=p_release AND revoked_at IS NULL AND revision=p_revision;
  ELSE
    UPDATE app.mini_app_links SET handle_hash=p_handle,revision=revision+1
      WHERE organization_id=org AND id=p_link AND app_id=p_app AND release_id=p_release AND revoked_at IS NULL
        AND revision=p_revision AND expires_at>clock_timestamp() AND activated_by=app.mini_app_actor(true);
  END IF;
  RETURN FOUND;
END $fn$;
REVOKE ALL ON FUNCTION app.change_mini_app_public(uuid,uuid,uuid,integer,integer,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.change_mini_app_public(uuid,uuid,uuid,integer,integer,text,text) TO ocw_app;


-- A pre-tenant exchange can route one well-formed, current digest only. No public
-- payload, member, session, source address or answer is returned before tenant binding.
CREATE OR REPLACE FUNCTION app.lookup_mini_app_public(p_handle text)
RETURNS TABLE(organization_id uuid,app_id uuid,link_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT l.organization_id,l.app_id,l.id
  FROM app.mini_app_links l
  JOIN app.mini_app_snapshots s ON s.organization_id=l.organization_id AND s.app_id=l.app_id AND s.review_id=l.review_id
  JOIN app.mini_app_policies p ON p.singleton AND p.enabled AND p.generation=s.installation
  WHERE nullif(current_setting('app.organization_id',true),'') IS NULL
    AND nullif(current_setting('app.user_id',true),'') IS NULL AND p_handle ~ '^[a-f0-9]{64}$'
    AND l.handle_hash=p_handle AND l.revoked_at IS NULL AND l.expires_at>clock_timestamp()
$fn$;
REVOKE ALL ON FUNCTION app.lookup_mini_app_public(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_mini_app_public(text) TO ocw_app;

-- A live digest permits exactly one immutable, reviewed projection. Internal binding
-- metadata is for the resolver only. No document or submission table is read.
CREATE OR REPLACE FUNCTION app.mini_app_public_payload(
  p_app uuid,p_link uuid,p_handle text,p_generation integer,p_policy text
) RETURNS TABLE(release_id uuid,collection_id uuid,revision integer,payload jsonb,payload_hash text,
    approved_at timestamptz,issuer uuid,reviewers uuid[],policy_hash text,access_hash text,
    audience_revision integer,issuer_grants uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
BEGIN
  IF org IS NULL OR nullif(current_setting('app.user_id',true),'') IS NOT NULL
    OR p_handle IS NULL OR p_handle !~ '^[a-f0-9]{64}$'
    OR NOT app.mini_app_policy_current(p_generation,p_policy) THEN RETURN; END IF;
  RETURN QUERY
    SELECT l.release_id,l.collection_id,l.revision,s.payload,s.payload_hash,s.created_at,l.activated_by,r.reviewers,
      r.policy_hash,l.access_hash,l.audience_revision,
      app.mini_app_source_grants(p_app,l.collection_id,l.activated_by,l.mode)
    FROM app.mini_app_links l
    JOIN app.mini_app_snapshots s ON s.organization_id=org AND s.app_id=p_app AND s.review_id=l.review_id
      AND s.collection_id=l.collection_id AND s.release_id=l.release_id AND s.mode=l.mode AND s.installation=p_generation
    JOIN app.mini_apps m ON m.organization_id=org AND m.id=p_app AND m.audience_revision=l.audience_revision
    JOIN app.mini_app_heads h ON h.organization_id=org AND h.app_id=p_app AND h.active AND h.release_id=l.release_id
    JOIN app.mini_app_reviews r ON r.organization_id=org AND r.app_id=p_app AND r.id=l.review_id AND r.status='approved'
      AND r.kind='public' AND r.base_release_id=l.release_id AND r.audience_revision=l.audience_revision
      AND r.requested_by=l.activated_by AND r.bindings->'public'->>'accessHash'=l.access_hash
      AND r.bindings->'public'->>'payloadHash'=s.payload_hash AND r.bindings->'public'->>'mode'=l.mode
      AND (r.bindings->'public'->>'expiresAt')::timestamptz=l.expires_at
    JOIN app.approval_requests a ON a.organization_id=org AND a.id=r.approval_id AND a.status='applied'
      AND a.consumed_at IS NOT NULL AND a.kind='mini_app.public' AND a.mode='server_apply'
      AND a.resource_type='mini_app_review' AND a.resource_id=r.id AND a.requested_for_user_id=r.requested_by
      AND a.decided_by<>r.requested_by AND a.decided_by=ANY(r.reviewers)
    JOIN app.approval_review_bindings b ON b.organization_id=org AND b.approval_id=a.id AND b.invalidated_at IS NULL
      AND b.eligible_ids=r.reviewers AND NOT b.requester_required
    WHERE l.organization_id=org AND l.id=p_link AND l.app_id=p_app AND l.handle_hash=p_handle
      AND l.revoked_at IS NULL AND l.expires_at>clock_timestamp() AND s.mode=s.payload->>'mode'
      AND app.mini_app_source_grants(p_app,l.collection_id,l.activated_by,l.mode) IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM unnest(r.reviewers) v(user_id)
        WHERE app.mini_app_source_grants(p_app,l.collection_id,v.user_id,l.mode) IS NULL)
      AND EXISTS(SELECT 1 FROM app.approval_votes v WHERE v.organization_id=org AND v.approval_id=a.id
        AND v.user_id=a.decided_by AND v.decision='approve')
    FOR SHARE OF l;
END $fn$;
REVOKE ALL ON FUNCTION app.mini_app_public_payload(uuid,uuid,text,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_public_payload(uuid,uuid,text,integer,text) TO ocw_app;

-- An intervening change to a public-review rule retires existing exposure even if
-- an operator later restores the previous rule. Serialize against the issuance gate.
CREATE OR REPLACE FUNCTION app.retire_mini_app_policy_links()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid;
BEGIN
  IF TG_OP<>'INSERT' AND OLD.tool_pattern='mini_app.public' THEN org:=OLD.organization_id; END IF;
  IF TG_OP<>'DELETE' AND NEW.tool_pattern='mini_app.public' THEN org:=NEW.organization_id; END IF;
  IF org IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app-issuance:'||org::text,0));
  UPDATE app.mini_app_links SET revoked_at=clock_timestamp() WHERE organization_id=org AND revoked_at IS NULL;
  RETURN NULL;
END $fn$;
REVOKE ALL ON FUNCTION app.retire_mini_app_policy_links() FROM PUBLIC;
CREATE OR REPLACE TRIGGER retire_mini_app_policy_links AFTER INSERT OR UPDATE OR DELETE ON app.tool_approval_policies
  FOR EACH ROW EXECUTE FUNCTION app.retire_mini_app_policy_links();


-- The attempt key binds its random ticket to the precise link rotation and form.
-- Only the manifest's dedicated intake can receive a row. Read-only copies never issue attempts.
CREATE OR REPLACE FUNCTION app.mini_app_attempt_key(p_org uuid,p_app uuid,p_link uuid,p_release uuid,
  p_collection uuid,p_revision integer,p_generation integer,p_handle text,p_form text,p_ticket text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT encode(sha256(convert_to(concat_ws('/','ocw','mini-apps','submit-v1',p_org,p_app,p_link,p_release,
    p_collection,p_revision,p_generation,p_handle,p_form,p_ticket),'UTF8')),'hex')
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_attempt_key(uuid,uuid,uuid,uuid,uuid,integer,integer,text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.begin_mini_app_attempt(
  p_app uuid,p_link uuid,p_handle text,p_generation integer,p_policy text,p_ticket text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; state record;
        deadline timestamptz; ticket text;
BEGIN
  IF org IS NULL OR nullif(current_setting('app.user_id',true),'') IS NOT NULL
    OR p_ticket IS NULL OR p_ticket !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app:'||org||':'||p_app,0));
  SELECT * INTO state FROM app.mini_app_public_payload(p_app,p_link,p_handle,p_generation,p_policy);
  IF NOT FOUND OR state.payload->>'mode' IS DISTINCT FROM 'submit' THEN RETURN false; END IF;
  deadline:=least(now()+interval '24 hours',(state.payload->>'expiresAt')::timestamptz);
  IF deadline<=clock_timestamp() THEN RETURN false; END IF;
  DELETE FROM app.mini_app_attempts WHERE organization_id=org AND app_id=p_app AND expires_at<=clock_timestamp();
  IF (SELECT count(*) FROM app.mini_app_attempts WHERE organization_id=org AND app_id=p_app)
    +(SELECT count(*) FROM app.mini_app_receipts WHERE organization_id=org AND app_id=p_app AND expires_at>clock_timestamp())>=10000
    THEN RETURN false; END IF;
  ticket:=app.mini_app_attempt_key(org,p_app,p_link,state.release_id,state.collection_id,state.revision,
    p_generation,p_handle,state.payload_hash,p_ticket);
  INSERT INTO app.mini_app_attempts(organization_id,app_id,link_id,collection_id,attempt_hash,expires_at)
    VALUES(org,p_app,p_link,state.collection_id,ticket,deadline) ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $fn$;
REVOKE ALL ON FUNCTION app.begin_mini_app_attempt(uuid,uuid,text,integer,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.begin_mini_app_attempt(uuid,uuid,text,integer,text,text) TO ocw_app;

-- The first transaction validates the exact ticket and arguments. A new attempt
-- reserves the shared rate slot outside SQL. The second transaction repeats every
-- check, serializes the winner and returns only an internal receipt state.
CREATE OR REPLACE FUNCTION app.submit_mini_app_form(
  p_app uuid,p_link uuid,p_handle text,p_generation integer,p_policy text,p_ticket text,p_body text,p_write boolean
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
        state record; attempt app.mini_app_attempts%ROWTYPE; ticket text; fingerprint text; body jsonb; fields jsonb;
BEGIN
  IF org IS NULL OR nullif(current_setting('app.user_id',true),'') IS NOT NULL
    OR p_ticket IS NULL OR p_ticket !~ '^[a-f0-9]{64}$' OR p_body IS NULL OR octet_length(p_body)>32768 OR p_write IS NULL
    THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mini-app:'||org||':'||p_app,0));
  SELECT * INTO state FROM app.mini_app_public_payload(p_app,p_link,p_handle,p_generation,p_policy);
  IF NOT FOUND OR state.payload->>'mode' IS DISTINCT FROM 'submit' THEN RETURN NULL; END IF;
  ticket:=app.mini_app_attempt_key(org,p_app,p_link,state.release_id,state.collection_id,state.revision,
    p_generation,p_handle,state.payload_hash,p_ticket);
  SELECT * INTO attempt FROM app.mini_app_attempts WHERE organization_id=org AND app_id=p_app
    AND link_id=p_link AND collection_id=state.collection_id AND attempt_hash=ticket AND mode='submit' FOR UPDATE;
  IF NOT FOUND OR attempt.expires_at<=clock_timestamp() OR (state.payload->>'expiresAt')::timestamptz<=clock_timestamp()
    THEN RETURN NULL; END IF;
  body:=p_body::jsonb;
  fields:=state.payload->'fields';
  IF jsonb_typeof(body)<>'object' OR jsonb_typeof(fields) IS DISTINCT FROM 'array' OR jsonb_array_length(fields)=0
    OR EXISTS(SELECT 1 FROM jsonb_object_keys(body) k WHERE NOT EXISTS(
        SELECT 1 FROM jsonb_array_elements(fields) f WHERE f->>'id'=k AND f->>'writable'='true'))
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(fields) f WHERE app.mini_app_field_valid(f,body->(f->>'id')) IS NOT TRUE)
    THEN RETURN NULL; END IF;
  fingerprint:=encode(sha256(convert_to('ocw/mini-apps/form-v1/'||ticket||'/'||p_body,'UTF8')),'hex');
  IF attempt.submitted_at IS NOT NULL THEN
    RETURN CASE WHEN attempt.payload_hash=fingerprint THEN 'received' ELSE NULL END;
  END IF;
  IF NOT p_write THEN RETURN 'ready'; END IF;
  UPDATE app.mini_app_attempts SET payload_hash=fingerprint,submitted_at=clock_timestamp()
    WHERE organization_id=org AND attempt_hash=ticket AND submitted_at IS NULL AND expires_at>clock_timestamp();
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO app.mini_app_submissions(organization_id,app_id,link_id,collection_id,attempt_hash,body,bytes)
    VALUES(org,p_app,p_link,state.collection_id,ticket,body,app.mini_app_body_size(body));
  RETURN 'inserted';
END $fn$;
REVOKE ALL ON FUNCTION app.submit_mini_app_form(uuid,uuid,text,integer,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.submit_mini_app_form(uuid,uuid,text,integer,text,text,text,boolean) TO ocw_app;


-- ADR-0074. The generic tenant policy above is necessary but never sufficient. A transaction
-- without a live person can read nothing by default. Workers enter through the fixed operations below.
CREATE OR REPLACE FUNCTION app.delg_user()
RETURNS uuid LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT m.user_id FROM app.org_members m
   WHERE m.organization_id = nullif(current_setting('app.organization_id',true),'')::uuid
     AND m.user_id = nullif(current_setting('app.user_id',true),'')::uuid AND m.deactivated_at IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.delg_user() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delg_user() TO ocw_app;

-- A cookie receipt may never be read from a different session of the very same member.
CREATE OR REPLACE FUNCTION app.delg_live_session()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT s.id::text FROM auth.session s
   WHERE s.id::text = nullif(current_setting('app.session_id',true),'')
     AND s.active_organization_id = nullif(current_setting('app.organization_id',true),'')::uuid
     AND s.user_id = app.delg_user() AND s.expires_at > statement_timestamp()
$fn$;
REVOKE ALL ON FUNCTION app.delg_live_session() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delg_live_session() TO ocw_app;

-- The owning route always calls the live resolver too. This additional SQL ceiling accepts
-- only the two explicit administrative scopes and checks every relevant deny in the same tenant.
CREATE OR REPLACE FUNCTION app.delg_controller(p_permission text)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p_permission IN ('rule.manage','tool_approval.manage') AND EXISTS (
    SELECT FROM app.org_members m
     WHERE m.organization_id = nullif(current_setting('app.organization_id',true),'')::uuid
       AND m.user_id = app.delg_user() AND m.role='admin' AND m.deactivated_at IS NULL
       AND NOT EXISTS (
         SELECT FROM app.permission_rules r
          WHERE r.organization_id=m.organization_id AND r.effect='deny' AND r.path_prefix IS NULL AND r.tool IS NULL
            AND r.permission IN (p_permission,split_part(p_permission,'.',1)||'.*')
            AND (r.subject_kind='everyone' OR (r.subject_kind='role' AND r.subject_id=m.role)
                 OR (r.subject_kind='user' AND r.subject_id=m.user_id::text))
            AND (r.scope_unit_id IS NULL OR EXISTS (
              SELECT FROM app.unit_memberships um JOIN app.org_units u ON u.organization_id=um.organization_id AND u.id=um.unit_id
              WHERE um.organization_id=m.organization_id AND um.user_id=m.user_id AND r.scope_unit_id=ANY(u.path)
            ))
        )
  )
$fn$;
REVOKE ALL ON FUNCTION app.delg_controller(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delg_controller(text) TO ocw_app;

-- No concatenation of user input. All expressions below are literal policy definitions.
-- RLS protects reads independently of the per-operation grants and transition triggers.
DO $delg$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('delegated_mandates', $q$requester_id=app.delg_user() OR app.delg_controller('rule.manage')$q$),
    ('delegated_turns', $q$requester_id=app.delg_user()$q$),
    ('delegated_targets', $q$EXISTS (SELECT FROM app.delegated_mandates m WHERE m.id=mandate_id AND m.requester_id=app.delg_user())$q$),
    ('delegated_actions', $q$requester_id=app.delg_user()$q$),
    ('adaptive_nominations', $q$requester_id=app.delg_user() OR (app.delg_controller('tool_approval.manage') AND created_at > statement_timestamp()-interval '24 hours')$q$),
    ('adaptive_families', $q$requester_id=app.delg_user() OR app.delg_controller('tool_approval.manage')$q$),
    ('adaptive_rules', $q$requester_id=app.delg_user() OR app.delg_controller('tool_approval.manage')$q$),
    ('adaptive_reviewers', $q$EXISTS (SELECT FROM app.adaptive_rules r WHERE r.id=rule_id)$q$),
    ('adaptive_predictions', $q$EXISTS (SELECT FROM app.adaptive_rules r WHERE r.id=rule_id AND r.requester_id=app.delg_user())$q$),
    ('adaptive_decisions', $q$EXISTS (SELECT FROM app.adaptive_predictions p WHERE p.id=prediction_id)$q$),
    ('adaptive_effects', $q$EXISTS (SELECT FROM app.adaptive_predictions p WHERE p.id=prediction_id)$q$),
    ('adaptive_feedback', $q$owner_id=app.delg_user() AND EXISTS (SELECT FROM app.adaptive_predictions p WHERE p.id=prediction_id)$q$),
    ('adaptive_holds', $q$EXISTS (SELECT FROM app.adaptive_families f WHERE f.id=family_id AND f.requester_id=app.delg_user())$q$),
    ('adaptive_reviews', $q$admin_id=app.delg_user() AND session_id=app.delg_live_session()
      AND app.delg_controller('tool_approval.manage')
      AND EXISTS (SELECT FROM app.adaptive_rules r WHERE r.organization_id=adaptive_reviews.organization_id
        AND r.id=adaptive_reviews.rule_id AND r.requester_id<>adaptive_reviews.admin_id)
      AND NOT EXISTS (SELECT FROM app.adaptive_reviewers v WHERE v.organization_id=adaptive_reviews.organization_id
        AND v.rule_id=adaptive_reviews.rule_id AND v.reviewer_id=adaptive_reviews.admin_id)$q$),
    ('adaptive_activations', $q$EXISTS (SELECT FROM app.adaptive_rules r WHERE r.id=rule_id)$q$),
    ('adaptive_releases', $q$EXISTS (SELECT FROM app.adaptive_activations a WHERE a.id=activation_id)$q$),
    ('adaptive_claims', $q$EXISTS (SELECT FROM app.adaptive_predictions p WHERE p.id=prediction_id)$q$),
    ('transfer_receipts', $q$owner_id=app.delg_user() AND session_id=app.delg_live_session()$q$),
    ('transfer_origins', $q$EXISTS (SELECT FROM app.conversation_members m WHERE m.conversation_id=transfer_origins.conversation_id AND m.member_kind='user' AND m.member_id=app.delg_user())$q$),
    ('saved_folders', $q$owner_id=app.delg_user()$q$),
    ('saved_file_provenance', $q$owner_id=app.delg_user()$q$),
    ('file_share_epochs', 'false'),
    ('file_share_reviews', $q$owner_id=app.delg_user() AND session_id=app.delg_live_session()$q$),
    ('file_share_grants', $q$owner_id=app.delg_user()$q$),
    ('file_share_members', $q$EXISTS(SELECT FROM app.file_share_grants g WHERE g.id=grant_id AND g.owner_id=app.delg_user())$q$),
    ('file_share_items', $q$owner_id=app.delg_user()$q$),
    ('file_share_edges', $q$EXISTS(SELECT FROM app.file_share_grants g WHERE g.id=grant_id AND g.owner_id=app.delg_user())$q$),
    ('file_share_edits', $q$editor_id=app.delg_user()$q$),
    ('file_share_documents', 'false'),
    ('file_share_chunks', 'false'),
    ('public_file_policies', $q$app.delg_controller('rule.manage')$q$),
    ('public_file_links','false'),
    ('public_file_items','false'),
    ('public_file_streams','false'),
    ('personal_exports', $q$owner_id=app.delg_user()$q$),
    ('personal_export_items', $q$EXISTS (SELECT FROM app.personal_exports e WHERE e.id=export_id AND e.generation_id=personal_export_items.generation_id AND e.owner_id=app.delg_user())$q$),
    ('personal_export_attempts','false'),
    ('personal_export_parts','false'),
    ('personal_export_receipts', $q$owner_id=app.delg_user() AND session_id=app.delg_live_session()$q$),
    ('personal_export_tombstones','false')
  ) AS policies(relation,predicate)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS delg_scope ON app.%I',p.relation);
    EXECUTE format('CREATE POLICY delg_scope ON app.%I AS RESTRICTIVE FOR ALL TO ocw_app USING (%s) WITH CHECK (%s)',
                   p.relation,p.predicate,p.predicate);
    EXECUTE format('REVOKE DELETE, TRUNCATE ON app.%I FROM ocw_app',p.relation);
  END LOOP;
END
$delg$;
REVOKE INSERT, UPDATE ON app.saved_folders, app.file_share_epochs, app.file_share_grants,
  app.file_share_members, app.file_share_items, app.file_share_edges, app.file_share_documents, app.file_share_chunks,
  app.public_file_links, app.public_file_items, app.public_file_streams, app.personal_export_attempts,
  app.personal_export_parts, app.personal_export_tombstones FROM ocw_app;
REVOKE UPDATE ON app.delegated_turns, app.adaptive_reviewers, app.adaptive_predictions, app.adaptive_decisions,
  app.adaptive_effects, app.adaptive_feedback, app.adaptive_holds, app.adaptive_releases, app.transfer_origins,
  app.saved_file_provenance, app.personal_export_items FROM ocw_app;

-- Saved paths remain private. Materialize only nonempty, fully validated segments. The live
-- partial key serializes first use and an empty path is always retired before a later reuse.
CREATE OR REPLACE FUNCTION app.share_ancestry(p_org uuid,p_owner uuid,p_folder text,p_changed boolean)
RETURNS uuid[] LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE segment text; folder_path text:=''; parents uuid[]:='{}'; folder_id uuid;
BEGIN
  IF p_folder='' THEN RETURN parents; END IF;
  IF p_folder IS NULL OR p_folder !~ '^([^/]{1,64}/){1,7}$' OR p_folder ~ '(^|/)[.]{1,2}/'
     OR strpos(p_folder,chr(92))<>0 THEN RAISE EXCEPTION 'invalid_saved_folder'; END IF;
  FOREACH segment IN ARRAY string_to_array(left(p_folder,-1),'/') LOOP
    folder_path:=folder_path||segment||'/';
    IF p_changed THEN
      INSERT INTO app.saved_folders AS f(organization_id,owner_id,path,ancestors)
        VALUES(p_org,p_owner,folder_path,parents)
        ON CONFLICT (organization_id,owner_id,path) WHERE retired_at IS NULL
        DO UPDATE SET generation=f.generation+1 RETURNING id INTO folder_id;
    ELSE
      INSERT INTO app.saved_folders(organization_id,owner_id,path,ancestors)
        VALUES(p_org,p_owner,folder_path,parents) ON CONFLICT DO NOTHING;
      SELECT id INTO STRICT folder_id FROM app.saved_folders WHERE organization_id=p_org AND owner_id=p_owner
        AND path=folder_path AND retired_at IS NULL;
    END IF;
    parents:=array_append(parents,folder_id);
  END LOOP;
  RETURN parents;
END
$fn$;
REVOKE ALL ON FUNCTION app.share_ancestry(uuid,uuid,text,boolean) FROM PUBLIC,ocw_app;
DO $backfill$
DECLARE item record;
BEGIN
  FOR item IN SELECT DISTINCT organization_id,owner_user_id,folder FROM app.saved_files WHERE folder<>''
    ORDER BY organization_id,owner_user_id,folder
  LOOP
    PERFORM app.share_ancestry(item.organization_id,item.owner_user_id,item.folder,false);
  END LOOP;
END
$backfill$;

-- The same stable row is locked by a new review and by membership changes. An untouched
-- organization has revision 1. A policy or membership removal invalidates older previews.
CREATE OR REPLACE FUNCTION app.bump_share_epoch(p_org uuid)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  -- Membership and file cascades outlive the deleted organization. Never recreate its epoch.
  INSERT INTO app.file_share_epochs AS e(organization_id,revision)
  SELECT id,2 FROM auth.organization WHERE id=p_org
  ON CONFLICT(organization_id) DO UPDATE SET revision=e.revision+1
$fn$;
REVOKE ALL ON FUNCTION app.bump_share_epoch(uuid) FROM PUBLIC,ocw_app;
CREATE OR REPLACE FUNCTION app.share_epoch(p_lock boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; rev integer;
BEGIN
  IF app.delg_user() IS NULL THEN RETURN NULL; END IF;
  IF p_lock THEN
    INSERT INTO app.file_share_epochs(organization_id) VALUES(org) ON CONFLICT DO NOTHING;
    SELECT revision INTO rev FROM app.file_share_epochs WHERE organization_id=org FOR UPDATE;
  ELSE
    SELECT revision INTO rev FROM app.file_share_epochs WHERE organization_id=org;
  END IF;
  RETURN coalesce(rev,1);
END
$fn$;
REVOKE ALL ON FUNCTION app.share_epoch(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.share_epoch(boolean) TO ocw_app;

-- An ordinary move, delete or replacement cannot carry a grant forward. The sole exception is
-- the editor CAS below, against its exact staged edit intent. Public versions never advance.
CREATE OR REPLACE FUNCTION app.fence_saved_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  retained boolean:=false;
  edit uuid:=nullif(current_setting('app.share_edit_id',true),'')::uuid;
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM app.share_ancestry(NEW.organization_id,NEW.owner_user_id,NEW.folder,true);
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF (OLD.organization_id,OLD.owner_user_id,OLD.id) IS DISTINCT FROM (NEW.organization_id,NEW.owner_user_id,NEW.id)
       THEN RAISE EXCEPTION 'saved_identity_changed'; END IF;
    IF (OLD.folder,OLD.name,OLD.object_key,OLD.sha256,OLD.version,OLD.size_bytes,OLD.content_type)
       IS NOT DISTINCT FROM (NEW.folder,NEW.name,NEW.object_key,NEW.sha256,NEW.version,NEW.size_bytes,NEW.content_type)
       THEN RETURN NEW; END IF;
    IF edit IS NOT NULL AND OLD.folder=NEW.folder AND OLD.name=NEW.name AND OLD.content_type=NEW.content_type
       AND NEW.version=OLD.version+1 THEN
      SELECT EXISTS(
        SELECT FROM app.file_share_edits x JOIN app.file_share_items i ON i.organization_id=x.organization_id AND i.id=x.item_id
        WHERE x.id=edit AND x.organization_id=OLD.organization_id AND x.owner_id=OLD.owner_user_id AND i.saved_file_id=OLD.id
          AND x.editor_id=app.delg_user() AND x.expected_version=OLD.version AND x.digest=NEW.sha256 AND x.bytes=NEW.size_bytes
          AND x.committed_at IS NOT NULL AND x.deleted_at IS NULL
      ) INTO retained;
    END IF;
  END IF;
  UPDATE app.public_file_links l SET revoked_at=clock_timestamp()
   WHERE l.organization_id=OLD.organization_id AND l.owner_id=OLD.owner_user_id AND l.revoked_at IS NULL
   AND EXISTS(SELECT FROM app.public_file_items i WHERE i.organization_id=l.organization_id AND i.link_id=l.id AND i.saved_file_id=OLD.id);
  IF retained THEN
    UPDATE app.file_share_items SET version=NEW.version,generation=generation+1,source_digest=NEW.sha256,indexed_at=NULL,index_model=NULL
      WHERE organization_id=OLD.organization_id AND saved_file_id=OLD.id AND version=OLD.version AND retired_at IS NULL;
  ELSE
    UPDATE app.file_share_items SET retired_at=clock_timestamp(),generation=generation+1
      WHERE organization_id=OLD.organization_id AND saved_file_id=OLD.id AND retired_at IS NULL;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_saved_change() FROM PUBLIC;
CREATE OR REPLACE TRIGGER share_saved_change BEFORE INSERT OR UPDATE OR DELETE ON app.saved_files
  FOR EACH ROW EXECUTE FUNCTION app.fence_saved_change();

CREATE OR REPLACE FUNCTION app.refresh_saved_folders()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.folder,OLD.name) IS NOT DISTINCT FROM (NEW.folder,NEW.name) THEN RETURN NULL; END IF;
  UPDATE app.saved_folders f SET generation=f.generation+1,
    retired_at=CASE WHEN EXISTS (
      SELECT FROM app.saved_files s WHERE s.organization_id=f.organization_id AND s.owner_user_id=f.owner_id
        AND starts_with(s.folder,f.path)
    ) THEN NULL ELSE clock_timestamp() END
   WHERE f.organization_id=OLD.organization_id AND f.owner_id=OLD.owner_user_id AND f.retired_at IS NULL
     AND starts_with(OLD.folder,f.path);
  IF TG_OP='UPDATE' AND OLD.folder<>NEW.folder THEN
    PERFORM app.share_ancestry(NEW.organization_id,NEW.owner_user_id,NEW.folder,true);
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.refresh_saved_folders() FROM PUBLIC;
CREATE OR REPLACE TRIGGER share_saved_folders AFTER DELETE OR UPDATE OF folder,name ON app.saved_files
 FOR EACH ROW EXECUTE FUNCTION app.refresh_saved_folders();

-- Source replacement is visible to every search path in this transaction, before a worker runs.
CREATE OR REPLACE FUNCTION app.fence_shared_index()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    RAISE EXCEPTION 'retired_projection';
  END IF;
  IF (OLD.version,OLD.generation,OLD.retired_at) IS DISTINCT FROM (NEW.version,NEW.generation,NEW.retired_at) THEN
    DELETE FROM app.file_share_documents WHERE organization_id=OLD.organization_id AND item_id=OLD.id;
    IF NEW.retired_at IS NOT NULL THEN
      UPDATE app.file_share_edges SET removed_at=NEW.retired_at
        WHERE organization_id=OLD.organization_id AND item_id=OLD.id AND removed_at IS NULL;
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_shared_index() FROM PUBLIC;
CREATE OR REPLACE TRIGGER share_item_index BEFORE UPDATE ON app.file_share_items
 FOR EACH ROW EXECUTE FUNCTION app.fence_shared_index();

CREATE OR REPLACE FUNCTION app.fence_referenced_root()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_TABLE_NAME='attachments' THEN
    UPDATE app.file_share_items SET retired_at=clock_timestamp(),generation=generation+1
      WHERE organization_id=OLD.organization_id AND attachment_id=OLD.id AND retired_at IS NULL;
  ELSIF TG_TABLE_NAME='messages' THEN
    UPDATE app.file_share_items i SET retired_at=clock_timestamp(),generation=generation+1
      FROM app.attachments a WHERE a.organization_id=OLD.organization_id AND a.message_id=OLD.id
        AND i.organization_id=a.organization_id AND i.attachment_id=a.id AND i.retired_at IS NULL;
  ELSE
    UPDATE app.file_share_items SET retired_at=clock_timestamp(),generation=generation+1
      WHERE organization_id=OLD.organization_id AND memory_file_id=OLD.id AND retired_at IS NULL;
  END IF;
  IF TG_TABLE_NAME IN ('messages','attachments') THEN
    UPDATE app.file_share_items i SET retired_at=clock_timestamp(),generation=generation+1
      FROM app.saved_file_provenance h JOIN app.attachments a ON a.organization_id=h.organization_id AND a.id=h.source_id
      WHERE i.organization_id=OLD.organization_id AND h.organization_id=OLD.organization_id AND h.origin='upload'
        AND h.saved_file_id=i.saved_file_id AND h.version=i.version AND i.retired_at IS NULL
        AND (CASE WHEN TG_TABLE_NAME='messages' THEN a.message_id ELSE a.id END)=OLD.id;
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_referenced_root() FROM PUBLIC;
CREATE OR REPLACE TRIGGER share_attachment_changed AFTER UPDATE OF deleted_at,message_id,status,sha256,filename,conversation_id ON app.attachments
 FOR EACH ROW EXECUTE FUNCTION app.fence_referenced_root();
CREATE OR REPLACE TRIGGER share_parent_changed AFTER UPDATE OF deleted_at ON app.messages
 FOR EACH ROW WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at) EXECUTE FUNCTION app.fence_referenced_root();
CREATE OR REPLACE TRIGGER share_memory_changed AFTER UPDATE OF version,path,outside_content,deleted_at,scope_id ON app.memory_files
 FOR EACH ROW EXECUTE FUNCTION app.fence_referenced_root();

-- Close paths through the changed subject only. A later join or restoration cannot reopen
-- a closed edge, a sibling grant or a grant of a different kind.
CREATE OR REPLACE FUNCTION app.retire_share_paths(p_org uuid,p_user uuid,p_kind text,p_subject uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE revoked timestamptz:=clock_timestamp();
BEGIN
  UPDATE app.file_share_members m SET removed_at=revoked FROM app.file_share_grants g
   WHERE m.organization_id=p_org AND g.organization_id=p_org AND g.id=m.grant_id
     AND m.removed_at IS NULL AND (p_user IS NULL OR m.reader_id=p_user)
     AND (p_kind='all' OR (p_kind='team' AND g.team_id IS NOT NULL AND (p_subject IS NULL OR g.team_id=p_subject))
          OR (p_kind='channel' AND g.channel_id IS NOT NULL AND (p_subject IS NULL OR g.channel_id=p_subject)));
  UPDATE app.file_share_grants g SET revoked_at=revoked,revision=revision+1
   WHERE g.organization_id=p_org AND g.revoked_at IS NULL AND (p_user IS NULL OR g.owner_id=p_user)
     AND (p_kind='all' OR (p_kind='team' AND g.team_id IS NOT NULL AND (p_subject IS NULL OR g.team_id=p_subject))
          OR (p_kind='channel' AND g.channel_id IS NOT NULL AND (p_subject IS NULL OR g.channel_id=p_subject)));
  UPDATE app.file_share_edges e SET removed_at=revoked
   FROM app.file_share_grants g, app.file_share_members m, app.file_share_items i
   WHERE e.organization_id=p_org AND g.organization_id=p_org AND m.organization_id=p_org AND i.organization_id=p_org
     AND g.id=e.grant_id AND m.grant_id=g.id AND m.reader_id=e.reader_id AND i.id=e.item_id AND e.removed_at IS NULL
     AND (m.removed_at IS NOT NULL OR g.revoked_at IS NOT NULL OR (
       (p_user IS NULL OR e.reader_id=p_user OR g.owner_id=p_user) AND (
        (p_kind='memory' AND i.root='memory') OR
        (p_kind='channel' AND i.root='attachment' AND (p_subject IS NULL OR i.conversation_id=p_subject)) OR
        (p_kind='channel' AND i.root='saved' AND EXISTS(
           SELECT FROM app.saved_file_provenance h JOIN app.attachments a ON a.organization_id=h.organization_id AND a.id=h.source_id
           WHERE h.organization_id=p_org AND h.saved_file_id=i.saved_file_id AND h.version=i.version AND h.origin='upload'
             AND (p_subject IS NULL OR a.conversation_id=p_subject)))
       )
     ));
  UPDATE app.file_share_items i SET retired_at=revoked,generation=generation+1
   WHERE i.organization_id=p_org AND i.retired_at IS NULL
     AND (EXISTS (SELECT FROM app.file_share_grants g WHERE g.id=i.grant_id AND g.organization_id=p_org AND g.revoked_at IS NOT NULL)
       OR NOT EXISTS(SELECT FROM app.file_share_edges e WHERE e.organization_id=p_org AND e.item_id=i.id AND e.removed_at IS NULL));
  IF p_kind='all' THEN
    UPDATE app.public_file_links SET revoked_at=revoked
      WHERE organization_id=p_org AND owner_id=p_user AND revoked_at IS NULL;
  END IF;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_share_paths(uuid,uuid,text,uuid) FROM PUBLIC,ocw_app;

CREATE OR REPLACE FUNCTION app.fence_share_audience()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid:=CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
  rule app.permission_rules; person uuid; surface text;
BEGIN
  PERFORM app.bump_share_epoch(org);
  IF TG_TABLE_NAME='permission_rules' THEN
    IF TG_OP='INSERT' AND NEW.effect='deny' THEN rule:=NEW;
    ELSIF TG_OP='DELETE' AND OLD.effect='allow' THEN rule:=OLD;
    ELSE RETURN NULL; END IF;
    surface:=CASE
      WHEN rule.permission IN ('account.manage','account.*','bot.read','bot.*','org.read','org.*') THEN 'all'
      WHEN rule.permission IN ('channel.read','channel.*') THEN 'channel'
      WHEN rule.permission IN ('memory.read','memory.write','memory.*') THEN 'memory'
      WHEN rule.permission IN ('unit.read','unit.*') THEN 'team' END;
    IF surface IS NULL OR rule.subject_kind='agent' THEN RETURN NULL; END IF;
    FOR person IN
      SELECT m.user_id FROM app.org_members m WHERE m.organization_id=org AND
       (rule.subject_kind='everyone' OR (rule.subject_kind='user' AND rule.subject_id=m.user_id::text)
        OR (rule.subject_kind='role' AND rule.subject_id=m.role))
       AND (rule.scope_unit_id IS NULL OR EXISTS (
         SELECT FROM app.unit_memberships um JOIN app.org_units u ON u.organization_id=org AND u.id=um.unit_id
           WHERE um.organization_id=org AND um.user_id=m.user_id AND rule.scope_unit_id=ANY(u.path)
       )) ORDER BY m.user_id
    LOOP
      PERFORM app.retire_share_paths(org,person,surface,NULL);
    END LOOP;
  ELSIF TG_OP='INSERT' THEN RETURN NULL;
  ELSIF TG_TABLE_NAME='unit_memberships' THEN
    PERFORM app.retire_share_paths(org,OLD.user_id,'team',OLD.unit_id);
  ELSIF TG_TABLE_NAME='conversation_members' THEN
    IF OLD.member_kind='user' THEN PERFORM app.retire_share_paths(org,OLD.member_id,'channel',OLD.conversation_id); END IF;
  ELSIF TG_TABLE_NAME='conversations' THEN
    PERFORM app.retire_share_paths(org,NULL,'channel',OLD.id);
  ELSIF TG_TABLE_NAME='org_units' THEN
    PERFORM app.retire_share_paths(org,NULL,'team',OLD.id);
  ELSIF TG_TABLE_NAME='org_members' THEN
    PERFORM app.retire_share_paths(org,OLD.user_id,'all',NULL);
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_share_audience() FROM PUBLIC;
CREATE OR REPLACE TRIGGER share_user_changed AFTER UPDATE OF role,deactivated_at ON app.org_members
 FOR EACH ROW WHEN ((OLD.role,OLD.deactivated_at) IS DISTINCT FROM (NEW.role,NEW.deactivated_at)) EXECUTE FUNCTION app.fence_share_audience();
CREATE OR REPLACE TRIGGER share_team_member_changed AFTER INSERT OR DELETE OR UPDATE OF role,user_id,unit_id ON app.unit_memberships
 FOR EACH ROW EXECUTE FUNCTION app.fence_share_audience();
CREATE OR REPLACE TRIGGER share_channel_member_changed AFTER INSERT OR DELETE OR UPDATE OF role,member_id,conversation_id ON app.conversation_members
 FOR EACH ROW EXECUTE FUNCTION app.fence_share_audience();
CREATE OR REPLACE TRIGGER share_policy_changed AFTER INSERT OR DELETE ON app.permission_rules FOR EACH ROW EXECUTE FUNCTION app.fence_share_audience();
CREATE OR REPLACE TRIGGER share_team_changed AFTER UPDATE OF path ON app.org_units
 FOR EACH ROW WHEN (OLD.path IS DISTINCT FROM NEW.path) EXECUTE FUNCTION app.fence_share_audience();
CREATE OR REPLACE TRIGGER share_channel_changed AFTER UPDATE OF visibility,archived_at,unit_id ON app.conversations
 FOR EACH ROW WHEN ((OLD.visibility,OLD.archived_at,OLD.unit_id) IS DISTINCT FROM (NEW.visibility,NEW.archived_at,NEW.unit_id)) EXECUTE FUNCTION app.fence_share_audience();

-- Only an approved edge can yield a candidate. The caller still intersects each with the
-- owning permission service (in particular the independent memory and attachment readers).
-- For a Saved object return only a validated write UUID suffix. No private folder or raw key
-- crosses this boundary, and a noncanonical historical key is never a candidate.
CREATE OR REPLACE FUNCTION app.shared_file_candidates(p_item uuid,p_after uuid,p_limit integer)
RETURNS TABLE(item_id uuid,grant_id uuid,issuer_id uuid,role text,root text,source_id uuid,
  generation integer,version integer,source_digest text,name text,media_type text,bytes bigint,
  updated_at timestamptz,relative_folder text,write_id uuid,team_id uuid,channel_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 WITH scope AS (
   SELECT nullif(current_setting('app.organization_id',true),'')::uuid AS org,app.delg_user() AS viewer
 )
 SELECT i.id,g.id,g.owner_id,g.role,i.root,coalesce(i.saved_file_id,i.memory_file_id,i.attachment_id),
   i.generation,i.version,i.source_digest,s.name,s.content_type,s.size_bytes,s.updated_at,i.relative_folder,
   CASE WHEN s.object_key LIKE k.base||'-%' THEN right(s.object_key,36)::uuid END,g.team_id,g.channel_id
 FROM scope v
 JOIN app.file_share_edges e ON e.organization_id=v.org AND e.reader_id=v.viewer AND e.removed_at IS NULL
 JOIN app.file_share_grants g ON g.organization_id=v.org AND g.id=e.grant_id AND g.revoked_at IS NULL
 JOIN app.file_share_members r ON r.organization_id=v.org AND r.grant_id=g.id AND r.reader_id=v.viewer AND r.removed_at IS NULL
 JOIN app.org_members o ON o.organization_id=v.org AND o.user_id=g.owner_id AND o.deactivated_at IS NULL
 JOIN app.file_share_items i ON i.organization_id=v.org AND i.grant_id=g.id AND i.id=e.item_id AND i.retired_at IS NULL
 LEFT JOIN app.saved_files s ON s.organization_id=v.org AND s.owner_user_id=g.owner_id AND s.id=i.saved_file_id
 LEFT JOIN app.saved_file_provenance h ON h.organization_id=v.org AND h.owner_id=g.owner_id AND h.saved_file_id=s.id AND h.version=s.version
 CROSS JOIN LATERAL (SELECT 'org/'||v.org||'/saved/'||g.owner_id||'/'||s.id||'/v'||s.version AS base) k
 WHERE (p_item IS NULL OR i.id=p_item) AND (p_after IS NULL OR i.id>p_after)
 AND (g.person_id=v.viewer OR (g.team_id IS NOT NULL AND EXISTS(
      SELECT FROM app.unit_memberships um JOIN app.org_units u ON u.organization_id=v.org AND u.id=um.unit_id
       WHERE um.organization_id=v.org AND um.unit_id=g.team_id AND um.user_id=v.viewer AND u.kind='team'))
   OR (g.channel_id IS NOT NULL AND EXISTS(
      SELECT FROM app.conversations c WHERE c.organization_id=v.org AND c.id=g.channel_id AND c.kind='channel' AND c.archived_at IS NULL
        AND (c.visibility='public' OR EXISTS(SELECT FROM app.conversation_members cm WHERE cm.organization_id=v.org
          AND cm.conversation_id=c.id AND cm.member_kind='user' AND cm.member_id=v.viewer)))))
 AND (g.folder_id IS NULL OR EXISTS(SELECT FROM app.saved_folders f WHERE f.organization_id=v.org AND f.id=g.folder_id
      AND f.owner_id=g.owner_id AND f.retired_at IS NULL AND f.id=ANY(i.ancestry) AND s.folder=f.path||i.relative_folder))
 AND ((i.root='saved' AND s.version=i.version AND s.sha256=i.source_digest AND h.digest=s.sha256
       AND ((h.trusted AND NOT h.inherited AND h.origin IN ('authored','edit','restore') AND h.author_id=g.owner_id AND h.editor_id=g.owner_id)
          OR (h.origin='shared_edit' AND h.editor_id IS NOT NULL)
          OR (g.role='viewer' AND s.version=1 AND h.origin='upload' AND h.inherited AND NOT h.trusted
              AND h.author_id=g.owner_id AND h.source_digest=s.sha256 AND EXISTS(
                 SELECT FROM app.attachments a JOIN app.messages m ON m.organization_id=v.org AND m.id=a.message_id
                  AND m.conversation_id=a.conversation_id AND m.deleted_at IS NULL
                  WHERE a.organization_id=v.org AND a.id=h.source_id AND a.sha256=s.sha256 AND a.uploader_id=g.owner_id
                    AND a.deleted_at IS NULL AND a.status='ready')))
       AND (s.object_key=k.base OR s.object_key ~ ('^'||k.base||'-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'))
       AND NOT EXISTS(SELECT FROM unnest(i.ancestry) AS a(id) WHERE NOT EXISTS(
         SELECT FROM app.saved_folders f WHERE f.id=a.id AND f.organization_id=v.org AND f.owner_id=g.owner_id
           AND f.retired_at IS NULL AND starts_with(s.folder,f.path))))
   OR (i.root='memory' AND EXISTS (
       SELECT FROM app.memory_files f WHERE f.organization_id=v.org AND f.id=i.memory_file_id AND f.scope_id=i.memory_scope_id
       AND f.personal_owner_user_id IS NULL AND f.version=i.version AND f.deleted_at IS NULL AND NOT f.outside_content))
   OR (i.root='attachment' AND EXISTS (
       SELECT FROM app.attachments a JOIN app.messages m ON m.organization_id=v.org AND m.id=a.message_id AND m.conversation_id=a.conversation_id
       WHERE a.organization_id=v.org AND a.id=i.attachment_id AND a.status='ready' AND a.deleted_at IS NULL AND m.deleted_at IS NULL
       AND a.sha256=i.source_digest)))
 ORDER BY i.id LIMIT least(101,greatest(0,coalesce(p_limit,0)))
$fn$;
REVOKE ALL ON FUNCTION app.shared_file_candidates(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.shared_file_candidates(uuid,uuid,integer) TO ocw_app;

-- This is an internal coordinate for rechecking the original upload with Artifact.
-- It is available only for a current projection, never for an arbitrary Saved ID.
CREATE OR REPLACE FUNCTION app.shared_upload_parent(p_item uuid)
RETURNS TABLE(parent_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT CASE WHEN h.origin='upload' THEN h.source_id END
 FROM app.shared_file_candidates(p_item,NULL,1) c JOIN app.saved_file_provenance h
   ON h.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND h.owner_id=c.issuer_id AND h.saved_file_id=c.source_id AND h.version=c.version
     AND h.digest=c.source_digest WHERE c.root='saved' AND c.item_id=p_item
$fn$;
REVOKE ALL ON FUNCTION app.shared_upload_parent(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.shared_upload_parent(uuid) TO ocw_app;

-- Compare only after acquiring the ordinary owner quota lock and the current source,
-- approved path and edit intent locks. A losing intent remains available for cleanup.
REVOKE UPDATE ON app.file_share_edits FROM ocw_app;
CREATE OR REPLACE FUNCTION app.commit_shared_edit(p_edit uuid,p_budget bigint,p_added integer,p_removed integer)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=app.delg_user(); edit app.file_share_edits; item app.file_share_items;
  original app.saved_files; used bigint; new_key text; new_version integer;
BEGIN
  IF actor IS NULL OR p_budget IS NULL OR p_budget<1 OR p_added IS NULL OR p_removed IS NULL
    OR p_added<0 OR p_removed<0 THEN RETURN NULL; END IF;
  SELECT * INTO edit FROM app.file_share_edits WHERE organization_id=org AND id=p_edit AND editor_id=actor;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ocw:saved:'||edit.owner_id));
  SELECT * INTO item FROM app.file_share_items WHERE organization_id=org AND id=edit.item_id AND owner_id=edit.owner_id AND root='saved';
  IF NOT FOUND OR edit.bytes>1048576 OR edit.saved_file_id<>item.saved_file_id OR edit.expected_generation<>item.generation THEN RETURN NULL; END IF;
  SELECT * INTO original FROM app.saved_files WHERE organization_id=org AND id=item.saved_file_id AND owner_user_id=edit.owner_id FOR UPDATE;
  IF NOT FOUND OR original.version<>edit.expected_version OR original.size_bytes>1048576
     OR original.name !~* '^.+[.](md|markdown|html|htm|json|js|mjs|cjs|jsx|ts|tsx|css|py|rb|go|rs|java|kt|sql|sh|yaml|yml|toml|xml|svg|txt|log|csv|tsv|ini|cfg|jsonl|ndjson|geojson)$' THEN RETURN NULL; END IF;
  PERFORM 1 FROM app.file_share_grants WHERE organization_id=org AND id=item.grant_id FOR UPDATE;
  PERFORM 1 FROM app.file_share_items WHERE organization_id=org AND id=item.id FOR UPDATE;
  PERFORM 1 FROM app.file_share_edges WHERE organization_id=org AND item_id=item.id AND reader_id=actor FOR UPDATE;
  SELECT * INTO edit FROM app.file_share_edits WHERE organization_id=org AND id=p_edit AND editor_id=actor FOR UPDATE;
  IF NOT FOUND OR edit.committed_at IS NOT NULL OR edit.deleted_at IS NOT NULL OR edit.expires_at<=clock_timestamp()
     OR NOT EXISTS(SELECT FROM app.shared_file_candidates(item.id,NULL,1) c WHERE c.role='editor'
                     AND c.version=original.version AND c.generation=item.generation AND c.issuer_id=edit.owner_id)
     THEN RETURN NULL; END IF;
  SELECT (SELECT coalesce(sum(size_bytes),0) FROM app.saved_files WHERE organization_id=org AND owner_user_id=edit.owner_id)
       + (SELECT coalesce(sum(bytes),0) FROM app.saved_file_revisions WHERE organization_id=org AND owner_user_id=edit.owner_id)
    INTO used;
  -- Retain the exact previous version and never evict anyone else's history as an editor.
  IF used+edit.bytes>least(p_budget,1073741824) THEN RETURN NULL; END IF;
  new_version:=original.version+1;
  new_key:='org/'||org||'/saved/'||edit.owner_id||'/'||original.id||'/v'||new_version||'-'||edit.id;
  INSERT INTO app.saved_file_revisions(organization_id,saved_file_id,owner_user_id,version,object_key,bytes,sha256,created_at,added,removed)
    VALUES(org,original.id,edit.owner_id,original.version,original.object_key,original.size_bytes,original.sha256,original.updated_at,p_added,p_removed);
  UPDATE app.file_share_edits SET committed_at=clock_timestamp() WHERE organization_id=org AND id=edit.id;
  PERFORM set_config('app.share_edit_id',edit.id::text,true);
  UPDATE app.saved_files SET version=new_version,sha256=edit.digest,size_bytes=edit.bytes,object_key=new_key,updated_at=clock_timestamp()
    WHERE organization_id=org AND id=original.id AND version=original.version;
  IF NOT FOUND THEN RAISE EXCEPTION 'stale_projection'; END IF;
  PERFORM set_config('app.share_edit_id','',true);
  INSERT INTO app.saved_file_provenance(organization_id,saved_file_id,owner_id,author_id,editor_id,version,revision,digest,origin,
                                         source_id,source_revision,source_digest,inherited,trusted)
    SELECT org,original.id,edit.owner_id,h.author_id,actor,new_version,h.revision+1,edit.digest,'shared_edit',
           original.id,original.version,original.sha256,true,false FROM app.saved_file_provenance h
     WHERE h.organization_id=org AND h.saved_file_id=original.id AND h.version=original.version;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing_file_provenance'; END IF;
  RETURN new_version;
END
$fn$;
REVOKE ALL ON FUNCTION app.commit_shared_edit(uuid,bigint,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.commit_shared_edit(uuid,bigint,integer,integer) TO ocw_app;

-- Pre-tenant exchange returns opaque routing identifiers only. A digest cannot be exchanged by
-- an authenticated member connection or in a guessed tenant. The second decision checks the set.
CREATE OR REPLACE FUNCTION app.lookup_public_file(p_digest text)
RETURNS TABLE(organization_id uuid,link_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT l.organization_id,l.id
 FROM app.public_file_links l
 JOIN app.public_file_policies p ON p.organization_id=l.organization_id AND p.enabled AND p.revision=l.policy_revision
 JOIN app.org_members m ON m.organization_id=l.organization_id AND m.user_id=l.owner_id AND m.deactivated_at IS NULL
 WHERE nullif(current_setting('app.organization_id',true),'') IS NULL AND nullif(current_setting('app.user_id',true),'') IS NULL
   AND p_digest ~ '^[0-9a-f]{64}$' AND l.token_digest=p_digest AND l.revoked_at IS NULL AND l.expires_at>statement_timestamp()
 LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION app.lookup_public_file(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_public_file(text) TO ocw_app;

DROP POLICY IF EXISTS share_edit_intent ON app.file_share_edits;
CREATE POLICY share_edit_intent ON app.file_share_edits AS RESTRICTIVE FOR INSERT TO ocw_app
 WITH CHECK (committed_at IS NULL AND deleted_at IS NULL AND bytes<=1048576 AND EXISTS(
   SELECT FROM app.shared_file_candidates(file_share_edits.item_id,NULL,1) c WHERE c.role='editor' AND c.root='saved'
     AND c.version=file_share_edits.expected_version AND c.issuer_id=file_share_edits.owner_id
     AND c.source_id=file_share_edits.saved_file_id AND c.generation=file_share_edits.expected_generation));

-- PostgreSQL runs BEFORE triggers ahead of WITH CHECK. As for folder revisions, leave
-- a foreign INSERT to tenant_isolation when RLS is active. Domain errors must not
-- disclose a resource or session state outside the caller's organization.
-- A pairing request conveys no permissions. Only a current human controller can bind it
-- to a live authority projection. A terminal row can never be changed into a fresh request.
CREATE OR REPLACE FUNCTION app.guard_delegated_mandate()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE actor uuid:=app.delg_user(); session text:=app.delg_live_session(); instant timestamptz:=clock_timestamp();
BEGIN
  IF TG_OP='INSERT' AND current_user='ocw_app' AND row_security_active(TG_RELID)
     AND NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'requested' OR NEW.revision<>1 OR NEW.expires_at<=instant OR NEW.created_at>instant
       OR NOT EXISTS (SELECT FROM app.agents b WHERE b.organization_id=NEW.organization_id AND b.id=NEW.agent_id
         AND b.owner_user_id=NEW.requester_id AND b.scope='personal' AND b.status='ready' AND b.deleted_at IS NULL)
       OR (current_user='ocw_app' AND (actor IS DISTINCT FROM NEW.requester_id OR session IS DISTINCT FROM NEW.session_id)) THEN
      RAISE EXCEPTION 'invalid_delegation_request';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.ended_at IS NOT NULL OR NEW.revision<>OLD.revision+1
     OR to_jsonb(NEW)-ARRAY['revision','status','confirmed_at','confirmed_by','authority_digest','policy_revision','ended_at']
     <> to_jsonb(OLD)-ARRAY['revision','status','confirmed_at','confirmed_by','authority_digest','policy_revision','ended_at'] THEN
    RAISE EXCEPTION 'immutable_delegation';
  END IF;
  IF NEW.status='active' THEN
    IF OLD.status<>'requested' OR actor IS DISTINCT FROM NEW.confirmed_by OR session IS NULL
       OR NOT app.delg_controller('rule.manage') OR OLD.expires_at<=instant OR NEW.policy_revision<OLD.policy_revision
       OR NOT EXISTS (SELECT FROM app.agents b JOIN app.org_members m ON m.organization_id=b.organization_id AND m.user_id=b.owner_user_id
          WHERE b.organization_id=NEW.organization_id AND b.id=NEW.agent_id AND b.scope='personal' AND b.status='ready'
            AND b.owner_user_id=NEW.requester_id AND b.deleted_at IS NULL AND m.deactivated_at IS NULL) THEN
      RAISE EXCEPTION 'invalid_delegation_controller';
    END IF;
    NEW.confirmed_at:=instant;
  ELSE
    IF NEW.status NOT IN ('revoked','expired','declined')
       OR (NEW.status='expired' AND OLD.expires_at>instant)
       OR (NEW.status='declined' AND (OLD.status<>'requested' OR NOT app.delg_controller('rule.manage')))
       OR (current_user='ocw_app' AND (session IS NULL OR
          (actor IS DISTINCT FROM NEW.requester_id AND NOT app.delg_controller('rule.manage'))))
       OR (NEW.confirmed_at,NEW.confirmed_by,NEW.authority_digest,NEW.policy_revision)
          IS DISTINCT FROM (OLD.confirmed_at,OLD.confirmed_by,OLD.authority_digest,OLD.policy_revision) THEN
      RAISE EXCEPTION 'invalid_delegation_end';
    END IF;
    NEW.ended_at:=instant;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_delegated_mandate() FROM PUBLIC;
CREATE OR REPLACE TRIGGER guard_delegated_mandate BEFORE INSERT OR UPDATE ON app.delegated_mandates
  FOR EACH ROW EXECUTE FUNCTION app.guard_delegated_mandate();

-- No caller can directly assert a reviewer, an execution, a release or an activation.
-- Writes to these rows use only the relevant restricted transition. Read policies still apply.
REVOKE INSERT, UPDATE ON app.adaptive_predictions,app.adaptive_decisions,app.adaptive_effects,
  app.adaptive_holds,app.adaptive_releases,app.adaptive_activations,app.adaptive_claims FROM ocw_app;
REVOKE UPDATE ON app.adaptive_families,app.adaptive_reviews FROM ocw_app;

CREATE OR REPLACE FUNCTION app.guard_adaptive_consent()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE actor uuid:=app.delg_user(); session text:=app.delg_live_session(); instant timestamptz:=clock_timestamp();
BEGIN
  IF TG_OP='INSERT' AND current_user='ocw_app' AND row_security_active(TG_RELID)
     AND NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    IF current_user='ocw_app' AND (NOT app.delg_controller('tool_approval.manage') OR session IS NULL
       OR actor IS DISTINCT FROM NEW.enrolled_by OR NEW.enrolled_at IS NOT NULL OR NEW.ended_at IS NOT NULL
       OR NEW.suspended_at IS NOT NULL OR NEW.revision<>1 OR NEW.created_at IS DISTINCT FROM transaction_timestamp()
       OR NOT EXISTS (SELECT FROM app.agents b JOIN app.org_members m ON m.organization_id=b.organization_id AND m.user_id=b.owner_user_id
         WHERE b.organization_id=NEW.organization_id AND b.id=NEW.agent_id AND b.scope='personal' AND b.status='ready'
           AND b.owner_user_id=NEW.requester_id AND b.deleted_at IS NULL AND m.deactivated_at IS NULL)) THEN
      RAISE EXCEPTION 'invalid_enrollment';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.ended_at IS NOT NULL OR NEW.revision<>OLD.revision+1
    OR to_jsonb(NEW)-ARRAY['revision','owner_session_id','enrolled_at','suspended_at','ended_at']
    <> to_jsonb(OLD)-ARRAY['revision','owner_session_id','enrolled_at','suspended_at','ended_at'] THEN
    RAISE EXCEPTION 'immutable_enrollment';
  END IF;
  IF NEW.enrolled_at IS DISTINCT FROM OLD.enrolled_at OR NEW.owner_session_id IS DISTINCT FROM OLD.owner_session_id THEN
    IF OLD.enrolled_at IS NOT NULL OR NEW.suspended_at IS NOT NULL OR OLD.suspended_at IS NOT NULL
       OR NEW.ended_at IS NOT NULL OR session IS NULL OR actor IS DISTINCT FROM OLD.requester_id
       OR session IS DISTINCT FROM NEW.owner_session_id
       OR NOT EXISTS (SELECT FROM app.adaptive_reviewers v WHERE v.organization_id=NEW.organization_id AND v.rule_id=NEW.id) THEN
      RAISE EXCEPTION 'invalid_consent';
    END IF;
    NEW.enrolled_at:=instant;
  ELSE
    IF current_user='ocw_app' AND (session IS NULL OR
      (actor IS DISTINCT FROM OLD.requester_id AND NOT app.delg_controller('tool_approval.manage'))) THEN
      RAISE EXCEPTION 'invalid_enrollment_actor';
    END IF;
    IF NEW.ended_at IS NOT NULL AND NEW.suspended_at IS NOT DISTINCT FROM OLD.suspended_at THEN
      NEW.ended_at:=instant;
    ELSIF NEW.suspended_at IS NOT NULL AND OLD.suspended_at IS NULL AND NEW.ended_at IS NULL THEN
      NEW.suspended_at:=instant;
    ELSE RAISE EXCEPTION 'invalid_enrollment_transition'; END IF;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_adaptive_consent() FROM PUBLIC;
CREATE OR REPLACE TRIGGER guard_adaptive_consent BEFORE INSERT OR UPDATE ON app.adaptive_rules
  FOR EACH ROW EXECUTE FUNCTION app.guard_adaptive_consent();

CREATE OR REPLACE FUNCTION app.guard_adaptive_reviewer()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP='INSERT' AND current_user='ocw_app' AND row_security_active(TG_RELID)
     AND NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF current_user='ocw_app' AND (app.delg_live_session() IS NULL OR NOT app.delg_controller('tool_approval.manage')
    OR NOT EXISTS (
      SELECT FROM app.adaptive_rules r JOIN app.org_members m ON m.organization_id=r.organization_id AND m.user_id=NEW.reviewer_id
       WHERE r.organization_id=NEW.organization_id AND r.id=NEW.rule_id AND r.enrolled_by=app.delg_user()
       AND r.enrolled_at IS NULL AND r.ended_at IS NULL AND r.suspended_at IS NULL AND r.requester_id<>NEW.reviewer_id
       AND m.deactivated_at IS NULL AND r.xmin=pg_current_xact_id()::xid FOR UPDATE OF r
    )) THEN RAISE EXCEPTION 'invalid_reviewer'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_adaptive_reviewer() FROM PUBLIC;
CREATE OR REPLACE TRIGGER guard_adaptive_reviewer BEFORE INSERT ON app.adaptive_reviewers
  FOR EACH ROW EXECUTE FUNCTION app.guard_adaptive_reviewer();

-- The same predicates apply to owners and to writes originating in a scoped function.
-- A release, expiry or ambiguous outcome never turns a spent identity into an unused one.
CREATE OR REPLACE FUNCTION app.guard_delg_once()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE instant timestamptz:=clock_timestamp();
BEGIN
  IF to_jsonb(NEW)-TG_ARGV<>to_jsonb(OLD)-TG_ARGV THEN RAISE EXCEPTION 'immutable_binding'; END IF;
  CASE TG_TABLE_NAME
    WHEN 'delegated_targets' THEN
      IF OLD.released_at IS NOT NULL OR NEW.released_at IS NULL THEN RAISE EXCEPTION 'spent_target'; END IF;
      NEW.released_at:=instant;
    WHEN 'delegated_actions' THEN
      IF OLD.settled_at IS NOT NULL OR NEW.result IS NULL OR (NEW.result='expired' AND OLD.expires_at>instant) THEN
        RAISE EXCEPTION 'spent_action';
      END IF;
      IF NEW.result='applied' AND NOT EXISTS(
        SELECT FROM app.approval_requests a JOIN app.delegated_mandates m ON m.organization_id=a.organization_id AND m.id=OLD.mandate_id
        WHERE a.organization_id=OLD.organization_id AND a.id=OLD.approval_id AND a.kind='agent.delegate_change'
          AND a.mode='server_apply' AND a.status='approved' AND a.consumed_at IS NOT NULL AND a.decided_by=NEW.decided_by
          AND a.requested_for_user_id=OLD.requester_id AND a.requested_by_agent_id=OLD.agent_id
          AND a.expires_at>instant AND m.revision=OLD.mandate_revision AND m.status='active' AND m.expires_at>instant
      ) THEN RAISE EXCEPTION 'missing_decision'; END IF;
      NEW.settled_at:=instant;
    WHEN 'adaptive_families' THEN
      IF NEW.epoch<>OLD.epoch+1 THEN RAISE EXCEPTION 'invalid_epoch'; END IF;
    WHEN 'adaptive_activations' THEN
      IF NEW.ended_at IS NULL OR OLD.ended_at IS NOT NULL THEN RAISE EXCEPTION 'spent_activation'; END IF;
      NEW.ended_at:=instant;
    WHEN 'adaptive_reviews' THEN
      IF NEW.consumed_at IS NULL OR OLD.consumed_at IS NOT NULL OR OLD.expires_at<=instant
         OR OLD.session_id IS DISTINCT FROM app.delg_live_session() OR OLD.admin_id IS DISTINCT FROM app.delg_user()
         OR NOT app.delg_controller('tool_approval.manage') OR NOT EXISTS(
          SELECT FROM app.adaptive_rules r JOIN app.adaptive_families f ON f.organization_id=r.organization_id AND f.id=r.family_id
          WHERE r.id=OLD.rule_id AND r.organization_id=OLD.organization_id AND r.revision=OLD.revision AND f.epoch=OLD.epoch
            AND r.ended_at IS NULL AND r.enrolled_at IS NOT NULL AND r.suspended_at IS NULL
         ) THEN RAISE EXCEPTION 'expired_review'; END IF;
      NEW.consumed_at:=instant;
    WHEN 'adaptive_claims' THEN
      IF OLD.settled_at IS NOT NULL THEN RAISE EXCEPTION 'spent_claim'; END IF;
      IF OLD.started_at IS NULL AND NEW.started_at IS NOT NULL THEN
        IF NEW.result IS NOT NULL OR NEW.settled_at IS NOT NULL OR instant>=OLD.expires_at OR NOT EXISTS(
          SELECT FROM app.adaptive_families f JOIN app.adaptive_activations a ON a.organization_id=f.organization_id AND a.family_id=f.id
          JOIN app.adaptive_rules r ON r.organization_id=a.organization_id AND r.id=a.rule_id
           WHERE a.id=OLD.activation_id AND a.organization_id=OLD.organization_id AND a.epoch=OLD.epoch AND f.epoch=OLD.epoch
             AND a.ended_at IS NULL AND a.expires_at>instant AND r.ended_at IS NULL AND r.suspended_at IS NULL AND r.enrolled_at IS NOT NULL
        ) THEN RAISE EXCEPTION 'invalid_claim'; END IF;
        NEW.started_at:=instant;
      ELSE
        IF NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.result IS NULL
           OR (NEW.result='timeout' AND instant<OLD.expires_at)
           OR (NEW.result='succeeded' AND (OLD.started_at IS NULL OR instant>=OLD.expires_at)) THEN
          RAISE EXCEPTION 'invalid_result';
        END IF;
        NEW.settled_at:=instant;
      END IF;
    ELSE RAISE EXCEPTION 'unknown_transition';
  END CASE;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_delg_once() FROM PUBLIC;
CREATE OR REPLACE TRIGGER delg_once BEFORE UPDATE ON app.delegated_targets
  FOR EACH ROW EXECUTE FUNCTION app.guard_delg_once('released_at');
CREATE OR REPLACE TRIGGER delg_once BEFORE UPDATE ON app.delegated_actions
  FOR EACH ROW EXECUTE FUNCTION app.guard_delg_once('settled_at','result','decided_by');
CREATE OR REPLACE TRIGGER delg_once BEFORE UPDATE ON app.adaptive_families
  FOR EACH ROW EXECUTE FUNCTION app.guard_delg_once('epoch');
CREATE OR REPLACE TRIGGER delg_once BEFORE UPDATE ON app.adaptive_activations
  FOR EACH ROW EXECUTE FUNCTION app.guard_delg_once('ended_at');
CREATE OR REPLACE TRIGGER delg_once BEFORE UPDATE ON app.adaptive_reviews
  FOR EACH ROW EXECUTE FUNCTION app.guard_delg_once('consumed_at');
CREATE OR REPLACE TRIGGER delg_once BEFORE UPDATE ON app.adaptive_claims
  FOR EACH ROW EXECUTE FUNCTION app.guard_delg_once('started_at','settled_at','result');

-- Personal export worker. Client transactions never acquire a worker lease. Discovery is
-- deliberately pre-tenant and returns only bounded tenant/job pairs. Every other step must
-- match a non-null tenant. No parameter selects an owner or supplies an object key.
CREATE OR REPLACE FUNCTION app.delg_worker_org()
RETURNS uuid LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT nullif(current_setting('app.organization_id',true),'')::uuid
  WHERE nullif(current_setting('app.user_id',true),'') IS NULL AND nullif(current_setting('app.session_id',true),'') IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.delg_worker_org() FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.delg_due_exports()
RETURNS TABLE(organization_id uuid,export_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT w.org,w.job FROM (
    SELECT e.organization_id org,e.id job,
      CASE e.status WHEN 'queued' THEN e.created_at WHEN 'ready' THEN e.expires_at ELSE e.deadline_at END due
    FROM app.personal_exports e WHERE e.retired_at IS NULL AND
      (e.status='queued' OR (e.status='preparing' AND e.deadline_at<=statement_timestamp())
       OR (e.status='ready' AND e.expires_at<=statement_timestamp()))
    UNION ALL
    SELECT a.organization_id,a.export_id,a.lease_until FROM app.personal_export_attempts a
      WHERE a.finished_at IS NULL AND a.lease_until<=statement_timestamp()
    UNION ALL
    SELECT p.organization_id,p.export_id,t.retry_at FROM app.personal_export_tombstones t JOIN app.personal_export_parts p
      ON p.organization_id=t.organization_id AND p.id=t.part_id WHERE t.absent_at IS NULL AND t.retry_at<=statement_timestamp()
  ) w
  WHERE nullif(current_setting('app.organization_id',true),'') IS NULL
    AND nullif(current_setting('app.user_id',true),'') IS NULL AND nullif(current_setting('app.session_id',true),'') IS NULL
  GROUP BY w.org,w.job ORDER BY min(w.due),w.org,w.job LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.delg_due_exports() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delg_due_exports() TO ocw_app;

CREATE OR REPLACE FUNCTION app.delg_claim_export(p_job uuid,p_generation uuid)
RETURNS TABLE(owner_id uuid,attempt_id uuid,lease_id uuid,lease_until timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=app.delg_worker_org(); job app.personal_exports; instant timestamptz; n integer;
BEGIN
  SELECT * INTO job FROM app.personal_exports e WHERE e.organization_id=org AND e.id=p_job AND e.generation_id=p_generation
    AND e.status='queued' AND e.retired_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  instant:=clock_timestamp();
  IF job.deadline_at<=instant OR NOT EXISTS (SELECT FROM app.org_members m WHERE m.organization_id=org
      AND m.user_id=job.owner_id AND m.deactivated_at IS NULL)
    OR EXISTS (SELECT FROM app.personal_export_attempts a WHERE a.organization_id=org AND a.export_id=job.id
      AND (a.finished_at IS NULL OR a.result<>'superseded'))
    OR job.included<>(SELECT count(*) FROM app.personal_export_items i WHERE i.organization_id=org AND i.export_id=job.id
      AND i.generation_id=p_generation) THEN RETURN; END IF;
  SELECT count(*)+1 INTO n FROM app.personal_export_attempts a WHERE a.organization_id=org AND a.export_id=job.id;
  IF n>3 THEN RETURN; END IF;
  UPDATE app.personal_exports e SET status='preparing',completed=0 WHERE e.organization_id=org AND e.id=p_job;
  owner_id:=job.owner_id;
  INSERT INTO app.personal_export_attempts AS a (organization_id,export_id,generation_id,attempt_no,lease_id,created_at,heartbeat_at,lease_until)
    VALUES(org,p_job,p_generation,n,gen_random_uuid(),instant,instant,least(job.deadline_at,instant+interval '2 minutes'))
    RETURNING a.id,a.lease_id,a.lease_until INTO attempt_id,lease_id,lease_until;
  RETURN NEXT;
END
$fn$;
REVOKE ALL ON FUNCTION app.delg_claim_export(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delg_claim_export(uuid,uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.delg_export_owner(p_job uuid,p_generation uuid,p_attempt uuid,p_lease uuid,p_renew boolean)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=app.delg_worker_org(); job app.personal_exports; instant timestamptz;
BEGIN
  SELECT * INTO job FROM app.personal_exports e WHERE e.organization_id=org AND e.id=p_job AND e.generation_id=p_generation
    AND e.status='preparing' AND e.retired_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  instant:=clock_timestamp();
  IF job.deadline_at<=instant OR NOT EXISTS (SELECT FROM app.org_members m WHERE m.organization_id=org
      AND m.user_id=job.owner_id AND m.deactivated_at IS NULL) THEN RETURN NULL; END IF;
  PERFORM FROM app.personal_export_attempts a WHERE a.organization_id=org AND a.export_id=p_job AND a.generation_id=p_generation
    AND a.id=p_attempt AND a.lease_id=p_lease AND a.lease_until>instant AND a.finished_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_renew THEN
    UPDATE app.personal_export_attempts SET lease_until=least(job.deadline_at,instant+interval '2 minutes'),heartbeat_at=instant
      WHERE organization_id=org AND id=p_attempt;
  END IF;
  RETURN job.owner_id;
END
$fn$;
REVOKE ALL ON FUNCTION app.delg_export_owner(uuid,uuid,uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delg_export_owner(uuid,uuid,uuid,uuid,boolean) TO ocw_app;

CREATE OR REPLACE FUNCTION app.delg_export_cleanup(p_job uuid)
RETURNS TABLE(part_id uuid,attempt_id uuid,generation_id uuid,part_no integer,verify_after timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT p.id,p.attempt_id,p.generation_id,p.part_no,t.verify_after
  FROM app.personal_export_tombstones t JOIN app.personal_export_parts p
    ON p.organization_id=t.organization_id AND p.id=t.part_id AND p.attempt_id=t.attempt_id AND p.generation_id=t.generation_id
  JOIN app.personal_export_attempts a ON a.organization_id=p.organization_id AND a.id=p.attempt_id AND a.export_id=p_job
  JOIN app.personal_exports e ON e.organization_id=p.organization_id AND e.id=p.export_id AND e.generation_id=p.generation_id
  WHERE t.organization_id=app.delg_worker_org() AND p.export_id=p_job AND t.absent_at IS NULL
    AND t.retry_at<=statement_timestamp() AND a.finished_at IS NOT NULL AND (e.retired_at IS NOT NULL OR a.result<>'published')
  ORDER BY t.retry_at,t.id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.delg_export_cleanup(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delg_export_cleanup(uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.guard_personal_export()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF TG_OP='INSERT' AND current_user='ocw_app' AND row_security_active(TG_RELID)
     AND NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    IF current_user='ocw_app' AND
       (NEW.status<>'queued' OR NEW.session_id IS DISTINCT FROM app.delg_live_session()
        OR NEW.owner_id IS DISTINCT FROM app.delg_user() OR NEW.created_at IS DISTINCT FROM transaction_timestamp()
        OR NEW.deadline_at<=clock_timestamp() OR NEW.completed<>0) THEN RAISE EXCEPTION 'invalid_export_request'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.retired_at IS NOT NULL OR to_jsonb(OLD)-ARRAY['status','reason','retired_at','completed','published_attempt_id','ready_at','expires_at','bytes','archive_digest']
    <> to_jsonb(NEW)-ARRAY['status','reason','retired_at','completed','published_attempt_id','ready_at','expires_at','bytes','archive_digest'] THEN
    RAISE EXCEPTION 'immutable_export';
  END IF;
  IF current_user='ocw_app' AND (
    app.delg_live_session() IS NULL OR OLD.owner_id IS DISTINCT FROM app.delg_user()
    OR NEW.status NOT IN ('cancelled','changed','expired')
    OR NEW.reason IS DISTINCT FROM NEW.status
    OR (NEW.status='expired' AND coalesce(OLD.expires_at,OLD.deadline_at)>clock_timestamp())
    OR (OLD.completed,OLD.ready_at,OLD.expires_at,OLD.archive_digest,OLD.bytes,OLD.published_attempt_id) IS DISTINCT FROM
       (NEW.completed,NEW.ready_at,NEW.expires_at,NEW.archive_digest,NEW.bytes,NEW.published_attempt_id)
  ) THEN RAISE EXCEPTION 'invalid_export_change'; END IF;
  IF NEW.retired_at IS NOT NULL THEN NEW.retired_at:=clock_timestamp(); END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_personal_export() FROM PUBLIC;
CREATE OR REPLACE TRIGGER guard_personal_export BEFORE INSERT OR UPDATE ON app.personal_exports
  FOR EACH ROW EXECUTE FUNCTION app.guard_personal_export();

CREATE OR REPLACE FUNCTION app.guard_export_inventory()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF TG_OP='INSERT' AND current_user='ocw_app' AND row_security_active(TG_RELID)
     AND NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF current_user='ocw_app' AND NOT EXISTS(
    SELECT FROM app.personal_exports e WHERE e.organization_id=NEW.organization_id AND e.id=NEW.export_id
      AND e.owner_id=app.delg_user() AND e.session_id=app.delg_live_session() AND e.generation_id=NEW.generation_id
      AND e.status='queued' AND e.retired_at IS NULL AND e.xmin=pg_current_xact_id()::xid AND NEW.ordinal<=e.included
  ) THEN RAISE EXCEPTION 'immutable_export_inventory'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_export_inventory() FROM PUBLIC;
CREATE OR REPLACE TRIGGER guard_export_inventory BEFORE INSERT ON app.personal_export_items
  FOR EACH ROW EXECUTE FUNCTION app.guard_export_inventory();

-- Retiring an export fences retrieval first. Register even intents with no PUT acknowledgement.
-- The second absence check must outlive the final possible writer and its network deadline.
CREATE OR REPLACE FUNCTION app.retire_export_parts(p_org uuid,p_attempt uuid)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  INSERT INTO app.personal_export_tombstones(organization_id,part_id,attempt_id,generation_id,verify_after,retry_at)
    SELECT p.organization_id,p.id,p.attempt_id,p.generation_id,
           greatest(clock_timestamp(),greatest(a.lease_until,p.write_until)+interval '2 minutes'),clock_timestamp()
    FROM app.personal_export_parts p JOIN app.personal_export_attempts a ON a.organization_id=p.organization_id AND a.id=p.attempt_id
    JOIN app.personal_exports e ON e.organization_id=a.organization_id AND e.id=a.export_id
    WHERE p.organization_id=p_org AND p.attempt_id=p_attempt AND a.finished_at IS NOT NULL
      AND (a.result<>'published' OR e.retired_at IS NOT NULL)
    ON CONFLICT (organization_id,part_id) DO NOTHING
$fn$;
REVOKE ALL ON FUNCTION app.retire_export_parts(uuid,uuid) FROM PUBLIC;
CREATE OR REPLACE FUNCTION app.fence_retired_export()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE attempt uuid;
BEGIN
  UPDATE app.personal_export_receipts SET revoked_at=NEW.retired_at
    WHERE organization_id=NEW.organization_id AND export_id=NEW.id AND revoked_at IS NULL AND finished_at IS NULL;
  UPDATE app.personal_export_attempts SET finished_at=NEW.retired_at,
    result=CASE NEW.status WHEN 'changed' THEN 'changed' WHEN 'cancelled' THEN 'cancelled' ELSE 'failed' END
    WHERE organization_id=NEW.organization_id AND export_id=NEW.id AND finished_at IS NULL;
  FOR attempt IN SELECT id FROM app.personal_export_attempts WHERE organization_id=NEW.organization_id AND export_id=NEW.id LOOP
    PERFORM app.retire_export_parts(NEW.organization_id,attempt);
  END LOOP;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_retired_export() FROM PUBLIC;
CREATE OR REPLACE TRIGGER fence_retired_export AFTER UPDATE OF retired_at ON app.personal_exports
  FOR EACH ROW WHEN (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL) EXECUTE FUNCTION app.fence_retired_export();

-- A disabled principal cannot be made current again by changing an ID back. Persist
-- revocation on the original rows in the same transaction as the membership change.
CREATE OR REPLACE FUNCTION app.retire_mandate_actions()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  UPDATE app.delegated_actions SET result=CASE WHEN NEW.status='expired' THEN 'expired' ELSE 'revoked' END,
    settled_at=clock_timestamp() WHERE organization_id=NEW.organization_id AND mandate_id=NEW.id AND result IS NULL;
  UPDATE app.delegated_targets SET released_at=clock_timestamp()
    WHERE organization_id=NEW.organization_id AND mandate_id=NEW.id AND released_at IS NULL;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_mandate_actions() FROM PUBLIC;
CREATE OR REPLACE TRIGGER retire_mandate_actions AFTER UPDATE ON app.delegated_mandates
  FOR EACH ROW WHEN (OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL) EXECUTE FUNCTION app.retire_mandate_actions();

-- Call only from an owning trigger. A controller or reviewer is an independent source
-- of authority even when no other principal changed. Dispatched work stays observable.
CREATE OR REPLACE FUNCTION app.fence_delg_authority(p_org uuid,p_user uuid,p_bot uuid,p_unit uuid,p_install uuid,p_end_requests boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE changed timestamptz:=clock_timestamp(); r record; generation int;
BEGIN
  UPDATE app.delegated_mandates m SET status='revoked',revision=revision+1,ended_at=changed WHERE m.organization_id=p_org
    AND (m.status='active' OR (p_end_requests AND m.status='requested'))
    AND (p_user IN (m.requester_id,m.confirmed_by) OR p_bot IN (m.agent_id,m.target_id) OR (p_user IS NULL AND p_unit=m.unit_id))
    AND (p_unit IS NULL OR m.unit_id=p_unit);
  FOR r IN SELECT d.id,d.family_id,d.enrolled_at,d.revision FROM app.adaptive_rules d
    WHERE d.organization_id=p_org AND d.suspended_at IS NULL AND d.ended_at IS NULL AND (
      p_user IN (d.requester_id,d.enrolled_by) OR p_bot=d.agent_id OR p_install=d.installation_id
      OR EXISTS(SELECT FROM app.adaptive_reviewers v WHERE v.organization_id=p_org AND v.rule_id=d.id AND v.reviewer_id=p_user)
      OR EXISTS(SELECT FROM app.adaptive_activations a WHERE a.organization_id=p_org AND a.rule_id=d.id AND a.approved_by=p_user AND a.ended_at IS NULL)
    ) ORDER BY d.family_id
  LOOP
    UPDATE app.adaptive_families SET epoch=epoch+1 WHERE organization_id=p_org AND id=r.family_id RETURNING epoch INTO generation;
    UPDATE app.adaptive_rules SET suspended_at=changed,revision=revision+1
      WHERE organization_id=p_org AND id=r.id AND suspended_at IS NULL AND ended_at IS NULL;
    IF NOT FOUND THEN CONTINUE; END IF;
    UPDATE app.adaptive_activations SET ended_at=changed WHERE organization_id=p_org AND family_id=r.family_id AND ended_at IS NULL;
    UPDATE app.adaptive_claims SET result='revoked',settled_at=changed
      WHERE organization_id=p_org AND family_id=r.family_id AND started_at IS NULL AND settled_at IS NULL;
    IF r.enrolled_at IS NOT NULL THEN
      INSERT INTO app.adaptive_holds (organization_id,family_id,epoch,reason,source_digest,releasable)
        VALUES(p_org,r.family_id,generation,'changed',encode(sha256(convert_to('authority:'||r.id::text||':'||r.revision,'UTF8')),'hex'),true)
        ON CONFLICT (organization_id,family_id,source_digest) DO NOTHING;
    END IF;
  END LOOP;
  UPDATE app.transfer_receipts SET cancelled_at=changed WHERE organization_id=p_org
    AND (p_user IN (owner_id,recipient_id) OR p_bot=target_agent_id) AND cancelled_at IS NULL AND consumed_at IS NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_delg_authority(uuid,uuid,uuid,uuid,uuid,boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.fence_changed_identity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=OLD.organization_id;
BEGIN
  IF TG_TABLE_NAME='org_members' THEN
    PERFORM app.fence_delg_authority(org,OLD.user_id,NULL,NULL,NULL,true);
    UPDATE app.personal_exports SET status='changed',reason='changed',retired_at=clock_timestamp()
      WHERE organization_id=org AND owner_id=OLD.user_id AND retired_at IS NULL;
  ELSIF TG_TABLE_NAME='unit_memberships' THEN
    PERFORM app.fence_delg_authority(org,OLD.user_id,NULL,OLD.unit_id,NULL,false);
  ELSIF TG_TABLE_NAME='org_units' THEN
    PERFORM app.fence_delg_authority(org,NULL,NULL,OLD.id,NULL,true);
  ELSIF TG_TABLE_NAME='agents' THEN
    PERFORM app.fence_delg_authority(org,NULL,OLD.id,NULL,NULL,true);
  ELSIF TG_TABLE_NAME='mcp_servers' THEN
    PERFORM app.fence_delg_authority(org,NULL,NULL,NULL,OLD.id,false);
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_changed_identity() FROM PUBLIC;
CREATE OR REPLACE TRIGGER stale_member AFTER UPDATE OF role,deactivated_at ON app.org_members
  FOR EACH ROW WHEN ((OLD.role,OLD.deactivated_at) IS DISTINCT FROM (NEW.role,NEW.deactivated_at)) EXECUTE FUNCTION app.fence_changed_identity();
CREATE OR REPLACE TRIGGER stale_unit_member AFTER DELETE OR UPDATE OF role,user_id,unit_id ON app.unit_memberships
  FOR EACH ROW EXECUTE FUNCTION app.fence_changed_identity();
CREATE OR REPLACE TRIGGER stale_unit AFTER UPDATE OF path ON app.org_units
  FOR EACH ROW WHEN (OLD.path IS DISTINCT FROM NEW.path) EXECUTE FUNCTION app.fence_changed_identity();
CREATE OR REPLACE TRIGGER stale_agent AFTER UPDATE OF owner_user_id,scope,unit_id,status,deleted_at ON app.agents
  FOR EACH ROW WHEN ((OLD.owner_user_id,OLD.scope,OLD.unit_id,OLD.status,OLD.deleted_at)
    IS DISTINCT FROM (NEW.owner_user_id,NEW.scope,NEW.unit_id,NEW.status,NEW.deleted_at)) EXECUTE FUNCTION app.fence_changed_identity();
CREATE OR REPLACE TRIGGER stale_installation AFTER UPDATE OF url,transport,status,auth_mode ON app.mcp_servers
  FOR EACH ROW WHEN ((OLD.url,OLD.transport,OLD.status,OLD.auth_mode)
    IS DISTINCT FROM (NEW.url,NEW.transport,NEW.status,NEW.auth_mode)) EXECUTE FUNCTION app.fence_changed_identity();

-- The owning member route can only close IDs that this very change already fenced.
-- The approval service still locks each request, verifies the registered kind's gone check
-- and owns all decisions, audit, cards and notifications.
CREATE OR REPLACE FUNCTION app.delegation_revoked_approvals()
RETURNS TABLE(approval_id uuid) LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT a.approval_id FROM app.delegated_actions a
  WHERE a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND a.xmin=pg_current_xact_id()::xid
    AND a.result='revoked' AND app.delg_live_session() IS NOT NULL AND
    (a.requester_id=app.delg_user() OR app.delg_controller('rule.manage'))
  ORDER BY a.approval_id
$fn$;
REVOKE ALL ON FUNCTION app.delegation_revoked_approvals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delegation_revoked_approvals() TO ocw_app;

-- Deny or withdrawal of an allow is immediate, even if an equivalent rule is granted later.
-- Issuing a missing right does not revoke a pending owner request.
CREATE OR REPLACE FUNCTION app.fence_delg_rule()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE rule app.permission_rules; person uuid; bot uuid;
BEGIN
  IF TG_OP='INSERT' AND NEW.effect='deny' THEN rule:=NEW;
  ELSIF TG_OP='DELETE' AND OLD.effect='allow' THEN rule:=OLD;
  ELSE RETURN NULL; END IF;
  IF rule.permission NOT IN ('bot.*','bot.read','bot.tool.use','bot.manage','bot.manage_unit','bot.configure',
    'bot.delegate_create','bot.delegate_configure','bot.delegate_propose','org.*','org.read','unit.*','unit.read',
    'account.manage','account.*','rule.manage','rule.*','tool_approval.*','tool_approval.manage','connector.connect',
    'connector.*','skill.use','skill.*','memory.*','memory.read','channel.*','channel.read') THEN RETURN NULL; END IF;
  IF rule.subject_kind='agent' THEN
    SELECT id INTO bot FROM app.agents WHERE organization_id=rule.organization_id AND id::text=rule.subject_id;
    IF bot IS NOT NULL THEN PERFORM app.fence_delg_authority(rule.organization_id,NULL,bot,rule.scope_unit_id,NULL,false); END IF;
    RETURN NULL;
  END IF;
  FOR person IN SELECT m.user_id FROM app.org_members m WHERE m.organization_id=rule.organization_id AND
    (rule.subject_kind='everyone' OR (rule.subject_kind='user' AND rule.subject_id=m.user_id::text)
     OR (rule.subject_kind='role' AND rule.subject_id=m.role))
    AND (rule.scope_unit_id IS NULL OR EXISTS(
      SELECT FROM app.unit_memberships um JOIN app.org_units u ON u.organization_id=um.organization_id AND u.id=um.unit_id
       WHERE um.organization_id=m.organization_id AND um.user_id=m.user_id AND rule.scope_unit_id=ANY(u.path)
    ) OR EXISTS (SELECT FROM app.delegated_mandates d WHERE d.organization_id=m.organization_id
      AND d.status='active' AND d.unit_id=rule.scope_unit_id AND m.user_id IN (d.requester_id,d.confirmed_by))) ORDER BY m.user_id
  LOOP
    IF rule.permission IN ('account.manage','account.*','org.*','org.read','skill.use','skill.*','memory.*','memory.read',
      'channel.*','channel.read','bot.*','bot.read') THEN
      UPDATE app.personal_exports SET status='changed',reason='changed',retired_at=clock_timestamp()
       WHERE organization_id=rule.organization_id AND owner_id=person AND retired_at IS NULL AND
       (rule.permission IN ('account.manage','account.*','org.*','org.read') OR
        (rule.permission LIKE 'skill.%' AND 'skills'=ANY(categories)) OR
        (rule.permission LIKE 'memory.%' AND 'memory'=ANY(categories)) OR
        ((rule.permission LIKE 'bot.%' OR rule.permission LIKE 'channel.%') AND categories && ARRAY['tasks','files']));
    END IF;
    IF rule.permission NOT LIKE 'skill.%' AND rule.permission NOT LIKE 'memory.%' THEN
      PERFORM app.fence_delg_authority(rule.organization_id,person,NULL,rule.scope_unit_id,NULL,false);
    END IF;
  END LOOP;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_delg_rule() FROM PUBLIC;
CREATE OR REPLACE TRIGGER stale_policy AFTER INSERT OR DELETE ON app.permission_rules
  FOR EACH ROW EXECUTE FUNCTION app.fence_delg_rule();

-- A worker may deliver a message later. Its own session context cannot establish
-- the original human's presence. Only a message of the live requester can do so.
-- Lock the original session through the enclosing decision, without returning it.
CREATE OR REPLACE FUNCTION app.delegation_message_current(p_message uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM app.messages m
    JOIN auth.session s ON s.id::text=m.session_id AND s.user_id=m.author_id
      AND s.active_organization_id=m.organization_id
    WHERE m.id=p_message AND m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND m.author_kind='user' AND m.author_id=app.delg_user()
      AND m.deleted_at IS NULL AND m.edited_at IS NULL AND s.expires_at>clock_timestamp()
    FOR SHARE OF m,s
  )
$fn$;
REVOKE ALL ON FUNCTION app.delegation_message_current(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delegation_message_current(uuid) TO ocw_app;

-- A member may submit one selection of a personal bot they actually own. Neither the
-- nomination nor its administrative visibility represents consent to a policy.
CREATE OR REPLACE FUNCTION app.guard_adaptive_nomination()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP='INSERT' AND current_user='ocw_app' AND row_security_active(TG_RELID)
     AND NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' AND current_user='ocw_app' AND (
       NEW.requester_id IS DISTINCT FROM app.delg_user() OR app.delg_live_session() IS NULL
       OR NEW.created_at IS DISTINCT FROM transaction_timestamp() OR NEW.ended_at IS NOT NULL
       OR NOT EXISTS (SELECT FROM app.agents b WHERE b.organization_id=NEW.organization_id
           AND b.id=NEW.agent_id AND b.owner_user_id=NEW.requester_id AND b.scope='personal'
           AND b.status='ready' AND b.deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'invalid_review_selection';
  ELSIF TG_OP='UPDATE' THEN
    IF OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL OR to_jsonb(OLD)-'ended_at' <> to_jsonb(NEW)-'ended_at'
       OR (current_user='ocw_app' AND app.delg_live_session() IS NULL) THEN
      RAISE EXCEPTION 'immutable_review_selection';
    END IF;
    NEW.ended_at:=clock_timestamp();
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_adaptive_nomination() FROM PUBLIC;
CREATE OR REPLACE TRIGGER guard_adaptive_nomination BEFORE INSERT OR UPDATE ON app.adaptive_nominations
  FOR EACH ROW EXECUTE FUNCTION app.guard_adaptive_nomination();

-- The review ledger has no general write path. A prediction belongs to a just-created
-- tool.call. A signature can only be derived from the real transition on that request.
CREATE OR REPLACE FUNCTION app.adaptive_invited(p_approval uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS(
    SELECT FROM app.adaptive_predictions p JOIN app.adaptive_rules r
      ON r.organization_id=p.organization_id AND r.id=p.rule_id
    JOIN app.adaptive_reviewers v ON v.organization_id=r.organization_id AND v.rule_id=r.id
    WHERE p.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND p.approval_id=p_approval AND p.mode='manual' AND p.eligible
      AND v.reviewer_id=app.delg_user() AND v.reviewer_id<>r.requester_id
      AND r.enrolled_at IS NOT NULL AND r.ended_at IS NULL AND r.suspended_at IS NULL
  )
$fn$;
REVOKE ALL ON FUNCTION app.adaptive_invited(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.adaptive_invited(uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.predict_adaptive(p_rule uuid,p_approval uuid,p_occurrence text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; prediction uuid;
BEGIN
  INSERT INTO app.adaptive_predictions (organization_id,created_at,rule_id,partition_digest,event_id,
    approval_id,action_digest,occurrence_digest,mode,eligible,reason)
  SELECT o,clock_timestamp(),r.id,r.partition_digest,e.event_id,a.id,t.action_hash,p_occurrence,'manual',true,'eligible'
  FROM app.adaptive_rules r
  JOIN app.approval_requests a ON a.organization_id=r.organization_id AND a.id=p_approval
  JOIN app.tool_call_approvals t ON t.organization_id=a.organization_id AND t.id=a.resource_id
  JOIN app.agent_turns e ON e.organization_id=t.organization_id AND e.event_id=t.event_id
  JOIN app.mcp_servers m ON m.organization_id=r.organization_id AND m.id=r.installation_id
  WHERE r.organization_id=o AND r.id=p_rule AND r.requester_id=app.delg_user()
    AND r.enrolled_at IS NOT NULL AND r.suspended_at IS NULL AND r.ended_at IS NULL
    AND a.xmin=pg_current_xact_id()::xid AND t.xmin=pg_current_xact_id()::xid
    AND a.kind='tool.call' AND a.mode='grant' AND a.status='pending' AND a.card_message_id IS NULL
    AND a.event_id=e.event_id AND a.requested_for_user_id=r.requester_id AND a.requested_by_agent_id=r.agent_id
    AND t.requested_for_user_id=r.requester_id AND t.agent_id=r.agent_id AND t.conversation_id=e.conversation_id
    AND t.tool=m.safe_name||'__read_record' AND t.source_kind='mcp' AND t.source_id=m.id AND t.target=m.safe_name
    AND t.arguments_canonical='{"id":'||r.record_id||'}' AND t.consent_binding='adaptive_v1.'||p_occurrence
    AND NOT t.requester_decides AND NOT t.tainted AND t.policy_id IS NULL AND t.connection_id IS NULL
    AND e.agent_id=r.agent_id AND e.user_id=r.requester_id AND e.done_at IS NULL AND e.stopped_at IS NULL
    AND e.origin_kind='mention' AND e.origin_ref IS NULL AND e.chain_id IS NULL AND e.task_id IS NULL
    AND NOT e.tainted AND NOT e.member_data AND NOT e.session_output_read AND e.attachment_reads=0 AND e.context_reads=0
    AND app.delegation_message_current(e.message_id)
  RETURNING id INTO prediction;
  IF prediction IS NULL THEN RAISE EXCEPTION 'invalid_prediction'; END IF;
  RETURN prediction;
END
$fn$;
REVOKE ALL ON FUNCTION app.predict_adaptive(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.predict_adaptive(uuid,uuid,text) TO ocw_app;

-- Only transition functions call this. Every incident fences the whole operation
-- family, including a new enrollment covering the same person and bot.
CREATE OR REPLACE FUNCTION app.hold_adaptive(o uuid,f uuid,p uuid,why text,source text,recoverable boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE generation integer; instant timestamptz:=clock_timestamp();
  stable text:=encode(sha256(convert_to(source,'UTF8')),'hex');
BEGIN
  SELECT epoch INTO generation FROM app.adaptive_families WHERE organization_id=o AND id=f FOR UPDATE;
  IF generation IS NULL OR o IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid THEN
    RAISE EXCEPTION 'missing_family';
  END IF;
  INSERT INTO app.adaptive_holds(organization_id,created_at,family_id,prediction_id,source_digest,epoch,reason,releasable)
  VALUES(o,instant,f,p,stable,generation+1,why,recoverable)
  ON CONFLICT (organization_id,family_id,source_digest) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE app.adaptive_families SET epoch=epoch+1 WHERE organization_id=o AND id=f;
  UPDATE app.adaptive_activations SET ended_at=instant WHERE organization_id=o AND family_id=f AND ended_at IS NULL;
  UPDATE app.adaptive_claims SET result='revoked',settled_at=instant WHERE organization_id=o AND family_id=f
    AND started_at IS NULL AND settled_at IS NULL;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION app.hold_adaptive(uuid,uuid,uuid,text,text,boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.adaptive_decided()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE sample record; instant timestamptz:=clock_timestamp();
BEGIN
  SELECT p.*,r.family_id INTO sample FROM app.adaptive_predictions p
  JOIN app.adaptive_rules r ON r.organization_id=p.organization_id AND r.id=p.rule_id
  WHERE p.organization_id=NEW.organization_id AND p.approval_id=NEW.id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF NOT app.adaptive_invited(NEW.id) OR app.delg_live_session() IS NULL OR NEW.decided_by IS DISTINCT FROM app.delg_user()
     OR NEW.action_hash<>sample.action_digest OR NEW.decided_at IS NULL OR NEW.decision_note IS NOT NULL
     OR OLD.expires_at<=instant OR sample.created_at>instant THEN RAISE EXCEPTION 'invalid_observation'; END IF;
  INSERT INTO app.adaptive_decisions(organization_id,created_at,prediction_id,rule_id,reviewer_id,decision_ms,action_digest,outcome)
  VALUES(NEW.organization_id,instant,sample.id,sample.rule_id,NEW.decided_by,
    (floor(extract(epoch FROM instant)*1000)-floor(extract(epoch FROM sample.created_at)*1000))::bigint,NEW.action_hash,NEW.status);
  IF NEW.status='denied' THEN
    PERFORM app.hold_adaptive(NEW.organization_id,sample.family_id,sample.id,'denied','decision:'||NEW.id,true);
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.adaptive_decided() FROM PUBLIC;
CREATE OR REPLACE TRIGGER adaptive_decided AFTER UPDATE OF status ON app.approval_requests
  FOR EACH ROW WHEN (OLD.kind='tool.call' AND OLD.status='pending' AND NEW.status IN ('approved','denied'))
  EXECUTE FUNCTION app.adaptive_decided();

-- A manual success must name the actual successful connector call in the
-- return event, consuming the exact approved request as the original owner.
CREATE OR REPLACE FUNCTION app.record_adaptive_call(p_call uuid,p_approval uuid,p_unknown boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE sample record; o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; outcome text;
BEGIN
  SELECT p.id,p.action_digest,r.family_id,e.event_id,c.status INTO sample
  FROM app.adaptive_predictions p
  JOIN app.adaptive_rules r ON r.organization_id=p.organization_id AND p.rule_id=r.id
  JOIN app.adaptive_decisions d ON d.organization_id=o AND d.prediction_id=p.id AND d.outcome='approved'
  JOIN app.approval_requests a ON a.organization_id=o AND a.id=p.approval_id
  JOIN app.tool_call_approvals t ON t.organization_id=o AND t.id=a.resource_id
  JOIN app.agent_tool_calls c ON c.organization_id=o AND c.id=p_call AND c.approval_id=a.id
  JOIN app.agent_turns e ON e.organization_id=o AND e.event_id=c.event_id
  WHERE p.organization_id=o AND p.mode='manual' AND p.approval_id=p_approval AND r.requester_id=app.delg_user()
    AND a.kind='tool.call' AND a.status='applied' AND a.consumed_at IS NOT NULL AND a.decided_by=d.reviewer_id
    AND p.action_digest=d.action_digest AND p.action_digest=a.action_hash AND t.action_hash=a.action_hash
    AND e.message_id=a.card_message_id AND e.agent_id=r.agent_id AND e.user_id=r.requester_id
    AND e.conversation_id=t.conversation_id AND c.user_id=r.requester_id AND c.agent_id=r.agent_id
    AND c.tool=t.tool AND c.decision='allowed' AND c.source_kind='mcp' AND c.source_id=r.installation_id
    AND c.completed_at IS NOT NULL AND c.status IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_effect'; END IF;
  outcome:=CASE WHEN sample.status='ok' AND NOT p_unknown THEN 'succeeded' WHEN p_unknown THEN 'unknown' ELSE 'failed' END;
  INSERT INTO app.adaptive_effects(organization_id,created_at,prediction_id,event_id,action_digest,result,execution_id)
    VALUES(o,clock_timestamp(),sample.id,sample.event_id,sample.action_digest,outcome,p_call);
  IF outcome<>'succeeded' THEN
    PERFORM app.hold_adaptive(o,sample.family_id,sample.id,'failed','manual:'||p_call,true);
  END IF;
  RETURN sample.id;
END
$fn$;
REVOKE ALL ON FUNCTION app.record_adaptive_call(uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_adaptive_call(uuid,uuid,boolean) TO ocw_app;

-- Consume a preview once under the exact administrator and cookie session.
-- Only a fresh, exhaustively acknowledged discretionary hold can be released.
CREATE OR REPLACE FUNCTION app.activate_adaptive(p_review uuid,p_commitment text,p_evidence text,p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; actor uuid:=app.delg_user();
  instant timestamptz:=clock_timestamp(); receipt app.adaptive_reviews; family uuid; issued uuid; pending uuid[];
BEGIN
  IF actor IS NULL OR NOT app.delg_controller('tool_approval.manage') OR app.delg_live_session() IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO receipt FROM app.adaptive_reviews
    WHERE organization_id=o AND id=p_review AND admin_id=actor AND session_id=app.delg_live_session()
      AND commitment=p_commitment AND evidence_digest=p_evidence AND consumed_at IS NULL AND expires_at>instant
      AND valid_until>instant AND valid_until<=instant+interval '30 days' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT f.id INTO family FROM app.adaptive_rules r
    JOIN app.adaptive_families f ON f.id=r.family_id AND f.organization_id=r.organization_id
    WHERE r.organization_id=o AND r.id=receipt.rule_id AND r.revision=receipt.revision AND f.epoch=receipt.epoch
      AND r.requester_id<>actor AND NOT EXISTS (SELECT FROM app.adaptive_reviewers v
        WHERE v.organization_id=o AND v.rule_id=r.id AND v.reviewer_id=actor)
      AND r.ended_at IS NULL AND r.suspended_at IS NULL AND r.enrolled_at IS NOT NULL
    FOR UPDATE OF r,f;
  IF family IS NULL OR EXISTS(select 1 from app.adaptive_claims where organization_id=o and family_id=family and settled_at is null)
    OR EXISTS(select 1 from app.adaptive_activations where organization_id=o and family_id=family and ended_at is null)
    THEN RETURN NULL; END IF;
  SELECT coalesce(array_agg(h.id ORDER BY h.created_at,h.id),'{}'::uuid[]) INTO pending
  FROM app.adaptive_holds h LEFT JOIN app.adaptive_releases x ON x.organization_id=h.organization_id AND x.hold_id=h.id
    WHERE h.organization_id=o AND h.family_id=family AND x.id IS NULL;
  IF receipt.incidents IS DISTINCT FROM pending OR EXISTS(
    SELECT FROM app.adaptive_holds WHERE organization_id=o AND id=ANY(pending) AND NOT releasable
  ) OR p_reason IS DISTINCT FROM (CASE WHEN cardinality(pending)>0 THEN 'reviewed_incidents' ELSE 'verified_history' END)
  THEN RETURN NULL; END IF;
  instant:=clock_timestamp();
  UPDATE app.adaptive_reviews SET consumed_at=instant
   WHERE organization_id=o AND id=receipt.id AND consumed_at IS NULL AND expires_at>instant;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO app.adaptive_activations(organization_id,created_at,review_id,rule_id,family_id,epoch,approved_by,reason,expires_at)
    VALUES(o,instant,p_review,receipt.rule_id,family,receipt.epoch,actor,p_reason,receipt.valid_until)
    RETURNING id INTO issued;
  INSERT INTO app.adaptive_releases(organization_id,created_at,hold_id,activation_id,acknowledged_by)
    SELECT o,instant,h,issued,actor FROM unnest(pending) AS h;
  RETURN issued;
END
$fn$;
REVOKE ALL ON FUNCTION app.activate_adaptive(uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.activate_adaptive(uuid,text,text,text) TO ocw_app;

-- The only automatic path is a call already accepted by claimToolCall. Bind
-- the reservation to the current transaction and a single unspent occurrence.
CREATE OR REPLACE FUNCTION app.reserve_adaptive(p_rule uuid,p_activation uuid,p_execution uuid,
  p_action text,p_occurrence text,p_deadline timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; owner_id uuid:=app.delg_user();
  instant timestamptz; scope record; prediction uuid; reservation uuid;
BEGIN
  SELECT r.id AS rid,r.partition_digest,r.family_id,f.epoch,t.event_id,a.expires_at INTO scope
   FROM app.adaptive_rules r
   JOIN app.adaptive_families f ON f.organization_id=o AND f.id=r.family_id
   JOIN app.adaptive_activations a ON a.organization_id=o AND a.id=p_activation AND a.rule_id=r.id AND a.epoch=f.epoch
   JOIN app.agent_tool_calls c ON c.organization_id=o AND c.id=p_execution AND c.agent_id=r.agent_id
   JOIN app.agent_turns t ON t.organization_id=o AND t.event_id=c.event_id AND t.agent_id=c.agent_id
   JOIN app.mcp_servers m ON m.organization_id=o AND m.id=r.installation_id
  WHERE r.organization_id=o AND r.id=p_rule AND r.requester_id=owner_id AND r.enrolled_at IS NOT NULL
    AND a.approved_by<>owner_id AND NOT EXISTS (SELECT FROM app.adaptive_reviewers v
      WHERE v.organization_id=o AND v.rule_id=r.id AND v.reviewer_id=a.approved_by)
    AND r.ended_at IS NULL AND r.suspended_at IS NULL AND a.ended_at IS NULL
    AND c.user_id=owner_id AND c.decision='allowed' AND c.status IS NULL AND c.approval_id IS NULL
    AND c.xmin=pg_current_xact_id()::xid AND c.source_id=m.id AND c.source_kind='mcp'
    AND c.target=m.safe_name AND c.tool=m.safe_name||'__read_record'
    AND t.user_id=owner_id AND t.stopped_at IS NULL AND t.done_at IS NULL AND t.origin_kind='mention'
    AND t.origin_ref IS NULL AND t.chain_id IS NULL AND t.task_id IS NULL AND t.tainted
    AND NOT t.member_data AND NOT t.session_output_read AND t.attachment_reads=0 AND t.context_reads=0
    AND app.delegation_message_current(t.message_id)
  FOR UPDATE OF r,f,a,t;
  instant:=clock_timestamp();
  IF NOT FOUND OR p_deadline<=instant OR p_deadline>least(scope.expires_at,instant+interval '30 seconds')
    OR EXISTS (SELECT FROM app.adaptive_claims WHERE organization_id=o AND family_id=scope.family_id AND settled_at IS NULL)
    OR EXISTS (SELECT FROM app.adaptive_predictions WHERE organization_id=o AND rule_id=p_rule AND event_id=scope.event_id)
    OR (SELECT count(*) FROM app.adaptive_claims WHERE organization_id=o AND family_id=scope.family_id
      AND created_at>instant-interval '1 minute')>=10
    OR EXISTS (SELECT FROM app.adaptive_holds h WHERE h.organization_id=o AND h.family_id=scope.family_id
      AND NOT EXISTS (SELECT FROM app.adaptive_releases x WHERE x.organization_id=o AND x.hold_id=h.id))
    THEN RETURN NULL; END IF;
  INSERT INTO app.adaptive_predictions(organization_id,created_at,rule_id,partition_digest,event_id,
    action_digest,occurrence_digest,mode,eligible,reason)
    VALUES(o,instant,p_rule,scope.partition_digest,scope.event_id,p_action,p_occurrence,'automatic',false,'active')
    RETURNING id INTO prediction;
  INSERT INTO app.adaptive_claims(organization_id,created_at,family_id,activation_id,prediction_id,event_id,execution_id,epoch,expires_at)
    VALUES(o,instant,scope.family_id,p_activation,prediction,scope.event_id,p_execution,scope.epoch,p_deadline)
    RETURNING id INTO reservation;
  RETURN reservation;
END
$fn$;
REVOKE ALL ON FUNCTION app.reserve_adaptive(uuid,uuid,uuid,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reserve_adaptive(uuid,uuid,uuid,text,text,timestamptz) TO ocw_app;

CREATE OR REPLACE FUNCTION app.start_adaptive(p_claim uuid,p_call uuid,p_version text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
BEGIN
  UPDATE app.adaptive_claims c SET started_at=clock_timestamp()
    FROM app.adaptive_families f,app.agent_turns t,app.agent_tool_calls x
   WHERE c.organization_id=o AND c.id=p_claim AND c.execution_id=p_call AND c.started_at IS NULL AND c.settled_at IS NULL
     AND c.expires_at>clock_timestamp() AND c.xmin<>pg_current_xact_id()::xid
     AND f.organization_id=o AND f.id=c.family_id AND f.epoch=c.epoch AND f.requester_id=app.delg_user()
     AND x.organization_id=o AND x.id=c.execution_id AND x.decision='allowed' AND x.status IS NULL AND x.approval_id IS NULL
     AND t.organization_id=o AND t.event_id=c.event_id AND t.agent_id=f.agent_id AND t.user_id=f.requester_id
     AND t.xmin::text=p_version AND t.stopped_at IS NULL AND t.done_at IS NULL AND t.tainted
     AND NOT t.member_data AND NOT t.session_output_read AND app.delegation_message_current(t.message_id);
  RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.start_adaptive(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.start_adaptive(uuid,uuid,text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.finish_adaptive(p_claim uuid,p_call uuid,p_result text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  scope record; instant timestamptz; outcome text;
BEGIN
  SELECT c.*,p.action_digest,x.status AS completed,f.epoch AS current_epoch INTO scope
   FROM app.adaptive_claims c
   JOIN app.adaptive_predictions p ON p.organization_id=o AND p.id=c.prediction_id
   JOIN app.adaptive_families f ON f.organization_id=o AND f.id=c.family_id
   JOIN app.agent_tool_calls x ON x.organization_id=o AND x.id=c.execution_id AND x.event_id=c.event_id
  WHERE c.organization_id=o AND c.id=p_claim AND c.execution_id=p_call AND f.requester_id=app.delg_user()
    AND f.agent_id=x.agent_id AND x.user_id=f.requester_id AND x.decision='allowed' AND x.approval_id IS NULL
  FOR UPDATE OF f,c;
  IF NOT FOUND OR scope.settled_at IS NOT NULL OR p_result NOT IN ('succeeded','failed','unknown','denied','timeout')
    THEN RETURN NULL; END IF;
  instant:=clock_timestamp();
  IF p_result='timeout' AND scope.expires_at>instant THEN RETURN NULL; END IF;
  IF p_result='succeeded' AND (scope.started_at IS NULL OR scope.completed IS DISTINCT FROM 'ok') THEN RETURN NULL; END IF;
  outcome:=CASE WHEN scope.expires_at<=instant THEN 'timeout'
    WHEN scope.epoch<>scope.current_epoch AND p_result='succeeded' THEN 'unknown' ELSE p_result END;
  UPDATE app.adaptive_claims SET settled_at=instant,result=outcome
   WHERE organization_id=o AND id=p_claim AND settled_at IS NULL;
  INSERT INTO app.adaptive_effects(organization_id,created_at,prediction_id,event_id,action_digest,result,execution_id)
   VALUES(o,instant,scope.prediction_id,scope.event_id,scope.action_digest,
     CASE WHEN outcome='timeout' THEN 'unknown' ELSE outcome END,p_call);
  IF outcome<>'succeeded' THEN
    PERFORM app.hold_adaptive(o,scope.family_id,scope.prediction_id,
      CASE WHEN outcome='unknown' THEN 'unresolved' ELSE outcome END,'claim:'||p_claim,true);
  END IF;
  RETURN outcome;
END
$fn$;
REVOKE ALL ON FUNCTION app.finish_adaptive(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.finish_adaptive(uuid,uuid,text) TO ocw_app;

-- A cancelled reservation is a terminal denied attempt, never an unresolved
-- success. This also covers revocations from a membership transaction.
CREATE OR REPLACE FUNCTION app.adaptive_cancelled()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.started_at IS NOT NULL THEN RAISE EXCEPTION 'already_started'; END IF;
  INSERT INTO app.adaptive_effects(organization_id,created_at,prediction_id,event_id,action_digest,result,execution_id)
    SELECT NEW.organization_id,NEW.settled_at,p.id,NEW.event_id,p.action_digest,'denied',NEW.execution_id
     FROM app.adaptive_predictions p
     WHERE p.id=NEW.prediction_id AND p.organization_id=NEW.organization_id AND p.mode='automatic';
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_claim'; END IF;
  UPDATE app.agent_tool_calls SET status='blocked',completed_at=NEW.settled_at,duration_ms=0
    WHERE organization_id=NEW.organization_id AND id=NEW.execution_id AND completed_at IS NULL;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.adaptive_cancelled() FROM PUBLIC;
CREATE OR REPLACE TRIGGER adaptive_cancelled AFTER UPDATE OF result ON app.adaptive_claims
  FOR EACH ROW WHEN (OLD.result IS NULL AND NEW.result='revoked') EXECUTE FUNCTION app.adaptive_cancelled();

-- A feedback row and its epoch transition are inseparable, including feedback
-- on old outcomes after the operator has replaced an installation.
CREATE OR REPLACE FUNCTION app.adaptive_reported()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE family uuid;
BEGIN
  SELECT r.family_id INTO family
    FROM app.adaptive_predictions p
    JOIN app.adaptive_rules r ON r.organization_id=p.organization_id AND r.id=p.rule_id
    LEFT JOIN app.adaptive_effects e ON e.organization_id=p.organization_id AND e.prediction_id=p.id
   WHERE p.organization_id=NEW.organization_id AND p.id=NEW.prediction_id
     AND r.requester_id=NEW.owner_id AND NEW.owner_id=app.delg_user() AND p.retired_review_digest IS NULL
     AND (NEW.kind<>'reported' OR (p.mode='automatic' AND e.result='succeeded' AND e.action_digest=p.action_digest));
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_feedback'; END IF;
  PERFORM app.hold_adaptive(NEW.organization_id,family,NEW.prediction_id,NEW.kind,'feedback:'||NEW.id,true);
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.adaptive_reported() FROM PUBLIC;
CREATE OR REPLACE TRIGGER adaptive_reported AFTER INSERT ON app.adaptive_feedback
  FOR EACH ROW EXECUTE FUNCTION app.adaptive_reported();

CREATE OR REPLACE FUNCTION app.undo_adaptive(p_rule uuid,p_revision integer,p_activation uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; family uuid;
BEGIN
  SELECT r.family_id INTO family FROM app.adaptive_rules r
   JOIN app.adaptive_families f ON f.organization_id=o AND f.id=r.family_id
   JOIN app.adaptive_activations a ON a.organization_id=o AND a.id=p_activation AND a.rule_id=r.id AND a.family_id=f.id
   WHERE r.organization_id=o AND r.id=p_rule AND r.revision=p_revision AND r.ended_at IS NULL
     AND a.ended_at IS NULL AND (f.requester_id=app.delg_user() OR app.delg_controller('tool_approval.manage'))
   FOR UPDATE OF r,f;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN app.hold_adaptive(o,family,NULL,'undone','undo:'||p_activation,true);
END
$fn$;
REVOKE ALL ON FUNCTION app.undo_adaptive(uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.undo_adaptive(uuid,integer,uuid) TO ocw_app;

-- Clock-only, idempotent discovery. Neither lookup subjects nor destinations
-- appear in a schedule, a worker message or this cross-organization cursor.
CREATE OR REPLACE FUNCTION app.due_adaptive()
RETURNS TABLE(organization_id uuid,kind text,id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT due.organization_id,due.kind,due.id FROM (
    (SELECT c.organization_id,'claim'::text AS kind,c.id,c.expires_at AS instant FROM app.adaptive_claims c
     WHERE c.settled_at IS NULL AND c.expires_at<=statement_timestamp()
     ORDER BY c.expires_at,c.id LIMIT 100)
    UNION ALL
    (SELECT a.organization_id,'activation',a.id,a.expires_at FROM app.adaptive_activations a
     WHERE a.ended_at IS NULL AND a.expires_at<=statement_timestamp()
     ORDER BY a.expires_at,a.id LIMIT 100)
  ) due WHERE nullif(current_setting('app.user_id',true),'') IS NULL
     AND nullif(current_setting('app.organization_id',true),'') IS NULL
  ORDER BY due.instant,due.id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.due_adaptive() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_adaptive() TO ocw_app;

-- An expired operation only moves toward manual review. This worker has no
-- owner projection, no access to an input and no way to dispatch a read.
CREATE OR REPLACE FUNCTION app.expire_adaptive(p_kind text,p_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  instant timestamptz:=clock_timestamp(); family uuid; ticket record;
BEGIN
  IF o IS NULL OR nullif(current_setting('app.user_id',true),'') IS NOT NULL THEN RETURN false; END IF;
  IF p_kind='activation' THEN
    SELECT f.id INTO family FROM app.adaptive_activations a
      JOIN app.adaptive_families f ON f.organization_id=o AND f.id=a.family_id
     WHERE a.organization_id=o AND a.id=p_id AND a.ended_at IS NULL AND a.expires_at<=instant
     FOR UPDATE OF f SKIP LOCKED;
    IF NOT FOUND THEN RETURN false; END IF;
    RETURN app.hold_adaptive(o,family,NULL,'expired','expired:'||p_id,true);
  ELSIF p_kind='claim' THEN
    SELECT c.*,p.action_digest INTO ticket FROM app.adaptive_claims c
      JOIN app.adaptive_families f ON f.organization_id=o AND f.id=c.family_id
      JOIN app.adaptive_predictions p ON p.organization_id=o AND p.id=c.prediction_id
      JOIN app.agent_tool_calls x ON x.organization_id=o AND x.id=c.execution_id AND x.event_id=c.event_id
     WHERE c.organization_id=o AND c.id=p_id AND c.settled_at IS NULL AND c.expires_at<=instant
       AND p.mode='automatic' AND x.user_id=f.requester_id AND x.agent_id=f.agent_id AND x.approval_id IS NULL
     FOR UPDATE OF f,c,x SKIP LOCKED;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE app.adaptive_claims SET settled_at=instant,result='timeout'
      WHERE organization_id=o AND id=p_id AND settled_at IS NULL;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE app.agent_tool_calls SET status='error',completed_at=instant,
      duration_ms=least(2147483647,greatest(0,extract(epoch from (instant-created_at))*1000))::int
      WHERE organization_id=o AND id=ticket.execution_id AND completed_at IS NULL;
    INSERT INTO app.adaptive_effects(organization_id,created_at,prediction_id,event_id,action_digest,result,execution_id)
      VALUES(o,instant,ticket.prediction_id,ticket.event_id,ticket.action_digest,'unknown',ticket.execution_id);
    RETURN app.hold_adaptive(o,ticket.family_id,ticket.prediction_id,'timeout','claim:'||p_id,true);
  END IF;
  RETURN false;
END
$fn$;
REVOKE ALL ON FUNCTION app.expire_adaptive(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expire_adaptive(text,uuid) TO ocw_app;

-- Legacy approvals are never positive evidence. Retain their live negative
-- feedback separately so a later removal cannot erase a mandatory incident.
CREATE OR REPLACE FUNCTION app.legacy_lookup_feedback(p_message uuid)
RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE o uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; actor uuid:=app.delg_user();
  subject record; family uuid; affected uuid[]:='{}';
BEGIN
  IF actor IS NULL THEN RETURN affected; END IF;
  FOR subject IN
    SELECT DISTINCT a.requested_by_agent_id AS bot,a.id FROM app.message_reactions v
      JOIN app.messages m ON m.organization_id=o AND m.id=v.message_id AND m.deleted_at IS NULL AND m.author_kind='agent'
      JOIN app.approval_requests a ON a.organization_id=o AND a.requested_by_agent_id=m.author_id
        AND a.requested_for_user_id=actor AND a.kind='tool.call'
      JOIN app.tool_call_approvals t ON t.organization_id=o AND t.id=a.resource_id
        AND t.source_kind='mcp' AND t.tool ~ '^m[0-9a-f]{8}__read_record$'
      JOIN app.agents b ON b.organization_id=o AND b.id=m.author_id AND b.scope='personal' AND b.owner_user_id=actor
     WHERE v.organization_id=o AND v.member_kind='user' AND v.member_id=actor AND v.message_id=p_message
       AND v.emoji='👎' AND NOT EXISTS(SELECT FROM app.adaptive_predictions p WHERE p.organization_id=o AND p.approval_id=a.id)
       AND (a.card_message_id=p_message OR EXISTS(
         SELECT FROM app.agent_tool_calls c JOIN app.agent_turns e ON e.organization_id=o AND e.event_id=c.event_id
          WHERE c.organization_id=o AND c.approval_id=a.id AND e.reply_message_id=p_message))
     ORDER BY a.requested_by_agent_id,a.id
  LOOP
    INSERT INTO app.adaptive_families(organization_id,requester_id,agent_id) VALUES(o,actor,subject.bot)
      ON CONFLICT (organization_id,requester_id,agent_id,operation) DO NOTHING;
    SELECT f.id INTO family FROM app.adaptive_families f WHERE f.organization_id=o AND f.requester_id=actor
      AND f.agent_id=subject.bot AND f.operation='inventory_availability';
    IF app.hold_adaptive(o,family,NULL,'feedback','legacy:'||subject.id,false) THEN
      affected:=array_append(affected,family);
    END IF;
  END LOOP;
  RETURN affected;
END
$fn$;
REVOKE ALL ON FUNCTION app.legacy_lookup_feedback(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.legacy_lookup_feedback(uuid) TO ocw_app;
-- ADR-0075. The tenant policy applies first. No body, device registration or attempt is
-- visible without the exact acting owner, including to a user-less job or an administrator.
DO $chmu$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['private_sessions','usage_attempts','usage_bands','meeting_intakes',
    'meeting_segments','meeting_drafts','meeting_publications','meeting_calendars','meeting_occurrences',
    'meeting_claims','native_installations','native_deliveries']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS chmu_owner ON app.%I',t);
    EXECUTE format('CREATE POLICY chmu_owner ON app.%I AS RESTRICTIVE FOR ALL
      USING (owner_user_id = nullif(current_setting(''app.user_id'',true),'''')::uuid)
      WITH CHECK (owner_user_id = nullif(current_setting(''app.user_id'',true),'''')::uuid)',t);
    EXECUTE format('REVOKE TRUNCATE ON app.%I FROM ocw_app',t);
  END LOOP;
END
$chmu$;

-- Keep the lease clock, authority and attempt attribution immutable, even on a delayed callback.
REVOKE UPDATE, DELETE ON app.private_sessions, app.usage_attempts, app.usage_bands, app.meeting_claims FROM ocw_app;
GRANT UPDATE(active_attempt_id,last_ordinal,ended_at) ON app.private_sessions TO ocw_app;
GRANT UPDATE(state,coverage,settled_at,ledger_id) ON app.usage_attempts TO ocw_app;
CREATE OR REPLACE FUNCTION app.chmu_lease_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (OLD.opened_at,OLD.expires_at,OLD.owner_user_id,OLD.organization_id,OLD.model_ref,OLD.login_id,OLD.review_id)
     IS DISTINCT FROM (NEW.opened_at,NEW.expires_at,NEW.owner_user_id,NEW.organization_id,NEW.model_ref,NEW.login_id,NEW.review_id)
     OR (OLD.ended_at IS NOT NULL AND NEW IS DISTINCT FROM OLD) OR NEW.last_ordinal < OLD.last_ordinal THEN
    RAISE EXCEPTION 'immutable private session' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE OR REPLACE TRIGGER chmu_lease_guard BEFORE UPDATE ON app.private_sessions
  FOR EACH ROW EXECUTE FUNCTION app.chmu_lease_guard();

CREATE OR REPLACE FUNCTION app.chmu_attempt_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF (OLD.state IN ('settled','cancelled') AND NEW IS DISTINCT FROM OLD)
     OR (OLD.state = 'reserved' AND NEW.state NOT IN ('dispatched','cancelled','in_doubt'))
     OR (OLD.state = 'dispatched' AND NEW.state NOT IN ('settled','in_doubt','cancelled'))
     OR (OLD.state = 'in_doubt' AND NEW.state <> 'settled') THEN
    RAISE EXCEPTION 'invalid usage transition' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE OR REPLACE TRIGGER chmu_attempt_guard BEFORE UPDATE ON app.usage_attempts
  FOR EACH ROW EXECUTE FUNCTION app.chmu_attempt_guard();

-- Expiry is independent of a browser or of its ability to reconnect. Only counts leave this function.
CREATE OR REPLACE FUNCTION app.expire_chmu(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE n integer; total integer := 0; batch integer := least(greatest(p_limit,1),500);
BEGIN
  UPDATE app.private_sessions SET ended_at=least(expires_at,now()),active_attempt_id=NULL
    WHERE id IN (SELECT p.id FROM app.private_sessions p
      JOIN app.org_members m ON (m.organization_id,m.user_id)=(p.organization_id,p.owner_user_id)
      WHERE p.ended_at IS NULL AND (p.expires_at<=now() OR m.deactivated_at IS NOT NULL OR NOT EXISTS (
        SELECT FROM auth.session s WHERE s.id::text=p.login_id AND s.user_id=p.owner_user_id
          AND s.active_organization_id=p.organization_id AND s.expires_at>now()))
      ORDER BY p.expires_at LIMIT batch FOR UPDATE OF p SKIP LOCKED);
  GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
  UPDATE app.usage_attempts SET state='in_doubt'
    WHERE id IN (SELECT id FROM app.usage_attempts WHERE state IN ('reserved','dispatched') AND created_at<=now()-interval '1 hour'
      ORDER BY created_at LIMIT batch FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
  DELETE FROM app.meeting_intakes WHERE id IN (
     SELECT i.id FROM app.meeting_intakes i JOIN app.org_members m ON (m.organization_id,m.user_id)=(i.organization_id,i.owner_user_id)
       WHERE m.deactivated_at IS NOT NULL OR i.expires_at<=now() OR i.state='cancelled'
          OR (i.state<>'saved' AND NOT EXISTS (
            SELECT FROM auth.session s WHERE s.id::text=i.login_id AND s.user_id=i.owner_user_id
              AND s.active_organization_id=i.organization_id AND s.expires_at>now()))
          OR (i.state='saved' AND NOT EXISTS (SELECT FROM app.meeting_drafts d WHERE d.intake_id=i.id AND d.expires_at>now()))
       ORDER BY i.expires_at LIMIT batch FOR UPDATE OF i SKIP LOCKED);
  GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
  DELETE FROM app.meeting_publications WHERE id IN (
    SELECT id FROM app.meeting_publications WHERE expires_at<=now()
    ORDER BY expires_at LIMIT batch FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
  UPDATE app.meeting_occurrences SET brief=NULL,source_refs=NULL,brief_until=NULL
    WHERE id IN (SELECT o.id FROM app.meeting_occurrences o JOIN app.org_members m ON (m.organization_id,m.user_id)=(o.organization_id,o.owner_user_id)
     WHERE o.brief IS NOT NULL AND (o.brief_until<=now() OR m.deactivated_at IS NOT NULL)
     ORDER BY o.brief_until LIMIT batch FOR UPDATE OF o SKIP LOCKED);
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN total+n;
END
$fn$;
REVOKE ALL ON FUNCTION app.expire_chmu(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expire_chmu(integer) TO ocw_app;

-- The worker clock sees only the identifiers of due work. All ownership,
-- preferences and provider state are checked again in the recipient's transaction.
CREATE OR REPLACE FUNCTION app.due_meeting_work(p_at timestamptz,p_limit integer)
RETURNS TABLE (organization_id uuid, owner_user_id uuid, calendar_id uuid, occurrence_id uuid, operation text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH eligible AS (
    SELECT c.id,c.organization_id,c.owner_user_id,c.refresh_at,c.prepare,c.remind
      FROM app.meeting_calendars c
      JOIN app.org_members m ON (m.organization_id,m.user_id)=(c.organization_id,c.owner_user_id)
     WHERE m.deactivated_at IS NULL
  ), due AS (
    (SELECT c.organization_id,c.owner_user_id,c.id AS calendar_id,o.id AS occurrence_id,'notify'::text AS operation
       FROM eligible c JOIN app.meeting_occurrences o ON o.calendar_id=c.id
      WHERE o.notify_at<=p_at AND p_at<o.starts_at AND NOT o.cancelled AND coalesce(o.remind,c.remind)
        AND NOT EXISTS (SELECT FROM app.meeting_claims a WHERE a.occurrence_id=o.id
                        AND a.operation='notify' AND a.due_at=o.notify_at)
      ORDER BY o.notify_at,o.id LIMIT least(greatest(p_limit,1),200))
    UNION ALL
    (SELECT c.organization_id,c.owner_user_id,c.id,o.id,'prepare'::text
       FROM eligible c JOIN app.meeting_occurrences o ON o.calendar_id=c.id
      WHERE o.prepare_at<=p_at AND p_at<o.starts_at AND NOT o.cancelled AND coalesce(o.prepare,c.prepare)
        AND NOT EXISTS (SELECT FROM app.meeting_claims a WHERE a.occurrence_id=o.id
                        AND a.operation='prepare' AND a.revision=o.revision)
      ORDER BY o.prepare_at,o.id LIMIT least(greatest(p_limit,1),200))
    UNION ALL
    (SELECT c.organization_id,c.owner_user_id,c.id,NULL::uuid,'refresh'::text
       FROM eligible c
      WHERE c.refresh_at<=p_at AND (c.prepare OR c.remind OR EXISTS (
        SELECT FROM app.meeting_occurrences o WHERE o.calendar_id=c.id AND NOT o.cancelled
         AND (o.prepare OR o.remind) AND o.starts_at>p_at))
      ORDER BY c.refresh_at,c.id LIMIT least(greatest(p_limit,1),200))
  )
  SELECT d.organization_id,d.owner_user_id,d.calendar_id,d.occurrence_id,d.operation FROM due d;
$fn$;
REVOKE ALL ON FUNCTION app.due_meeting_work(timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_meeting_work(timestamptz,integer) TO ocw_app;

-- ADR-0068. The task owns the lifetime of its helpers. A moderator or a
-- timeout worker can end the parent but cannot read the requester's rows.
-- This trigger only revokes authority for that exact terminal task update.
CREATE OR REPLACE FUNCTION app.close_task_helpers() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  UPDATE app.task_helpers
  SET status='stopped',mailbox='[]'::jsonb,approval_id=NULL,updated_at=now()
  WHERE organization_id=OLD.organization_id AND task_id=OLD.id
    AND status IN ('queued','running','waiting','approval');
  UPDATE app.background_executions
  SET state='cancelled',finished_at=now()
  WHERE organization_id=OLD.organization_id AND task_id=OLD.id
    AND state IN ('queued','claimed','admitted');
  UPDATE app.helper_batches
  SET ready_at=coalesce(ready_at,now()),consumed_at=now()
  WHERE organization_id=OLD.organization_id AND task_id=OLD.id AND consumed_at IS NULL;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.close_task_helpers() FROM PUBLIC;
DROP TRIGGER IF EXISTS background_task_ended ON app.bot_tasks;
CREATE TRIGGER background_task_ended AFTER UPDATE OF status ON app.bot_tasks
 FOR EACH ROW WHEN (OLD.helpers_attached AND OLD.status IN ('running','waiting')
    AND NEW.status NOT IN ('running','waiting')) EXECUTE FUNCTION app.close_task_helpers();

-- Revoke existing agreements only after their owner lost membership or
-- their agent was disabled. No caller gets a private read or write lens.
-- This is also used when the administrator cannot read the affected rows.
CREATE OR REPLACE FUNCTION app.suspend_background(p_user uuid,p_agent uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
BEGIN
  IF org IS NULL OR num_nonnulls(p_user,p_agent)<>1 THEN RETURN; END IF;
  IF p_user IS NOT NULL AND NOT EXISTS (
    SELECT FROM app.org_members WHERE organization_id=org AND user_id=p_user AND deactivated_at IS NOT NULL
  ) THEN RETURN; END IF;
  IF p_agent IS NOT NULL AND NOT EXISTS (
    SELECT FROM app.agents WHERE organization_id=org AND id=p_agent AND (deleted_at IS NOT NULL OR status='disabled')
  ) THEN RETURN; END IF;

  UPDATE app.pulse_enrollments
  SET enabled=false,next_due_at=NULL,version=version+1,last_result='interrupted'
  WHERE organization_id=org AND (user_id=p_user OR agent_id=p_agent) AND enabled;

  UPDATE app.follow_ups
  SET status='paused',next_review_at=NULL,next_reminder_at=NULL,pending_at=NULL,pending_cursor=NULL,
      version=version+1,last_result='interrupted'
  WHERE organization_id=org AND (user_id=p_user OR agent_id=p_agent) AND status IN ('active','ready');

  UPDATE app.background_occurrences
  SET state=CASE WHEN state='admitted' THEN 'uncertain' ELSE 'cancelled' END,
      outcome='interrupted',finished_at=now()
  WHERE organization_id=org AND (user_id=p_user OR agent_id=p_agent) AND state IN ('queued','claimed','admitted');

  UPDATE app.background_executions
  SET state='cancelled',finished_at=now()
  WHERE organization_id=org AND (user_id=p_user OR agent_id=p_agent) AND state IN ('queued','claimed','admitted');

  -- ADR-0198. Their decision about Pulse is theirs and stays as it is; the look checks access again.
  UPDATE app.pulse_wakes SET state='cancelled',reason='suspended',finished_at=now()
  WHERE organization_id=org AND (user_id=p_user OR agent_id=p_agent) AND state IN ('running','reported');

  -- Never infer non-delivery. Keep the entire reservation until a receipt arrives.
  UPDATE app.pulse_reservations SET state='uncertain'
  WHERE organization_id=org AND (user_id=p_user OR agent_id=p_agent) AND state='held';
END
$fn$;
REVOKE ALL ON FUNCTION app.suspend_background(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.suspend_background(uuid,uuid) TO ocw_app;

-- Installation startup occurs before a tenant exists. Serialize workers, and on
-- transitions only remove authority. No installation function can grant a client,
-- create a link or return somebody else's identity, policy or proof.
CREATE OR REPLACE FUNCTION app.mcp_start_installation(p_enabled boolean,p_operator integer,p_fingerprint text)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE s app.mcp_installation_state%ROWTYPE;
  changed timestamptz;
BEGIN
 IF nullif(current_setting('app.organization_id',true),'') IS NOT NULL
  OR nullif(current_setting('app.user_id',true),'') IS NOT NULL
  OR p_enabled IS NULL OR p_operator IS NULL OR p_operator<0 OR (p_enabled AND p_operator=0)
  OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(735,710);
 SELECT * INTO s FROM app.mcp_installation_state WHERE singleton FOR UPDATE;
 IF NOT FOUND THEN
  INSERT INTO app.mcp_installation_state(generation,operator_generation,enabled,fingerprint)
  VALUES (1,p_operator,p_enabled,p_fingerprint);
  RETURN 1;
 END IF;
 -- A missing configuration is an emergency off switch. Keep the previous
 -- operator high-water mark so an old enabled worker cannot restore access.
 IF NOT p_enabled AND p_operator=0 AND NOT s.enabled THEN RETURN s.generation; END IF;
 IF p_operator=s.operator_generation AND s.fingerprint=p_fingerprint AND s.enabled=p_enabled THEN
  RETURN s.generation;
 END IF;
 IF p_operator<>0 AND (p_operator<s.operator_generation OR (p_enabled AND p_operator=s.operator_generation))
  THEN RETURN NULL;
 END IF;
 changed:=clock_timestamp();
 UPDATE app.mcp_installation_state SET generation=s.generation+1,operator_generation=greatest(p_operator,s.operator_generation),
  enabled=p_enabled,fingerprint=p_fingerprint,changed_at=changed WHERE singleton;
 UPDATE app.mcp_client_policies SET enabled=false,revision=revision+1,cutoff=greatest(cutoff,changed)
   WHERE enabled;
 UPDATE app.mcp_subject_links SET revoked_at=changed,cutoff=greatest(cutoff,changed) WHERE revoked_at IS NULL;
 UPDATE app.mcp_user_consents SET revoked_at=changed,revision=revision+1 WHERE revoked_at IS NULL;
 RETURN s.generation+1;
END
$fn$;
REVOKE ALL ON FUNCTION app.mcp_start_installation(boolean,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_start_installation(boolean,integer,text) TO ocw_app;

-- Holding the shared row lock orders admission and effects against a restart.
CREATE OR REPLACE FUNCTION app.mcp_current_installation(p_generation integer,p_fingerprint text)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT true FROM app.mcp_installation_state
 WHERE enabled AND generation=p_generation AND fingerprint=p_fingerprint
 FOR SHARE
$fn$;
REVOKE ALL ON FUNCTION app.mcp_current_installation(integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_current_installation(integer,text) TO ocw_app;

-- A settings transaction cannot see individual members' rows. Retire the
-- matching links from the client change itself, in the same transaction.
CREATE OR REPLACE FUNCTION app.mcp_retire_client() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE changed timestamptz:=clock_timestamp();
BEGIN
 WITH removed AS (
  UPDATE app.mcp_subject_links SET revoked_at=changed,cutoff=greatest(cutoff,changed)
   WHERE organization_id=OLD.organization_id AND policy_id=OLD.id AND revoked_at IS NULL RETURNING id
 )
 UPDATE app.mcp_user_consents c SET revoked_at=changed,revision=c.revision+1
 FROM removed r WHERE c.link_id=r.id AND c.organization_id=OLD.organization_id AND c.revoked_at IS NULL;
 RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.mcp_retire_client() FROM PUBLIC;
DROP TRIGGER IF EXISTS mcp_retire_client ON app.mcp_client_policies;
CREATE TRIGGER mcp_retire_client AFTER UPDATE ON app.mcp_client_policies
 FOR EACH ROW EXECUTE FUNCTION app.mcp_retire_client();

-- Read only the organization's active, approved ceiling. Subject routes and
-- consents stay behind their separate restrictive policies. The API also
-- resolves the manager's mcp.manage and each member's target permissions.
CREATE OR REPLACE FUNCTION app.mcp_member_policies(p_generation integer,p_client text)
RETURNS TABLE(id uuid,user_id uuid,client_id text,revision integer,cutoff timestamptz,scopes text[],resource_ids uuid[],resource_kinds text[])
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT p.id,p.user_id,p.client_id,p.revision,p.cutoff,p.scopes,p.resource_ids,p.resource_kinds
 FROM app.mcp_client_policies p JOIN app.org_members m ON m.organization_id=p.organization_id AND m.user_id=p.user_id
 JOIN app.mcp_installation_state s ON s.generation=p.generation AND s.enabled
 WHERE p.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
 AND app.private_actor() IS NOT NULL AND p.generation=p_generation AND p.enabled
 AND (p_client IS NULL OR p.client_id=p_client) AND m.role='admin' AND m.deactivated_at IS NULL
 ORDER BY p.id FOR SHARE OF p,m,s
$fn$;
REVOKE ALL ON FUNCTION app.mcp_member_policies(integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mcp_member_policies(integer,text) TO ocw_app;

-- The sender's restrictive RLS cannot enumerate other members' grants. Supply the
-- bounded Chat audience and answer only whether every current reader is covered.
-- The caller must itself hold the live shell and be the human of this delivery.
CREATE OR REPLACE FUNCTION app.mini_app_turn_coverage(
  p_event uuid,p_app uuid,p_release uuid,p_collection uuid,p_readers uuid[]
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  WITH authority AS (
    SELECT t.organization_id org, t.user_id actor, c.id destination, c.kind surface
    FROM app.agent_turns t
    JOIN app.conversations origin ON origin.organization_id=t.organization_id AND origin.id=t.conversation_id
    JOIN app.conversations c ON c.organization_id=t.organization_id
      AND c.id=CASE WHEN origin.kind='thread' THEN origin.parent_conversation_id ELSE origin.id END
    JOIN app.mini_app_heads h ON h.organization_id=t.organization_id
      AND h.app_id=p_app AND h.release_id=p_release AND h.active
    WHERE t.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND t.event_id=p_event AND t.user_id=app.mini_app_actor() AND t.stopped_at IS NULL AND t.done_at IS NULL
      AND c.archived_at IS NULL AND (c.kind<>'channel' OR c.visibility='private')
      AND (CASE WHEN p_collection IS NULL THEN 'ocw_app_draft'=ANY(t.tools)
             ELSE t.tools && ARRAY['ocw_app_query','ocw_app_change']::text[] END)
      AND t.user_id=ANY(p_readers)
      AND EXISTS(SELECT 1 FROM app.mini_app_grants x WHERE x.organization_id=t.organization_id AND x.app_id=p_app
        AND app.mini_app_target(x.target_kind,x.target_id))
  )
  SELECT EXISTS(
    SELECT 1 FROM authority a
    WHERE NOT EXISTS (
      SELECT 1 FROM unnest(p_readers) AS r(person)
      WHERE person IS NULL OR NOT EXISTS (
        SELECT 1 FROM app.org_members om WHERE om.organization_id=a.org AND om.user_id=person AND om.deactivated_at IS NULL
      ) OR NOT (
        EXISTS (SELECT 1 FROM app.conversation_members cm WHERE cm.organization_id=a.org
          AND cm.conversation_id=a.destination AND cm.member_kind='user' AND cm.member_id=person)
        OR (a.surface='ai_chat' AND (
          EXISTS (SELECT 1 FROM app.ai_chats ac WHERE ac.organization_id=a.org AND ac.conversation_id=a.destination AND ac.owner_user_id=person)
          OR EXISTS(SELECT 1 FROM app.ai_chat_grants ag WHERE ag.organization_id=a.org AND ag.conversation_id=a.destination
            AND ag.revoked_at IS NULL AND ag.subject_kind='user' AND ag.subject_id=person)))
      ) OR NOT EXISTS (
        SELECT 1 FROM app.mini_app_grants g
        WHERE g.organization_id=a.org AND g.app_id=p_app
          AND ((g.target_kind='person' AND g.target_id=person) OR (g.target_kind='organization' AND g.target_id=a.org)
            OR (g.target_kind='team' AND EXISTS(SELECT 1 FROM app.unit_memberships m
              JOIN app.org_units u ON u.organization_id=m.organization_id AND u.id=m.unit_id AND u.kind='team'
              WHERE m.organization_id=a.org AND m.unit_id=g.target_id AND m.user_id=person)))
          AND (p_collection IS NULL OR EXISTS(
            SELECT 1 FROM app.mini_app_rights rgt JOIN app.mini_app_collections c ON c.organization_id=rgt.organization_id
              AND c.app_id=rgt.app_id AND c.id=rgt.collection_id AND c.active
            WHERE rgt.organization_id=a.org AND rgt.app_id=p_app AND rgt.grant_id=g.id
              AND rgt.collection_id=p_collection AND NOT rgt.recipient AND c.source<>'submissions'
              AND (c.mode<>'personal' OR person=a.actor)))
      )
    )
  )
$fn$;
REVOKE ALL ON FUNCTION app.mini_app_turn_coverage(uuid,uuid,uuid,uuid,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.mini_app_turn_coverage(uuid,uuid,uuid,uuid,uuid[]) TO ocw_app;


-- Hold this authenticated session until its reviewed write commits. The active member and
-- origin were checked by Identity. No session handle is disclosed to a different transaction.
CREATE OR REPLACE FUNCTION app.lock_review_session()
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT EXISTS(SELECT FROM auth.session s
   WHERE s.id::text=app.delg_live_session() AND s.user_id=app.delg_user()
     AND s.active_organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND s.expires_at>clock_timestamp()
   FOR SHARE OF s)
$fn$;
REVOKE ALL ON FUNCTION app.lock_review_session() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_review_session() TO ocw_app;

-- The destination must already exist, with the exact committed message and permanent
-- origin. Revocations by a membership trigger can only subtract outstanding authority.
CREATE OR REPLACE FUNCTION app.guard_transfer_receipt()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE instant timestamptz:=clock_timestamp();
BEGIN
  IF TG_OP='INSERT' AND current_user='ocw_app' AND row_security_active(TG_RELID)
     AND NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
  THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN
   IF current_user='ocw_app' AND (NEW.consumed_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL
     OR NEW.expires_at>instant+interval '5 minutes' OR NEW.created_at>instant
     OR NEW.session_id IS DISTINCT FROM app.delg_live_session() OR NEW.owner_id IS DISTINCT FROM app.delg_user())
   THEN RAISE EXCEPTION 'invalid_review'; END IF;
   RETURN NEW;
 END IF;
 IF OLD.consumed_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL
  OR to_jsonb(OLD)-ARRAY['consumed_at','cancelled_at','destination_id','message_id']
    <>to_jsonb(NEW)-ARRAY['consumed_at','cancelled_at','destination_id','message_id'] THEN
    RAISE EXCEPTION 'immutable_review';
 END IF;
 IF NEW.cancelled_at IS NOT NULL AND NEW.consumed_at IS NULL THEN
    NEW.cancelled_at:=instant;
 ELSIF NEW.consumed_at IS NOT NULL AND OLD.expires_at>instant AND NEW.cancelled_at IS NULL
   AND OLD.session_id=app.delg_live_session() AND OLD.owner_id=app.delg_user()
   AND EXISTS(SELECT FROM app.transfer_origins o JOIN app.messages m
    ON m.organization_id=o.organization_id AND m.id=o.message_id AND m.conversation_id=o.conversation_id
    WHERE o.organization_id=OLD.organization_id AND o.delivery_id=OLD.delivery_id
     AND o.message_id=NEW.message_id AND o.conversation_id=NEW.destination_id AND o.kind=OLD.kind AND o.untrusted
     AND m.author_kind='user' AND m.author_id=OLD.owner_id AND m.deleted_at IS NULL
     AND m.session_id=OLD.session_id AND m.client_message_id=OLD.delivery_id::text
     AND jsonb_array_length(m.mentions)=0) THEN
    NEW.consumed_at:=instant;
 ELSE RAISE EXCEPTION 'invalid_delivery'; END IF;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.guard_transfer_receipt() FROM PUBLIC;
CREATE OR REPLACE TRIGGER transfer_receipt_once BEFORE INSERT OR UPDATE ON app.transfer_receipts
 FOR EACH ROW EXECUTE FUNCTION app.guard_transfer_receipt();

-- A delayed or duplicated cleanup tick only destroys already expired private coordinates.
-- Permanent destination trust markers intentionally have no dependency on a receipt.
CREATE OR REPLACE FUNCTION app.retire_transfer_reviews()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE n integer;
BEGIN
 WITH candidates AS (SELECT id FROM app.transfer_receipts WHERE retain_until<=statement_timestamp()
    ORDER BY retain_until,id LIMIT 250 FOR UPDATE SKIP LOCKED)
 DELETE FROM app.transfer_receipts r USING candidates d WHERE r.id=d.id AND r.retain_until<=statement_timestamp();
 GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_transfer_reviews() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.retire_transfer_reviews() TO ocw_app;


-- Adding, changing and then removing a stronger requirement must never restore an old
-- discretionary enrollment. Match the same tool, personal subject and unit ancestry as the
-- live resolver. Unrelated installations, principals and units keep their own authority.
CREATE OR REPLACE FUNCTION app.fence_lookup_policy()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE
 previous jsonb:=CASE WHEN TG_OP<>'INSERT' THEN to_jsonb(OLD) ELSE NULL END;
 next_row jsonb:=CASE WHEN TG_OP<>'DELETE' THEN to_jsonb(NEW) ELSE NULL END;
 o uuid:=coalesce((previous->>'organization_id')::uuid,(next_row->>'organization_id')::uuid);
 r record; generation integer; instant timestamptz:=clock_timestamp();
BEGIN
 IF previous IS NOT DISTINCT FROM next_row THEN RETURN NEW; END IF;
 FOR r IN
   SELECT a.id,a.family_id,a.revision,a.enrolled_at FROM app.adaptive_rules a
    JOIN app.mcp_servers m ON m.id=a.installation_id AND m.organization_id=a.organization_id
    JOIN app.mcp_server_tools t ON t.organization_id=m.organization_id AND t.server_id=m.id AND t.name='read_record'
    WHERE a.organization_id=o AND a.ended_at IS NULL AND a.suspended_at IS NULL AND EXISTS (
      SELECT FROM (VALUES(previous),(next_row)) AS changes(val)
       WHERE val IS NOT NULL AND (
        (TG_TABLE_NAME='tool_approval_policies' AND
         (val->>'tool_pattern' IN (t.openclaw_name,m.safe_name||'__*')) AND
         (val->>'scope_user_id' IS NULL OR val->>'scope_user_id'=a.requester_id::text) AND
         (val->>'scope_unit_id' IS NULL OR EXISTS(
           SELECT FROM app.unit_memberships u JOIN app.org_units p ON p.organization_id=u.organization_id AND p.id=u.unit_id
            WHERE u.organization_id=o AND u.user_id=a.requester_id AND (val->>'scope_unit_id')::uuid=ANY(p.path))))
        OR (TG_TABLE_NAME='connector_approval_preferences' AND val->>'agent_id'=a.agent_id::text
          AND val->>'server_id'=m.id::text AND val->>'user_id'=a.requester_id::text AND val->>'tool'=t.openclaw_name)
        OR (TG_TABLE_NAME='bot_tool_grants' AND val->>'agent_id'=a.agent_id::text AND val->>'source_kind'='mcp'
          AND val->>'source_id'=m.id::text AND val->>'tool_name'=t.openclaw_name)
        OR (TG_TABLE_NAME='mcp_server_audiences' AND val->>'server_id'=m.id::text)
        OR (TG_TABLE_NAME='mcp_server_tools' AND val->>'server_id'=m.id::text AND val->>'name'='read_record')
       )
    ) ORDER BY a.family_id,a.id
 LOOP
   PERFORM 1 FROM app.adaptive_families WHERE organization_id=o AND id=r.family_id FOR UPDATE;
   UPDATE app.adaptive_rules SET suspended_at=instant,revision=revision+1
     WHERE organization_id=o AND id=r.id AND suspended_at IS NULL AND ended_at IS NULL;
   IF NOT FOUND THEN CONTINUE; END IF;
   UPDATE app.adaptive_families SET epoch=epoch+1 WHERE organization_id=o AND id=r.family_id RETURNING epoch INTO generation;
   UPDATE app.adaptive_activations SET ended_at=instant WHERE organization_id=o AND family_id=r.family_id AND ended_at IS NULL;
   UPDATE app.adaptive_claims SET result='revoked',settled_at=instant
     WHERE organization_id=o AND family_id=r.family_id AND started_at IS NULL AND settled_at IS NULL;
   IF r.enrolled_at IS NOT NULL THEN
    INSERT INTO app.adaptive_holds(organization_id,family_id,epoch,reason,source_digest,releasable)
     VALUES(o,r.family_id,generation,'changed',encode(sha256(convert_to('policy:'||r.id::text||':'||r.revision,'UTF8')),'hex'),true)
     ON CONFLICT(organization_id,family_id,source_digest) DO NOTHING;
   END IF;
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.fence_lookup_policy() FROM PUBLIC;
CREATE OR REPLACE TRIGGER lookup_policy_changed AFTER INSERT OR UPDATE OR DELETE ON app.tool_approval_policies
 FOR EACH ROW EXECUTE FUNCTION app.fence_lookup_policy();
CREATE OR REPLACE TRIGGER lookup_personal_changed AFTER INSERT OR UPDATE OR DELETE ON app.connector_approval_preferences
 FOR EACH ROW EXECUTE FUNCTION app.fence_lookup_policy();
CREATE OR REPLACE TRIGGER lookup_tools_changed BEFORE UPDATE OR DELETE ON app.mcp_server_tools
 FOR EACH ROW WHEN (OLD.name='read_record') EXECUTE FUNCTION app.fence_lookup_policy();
CREATE OR REPLACE TRIGGER lookup_audience_changed AFTER INSERT OR UPDATE OR DELETE ON app.mcp_server_audiences
 FOR EACH ROW EXECUTE FUNCTION app.fence_lookup_policy();
CREATE OR REPLACE TRIGGER lookup_grant_changed AFTER INSERT OR UPDATE OR DELETE ON app.bot_tool_grants
 FOR EACH ROW EXECUTE FUNCTION app.fence_lookup_policy();


-- Partial unique indexes cannot use clock_timestamp(). When a fresh consent
-- reuses a tuple, retire only expired records matching one of those indexes.
-- The new owner receives no identifier, timestamp or former tenant information.
CREATE OR REPLACE FUNCTION app.mcp_retire_expired_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE changed timestamptz:=clock_timestamp();
BEGIN
 IF NEW.organization_id IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
    OR NEW.user_id IS DISTINCT FROM app.private_actor() THEN RETURN NEW; END IF;
 WITH removed AS (
   UPDATE app.mcp_subject_links l SET revoked_at=changed, cutoff=greatest(cutoff,changed)
    WHERE l.revoked_at IS NULL AND (
       (l.organization_id=NEW.organization_id AND l.user_id=NEW.user_id AND l.policy_id=NEW.policy_id)
       OR (l.issuer=NEW.issuer AND l.resource=NEW.resource AND l.subject_key=NEW.subject_key AND l.client_id=NEW.client_id))
      AND EXISTS(SELECT 1 FROM app.mcp_user_consents c WHERE c.organization_id=l.organization_id
        AND c.user_id=l.user_id AND c.link_id=l.id AND c.expires_at<=changed AND c.revoked_at IS NULL)
     RETURNING l.organization_id,l.id
 )
 UPDATE app.mcp_user_consents c SET revoked_at=changed,revision=c.revision+1 FROM removed r
  WHERE c.organization_id=r.organization_id AND c.link_id=r.id AND c.revoked_at IS NULL;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.mcp_retire_expired_link() FROM PUBLIC;
DROP TRIGGER IF EXISTS mcp_retire_expired_link ON app.mcp_subject_links;
CREATE TRIGGER mcp_retire_expired_link BEFORE INSERT ON app.mcp_subject_links
 FOR EACH ROW EXECUTE FUNCTION app.mcp_retire_expired_link();

-- A lifecycle change can only revoke. No private rows or result counts are
-- returned to another member. All entry points below are trigger-only.
CREATE OR REPLACE FUNCTION app.retire_use_bindings(p_org uuid,p_reason text,p_target uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE changed timestamptz:=clock_timestamp();
BEGIN
 IF p_target IS NULL OR p_org IS NULL OR p_reason NOT IN ('member','agent','task','key','turn') THEN RETURN; END IF;
 WITH removed AS (
   UPDATE app.key_use_requests r SET status='revoked',decided_at=coalesce(r.decided_at,changed)
    WHERE r.organization_id=p_org AND r.status IN ('pending','granted') AND CASE p_reason
     WHEN 'member' THEN r.user_id=p_target
     WHEN 'agent' THEN r.agent_id=p_target OR r.helper_id=p_target
     WHEN 'task' THEN r.task_id=p_target
     WHEN 'key' THEN r.vault_item_id=p_target
     WHEN 'turn' THEN r.event_id=p_target OR r.continuation_id=p_target
     ELSE false END
     RETURNING r.id,r.user_id,r.agent_id,r.vault_item_id,r.revision
 ), grants AS (
  UPDATE app.key_use_grants g SET revoked_at=changed FROM removed r
    WHERE g.organization_id=p_org AND g.request_id=r.id AND g.user_id=r.user_id
      AND g.revoked_at IS NULL AND g.consumed_at IS NULL RETURNING g.id,g.request_id
 )
 INSERT INTO app.key_use_events(organization_id,user_id,request_id,grant_id,agent_id,vault_item_id,revision,result)
 SELECT p_org,r.user_id,r.id,g.id,r.agent_id,r.vault_item_id,r.revision,'revoked'
 FROM removed r LEFT JOIN grants g ON g.request_id=r.id;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_use_bindings(uuid,text,uuid) FROM PUBLIC,ocw_app,ocw_auth;

CREATE OR REPLACE FUNCTION app.retire_member_authority() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE changed timestamptz:=clock_timestamp();
BEGIN
 IF OLD.role='admin' AND (TG_OP='DELETE' OR NEW.role<>'admin' OR NEW.deactivated_at IS NOT NULL) THEN
   UPDATE app.mcp_client_policies SET enabled=false,revision=revision+1,cutoff=greatest(cutoff,changed)
    WHERE organization_id=OLD.organization_id AND user_id=OLD.user_id AND enabled;
 END IF;
 IF TG_OP='UPDATE' AND OLD.deactivated_at IS NULL AND NEW.deactivated_at IS NOT NULL THEN
   PERFORM app.retire_use_bindings(OLD.organization_id,'member',OLD.user_id);
   UPDATE app.key_import_receipts SET status='cancelled'
    WHERE organization_id=OLD.organization_id AND user_id=OLD.user_id AND status='pending';
   DELETE FROM app.agent_vault_grants g USING app.vault_items v
    WHERE g.organization_id=OLD.organization_id AND v.organization_id=OLD.organization_id AND g.vault_item_id=v.id
     AND v.scope='personal' AND v.owner_user_id=OLD.user_id;
   UPDATE app.vault_items SET revision=revision+1
    WHERE organization_id=OLD.organization_id AND owner_user_id=OLD.user_id AND scope='personal';
   UPDATE app.mcp_subject_links SET revoked_at=changed,cutoff=greatest(cutoff,changed)
    WHERE organization_id=OLD.organization_id AND user_id=OLD.user_id AND revoked_at IS NULL;
   UPDATE app.mcp_user_consents SET revoked_at=changed,revision=revision+1
    WHERE organization_id=OLD.organization_id AND user_id=OLD.user_id AND revoked_at IS NULL;
   UPDATE app.approval_requests SET expires_at=least(expires_at,changed),result_code='review_changed'
    WHERE organization_id=OLD.organization_id AND requested_for_user_id=OLD.user_id AND kind='tool.call'
      AND status IN ('pending','approved') AND consumed_at IS NULL;
   UPDATE app.signin_private_holds SET state='closed',closed_at=changed
    WHERE organization_id=OLD.organization_id AND closed_at IS NULL AND (user_id=OLD.user_id OR
     profile_id IN (SELECT id FROM app.signin_profiles WHERE organization_id=OLD.organization_id AND user_id=OLD.user_id));
   UPDATE app.browser_contexts SET state='ended',end_reason='access_lost',closed_at=changed,paused_for=NULL,
      held_until=NULL,controller_user_id=NULL,lease_expires_at=NULL,lease_input=false,private_close_pending=true
    WHERE organization_id=OLD.organization_id AND closed_at IS NULL
      AND (controller_user_id=OLD.user_id OR requested_for_user_id=OLD.user_id)
      AND (paused_for='signin' OR private_generation IS NOT NULL OR controller_user_id=OLD.user_id);
 END IF;
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_member_authority() FROM PUBLIC,ocw_app,ocw_auth;
DROP TRIGGER IF EXISTS retire_member_authority ON app.org_members;
CREATE TRIGGER retire_member_authority BEFORE UPDATE OF role,deactivated_at OR DELETE ON app.org_members
 FOR EACH ROW EXECUTE FUNCTION app.retire_member_authority();

-- Cell hydration and model generation often run without a human app.user_id. A
-- boolean is all they need. Never grant access to the private receipt or links.
CREATE OR REPLACE FUNCTION app.transfer_untrusted(p_conversation uuid,p_message uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT EXISTS(SELECT FROM app.transfer_origins o
 WHERE o.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND o.conversation_id=p_conversation AND o.untrusted
   AND (o.message_id=p_message OR (p_message IS NULL AND o.kind='invite')))
$fn$;
REVOKE ALL ON FUNCTION app.transfer_untrusted(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.transfer_untrusted(uuid,uuid) TO ocw_app;

-- Only the named, unconsumed review may create its bounded, immutable projection.
-- The application obtains the two digests from this same canonical representation
-- after independently deciding the source, subject, role and every recipient.
REVOKE UPDATE ON app.file_share_reviews FROM ocw_app;
CREATE OR REPLACE FUNCTION app.share_review_digest(p_data jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT encode(sha256(convert_to(p_data::text,'UTF8')),'hex')
$fn$;
REVOKE ALL ON FUNCTION app.share_review_digest(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.share_review_digest(jsonb) TO ocw_app;

CREATE OR REPLACE FUNCTION app.commit_file_share(p_review uuid,p_proof text,p_selection jsonb,p_audience jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  issuer uuid:=app.delg_user(); actor_session text:=app.delg_live_session(); review app.file_share_reviews;
  kind text:=p_audience->>'kind'; subject uuid:=(p_audience->>'id')::uuid; rights text:=p_audience->>'role';
  folder_target uuid:=(p_selection->>'folderId')::uuid; folder_rev int:=(p_selection->>'generation')::integer;
  members jsonb:=p_audience->'members'; items jsonb:=p_selection->'items'; approved uuid; seen int;
  rev int; item record; instant timestamptz;
BEGIN
  IF issuer IS NULL OR actor_session IS NULL OR NOT app.lock_review_session() THEN RETURN NULL; END IF;
  rev:=app.share_epoch(true);
  SELECT * INTO review FROM app.file_share_reviews WHERE id=p_review AND organization_id=org
    AND owner_id=issuer AND session_id=actor_session AND scope='internal' FOR UPDATE;
  instant:=clock_timestamp();
  IF NOT FOUND OR review.consumed_at IS NOT NULL OR review.expires_at<=instant OR review.created_at>instant
     OR review.revision IS DISTINCT FROM rev OR review.commitment IS DISTINCT FROM p_proof
     OR review.selection_digest IS DISTINCT FROM app.share_review_digest(p_selection)
     OR review.audience_digest IS DISTINCT FROM app.share_review_digest(p_audience) THEN RETURN NULL; END IF;
  IF (kind IN ('person','team','channel') AND subject IS NOT NULL AND rights IN ('viewer','editor')
       AND jsonb_array_length(members) BETWEEN 1 AND 100 AND jsonb_array_length(items) BETWEEN 1 AND 100
       AND jsonb_array_length(items)*jsonb_array_length(members)<=2000
       AND (folder_target IS NOT NULL OR jsonb_array_length(items)=1)) IS NOT TRUE THEN RETURN NULL; END IF;
  IF folder_target IS NOT NULL AND NOT EXISTS(SELECT FROM app.saved_folders f WHERE f.organization_id=org AND f.id=folder_target
       AND f.owner_id=issuer AND f.generation=folder_rev AND f.retired_at IS NULL) THEN RETURN NULL; END IF;
  SELECT count(DISTINCT m.id) INTO seen FROM jsonb_to_recordset(members) m(id uuid,stamp text)
    JOIN app.org_members o ON o.organization_id=org AND o.user_id=m.id AND o.deactivated_at IS NULL
    WHERE m.id<>issuer AND m.stamp ~ '^[0-9a-f]{64}$'
      AND ((kind='person' AND m.id=subject)
        OR (kind='team' AND EXISTS(SELECT FROM app.unit_memberships um JOIN app.org_units u
          ON u.organization_id=org AND u.id=um.unit_id AND u.kind='team'
          WHERE um.organization_id=org AND um.unit_id=subject AND um.user_id=m.id))
        OR (kind='channel' AND EXISTS(SELECT FROM app.conversations c WHERE c.organization_id=org AND c.id=subject
          AND c.kind='channel' AND c.archived_at IS NULL AND (c.visibility='public' OR EXISTS(
           SELECT FROM app.conversation_members cm WHERE cm.organization_id=org AND cm.conversation_id=subject
              AND cm.member_kind='user' AND cm.member_id=m.id)))));
  IF seen<>jsonb_array_length(members) THEN RETURN NULL; END IF;
  FOR item IN SELECT * FROM jsonb_to_recordset(items)
    x(root text,id uuid,version int,digest text,ancestry uuid[],relative text,scope uuid,conversation uuid,upload uuid)
  LOOP
    IF item.root='saved' THEN
      IF NOT EXISTS(SELECT FROM app.saved_files s JOIN app.saved_file_provenance h ON h.organization_id=org
        AND h.saved_file_id=s.id AND h.owner_id=issuer AND h.version=s.version AND h.digest=s.sha256
        WHERE s.organization_id=org AND s.owner_user_id=issuer AND s.id=item.id
          AND s.version=item.version AND s.sha256=item.digest AND h.author_id=issuer
          AND ((h.trusted AND NOT h.inherited AND h.editor_id=issuer AND h.origin IN ('authored','edit','restore')
                 AND item.upload IS NULL) OR (rights='viewer' AND h.origin='upload' AND h.inherited AND NOT h.trusted
                 AND s.version=1 AND h.source_id=item.upload AND h.source_digest=s.sha256))
          AND (folder_target IS NULL OR (folder_target=ANY(item.ancestry) AND EXISTS(SELECT FROM app.saved_folders f
            WHERE f.organization_id=org AND f.id=folder_target AND f.owner_id=issuer AND f.retired_at IS NULL
               AND s.folder=f.path||item.relative)))) THEN RETURN NULL; END IF;
    ELSIF folder_target IS NOT NULL OR rights='editor' THEN RETURN NULL;
    ELSIF item.root='attachment' THEN
      IF NOT EXISTS(SELECT FROM app.attachments a JOIN app.messages m ON m.organization_id=org AND m.id=a.message_id
         AND m.conversation_id=a.conversation_id AND m.author_kind='user' AND m.author_id=issuer AND m.deleted_at IS NULL
         WHERE a.organization_id=org AND a.id=item.id AND a.uploader_id=issuer AND a.conversation_id=item.conversation
           AND a.deleted_at IS NULL AND a.status='ready' AND a.sha256=item.digest AND item.version=1) THEN RETURN NULL; END IF;
    ELSIF item.root='memory' THEN
      IF NOT EXISTS(SELECT FROM app.memory_files f WHERE f.organization_id=org AND f.id=item.id
         AND f.scope_id=item.scope AND f.version=item.version AND f.personal_owner_user_id IS NULL
         AND f.deleted_at IS NULL AND NOT f.outside_content) THEN RETURN NULL; END IF;
    ELSE RETURN NULL; END IF;
  END LOOP;
  UPDATE app.file_share_reviews SET consumed_at=clock_timestamp() WHERE organization_id=org AND id=review.id
     AND consumed_at IS NULL AND expires_at>clock_timestamp();
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO app.file_share_grants(organization_id,owner_id,review_id,subject_kind,person_id,team_id,channel_id,role,folder_id,folder_generation)
    VALUES(org,issuer,p_review,kind,CASE WHEN kind='person' THEN subject END,CASE WHEN kind='team' THEN subject END,
      CASE WHEN kind='channel' THEN subject END,rights,folder_target,folder_rev) RETURNING id INTO approved;
  INSERT INTO app.file_share_members(organization_id,grant_id,reader_id,membership_digest)
    SELECT org,approved,m.id,m.stamp FROM jsonb_to_recordset(members) m(id uuid,stamp text);
  INSERT INTO app.file_share_items(organization_id,grant_id,owner_id,root,saved_file_id,memory_file_id,memory_scope_id,
     attachment_id,conversation_id,source_digest,ancestry,version,relative_folder)
    SELECT org,approved,issuer,x.root,CASE WHEN x.root='saved' THEN x.id END,CASE WHEN x.root='memory' THEN x.id END,
       x.scope,CASE WHEN x.root='attachment' THEN x.id END,x.conversation,x.digest,x.ancestry,x.version,x.relative
      FROM jsonb_to_recordset(items) x(root text,id uuid,version int,digest text,ancestry uuid[],relative text,scope uuid,conversation uuid);
  INSERT INTO app.file_share_edges(organization_id,grant_id,item_id,reader_id)
    SELECT org,approved,i.id,m.reader_id FROM app.file_share_items i JOIN app.file_share_members m
     ON m.organization_id=org AND m.grant_id=approved WHERE i.organization_id=org AND i.grant_id=approved;
  PERFORM app.bump_share_epoch(org);
  RETURN approved;
END
$fn$;
REVOKE ALL ON FUNCTION app.commit_file_share(uuid,text,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.commit_file_share(uuid,text,jsonb,jsonb) TO ocw_app;

CREATE OR REPLACE FUNCTION app.reduce_file_share(p_grant uuid,p_revision integer,p_narrow boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  issuer uuid:=app.delg_user(); path app.file_share_grants; instant timestamptz:=clock_timestamp();
BEGIN
  IF issuer IS NULL OR NOT app.lock_review_session() OR p_narrow IS NULL THEN RETURN NULL; END IF;
  PERFORM app.share_epoch(true);
  SELECT * INTO path FROM app.file_share_grants WHERE organization_id=org AND id=p_grant AND owner_id=issuer FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF path.revoked_at IS NOT NULL AND NOT p_narrow THEN RETURN path.revision; END IF;
  IF path.revoked_at IS NOT NULL OR path.revision IS DISTINCT FROM p_revision
    OR (p_narrow AND path.role<>'editor') THEN RETURN 0; END IF;
  UPDATE app.file_share_grants SET revision=revision+1,role=CASE WHEN p_narrow THEN 'viewer' ELSE role END,
    revoked_at=CASE WHEN NOT p_narrow THEN instant END WHERE organization_id=org AND id=path.id;
  IF NOT p_narrow THEN
    UPDATE app.file_share_members SET removed_at=instant WHERE organization_id=org AND grant_id=path.id AND removed_at IS NULL;
  END IF;
  UPDATE app.file_share_items SET generation=generation+1, retired_at=CASE WHEN NOT p_narrow THEN instant END,
     indexed_at=NULL,index_model=NULL WHERE organization_id=org AND grant_id=path.id AND retired_at IS NULL;
  PERFORM app.bump_share_epoch(org);
  RETURN path.revision+1;
END
$fn$;
REVOKE ALL ON FUNCTION app.reduce_file_share(uuid,integer,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reduce_file_share(uuid,integer,boolean) TO ocw_app;
-- Mutations can originate in several domain services. Stage only affected user IDs
-- locally to this transaction. The realtime writer drains them into ordinary durable
-- user streams, with a fresh opaque revision. Rollback discards the list and its events.
CREATE OR REPLACE FUNCTION app.queue_share_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  affected jsonb:=coalesce(nullif(current_setting('app.share_changes',true),'')::jsonb,'{}'::jsonb);
  updated jsonb; issuer uuid;
BEGIN
  IF org IS NULL THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME='file_share_edges' THEN
    IF NEW.organization_id<>org THEN RETURN NULL; END IF;
    SELECT owner_id INTO issuer FROM app.file_share_grants WHERE id=NEW.grant_id AND organization_id=org;
    updated:=jsonb_build_object(NEW.reader_id::text,true);
    IF issuer IS NOT NULL THEN updated:=updated||jsonb_build_object(issuer::text,true); END IF;
  ELSE
    IF NEW.organization_id<>org OR NEW.retired_at IS NOT NULL THEN RETURN NULL; END IF;
    SELECT jsonb_object_agg(reader_id::text,true) INTO updated FROM app.file_share_edges
       WHERE organization_id=org AND item_id=NEW.id AND removed_at IS NULL;
    updated:=coalesce(updated,'{}'::jsonb)||jsonb_build_object(NEW.owner_id::text,true);
  END IF;
  IF NOT affected @> updated THEN PERFORM set_config('app.share_changes',(affected||updated)::text,true); END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.queue_share_change() FROM PUBLIC,ocw_app;
CREATE OR REPLACE TRIGGER share_edge_changed AFTER INSERT OR UPDATE OF removed_at ON app.file_share_edges
 FOR EACH ROW EXECUTE FUNCTION app.queue_share_change();
CREATE OR REPLACE TRIGGER share_revision_changed AFTER UPDATE OF version,generation ON app.file_share_items
 FOR EACH ROW WHEN ((OLD.version,OLD.generation) IS DISTINCT FROM (NEW.version,NEW.generation))
 EXECUTE FUNCTION app.queue_share_change();
-- Shared frames are cookie-free. The signed projection also stops on session replacement.
CREATE OR REPLACE FUNCTION app.share_frame_session(p_digest text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT EXISTS(SELECT FROM auth.session s WHERE s.user_id=app.delg_user()
    AND s.active_organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    AND s.expires_at>clock_timestamp() AND encode(sha256(convert_to(s.id::text,'UTF8')),'hex')=p_digest)
$fn$;
REVOKE ALL ON FUNCTION app.share_frame_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.share_frame_session(text) TO ocw_app;

-- A cleanup lease identifies a single immutable write key. Never delete a committed
-- attempt, including after a commit whose acknowledgement was lost.
CREATE OR REPLACE FUNCTION app.due_share_edits()
RETURNS TABLE(organization_id uuid,id uuid) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT x.organization_id,x.id FROM app.file_share_edits x
 WHERE nullif(current_setting('app.organization_id',true),'') IS NULL
   AND nullif(current_setting('app.user_id',true),'') IS NULL AND x.committed_at IS NULL AND x.deleted_at IS NULL
   AND x.expires_at<=clock_timestamp() ORDER BY x.expires_at,x.id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.due_share_edits() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_share_edits() TO ocw_app;

CREATE OR REPLACE FUNCTION app.discard_share_edit(p_id uuid,p_abandon boolean)
RETURNS TABLE(owner_id uuid,saved_file_id uuid,expected_version integer)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 UPDATE app.file_share_edits AS x SET deleted_at=clock_timestamp()
   WHERE x.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND nullif(current_setting('app.user_id',true),'') IS NULL AND x.id=p_id
     AND x.committed_at IS NULL AND (p_abandon OR (x.deleted_at IS NULL AND x.expires_at<=clock_timestamp()))
 RETURNING x.owner_id,x.saved_file_id,x.expected_version
$fn$;
REVOKE ALL ON FUNCTION app.discard_share_edit(uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.discard_share_edit(uuid,boolean) TO ocw_app;

CREATE OR REPLACE FUNCTION app.can_fit_shared_edit(p_item uuid,p_bytes bigint,p_limit bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT EXISTS(
   SELECT FROM app.shared_file_candidates(p_item,NULL,1) c
    WHERE c.item_id=p_item AND c.role='editor' AND c.root='saved' AND p_bytes BETWEEN 0 AND 1048576
     AND p_bytes+(SELECT coalesce(sum(s.size_bytes),0) FROM app.saved_files s
         WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.owner_user_id=c.issuer_id)
       +(SELECT coalesce(sum(r.bytes),0) FROM app.saved_file_revisions r
         WHERE r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND r.owner_user_id=c.issuer_id)
       <=least(p_limit,1073741824)
 )
$fn$;
REVOKE ALL ON FUNCTION app.can_fit_shared_edit(uuid,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_fit_shared_edit(uuid,bigint,bigint) TO ocw_app;


-- Offline retirement returns no binding material. Recovery sees only exact
-- version matches and the sweep sees only expired or inactive owner pointers.
CREATE OR REPLACE FUNCTION app.native_retirement_owner(
  p_id uuid, p_generation uuid, p_revision integer, p_digest text
) RETURNS TABLE(organization_id uuid, user_id uuid, installation_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT i.organization_id,i.owner_user_id,i.id FROM app.native_installations i
  WHERE i.id=p_id AND i.generation=p_generation AND i.revision=p_revision
    AND i.retire_digest=p_digest AND i.retire_until>now() AND i.revoked_at IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.native_retirement_owner(uuid,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.native_retirement_owner(uuid,uuid,integer,text) TO ocw_app;

-- Recovery returns a bounded set of expired IDs. The app role verifies
-- the owner, deadline and state under the original tenant row lock.
CREATE OR REPLACE FUNCTION app.expired_native_deliveries(p_limit integer)
RETURNS TABLE(organization_id uuid,user_id uuid,delivery_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT d.organization_id,d.owner_user_id,d.id FROM app.native_deliveries d
 WHERE d.state IN ('sending','queued') AND d.expires_at<=now()
 ORDER BY d.expires_at,d.id LIMIT least(128,greatest(0,p_limit))
$fn$;
REVOKE ALL ON FUNCTION app.expired_native_deliveries(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.expired_native_deliveries(integer) TO ocw_app;

CREATE OR REPLACE FUNCTION app.inactive_native_installations(p_limit integer)
RETURNS TABLE(organization_id uuid,user_id uuid,installation_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT i.organization_id,i.owner_user_id,i.id FROM app.native_installations i
 WHERE i.revoked_at IS NULL AND (i.expires_at<=now()
   OR NOT EXISTS (SELECT FROM auth.session s WHERE s.id::text=i.login_id AND s.user_id=i.owner_user_id
     AND s.active_organization_id=i.organization_id AND s.expires_at>now())
   OR NOT EXISTS (SELECT FROM app.org_members m WHERE m.organization_id=i.organization_id
     AND m.user_id=i.owner_user_id AND m.deactivated_at IS NULL))
 ORDER BY i.expires_at,i.id LIMIT least(128,greatest(0,p_limit))
$fn$;
REVOKE ALL ON FUNCTION app.inactive_native_installations(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.inactive_native_installations(integer) TO ocw_app;


-- Only the central notice writer can supply a committed source row. An
-- approval's own waiting notice and its legacy web transport stay separate.
-- A producer may run without a user or as a different member. Expose only
-- new delivery IDs, never an installation handle or its sealed material.
CREATE OR REPLACE FUNCTION app.queue_native_alerts(p_user uuid,p_notice uuid)
RETURNS TABLE(delivery_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
 INSERT INTO app.native_deliveries AS a
  (organization_id,owner_user_id,installation_id,revision,notice_id,event_key,expires_at)
 SELECT n.organization_id,n.user_id,d.id,d.revision,n.id,'notice:'||n.id::text||':'||d.revision::text,
   least(d.expires_at,n.created_at+interval '15 minutes',o.starts_at)
 FROM app.notices n JOIN app.native_installations d
   ON (d.organization_id,d.owner_user_id)=(n.organization_id,n.user_id)
 JOIN app.org_members m ON (m.organization_id,m.user_id)=(n.organization_id,n.user_id)
 LEFT JOIN app.meeting_occurrences o ON n.kind='meeting.due' AND n.link_kind='meeting'
   AND (o.organization_id,o.owner_user_id,o.id)=(n.organization_id,n.user_id,n.link_ref_id)
 WHERE n.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND n.id=p_notice AND n.user_id=p_user AND n.state='open' AND NOT n.silent
   AND (n.kind<>'meeting.due' OR (o.notify_at<=now() AND now()<o.starts_at AND NOT o.cancelled))
   AND n.created_at>now()-interval '15 minutes' AND m.deactivated_at IS NULL
   AND d.revoked_at IS NULL AND d.expires_at>now() AND d.consented_at<=n.created_at
   AND EXISTS (SELECT FROM auth.session s WHERE s.id::text=d.login_id AND s.user_id=d.owner_user_id
     AND s.active_organization_id=d.organization_id AND s.expires_at>now())
 ON CONFLICT (installation_id,event_key) DO NOTHING RETURNING a.id
$fn$;
REVOKE ALL ON FUNCTION app.queue_native_alerts(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.queue_native_alerts(uuid,uuid) TO ocw_app;

-- The public revocation seam re-reads the retired resource. No caller-supplied
-- owner, organization or capability may substitute for that checked row.
CREATE OR REPLACE FUNCTION app.invalidate_use_bindings(p_kind text,p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
BEGIN
 IF org IS NULL OR p_id IS NULL THEN RETURN; END IF;
 IF p_kind='agent' AND EXISTS(SELECT FROM app.agents WHERE organization_id=org AND id=p_id AND deleted_at IS NOT NULL) THEN
   PERFORM app.retire_use_bindings(org,'agent',p_id);
   DELETE FROM app.agent_vault_grants WHERE organization_id=org AND agent_id=p_id;
   UPDATE app.work_sessions SET mcp_generation=NULL
     WHERE organization_id=org AND started_by_agent_id=p_id AND mcp_generation IS NOT NULL;
   UPDATE app.approval_requests SET expires_at=least(expires_at,clock_timestamp()),result_code='review_changed'
     WHERE organization_id=org AND requested_by_agent_id=p_id AND kind='tool.call'
       AND status IN ('pending','approved') AND consumed_at IS NULL;
 ELSIF p_kind='device' AND EXISTS(SELECT FROM app.devices WHERE organization_id=org AND id=p_id AND revoked_at IS NOT NULL) THEN
   UPDATE app.work_sessions SET mcp_generation=NULL
     WHERE organization_id=org AND device_id=p_id AND mcp_generation IS NOT NULL;
 END IF;
END
$fn$;
REVOKE ALL ON FUNCTION app.invalidate_use_bindings(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.invalidate_use_bindings(text,uuid) TO ocw_app;

-- Both ordinary and research tasks use the existing terminal transition. Any
-- helper request follows the trusted parent event even if the cell is offline.
CREATE OR REPLACE FUNCTION app.retire_stopped_use() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE child uuid;
BEGIN
 IF TG_TABLE_NAME='bot_tasks' THEN
   PERFORM app.retire_use_bindings(OLD.organization_id,'task',OLD.id);
 ELSIF TG_TABLE_NAME='agent_turns' THEN
   PERFORM app.retire_use_bindings(OLD.organization_id,'turn',OLD.event_id);
   FOR child IN SELECT event_id FROM app.approval_subagent_turns WHERE organization_id=OLD.organization_id
      AND parent_event_id=OLD.event_id ORDER BY event_id
   LOOP
    PERFORM app.retire_use_bindings(OLD.organization_id,'turn',child);
   END LOOP;
 END IF;
 RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_stopped_use() FROM PUBLIC,ocw_app,ocw_auth;
DROP TRIGGER IF EXISTS retire_task_use ON app.bot_tasks;
CREATE TRIGGER retire_task_use AFTER UPDATE OF status ON app.bot_tasks
 FOR EACH ROW WHEN(OLD.status IN ('running','waiting') AND NEW.status NOT IN ('running','waiting'))
 EXECUTE FUNCTION app.retire_stopped_use();
DROP TRIGGER IF EXISTS retire_turn_use ON app.agent_turns;
CREATE TRIGGER retire_turn_use AFTER UPDATE OF stopped_at ON app.agent_turns
 FOR EACH ROW WHEN(OLD.stopped_at IS NULL AND NEW.stopped_at IS NOT NULL)
 EXECUTE FUNCTION app.retire_stopped_use();

-- A repair sweep discovers only IDs. Encryption keys, storage handles, subjects and
-- reader coordinates never enter a job. A version replacement invalidates the item
-- and its index synchronously through share_item_index above.
CREATE OR REPLACE FUNCTION app.pending_shared_index(p_model text)
RETURNS TABLE(organization_id uuid,item_id uuid,generation integer,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT i.organization_id,i.id,i.generation,i.version FROM app.file_share_items i
  JOIN app.file_share_grants g ON g.organization_id=i.organization_id AND g.id=i.grant_id AND g.revoked_at IS NULL
  JOIN app.org_members m ON m.organization_id=i.organization_id AND m.user_id=i.owner_id AND m.deactivated_at IS NULL
 WHERE nullif(current_setting('app.organization_id',true),'') IS NULL
   AND nullif(current_setting('app.user_id',true),'') IS NULL
   AND i.retired_at IS NULL AND (i.indexed_at IS NULL OR (p_model<>'' AND i.index_model<>':excluded' AND i.index_model IS DISTINCT FROM p_model))
   AND EXISTS(SELECT FROM app.file_share_edges e WHERE e.organization_id=i.organization_id AND e.item_id=i.id AND e.removed_at IS NULL)
 ORDER BY i.indexed_at NULLS FIRST,i.created_at,i.id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.pending_shared_index(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pending_shared_index(text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.shared_index_readers(p_item uuid,p_gen integer,p_version integer)
RETURNS TABLE(reader_id uuid,index_model text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT e.reader_id,i.index_model FROM app.file_share_items i
   JOIN app.file_share_edges e ON e.organization_id=i.organization_id AND e.item_id=i.id AND e.removed_at IS NULL
   JOIN app.org_members m ON m.organization_id=i.organization_id AND m.user_id=e.reader_id AND m.deactivated_at IS NULL
 WHERE nullif(current_setting('app.user_id',true),'') IS NULL
   AND i.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND i.id=p_item AND i.generation=p_gen AND i.version=p_version AND i.retired_at IS NULL
 ORDER BY e.reader_id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.shared_index_readers(uuid,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.shared_index_readers(uuid,integer,integer) TO ocw_app;

CREATE OR REPLACE FUNCTION app.changed_share_items(p_grant uuid,p_edit uuid)
RETURNS TABLE(item_id uuid,generation integer,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT i.id,i.generation,i.version FROM app.file_share_items i
 WHERE i.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND i.retired_at IS NULL AND i.indexed_at IS NULL
   AND ((i.owner_id=app.delg_user() AND i.grant_id=p_grant)
   OR EXISTS(SELECT FROM app.file_share_edits e WHERE e.organization_id=i.organization_id AND e.id=p_edit
        AND e.editor_id=app.delg_user() AND e.committed_at IS NOT NULL AND e.saved_file_id=i.saved_file_id
        AND i.version=e.expected_version+1 AND e.digest=i.source_digest))
 ORDER BY i.id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.changed_share_items(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.changed_share_items(uuid,uuid) TO ocw_app;

-- Publish only under an active, independently resolved reader, after all asynchronous
-- extraction and inference. A late worker cannot replace a newer model or resurrect a
-- retired version. An unavailable model still permits a bounded lexical projection.
CREATE OR REPLACE FUNCTION app.store_shared_index(p_item uuid,p_gen int,p_version int,p_digest text,
 p_expected_model text,p_model text,p_body text,p_chunks jsonb)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; doc uuid;
BEGIN
 IF app.delg_user() IS NULL OR nullif(current_setting('app.session_id',true),'') IS NOT NULL
    OR length(p_model) NOT BETWEEN 1 AND 200 OR jsonb_array_length(p_chunks)>256
    OR (p_body IS NULL AND p_model<>':excluded') OR length(p_body)>64000 THEN RETURN false; END IF;
 PERFORM app.share_epoch(true);
 PERFORM 1 FROM app.file_share_items i WHERE i.organization_id=org AND i.id=p_item
    AND i.generation=p_gen AND i.version=p_version AND i.retired_at IS NULL AND i.source_digest=p_digest
    AND i.index_model IS NOT DISTINCT FROM p_expected_model FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT FROM app.shared_file_candidates(p_item,NULL,1) c
       WHERE c.generation=p_gen AND c.version=p_version AND c.source_digest=p_digest) THEN RETURN false; END IF;
 DELETE FROM app.file_share_documents WHERE organization_id=org AND item_id=p_item;
 IF p_body IS NOT NULL THEN
   INSERT INTO app.file_share_documents(organization_id,item_id,generation,version,model_id,body)
     VALUES(org,p_item,p_gen,p_version,p_model,p_body) RETURNING id INTO doc;
   INSERT INTO app.file_share_chunks(organization_id,item_id,document_id,generation,version,model_id,chunk_no,text,embedding)
     SELECT org,p_item,doc,p_gen,p_version,p_model,t.n-1,t.value->>'text',(t.value->>'embedding')::public.halfvec(1024)
       FROM jsonb_array_elements(p_chunks) WITH ORDINALITY AS t(value,n);
 END IF;
 UPDATE app.file_share_items SET indexed_at=clock_timestamp(),index_model=p_model WHERE organization_id=org AND id=p_item;
 RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION app.store_shared_index(uuid,int,int,text,text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.store_shared_index(uuid,int,int,text,text,text,text,jsonb) TO ocw_app;

-- Join the caller's exact, already authorized projection versions to live edges
-- before materializing terms or vectors. No private owner documents participate.
CREATE OR REPLACE FUNCTION app.shared_search_documents(p_refs jsonb)
RETURNS TABLE(item_id uuid,document_id uuid,generation int,version int,body text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT d.item_id,d.id,d.generation,d.version,d.body
 FROM jsonb_to_recordset(p_refs) x(id uuid,generation int,version int)
 CROSS JOIN LATERAL app.shared_file_candidates(x.id,NULL,1) c
 JOIN app.file_share_documents d ON d.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    AND d.item_id=c.item_id AND d.generation=c.generation AND d.version=c.version
 WHERE x.id=c.item_id AND x.generation=c.generation AND x.version=c.version
$fn$;
REVOKE ALL ON FUNCTION app.shared_search_documents(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.shared_search_documents(jsonb) TO ocw_app;

CREATE OR REPLACE FUNCTION app.shared_search_chunks(p_refs jsonb,p_model text)
RETURNS TABLE(item_id uuid,document_id uuid,generation int,version int,chunk_no int,text text,embedding public.halfvec)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT c.item_id,c.document_id,c.generation,c.version,c.chunk_no,c.text,c.embedding
 FROM app.shared_search_documents(p_refs) d JOIN app.file_share_chunks c
    ON c.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND c.document_id=d.document_id AND c.item_id=d.item_id AND c.version=d.version AND c.generation=d.generation
 WHERE c.model_id=p_model
$fn$;
REVOKE ALL ON FUNCTION app.shared_search_chunks(jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.shared_search_chunks(jsonb,text) TO ocw_app;

-- ADR-0074. A public URL never confers the owner session. The operator site is part
-- of the policy epoch, the one-use receipt and the independent visitor lookup.
REVOKE INSERT, UPDATE ON app.public_file_policies FROM ocw_app;
CREATE OR REPLACE FUNCTION app.public_file_policy(p_site text)
RETURNS TABLE(revision int,enabled boolean,max_hours int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT coalesce(p.revision,1),coalesce(p.enabled AND p.site_digest=p_site,false),coalesce(p.max_hours,24)
 FROM (SELECT nullif(current_setting('app.organization_id',true),'')::uuid AS org) a
 LEFT JOIN app.public_file_policies p ON p.organization_id=a.org
 WHERE app.delg_live_session() IS NOT NULL
$fn$;
REVOKE ALL ON FUNCTION app.public_file_policy(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.public_file_policy(text) TO ocw_app;

-- Owners learn only that their own active value needs a new decision.
CREATE OR REPLACE FUNCTION app.public_file_retired()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE audience jsonb:=coalesce(nullif(current_setting('app.share_changes',true),'')::jsonb,'{}'::jsonb);
BEGIN
 IF NEW.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid THEN
   PERFORM set_config('app.share_changes',(audience||jsonb_build_object(NEW.owner_id::text,true))::text,true);
 END IF;
 RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.public_file_retired() FROM PUBLIC,ocw_app;
CREATE OR REPLACE TRIGGER public_file_retired AFTER UPDATE OF revoked_at ON app.public_file_links
 FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION app.public_file_retired();

CREATE OR REPLACE FUNCTION app.retire_public_folder()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 UPDATE app.public_file_links SET revoked_at=clock_timestamp()
 WHERE organization_id=OLD.organization_id AND owner_id=OLD.owner_id AND folder_id=OLD.id AND revoked_at IS NULL;
 RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_public_folder() FROM PUBLIC,ocw_app;
CREATE OR REPLACE TRIGGER public_folder_changed AFTER UPDATE OF generation,retired_at ON app.saved_folders
 FOR EACH ROW WHEN ((OLD.generation,OLD.retired_at) IS DISTINCT FROM (NEW.generation,NEW.retired_at))
 EXECUTE FUNCTION app.retire_public_folder();

CREATE OR REPLACE FUNCTION app.set_public_file_policy(p_rev int,p_on boolean,p_hours int,p_site text)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
 actor uuid:=app.delg_user(); prior int;
BEGIN
 IF actor IS NULL OR NOT app.lock_review_session() OR NOT app.delg_controller('rule.manage')
    OR p_on IS NULL OR p_hours IS NULL OR p_hours NOT BETWEEN 1 AND 168
    OR (p_on AND (p_site IS NULL OR p_site !~ '^[0-9a-f]{64}$')) THEN RETURN NULL; END IF;
 PERFORM app.share_epoch(true);
 SELECT revision INTO prior FROM app.public_file_policies WHERE organization_id=org FOR UPDATE;
 IF coalesce(prior,1) IS DISTINCT FROM p_rev THEN RETURN NULL; END IF;
 INSERT INTO app.public_file_policies(organization_id,enabled,site_digest,revision,max_hours,updated_at,updated_by)
 VALUES(org,p_on,CASE WHEN p_on THEN p_site END,p_rev+1,p_hours,clock_timestamp(),actor)
 ON CONFLICT(organization_id) DO UPDATE SET enabled=excluded.enabled,site_digest=excluded.site_digest,
   max_hours=excluded.max_hours,revision=excluded.revision,updated_by=actor,updated_at=excluded.updated_at;
 UPDATE app.public_file_links SET revoked_at=clock_timestamp() WHERE organization_id=org AND revoked_at IS NULL;
 RETURN p_rev+1;
END
$fn$;
REVOKE ALL ON FUNCTION app.set_public_file_policy(int,boolean,int,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.set_public_file_policy(int,boolean,int,text) TO ocw_app;

-- This function is private to the two independently constrained operations below.
-- Recompute the binding from the exact saved rows and their append-only evidence.
CREATE OR REPLACE FUNCTION app.public_set_facts(p_org uuid,p_owner uuid,p_folder uuid,p_ids uuid[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('folderId',p_folder,'generation',max(f.generation),
     'items',jsonb_agg(jsonb_build_object('id',s.id,'version',s.version,'digest',s.sha256,
                        'bytes',s.size_bytes,'stamp',s.xmin::text) ORDER BY s.id))
 FROM app.saved_files s JOIN app.saved_file_provenance h ON h.organization_id=p_org AND h.saved_file_id=s.id
   AND h.owner_id=p_owner AND h.digest=s.sha256 AND h.version=s.version
 LEFT JOIN app.saved_folders f ON f.organization_id=p_org AND f.id=p_folder AND f.owner_id=p_owner
   AND f.retired_at IS NULL AND starts_with(s.folder,f.path)
 WHERE s.organization_id=p_org AND s.owner_user_id=p_owner AND s.id=ANY(p_ids)
   AND (p_folder IS NULL OR f.id IS NOT NULL) AND h.trusted AND NOT h.inherited
   AND h.author_id=p_owner AND h.editor_id=p_owner AND h.origin IN ('authored','edit','restore')
 HAVING count(*)=cardinality(p_ids) AND count(*) BETWEEN 1 AND 25 AND sum(s.size_bytes)<=104857600
   AND (p_folder IS NOT NULL OR count(*)=1)
$fn$;
REVOKE ALL ON FUNCTION app.public_set_facts(uuid,uuid,uuid,uuid[]) FROM PUBLIC,ocw_app;

CREATE OR REPLACE FUNCTION app.issue_public_file(p_review uuid,p_proof text,p_selection jsonb,p_rev int,
  p_hours int,p_site text,p_link uuid,p_digest text)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
 actor uuid:=app.delg_user(); cookie text:=app.delg_live_session(); receipt app.file_share_reviews;
 f_id uuid:=(p_selection->>'folderId')::uuid; gen int:=(p_selection->>'generation')::int;
 ids uuid[]; amount bigint; cutoff timestamptz; instant timestamptz; epoch int;
BEGIN
 IF actor IS NULL OR cookie IS NULL OR NOT app.lock_review_session() OR p_digest IS NULL
    OR p_digest !~ '^[0-9a-f]{64}$' OR p_link IS NULL THEN RETURN NULL; END IF;
 epoch:=app.share_epoch(true);
 SELECT * INTO receipt FROM app.file_share_reviews WHERE organization_id=org AND owner_id=actor AND id=p_review
   AND session_id=cookie AND scope='public' FOR UPDATE;
 instant:=clock_timestamp();
 IF NOT FOUND OR receipt.consumed_at IS NOT NULL OR receipt.revision<>epoch
    OR receipt.created_at>instant OR receipt.expires_at<=instant OR receipt.commitment IS DISTINCT FROM p_proof
    OR receipt.selection_digest IS DISTINCT FROM app.share_review_digest(p_selection)
    OR receipt.audience_digest IS DISTINCT FROM app.share_review_digest(jsonb_build_object(
       'revision',p_rev,'hours',p_hours,'site',p_site,'audience','anyone','scope','authored_saved')) THEN RETURN NULL; END IF;
 IF NOT EXISTS(SELECT FROM app.public_file_policies p WHERE p.organization_id=org AND p.enabled
       AND p.revision=p_rev AND p.site_digest=p_site AND p_hours BETWEEN 1 AND p.max_hours)
   OR jsonb_array_length(p_selection->'items') NOT BETWEEN 1 AND 25 THEN RETURN NULL; END IF;
 SELECT array_agg(id ORDER BY id),sum(bytes) INTO ids,amount FROM jsonb_to_recordset(p_selection->'items') x(id uuid,bytes bigint);
 IF app.public_set_facts(org,actor,f_id,ids) IS DISTINCT FROM p_selection OR amount IS NULL THEN RETURN NULL; END IF;
 IF (SELECT count(*) FROM app.public_file_links WHERE organization_id=org AND owner_id=actor
      AND created_at>instant-interval '1 hour')>=5 OR
    (SELECT count(*) FROM app.public_file_links WHERE organization_id=org AND owner_id=actor
      AND revoked_at IS NULL AND expires_at>instant)>=25 THEN RETURN 0; END IF;
 cutoff:=receipt.created_at+make_interval(hours=>p_hours);
 UPDATE app.file_share_reviews SET consumed_at=instant WHERE organization_id=org AND id=p_review;
 INSERT INTO app.public_file_links(id,organization_id,created_at,owner_id,review_id,policy_revision,folder_id,
    folder_generation,token_digest,set_digest,total_bytes,item_count,expires_at)
 VALUES(p_link,org,instant,actor,p_review,p_rev,f_id,gen,p_digest,receipt.selection_digest,amount,cardinality(ids),cutoff);
 INSERT INTO app.public_file_items(organization_id,link_id,owner_id,saved_file_id,version,generation,digest)
   SELECT org,p_link,actor,x.id,x.version,coalesce(gen,1),x.digest
   FROM jsonb_to_recordset(p_selection->'items') x(id uuid,version int,digest text);
 RETURN cardinality(ids);
END
$fn$;
REVOKE ALL ON FUNCTION app.issue_public_file(uuid,text,jsonb,int,int,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.issue_public_file(uuid,text,jsonb,int,int,text,uuid,text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.owner_public_files(p_site text,p_link uuid DEFAULT NULL)
RETURNS TABLE(link_id uuid,created_at timestamptz,expires_at timestamptz,state text,items int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT l.id,l.created_at,l.expires_at,CASE WHEN l.revoked_at IS NOT NULL THEN 'revoked'
     WHEN l.expires_at<=statement_timestamp() THEN 'expired'
     WHEN NOT coalesce(p.enabled AND l.policy_revision=p.revision AND p.site_digest=p_site,false) THEN 'changed'
     ELSE 'active' END,l.item_count
 FROM app.public_file_links l LEFT JOIN app.public_file_policies p ON p.organization_id=l.organization_id
 WHERE l.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND l.owner_id=app.delg_user() AND app.delg_live_session() IS NOT NULL AND (p_link IS NULL OR l.id=p_link)
 ORDER BY (l.revoked_at IS NULL AND l.expires_at>statement_timestamp()) DESC,l.created_at DESC,l.id LIMIT 125
$fn$;
REVOKE ALL ON FUNCTION app.owner_public_files(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.owner_public_files(text,uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.revoke_public_file(p_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; actor uuid:=app.delg_user();
BEGIN
 IF actor IS NULL OR NOT app.lock_review_session() THEN RETURN false; END IF;
 PERFORM app.share_epoch(true);
 UPDATE app.public_file_links SET revoked_at=coalesce(revoked_at,clock_timestamp())
 WHERE organization_id=org AND owner_id=actor AND id=p_id;
 RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.revoke_public_file(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.revoke_public_file(uuid) TO ocw_app;

-- Actual anonymous decisions are separate from the pre-tenant digest lookup.
-- No originating Saved ID, path or storage key in a listing. Even the narrow
-- download branch selects one key only for the requested opaque item.
CREATE OR REPLACE FUNCTION app.live_public_files(p_link uuid,p_digest text,p_site text,p_item uuid,p_stream uuid)
RETURNS TABLE(issuer uuid,handle uuid,label text,bytes bigint,digest text,object_key text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 WITH candidate AS MATERIALIZED (
   SELECT l.* FROM app.public_file_links l
   JOIN app.public_file_policies p ON p.organization_id=l.organization_id AND p.enabled
     AND p.site_digest=p_site AND p.revision=l.policy_revision
   JOIN app.org_members m ON m.organization_id=l.organization_id AND m.user_id=l.owner_id AND m.deactivated_at IS NULL
   WHERE nullif(current_setting('app.user_id',true),'') IS NULL
     AND nullif(current_setting('app.session_id',true),'') IS NULL
     AND l.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND l.id=p_link AND l.token_digest=p_digest AND l.revoked_at IS NULL AND l.expires_at>statement_timestamp()
     AND l.expires_at<=l.created_at+make_interval(hours=>p.max_hours)
     AND (p_stream IS NULL OR EXISTS(SELECT FROM app.public_file_streams z
        WHERE z.organization_id=l.organization_id AND z.link_id=l.id AND z.id=p_stream
         AND z.ended_at IS NULL AND z.expires_at>statement_timestamp()))
 ), checked AS MATERIALIZED (
   SELECT l.* FROM candidate l
   CROSS JOIN LATERAL (
     SELECT array_agg(i.saved_file_id ORDER BY i.saved_file_id) AS ids, sum(s.size_bytes) AS total
     FROM app.public_file_items i JOIN app.saved_files s ON s.organization_id=l.organization_id
       AND s.owner_user_id=l.owner_id AND s.id=i.saved_file_id AND s.version=i.version AND s.sha256=i.digest
     WHERE i.organization_id=l.organization_id AND i.owner_id=l.owner_id AND i.link_id=l.id
       AND i.generation=coalesce(l.folder_generation,1)
   ) frozen
   WHERE cardinality(frozen.ids)=l.item_count AND frozen.total=l.total_bytes
     AND app.share_review_digest(app.public_set_facts(l.organization_id,l.owner_id,l.folder_id,frozen.ids))=l.set_digest
 )
 SELECT l.owner_id,i.id,s.name,s.size_bytes,CASE WHEN p_item=i.id THEN i.digest END,
    CASE WHEN p_item=i.id AND p_stream IS NOT NULL THEN s.object_key END
 FROM checked l JOIN app.public_file_items i ON i.organization_id=l.organization_id AND i.link_id=l.id
   JOIN app.saved_files s ON s.organization_id=l.organization_id AND s.owner_user_id=l.owner_id AND s.id=i.saved_file_id
 WHERE p_item IS NULL OR i.id=p_item ORDER BY i.id
$fn$;
REVOKE ALL ON FUNCTION app.live_public_files(uuid,text,text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.live_public_files(uuid,text,text,uuid,uuid) TO ocw_app;

-- Reserve the complete declared length before the first object read. A cancelled
-- transfer releases its slot, but cannot be used to recover the UTC daily budget.
CREATE OR REPLACE FUNCTION app.open_public_stream(p_link uuid,p_digest text,p_site text,p_item uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  amount bigint; instant timestamptz; result uuid;
BEGIN
 IF p_item IS NULL THEN RETURN NULL; END IF;
 PERFORM 1 FROM app.public_file_links WHERE organization_id=org AND id=p_link AND token_digest=p_digest FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT bytes INTO amount FROM app.live_public_files(p_link,p_digest,p_site,p_item,NULL);
 IF NOT FOUND THEN RETURN NULL; END IF;
 instant:=clock_timestamp();
 IF (SELECT count(*) FROM app.public_file_streams WHERE organization_id=org AND link_id=p_link
     AND ended_at IS NULL AND expires_at>instant)>=2 OR
    (SELECT coalesce(sum(bytes),0) FROM app.public_file_streams WHERE organization_id=org AND link_id=p_link
     AND created_at>=date_trunc('day',instant,'UTC'))+amount>1073741824 THEN RETURN NULL; END IF;
 INSERT INTO app.public_file_streams(organization_id,link_id,created_at,bytes,expires_at)
   VALUES(org,p_link,instant,amount,instant+interval '5 minutes') RETURNING id INTO result;
 RETURN result;
END
$fn$;
REVOKE ALL ON FUNCTION app.open_public_stream(uuid,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.open_public_stream(uuid,text,text,uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.close_public_stream(p_link uuid,p_digest text,p_stream uuid)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 UPDATE app.public_file_streams s SET ended_at=clock_timestamp() FROM app.public_file_links l
 WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.link_id=p_link
   AND l.organization_id=s.organization_id AND l.id=p_link AND l.token_digest=p_digest
   AND s.id=p_stream AND s.ended_at IS NULL AND nullif(current_setting('app.user_id',true),'') IS NULL
$fn$;
REVOKE ALL ON FUNCTION app.close_public_stream(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.close_public_stream(uuid,text,uuid) TO ocw_app;

-- Each immutable intent is committed before PUT. A sequence cannot be retried
-- within one attempt, even if no object acknowledgement made it back.
CREATE OR REPLACE FUNCTION app.intend_export_part(
 p_job uuid,p_generation uuid,p_attempt uuid,p_lease uuid,p_no integer,p_bytes integer,p_digest text)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=app.delg_worker_org(); intent uuid; instant timestamptz; until_at timestamptz;
BEGIN
 IF p_no NOT BETWEEN 1 AND 128 OR p_bytes NOT BETWEEN 1 AND 4194304 OR p_digest!~'^[0-9a-f]{64}$'
    OR app.delg_export_owner(p_job,p_generation,p_attempt,p_lease,false) IS NULL THEN RETURN NULL; END IF;
 SELECT lease_until INTO until_at FROM app.personal_export_attempts WHERE organization_id=org AND id=p_attempt;
 instant:=clock_timestamp();
 IF until_at<=instant OR (SELECT count(*) FROM app.personal_export_parts p WHERE p.organization_id=org AND p.attempt_id=p_attempt)<>p_no-1
    OR EXISTS(SELECT FROM app.personal_export_parts p WHERE p.organization_id=org AND p.attempt_id=p_attempt AND p.written_at IS NULL)
    THEN RETURN NULL; END IF;
 INSERT INTO app.personal_export_parts(organization_id,export_id,generation_id,attempt_id,created_at,part_no,bytes,digest,write_until)
 VALUES(org,p_job,p_generation,p_attempt,instant,p_no,p_bytes,p_digest,least(until_at,instant+interval '1 minute'))
 ON CONFLICT DO NOTHING RETURNING id INTO intent;
 RETURN intent;
END
$fn$;
REVOKE ALL ON FUNCTION app.intend_export_part(uuid,uuid,uuid,uuid,integer,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.intend_export_part(uuid,uuid,uuid,uuid,integer,integer,text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.complete_export_part(
 p_job uuid,p_generation uuid,p_attempt uuid,p_lease uuid,p_part uuid,p_no integer,p_bytes integer,p_digest text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=app.delg_worker_org(); instant timestamptz;
BEGIN
 IF app.delg_export_owner(p_job,p_generation,p_attempt,p_lease,false) IS NULL THEN RETURN false; END IF;
 instant:=clock_timestamp();
 UPDATE app.personal_export_parts p SET written_at=instant
  WHERE p.organization_id=org AND p.export_id=p_job AND p.generation_id=p_generation AND p.attempt_id=p_attempt
    AND p.id=p_part AND p.part_no=p_no AND p.bytes=p_bytes AND p.digest=p_digest AND p.written_at IS NULL AND p.write_until>instant;
 RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.complete_export_part(uuid,uuid,uuid,uuid,uuid,integer,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.complete_export_part(uuid,uuid,uuid,uuid,uuid,integer,integer,text) TO ocw_app;

-- Admission reveals no counts or other identities. A second check under the
-- organization lock runs in the insert transaction, after object inspection.
CREATE OR REPLACE FUNCTION app.export_capacity()
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT app.delg_live_session() IS NOT NULL AND (SELECT count(*)<20 FROM app.personal_exports e
  WHERE e.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
   AND e.retired_at IS NULL AND coalesce(e.expires_at,e.deadline_at)>clock_timestamp())
$fn$;
REVOKE ALL ON FUNCTION app.export_capacity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.export_capacity() TO ocw_app;

-- Only a job claim can enter an owner-scoped reread. There is no worker
-- parameter for a user, a source, or an object path. Lock the parent first.
CREATE OR REPLACE FUNCTION app.export_lease_current(p_job uuid,p_generation uuid,p_attempt uuid,p_lease uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; actor uuid:=app.delg_user();
BEGIN
 IF actor IS NULL OR nullif(current_setting('app.session_id',true),'') IS NOT NULL THEN RETURN false; END IF;
 PERFORM FROM app.personal_exports e WHERE e.organization_id=org AND e.id=p_job AND e.generation_id=p_generation
   AND e.status='preparing' AND e.owner_id=actor AND e.retired_at IS NULL AND e.deadline_at>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM FROM app.personal_export_attempts a WHERE a.organization_id=org AND a.export_id=p_job AND a.generation_id=p_generation
   AND a.id=p_attempt AND a.lease_id=p_lease AND a.lease_until>clock_timestamp() AND a.finished_at IS NULL FOR UPDATE;
 RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.export_lease_current(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.export_lease_current(uuid,uuid,uuid,uuid) TO ocw_app;

CREATE OR REPLACE FUNCTION app.export_progress(p_job uuid,p_generation uuid,p_attempt uuid,p_lease uuid,p_checked integer)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT app.export_lease_current(p_job,p_generation,p_attempt,p_lease) THEN RETURN false; END IF;
 UPDATE app.personal_exports SET completed=p_checked WHERE id=p_job AND generation_id=p_generation
   AND organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND p_checked BETWEEN completed AND included;
 RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.export_progress(uuid,uuid,uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.export_progress(uuid,uuid,uuid,uuid,integer) TO ocw_app;

CREATE OR REPLACE FUNCTION app.publish_export(
 p_job uuid,p_generation uuid,p_attempt uuid,p_lease uuid,p_inventory text,p_parts uuid[],p_bytes bigint,p_digest text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; instant timestamptz; n integer:=cardinality(p_parts);
BEGIN
 IF n IS NULL OR n NOT BETWEEN 1 AND 128 OR array_position(p_parts,null) IS NOT NULL OR p_bytes IS NULL OR
    p_bytes NOT BETWEEN 1 AND 536870912 OR p_digest IS NULL OR p_digest!~'^[0-9a-f]{64}$' OR
    NOT app.export_lease_current(p_job,p_generation,p_attempt,p_lease) THEN RETURN false; END IF;
 IF NOT EXISTS (SELECT FROM app.personal_exports e WHERE e.organization_id=org AND e.id=p_job AND e.generation_id=p_generation
    AND e.selection_digest=p_inventory AND e.included=e.completed)
  OR NOT (SELECT count(*)=n AND sum(p.bytes)=p_bytes
      AND bool_and(p.written_at IS NOT NULL AND p.id IS NOT DISTINCT FROM p_parts[p.part_no] AND
           p.part_no BETWEEN 1 AND n AND (p.part_no=n OR p.bytes=4194304))
      FROM app.personal_export_parts p WHERE p.organization_id=org AND p.attempt_id=p_attempt
        AND p.export_id=p_job AND p.generation_id=p_generation)
  OR EXISTS (SELECT FROM app.personal_export_tombstones t WHERE t.organization_id=org AND t.attempt_id=p_attempt) THEN RETURN false; END IF;
 instant:=clock_timestamp();
 UPDATE app.personal_export_attempts SET finished_at=instant,result='published'
   WHERE organization_id=org AND id=p_attempt AND lease_id=p_lease AND finished_at IS NULL AND lease_until>instant;
 IF NOT FOUND THEN RETURN false; END IF;
 UPDATE app.personal_exports SET status='ready',ready_at=instant,expires_at=instant+interval '24 hours',
   bytes=p_bytes,archive_digest=p_digest,published_attempt_id=p_attempt
   WHERE organization_id=org AND id=p_job AND status='preparing' AND generation_id=p_generation
     AND retired_at IS NULL AND deadline_at>instant;
 IF NOT FOUND THEN RAISE EXCEPTION 'stale_export_publication'; END IF;
 RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION app.publish_export(uuid,uuid,uuid,uuid,text,uuid[],bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.publish_export(uuid,uuid,uuid,uuid,text,uuid[],bigint,text) TO ocw_app;

-- Retry only a classified, unpublished failure. A withdrawn attempt never
-- reuses its immutable parts, lease or position in the intent ledger.
CREATE OR REPLACE FUNCTION app.fail_export(p_job uuid,p_generation uuid,p_attempt uuid,p_lease uuid,p_reason text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=app.delg_worker_org(); instant timestamptz;
BEGIN
 IF p_reason IS NULL OR p_reason NOT IN ('retryable','changed','unavailable','too_large') OR
    app.delg_export_owner(p_job,p_generation,p_attempt,p_lease,false) IS NULL THEN RETURN NULL; END IF;
 instant:=clock_timestamp();
 IF p_reason='retryable' THEN
  UPDATE app.personal_export_attempts SET result='superseded',finished_at=instant
    WHERE organization_id=org AND id=p_attempt AND lease_id=p_lease AND attempt_no<3 AND finished_at IS NULL;
  IF FOUND THEN
   PERFORM app.retire_export_parts(org,p_attempt);
   UPDATE app.personal_exports SET status='queued',completed=0 WHERE organization_id=org AND id=p_job AND generation_id=p_generation;
   RETURN 'queued';
  END IF;
  p_reason:='unavailable';
 END IF;
 UPDATE app.personal_exports SET status=CASE WHEN p_reason='changed' THEN 'changed' ELSE 'failed' END,
    reason=p_reason,retired_at=instant WHERE organization_id=org AND id=p_job AND generation_id=p_generation;
 RETURN p_reason;
END
$fn$;
REVOKE ALL ON FUNCTION app.fail_export(uuid,uuid,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.fail_export(uuid,uuid,uuid,uuid,text) TO ocw_app;

-- Receipt writes are state transitions, never arbitrary owner updates.
REVOKE INSERT, UPDATE ON app.personal_export_receipts FROM ocw_app;
CREATE OR REPLACE FUNCTION app.export_receipt_issue(p_job uuid,p_generation uuid,p_selection text,p_digest text)
RETURNS TABLE(result text,ends_at timestamptz) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
 actor uuid:=app.delg_user(); cookie text:=app.delg_live_session(); job app.personal_exports; instant timestamptz;
BEGIN
 IF actor IS NULL OR cookie IS NULL OR p_digest IS NULL OR p_digest!~'^[0-9a-f]{64}$' OR NOT app.lock_review_session() THEN RETURN; END IF;
 SELECT * INTO job FROM app.personal_exports e WHERE e.organization_id=org AND e.id=p_job AND e.owner_id=actor
   AND e.generation_id=p_generation AND e.session_id=cookie AND e.status='ready' AND e.retired_at IS NULL
   AND e.selection_digest=p_selection FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 instant:=clock_timestamp();
 IF job.expires_at<=instant THEN RETURN; END IF;
 IF (SELECT count(*) FROM app.personal_export_receipts r WHERE r.organization_id=org AND r.export_id=p_job
      AND r.owner_id=actor AND r.created_at>instant-interval '1 minute')>=5 THEN
   result:='rate';RETURN NEXT;RETURN;
 END IF;
 UPDATE app.personal_export_receipts SET finished_at=instant,result='disconnected',revoked_at=instant
   WHERE organization_id=org AND export_id=p_job AND claimed_at IS NOT NULL AND finished_at IS NULL
     AND claimed_at<=instant-interval '1 hour';
 IF EXISTS(SELECT FROM app.personal_export_receipts r WHERE r.organization_id=org AND r.export_id=p_job
       AND r.claimed_at IS NOT NULL AND r.finished_at IS NULL) THEN
   result:='active';RETURN NEXT;RETURN;
 END IF;
 UPDATE app.personal_export_receipts SET revoked_at=instant WHERE organization_id=org AND export_id=p_job
    AND revoked_at IS NULL AND claimed_at IS NULL;
 ends_at:=least(instant+interval '60 seconds',job.expires_at);
 INSERT INTO app.personal_export_receipts(organization_id,export_id,generation_id,owner_id,session_id,created_at,inventory_digest,digest,expires_at)
 VALUES(org,p_job,p_generation,actor,cookie,instant,p_selection,p_digest,ends_at);
 result:='issued';RETURN NEXT;
END
$fn$;
REVOKE ALL ON FUNCTION app.export_receipt_issue(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.export_receipt_issue(uuid,uuid,text,text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.claim_export_download(p_job uuid,p_generation uuid,p_selection text,p_digest text)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
 actor uuid:=app.delg_user(); cookie text:=app.delg_live_session(); instant timestamptz; result_id uuid;
BEGIN
 IF actor IS NULL OR cookie IS NULL OR NOT app.lock_review_session() THEN RETURN NULL; END IF;
 PERFORM FROM app.personal_exports e WHERE e.organization_id=org AND e.id=p_job AND e.owner_id=actor
   AND e.generation_id=p_generation AND e.session_id=cookie AND e.status='ready' AND e.retired_at IS NULL
   AND e.selection_digest=p_selection AND e.expires_at>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 instant:=clock_timestamp();
 UPDATE app.personal_export_receipts r SET claimed_at=instant
   WHERE r.organization_id=org AND r.export_id=p_job AND r.generation_id=p_generation AND r.owner_id=actor
    AND r.session_id=cookie AND r.inventory_digest=p_selection AND r.digest=p_digest AND r.expires_at>instant
    AND r.claimed_at IS NULL AND r.finished_at IS NULL AND r.revoked_at IS NULL
    AND NOT EXISTS(SELECT FROM app.personal_export_receipts other WHERE other.organization_id=org AND other.export_id=p_job
       AND other.claimed_at IS NOT NULL AND other.finished_at IS NULL)
   RETURNING r.id INTO result_id;
 RETURN result_id;
END
$fn$;
REVOKE ALL ON FUNCTION app.claim_export_download(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.claim_export_download(uuid,uuid,text,text) TO ocw_app;

CREATE OR REPLACE FUNCTION app.export_download_part(p_job uuid,p_generation uuid,p_receipt uuid,p_no integer)
RETURNS TABLE(part_id uuid,attempt_id uuid,part_bytes integer,part_digest text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT p.id,p.attempt_id,p.bytes,p.digest FROM app.personal_exports e
 JOIN app.personal_export_receipts r ON r.organization_id=e.organization_id AND r.export_id=e.id AND r.generation_id=e.generation_id
   AND r.owner_id=e.owner_id AND r.session_id=e.session_id AND r.inventory_digest=e.selection_digest
 JOIN app.personal_export_parts p ON p.organization_id=e.organization_id AND p.export_id=e.id AND p.generation_id=e.generation_id
   AND p.attempt_id=e.published_attempt_id AND p.written_at IS NOT NULL
 WHERE e.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND e.owner_id=app.delg_user()
   AND e.session_id=app.delg_live_session() AND e.id=p_job AND e.generation_id=p_generation AND p.part_no=p_no
   AND e.status='ready' AND e.retired_at IS NULL AND e.expires_at>clock_timestamp()
   AND r.id=p_receipt AND r.revoked_at IS NULL AND r.finished_at IS NULL
   AND r.claimed_at>clock_timestamp()-interval '1 hour'
$fn$;
REVOKE ALL ON FUNCTION app.export_download_part(uuid,uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.export_download_part(uuid,uuid,uuid,integer) TO ocw_app;

CREATE OR REPLACE FUNCTION app.export_download_stage(p_job uuid,p_generation uuid,p_receipt uuid,p_stage text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; instant timestamptz;
BEGIN
 IF p_stage IS NULL OR p_stage NOT IN ('started','completed','disconnected','failed') THEN RETURN false; END IF;
 IF p_stage IN ('started','completed') AND NOT EXISTS(SELECT FROM app.export_download_part(p_job,p_generation,p_receipt,1)) THEN RETURN false; END IF;
 instant:=clock_timestamp();
 UPDATE app.personal_export_receipts r
 SET started_at=CASE WHEN p_stage='started' THEN instant ELSE r.started_at END,
   finished_at=CASE WHEN p_stage='started' THEN NULL ELSE instant END,
   result=CASE WHEN p_stage='started' THEN NULL ELSE p_stage END
 WHERE r.organization_id=org AND r.export_id=p_job AND r.generation_id=p_generation AND r.id=p_receipt
  AND r.owner_id=nullif(current_setting('app.user_id',true),'')::uuid AND r.session_id=nullif(current_setting('app.session_id',true),'')
  AND r.claimed_at IS NOT NULL AND r.finished_at IS NULL AND (p_stage<>'started' OR r.started_at IS NULL)
  AND (p_stage<>'completed' OR r.started_at IS NOT NULL);
 RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.export_download_stage(uuid,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.export_download_stage(uuid,uuid,uuid,text) TO ocw_app;

-- Only the sweep's current tenant can do recovery. A missing or stale worker
-- may be retried only after the former attempt can no longer publish.
CREATE OR REPLACE FUNCTION app.recover_export(p_job uuid)
RETURNS TABLE(generation_id uuid,action text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=app.delg_worker_org(); job app.personal_exports; attempt app.personal_export_attempts; instant timestamptz;
BEGIN
 SELECT * INTO job FROM app.personal_exports e WHERE e.organization_id=org AND e.id=p_job FOR UPDATE;
 IF NOT FOUND OR job.retired_at IS NOT NULL THEN RETURN; END IF;
 instant:=clock_timestamp();
 generation_id:=job.generation_id;
 IF NOT EXISTS(SELECT FROM app.org_members m WHERE m.organization_id=org AND m.user_id=job.owner_id AND m.deactivated_at IS NULL) THEN
  action:='changed';
 ELSIF job.status='ready' THEN
  IF job.expires_at>instant THEN RETURN; END IF;
  action:='expired';
 ELSIF job.deadline_at<=instant THEN
  action:='failed';
 ELSIF job.status='queued' THEN
  action:='queued';RETURN NEXT;RETURN;
 ELSE
  SELECT * INTO attempt FROM app.personal_export_attempts a WHERE a.organization_id=org AND a.export_id=job.id
    AND a.generation_id=job.generation_id AND a.finished_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN action:='failed';
  ELSIF attempt.lease_until>instant THEN RETURN;
  ELSIF attempt.attempt_no<3 THEN
   UPDATE app.personal_export_attempts SET finished_at=instant,result='superseded'
    WHERE organization_id=org AND id=attempt.id AND finished_at IS NULL;
   PERFORM app.retire_export_parts(org,attempt.id);
   UPDATE app.personal_exports SET status='queued',completed=0 WHERE organization_id=org AND id=p_job;
   action:='queued';RETURN NEXT;RETURN;
  ELSE action:='failed';
  END IF;
 END IF;
 UPDATE app.personal_exports SET status=action,reason=CASE WHEN action='failed' THEN 'unavailable' ELSE action END,
  retired_at=instant WHERE organization_id=org AND id=p_job AND retired_at IS NULL;
 RETURN NEXT;
END
$fn$;
REVOKE ALL ON FUNCTION app.recover_export(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.recover_export(uuid) TO ocw_app;

-- Preserve failed checks. A proof requires separate successful observations,
-- the second beyond every previous writer's hard deadline. Observing a late
-- object starts this sequence over, even when removal has already succeeded.
CREATE OR REPLACE FUNCTION app.record_export_absence(p_job uuid,p_generation uuid,p_attempt uuid,p_part uuid,p_state text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE org uuid:=app.delg_worker_org(); mark app.personal_export_tombstones; instant timestamptz;
BEGIN
 IF p_state IS NULL OR p_state NOT IN ('removed','missing','failed') THEN RETURN NULL; END IF;
 SELECT t.* INTO mark FROM app.personal_export_tombstones t
 JOIN app.personal_export_parts p ON p.organization_id=t.organization_id AND p.attempt_id=t.attempt_id
   AND p.generation_id=t.generation_id AND p.id=t.part_id
 JOIN app.personal_export_attempts a ON a.organization_id=p.organization_id AND a.id=p.attempt_id AND a.export_id=p.export_id
 JOIN app.personal_exports e ON e.organization_id=p.organization_id AND e.id=p.export_id AND e.generation_id=p.generation_id
 WHERE t.organization_id=org AND t.part_id=p_part AND t.attempt_id=p_attempt AND t.generation_id=p_generation
  AND t.absent_at IS NULL AND t.retry_at<=statement_timestamp() AND a.finished_at IS NOT NULL AND p.export_id=p_job
  AND (e.retired_at IS NOT NULL OR a.result<>'published') FOR UPDATE OF t;
 IF NOT FOUND THEN RETURN NULL; END IF;
 instant:=clock_timestamp();
 IF p_state='failed' THEN
  UPDATE app.personal_export_tombstones SET last_checked_at=instant,first_absent_at=NULL,failures=least(1000000,failures+1),
    retry_at=instant+least(3600,30*(1<<least(7,failures))) * interval '1 second'
   WHERE organization_id=org AND id=mark.id;
  RETURN 'failed';
 ELSIF p_state='missing' AND mark.first_absent_at IS NOT NULL AND instant>mark.first_absent_at AND instant>=mark.verify_after THEN
  UPDATE app.personal_export_tombstones SET last_checked_at=instant,absent_at=instant WHERE organization_id=org AND id=mark.id;
  RETURN 'verified';
 ELSE
  UPDATE app.personal_export_tombstones SET last_checked_at=instant,first_absent_at=instant,
   retry_at=greatest(mark.verify_after,instant+interval '2 seconds') WHERE organization_id=org AND id=mark.id;
  RETURN 'checking';
 END IF;
END
$fn$;
REVOKE ALL ON FUNCTION app.record_export_absence(uuid,uuid,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_export_absence(uuid,uuid,uuid,uuid,text) TO ocw_app;

-- ADR-0085. The requester is the only reader of private launch intent, even before
-- a work_sessions row exists. A user-less task has no implicit draft access.
REVOKE DELETE, TRUNCATE, UPDATE ON app.work_session_admissions FROM ocw_app;
REVOKE DELETE, TRUNCATE ON app.work_host_grants FROM ocw_app;
DROP POLICY IF EXISTS admission_requester ON app.work_session_admissions;
CREATE POLICY admission_requester ON app.work_session_admissions AS RESTRICTIVE FOR ALL
  USING (requester_id=nullif(current_setting('app.user_id',true),'')::uuid)
  WITH CHECK (requester_id=nullif(current_setting('app.user_id',true),'')::uuid);

DROP POLICY IF EXISTS host_grant_owner ON app.work_host_grants;
CREATE POLICY host_grant_owner ON app.work_host_grants AS RESTRICTIVE FOR ALL
  USING (owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid AND EXISTS (
    SELECT FROM app.devices d WHERE d.organization_id=work_host_grants.organization_id
      AND d.id=work_host_grants.device_id AND d.owner_user_id=work_host_grants.owner_user_id
      AND d.key_generation=work_host_grants.key_generation AND d.identity_state='bound' AND d.revoked_at IS NULL
  ));

-- ADR-0168: whether a permission written for a shared server no longer has its reason. Replaced at the end of this file
-- once the schema records where a permission came from.
CREATE OR REPLACE FUNCTION app._host_grant_lapsed(p_grant uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$ SELECT false $fn$;
REVOKE ALL ON FUNCTION app._host_grant_lapsed(uuid) FROM PUBLIC, ocw_app;

-- The caller has independently checked project visibility, device.use and the requested mode.
-- Match only this host's current generation. A team grant also needs the assigned team and
-- a current membership in its subtree, not just membership of the linked project.
CREATE OR REPLACE FUNCTION app._work_host_authority(p_project uuid, p_runtime text, p_requester uuid)
RETURNS TABLE(id uuid, revision integer, max_mode text)
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT g.id, g.revision, g.max_mode
    FROM app.work_host_grants g
    JOIN app.projects p ON p.organization_id=g.organization_id AND p.id=g.project_id
      AND p.device_id=g.device_id AND p.removed_at IS NULL
    JOIN app.devices d ON d.organization_id=g.organization_id AND d.id=g.device_id
      AND d.owner_user_id=g.owner_user_id AND d.key_generation=g.key_generation
      AND d.identity_state='bound' AND d.revoked_at IS NULL
    JOIN app.org_members host ON host.organization_id=g.organization_id AND host.user_id=g.owner_user_id
      AND host.deactivated_at IS NULL
    JOIN app.org_members me ON me.organization_id=g.organization_id
      AND me.user_id=p_requester AND me.deactivated_at IS NULL
   WHERE g.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND g.project_id=p_project AND g.runtime=p_runtime AND g.revoked_at IS NULL
     AND NOT app._host_grant_lapsed(g.id)
     AND (g.team_unit_id IS NULL OR EXISTS (
       SELECT FROM app.work_project_repos r
         JOIN app.work_project_teams t ON t.organization_id=r.organization_id AND t.project_unit_id=r.unit_id
         JOIN app.org_units team ON team.organization_id=t.organization_id AND team.id=t.team_unit_id AND team.kind='team'
         JOIN app.unit_memberships m ON m.organization_id=t.organization_id AND m.user_id=me.user_id
         JOIN app.org_units u ON u.organization_id=m.organization_id AND u.id=m.unit_id AND u.kind<>'project'
        WHERE r.organization_id=g.organization_id AND r.project_id=g.project_id AND r.device_id=g.device_id
          AND t.team_unit_id=g.team_unit_id AND t.team_unit_id=ANY(u.path)
        FOR SHARE OF r,t,team,m,u
     ))
   ORDER BY g.team_unit_id NULLS FIRST, g.id
   FOR SHARE OF g,d,p,host,me
$fn$;
REVOKE ALL ON FUNCTION app._work_host_authority(uuid,text,uuid) FROM PUBLIC, ocw_app;

CREATE OR REPLACE FUNCTION app.work_host_authority(p_project uuid, p_runtime text)
RETURNS TABLE(id uuid, revision integer, max_mode text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT * FROM app._work_host_authority(p_project,p_runtime,nullif(current_setting('app.user_id',true),'')::uuid)
$fn$;

-- No session identifier, title, model, text, settings or audience is exposed to the reviewer.
-- A directed owner mutation can still locate an elapsed request to retire it under the lock.
CREATE OR REPLACE FUNCTION app.work_host_requests(p_id uuid DEFAULT NULL)
RETURNS TABLE(id uuid, requester_id uuid, device_id uuid, project_id uuid, runtime text,
              permission_mode text, revision integer, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT a.id, a.requester_id, a.device_id, a.project_id, a.runtime, a.permission_mode, a.revision, a.expires_at
    FROM app.work_session_admissions a
    JOIN app.devices d ON d.organization_id=a.organization_id AND d.id=a.device_id
      AND d.owner_user_id=a.owner_user_id AND d.key_generation=a.key_generation
      AND d.identity_state='bound' AND d.revoked_at IS NULL
    JOIN app.org_members host ON host.organization_id=a.organization_id AND host.user_id=a.owner_user_id
      AND host.deactivated_at IS NULL
    JOIN app.org_members requester ON requester.organization_id=a.organization_id AND requester.user_id=a.requester_id
      AND requester.deactivated_at IS NULL
   WHERE a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND a.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid
     AND a.state='pending' AND ((p_id IS NULL AND a.expires_at>statement_timestamp()) OR a.id=p_id)
   ORDER BY a.expires_at, a.id LIMIT 100
$fn$;

-- Compare the revision and database clock AFTER obtaining the lock. Only the winning
-- caller receives a row to audit. No terminal state can be reversed through this function.
CREATE OR REPLACE FUNCTION app.end_work_admission(p_id uuid, p_revision integer, p_action text)
RETURNS TABLE(id uuid, session_id uuid, requester_id uuid, device_id uuid, state text,
              revision integer, expires_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  current_revision integer;
  deadline timestamptz;
  instant timestamptz;
BEGIN
  SELECT a.revision, a.expires_at INTO current_revision, deadline
    FROM app.work_session_admissions a
    JOIN app.devices d ON d.organization_id=a.organization_id AND d.id=a.device_id
    JOIN app.org_members me ON me.organization_id=a.organization_id AND me.user_id=actor AND me.deactivated_at IS NULL
   WHERE a.organization_id=org AND a.id=p_id
     AND (a.state='pending' OR (p_action='withdraw' AND a.state IN ('accepted','promoting')))
     AND ((p_action='withdraw' AND a.requester_id=actor) OR
          (p_action='reject' AND a.owner_user_id=actor AND d.owner_user_id=actor
           AND d.key_generation=a.key_generation AND d.identity_state='bound' AND d.revoked_at IS NULL))
   FOR SHARE OF d,me FOR UPDATE OF a;
  IF NOT FOUND OR current_revision IS DISTINCT FROM p_revision THEN RETURN; END IF;
  instant := clock_timestamp();
  RETURN QUERY
    UPDATE app.work_session_admissions a
       SET state=CASE WHEN deadline<=instant THEN 'expired'
                      WHEN p_action='withdraw' THEN 'withdrawn' ELSE 'rejected' END,
           decided_by=actor, decided_at=instant, updated_at=instant, revision=a.revision+1, intent=NULL
     WHERE a.organization_id=org AND a.id=p_id AND a.state IN ('pending','accepted','promoting') AND a.revision=current_revision
     RETURNING a.id, a.session_id, a.requester_id, a.device_id, a.state, a.revision, a.expires_at;
END
$fn$;

REVOKE ALL ON FUNCTION app.work_host_authority(uuid,text), app.work_host_requests(uuid),
  app.end_work_admission(uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_host_authority(uuid,text), app.work_host_requests(uuid),
  app.end_work_admission(uuid,integer,text) TO ocw_app;

-- The existing hourly maintenance worker sees tenant IDs only. It retires a
-- bounded page of elapsed requests per tenant, leaving human-held rows alone.
CREATE OR REPLACE FUNCTION app.due_work_admission_orgs(p_after uuid)
RETURNS TABLE(organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT DISTINCT a.organization_id FROM app.work_session_admissions a
   WHERE nullif(current_setting('app.user_id',true),'') IS NULL
     AND a.state IN ('pending','accepted','promoting') AND a.expires_at<=statement_timestamp()
     AND (p_after IS NULL OR a.organization_id>p_after)
   ORDER BY a.organization_id LIMIT 100
$fn$;

CREATE OR REPLACE FUNCTION app.expire_work_admissions()
RETURNS TABLE(id uuid, session_id uuid, requester_id uuid, device_id uuid, state text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH due AS MATERIALIZED (
    SELECT a.organization_id,a.id,a.revision
      FROM app.work_session_admissions a
     WHERE a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
       AND nullif(current_setting('app.user_id',true),'') IS NULL
       AND a.state IN ('pending','accepted','promoting') AND a.expires_at<=statement_timestamp()
     ORDER BY a.expires_at,a.id LIMIT 100 FOR UPDATE SKIP LOCKED
  )
  UPDATE app.work_session_admissions a
     SET state='expired', revision=a.revision+1, decided_at=statement_timestamp(),
         updated_at=statement_timestamp(), intent=NULL
    FROM due
   WHERE a.organization_id=due.organization_id AND a.id=due.id AND a.revision=due.revision
     AND a.state IN ('pending','accepted','promoting') AND a.expires_at<=clock_timestamp()
   RETURNING a.id,a.session_id,a.requester_id,a.device_id,a.state
$fn$;
REVOKE ALL ON FUNCTION app.due_work_admission_orgs(uuid), app.expire_work_admissions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_work_admission_orgs(uuid), app.expire_work_admissions() TO ocw_app;

-- ADR-0154: closes the notice of a request to the owner of a device once it is answered, withdrawn or expired, whoever
-- ended it. Returns the notice and its owner for their live update.
CREATE OR REPLACE FUNCTION app.resolve_host_request_notice(p_id uuid)
RETURNS TABLE(notice_id uuid, user_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  UPDATE app.notices n
     SET state='done', done_at=now(), snoozed_until=NULL, updated_at=now()
    FROM app.work_session_admissions r
   WHERE r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND r.id=p_id
     AND r.state<>'pending' AND n.organization_id=r.organization_id AND n.kind='work_session.host_request'
     AND n.state<>'done' AND n.link_kind='device_requests' AND n.link_ref_id=r.device_id
     AND n.dedupe_key='device_requests:'||r.id::text
  RETURNING n.id, n.user_id
$fn$;
REVOKE ALL ON FUNCTION app.resolve_host_request_notice(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_host_request_notice(uuid) TO ocw_app;

-- An owner can record or retry exactly one decision for the original revision.
-- The caller checks current device.use in this same transaction before committing.
-- Only server-internal routing keys cross this boundary. No private intent leaves it.
CREATE OR REPLACE FUNCTION app.accept_work_admission(p_id uuid, p_revision integer)
RETURNS TABLE(id uuid, session_id uuid, requester_id uuid, device_id uuid, state text, changed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  item record;
  instant timestamptz;
BEGIN
  SELECT a.session_id,a.requester_id,a.device_id,a.revision,a.state,a.expires_at
    INTO item FROM app.work_session_admissions a
    JOIN app.devices d ON d.organization_id=a.organization_id AND d.id=a.device_id
      AND d.owner_user_id=a.owner_user_id AND d.key_generation=a.key_generation
      AND d.identity_state='bound' AND d.revoked_at IS NULL
    JOIN app.org_members me ON me.organization_id=org AND me.user_id=actor AND me.deactivated_at IS NULL
   WHERE a.organization_id=org AND a.id=p_id AND a.owner_user_id=actor AND a.grant_id IS NULL
     AND ((a.state='pending' AND EXISTS (SELECT FROM app.org_members m WHERE m.organization_id=org
             AND m.user_id=a.requester_id AND m.deactivated_at IS NULL))
          OR (a.decided_by=actor AND a.state IN ('accepted','promoting','activated','failed')))
   FOR SHARE OF d,me FOR UPDATE OF a;
  IF NOT FOUND THEN RETURN; END IF;
  IF item.state<>'pending' OR p_revision IS DISTINCT FROM item.revision THEN
    RETURN QUERY SELECT p_id,item.session_id,item.requester_id,item.device_id,
      CASE WHEN item.state='pending' OR p_revision IS DISTINCT FROM 1 THEN 'stale' ELSE item.state END,false;
    RETURN;
  END IF;
  instant := clock_timestamp();
  RETURN QUERY
    UPDATE app.work_session_admissions a
       SET state=CASE WHEN item.expires_at<=instant THEN 'expired' ELSE 'accepted' END,
           intent=CASE WHEN item.expires_at<=instant THEN NULL ELSE a.intent END,
           decided_by=actor,decided_at=instant,updated_at=instant,revision=a.revision+1
     WHERE a.organization_id=org AND a.id=p_id AND a.revision=p_revision AND a.state='pending'
     RETURNING a.id,a.session_id,a.requester_id,a.device_id,a.state,true;
END
$fn$;

-- Requester-only continuation of a recorded decision. A claim survives a crash.
-- The second lock covers creation and conditional activation in one transaction.
-- A lost deadline during creation must roll back the provisional writes first.
CREATE OR REPLACE FUNCTION app.promote_work_admission(p_id uuid,p_step text,p_revision integer)
RETURNS TABLE(id uuid, session_id uuid, requester_id uuid, device_id uuid, state text, changed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := nullif(current_setting('app.user_id',true),'')::uuid;
  item record;
  instant timestamptz;
  next_state text;
BEGIN
  SELECT a.session_id,a.device_id,a.revision,a.state,a.expires_at,a.owner_user_id,a.key_generation,
         a.project_id,a.runtime,a.permission_mode,a.first_prompt_id
    INTO item FROM app.work_session_admissions a
   WHERE a.organization_id=org AND a.id=p_id AND a.requester_id=actor AND a.grant_id IS NULL
     AND a.decided_by=a.owner_user_id AND a.state IN ('accepted','promoting')
   FOR UPDATE OF a;
  IF NOT FOUND OR item.revision IS DISTINCT FROM p_revision THEN RETURN; END IF;
  instant := clock_timestamp();
  IF p_step='activate' AND item.state='promoting' THEN
    IF item.expires_at<=instant OR NOT EXISTS (
      SELECT FROM app.work_sessions s
        JOIN app.devices d ON d.organization_id=s.organization_id AND d.id=s.device_id
          AND d.owner_user_id=item.owner_user_id AND d.key_generation=item.key_generation
          AND d.identity_state='bound' AND d.revoked_at IS NULL
        JOIN app.org_members host ON host.organization_id=org AND host.user_id=d.owner_user_id
          AND host.deactivated_at IS NULL
        JOIN app.org_members me ON me.organization_id=org AND me.user_id=actor AND me.deactivated_at IS NULL
       WHERE s.organization_id=org AND s.id=item.session_id AND s.created_by=actor
         AND s.device_id=item.device_id AND s.project_id=item.project_id AND s.runtime=item.runtime
         AND s.permission_mode=item.permission_mode AND s.started_by_agent_id IS NULL
         AND (item.first_prompt_id IS NULL OR EXISTS (
           SELECT FROM app.work_prompts p WHERE p.organization_id=org AND p.work_session_id=s.id
             AND p.id=item.first_prompt_id AND p.author_user_id=actor AND p.author_agent_id IS NULL
             -- ADR-0154: a prompt a bot proposed only when this request is that bot's own proposal for this person.
             AND (p.proposed_by_agent_id IS NULL OR EXISTS (
               SELECT FROM app.work_zone_proposals wz WHERE wz.organization_id=org AND wz.admission_id=p_id
                 AND wz.agent_id=p.proposed_by_agent_id AND wz.requested_for_user_id=actor))))
    ) THEN RETURN; END IF;
    next_state := 'activated';
  ELSIF p_step='claim' AND item.state='accepted' THEN
    next_state := 'promoting';
  ELSIF p_step='fail' AND item.state='promoting' THEN
    next_state := 'failed';
  ELSIF p_step='lock' AND item.state='promoting' THEN
    next_state := 'promoting';
  ELSE RETURN;
  END IF;
  IF item.expires_at<=instant THEN next_state := 'expired'; END IF;
  IF next_state=item.state THEN
    RETURN QUERY SELECT p_id,item.session_id,actor,item.device_id,item.state,false;
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE app.work_session_admissions a
       SET state=next_state, revision=a.revision+1, updated_at=instant,
           intent=CASE WHEN next_state='promoting' THEN a.intent ELSE NULL END,
           activated_session_id=CASE WHEN next_state='activated' THEN a.session_id ELSE NULL END
     WHERE a.organization_id=org AND a.id=p_id AND a.revision=p_revision AND a.state=item.state
     RETURNING a.id,a.session_id,a.requester_id,a.device_id,a.state,true;
END
$fn$;
REVOKE ALL ON FUNCTION app.accept_work_admission(uuid,integer), app.promote_work_admission(uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.accept_work_admission(uuid,integer), app.promote_work_admission(uuid,text,integer) TO ocw_app;

-- Only the reviewed command and session projections below call this internal resolver.
-- An existing decision remains authoritative even if device ownership subsequently changes.
-- A missing receipt is meaningful only on an ordinary remote repository.
CREATE OR REPLACE FUNCTION app._work_session_binding(p_session uuid,p_author uuid)
RETURNS TABLE(id uuid, revision integer, owner_id uuid, generation integer, requester_id uuid, author_id uuid,
              project_id uuid, unit_id uuid, runtime text, permission_mode text, first_prompt_id uuid,
              grant_id uuid, grant_revision integer, max_mode text, eligible boolean)
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT a.id,coalesce(a.revision,0),d.owner_user_id,d.key_generation,coalesce(a.requester_id,s.created_by),p_author,
         s.project_id,(SELECT r.unit_id FROM app.work_project_repos r WHERE r.organization_id=s.organization_id
                       AND r.project_id=s.project_id AND r.device_id=s.device_id FOR SHARE OF r),
         s.runtime,coalesce(a.permission_mode,s.permission_mode),a.first_prompt_id,
         a.grant_id,a.grant_revision,coalesce(g.max_mode,conversion.ceiling),
         (conversion.ceiling IS NOT NULL OR (
           a.id IS NOT NULL AND a.version=1 AND a.state='activated' AND a.activated_session_id=s.id
           AND a.decided_by=a.owner_user_id AND a.device_id=s.device_id AND a.project_id=s.project_id
           AND a.runtime=s.runtime AND a.owner_user_id=d.owner_user_id AND a.key_generation=d.key_generation
           AND d.identity_state='bound' AND d.revoked_at IS NULL AND p.removed_at IS NULL
           AND ((a.grant_id IS NULL AND a.revision=4) OR (a.revision=1 AND g.id IS NOT NULL))))
           AND EXISTS (SELECT FROM app.org_members m WHERE m.organization_id=s.organization_id
                         AND m.user_id=p_author AND m.deactivated_at IS NULL FOR SHARE OF m)
    FROM app.work_sessions s
    JOIN app.projects p ON p.organization_id=s.organization_id AND p.id=s.project_id AND p.device_id=s.device_id
    JOIN app.devices d ON d.organization_id=s.organization_id AND d.id=s.device_id
    LEFT JOIN LATERAL (
      SELECT r.id,r.revision,r.requester_id,r.permission_mode,r.first_prompt_id,r.grant_id,r.grant_revision,
             r.version,r.state,r.activated_session_id,r.decided_by,r.device_id,r.project_id,r.runtime,
             r.owner_user_id,r.key_generation
        FROM app.work_session_admissions r
       WHERE r.organization_id=s.organization_id AND r.session_id=s.id FOR SHARE OF r
    ) a ON true
    LEFT JOIN LATERAL app._work_host_authority(CASE WHEN a.grant_id IS NOT NULL THEN a.project_id END,a.runtime,p_author) g
      ON g.id=a.grant_id AND g.revision=a.grant_revision
    -- ADR-0066 retains one private service session after its folder moves. Require its original
    -- acknowledged command and completed conversion. Neither a local name nor a new session suffices.
    LEFT JOIN LATERAL (
      SELECT init.payload #>> '{scratchAdmission,mode}' AS ceiling
        FROM app.device_commands init
        JOIN app.work_project_creations c ON c.organization_id=init.organization_id
          AND c.device_id=init.device_id AND c.scratch_session_id=init.work_session_id
          AND c.project_id=s.project_id AND c.requested_by=s.created_by
          AND c.state='done' AND c.finished_at IS NOT NULL
        JOIN app.work_project_repos r ON r.organization_id=c.organization_id AND r.unit_id=c.unit_id
          AND r.project_id=c.project_id AND r.device_id=c.device_id
       WHERE a.id IS NULL AND p.local_id='scratch_'||p.id::text AND p.created_by=s.created_by
         AND p.removed_at IS NULL AND s.created_by=p_author AND s.visibility='owner'
         AND s.started_by_agent_id IS NULL AND NOT s.worktree
         AND d.host_kind='service' AND d.scratch_enabled AND d.supports_scratch
         AND d.project_root_configured AND d.project_create_enabled
         AND d.identity_state='bound' AND d.revoked_at IS NULL
         AND init.organization_id=s.organization_id AND init.device_id=s.device_id
         AND init.work_session_id=s.id AND init.kind='scratch.create'
         AND init.created_at=s.created_at AND init.status='acked' AND init.acked_at IS NOT NULL
         AND init.payload #>> '{scratchAdmission,mode}' IN ('default','acceptEdits','plan','auto','fullAccess')
         AND init.payload=jsonb_build_object('scratchId',p.id,'scratchAdmission',
              jsonb_build_object('ownerId',d.owner_user_id,'generation',d.key_generation,
                                 'requesterId',s.created_by,'runtime',s.runtime,
                                 'mode',init.payload #>> '{scratchAdmission,mode}'))
         AND NOT EXISTS (SELECT FROM app.device_commands other WHERE other.organization_id=s.organization_id
               AND other.device_id=s.device_id AND other.work_session_id=s.id AND other.id<>init.id
               AND other.kind='scratch.create' AND other.status='acked' AND other.created_at=s.created_at)
         AND NOT EXISTS (SELECT FROM app.work_project_creations other WHERE other.organization_id=s.organization_id
               AND other.device_id=s.device_id AND other.scratch_session_id=s.id AND other.id<>c.id AND other.state='done')
       FOR SHARE OF init,c,r
    ) conversion ON true
   WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.id=p_session
     AND (a.id IS NOT NULL OR (d.owner_user_id<>s.created_by AND p.kind='folder'
                              AND p.folder_preparation_id IS NULL AND s.folder_preparation_id IS NULL))
   FOR SHARE OF p,d
$fn$;
REVOKE ALL ON FUNCTION app._work_session_binding(uuid,uuid) FROM PUBLIC, ocw_app;

-- A verified reconnect or the original creator can request one decision on an old
-- session. The database derives every identity from that session and keeps no content.
-- Only a current signed inventory can attest absence. A newer inventory replaces
-- that observation without renewing the deadline, changing scope or asking twice.
CREATE OR REPLACE FUNCTION app.request_work_reattachment(p_session uuid,p_missing boolean DEFAULT false)
RETURNS TABLE(id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH operation AS MATERIALIZED (SELECT uuidv7() AS op), written AS (
  INSERT INTO app.work_session_admissions AS a
    (organization_id,session_id,requester_id,owner_user_id,device_id,key_generation,project_id,
     runtime,permission_mode,operation_id,fingerprint,intent)
  SELECT s.organization_id,s.id,s.created_by,d.owner_user_id,d.id,d.key_generation,p.id,s.runtime,
         s.permission_mode,(SELECT op FROM operation),encode(sha256(uuid_send(uuidv7())),'hex'),
         CASE WHEN p_missing AND nullif(current_setting('app.user_id',true),'') IS NULL
                    AND d.current_connection_id IS NOT NULL
              THEN jsonb_build_object('_reattach',true,'missingOn',encode(sha256(uuid_send(d.current_connection_id)),'hex'))
              ELSE '{"_reattach":true}'::jsonb END
    FROM app.work_sessions s
    JOIN app.projects p ON p.organization_id=s.organization_id AND p.id=s.project_id
      AND p.device_id=s.device_id AND p.kind='folder' AND p.removed_at IS NULL AND p.folder_preparation_id IS NULL
    JOIN app.devices d ON d.organization_id=s.organization_id AND d.id=s.device_id
      AND d.owner_user_id<>s.created_by AND d.identity_state='bound' AND d.revoked_at IS NULL
    JOIN app.org_members me ON me.organization_id=s.organization_id AND me.user_id=s.created_by
      AND me.deactivated_at IS NULL
    JOIN app.org_members host ON host.organization_id=s.organization_id AND host.user_id=d.owner_user_id
      AND host.deactivated_at IS NULL
   WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.id=p_session
     AND s.folder_preparation_id IS NULL AND s.status<>'archived' AND s.started_by_agent_id IS NULL
     AND (nullif(current_setting('app.user_id',true),'') IS NULL OR
          s.created_by=nullif(current_setting('app.user_id',true),'')::uuid)
   FOR UPDATE OF s FOR SHARE OF p,d,host,me
  ON CONFLICT (organization_id,session_id) DO UPDATE SET intent=excluded.intent
   WHERE nullif(current_setting('app.user_id',true),'') IS NULL
     AND a.state='pending' AND a.intent @> '{"_reattach":true}'::jsonb AND a.intent IS DISTINCT FROM excluded.intent
     AND a.device_id=excluded.device_id AND a.key_generation=excluded.key_generation
     AND a.requester_id=excluded.requester_id AND a.owner_user_id=excluded.owner_user_id
     AND a.project_id=excluded.project_id AND a.runtime=excluded.runtime AND a.permission_mode=excluded.permission_mode
  RETURNING a.id,a.operation_id
  )
  SELECT written.id FROM written JOIN operation ON operation.op=written.operation_id
$fn$;
REVOKE ALL ON FUNCTION app.request_work_reattachment(uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.request_work_reattachment(uuid,boolean) TO ocw_app;

-- A current host may stop sessions authorized by the exact grant it just retired.
-- No draft or input is exposed to the reviewing user.
CREATE OR REPLACE FUNCTION app.work_revoked_grant_sessions(p_device uuid,p_grant uuid,p_revision integer)
RETURNS TABLE(session_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT a.session_id
    FROM app.work_host_grants g
    JOIN app.devices d ON d.organization_id=g.organization_id AND d.id=g.device_id
      AND d.owner_user_id=g.owner_user_id AND d.key_generation=g.key_generation
      AND d.identity_state='bound' AND d.revoked_at IS NULL
    JOIN app.org_members host ON host.organization_id=g.organization_id AND host.user_id=g.owner_user_id
      AND host.deactivated_at IS NULL
    JOIN app.work_session_admissions a ON a.organization_id=g.organization_id AND a.grant_id=g.id
      AND a.device_id=g.device_id AND a.grant_revision=p_revision AND a.state='activated'
    JOIN app.work_sessions s ON s.organization_id=a.organization_id AND s.id=a.session_id
      AND s.device_id=g.device_id AND s.status IN ('provisioning','idle','running','waiting_approval','host_offline')
   WHERE g.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND g.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid
     AND g.device_id=p_device AND g.id=p_grant AND g.revoked_at IS NOT NULL
     AND g.revision-1=p_revision
$fn$;
REVOKE ALL ON FUNCTION app.work_revoked_grant_sessions(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_revoked_grant_sessions(uuid,uuid,integer) TO ocw_app;

-- Phase 10-06 participant ceilings. A template narrows the resolver's answer, never the session audience.
-- Reapply the column grants after the blanket grants at the beginning of every migration pass.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app.work_session_participants FROM ocw_app;
GRANT INSERT (organization_id, work_session_id, principal_kind, principal_id, template, revision, assigned_by),
      UPDATE (retired_at) ON app.work_session_participants TO ocw_app;
DROP POLICY IF EXISTS audience_backstop ON app.work_session_participants;
CREATE POLICY audience_backstop ON app.work_session_participants AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT FROM app.work_sessions s WHERE s.id = work_session_participants.work_session_id
           AND s.organization_id = work_session_participants.organization_id));
DROP POLICY IF EXISTS participant_insert ON app.work_session_participants;
CREATE POLICY participant_insert ON app.work_session_participants AS RESTRICTIVE FOR INSERT
  WITH CHECK (assigned_by = nullif(current_setting('app.user_id', true), '')::uuid AND retired_at IS NULL
          AND (principal_kind <> 'user' OR principal_id <> assigned_by));
DROP POLICY IF EXISTS participant_retire ON app.work_session_participants;
CREATE POLICY participant_retire ON app.work_session_participants AS RESTRICTIVE FOR UPDATE
  USING (retired_at IS NULL AND nullif(current_setting('app.user_id', true), '') IS NOT NULL
         AND (principal_kind <> 'user' OR principal_id <> nullif(current_setting('app.user_id', true), '')::uuid))
  WITH CHECK (retired_at IS NOT NULL);

-- Like work_session_shape, this answers for recipients after the caller has lost visibility.
-- The session and principal must belong to this tenant. Return no history or identifying metadata.
CREATE OR REPLACE FUNCTION app.work_session_template(p_session uuid, p_kind text, p_principal uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p.template
  FROM app.work_session_participants p
  WHERE p.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND p.work_session_id = p_session AND p.principal_kind = p_kind
    AND p.principal_id = p_principal AND p.retired_at IS NULL
    AND CASE
      WHEN p_kind = 'user' THEN app.work_session_access(p_session, p_principal)
        && ARRAY['creator','creator_left','device_owner','viewer','admin']::text[]
      WHEN p_kind = 'agent' THEN EXISTS (
        SELECT FROM app.work_sessions s JOIN app.agents a
          ON a.organization_id = s.organization_id AND a.id = s.started_by_agent_id
        WHERE s.organization_id = p.organization_id AND s.id = p_session AND a.id = p_principal
          AND a.deleted_at IS NULL AND a.status = 'ready')
      ELSE false
    END
$fn$;
REVOKE ALL ON FUNCTION app.work_session_template(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_session_template(uuid,text,uuid) TO ocw_app;

-- Phase 10-11 prompt identity. The tenant policy above always applies. Receipts
-- are private to the acting member and to the authenticated system dispatcher.
REVOKE UPDATE, DELETE, TRUNCATE ON app.work_prompt_operations, app.work_prompt_revisions,
  app.work_session_allowances, app.work_session_retirements FROM ocw_app;
GRANT UPDATE (revoked_at, revoked_by, retirement_command_id) ON app.work_session_allowances TO ocw_app;
GRANT UPDATE (confirmed_at) ON app.work_session_retirements TO ocw_app;

DROP POLICY IF EXISTS operation_actor ON app.work_prompt_operations;
CREATE POLICY operation_actor ON app.work_prompt_operations AS RESTRICTIVE FOR ALL
  USING ((nullif(current_setting('app.user_id',true),'') IS NULL
          OR user_id=nullif(current_setting('app.user_id',true),'')::uuid)
         AND EXISTS (SELECT FROM app.work_sessions s WHERE s.organization_id=work_prompt_operations.organization_id
                      AND s.id=work_prompt_operations.work_session_id));
DROP POLICY IF EXISTS operation_author ON app.work_prompt_operations;
CREATE POLICY operation_author ON app.work_prompt_operations AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (SELECT FROM app.work_prompts p
    WHERE p.organization_id=work_prompt_operations.organization_id
      AND p.work_session_id=work_prompt_operations.work_session_id AND p.id=work_prompt_operations.prompt_id
      AND (work_prompt_operations.verb NOT IN ('submit','start') OR
       (p.operation_id=work_prompt_operations.operation_id AND p.author_user_id=work_prompt_operations.user_id
        AND ((work_prompt_operations.actor_kind='user' AND p.author_agent_id IS NULL)
          OR (work_prompt_operations.actor_kind='agent' AND p.author_agent_id=work_prompt_operations.actor_id))))));
DROP POLICY IF EXISTS audience_backstop ON app.work_prompt_revisions;
CREATE POLICY audience_backstop ON app.work_prompt_revisions AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT FROM app.work_sessions s WHERE s.organization_id=work_prompt_revisions.organization_id
                  AND s.id=work_prompt_revisions.work_session_id));
DROP POLICY IF EXISTS revision_actor ON app.work_prompt_revisions;
CREATE POLICY revision_actor ON app.work_prompt_revisions AS RESTRICTIVE FOR INSERT
  WITH CHECK (actor_user_id=nullif(current_setting('app.user_id',true),'')::uuid);

-- Only a scoped session decision can seed an allowance. In particular an older
-- affirmative approval with no recorded attempt can never authorize a reuse.
DROP POLICY IF EXISTS audience_backstop ON app.work_session_allowances;
CREATE POLICY audience_backstop ON app.work_session_allowances AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT FROM app.work_sessions s WHERE s.organization_id=work_session_allowances.organization_id
                  AND s.id=work_session_allowances.work_session_id));
DROP POLICY IF EXISTS allowance_approval ON app.work_session_allowances;
CREATE POLICY allowance_approval ON app.work_session_allowances AS RESTRICTIVE FOR INSERT
  WITH CHECK (granted_by=nullif(current_setting('app.user_id',true),'')::uuid AND EXISTS (
    SELECT FROM app.work_approvals a WHERE a.organization_id=work_session_allowances.organization_id
      AND a.id=work_session_allowances.approval_id AND a.work_session_id=work_session_allowances.work_session_id
      AND a.device_id=work_session_allowances.device_id AND a.device_generation=work_session_allowances.device_generation
      AND a.attempt_id IS NOT NULL AND a.tool=work_session_allowances.tool
      AND a.status='approved' AND a.decision='session' AND a.decided_by=work_session_allowances.granted_by
      AND a.decided_at<=a.deadline));
DROP POLICY IF EXISTS allowance_revoke ON app.work_session_allowances;
CREATE POLICY allowance_revoke ON app.work_session_allowances AS RESTRICTIVE FOR UPDATE
  USING (revoked_at IS NULL) WITH CHECK (revoked_at IS NOT NULL AND retirement_command_id IS NOT NULL);
DROP POLICY IF EXISTS audience_backstop ON app.work_session_retirements;
CREATE POLICY audience_backstop ON app.work_session_retirements AS RESTRICTIVE FOR ALL
  USING (EXISTS (SELECT FROM app.work_sessions s WHERE s.organization_id=work_session_retirements.organization_id
                  AND s.id=work_session_retirements.work_session_id))
  WITH CHECK (EXISTS (SELECT FROM app.device_commands c WHERE c.organization_id=work_session_retirements.organization_id
                       AND c.work_session_id=work_session_retirements.work_session_id
                       AND c.device_id=work_session_retirements.device_id
                       AND c.id=work_session_retirements.command_id AND c.kind='session.stop'));
DROP POLICY IF EXISTS retirement_open ON app.work_session_retirements;
CREATE POLICY retirement_open ON app.work_session_retirements AS RESTRICTIVE FOR INSERT
  WITH CHECK (confirmed_at IS NULL);
DROP POLICY IF EXISTS retirement_confirm ON app.work_session_retirements;
CREATE POLICY retirement_confirm ON app.work_session_retirements AS RESTRICTIVE FOR UPDATE
  USING (confirmed_at IS NULL AND nullif(current_setting('app.user_id',true),'') IS NULL)
  WITH CHECK (confirmed_at IS NOT NULL AND nullif(current_setting('app.user_id',true),'') IS NULL);

-- Preserve the original actor, operation, timestamp, delivery request and approval
-- target. Field grants also protect a row when a client happens to write the same value.
REVOKE UPDATE ON app.work_prompts, app.work_approvals FROM ocw_app;
GRANT UPDATE (body, status, position, priority, run_next, version, dispatched_at, completed_at,
              execution_mode, permission_mode, account_switches, title_renamed_at,
              steered_into, execution_grant, learning_input, learning_feedback,
              learning_skill_version_id, applied_skill_version_id) ON app.work_prompts TO ocw_app;
GRANT UPDATE (status, decision, decided_by, decided_at, comment, decision_command_id)
  ON app.work_approvals TO ocw_app;

-- The following decisions require the approval and allowance columns introduced in 10-11.
-- For a locked session return a cap, never another person's draft, grant, or pending request.
CREATE OR REPLACE FUNCTION app.work_session_consent(p_session uuid,p_author uuid)
RETURNS TABLE(required boolean, missing boolean, eligible boolean, ceiling text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT b.project_id IS NOT NULL, b.project_id IS NOT NULL AND ((b.id IS NULL AND b.eligible IS NOT TRUE) OR EXISTS (
           SELECT FROM app.work_session_admissions a
            WHERE a.organization_id=s.organization_id AND a.id=b.id
              AND a.state IN ('pending','accepted','promoting') AND a.intent @> '{"_reattach":true}'::jsonb
         )), b.eligible, coalesce(b.max_mode,b.permission_mode)
    FROM app.work_sessions s
    LEFT JOIN LATERAL app._work_session_binding(s.id,p_author) b ON true
   WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND s.id=p_session
     AND (nullif(current_setting('app.user_id',true),'') IS NULL
       OR app.work_session_access(p_session,nullif(current_setting('app.user_id',true),'')::uuid)
         && ARRAY['creator','creator_left','device_owner','viewer','admin']::text[])
     AND (p_author=s.created_by OR p_author=nullif(current_setting('app.user_id',true),'')::uuid
       OR EXISTS (SELECT FROM app.work_prompts w WHERE w.organization_id=s.organization_id
          AND w.work_session_id=s.id AND w.author_user_id=p_author
          AND w.status IN ('queued','dispatched','running'))
       -- A positive answer and its one-call device command bind a second controller.
       -- The system may recheck them during dispatch and while their grant remains live.
       OR (nullif(current_setting('app.user_id',true),'') IS NULL AND EXISTS (
         SELECT FROM app.work_approvals a JOIN app.device_commands c
           ON c.organization_id=a.organization_id AND c.work_session_id=a.work_session_id
          AND c.device_id=a.device_id AND c.id=a.decision_command_id AND c.kind='approval.resolve'
          AND c.payload->>'approvalId'=a.id::text AND c.payload->>'decision'='once'
          AND c.status IN ('pending','sent','acked')
         WHERE a.organization_id=s.organization_id AND a.work_session_id=s.id AND a.device_id=s.device_id
           AND a.status='approved' AND a.decision IN ('once','session') AND a.decided_by=p_author
           AND a.attempt_id IS NOT NULL AND a.decided_at<=a.deadline AND a.tool=a.request->>'tool'
           AND (a.deadline>now() OR EXISTS (
             SELECT FROM app.work_session_allowances g WHERE g.organization_id=a.organization_id
              AND g.work_session_id=s.id AND g.approval_id=a.id AND g.granted_by=p_author AND g.revoked_at IS NULL
           ))
       ))
       -- Only a system recheck can look up another controller. A steering attempt
       -- needs its outstanding server-authored command. An edit or move must
       -- still be the latest successful decision for that action on this prompt.
       OR (nullif(current_setting('app.user_id',true),'') IS NULL AND EXISTS (
         SELECT FROM app.work_prompts w
          WHERE w.organization_id=s.organization_id AND w.work_session_id=s.id
            AND w.status IN ('queued','dispatched','running')
            AND ((w.steered_into IS NOT NULL AND EXISTS (
              SELECT FROM app.device_commands c
               WHERE c.organization_id=s.organization_id AND c.work_session_id=s.id
                 AND c.device_id=s.device_id AND c.kind='prompt' AND c.status IN ('pending','sent')
                 AND c.created_at=w.dispatched_at AND c.payload->>'promptId'=w.id::text
                 AND c.payload->>'delivery'='steer'
                 AND c.payload #>> '{promptAuthority,into}'=w.steered_into::text
                 AND c.payload #>> '{promptAuthority,controller}'=p_author::text))
              OR EXISTS (
                SELECT FROM (
                  SELECT DISTINCT ON (e.action) e.user_id
                    FROM app.audit_events e
                   WHERE e.organization_id=s.organization_id AND e.session_id=s.id::text
                     AND e.resource_type='work_prompt' AND e.resource_id=w.id::text
                     AND e.action IN ('work_prompt.edited','work_prompt.reordered') AND e.result='success'
                   ORDER BY e.action,e.occurred_at DESC,e.id DESC
                ) latest WHERE latest.user_id=p_author
              ))
       )))
$fn$;
REVOKE ALL ON FUNCTION app.work_session_consent(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_session_consent(uuid,uuid) TO ocw_app;

-- ADR-0158: a session moves to another agent between turns. The owner of the host consented per agent (ADR-0085), so an
-- activated admission follows only onto the owner's live standing grant for the new agent and the same requester. An
-- approval of one start, or a grandfathered session, covers the agent it named and no other. `allowed` says whether the
-- consent holds, `ceiling` its highest mode (null = no host consent is involved). With `p_mode` the row also takes the
-- mode decided for the new agent, never above that ceiling: delivery compares a first start with exactly that mode.
-- `work_session_consent` decides again on every use; this never extends a deadline or creates an admission.
CREATE OR REPLACE FUNCTION app.switch_work_admission(p_session uuid,p_runtime text,p_mode text)
RETURNS TABLE(allowed boolean, ceiling text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  a app.work_session_admissions%ROWTYPE;
  g record;
  modes CONSTANT text[] := ARRAY['plan','default','acceptEdits','auto','fullAccess'];
BEGIN
  IF p_runtime IS NULL OR p_runtime NOT IN ('claude-code','codex') OR p_mode<>ALL(modes) OR NOT EXISTS (
    SELECT FROM app.work_sessions s
     WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.id=p_session
       AND s.started_by_agent_id IS NULL AND s.folder_preparation_id IS NULL AND s.status<>'archived'
       AND (nullif(current_setting('app.user_id',true),'') IS NULL
         OR app.work_session_access(p_session,nullif(current_setting('app.user_id',true),'')::uuid)
           && ARRAY['creator','creator_left','device_owner','viewer','admin']::text[])
     FOR UPDATE OF s
  ) THEN
    RETURN QUERY SELECT false, NULL::text;
    RETURN;
  END IF;
  SELECT * INTO a FROM app.work_session_admissions r
   WHERE r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND r.session_id=p_session
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT true, NULL::text;
    RETURN;
  END IF;
  IF a.state<>'activated' OR a.activated_session_id IS DISTINCT FROM p_session OR a.grant_id IS NULL THEN
    RETURN QUERY SELECT a.runtime=p_runtime AND a.state='activated', a.permission_mode;
    RETURN;
  END IF;
  -- A session assigned to somebody else keeps its first requester here, and only that person may start it afresh.
  IF EXISTS (SELECT FROM app.work_sessions s WHERE s.organization_id=a.organization_id AND s.id=p_session
               AND s.created_by<>a.requester_id) THEN
    RETURN QUERY SELECT false, NULL::text;
    RETURN;
  END IF;
  SELECT h.id,h.revision,h.max_mode INTO g
    FROM app._work_host_authority(a.project_id,p_runtime,a.requester_id) h
   ORDER BY array_position(modes,h.max_mode) DESC, h.id
   LIMIT 1;
  IF NOT FOUND OR array_position(modes,p_mode)>array_position(modes,g.max_mode) THEN
    RETURN QUERY SELECT false, NULL::text;
    RETURN;
  END IF;
  UPDATE app.work_session_admissions r
     SET runtime=p_runtime, permission_mode=coalesce(p_mode,r.permission_mode), grant_id=g.id,
         grant_revision=g.revision, updated_at=clock_timestamp()
   WHERE r.organization_id=a.organization_id AND r.session_id=a.session_id;
  RETURN QUERY SELECT true, g.max_mode;
END $fn$;
REVOKE ALL ON FUNCTION app.switch_work_admission(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.switch_work_admission(uuid,text,text) TO ocw_app;

-- The signed socket's system transaction can compare the exact admission for an outstanding
-- command. It cannot list drafts, read input, or choose a different requester or grant.
CREATE OR REPLACE FUNCTION app.work_command_admission(p_device uuid, p_command uuid)
RETURNS TABLE(id uuid, revision integer, owner_id uuid, generation integer, requester_id uuid, author_id uuid,
              project_id uuid, unit_id uuid, runtime text, permission_mode text, first_prompt_id uuid,
              grant_id uuid, grant_revision integer, max_mode text, eligible boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT b.id,b.revision,b.owner_id,b.generation,b.requester_id,b.author_id,b.project_id,b.unit_id,
         b.runtime,b.permission_mode,b.first_prompt_id,b.grant_id,b.grant_revision,b.max_mode,
         b.eligible AND s.device_id=p_device AND
         (c.kind<>'session.start' OR EXISTS (
           SELECT FROM app.projects p WHERE p.organization_id=c.organization_id
             AND p.id=b.project_id AND p.device_id=p_device AND p.local_id=c.payload->>'projectLocalId'
         )) AND (c.kind<>'prompt' OR b.first_prompt_id::text IS DISTINCT FROM c.payload->>'promptId'
                   OR b.author_id=b.requester_id)
    FROM app.device_commands c
    JOIN app.work_sessions s ON s.organization_id=c.organization_id AND s.id=c.work_session_id
    -- Prompt authority belongs to its current author, even if the sponsor later leaves.
    -- User configuration, diff and approval commands carry their own server-side identity.
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN c.kind='prompt' THEN (
          SELECT w.author_user_id FROM app.work_prompts w
           WHERE w.organization_id=c.organization_id AND w.work_session_id=c.work_session_id
             AND w.id::text=c.payload->>'promptId' FOR SHARE OF w
        )
        WHEN c.kind='approval.resolve' THEN (
          SELECT a.decided_by FROM app.work_approvals a
           WHERE a.organization_id=c.organization_id AND a.work_session_id=c.work_session_id
             AND a.id::text=c.payload->>'approvalId' AND a.status='approved'
             AND a.device_id=c.device_id AND a.decision_command_id=c.id
             AND a.attempt_id IS NOT NULL AND a.decided_at<=a.deadline AND a.deadline>clock_timestamp()
             AND a.decision IN ('once','session') AND c.payload->>'decision'='once' FOR SHARE OF a
        )
        WHEN c.kind='session.configure' AND c.payload->>'reason' IN ('user','slash_command')
          THEN (SELECT user_id FROM app.org_members WHERE organization_id=c.organization_id
                  AND user_id::text=c.payload->>'configurationAuthorId')
        WHEN c.kind='diff.request' AND c.payload ? 'diffViewerId'
          THEN (SELECT user_id FROM app.org_members WHERE organization_id=c.organization_id
                  AND user_id::text=c.payload->>'diffViewerId')
        ELSE s.created_by END AS user_id
    ) actor
    CROSS JOIN LATERAL app._work_session_binding(s.id,actor.user_id) b
   WHERE nullif(current_setting('app.user_id',true),'') IS NULL
     AND c.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND c.id=p_command AND c.device_id=p_device AND c.status IN ('pending','sent')
     AND (c.kind IN ('session.start','prompt','session.title','session.configure',
                     'diff.request','session.file.write','session.file.read')
       OR (c.kind='approval.resolve' AND c.payload->>'decision' IS DISTINCT FROM 'deny'))
$fn$;
REVOKE ALL ON FUNCTION app.work_command_admission(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_command_admission(uuid,uuid) TO ocw_app;

-- Approval expiry discovers only tenant IDs. Recheck every decision under
-- the session lock with the tenant role before expiring or withdrawing it.
CREATE OR REPLACE FUNCTION app.due_work_approval_orgs(p_after uuid)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT x.organization_id FROM (
    SELECT a.organization_id FROM app.work_approvals a
      WHERE a.status='pending' AND (a.deadline IS NULL OR a.deadline<=now())
    UNION SELECT a.organization_id FROM app.work_approvals a
      JOIN app.device_commands c ON c.organization_id=a.organization_id AND c.id=a.decision_command_id
      WHERE c.status IN ('pending','sent') AND a.deadline<=now()
    UNION SELECT a.organization_id FROM app.work_session_allowances a
      JOIN app.work_sessions s ON s.organization_id=a.organization_id AND s.id=a.work_session_id
      WHERE a.revoked_at IS NULL AND s.status NOT IN ('archived','failed','completed')
    UNION SELECT a.organization_id FROM app.work_approvals a
      JOIN app.work_sessions s ON a.organization_id=s.organization_id AND a.work_session_id=s.id
      WHERE a.decision='session' AND a.attempt_id IS NULL AND s.status NOT IN ('archived','failed','completed')
        AND NOT EXISTS (SELECT FROM app.work_session_retirements r WHERE r.organization_id=a.organization_id
          AND r.work_session_id=s.id AND r.created_at>=coalesce(a.decided_at,a.created_at))
  ) x WHERE p_after IS NULL OR x.organization_id>p_after
    ORDER BY x.organization_id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.due_work_approval_orgs(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_work_approval_orgs(uuid) TO ocw_app;

-- Phase 10-21 private follows. Only an active reader can manage their own row.
-- The application decides work_session.read under the session lock. The database
-- independently checks the owner's audience and never admits an actorless write.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app.work_session_follows FROM ocw_app;
GRANT INSERT (organization_id, work_session_id, user_id), UPDATE (revoked_at)
  ON app.work_session_follows TO ocw_app;
DROP POLICY IF EXISTS follow_owner ON app.work_session_follows;
CREATE POLICY follow_owner ON app.work_session_follows AS RESTRICTIVE FOR ALL
  USING (user_id = nullif(current_setting('app.user_id',true),'')::uuid
    AND EXISTS (SELECT FROM app.work_sessions s WHERE s.organization_id=work_session_follows.organization_id
                AND s.id=work_session_follows.work_session_id));

-- Only a change of state advances the revision. Cancellation keeps the old epoch
-- for stale-reference checks. A new subscription cannot inherit an old delivery.
CREATE OR REPLACE FUNCTION app.work_follow_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF (OLD.revoked_at IS NULL) = (NEW.revoked_at IS NULL) THEN RETURN NULL; END IF;
  NEW.revision := OLD.revision + 1;
  IF NEW.revoked_at IS NULL THEN
    NEW.epoch := uuidv7();
    NEW.started_at := clock_timestamp();
  ELSE
    NEW.revoked_at := greatest(OLD.started_at,clock_timestamp());
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.work_follow_transition() FROM PUBLIC;
CREATE OR REPLACE TRIGGER work_follow_transition BEFORE UPDATE OF revoked_at ON app.work_session_follows
  FOR EACH ROW EXECUTE FUNCTION app.work_follow_transition();

-- Only a background tenant transaction can enumerate candidates. No history,
-- names or other sessions. Each candidate still needs a live resolver decision.
CREATE OR REPLACE FUNCTION app.work_session_followers(p_session uuid,p_after uuid DEFAULT NULL)
RETURNS TABLE(user_id uuid,epoch uuid,started_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT f.user_id,f.epoch,f.started_at FROM app.work_session_follows f
    JOIN app.org_members m ON m.organization_id=f.organization_id AND m.user_id=f.user_id
   WHERE nullif(current_setting('app.user_id',true),'') IS NULL
     AND f.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
     AND f.work_session_id=p_session AND f.revoked_at IS NULL AND m.deactivated_at IS NULL
     AND (p_after IS NULL OR f.user_id>p_after)
     AND app.work_session_access(p_session,f.user_id) && ARRAY['creator','creator_left','viewer','device_owner','admin']
   ORDER BY f.user_id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.work_session_followers(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.work_session_followers(uuid,uuid) TO ocw_app;

-- Read-state transitions cannot retarget an existing notice or turn it into a follow.
CREATE OR REPLACE FUNCTION app.protect_follow_notice() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF (OLD.kind='work_session.follow' OR NEW.kind='work_session.follow') AND
    (OLD.organization_id,OLD.user_id,OLD.kind,OLD.link_ref_id,OLD.source_ref_id,OLD.dedupe_key)
    IS DISTINCT FROM
    (NEW.organization_id,NEW.user_id,NEW.kind,NEW.link_ref_id,NEW.source_ref_id,NEW.dedupe_key)
  THEN RAISE EXCEPTION 'Follow source is immutable' USING ERRCODE='check_violation'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.protect_follow_notice() FROM PUBLIC;
CREATE OR REPLACE TRIGGER protect_follow_notice BEFORE UPDATE OF organization_id,user_id,kind,link_ref_id,source_ref_id,dedupe_key
  ON app.notices FOR EACH ROW EXECUTE FUNCTION app.protect_follow_notice();

-- End a subscription on loss, even if the next API request is a regrant. Read the
-- final audience at commit so replacing a set of grants atomically preserves
-- people who remain readers. This can only retire a follow, never grant a right.
CREATE OR REPLACE FUNCTION app.retire_work_follows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE
  caller_org text := current_setting('app.organization_id',true);
  org uuid := CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
  person uuid;
  target uuid;
  host uuid;
  project uuid;
  team_project uuid;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'permission_rules' THEN
      IF NEW.effect <> 'deny' OR NEW.permission NOT IN ('work_session.read','work_session.*')
        OR NEW.tool IS NOT NULL OR NEW.path_prefix IS NOT NULL OR NEW.subject_kind='agent'
      THEN RETURN NULL; END IF;
    WHEN 'org_members','unit_memberships' THEN person:=CASE WHEN TG_OP='INSERT' THEN NEW.user_id ELSE OLD.user_id END;
    WHEN 'work_sessions' THEN target:=OLD.id;
    WHEN 'work_session_grants','workspace_mcp_audience' THEN target:=OLD.work_session_id;
    WHEN 'devices' THEN host:=OLD.id;
    WHEN 'device_grants' THEN host:=OLD.device_id;
    WHEN 'project_grants' THEN project:=OLD.project_id;
    WHEN 'work_project_repos' THEN project:=CASE WHEN TG_OP='INSERT' THEN NEW.project_id ELSE OLD.project_id END;
    WHEN 'work_project_teams' THEN team_project:=OLD.project_unit_id;
    WHEN 'org_units' THEN NULL;
    ELSE RETURN NULL;
  END CASE;
  -- Maintenance and cascades can lack a tenant context. Scope this recheck to
  -- the affected row and restore the transaction's original value afterwards.
  IF caller_org IS DISTINCT FROM org::text THEN PERFORM set_config('app.organization_id',org::text,true); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('work-follow:'||org::text,0));
  UPDATE app.work_session_follows f SET revoked_at=clock_timestamp()
    FROM app.work_sessions s
    LEFT JOIN app.work_project_repos p ON p.organization_id=s.organization_id AND p.project_id=s.project_id
    LEFT JOIN app.org_units u ON u.organization_id=p.organization_id AND u.id=p.unit_id
   WHERE f.organization_id=org AND s.organization_id=org AND s.id=f.work_session_id AND f.revoked_at IS NULL
     AND (person IS NULL OR f.user_id=person) AND (target IS NULL OR f.work_session_id=target)
     AND (host IS NULL OR s.device_id=host) AND (project IS NULL OR s.project_id=project)
     AND (team_project IS NULL OR p.unit_id=team_project)
     AND (
       NOT (app.work_session_access(f.work_session_id,f.user_id)
         && ARRAY['creator','creator_left','device_owner','viewer','admin'])
       OR EXISTS (
         -- An explicit deny can withdraw read without changing the audience.
         SELECT FROM app.permission_rules r JOIN app.org_members m ON m.organization_id=r.organization_id
          WHERE r.organization_id=org AND m.user_id=f.user_id AND r.effect='deny'
            AND r.permission IN ('work_session.read','work_session.*') AND r.path_prefix IS NULL AND r.tool IS NULL
            AND (r.subject_kind='everyone' OR (r.subject_kind='role' AND r.subject_id=m.role)
                 OR (r.subject_kind='user' AND r.subject_id=m.user_id::text))
            AND (r.scope_unit_id IS NULL OR r.scope_unit_id=ANY(u.path) OR EXISTS (
              SELECT FROM app.unit_memberships um JOIN app.org_units mu ON mu.organization_id=um.organization_id AND mu.id=um.unit_id
               WHERE um.organization_id=org AND um.user_id=m.user_id AND r.scope_unit_id=ANY(mu.path)
            ))
       )
     );
  IF caller_org IS DISTINCT FROM org::text THEN PERFORM set_config('app.organization_id',coalesce(caller_org,''),true); END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_work_follows() FROM PUBLIC,ocw_app;

DROP TRIGGER IF EXISTS retire_work_follows ON app.work_sessions;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER UPDATE OF visibility,created_by,mcp_bound ON app.work_sessions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.work_session_grants;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER DELETE OR UPDATE OF revoked_at ON app.work_session_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.workspace_mcp_audience;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER DELETE ON app.workspace_mcp_audience
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.org_members;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER UPDATE OF deactivated_at,role ON app.org_members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.unit_memberships;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER INSERT OR UPDATE OR DELETE ON app.unit_memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.org_units;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER UPDATE OF path ON app.org_units
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.devices;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER UPDATE OF shared,owner_user_id ON app.devices
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.device_grants;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER DELETE OR UPDATE OF revoked_at ON app.device_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.work_project_repos;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER INSERT OR UPDATE OR DELETE ON app.work_project_repos
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.work_project_teams;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER DELETE OR UPDATE ON app.work_project_teams
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
DROP TRIGGER IF EXISTS retire_work_follows ON app.permission_rules;
CREATE CONSTRAINT TRIGGER retire_work_follows AFTER INSERT OR UPDATE ON app.permission_rules
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();

-- Phase 10-25 completed archive. Discover tenant IDs only. Policy, folder,
-- admission and outstanding work are decided again inside the tenant lock.
CREATE OR REPLACE FUNCTION app.due_work_archive_orgs(p_after uuid)
RETURNS TABLE (organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p.organization_id FROM app.work_zone_policies p
    WHERE p.completed_archive_days IS NOT NULL
      AND (p_after IS NULL OR p.organization_id>p_after)
      AND EXISTS (SELECT FROM app.work_sessions s WHERE s.organization_id=p.organization_id
        AND s.status='completed' AND s.completed_at IS NOT NULL
        AND s.completed_at<=statement_timestamp()-p.completed_archive_days*interval '24 hours')
    ORDER BY p.organization_id LIMIT 100
$fn$;
REVOKE ALL ON FUNCTION app.due_work_archive_orgs(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_work_archive_orgs(uuid) TO ocw_app;

-- Phase 12-05 artifact policy (ADR-0095). Revision one represents the absent
-- row as well as an upgraded or newly inserted default. Only an actual artifact
-- change advances it. Older writers can still update unrelated settings.
CREATE OR REPLACE FUNCTION app.check_artifact_policy_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  old_mode text := 'disabled';
  old_days integer := 30;
  revision bigint := 1;
  disabled_revision integer := 0;
BEGIN
  IF TG_OP='UPDATE' THEN
    old_mode := OLD.artifact_storage_mode;
    old_days := OLD.artifact_retention_days;
    revision := OLD.artifact_policy_revision;
    disabled_revision := OLD.artifact_disabled_revision;
  END IF;
  IF (NEW.artifact_storage_mode,NEW.artifact_retention_days) IS DISTINCT FROM (old_mode,old_days) THEN
    revision := revision + 1;
  END IF;
  IF old_mode <> 'disabled' AND NEW.artifact_storage_mode='disabled' THEN
    disabled_revision := revision;
  END IF;
  IF NEW.artifact_policy_revision <> revision OR NEW.artifact_disabled_revision <> disabled_revision THEN
    RAISE EXCEPTION 'invalid artifact policy revision' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.check_artifact_policy_revision() FROM PUBLIC, ocw_app;

-- Checking the resulting row after an upsert preserves older clients' partial inserts.
-- Intermediate upgrade rehearsals also apply post-migrate before these columns exist.
DO $block$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_attribute WHERE attrelid='app.work_zone_policies'::regclass
    AND attname='artifact_policy_revision' AND NOT attisdropped) THEN
    DROP TRIGGER IF EXISTS check_artifact_policy_revision ON app.work_zone_policies;
    CREATE TRIGGER check_artifact_policy_revision AFTER INSERT OR UPDATE ON app.work_zone_policies
      FOR EACH ROW EXECUTE FUNCTION app.check_artifact_policy_revision();
    REVOKE DELETE, TRUNCATE ON app.work_zone_policies FROM ocw_app;
  END IF;
END
$block$;

-- Phase 12-09 session artifacts. The transfer owns both private destinations before any
-- external I/O. This trigger runs only for an inserted row, never for ON CONFLICT DO NOTHING.
CREATE OR REPLACE FUNCTION app.reserve_artifact_children() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF cardinality(NEW.recipient_ids) > 100 THEN
    RAISE EXCEPTION 'invalid recipient count' USING ERRCODE='23514';
  END IF;
  INSERT INTO app.session_artifact_shares
    (organization_id,work_session_id,transfer_id,actor_id,artifact_id,version,recipient_id)
    SELECT NEW.organization_id,NEW.work_session_id,NEW.id,NEW.actor_id,NEW.artifact_id,NEW.version,recipient
      FROM unnest(NEW.recipient_ids) AS member(recipient);
  INSERT INTO app.session_artifact_cleanup
    (organization_id,work_session_id,transfer_id,kind,object_id,due_at)
    VALUES (NEW.organization_id,NEW.work_session_id,NEW.id,'staging',NEW.staging_id,NEW.expires_at),
           (NEW.organization_id,NEW.work_session_id,NEW.id,'candidate',NEW.candidate_id,NEW.expires_at);
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.reserve_artifact_children() FROM PUBLIC, ocw_app;

-- Keep the authorization receipt stable even when a worker takes over an interrupted attempt.
CREATE OR REPLACE FUNCTION app.check_artifact_transfer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NEW.retire_at > OLD.retire_at OR NEW.expires_at > OLD.expires_at
    OR (NEW.organization_id,NEW.id,NEW.work_session_id,NEW.actor_id,NEW.project_id,NEW.device_id,
        NEW.operation_id,NEW.request_hash,NEW.checkout_generation,NEW.device_generation,NEW.connection_id,
        NEW.policy_revision,NEW.retention_days,
        NEW.artifact_id,NEW.version,NEW.created_at)
      IS DISTINCT FROM
       (OLD.organization_id,OLD.id,OLD.work_session_id,OLD.actor_id,OLD.project_id,OLD.device_id,
        OLD.operation_id,OLD.request_hash,OLD.checkout_generation,OLD.device_generation,OLD.connection_id,
        OLD.policy_revision,OLD.retention_days,
        OLD.artifact_id,OLD.version,OLD.created_at)
    -- After every owned name is confirmed absent, permit exactly one content-free
    -- replacement of the private fields. Operation identity stays immutable.
    OR ((NEW.selection,NEW.source,NEW.recipient_ids) IS DISTINCT FROM (OLD.selection,OLD.source,OLD.recipient_ids)
      AND NOT (OLD.status IN ('failed','retired') AND NEW.status=OLD.status
        AND NEW.selection=jsonb_build_object('path','','expiresAt','','identity',repeat('0',43))
        AND NEW.source='{}'::jsonb AND NEW.recipient_ids=ARRAY[OLD.actor_id]
        AND NEW.key_ref IS NULL AND NEW.manifest IS NULL AND NEW.receipt_id IS NULL AND NEW.ack_receipt_id IS NULL
        AND NOT EXISTS (SELECT FROM app.session_artifact_cleanup q
          WHERE q.organization_id=OLD.organization_id AND q.transfer_id=OLD.id AND q.deleted_at IS NULL)))
    OR (OLD.command_id IS NOT NULL AND NEW.command_id IS DISTINCT FROM OLD.command_id)
    OR (OLD.status='published' AND NEW.status NOT IN ('published','retired'))
    OR (OLD.status IN ('failed','retired') AND NEW.status<>OLD.status) THEN
    RAISE EXCEPTION 'invalid artifact transfer change' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.check_artifact_transfer() FROM PUBLIC, ocw_app;

-- Application roles cannot update a publication. Once its bytes are gone,
-- only a fully retired card's immutable foreign key can outlive its metadata.
CREATE OR REPLACE FUNCTION app.check_artifact_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP='UPDATE' AND to_regclass('app.work_result_cards') IS NOT NULL THEN
    IF (NEW.filename,NEW.content_type,NEW.size_bytes,NEW.sha256)=('retired','text/plain',0,repeat('0',64))
      AND (to_jsonb(NEW)-ARRAY['filename','content_type','size_bytes','sha256'])
          =(to_jsonb(OLD)-ARRAY['filename','content_type','size_bytes','sha256'])
      AND EXISTS (SELECT FROM app.work_result_cards r WHERE r.retired_at IS NOT NULL
          AND (r.organization_id,r.work_session_id,r.artifact_id,r.artifact_version,r.initiator_id)
            =(OLD.organization_id,OLD.work_session_id,OLD.id,OLD.version,OLD.actor_id))
      AND EXISTS (SELECT FROM app.session_artifact_transfers t
          WHERE t.organization_id=OLD.organization_id AND t.id=OLD.transfer_id AND t.status='retired')
      AND NOT EXISTS (SELECT FROM app.session_artifact_cleanup q
          WHERE q.organization_id=OLD.organization_id AND q.transfer_id=OLD.transfer_id AND q.deleted_at IS NULL)
    THEN RETURN NEW; END IF;
  END IF;
  IF TG_OP<>'INSERT' OR NOT EXISTS (
    SELECT FROM app.session_artifact_transfers t
      WHERE (t.organization_id,t.work_session_id,t.id,t.actor_id,t.artifact_id,t.version)=
            (NEW.organization_id,NEW.work_session_id,NEW.transfer_id,NEW.actor_id,NEW.id,NEW.version)
        AND t.status='published' AND t.retire_at>NEW.published_at
        AND t.manifest->>'sha256'=NEW.sha256 AND t.manifest->>'contentType'=NEW.content_type
        AND (t.manifest->>'sizeBytes')::int=NEW.size_bytes
        AND regexp_replace(t.selection->>'path','^.*/','')=NEW.filename
  ) THEN
    RAISE EXCEPTION 'invalid artifact publication' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION app.check_artifact_publication() FROM PUBLIC, ocw_app;

-- This predicate never reveals another viewer's access or a pending transfer. Avoid a
-- recursive transfer/share policy by checking the exact publication and audience together.
CREATE OR REPLACE FUNCTION app.session_artifact_visible(p_session uuid,p_artifact uuid,p_version integer)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  viewer uuid := app.private_actor();
BEGIN
  IF org IS NULL OR viewer IS NULL OR NOT
    (app.work_session_access(p_session,viewer) && ARRAY['creator','viewer','device_owner','admin']) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT FROM app.session_artifacts a
    JOIN app.session_artifact_transfers t ON t.organization_id=a.organization_id AND t.id=a.transfer_id
    JOIN app.work_zone_policies p ON p.organization_id=a.organization_id
    JOIN app.work_sessions w ON w.organization_id=a.organization_id AND w.id=a.work_session_id
      AND w.device_id=t.device_id AND w.project_id=t.project_id
    JOIN app.devices d ON d.organization_id=w.organization_id AND d.id=w.device_id AND d.revoked_at IS NULL
    LEFT JOIN app.work_session_admissions admission ON admission.organization_id=w.organization_id
      AND admission.session_id=w.id
    WHERE a.organization_id=org AND a.work_session_id=p_session AND a.id=p_artifact AND a.version=p_version
      AND ((admission.id IS NULL AND d.owner_user_id=w.created_by) OR
        (admission.owner_user_id=d.owner_user_id AND admission.device_id=d.id AND admission.state='activated'))
      AND t.status='published' AND t.retire_at>statement_timestamp()
      AND p.artifact_storage_mode<>'disabled' AND t.policy_revision>p.artifact_disabled_revision
      AND t.policy_revision<=p.artifact_policy_revision
      AND a.published_at+p.artifact_retention_days*interval '24 hours'>statement_timestamp()
      AND (a.actor_id=viewer OR EXISTS (
        SELECT FROM app.session_artifact_shares s WHERE s.organization_id=org AND s.artifact_id=a.id
          AND s.version=a.version AND s.recipient_id=viewer AND s.state='active'))
  );
END
$fn$;
REVOKE ALL ON FUNCTION app.session_artifact_visible(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.session_artifact_visible(uuid,uuid,integer) TO ocw_app;

-- The transfer is publisher-private. Expose only a visible version's cutoff,
-- revision and exact binding. A publisher without an explicit recipient share
-- is bound to the immutable publication receipt, never to session ownership.
CREATE OR REPLACE FUNCTION app.session_artifact_binding(p_session uuid,p_artifact uuid,p_version integer)
RETURNS TABLE(share_id uuid,generation integer,policy_revision integer,retire_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  viewer uuid := app.private_actor();
BEGIN
  IF org IS NULL OR viewer IS NULL OR NOT app.session_artifact_visible(p_session,p_artifact,p_version) THEN RETURN; END IF;
  RETURN QUERY SELECT coalesce(s.id,t.id),coalesce(s.generation,1),t.policy_revision,t.retire_at
    FROM app.session_artifacts a
    JOIN app.session_artifact_transfers t ON (t.organization_id,t.work_session_id,t.id,t.actor_id,t.artifact_id,t.version)
      =(org,p_session,a.transfer_id,a.actor_id,a.id,a.version)
    JOIN app.session_artifact_cleanup q ON q.organization_id=org AND q.transfer_id=t.id
      AND q.kind='candidate' AND q.object_id=t.candidate_id AND q.deleted_at IS NULL AND q.claim_id IS NULL
    JOIN app.secrets k ON k.organization_id=org AND k.id=t.key_ref AND k.created_by=t.actor_id
      AND k.kind='session_artifact_key' AND k.ciphertext<>'' AND k.iv<>'' AND k.tag<>''
    LEFT JOIN app.session_artifact_shares s ON (s.organization_id,s.work_session_id,s.transfer_id,s.actor_id,s.artifact_id,s.version)
      =(org,p_session,t.id,t.actor_id,t.artifact_id,t.version)
      AND s.recipient_id=viewer AND s.state='active' AND s.published_id=a.id AND s.revoked_at IS NULL
    WHERE (a.organization_id,a.work_session_id,a.id,a.version)=(org,p_session,p_artifact,p_version)
      AND t.status='published' AND t.verification='verified' AND t.ack='accepted' AND t.receipt_id=t.ack_receipt_id
      AND t.manifest->>'sha256'=a.sha256 AND t.manifest->>'contentType'=a.content_type
      AND (t.manifest->>'sizeBytes')::integer=a.size_bytes
      AND (s.id IS NOT NULL OR (a.actor_id=viewer AND NOT EXISTS (
        SELECT FROM app.session_artifact_shares prior WHERE prior.organization_id=org
          AND prior.transfer_id=t.id AND prior.recipient_id=viewer)))
      AND app.work_session_access(p_session,a.actor_id) && ARRAY['creator','viewer','device_owner','admin'];
END
$fn$;
REVOKE ALL ON FUNCTION app.session_artifact_binding(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.session_artifact_binding(uuid,uuid,integer) TO ocw_app;

-- The application authorizes the action and supplies only a one-way digest.
-- Anchor the link to this login, live publication, exact audience and (if
-- supplied) the existing result notice. Never expose a generic writer.
CREATE OR REPLACE FUNCTION app.issue_session_artifact_link(
  p_link uuid,p_session uuid,p_artifact uuid,p_version integer,p_share uuid,p_generation integer,
  p_hash text,p_purpose text,p_deadline timestamptz,p_message uuid,p_origin uuid,p_revision integer
) RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  viewer uuid := app.private_actor();
  login text := nullif(current_setting('app.session_id',true),'');
  item record;
  issued timestamptz;
  cutoff timestamptz;
BEGIN
  IF org IS NULL OR viewer IS NULL OR login IS NULL OR p_link IS NULL OR p_deadline IS NULL
    OR p_purpose IS NULL OR p_purpose NOT IN ('preview','download') OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$'
    OR (p_message IS NULL)<>(p_origin IS NULL) OR (p_message IS NULL)<>(p_revision IS NULL) THEN RETURN NULL; END IF;
  SELECT t.id,t.actor_id INTO item FROM app.session_artifact_transfers t
    WHERE (t.organization_id,t.work_session_id,t.artifact_id,t.version)=(org,p_session,p_artifact,p_version)
      AND t.status='published' FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT least(s.expires_at,p_deadline,b.retire_at) INTO cutoff FROM auth.session s
    CROSS JOIN app.session_artifact_binding(p_session,p_artifact,p_version) b
    WHERE s.id::text=login AND s.user_id=viewer AND s.active_organization_id=org
      AND b.share_id=p_share AND b.generation=p_generation;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_message IS NOT NULL AND NOT EXISTS (
    SELECT FROM app.work_result_cards r JOIN app.messages m
      ON (m.organization_id,m.conversation_id,m.id)=(org,r.conversation_id,r.message_id)
    WHERE (r.organization_id,r.work_session_id,r.artifact_id,r.artifact_version,r.initiator_id)
      =(org,p_session,p_artifact,p_version,item.actor_id)
      AND (r.message_id,r.generation,r.version)=(p_message,p_origin,p_revision)
      AND r.retired_at IS NULL AND m.deleted_at IS NULL AND m.author_kind='system' AND m.author_id IS NULL
      AND (r.launch_message_id IS NULL OR EXISTS (
        SELECT FROM app.work_launch_origins o
        WHERE (o.organization_id,o.work_session_id,o.conversation_id,o.message_id,o.generation)
          =(org,p_session,r.conversation_id,r.launch_message_id,r.launch_generation) AND o.retired_at IS NULL))
    FOR SHARE OF r,m
  ) THEN RETURN NULL; END IF;
  issued:=clock_timestamp();
  cutoff:=least(cutoff,issued+interval '60 seconds');
  IF cutoff<=issued THEN RETURN NULL; END IF;
  -- The publisher's first authorized read materializes its immutable transfer
  -- receipt as a share so the same exact foreign key applies to every link.
  IF item.actor_id=viewer AND p_share=item.id AND p_generation=1 THEN
    INSERT INTO app.session_artifact_shares
      (organization_id,id,work_session_id,transfer_id,actor_id,artifact_id,version,recipient_id,generation,state,published_id,activated_at)
      VALUES(org,item.id,p_session,item.id,viewer,p_artifact,p_version,viewer,1,'active',p_artifact,issued)
      ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO app.session_artifact_links
      (organization_id,id,work_session_id,artifact_id,version,recipient_id,share_id,generation,token_hash,purpose,
       source_message_id,origin_revision,created_at,expires_at)
    VALUES(org,p_link,p_session,p_artifact,p_version,viewer,p_share,p_generation,p_hash,p_purpose,
       p_message,p_revision,issued,cutoff);
  RETURN cutoff;
END
$fn$;
REVOKE ALL ON FUNCTION app.issue_session_artifact_link(uuid,uuid,uuid,integer,uuid,integer,text,text,timestamptz,uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.issue_session_artifact_link(uuid,uuid,uuid,integer,uuid,integer,text,text,timestamptz,uuid,uuid,integer) TO ocw_app;

-- Serialize a publisher's exact change. Only a new row with a higher generation
-- can succeed a revoked recipient. Never revive links or change policy rights.
CREATE OR REPLACE FUNCTION app.change_session_artifact_share(
  p_session uuid,p_artifact uuid,p_version integer,p_recipient uuid,p_share uuid,p_expected integer,p_action text
) RETURNS TABLE(share_id uuid,recipient_id uuid,generation integer,state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := app.private_actor();
  transfer uuid;
  prior record;
  changed timestamptz := clock_timestamp();
BEGIN
  IF org IS NULL OR actor IS NULL OR p_recipient IS NULL OR actor=p_recipient OR p_expected IS NULL
    OR p_action IS NULL OR p_action NOT IN ('grant','revoke') THEN RETURN; END IF;
  SELECT t.id INTO transfer FROM app.session_artifact_transfers t
    WHERE (t.organization_id,t.work_session_id,t.artifact_id,t.version,t.actor_id)=(org,p_session,p_artifact,p_version,actor)
      AND t.status='published' FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM app.session_artifact_binding(p_session,p_artifact,p_version))
    OR NOT app.work_session_access(p_session,actor) && ARRAY['creator','admin'] THEN RETURN; END IF;
  SELECT s.id,s.generation,s.state INTO prior FROM app.session_artifact_shares s
    WHERE s.organization_id=org AND s.transfer_id=transfer AND s.recipient_id=p_recipient
    ORDER BY s.generation DESC LIMIT 1 FOR UPDATE;
  IF prior.id IS DISTINCT FROM p_share OR coalesce(prior.generation,0)<>p_expected THEN RETURN; END IF;
  IF p_action='revoke' THEN
    IF prior.state IS DISTINCT FROM 'active' THEN RETURN; END IF;
    UPDATE app.session_artifact_links l SET revoked_at=changed WHERE l.organization_id=org AND l.share_id=p_share
      AND l.generation=p_expected AND l.revoked_at IS NULL;
    RETURN QUERY UPDATE app.session_artifact_shares s SET state='revoked',revoked_at=changed
      WHERE s.organization_id=org AND s.id=p_share AND s.transfer_id=transfer AND s.recipient_id=p_recipient
        AND s.state='active' AND s.generation=p_expected
      RETURNING s.id,s.recipient_id,s.generation,s.state;
  ELSE
    IF (prior.id IS NOT NULL AND prior.state<>'revoked') OR p_expected>=2147483647
      OR NOT app.work_session_access(p_session,p_recipient) && ARRAY['creator','viewer','device_owner']
      OR (SELECT count(*) FROM app.session_artifact_shares s WHERE s.organization_id=org AND s.transfer_id=transfer
        AND s.state='active' AND s.recipient_id<>actor)>=100 THEN RETURN; END IF;
    RETURN QUERY INSERT INTO app.session_artifact_shares AS s
      (organization_id,work_session_id,transfer_id,actor_id,artifact_id,version,recipient_id,generation,state,published_id,activated_at)
      VALUES (org,p_session,transfer,actor,p_artifact,p_version,p_recipient,p_expected+1,'active',p_artifact,changed)
      RETURNING s.id,s.recipient_id,s.generation,s.state;
  END IF;
END
$fn$;
REVOKE ALL ON FUNCTION app.change_session_artifact_share(uuid,uuid,integer,uuid,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.change_session_artifact_share(uuid,uuid,integer,uuid,uuid,integer,text) TO ocw_app;

-- A publication is queued once, in the publisher's reservation transaction. The caller
-- cannot supply another command or change any of the private transfer facts.
CREATE OR REPLACE FUNCTION app.bind_session_artifact_command(p_transfer uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  UPDATE app.session_artifact_transfers t SET command_id=t.id
    FROM app.device_commands c,app.devices d,app.work_zone_policies p
    WHERE t.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND t.id=p_transfer AND t.actor_id=app.private_actor() AND t.command_id IS NULL
      AND t.status='pending' AND t.attempt_state='reserved' AND least(t.expires_at,t.retire_at)>clock_timestamp()
      AND t.xmin=pg_current_xact_id()::xid AND c.xmin=t.xmin
      AND (c.organization_id,c.work_session_id,c.device_id,c.id)=(t.organization_id,t.work_session_id,t.device_id,t.id)
      AND c.kind='session.artifact.publish' AND c.status='pending'
      AND c.payload=jsonb_build_object('transferId',t.id,'sessionId',t.work_session_id,
          'selectionIdentity',t.selection->>'identity','checkoutGeneration',t.checkout_generation,
          'policyRevision',t.policy_revision,'expiresAt',t.selection->>'expiresAt')
      AND d.organization_id=t.organization_id AND d.id=t.device_id AND d.revoked_at IS NULL
      AND d.identity_state='bound' AND d.key_generation=t.device_generation AND d.current_connection_id=t.connection_id
      AND p.organization_id=t.organization_id AND p.artifact_storage_mode<>'disabled'
      AND p.artifact_policy_revision=t.policy_revision
      AND app.work_session_access(t.work_session_id,t.actor_id) && ARRAY['creator','viewer','device_owner','admin'];
  RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.bind_session_artifact_command(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.bind_session_artifact_command(uuid) TO ocw_app;

-- A failed command can only close its own outstanding transfer. No direct
-- application UPDATE grant, alternate attempt, positive receipt or publication.
CREATE OR REPLACE FUNCTION app.fail_session_artifact_command() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  UPDATE app.session_artifact_transfers t SET status='failed',ack='failed',ack_receipt_id=NULL,claim_until=NULL,
    attempt_state=CASE WHEN t.attempt_id IS NULL THEN 'reserved' ELSE 'abandoned' END,
    failure=CASE WHEN NEW.error IN ('unsupported','unavailable','expired','cancelled','access_denied',
      'source_changed','policy_changed','storage_disabled','too_large','unsafe_content','check_failed',
      'transfer_failed','verification_failed') THEN NEW.error ELSE 'transfer_failed' END
    WHERE t.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND (t.organization_id,t.command_id,t.work_session_id,t.device_id)=
          (NEW.organization_id,NEW.id,NEW.work_session_id,NEW.device_id)
      AND t.id=NEW.id AND t.status='pending'
      AND (app.private_actor() IS NULL OR t.actor_id=app.private_actor());
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.fail_session_artifact_command() FROM PUBLIC, ocw_app;

-- Serialize a short reservation across replicas. Only the original outstanding
-- command can acquire a slot. A retry observes the same attempt and deadline.
CREATE OR REPLACE FUNCTION app.claim_session_artifact(
  p_transfer uuid, p_device uuid, p_generation integer, p_connection uuid, p_checkout uuid
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := app.private_actor();
  attempt uuid;
BEGIN
  IF actor IS NULL OR org IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('artifact-admission:'||org::text,0));
  SELECT t.attempt_id INTO attempt
    FROM app.session_artifact_transfers t
    JOIN app.devices d ON d.organization_id=t.organization_id AND d.id=t.device_id
    JOIN app.device_commands c ON c.organization_id=t.organization_id AND c.id=t.command_id
    JOIN app.work_zone_policies p ON p.organization_id=t.organization_id
    WHERE t.organization_id=org AND t.actor_id=actor AND t.id=p_transfer AND t.device_id=p_device
      AND t.device_generation=p_generation AND t.connection_id=p_connection AND t.checkout_generation=p_checkout
      AND d.key_generation=p_generation AND d.current_connection_id=p_connection
      AND d.identity_state='bound' AND d.revoked_at IS NULL
      AND c.device_id=p_device AND c.work_session_id=t.work_session_id AND c.id=t.id
      AND c.kind='session.artifact.publish' AND c.status='sent'
      AND p.artifact_storage_mode<>'disabled' AND p.artifact_policy_revision=t.policy_revision
      AND t.status='pending' AND t.attempt_state IN ('reserved','claimed','uploading','verifying')
      -- A verifier lease may have expired while the host operation is still valid.
      -- Reading that state gives no new upload rights. Complete must win a fresh generation.
      AND least(t.expires_at,t.retire_at,
        CASE WHEN t.attempt_state='verifying' THEN t.upload_until ELSE coalesce(t.claim_until,t.expires_at) END)
          >clock_timestamp()+interval '1 second'
      AND app.work_session_access(t.work_session_id,actor) && ARRAY['creator','viewer','device_owner','admin']
    FOR SHARE OF c,p FOR UPDATE OF t;
  IF NOT FOUND OR attempt IS NOT NULL THEN RETURN attempt; END IF;
  -- Match the existing two concurrent file transfers per organization.
  IF (SELECT count(*) FROM app.session_artifact_transfers t
      WHERE t.organization_id=org AND t.status='pending' AND t.attempt_state IN ('claimed','uploading','verifying')
      AND least(t.expires_at,t.retire_at,t.claim_until)>clock_timestamp()) >= 2 THEN RETURN NULL; END IF;
  UPDATE app.session_artifact_transfers t
    SET attempt_state='claimed', attempt_id=gen_random_uuid(), attempt_generation=1,
        claim_until=least(t.expires_at,t.retire_at)
    WHERE t.organization_id=org AND t.id=p_transfer AND t.actor_id=actor
      AND t.attempt_state='reserved' AND t.attempt_generation=0 AND t.attempt_id IS NULL
      AND least(t.expires_at,t.retire_at)>clock_timestamp()+interval '1 second'
    RETURNING t.attempt_id INTO attempt;
  RETURN attempt;
END
$fn$;
REVOKE ALL ON FUNCTION app.claim_session_artifact(uuid,uuid,integer,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.claim_session_artifact(uuid,uuid,integer,uuid,uuid) TO ocw_app;

-- One transaction binds a fresh protected key and the exact host manifest.
-- Nothing can be signed before this record is visible to the issuing transaction.
CREATE OR REPLACE FUNCTION app.stage_session_artifact(
  p_transfer uuid, p_attempt uuid, p_stage uuid, p_key uuid, p_manifest jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := app.private_actor();
BEGIN
  IF org IS NULL OR actor IS NULL OR p_manifest IS NULL THEN RETURN false; END IF;
  UPDATE app.session_artifact_transfers t
    SET attempt_state='uploading', manifest=p_manifest, key_ref=p_key,
        upload_until=least(t.expires_at,t.retire_at,t.claim_until)
    FROM app.session_artifact_cleanup q, app.secrets k, app.device_commands c,
         app.work_zone_policies p, app.devices d
    WHERE t.organization_id=org AND t.id=p_transfer AND t.actor_id=actor
      AND t.status='pending' AND t.attempt_state='claimed' AND t.attempt_id=p_attempt
      AND t.key_ref IS NULL AND t.manifest IS NULL AND t.upload_until IS NULL AND t.claim_until IS NOT NULL
      AND least(t.expires_at,t.retire_at,t.claim_until)>clock_timestamp()+interval '1 second'
      AND k.organization_id=org AND k.id=p_key AND k.kind='session_artifact_key' AND k.created_by=actor
      AND t.staging_id=p_stage AND q.kind='staging' AND q.object_id=p_stage AND q.transfer_id=t.id
      AND q.organization_id=org AND q.work_session_id=t.work_session_id AND q.due_at>=t.expires_at
      AND q.claim_id IS NULL AND q.deleted_at IS NULL
      AND p.organization_id=org AND p.artifact_policy_revision=t.policy_revision AND p.artifact_storage_mode<>'disabled'
      AND d.organization_id=org AND d.id=t.device_id AND d.identity_state='bound' AND d.revoked_at IS NULL
      AND d.key_generation=t.device_generation AND d.current_connection_id=t.connection_id
      AND c.organization_id=org AND c.id=t.command_id AND c.kind='session.artifact.publish'
      AND c.work_session_id=t.work_session_id AND c.device_id=d.id AND c.status='sent'
      AND app.work_session_access(t.work_session_id,actor) && ARRAY['creator','viewer','device_owner','admin'];
  RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION app.stage_session_artifact(uuid,uuid,uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.stage_session_artifact(uuid,uuid,uuid,uuid,jsonb) TO ocw_app;

-- A verifier can only move the reserved candidate of the current attempt.
-- Generation, deadline, ownership and disposition are compared in the same statement.
CREATE OR REPLACE FUNCTION app.verify_session_artifact(
  p_transfer uuid, p_attempt uuid, p_generation integer, p_candidate uuid, p_manifest jsonb, p_action text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := app.private_actor();
BEGIN
  IF org IS NULL OR actor IS NULL OR p_action IS NULL OR p_action NOT IN ('begin','verify','refuse')
    THEN RETURN false; END IF;
  -- A takeover competes for a slot just like a new claim. No further
  -- authority or device action is acquired when a live owner is still busy.
  IF p_action='begin' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('artifact-admission:'||org::text,0));
    IF (SELECT count(*) FROM app.session_artifact_transfers s WHERE s.organization_id=org AND s.id<>p_transfer
        AND s.status='pending' AND s.attempt_state IN ('claimed','uploading','verifying')
        AND least(s.expires_at,s.retire_at,s.claim_until)>clock_timestamp()) >= 2 THEN RETURN false; END IF;
  END IF;
  UPDATE app.session_artifact_transfers t
    SET attempt_state=CASE WHEN p_action='refuse' THEN 'abandoned' ELSE 'verifying' END,
        attempt_generation=t.attempt_generation+CASE WHEN p_action='begin' THEN 1 ELSE 0 END,
        candidate_id=CASE WHEN p_action='begin' AND t.attempt_state='verifying'
                          THEN gen_random_uuid() ELSE t.candidate_id END,
        claim_until=CASE WHEN p_action='begin' THEN least(t.expires_at,t.retire_at,clock_timestamp()+interval '30 seconds')
                         WHEN p_action='verify' THEN least(t.expires_at,t.retire_at) ELSE NULL END,
        verification=CASE p_action WHEN 'verify' THEN 'verified' WHEN 'refuse' THEN 'failed' ELSE 'pending' END,
        receipt_id=CASE WHEN p_action='verify' THEN gen_random_uuid() END,
        status=CASE WHEN p_action='refuse' THEN 'failed' ELSE 'pending' END,
        failure=CASE WHEN p_action='refuse' THEN 'verification_failed' END
    FROM app.session_artifact_cleanup q, app.device_commands c, app.work_zone_policies p, app.devices d
    WHERE t.organization_id=org AND t.id=p_transfer AND t.actor_id=actor
      AND t.status='pending' AND t.verification='pending' AND t.ack='pending'
      AND ((p_action='begin' AND t.attempt_state='verifying' AND t.claim_until<=clock_timestamp())
        OR (t.attempt_state=CASE WHEN p_action='begin' THEN 'uploading' ELSE 'verifying' END
            AND t.claim_until>clock_timestamp()))
      AND t.attempt_id=p_attempt AND t.attempt_generation=p_generation AND t.manifest=p_manifest
      AND t.upload_until IS NOT NULL AND t.key_ref IS NOT NULL AND t.claim_until IS NOT NULL
      AND least(t.expires_at,t.retire_at)>clock_timestamp()
      AND t.candidate_id=p_candidate AND q.object_id=p_candidate AND q.kind='candidate' AND q.transfer_id=t.id
      AND q.organization_id=org AND q.work_session_id=t.work_session_id AND q.due_at>=t.expires_at
      AND q.claim_id IS NULL AND q.deleted_at IS NULL
      AND p.organization_id=org AND p.artifact_policy_revision=t.policy_revision AND p.artifact_storage_mode<>'disabled'
      AND d.organization_id=org AND d.id=t.device_id AND d.identity_state='bound' AND d.revoked_at IS NULL
      AND d.key_generation=t.device_generation AND d.current_connection_id=t.connection_id
      AND c.organization_id=org AND c.id=t.command_id AND c.kind='session.artifact.publish'
      AND c.work_session_id=t.work_session_id AND c.device_id=d.id AND c.status='sent'
      AND app.work_session_access(t.work_session_id,actor) && ARRAY['creator','viewer','device_owner','admin'];
  IF NOT FOUND THEN RETURN false; END IF;
  -- A previous copy can still complete. Retain its old cleanup row and reserve
  -- a distinct object for the new worker before either replica may use it.
  IF p_action='begin' THEN
    INSERT INTO app.session_artifact_cleanup(organization_id,work_session_id,transfer_id,kind,object_id,due_at)
      SELECT org,t.work_session_id,t.id,'candidate',t.candidate_id,t.expires_at
      FROM app.session_artifact_transfers t WHERE t.organization_id=org AND t.id=p_transfer
        AND t.actor_id=actor AND t.candidate_id<>p_candidate;
  END IF;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION app.verify_session_artifact(uuid,uuid,integer,uuid,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.verify_session_artifact(uuid,uuid,integer,uuid,jsonb,text) TO ocw_app;

-- A device has no user-less table access. An authenticated worker may locate only an
-- outstanding operation on the exact live device and checkout. It must reauthorize its actor.
CREATE OR REPLACE FUNCTION app.session_artifact_device_binding(
  p_transfer uuid,p_device uuid,p_generation integer,p_connection uuid,p_checkout uuid
) RETURNS TABLE(work_session_id uuid,actor_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RETURN QUERY SELECT t.work_session_id,t.actor_id
    FROM app.session_artifact_transfers t
    JOIN app.devices d ON d.organization_id=t.organization_id AND d.id=t.device_id
    JOIN app.work_zone_policies p ON p.organization_id=t.organization_id
    JOIN app.device_commands c ON c.organization_id=t.organization_id AND c.id=t.command_id
    WHERE app.private_actor() IS NULL AND t.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND t.id=p_transfer AND t.device_id=p_device AND t.checkout_generation=p_checkout
      AND c.kind='session.artifact.publish' AND c.status IN ('pending','sent')
      AND t.device_generation=p_generation AND t.connection_id=p_connection AND d.key_generation=p_generation
      AND d.current_connection_id=p_connection AND d.revoked_at IS NULL AND d.identity_state='bound'
      AND t.status='pending' AND t.expires_at>statement_timestamp() AND t.retire_at>statement_timestamp()
      AND p.artifact_storage_mode<>'disabled' AND p.artifact_policy_revision=t.policy_revision
      AND app.work_session_access(t.work_session_id,t.actor_id) && ARRAY['creator','viewer','device_owner','admin'];
END
$fn$;
REVOKE ALL ON FUNCTION app.session_artifact_device_binding(uuid,uuid,integer,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.session_artifact_device_binding(uuid,uuid,integer,uuid,uuid) TO ocw_app;

-- Phase 12-17. Only the socket owner can match an ACK to the active verifier's
-- receipt. The hub locks the device and command and closes the latter in this
-- same transaction. This receipt alone confers no read authority.
CREATE OR REPLACE FUNCTION app.settle_session_artifact(
  p_transfer uuid,p_device uuid,p_generation integer,p_connection uuid,p_checkout uuid,p_receipt uuid
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  publisher uuid;
BEGIN
  IF org IS NULL OR app.private_actor() IS NOT NULL THEN RETURN NULL; END IF;
  UPDATE app.session_artifact_transfers t SET ack='accepted',ack_receipt_id=p_receipt
    FROM app.session_artifact_device_binding(p_transfer,p_device,p_generation,p_connection,p_checkout) b,
         app.device_commands c
    WHERE t.organization_id=org AND t.id=p_transfer AND t.actor_id=b.actor_id
      AND t.work_session_id=b.work_session_id AND t.device_id=p_device AND t.command_id=t.id
      AND t.device_generation=p_generation AND t.connection_id=p_connection AND t.checkout_generation=p_checkout
      AND t.status='pending' AND t.ack='pending' AND t.verification='verified' AND t.receipt_id=p_receipt
      AND t.attempt_state='verifying' AND t.attempt_generation>0 AND t.claim_until>clock_timestamp()
      AND least(t.expires_at,t.retire_at)>clock_timestamp()
      AND (c.organization_id,c.work_session_id,c.device_id,c.id)=(org,t.work_session_id,p_device,t.id)
      AND c.kind='session.artifact.publish' AND c.status='sent'
    RETURNING t.actor_id INTO publisher;
  RETURN publisher;
END
$fn$;
REVOKE ALL ON FUNCTION app.settle_session_artifact(uuid,uuid,integer,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.settle_session_artifact(uuid,uuid,integer,uuid,uuid,uuid) TO ocw_app;

-- Finalize only the actor's exact approved generation. All public metadata, shares
-- and retention derive from the reservation and the independently verified copy.
-- This executes under the API's live policy, device, session and audience locks.
CREATE OR REPLACE FUNCTION app.publish_session_artifact(
  p_transfer uuid,p_generation integer,p_candidate uuid,p_receipt uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := app.private_actor();
  item record;
  published timestamptz;
  changed integer;
BEGIN
  IF org IS NULL OR actor IS NULL THEN RETURN false; END IF;
  PERFORM FROM app.device_commands c WHERE c.organization_id=org AND c.id=p_transfer
    AND c.kind='session.artifact.publish' AND c.status='acked' FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE app.session_artifact_transfers t SET status='published',attempt_state='complete',claim_until=NULL
    FROM app.device_commands c,app.work_zone_policies p,app.devices d,app.secrets k
    WHERE t.organization_id=org AND t.id=p_transfer AND t.actor_id=actor AND t.command_id=t.id
      AND t.status='pending' AND t.verification='verified' AND t.receipt_id=p_receipt
      AND t.ack='accepted' AND t.ack_receipt_id=p_receipt AND t.attempt_state='verifying'
      AND t.attempt_generation=p_generation AND t.candidate_id=p_candidate AND t.claim_until>clock_timestamp()
      AND least(t.expires_at,t.retire_at)>clock_timestamp()
      AND k.organization_id=org AND k.id=t.key_ref AND k.kind='session_artifact_key' AND k.created_by=actor
      AND p.organization_id=org AND p.artifact_storage_mode<>'disabled' AND p.artifact_policy_revision=t.policy_revision
      AND p.artifact_retention_days=t.retention_days
      AND d.organization_id=org AND d.id=t.device_id AND d.revoked_at IS NULL AND d.identity_state='bound'
      AND d.current_connection_id=t.connection_id AND d.key_generation=t.device_generation
      AND (c.organization_id,c.work_session_id,c.device_id,c.id)=(org,t.work_session_id,t.device_id,t.id)
      AND c.kind='session.artifact.publish' AND c.status='acked' AND c.acked_at IS NOT NULL AND c.error IS NULL
      AND c.payload=jsonb_build_object('transferId',t.id,'sessionId',t.work_session_id,
          'selectionIdentity',t.selection->>'identity','checkoutGeneration',t.checkout_generation,
          'policyRevision',t.policy_revision,'expiresAt',t.selection->>'expiresAt')
      AND app.work_session_access(t.work_session_id,actor) && ARRAY['creator','viewer','device_owner','admin']
      AND NOT EXISTS (SELECT FROM unnest(t.recipient_ids) member(recipient)
        WHERE NOT app.work_session_access(t.work_session_id,recipient) && ARRAY['creator','viewer','device_owner','admin'])
    RETURNING t.* INTO item;
  IF NOT FOUND THEN RETURN false; END IF;
  published := clock_timestamp();
  INSERT INTO app.session_artifacts
    (organization_id,id,version,work_session_id,transfer_id,actor_id,filename,content_type,size_bytes,sha256,published_at)
    VALUES (org,item.artifact_id,item.version,item.work_session_id,item.id,actor,
      regexp_replace(item.selection->>'path','^.*/',''),item.manifest->>'contentType',
      (item.manifest->>'sizeBytes')::int,item.manifest->>'sha256',published);
  UPDATE app.session_artifact_shares SET state='active',published_id=item.artifact_id,activated_at=published
    WHERE organization_id=org AND work_session_id=item.work_session_id AND transfer_id=item.id AND actor_id=actor
      AND artifact_id=item.artifact_id AND version=item.version AND state='pending'
      AND generation=1 AND recipient_id=ANY(item.recipient_ids);
  GET DIAGNOSTICS changed=ROW_COUNT;
  IF changed<>cardinality(item.recipient_ids) THEN
    RAISE EXCEPTION 'invalid artifact audience' USING ERRCODE='23514';
  END IF;
  -- A signed PUT can be repeated until its deadline. Never delete staging
  -- early or make the frozen candidate eligible for staging cleanup.
  UPDATE app.session_artifact_cleanup SET due_at=CASE WHEN kind='candidate' THEN item.retire_at
    ELSE greatest(published,item.upload_until) END
    WHERE organization_id=org AND work_session_id=item.work_session_id AND transfer_id=item.id
      AND ((kind='candidate' AND object_id=item.candidate_id) OR (kind='staging' AND object_id=item.staging_id))
      AND deleted_at IS NULL AND claim_id IS NULL;
  GET DIAGNOSTICS changed=ROW_COUNT;
  IF changed<>2 OR least(item.expires_at,item.retire_at)<=clock_timestamp() THEN
    RAISE EXCEPTION 'invalid artifact lifetime' USING ERRCODE='23514';
  END IF;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION app.publish_session_artifact(uuid,integer,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.publish_session_artifact(uuid,integer,uuid,uuid) TO ocw_app;

-- A grant removal and a newly inserted file deny both affect publication.
-- Use the audience lock already taken by currentArtifactSource. Defer the
-- writer's lock until commit, just like work_session_grants and memberships.
CREATE OR REPLACE FUNCTION app.lock_artifact_access_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('work-follow:'||org::text,0));
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.lock_artifact_access_change() FROM PUBLIC, ocw_app;

-- Bounded pre-tenant discovery. A tenant cannot enumerate another tenant's
-- operations. Only identifiers leave this function. The actor transaction
-- below still has to decide every outcome under the current policy.
CREATE OR REPLACE FUNCTION app.due_session_artifact_publications(p_after uuid,p_limit integer)
RETURNS TABLE(organization_id uuid,actor_id uuid,transfer_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF app.private_actor() IS NOT NULL OR nullif(current_setting('app.organization_id',true),'') IS NOT NULL
    THEN RETURN; END IF;
  RETURN QUERY SELECT t.organization_id,t.actor_id,t.id
    FROM app.session_artifact_transfers t
    JOIN app.device_commands c ON c.organization_id=t.organization_id AND c.id=t.command_id
      AND c.device_id=t.device_id AND c.work_session_id=t.work_session_id AND c.kind='session.artifact.publish'
    WHERE (p_after IS NULL OR t.id>p_after) AND (
      (t.status='pending' AND (c.status='failed' OR least(t.expires_at,t.retire_at)<=statement_timestamp()
        OR (c.status='acked' AND t.ack='accepted')))
      OR (t.status='failed' AND c.status IN ('pending','sent')))
    ORDER BY t.id LIMIT least(greatest(coalesce(p_limit,0),0),32);
END
$fn$;
REVOKE ALL ON FUNCTION app.due_session_artifact_publications(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_session_artifact_publications(uuid,integer) TO ocw_app;

-- Only a failed/expired command or a committed ACK whose final authorization
-- failed may close a pending operation here. A late result never reopens it.
CREATE OR REPLACE FUNCTION app.refuse_session_artifact(p_transfer uuid)
RETURNS TABLE(session_id uuid,device_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := app.private_actor();
  item record;
BEGIN
  IF org IS NULL OR actor IS NULL THEN RETURN; END IF;
  SELECT t.*,c.status AS command_status INTO item
    FROM app.device_commands c JOIN app.session_artifact_transfers t
      ON c.organization_id=t.organization_id AND c.id=t.command_id AND c.kind='session.artifact.publish'
      AND c.device_id=t.device_id AND c.work_session_id=t.work_session_id
    WHERE t.organization_id=org AND t.actor_id=actor AND t.id=p_transfer AND t.status IN ('pending','failed')
    FOR UPDATE OF c,t;
  IF NOT FOUND THEN RETURN; END IF;
  IF item.command_status IN ('pending','sent') THEN
    IF item.status<>'failed' AND least(item.expires_at,item.retire_at)>clock_timestamp() THEN RETURN; END IF;
    -- The failed command trigger closes an outstanding transfer atomically.
    UPDATE app.device_commands SET status='failed',error=coalesce(item.failure,'expired'),acked_at=clock_timestamp()
      WHERE organization_id=org AND id=item.command_id AND status IN ('pending','sent');
  ELSIF item.status='pending' AND (item.command_status='failed' OR item.ack='accepted'
      OR least(item.expires_at,item.retire_at)<=clock_timestamp()) THEN
    UPDATE app.session_artifact_transfers SET status='failed',claim_until=NULL,
      attempt_state=CASE WHEN attempt_id IS NULL THEN 'reserved' ELSE 'abandoned' END,
      failure=CASE WHEN least(item.expires_at,item.retire_at)<=clock_timestamp() THEN 'expired'
        WHEN item.command_status='failed' THEN 'transfer_failed' ELSE 'access_denied' END
      WHERE organization_id=org AND id=item.id AND status='pending';
  ELSE RETURN;
  END IF;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE app.session_artifact_cleanup q SET due_at=CASE WHEN q.kind='staging'
      THEN greatest(clock_timestamp(),item.upload_until) ELSE clock_timestamp() END
    WHERE q.organization_id=org AND q.transfer_id=item.id AND q.deleted_at IS NULL AND q.claim_id IS NULL;
  RETURN QUERY SELECT item.work_session_id,item.device_id;
END
$fn$;
REVOKE ALL ON FUNCTION app.refuse_session_artifact(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.refuse_session_artifact(uuid) TO ocw_app;

-- Apply a policy revision in the writer's transaction. The trigger derives the
-- organization and cutoffs from the checked row. There is no callable retirement
-- operation for a publisher, reader, or background process.
CREATE OR REPLACE FUNCTION app.retire_artifact_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := NEW.organization_id;
  changed_at timestamptz := clock_timestamp();
  reason text := CASE WHEN NEW.artifact_storage_mode='disabled' THEN 'storage_disabled' ELSE 'policy_changed' END;
BEGIN
  -- Lock commands before transfers, as in acknowledgement. The command trigger
  -- only acts for its own publisher. Also close other publishers and settled
  -- attempts that have not yet published.
  UPDATE app.device_commands c SET status='failed',error=reason,acked_at=changed_at
    FROM app.session_artifact_transfers t
    WHERE t.organization_id=org AND t.policy_revision<NEW.artifact_policy_revision AND t.status='pending'
      AND (c.organization_id,c.work_session_id,c.device_id,c.id)=(org,t.work_session_id,t.device_id,t.command_id)
      AND c.kind='session.artifact.publish' AND c.status IN ('pending','sent');
  UPDATE app.session_artifact_transfers t SET status='failed',failure=reason,claim_until=NULL,
      attempt_state=CASE WHEN attempt_id IS NULL THEN 'reserved' ELSE 'abandoned' END,
      ack='failed',ack_receipt_id=NULL
    WHERE t.organization_id=org AND t.policy_revision<NEW.artifact_policy_revision AND t.status='pending';

  -- Published versions keep the shortest deadline ever applied. Changing back
  -- cannot revive a disabled generation, even before a worker starts.
  WITH limits AS (
    SELECT t.id,CASE WHEN NEW.artifact_storage_mode='disabled'
        OR t.policy_revision<=NEW.artifact_disabled_revision
        OR (NEW.artifact_storage_mode='encrypted_only' AND NOT EXISTS (
          SELECT FROM app.secrets k WHERE k.organization_id=org AND k.id=t.key_ref
            AND k.kind='session_artifact_key' AND k.created_by=t.actor_id AND k.ciphertext<>''
            AND k.iv<>'' AND k.tag<>'' AND t.verification='verified'
            AND t.manifest->>'sha256'=a.sha256 AND t.manifest->>'contentType'=a.content_type))
      THEN changed_at
      ELSE a.published_at+least(NEW.artifact_retention_days,OLD.artifact_retention_days)*interval '24 hours'
      END AS deadline
      FROM app.session_artifact_transfers t
      JOIN app.session_artifacts a ON a.organization_id=org AND a.transfer_id=t.id
      WHERE t.organization_id=org AND t.status='published'
  )
  UPDATE app.session_artifact_transfers t SET retire_at=l.deadline FROM limits l
    WHERE t.organization_id=org AND t.id=l.id AND t.retire_at>l.deadline;

  UPDATE app.session_artifact_links SET revoked_at=changed_at
    WHERE organization_id=org AND revoked_at IS NULL AND expires_at>changed_at;

  -- Enqueue only. The cleanup worker owns the write fence, retries and external I/O.
  UPDATE app.session_artifact_cleanup q SET due_at=least(q.due_at,
      CASE WHEN t.status='published' AND q.kind='candidate' AND q.object_id=t.candidate_id
        THEN t.retire_at ELSE changed_at END)
    FROM app.session_artifact_transfers t
    WHERE q.organization_id=org AND q.deleted_at IS NULL AND q.claim_id IS NULL
      AND t.organization_id=org AND t.id=q.transfer_id AND t.status IN ('failed','published','retired')
      AND q.due_at>CASE WHEN t.status='published' AND q.kind='candidate' AND q.object_id=t.candidate_id
        THEN t.retire_at ELSE changed_at END;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.retire_artifact_policy() FROM PUBLIC, ocw_app;

-- Due identifiers only. Claim and settlement must still compare the ownership and claim generation.
CREATE OR REPLACE FUNCTION app.due_session_artifact_cleanup(p_limit integer)
RETURNS TABLE(transfer_id uuid,kind text,object_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RETURN QUERY SELECT q.transfer_id,q.kind,q.object_id
    FROM app.session_artifact_cleanup q
    JOIN app.session_artifact_transfers t ON t.organization_id=q.organization_id AND t.id=q.transfer_id
    WHERE app.private_actor() IS NULL AND q.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND q.deleted_at IS NULL AND q.due_at<=statement_timestamp()
      AND (q.claim_until IS NULL OR q.claim_until<=statement_timestamp())
      AND (q.kind<>'candidate' OR t.candidate_id<>q.object_id OR t.status IN ('failed','retired')
        OR t.retire_at<=statement_timestamp() OR (t.status='pending' AND t.expires_at<=statement_timestamp()))
      AND (q.kind<>'staging' OR t.staging_id<>q.object_id OR coalesce(t.upload_until,t.expires_at)<=statement_timestamp())
    ORDER BY q.due_at,q.object_id LIMIT least(greatest(coalesce(p_limit,0),0),100);
END
$fn$;
REVOKE ALL ON FUNCTION app.due_session_artifact_cleanup(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_session_artifact_cleanup(integer) TO ocw_app;

-- A staging replay cannot touch the server-only copy. A superseded candidate
-- also has its own globally unique cleanup owner, even after verifier takeover.
CREATE OR REPLACE FUNCTION app.artifact_object_due(
  p_status text,p_retire timestamptz,p_expires timestamptz,p_kind text,p_object uuid,p_candidate uuid,p_upload timestamptz
) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT p_status IN ('failed','retired') OR p_retire<=statement_timestamp()
    OR (p_status='pending' AND p_expires<=statement_timestamp())
    OR (p_kind='candidate' AND p_object<>p_candidate)
    OR (p_kind='staging' AND p_status='published' AND coalesce(p_upload,p_expires)<=statement_timestamp())
$fn$;
REVOKE ALL ON FUNCTION app.artifact_object_due(text,timestamptz,timestamptz,text,uuid,uuid,timestamptz) FROM PUBLIC, ocw_app;

-- Pre-tenant lookup, ids only. No tenant or actor can enumerate other work.
CREATE OR REPLACE FUNCTION app.due_artifact_sweeps(p_limit integer)
RETURNS TABLE(organization_id uuid,transfer_id uuid,kind text,object_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF app.private_actor() IS NOT NULL OR nullif(current_setting('app.organization_id',true),'') IS NOT NULL THEN RETURN; END IF;
  RETURN QUERY SELECT q.organization_id,q.transfer_id,q.kind,q.object_id
    FROM app.session_artifact_cleanup q
    JOIN app.session_artifact_transfers t ON t.organization_id=q.organization_id AND t.id=q.transfer_id
    WHERE q.deleted_at IS NULL AND q.due_at<=statement_timestamp()
      AND (q.claim_until IS NULL OR q.claim_until<=statement_timestamp())
      AND app.artifact_object_due(t.status,t.retire_at,t.expires_at,q.kind,q.object_id,t.candidate_id,t.upload_until)
    ORDER BY q.due_at,q.object_id LIMIT least(greatest(coalesce(p_limit,0),0),32);
END
$fn$;
REVOKE ALL ON FUNCTION app.due_artifact_sweeps(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_artifact_sweeps(integer) TO ocw_app;

-- A maintenance caller claims one due name. Only the digest of the fresh nonce
-- is stored, so seeing one's own cleanup receipt does not authorize settlement.
CREATE OR REPLACE FUNCTION app.claim_artifact_sweep(p_transfer uuid,p_kind text,p_object uuid,p_nonce uuid)
RETURNS TABLE(actor_id uuid,version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  item record;
BEGIN
  IF org IS NULL OR app.private_actor() IS NOT NULL OR p_nonce IS NULL THEN RETURN; END IF;
  PERFORM FROM app.device_commands c WHERE c.organization_id=org AND c.id=p_transfer
    AND c.kind='session.artifact.publish' FOR UPDATE;
  SELECT t.* INTO item FROM app.session_artifact_transfers t
    JOIN app.session_artifact_cleanup q
      ON (q.organization_id,q.work_session_id,q.transfer_id)=(org,t.work_session_id,t.id)
    WHERE t.organization_id=org AND t.id=p_transfer AND q.kind=p_kind AND q.object_id=p_object
      AND q.deleted_at IS NULL AND q.due_at<=statement_timestamp()
      AND (q.claim_until IS NULL OR q.claim_until<=statement_timestamp())
      AND app.artifact_object_due(t.status,t.retire_at,t.expires_at,q.kind,q.object_id,t.candidate_id,t.upload_until)
    FOR UPDATE OF t,q;
  IF NOT FOUND THEN RETURN; END IF;
  IF item.status='pending' AND least(item.expires_at,item.retire_at)<=statement_timestamp() THEN
    UPDATE app.device_commands c SET status='failed',error='expired',acked_at=clock_timestamp()
      WHERE (c.organization_id,c.work_session_id,c.device_id,c.id)=(org,item.work_session_id,item.device_id,item.command_id)
        AND c.kind='session.artifact.publish' AND c.status IN ('pending','sent');
    UPDATE app.session_artifact_transfers t SET status='failed',failure='expired',claim_until=NULL,
      attempt_state=CASE WHEN attempt_id IS NULL THEN 'reserved' ELSE 'abandoned' END
      WHERE t.organization_id=org AND t.id=item.id AND t.status='pending';
  ELSIF item.status='published' AND item.retire_at<=statement_timestamp() THEN
    UPDATE app.session_artifact_transfers t SET status='retired'
      WHERE t.organization_id=org AND t.id=item.id AND t.status='published';
  END IF;
  UPDATE app.session_artifact_cleanup q SET attempts=q.attempts+1,
    claim_id=substr(encode(sha256(uuid_send(p_nonce)),'hex'),1,32)::uuid,
    claim_until=clock_timestamp()+interval '1 minute'
    WHERE q.organization_id=org AND q.transfer_id=p_transfer AND q.kind=p_kind AND q.object_id=p_object;
  RETURN QUERY SELECT item.actor_id,item.version;
END
$fn$;
REVOKE ALL ON FUNCTION app.claim_artifact_sweep(uuid,text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.claim_artifact_sweep(uuid,text,uuid,uuid) TO ocw_app;

-- Reauthorize immediately before I/O and compare again at settlement. Only
-- the original publisher's secrets service can remove its exact sealed key.
CREATE OR REPLACE FUNCTION app.artifact_sweep_step(
  p_transfer uuid,p_kind text,p_object uuid,p_nonce uuid,p_version integer,p_step text
) RETURNS TABLE(purged boolean,key_ref uuid,session_id uuid,device_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid := app.private_actor();
  item record;
  horizon timestamptz;
  cleared boolean := false;
  keep_receipt boolean := false;
BEGIN
  IF org IS NULL OR p_nonce IS NULL OR p_step IS NULL OR p_step NOT IN ('check','retry','settle')
      OR (p_step='settle')<>(actor IS NOT NULL) THEN RETURN; END IF;
  SELECT t.*,q.claim_until-interval '1 minute' AS claimed_at INTO item
    FROM app.session_artifact_transfers t JOIN app.session_artifact_cleanup q
      ON (q.organization_id,q.work_session_id,q.transfer_id)=(org,t.work_session_id,t.id)
    WHERE t.organization_id=org AND t.id=p_transfer AND t.version=p_version
      AND (actor IS NULL OR actor=t.actor_id)
      AND q.kind=p_kind AND q.object_id=p_object AND q.deleted_at IS NULL AND q.due_at<=statement_timestamp()
      AND q.claim_id=substr(encode(sha256(uuid_send(p_nonce)),'hex'),1,32)::uuid AND q.claim_until>clock_timestamp()
      AND app.artifact_object_due(t.status,t.retire_at,t.expires_at,q.kind,q.object_id,t.candidate_id,t.upload_until)
    FOR UPDATE OF t,q;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_step<>'check' THEN
    -- Verification I/O is bounded by expires_at. Keep staging through the PUT
    -- deadline plus drain time. A deletion begun before that instant can never
    -- become final simply because the clock crossed it during the request.
    horizon := CASE WHEN p_kind='staging' THEN greatest(item.expires_at,item.upload_until+interval '30 seconds')
      ELSE item.expires_at END;
    UPDATE app.session_artifact_cleanup q SET claim_id=NULL,claim_until=NULL,
      due_at=CASE WHEN p_step='retry' THEN clock_timestamp()+interval '30 seconds' ELSE horizon END,
      deleted_at=CASE WHEN p_step='settle' AND item.claimed_at>=horizon THEN clock_timestamp() END
      WHERE q.organization_id=org AND q.transfer_id=item.id AND q.kind=p_kind AND q.object_id=p_object;
    IF item.status IN ('failed','retired') AND NOT EXISTS (
      SELECT FROM app.session_artifact_cleanup q
        WHERE q.organization_id=org AND q.transfer_id=item.id AND q.deleted_at IS NULL
    ) THEN
      DELETE FROM app.session_artifact_links l
        WHERE l.organization_id=org AND l.artifact_id=item.artifact_id AND l.version=item.version;
      DELETE FROM app.session_artifact_shares s WHERE s.organization_id=org AND s.transfer_id=item.id;
      -- The message and result operation are immutable replay receipts.
      -- Retain only the exact, now unreadable FK parent if that receipt exists.
      IF item.status='retired' AND to_regclass('app.work_result_cards') IS NOT NULL THEN
        UPDATE app.work_result_cards r SET retired_at=clock_timestamp(),version=version+1
          WHERE (r.organization_id,r.work_session_id,r.artifact_id,r.artifact_version,r.initiator_id)
            =(org,item.work_session_id,item.artifact_id,item.version,item.actor_id)
            AND r.retired_at IS NULL;
        UPDATE app.session_artifacts a SET filename='retired',content_type='text/plain',size_bytes=0,sha256=repeat('0',64)
          WHERE a.organization_id=org AND a.transfer_id=item.id AND EXISTS (
            SELECT FROM app.work_result_cards r WHERE r.retired_at IS NOT NULL AND
              (r.organization_id,r.work_session_id,r.artifact_id,r.artifact_version,r.initiator_id)
                =(org,item.work_session_id,item.artifact_id,item.version,item.actor_id));
        keep_receipt:=FOUND;
      END IF;
      IF NOT keep_receipt THEN
        DELETE FROM app.session_artifacts a WHERE a.organization_id=org AND a.transfer_id=item.id;
      END IF;
      UPDATE app.session_artifact_transfers t SET key_ref=NULL,manifest=NULL,receipt_id=NULL,ack_receipt_id=NULL,
        ack='failed',verification='failed',recipient_ids=ARRAY[item.actor_id],source='{}'::jsonb,
        selection=jsonb_build_object('path','','expiresAt','','identity',repeat('0',43))
        WHERE t.organization_id=org AND t.id=item.id AND t.status IN ('failed','retired');
      cleared := true;
    END IF;
  END IF;
  RETURN QUERY SELECT cleared,CASE WHEN cleared THEN item.key_ref END,item.work_session_id,item.device_id;
END
$fn$;
REVOKE ALL ON FUNCTION app.artifact_sweep_step(uuid,text,uuid,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.artifact_sweep_step(uuid,text,uuid,uuid,integer,text) TO ocw_app;

-- Earlier upgrade rehearsals also replay this file before these relations exist.
DO $block$
BEGIN
  IF to_regclass('app.session_artifact_transfers') IS NOT NULL THEN
    REVOKE ALL ON app.session_artifact_transfers,app.session_artifacts,app.session_artifact_shares,
      app.session_artifact_links,app.session_artifact_cleanup FROM ocw_app;
    GRANT SELECT ON app.session_artifact_transfers,app.session_artifacts,app.session_artifact_shares,
      app.session_artifact_links,app.session_artifact_cleanup TO ocw_app;
    GRANT INSERT (organization_id,work_session_id,device_id,project_id,actor_id,operation_id,request_hash,
      recipient_ids,checkout_generation,device_generation,connection_id,selection,source,policy_revision,
      retention_days,expires_at,retire_at) ON app.session_artifact_transfers TO ocw_app;

    DROP TRIGGER IF EXISTS serialize_artifact_access ON app.permission_rules;
    CREATE CONSTRAINT TRIGGER serialize_artifact_access AFTER INSERT OR UPDATE OR DELETE ON app.permission_rules
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.lock_artifact_access_change();
    DROP TRIGGER IF EXISTS serialize_artifact_access ON app.work_session_participants;
    CREATE CONSTRAINT TRIGGER serialize_artifact_access AFTER INSERT OR UPDATE OR DELETE ON app.work_session_participants
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.lock_artifact_access_change();
    DROP TRIGGER IF EXISTS retire_artifact_policy ON app.work_zone_policies;
    CREATE TRIGGER retire_artifact_policy AFTER UPDATE OF artifact_policy_revision ON app.work_zone_policies
      FOR EACH ROW WHEN (NEW.artifact_policy_revision>OLD.artifact_policy_revision)
      EXECUTE FUNCTION app.retire_artifact_policy();
    DROP TRIGGER IF EXISTS fail_session_artifact_command ON app.device_commands;
    CREATE TRIGGER fail_session_artifact_command AFTER UPDATE OF status ON app.device_commands
      FOR EACH ROW WHEN (OLD.kind='session.artifact.publish' AND NEW.kind=OLD.kind
        AND OLD.status IN ('pending','sent') AND NEW.status='failed')
      EXECUTE FUNCTION app.fail_session_artifact_command();
    DROP TRIGGER IF EXISTS reserve_artifact_children ON app.session_artifact_transfers;
    CREATE TRIGGER reserve_artifact_children AFTER INSERT ON app.session_artifact_transfers
      FOR EACH ROW EXECUTE FUNCTION app.reserve_artifact_children();
    DROP TRIGGER IF EXISTS check_artifact_transfer ON app.session_artifact_transfers;
    CREATE TRIGGER check_artifact_transfer BEFORE UPDATE ON app.session_artifact_transfers
      FOR EACH ROW EXECUTE FUNCTION app.check_artifact_transfer();
    DROP TRIGGER IF EXISTS check_artifact_publication ON app.session_artifacts;
    CREATE TRIGGER check_artifact_publication BEFORE INSERT OR UPDATE ON app.session_artifacts
      FOR EACH ROW EXECUTE FUNCTION app.check_artifact_publication();

    DROP POLICY IF EXISTS session_artifact_transfer_actor ON app.session_artifact_transfers;
    CREATE POLICY session_artifact_transfer_actor ON app.session_artifact_transfers AS RESTRICTIVE
      USING (actor_id=(SELECT app.private_actor()) AND
        app.work_session_access(work_session_id,actor_id) && ARRAY['creator','viewer','device_owner','admin'])
      WITH CHECK (actor_id=(SELECT app.private_actor()) AND
        app.work_session_access(work_session_id,actor_id) && ARRAY['creator','viewer','device_owner','admin']
        AND expires_at>clock_timestamp() AND expires_at<=statement_timestamp()+interval '5 minutes'
        AND expires_at=(selection->>'expiresAt')::timestamptz AND retire_at>=expires_at
        AND EXISTS (SELECT FROM app.devices d WHERE d.id=device_id AND d.revoked_at IS NULL
          AND d.identity_state='bound' AND d.key_generation=device_generation AND d.current_connection_id=connection_id)
        AND EXISTS (SELECT FROM app.work_zone_policies p WHERE p.artifact_storage_mode<>'disabled'
          AND p.artifact_policy_revision=policy_revision AND p.artifact_retention_days=retention_days)
        AND NOT EXISTS (SELECT FROM unnest(recipient_ids) member(recipient)
          WHERE NOT app.work_session_access(work_session_id,recipient) && ARRAY['creator','viewer','device_owner','admin']));

    DROP POLICY IF EXISTS session_artifacts_reader ON app.session_artifacts;
    CREATE POLICY session_artifacts_reader ON app.session_artifacts AS RESTRICTIVE
      USING (app.session_artifact_visible(work_session_id,id,version)) WITH CHECK (false);
    DROP POLICY IF EXISTS session_artifact_share_reader ON app.session_artifact_shares;
    CREATE POLICY session_artifact_share_reader ON app.session_artifact_shares AS RESTRICTIVE
      USING ((actor_id=(SELECT app.private_actor()) AND
        app.work_session_access(work_session_id,actor_id) && ARRAY['creator','viewer','device_owner','admin'])
        OR (recipient_id=(SELECT app.private_actor()) AND state='active'
          AND app.session_artifact_visible(work_session_id,artifact_id,version))) WITH CHECK (false);
    DROP POLICY IF EXISTS session_artifact_link_reader ON app.session_artifact_links;
    CREATE POLICY session_artifact_link_reader ON app.session_artifact_links AS RESTRICTIVE
      USING (recipient_id=(SELECT app.private_actor()) AND expires_at>statement_timestamp() AND revoked_at IS NULL
        AND EXISTS (SELECT FROM app.session_artifact_shares s WHERE s.id=share_id AND s.state='active'
          AND s.generation=session_artifact_links.generation)
        AND app.session_artifact_visible(work_session_id,artifact_id,version)) WITH CHECK (false);
    DROP POLICY IF EXISTS session_artifact_cleanup_owner ON app.session_artifact_cleanup;
    CREATE POLICY session_artifact_cleanup_owner ON app.session_artifact_cleanup AS RESTRICTIVE
      USING (EXISTS (SELECT FROM app.session_artifact_transfers t WHERE t.id=transfer_id)) WITH CHECK (false);
  END IF;
END
$block$;

-- Phase 12-12 human launch reviews and system cards (ADR-0097).
-- Some upgrade tests install the post-migration file on an earlier populated schema.
DO $launch$
BEGIN
  IF to_regclass('app.work_launch_reviews') IS NULL THEN RETURN; END IF;

  REVOKE ALL ON app.work_launch_reviews,app.work_launch_origins,app.work_launch_readers,
    app.work_launch_follows,app.work_result_cards FROM ocw_app;
  GRANT SELECT ON app.work_launch_reviews,app.work_launch_origins,app.work_launch_readers,
    app.work_launch_follows,app.work_result_cards TO ocw_app;
  GRANT INSERT (organization_id,id,operation_id,requester_id,session_id,source_kind,conversation_id,
      thread_root_id,project_id,device_id,host_generation,runtime,settings,source_revision,
      fingerprint,readers,protected_input,client_kind,origin_source,origin_device_id,expires_at),
    UPDATE (state) ON app.work_launch_reviews TO ocw_app;
  GRANT INSERT (organization_id,work_session_id,user_id,epoch,conversation_id,message_id,generation)
    ON app.work_launch_follows TO ocw_app;

  DROP POLICY IF EXISTS launch_owner ON app.work_launch_reviews;
  CREATE POLICY launch_owner ON app.work_launch_reviews AS RESTRICTIVE
    USING (requester_id=(SELECT app.private_actor()))
    WITH CHECK (requester_id=(SELECT app.private_actor()));

  -- A root is an active message in the parent text channel, never a reply.
  CREATE OR REPLACE FUNCTION app._work_card_source(org uuid,chat uuid,root uuid,p_kind text)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT EXISTS (
      SELECT FROM app.conversations c
       WHERE c.organization_id=org AND c.id=chat AND c.archived_at IS NULL AND c.layout='text'
         AND ((p_kind='ai_chat' AND c.kind='ai_chat' AND root IS NULL AND EXISTS (
                 SELECT FROM app.ai_chats a WHERE a.organization_id=org AND a.conversation_id=c.id))
           OR (p_kind='channel' AND c.kind='channel' AND root IS NULL)
           OR (p_kind='thread' AND c.kind='channel' AND EXISTS (
                 SELECT FROM app.messages m WHERE m.organization_id=org AND m.conversation_id=c.id
                   AND m.id=root AND m.thread_id IS NULL AND m.deleted_at IS NULL AND m.status IN ('sent','completed')))))
  $fn$;
  REVOKE ALL ON FUNCTION app._work_card_source(uuid,uuid,uuid,text) FROM PUBLIC, ocw_app;

  -- Detect removal and replacement even if the new AI grant has the same effective level.
  -- Source admission itself is decided by AI Chat. A missing generation can only deny.
  CREATE OR REPLACE FUNCTION app._work_ai_generation(org uuid,chat uuid,person uuid)
  RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    WITH binding AS (
      SELECT a.owner_user_id=person AS owns,
        (SELECT jsonb_agg(jsonb_build_array(g.id,g.xmin::text,g.level) ORDER BY g.id)
         FROM app.ai_chat_grants g WHERE g.organization_id=org AND g.conversation_id=chat
           AND g.revoked_at IS NULL AND (g.subject_kind='org'
             OR (g.subject_kind='user' AND g.subject_id=person)
             OR (g.subject_kind='unit' AND EXISTS (
               SELECT FROM app.unit_memberships u JOIN app.org_units ou
                 ON ou.organization_id=u.organization_id AND ou.id=u.unit_id
                WHERE u.organization_id=org AND u.user_id=person AND g.subject_id=ANY(ou.path))))) grants,
        (SELECT jsonb_agg(jsonb_build_array(u.unit_id,u.xmin::text,ou.path) ORDER BY u.unit_id)
           FROM app.unit_memberships u JOIN app.org_units ou ON ou.organization_id=u.organization_id AND ou.id=u.unit_id
          WHERE u.organization_id=org AND u.user_id=person) units
        FROM app.ai_chats a JOIN app.conversations c ON c.organization_id=a.organization_id AND c.id=a.conversation_id
       WHERE a.organization_id=org AND a.conversation_id=chat AND c.archived_at IS NULL AND c.kind='ai_chat'
    )
    SELECT encode(sha256(convert_to(jsonb_build_array(owns,grants,units)::text,'UTF8')),'hex')
      FROM binding WHERE owns OR grants IS NOT NULL
  $fn$;
  REVOKE ALL ON FUNCTION app._work_ai_generation(uuid,uuid,uuid) FROM PUBLIC, ocw_app;

  CREATE OR REPLACE FUNCTION app.check_work_launch_review()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  BEGIN
    IF TG_OP='INSERT' THEN
      IF NEW.state<>'pending' OR NEW.expires_at<=clock_timestamp()
         OR EXISTS (SELECT FROM app.work_sessions s WHERE s.organization_id=NEW.organization_id AND s.id=NEW.session_id)
         OR NOT app._work_card_source(NEW.organization_id,NEW.conversation_id,NEW.thread_root_id,NEW.source_kind)
         OR NOT EXISTS (SELECT FROM app.devices d WHERE d.organization_id=NEW.organization_id AND d.id=NEW.device_id
               AND d.key_generation=NEW.host_generation AND d.revoked_at IS NULL)
         OR (NEW.origin_device_id IS NOT NULL AND NOT EXISTS (
             SELECT FROM app.devices d WHERE d.organization_id=NEW.organization_id AND d.id=NEW.origin_device_id
               AND d.owner_user_id=NEW.requester_id AND d.identity_state='bound' AND d.revoked_at IS NULL)) THEN
        RAISE EXCEPTION 'Invalid work launch review' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.state<>'pending' OR NEW.state NOT IN ('consumed','rejected','expired')
       OR (NEW.state='expired') IS DISTINCT FROM (OLD.expires_at<=clock_timestamp())
       OR (to_jsonb(NEW)-'state') IS DISTINCT FROM (to_jsonb(OLD)-'state') THEN
      RAISE EXCEPTION 'Invalid work launch transition' USING ERRCODE='23514';
    END IF;
    NEW.closed_at:=clock_timestamp();
    NEW.protected_input:=NULL;
    IF NEW.state='consumed' THEN NEW.consumed_tx:=pg_current_xact_id()::text; END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.check_work_launch_review() FROM PUBLIC,ocw_app;
  CREATE OR REPLACE TRIGGER work_launch_review_guard BEFORE INSERT OR UPDATE ON app.work_launch_reviews
    FOR EACH ROW EXECUTE FUNCTION app.check_work_launch_review();

  -- A tenant maintenance transaction can discard expired ciphertext without reading a review.
  CREATE OR REPLACE FUNCTION app.expire_work_launch_reviews()
  RETURNS integer LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    WITH due AS MATERIALIZED (
      SELECT organization_id,id FROM app.work_launch_reviews
       WHERE organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
         AND nullif(current_setting('app.user_id',true),'') IS NULL
         AND state='pending' AND expires_at<=statement_timestamp()
       ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED
    ), closed AS (
      UPDATE app.work_launch_reviews r SET state='expired' FROM due
       WHERE r.organization_id=due.organization_id AND r.id=due.id AND r.state='pending'
         AND r.expires_at<=clock_timestamp() RETURNING 1
    )
    SELECT count(*)::integer FROM closed
  $fn$;
  REVOKE ALL ON FUNCTION app.expire_work_launch_reviews() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.expire_work_launch_reviews() TO ocw_app;

  -- Never treat absence under requester RLS as evidence of an ordinary session.
  -- A provisional start may use its own reviewed facts inside its consuming transaction.
  CREATE OR REPLACE FUNCTION app._work_launch_ceiling(p_session uuid,p_user uuid)
  RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE
    org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
    entry record;
    allowed text[];
  BEGIN
    SELECT r.state,r.consumed_tx,r.requester_id,o.message_id,x.permissions,x.template,
           x.source_generation,o.conversation_id,o.source_kind,m.id AS member_id
      INTO entry FROM app.work_launch_reviews r
      LEFT JOIN app.work_launch_origins o ON o.organization_id=r.organization_id AND o.work_session_id=r.session_id
      LEFT JOIN app.work_launch_readers x ON x.organization_id=o.organization_id
        AND x.work_session_id=o.work_session_id AND x.user_id=p_user
      LEFT JOIN app.org_members m ON m.organization_id=x.organization_id AND m.id=x.member_id AND m.deactivated_at IS NULL
      WHERE r.organization_id=org AND r.session_id=p_session;
    IF NOT FOUND THEN RETURN '{}'::text[]; END IF;
    IF entry.state<>'consumed' THEN RETURN ARRAY['launch_blocked']; END IF;
    IF entry.message_id IS NULL THEN
      IF entry.requester_id=p_user AND entry.consumed_tx=pg_current_xact_id_if_assigned()::text THEN
        SELECT ARRAY(SELECT jsonb_array_elements_text(x->'permissions')) INTO allowed
          FROM app.work_launch_reviews r CROSS JOIN LATERAL jsonb_array_elements(r.readers) x
          WHERE r.organization_id=org AND r.session_id=p_session AND x->>'userId'=p_user::text;
        IF 'work_session.read'=ANY(allowed) THEN RETURN ARRAY['launch_bound','launch_owner']||allowed; END IF;
      END IF;
      RETURN ARRAY['launch_blocked'];
    END IF;
    IF entry.member_id IS NULL OR (entry.source_kind='ai_chat' AND
       entry.source_generation IS DISTINCT FROM app._work_ai_generation(org,entry.conversation_id,p_user)) THEN
      RETURN ARRAY['launch_blocked'];
    END IF;
    RETURN CASE WHEN entry.template='owner' THEN ARRAY['launch_bound','launch_owner']
                ELSE ARRAY['launch_bound'] END || entry.permissions;
  END
  $fn$;
  DROP POLICY IF EXISTS launch_reader ON app.work_launch_readers;
  CREATE POLICY launch_reader ON app.work_launch_readers AS RESTRICTIVE
    USING (user_id=app.private_actor() AND EXISTS (SELECT FROM app.work_sessions s
      WHERE s.organization_id=work_launch_readers.organization_id AND s.id=work_launch_readers.work_session_id))
    WITH CHECK(false);
  DROP POLICY IF EXISTS launch_viewer ON app.work_launch_origins;
  CREATE POLICY launch_viewer ON app.work_launch_origins AS RESTRICTIVE
    USING (app.private_actor() IS NOT NULL AND EXISTS (SELECT FROM app.work_sessions s
      WHERE s.organization_id=work_launch_origins.organization_id AND s.id=work_launch_origins.work_session_id))
    WITH CHECK(false);
  DROP POLICY IF EXISTS result_viewer ON app.work_result_cards;
  CREATE POLICY result_viewer ON app.work_result_cards AS RESTRICTIVE
    USING (app.private_actor() IS NOT NULL AND EXISTS (SELECT FROM app.session_artifacts a
      WHERE a.organization_id=work_result_cards.organization_id AND a.work_session_id=work_result_cards.work_session_id
        AND a.id=work_result_cards.artifact_id AND a.version=work_result_cards.artifact_version))
    WITH CHECK(false);

  -- Chat allocates the sequence and accounts for replies in this transaction.
  -- Only these two operations can mint an association. Neither can adopt a pre-existing message.
  CREATE OR REPLACE FUNCTION app.post_work_launch(p_review uuid,p_message uuid,p_seq bigint)
  RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE
    org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
    actor uuid:=app.private_actor();
    r app.work_launch_reviews%ROWTYPE;
    host uuid;
    issued uuid;
    n integer;
  BEGIN
    SELECT * INTO r FROM app.work_launch_reviews
      WHERE organization_id=org AND id=p_review AND requester_id=actor
        AND state='consumed' AND consumed_tx=pg_current_xact_id()::text AND expires_at>clock_timestamp()
      FOR UPDATE;
    IF NOT FOUND OR p_seq<=0 OR NOT app._work_card_source(org,r.conversation_id,r.thread_root_id,r.source_kind) THEN
      RAISE EXCEPTION 'Unavailable work launch' USING ERRCODE='23514';
    END IF;
    SELECT d.owner_user_id INTO host FROM app.work_sessions s
      JOIN app.devices d ON d.organization_id=s.organization_id AND d.id=s.device_id
      JOIN app.projects p ON p.organization_id=s.organization_id AND p.id=s.project_id AND p.device_id=d.id
      WHERE s.organization_id=org AND s.id=r.session_id AND s.created_by=actor AND s.started_by_agent_id IS NULL
        AND s.project_id=r.project_id AND s.device_id=r.device_id AND s.runtime=r.runtime
        AND s.status NOT IN ('archived','failed') AND s.visibility IN ('owner','people')
        AND d.key_generation=r.host_generation AND d.revoked_at IS NULL AND p.removed_at IS NULL
        AND d.identity_state='bound' AND d.status='online' AND d.current_connection_id IS NOT NULL
      FOR SHARE OF s,d,p;
    IF host IS NULL OR NOT (r.readers @> jsonb_build_array(jsonb_build_object('userId',actor,'template','owner')))
       OR NOT (r.readers @> jsonb_build_array(jsonb_build_object('userId',host)))
       OR (r.source_kind='ai_chat' AND NOT EXISTS (SELECT FROM app.ai_chats a
              WHERE a.organization_id=org AND a.conversation_id=r.conversation_id AND a.owner_user_id=actor))
       OR (r.source_kind<>'ai_chat' AND NOT EXISTS (SELECT FROM app.conversation_members cm
              WHERE cm.organization_id=org AND cm.conversation_id=r.conversation_id
                AND cm.member_id=actor AND cm.member_kind='user')) THEN
      RAISE EXCEPTION 'Unavailable work launch' USING ERRCODE='23514';
    END IF;
    INSERT INTO app.messages(id,organization_id,conversation_id,thread_id,seq,author_kind,body)
      VALUES(p_message,org,r.conversation_id,r.thread_root_id,p_seq,'system','Work Zone update');
    INSERT INTO app.work_launch_origins(organization_id,work_session_id,review_id,operation_id,
        message_id,initiator_id,source_kind,conversation_id,thread_root_id)
      VALUES(org,r.session_id,r.id,r.operation_id,p_message,actor,r.source_kind,r.conversation_id,r.thread_root_id)
      RETURNING generation INTO issued;
    INSERT INTO app.work_launch_readers(organization_id,work_session_id,user_id,member_id,
       template,permissions,source_access,source_generation)
    SELECT org,r.session_id,m.user_id,m.id,x.template,x.permissions,x."sourceAccess",
      CASE WHEN r.source_kind='ai_chat' THEN app._work_ai_generation(org,r.conversation_id,m.user_id) END
      FROM jsonb_to_recordset(r.readers) AS x("userId" uuid,template text,permissions text[],"sourceAccess" text)
      JOIN app.org_members m ON m.organization_id=org AND m.user_id=x."userId" AND m.deactivated_at IS NULL
     WHERE (x.template='owner')=(m.user_id=actor)
       AND (x."sourceAccess" IS NOT NULL)=(r.source_kind='ai_chat')
       AND (x."sourceAccess" IS DISTINCT FROM 'view' OR x.template='viewer')
       AND NOT EXISTS (SELECT FROM unnest(x.permissions) perm WHERE perm !~ '^work_session[.][a-z_]+$')
       AND (r.source_kind<>'ai_chat' OR m.user_id=actor OR x.permissions <@
          ARRAY['work_session.read','work_session.comment','work_session.prompt','work_session.steer','work_session.queue']);
    GET DIAGNOSTICS n=ROW_COUNT;
    IF n<>jsonb_array_length(r.readers) THEN RAISE EXCEPTION 'Invalid audience' USING ERRCODE='23514'; END IF;
    RETURN issued;
  END
  $fn$;

  CREATE OR REPLACE FUNCTION app.post_work_result(p_operation uuid,p_session uuid,p_artifact uuid,
      p_revision integer,p_chat uuid,p_root uuid,p_launch uuid,p_generation uuid,p_message uuid,p_seq bigint)
  RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE
    org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
    actor uuid:=app.private_actor();
    kind text:=CASE WHEN p_launch IS NOT NULL THEN 'ai_chat' WHEN p_root IS NOT NULL THEN 'thread' ELSE 'channel' END;
    issued uuid;
  BEGIN
    IF actor IS NULL OR p_seq<=0 OR NOT app._work_card_source(org,p_chat,p_root,kind)
       OR NOT app.session_artifact_visible(p_session,p_artifact,p_revision)
       OR NOT EXISTS (SELECT FROM app.session_artifacts a WHERE a.organization_id=org AND a.id=p_artifact
           AND a.version=p_revision AND a.work_session_id=p_session AND a.actor_id=actor)
       OR (kind<>'ai_chat' AND NOT EXISTS (SELECT FROM app.conversation_members cm
           WHERE cm.organization_id=org AND cm.conversation_id=p_chat AND cm.member_id=actor AND cm.member_kind='user'))
       OR (kind='ai_chat' AND NOT EXISTS (
           SELECT FROM app.work_launch_origins o JOIN app.messages m ON m.organization_id=o.organization_id
             AND m.conversation_id=o.conversation_id AND m.id=o.message_id
            WHERE o.organization_id=org AND o.work_session_id=p_session AND o.conversation_id=p_chat
              AND o.source_kind='ai_chat' AND o.message_id=p_launch AND o.generation=p_generation
              AND o.retired_at IS NULL AND m.deleted_at IS NULL AND m.author_kind='system' AND m.author_id IS NULL
            FOR SHARE OF o,m)) THEN
      RAISE EXCEPTION 'Unavailable work result' USING ERRCODE='23514';
    END IF;
    INSERT INTO app.messages(id,organization_id,conversation_id,thread_id,seq,author_kind,body)
      VALUES(p_message,org,p_chat,p_root,p_seq,'system','Work Zone update');
    INSERT INTO app.work_result_cards(organization_id,work_session_id,operation_id,artifact_id,artifact_version,
          message_id,initiator_id,source_kind,conversation_id,thread_root_id,launch_message_id,launch_generation)
      VALUES(org,p_session,p_operation,p_artifact,p_revision,p_message,actor,kind,p_chat,p_root,p_launch,p_generation)
      RETURNING generation INTO issued;
    RETURN issued;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.post_work_launch(uuid,uuid,bigint),
    app.post_work_result(uuid,uuid,uuid,integer,uuid,uuid,uuid,uuid,uuid,bigint) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.post_work_launch(uuid,uuid,bigint),
    app.post_work_result(uuid,uuid,uuid,integer,uuid,uuid,uuid,uuid,uuid,bigint) TO ocw_app;

  -- Revocation clears the old pairing before an epoch rotation. No ON UPDATE CASCADE.
  DROP POLICY IF EXISTS launch_follow_owner ON app.work_launch_follows;
  CREATE POLICY launch_follow_owner ON app.work_launch_follows AS RESTRICTIVE
    USING (user_id=app.private_actor() AND EXISTS (
      SELECT FROM app.work_session_follows f JOIN app.work_launch_origins o
        ON f.organization_id=o.organization_id AND f.work_session_id=o.work_session_id
       WHERE f.organization_id=work_launch_follows.organization_id AND f.user_id=work_launch_follows.user_id
         AND f.work_session_id=work_launch_follows.work_session_id AND f.epoch=work_launch_follows.epoch
         AND o.message_id=work_launch_follows.message_id AND o.generation=work_launch_follows.generation
         AND o.retired_at IS NULL AND f.revoked_at IS NULL));
  CREATE OR REPLACE FUNCTION app.expire_work_launch_follow() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  BEGIN
    DELETE FROM app.work_launch_follows WHERE organization_id=OLD.organization_id
      AND work_session_id=OLD.work_session_id AND user_id=OLD.user_id AND epoch=OLD.epoch;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.expire_work_launch_follow() FROM PUBLIC,ocw_app;
  CREATE OR REPLACE TRIGGER expire_work_launch_follow BEFORE UPDATE OF revoked_at ON app.work_session_follows
    FOR EACH ROW WHEN (OLD.revoked_at IS DISTINCT FROM NEW.revoked_at)
    EXECUTE FUNCTION app.expire_work_launch_follow();

  -- Only the exact owner or the tenant delivery worker can resolve the
  -- current subscription epoch. Chat still checks this conversation as the
  -- recipient before any notice is composed or returned.
  CREATE OR REPLACE FUNCTION app.work_launch_follow_source(p_session uuid,p_user uuid,p_epoch uuid)
  RETURNS TABLE(conversation_id uuid,source_kind text,live boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT l.conversation_id,o.source_kind,
      o.retired_at IS NULL AND m.deleted_at IS NULL AND m.author_kind='system' AND m.author_id IS NULL
      AND m.thread_id IS NOT DISTINCT FROM o.thread_root_id
      AND app._work_card_source(o.organization_id,o.conversation_id,o.thread_root_id,o.source_kind)
    FROM app.work_launch_follows l
      JOIN app.work_launch_origins o ON o.organization_id=l.organization_id
        AND o.work_session_id=l.work_session_id AND o.conversation_id=l.conversation_id
        AND o.message_id=l.message_id AND o.generation=l.generation
      JOIN app.messages m ON m.organization_id=o.organization_id AND m.id=o.message_id
      JOIN app.work_session_follows f ON f.organization_id=l.organization_id AND f.work_session_id=l.work_session_id
        AND f.user_id=l.user_id AND f.epoch=l.epoch AND f.revoked_at IS NULL
    WHERE l.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND l.user_id=p_user AND l.work_session_id=p_session AND l.epoch=p_epoch
      AND (nullif(current_setting('app.user_id',true),'') IS NULL OR p_user=app.private_actor())
  $fn$;
  REVOKE ALL ON FUNCTION app.work_launch_follow_source(uuid,uuid,uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.work_launch_follow_source(uuid,uuid,uuid) TO ocw_app;

  -- A source withdrawal must finish the linked epoch even when a grant is
  -- restored before the reader returns. Only narrow, never create or restore
  -- access. Existing session loss triggers still handle the destination.
  CREATE OR REPLACE FUNCTION app.retire_launch_follows() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE
    org uuid:=CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
    chat uuid;
    person uuid;
    target uuid;
  BEGIN
    CASE TG_TABLE_NAME
      WHEN 'work_launch_origins' THEN target:=NEW.work_session_id;
      WHEN 'conversations' THEN chat:=NEW.id;
      WHEN 'conversation_members' THEN
        IF OLD.member_kind<>'user' THEN RETURN NULL; END IF;
        chat:=OLD.conversation_id;
        person:=OLD.member_id;
      WHEN 'ai_chat_grants' THEN
        chat:=CASE WHEN TG_OP='INSERT' THEN NEW.conversation_id ELSE OLD.conversation_id END;
      WHEN 'permission_rules' THEN
        IF NEW.effect<>'deny' OR NEW.permission NOT IN ('channel.read','channel.*','ai_chat.read','ai_chat.*')
          OR NEW.tool IS NOT NULL OR NEW.path_prefix IS NOT NULL OR NEW.subject_kind='agent'
        THEN RETURN NULL; END IF;
      WHEN 'org_members','unit_memberships' THEN
        person:=CASE WHEN TG_OP='INSERT' THEN NEW.user_id ELSE OLD.user_id END;
      WHEN 'org_units' THEN NULL;
      ELSE RETURN NULL;
    END CASE;
    PERFORM pg_advisory_xact_lock(hashtextextended('work-follow:'||org::text,0));
    UPDATE app.work_session_follows f SET revoked_at=clock_timestamp()
      FROM app.work_launch_follows l JOIN app.work_launch_origins o
        ON o.organization_id=l.organization_id AND o.work_session_id=l.work_session_id
          AND o.generation=l.generation AND o.message_id=l.message_id AND o.conversation_id=l.conversation_id
      JOIN app.conversations c ON c.organization_id=o.organization_id AND c.id=o.conversation_id
      JOIN app.work_launch_readers x ON x.organization_id=o.organization_id
        AND x.work_session_id=o.work_session_id AND x.user_id=l.user_id
      JOIN app.org_members m ON m.organization_id=org AND m.user_id=l.user_id
      WHERE f.organization_id=org AND f.work_session_id=l.work_session_id AND f.user_id=l.user_id
        AND l.organization_id=org AND l.epoch=f.epoch AND f.revoked_at IS NULL
        AND (chat IS NULL OR l.conversation_id=chat) AND (person IS NULL OR l.user_id=person)
        AND (target IS NULL OR l.work_session_id=target)
        AND (o.retired_at IS NOT NULL OR c.archived_at IS NOT NULL OR c.layout<>'text'
          OR (o.source_kind='ai_chat' AND x.source_generation IS DISTINCT FROM
            app._work_ai_generation(org,c.id,l.user_id))
          OR (o.source_kind<>'ai_chat' AND c.visibility<>'public' AND NOT EXISTS (
            SELECT FROM app.conversation_members cm WHERE cm.organization_id=org AND cm.conversation_id=c.id
              AND cm.member_id=l.user_id AND cm.member_kind='user'))
          OR EXISTS (
            SELECT FROM app.permission_rules r WHERE r.organization_id=org AND r.effect='deny'
              AND (r.permission IN ('channel.read','channel.*') OR
                (o.source_kind='ai_chat' AND r.permission IN ('ai_chat.read','ai_chat.*')))
              AND r.path_prefix IS NULL AND r.tool IS NULL
              AND (r.subject_kind='everyone' OR (r.subject_kind='role' AND r.subject_id=m.role)
                OR (r.subject_kind='user' AND r.subject_id=m.user_id::text))
              AND (r.scope_unit_id IS NULL OR EXISTS (
                SELECT FROM app.unit_memberships um JOIN app.org_units u ON u.organization_id=um.organization_id AND u.id=um.unit_id
                WHERE um.organization_id=org AND um.user_id=m.user_id AND r.scope_unit_id=ANY(u.path)))
          ));
    RETURN NULL;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.retire_launch_follows() FROM PUBLIC,ocw_app;
  DROP TRIGGER IF EXISTS retire_launch_follows ON app.work_launch_origins;
  CREATE CONSTRAINT TRIGGER retire_launch_follows AFTER UPDATE OF retired_at ON app.work_launch_origins
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_launch_follows();
  DROP TRIGGER IF EXISTS retire_launch_follows ON app.conversation_members;
  CREATE CONSTRAINT TRIGGER retire_launch_follows AFTER DELETE OR UPDATE OF member_id,member_kind,conversation_id ON app.conversation_members
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_launch_follows();
  DROP TRIGGER IF EXISTS retire_launch_follows ON app.conversations;
  CREATE CONSTRAINT TRIGGER retire_launch_follows AFTER UPDATE OF archived_at,visibility,layout ON app.conversations
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_launch_follows();
  DROP TRIGGER IF EXISTS retire_launch_follows ON app.ai_chat_grants;
  CREATE CONSTRAINT TRIGGER retire_launch_follows AFTER INSERT OR UPDATE OR DELETE ON app.ai_chat_grants
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_launch_follows();
  DROP TRIGGER IF EXISTS retire_launch_follows ON app.permission_rules;
  CREATE CONSTRAINT TRIGGER retire_launch_follows AFTER INSERT OR UPDATE ON app.permission_rules
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_launch_follows();
  DROP TRIGGER IF EXISTS retire_launch_follows ON app.org_members;
  CREATE CONSTRAINT TRIGGER retire_launch_follows AFTER UPDATE OF role ON app.org_members
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_launch_follows();
  DROP TRIGGER IF EXISTS retire_launch_follows ON app.unit_memberships;
  CREATE CONSTRAINT TRIGGER retire_launch_follows AFTER INSERT OR UPDATE OR DELETE ON app.unit_memberships
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_launch_follows();
  DROP TRIGGER IF EXISTS retire_launch_follows ON app.org_units;
  CREATE CONSTRAINT TRIGGER retire_launch_follows AFTER UPDATE OF path ON app.org_units
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_launch_follows();

  -- Tombstoning the notice or its root invalidates the link. Never recreate, relabel or move it.
  CREATE OR REPLACE FUNCTION app.protect_work_notice() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE
    target uuid;
    org uuid;
    bound boolean;
  BEGIN
    IF TG_TABLE_NAME='message_cards' THEN
      target:=NEW.message_id;
      org:=NEW.organization_id;
    ELSE
      target:=OLD.id;
      org:=OLD.organization_id;
    END IF;
    bound:=EXISTS(SELECT FROM app.work_launch_origins WHERE organization_id=org AND message_id=target)
        OR EXISTS(SELECT FROM app.work_result_cards WHERE organization_id=org AND message_id=target);
    IF TG_TABLE_NAME='message_cards' THEN
      IF bound THEN RAISE EXCEPTION 'Work notice is not an agent card' USING ERRCODE='23514'; END IF;
      RETURN NEW;
    END IF;
    IF bound AND ((to_jsonb(OLD)-ARRAY['deleted_at','deleted_by','body','reply_count','last_reply_at','search_tsv'])
                 IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['deleted_at','deleted_by','body','reply_count','last_reply_at','search_tsv'])
              OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at)
              OR (NEW.deleted_at IS NULL AND NEW.body IS DISTINCT FROM OLD.body)
              OR (NEW.deleted_at IS NOT NULL AND NEW.body<>'')) THEN
      RAISE EXCEPTION 'Immutable work notice' USING ERRCODE='23514';
    END IF;
    IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
      UPDATE app.work_launch_origins SET retired_at=clock_timestamp(),version=version+1
        WHERE organization_id=org AND (message_id=target OR thread_root_id=target) AND retired_at IS NULL;
      UPDATE app.work_result_cards SET retired_at=clock_timestamp(),version=version+1
        WHERE organization_id=org AND (message_id=target OR thread_root_id=target OR launch_message_id=target)
          AND retired_at IS NULL;
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.protect_work_notice() FROM PUBLIC,ocw_app;
  CREATE OR REPLACE TRIGGER protect_work_notice BEFORE UPDATE ON app.messages
    FOR EACH ROW EXECUTE FUNCTION app.protect_work_notice();
  CREATE OR REPLACE TRIGGER protect_work_notice_card BEFORE INSERT OR UPDATE OF message_id,organization_id ON app.message_cards
    FOR EACH ROW EXECUTE FUNCTION app.protect_work_notice();

  -- Only an actual session snapshot in this transaction may advance a live launch.
  -- One neutral refresh per transaction suffices even if a device reports several
  -- states before commit. Access sweeps can request a refresh without a new state.
  CREATE OR REPLACE FUNCTION app.refresh_work_launch(p_session uuid,p_seq bigint)
  RETURNS TABLE(notice_id uuid,chat_id uuid) LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE
    org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
    actor uuid:=app.private_actor();
    binding record;
    snapshot jsonb;
    previous jsonb;
    topic text:='ws:'||p_session::text;
  BEGIN
    SELECT o.*,o.xmin::text AS version_tx INTO binding
      FROM app.work_launch_origins o JOIN app.messages m
        ON m.organization_id=o.organization_id AND m.conversation_id=o.conversation_id AND m.id=o.message_id
      WHERE o.organization_id=org AND o.work_session_id=p_session AND o.retired_at IS NULL
        AND m.author_kind='system' AND m.author_id IS NULL AND m.deleted_at IS NULL AND m.status='sent'
        AND m.thread_id IS NOT DISTINCT FROM o.thread_root_id AND m.body='Work Zone update'
        AND app._work_card_source(org,o.conversation_id,o.thread_root_id,o.source_kind);
    IF NOT FOUND OR binding.version_tx=pg_current_xact_id_if_assigned()::text THEN RETURN; END IF;
    IF p_seq IS NULL THEN
      IF nullif(current_setting('app.user_id',true),'') IS NOT NULL THEN RETURN; END IF;
    ELSE
      IF nullif(current_setting('app.user_id',true),'') IS NOT NULL AND
        (actor IS NULL OR NOT app.work_session_access(p_session,actor) && ARRAY['creator','viewer','device_owner','admin'])
        THEN RETURN; END IF;
      SELECT e.payload INTO snapshot FROM app.stream_events e
        WHERE e.organization_id=org AND e.stream_id=topic AND e.seq=p_seq
          AND e.type='work_session.updated' AND e.payload->>'id'=p_session::text
          AND e.actor_user_id IS NOT DISTINCT FROM actor AND e.xmin::text=pg_current_xact_id_if_assigned()::text;
      IF NOT FOUND THEN RETURN; END IF;
      SELECT e.payload INTO previous FROM app.stream_events e
        WHERE e.organization_id=org AND e.stream_id=topic AND e.seq<p_seq
          AND e.type='work_session.updated' ORDER BY e.seq DESC LIMIT 1;
      IF NOT EXISTS(SELECT FROM unnest(ARRAY['status','title','runtime','deviceName','queuedCount',
        'pendingApprovals','visibility','runningSince','settledAt']) AS k
        WHERE snapshot->k IS DISTINCT FROM previous->k) THEN RETURN; END IF;
      UPDATE app.work_launch_origins o SET version=o.version+1,
        status=CASE snapshot->>'status'
          WHEN 'running' THEN 'running' WHEN 'completed' THEN 'succeeded'
          WHEN 'failed' THEN 'failed' WHEN 'archived' THEN 'cancelled' ELSE 'info' END
        WHERE o.organization_id=org AND o.work_session_id=p_session AND o.generation=binding.generation
          AND o.version=binding.version AND o.retired_at IS NULL;
      IF NOT FOUND THEN RETURN; END IF;
    END IF;
    RETURN QUERY SELECT binding.message_id,binding.conversation_id;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.refresh_work_launch(uuid,bigint) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.refresh_work_launch(uuid,bigint) TO ocw_app;

  -- A worker can advance a known live binding. Status is a closed enum and carries no text.
  CREATE OR REPLACE FUNCTION app.advance_work_card(p_message uuid,p_generation uuid,p_version integer,p_status text)
  RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE
    org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
    result integer;
  BEGIN
    IF nullif(current_setting('app.user_id',true),'') IS NOT NULL THEN RETURN NULL; END IF;
    UPDATE app.work_launch_origins SET status=p_status,version=version+1
      WHERE organization_id=org AND message_id=p_message AND generation=p_generation
        AND version=p_version AND retired_at IS NULL RETURNING version INTO result;
    IF NOT FOUND THEN
      UPDATE app.work_result_cards SET status=p_status,version=version+1
        WHERE organization_id=org AND message_id=p_message AND generation=p_generation
          AND version=p_version AND retired_at IS NULL RETURNING version INTO result;
    END IF;
    RETURN result;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.advance_work_card(uuid,uuid,integer,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.advance_work_card(uuid,uuid,integer,text) TO ocw_app;
END
$launch$;

-- ---------------------------------------------------------------- connector accounts (Phase 07.40, ADR-0115 §1)
--
-- D-01, D-03, D-04, D-05. Both tables carry organization_id, so the loop at the top gives them ENABLE + FORCE RLS and
-- tenant_isolation. A member's own account keeps 07.4's strict owner-only rule (an admin of the same organization, a
-- session without a user and any other member read 0 member rows and cannot write one); organization and bot accounts
-- stay tenant-readable as their earlier tables were (any asker's proxy transaction reads the account it uses). FK
-- cascades are not subject to it.
-- Upgrade rehearsals replay this file on schemas from before 07.40: the section applies only once the table exists.
DO $accounts$
BEGIN
  IF to_regclass('app.connector_accounts') IS NULL THEN RETURN; END IF;

  DROP POLICY IF EXISTS personal_owner_only ON app.connector_accounts;
  CREATE POLICY personal_owner_only ON app.connector_accounts AS RESTRICTIVE FOR ALL
    USING (custody <> 'member' OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (custody <> 'member' OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  REVOKE TRUNCATE ON app.connector_accounts, app.connector_account_audiences FROM ocw_app;

  -- A display name made safe for selection, as the 07.30 backfill did: control and format characters removed, at most 60
  -- UTF-16 units, "default" and empty refused. `p_fallback` (a plain ASCII word) is used when nothing safe is left.
  CREATE OR REPLACE FUNCTION app.connector_account_label(p_raw text, p_fallback text)
  RETURNS TABLE (label text, label_key text)
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v_name text;
    v_key text;
  BEGIN
    v_name := left(btrim(regexp_replace(coalesce(p_raw, ''),
      U&'[[:cntrl:]\00ad\0600-\0605\061c\06dd\070f\0890\0891\08e2\180e\200b-\200f\202a-\202e\2060-\206f\feff\fff9-\fffb\+0110bd\+0110cd\+013430-\+01343f\+01bca0-\+01bca3\+01d173-\+01d17a\+0e0001\+0e0020-\+0e007f]', '', 'g')), 60);
    IF char_length(v_name) + regexp_count(v_name, U&'[\+010000-\+10ffff]') > 60 THEN
      v_name := left(v_name, 30);
    END IF;
    v_name := btrim(v_name);
    v_key := lower(app.unaccent('app.unaccent'::regdictionary, normalize(v_name, NFKD)));
    IF v_key IS NULL OR v_key IN ('', 'default') OR char_length(v_key) > 240 THEN
      RETURN QUERY SELECT p_fallback, lower(p_fallback);
    ELSE
      RETURN QUERY SELECT v_name, v_key;
    END IF;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.connector_account_label(text, text) FROM PUBLIC;

  -- A unit target only on a `units` account, a person only on a `people` account: a target never silently turns another
  -- kind of account into a shared one; and only a unit or member of the same organization. AFTER the row: the tenant
  -- policy refuses a cross-tenant row first.
  CREATE OR REPLACE FUNCTION app.check_connector_account_audience() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM app.connector_accounts a
       WHERE a.organization_id = NEW.organization_id AND a.id = NEW.account_id
         AND ((NEW.kind = 'unit' AND a.audience_kind = 'units') OR (NEW.kind = 'user' AND a.audience_kind = 'people'))) THEN
      RAISE EXCEPTION 'connector_account_audience_kind' USING ERRCODE = 'check_violation';
    END IF;
    -- 07.40 review LO-03: the target is a unit or a member of the account's own organization, on insert and on every
    -- update. A unit deleted later leaves its row (it then matches nobody); a target never names another tenant's id.
    IF NEW.kind = 'unit' AND NOT EXISTS (SELECT 1 FROM app.org_units u
       WHERE u.id = NEW.target_id AND u.organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'connector_account_audience_target' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.kind = 'user' AND NOT EXISTS (SELECT 1 FROM app.org_members m
       WHERE m.user_id = NEW.target_id AND m.organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'connector_account_audience_target' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.check_connector_account_audience() FROM PUBLIC;
  DROP TRIGGER IF EXISTS connector_account_audience_kind ON app.connector_account_audiences;
  CREATE TRIGGER connector_account_audience_kind AFTER INSERT OR UPDATE ON app.connector_account_audiences
    FOR EACH ROW EXECUTE FUNCTION app.check_connector_account_audience();

  -- The accounts one call may use (D-03, D-04): the turn's bot's own account, the caller's own accounts, and every shared
  -- account whose audience holds the caller (a unit target includes its subtree), ranked by specificity: bot 3000 > owner
  -- 2000 > people 1000 > units 100 + the depth of the deepest matched unit > company 0. Only the caller's own lens: the
  -- organization is the tenant transaction's, the user must be the transaction's user, and the server's own audience still
  -- wins (`mcp_server_usable`). A pending bot choice is no account. Never returns a secret reference, an issuer or another
  -- person's account. The conversation rule (who reads the result) is applied by the API on top.
  CREATE OR REPLACE FUNCTION app.connector_account_candidates(p_server uuid, p_user uuid, p_agent uuid)
  RETURNS TABLE (account_id uuid, label text, label_key text, custody text, audience_kind text, rank integer,
    is_default boolean, status text, legacy_org boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT a.id, a.label, a.label_key, a.custody, a.audience_kind,
      CASE a.audience_kind
        WHEN 'bot' THEN 3000
        WHEN 'owner' THEN 2000
        WHEN 'people' THEN 1000
        WHEN 'units' THEN 100 + coalesce((
          SELECT max(cardinality(u.path)) FROM app.connector_account_audiences t
            JOIN app.org_units u ON u.organization_id = t.organization_id AND u.id = t.target_id
           WHERE t.organization_id = a.organization_id AND t.account_id = a.id AND t.kind = 'unit'
             AND app.mcp_target_matches(a.organization_id, p_user, 'unit', t.target_id)), 0)
        ELSE 0 END,
      a.is_default, a.status, coalesce(a.aad_form = 3, false)
    FROM app.connector_accounts a
    WHERE a.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND a.server_id = p_server AND a.status <> 'pending'
      AND p_user = nullif(current_setting('app.user_id', true), '')::uuid
      AND app.mcp_server_usable(p_server, p_user)
      AND ((a.audience_kind = 'bot' AND a.agent_id = p_agent)
        OR (a.audience_kind = 'owner' AND a.owner_user_id = p_user)
        OR a.audience_kind = 'company'
        OR (a.audience_kind IN ('units', 'people') AND EXISTS (
          SELECT 1 FROM app.connector_account_audiences t
           WHERE t.organization_id = a.organization_id AND t.account_id = a.id
             AND ((t.kind = 'unit' AND a.audience_kind = 'units') OR (t.kind = 'user' AND a.audience_kind = 'people'))
             AND app.mcp_target_matches(a.organization_id, p_user, t.kind, t.target_id))))
  $fn$;
  REVOKE ALL ON FUNCTION app.connector_account_candidates(uuid, uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.connector_account_candidates(uuid, uuid, uuid) TO ocw_app;

  -- Account deletion must not erase an unresolved refusal before a late answer: a background failure names the exact
  -- account it refused on, checked on insertion against the one account table (07.40, D-05; every account kept its
  -- earlier id). The custody must match the recorded kind and its owner or bot.
  CREATE OR REPLACE FUNCTION app.check_background_account() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF NEW.connection_kind IS NULL THEN RETURN NEW; END IF;
    IF EXISTS (SELECT FROM app.connector_accounts a WHERE a.organization_id=NEW.organization_id
       AND a.server_id=NEW.server_id AND a.id=NEW.connection_id
       AND ((NEW.connection_kind='member' AND a.custody='member' AND a.owner_user_id=NEW.user_id)
         OR (NEW.connection_kind='organization' AND a.custody='org')
         OR (NEW.connection_kind='bot' AND a.custody='bot' AND a.agent_id=NEW.agent_id))) THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'connection not found' USING ERRCODE='foreign_key_violation';
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.check_background_account() FROM PUBLIC;
  DROP TRIGGER IF EXISTS background_account_identity ON app.background_failures;
  CREATE TRIGGER background_account_identity AFTER INSERT ON app.background_failures
    FOR EACH ROW EXECUTE FUNCTION app.check_background_account();

  -- 07.40-02 (D-01, D-02, D-04; R-02, R-04, R-07): every audience question has one function. Each is SECURITY DEFINER as
  -- ocw_migrator with a fixed search_path, takes the organization from the tenant transaction (`app.organization_id`,
  -- never an argument), so another organization's account id answers nothing, and returns ids, kinds, booleans or counts
  -- only: never a label, a secret reference, an issuer or an owner.

  -- Changing a shared account's audience (company ↔ units ↔ people) drops the targets of the earlier kind: an account
  -- never keeps a target its kind does not read, and a kind with no target left matches nobody (never everyone).
  CREATE OR REPLACE FUNCTION app.prune_connector_account_audience() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    DELETE FROM app.connector_account_audiences t
     WHERE t.organization_id = NEW.organization_id AND t.account_id = NEW.id
       AND NOT ((t.kind = 'unit' AND NEW.audience_kind = 'units') OR (t.kind = 'user' AND NEW.audience_kind = 'people'));
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.prune_connector_account_audience() FROM PUBLIC;
  DROP TRIGGER IF EXISTS connector_account_audience_prune ON app.connector_accounts;
  CREATE TRIGGER connector_account_audience_prune AFTER UPDATE OF audience_kind ON app.connector_accounts
    FOR EACH ROW WHEN (OLD.audience_kind IS DISTINCT FROM NEW.audience_kind)
    EXECUTE FUNCTION app.prune_connector_account_audience();

  -- Is `p_user` in the account's audience? The owner for an own account; every active member for a company account; a
  -- member matching some target for a units / people account (a unit target includes its subtree; a deleted unit or an
  -- account without targets matches nobody); never a person for a bot's account. Always ANDed with the server's own
  -- audience (`mcp_server_usable`, which also refuses a deactivated or foreign member). Used for readers (R-02), so it
  -- may be asked about anyone of the organization; it answers a boolean only.
  CREATE OR REPLACE FUNCTION app.connector_account_in_audience(p_account uuid, p_user uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT EXISTS (
      SELECT 1 FROM app.connector_accounts a
       WHERE a.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND a.id = p_account
         AND app.mcp_server_usable(a.server_id, p_user)
         AND ((a.audience_kind = 'owner' AND a.owner_user_id = p_user)
           OR a.audience_kind = 'company'
           OR (a.audience_kind IN ('units', 'people') AND EXISTS (
             SELECT 1 FROM app.connector_account_audiences t
              WHERE t.organization_id = a.organization_id AND t.account_id = a.id
                AND ((t.kind = 'unit' AND a.audience_kind = 'units') OR (t.kind = 'user' AND a.audience_kind = 'people'))
                AND app.mcp_target_matches(a.organization_id, p_user, t.kind, t.target_id)))))
  $fn$;
  REVOKE ALL ON FUNCTION app.connector_account_in_audience(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.connector_account_in_audience(uuid, uuid) TO ocw_app;

  -- R-02: a team or named-people account is offered in a conversation only when EVERY reader is in its audience. No
  -- readers, or an unknown (null) reader, is never covered.
  CREATE OR REPLACE FUNCTION app.connector_account_covers(p_account uuid, p_readers uuid[])
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT coalesce(cardinality(p_readers), 0) > 0
       AND NOT EXISTS (
         SELECT 1 FROM unnest(p_readers) AS r(user_id)
          WHERE r.user_id IS NULL OR NOT app.connector_account_in_audience(p_account, r.user_id))
  $fn$;
  REVOKE ALL ON FUNCTION app.connector_account_covers(uuid, uuid[]) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.connector_account_covers(uuid, uuid[]) TO ocw_app;

  -- The turn policy's offer list (D-04): every account `p_user` may use, plus the turn's bot's own account, per server,
  -- with ids and kinds only (no label, status, owner or secret). A pending bot choice is no account. The session must be
  -- `p_user`'s own or have no person at all (an actorless turn delivery, as `shared_connector_servers`); another person's
  -- lens answers nothing. The conversation rule (who reads) is applied on top by the caller.
  CREATE OR REPLACE FUNCTION app.connector_account_offers(p_user uuid, p_agent uuid)
  RETURNS TABLE (server_id uuid, account_id uuid, custody text, audience_kind text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT a.server_id, a.id, a.custody, a.audience_kind
      FROM app.connector_accounts a
     WHERE a.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
       AND a.status <> 'pending'
       AND (nullif(current_setting('app.user_id', true), '') IS NULL
         OR nullif(current_setting('app.user_id', true), '')::uuid = p_user)
       AND app.mcp_server_usable(a.server_id, p_user)
       AND ((a.audience_kind = 'bot' AND a.agent_id = p_agent)
         OR (a.audience_kind = 'owner' AND a.owner_user_id = p_user)
         OR a.audience_kind = 'company'
         OR (a.audience_kind IN ('units', 'people') AND EXISTS (
           SELECT 1 FROM app.connector_account_audiences t
            WHERE t.organization_id = a.organization_id AND t.account_id = a.id
              AND ((t.kind = 'unit' AND a.audience_kind = 'units') OR (t.kind = 'user' AND a.audience_kind = 'people'))
              AND app.mcp_target_matches(a.organization_id, p_user, t.kind, t.target_id))))
  $fn$;
  REVOKE ALL ON FUNCTION app.connector_account_offers(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.connector_account_offers(uuid, uuid) TO ocw_app;

  -- "Who can use X" (R-04): how many active members are in the account's audience. A count only; the API decides first
  -- who may ask (members for accounts they can use, leads for their units, `mcp.manage` for every account).
  CREATE OR REPLACE FUNCTION app.connector_account_people(p_account uuid)
  RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT count(*)::int FROM app.org_members m
     WHERE m.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
       AND m.deactivated_at IS NULL
       AND app.connector_account_in_audience(p_account, m.user_id)
  $fn$;
  REVOKE ALL ON FUNCTION app.connector_account_people(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.connector_account_people(uuid) TO ocw_app;

  -- One clearing for every custody (Pitfall 10): a server deleted or its URL changed clears every custody, a mode change
  -- the custodies the new mode no longer supports, a deleted bot its own accounts. In the caller's organization only; at
  -- least one of server and bot, and one or more known custodies, else it raises and deletes nothing. Returns only the ids
  -- of the sealed secrets (non-null) the API then removes.
  CREATE OR REPLACE FUNCTION app.clear_connector_accounts(p_server uuid, p_agent uuid, p_custodies text[])
  RETURNS TABLE (secret_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
  BEGIN
    IF p_server IS NULL AND p_agent IS NULL THEN
      RAISE EXCEPTION 'clear_connector_accounts_needs_a_key' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF coalesce(cardinality(p_custodies), 0) = 0 OR EXISTS (
         SELECT 1 FROM unnest(p_custodies) AS c(custody) WHERE c.custody IS NULL OR c.custody NOT IN ('member', 'org', 'bot')) THEN
      RAISE EXCEPTION 'clear_connector_accounts_custody' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY
      WITH gone AS (
        DELETE FROM app.connector_accounts a
         WHERE a.organization_id = v_org
           AND (p_server IS NULL OR a.server_id = p_server)
           AND (p_agent IS NULL OR a.agent_id = p_agent)
           AND a.custody = ANY (p_custodies)
        RETURNING a.secret_id AS sid)
      SELECT g.sid FROM gone g WHERE g.sid IS NOT NULL;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.clear_connector_accounts(uuid, uuid, text[]) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.clear_connector_accounts(uuid, uuid, text[]) TO ocw_app;

  -- The member readers answer from the one account table (CC-04), with their 07.4 signatures and result shapes; they read
  -- member custody only. The admin's member count (UI-SPEC R4) is a number per server, never an owner id.
  CREATE OR REPLACE FUNCTION app.connector_connection_counts(p_server_id uuid DEFAULT NULL)
  RETURNS TABLE (server_id uuid, connections integer)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT a.server_id, count(DISTINCT a.owner_user_id)::int FROM app.connector_accounts a
    WHERE a.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND a.custody = 'member'
      AND (p_server_id IS NULL OR a.server_id = p_server_id)
    GROUP BY a.server_id
  $fn$;
  REVOKE ALL ON FUNCTION app.connector_connection_counts(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.connector_connection_counts(uuid) TO ocw_app;

  -- An actorless turn delivery may see whether one of the person's accounts has been shared with this conversation. It
  -- gets only the server id, never the account, its label, status or credentials.
  CREATE OR REPLACE FUNCTION app.shared_connector_servers(p_user uuid, p_conversation uuid)
  RETURNS TABLE (server_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT DISTINCT a.server_id FROM app.member_account_shares s
    JOIN app.connector_accounts a ON a.id = s.resource_id AND a.organization_id = s.organization_id
      AND a.custody = 'member' AND a.owner_user_id = s.user_id
    WHERE s.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND s.user_id = p_user AND s.conversation_id = p_conversation AND s.revoked_at IS NULL
      AND s.resource_kind = 'connector'
      AND (nullif(current_setting('app.user_id', true), '') IS NULL
        OR nullif(current_setting('app.user_id', true), '')::uuid = p_user)
  $fn$;
  REVOKE ALL ON FUNCTION app.shared_connector_servers(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.shared_connector_servers(uuid, uuid) TO ocw_app;

  -- The review counts people, even when they have several accounts. No account or owner id is returned.
  CREATE OR REPLACE FUNCTION app.mcp_audience_impact(p_server uuid, p_kind text, p_targets jsonb)
  RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT count(DISTINCT a.owner_user_id)::int
    FROM app.connector_accounts a
    JOIN app.org_members m ON m.organization_id = a.organization_id
      AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid
    WHERE a.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND a.custody = 'member'
      AND m.role = 'admin' AND m.deactivated_at IS NULL AND a.server_id = p_server AND p_kind IN ('user', 'unit')
      AND app.mcp_server_usable(a.server_id, a.owner_user_id)
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(p_targets) AS t(target_id)
        WHERE app.mcp_target_matches(a.organization_id, a.owner_user_id, p_kind, t.target_id::uuid))
  $fn$;
  REVOKE ALL ON FUNCTION app.mcp_audience_impact(uuid, text, jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.mcp_audience_impact(uuid, text, jsonb) TO ocw_app;
END
$accounts$;

-- ---------------------------------------------------------------- connect by talking (Phase 07.41, ADR-0115 §2)
--
-- D-02, D-03. `connect_requests` carries organization_id, so the loop at the top gives it ENABLE + FORCE RLS and
-- tenant_isolation. A request is its asker's alone, the strict owner-only shape on the row's own `asker_user_id`: an
-- admin of the same organization, another member and a session without a user read 0 rows and cannot insert, update or
-- delete one (the OAuth callback reads it as the asker). FK cascades are not subject to it.
-- Upgrade rehearsals replay this file on schemas from before 07.41: the section applies only once the table exists.
DO $connect$
BEGIN
  IF to_regclass('app.connect_requests') IS NULL THEN RETURN; END IF;

  DROP POLICY IF EXISTS personal_owner_only ON app.connect_requests;
  CREATE POLICY personal_owner_only ON app.connect_requests AS RESTRICTIVE FOR ALL
    USING (asker_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (asker_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  REVOKE TRUNCATE ON app.connect_requests FROM ocw_app;
END
$connect$;

-- Connect from a session (Phase 07.42, ADR-0117 §6). Both tables carry organization_id, so the loop at the top gives them
-- ENABLE + FORCE RLS and tenant_isolation.
-- - `connect_session_cards`: a request stays its asker's alone (above), so what the session's other readers see of its
--   card is this copy of its coarse fields. A row is read by whoever has one of the seeing relations of the
--   `work_sessions` backstop, decided by `app.work_session_access` alone; a transaction without a user reads none. Only
--   the asker writes it, and only a reader of the session starts one. The asker keeps reading their own row after losing
--   the session: PostgreSQL judges an UPDATE by the SELECT policy too, and the last state of a sign-in that was already
--   under way must still land. It tells them nothing their own request does not. The route decides what is shown.
-- - `connect_work_calls`: a person's own calls, append-only, so nobody but the clock gives a call back.
-- TRUNCATE ignores RLS, so the app role never truncates either.
DO $connect_work$
BEGIN
  IF to_regclass('app.connect_session_cards') IS NULL THEN RETURN; END IF;

  DROP POLICY IF EXISTS session_readers ON app.connect_session_cards;
  CREATE POLICY session_readers ON app.connect_session_cards AS RESTRICTIVE FOR SELECT
    USING (asker_user_id = nullif(current_setting('app.user_id', true), '')::uuid
      OR app.work_session_access(work_session_id, nullif(current_setting('app.user_id', true), '')::uuid)
         && ARRAY['creator', 'creator_left', 'device_owner', 'viewer', 'admin']::text[]);
  DROP POLICY IF EXISTS asker_insert ON app.connect_session_cards;
  CREATE POLICY asker_insert ON app.connect_session_cards AS RESTRICTIVE FOR INSERT
    WITH CHECK (asker_user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND app.work_session_access(work_session_id, nullif(current_setting('app.user_id', true), '')::uuid)
          && ARRAY['creator', 'creator_left', 'device_owner', 'viewer', 'admin']::text[]);
  DROP POLICY IF EXISTS asker_update ON app.connect_session_cards;
  CREATE POLICY asker_update ON app.connect_session_cards AS RESTRICTIVE FOR UPDATE
    USING (asker_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (asker_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  DROP POLICY IF EXISTS asker_delete ON app.connect_session_cards;
  CREATE POLICY asker_delete ON app.connect_session_cards AS RESTRICTIVE FOR DELETE
    USING (asker_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  REVOKE TRUNCATE ON app.connect_session_cards FROM ocw_app;

  DROP POLICY IF EXISTS personal_owner_only ON app.connect_work_calls;
  CREATE POLICY personal_owner_only ON app.connect_work_calls AS RESTRICTIVE FOR ALL
    USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  REVOKE UPDATE, DELETE, TRUNCATE ON app.connect_work_calls FROM ocw_app;
END
$connect_work$;

-- ---------------------------------------------------------------- registry mirror (Phase 07.41, D-04, R-07, ADR-0115)
--
-- One copy of the public MCP registry per install. Both tables are global (no organization_id, so the tenant loop
-- above leaves them alone) and hold public data only: registry rows with header names, never values, and the sync
-- cursor. Every request reads them (`registry_read`, no tenant needed). A server the registry removed stays as an
-- inert tombstone (status `deleted`, name and registry time only) that every read path filters out. Nobody writes
-- the tables directly: the generic grant at the top of this file is taken back, and only the three SECURITY DEFINER
-- writers below change them. All three refuse a tenant or a user context, the same guard as app.purge_web_cache: only
-- the global tick (and the sync worker's sign-in check, which runs without a tenant) may call them.
-- Upgrade rehearsals replay this file on schemas from before 07.41: the section applies only once the tables exist.
DO $registry$
BEGIN
  IF to_regclass('app.mcp_registry_servers') IS NULL OR to_regclass('app.mcp_registry_sync') IS NULL THEN RETURN; END IF;

  ALTER TABLE app.mcp_registry_servers ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.mcp_registry_servers FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.mcp_registry_sync ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.mcp_registry_sync FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS registry_read ON app.mcp_registry_servers;
  -- The policy stays USING (true) on purpose. A real qual here (e.g. `status <> 'deleted'`) becomes a security
  -- barrier, and the planner may then no longer push the non-leakproof pg_trgm operators (`%`, ILIKE) into the GIN
  -- index, so every search would read the whole table. Tombstones are kept out of reads instead by what they hold:
  -- `mcp_registry_servers_tombstone_ck` leaves them no version, remote, URL or search text (so no search matches one
  -- and no connect can use one), and every read path filters `status = 'active'` (search) or `status <> 'deleted'`.
  CREATE POLICY registry_read ON app.mcp_registry_servers AS PERMISSIVE FOR SELECT TO ocw_app USING (true);
  DROP POLICY IF EXISTS registry_read ON app.mcp_registry_sync;
  CREATE POLICY registry_read ON app.mcp_registry_sync AS PERMISSIVE FOR SELECT TO ocw_app USING (true);
  REVOKE ALL ON app.mcp_registry_servers, app.mcp_registry_sync FROM ocw_app, ocw_auth, PUBLIC;
  GRANT SELECT ON app.mcp_registry_servers, app.mcp_registry_sync TO ocw_app;

  -- Fuzzy search over the server's short name and title (pg_trgm lives in schema app). Serves `search_text
  -- OPERATOR(app.%) $q` and `OPERATOR(app.<%)`; search keeps `status = 'active'` in the query, which excludes
  -- `deprecated` rows and tombstones (whose search_text is NULL, so they can never match a search anyway).
  CREATE INDEX IF NOT EXISTS mcp_registry_servers_search_trgm
    ON app.mcp_registry_servers USING gin (search_text app.gin_trgm_ops);

  INSERT INTO app.mcp_registry_sync (id) VALUES (1) ON CONFLICT DO NOTHING;

  -- Applies one page of registry rows (at most 500), upserting by name. Monotonic: a row older than the stored
  -- `updated_at_registry` changes nothing, so an old page never rolls a newer row back. `status: deleted` (moderation
  -- removals) never DELETEs: it turns the row into a tombstone that keeps the name and the registry time and clears
  -- everything else, and it is stored even for a name never seen, so a stale or retried page carrying an older active
  -- or deprecated version can never bring the server back. A tombstone yields only to a strictly newer row (a tie goes
  -- to the removal). `deprecated` is kept and hidden from search. A row that breaks a CHECK, a closed value or a type
  -- is skipped and counted, never stored. `signin_kind`, when given, caches the way in; when omitted, a refresh of the
  -- same version and address keeps it, and any change of either (a restore included) resets it to unknown.
  -- Counts: `upserted` active rows written, `hidden` deprecated rows written, `removed` live rows turned into
  -- tombstones (a new or refreshed tombstone is not counted), `skipped` refused rows; a stale row is counted nowhere.
  CREATE OR REPLACE FUNCTION app.mcp_registry_apply(p_rows jsonb) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
  DECLARE
    r jsonb;
    n int;
    v_at timestamptz;
    v_status text;
    v_kind text;
    v_prev text;
    v_upserted int := 0;
    v_removed int := 0;
    v_hidden int := 0;
    v_skipped int := 0;
  BEGIN
    IF nullif(current_setting('app.organization_id', true), '') IS NOT NULL
       OR nullif(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'the registry mirror is written only without a tenant or a user' USING ERRCODE = '42501';
    END IF;
    IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 500 THEN
      RAISE EXCEPTION 'registry rows must be a JSON array of at most 500' USING ERRCODE = '22023';
    END IF;
    FOR r IN SELECT e FROM jsonb_array_elements(p_rows) AS e LOOP
      BEGIN
        IF jsonb_typeof(r) IS DISTINCT FROM 'object'
           OR jsonb_typeof(r -> 'name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(r -> 'status') IS DISTINCT FROM 'string'
           OR jsonb_typeof(r -> 'updated_at_registry') IS DISTINCT FROM 'string'
           OR EXISTS (SELECT 1 FROM unnest(ARRAY['version', 'title', 'description', 'website_url', 'remote_type',
                                                 'remote_url_template', 'search_text', 'signin_kind']) AS k(key)
                       WHERE jsonb_typeof(r -> k.key) NOT IN ('string', 'null')) THEN
          v_skipped := v_skipped + 1;
          CONTINUE;
        END IF;
        v_status := r ->> 'status';
        v_at := (r ->> 'updated_at_registry')::timestamptz;
        v_prev := NULL;
        SELECT s.status INTO v_prev FROM app.mcp_registry_servers s WHERE s.name = r ->> 'name' FOR UPDATE;
        IF v_status = 'deleted' THEN
          INSERT INTO app.mcp_registry_servers AS s (name, status, updated_at_registry, synced_at)
          VALUES (r ->> 'name', 'deleted', v_at, now())
          ON CONFLICT (name) DO UPDATE SET
            version = NULL,
            title = NULL,
            description = NULL,
            website_url = NULL,
            remote_type = NULL,
            remote_url_template = NULL,
            url_variables = '{}'::jsonb,
            header_inputs = '[]'::jsonb,
            status = 'deleted',
            updated_at_registry = excluded.updated_at_registry,
            search_text = NULL,
            signin_kind = 'unknown',
            signin_checked_at = NULL,
            synced_at = now()
          WHERE s.updated_at_registry <= excluded.updated_at_registry;
          GET DIAGNOSTICS n = ROW_COUNT;
          IF n > 0 AND v_prev IS NOT NULL AND v_prev <> 'deleted' THEN v_removed := v_removed + 1; END IF;
          CONTINUE;
        END IF;
        v_kind := r ->> 'signin_kind';
        INSERT INTO app.mcp_registry_servers AS s (name, version, title, description, website_url, remote_type,
            remote_url_template, url_variables, header_inputs, status, updated_at_registry, search_text, signin_kind,
            signin_checked_at, synced_at)
        VALUES (r ->> 'name', r ->> 'version', r ->> 'title', r ->> 'description', r ->> 'website_url',
            r ->> 'remote_type', r ->> 'remote_url_template', coalesce(r -> 'url_variables', '{}'::jsonb),
            coalesce(r -> 'header_inputs', '[]'::jsonb), v_status, v_at, r ->> 'search_text',
            coalesce(v_kind, 'unknown'), CASE WHEN v_kind IS NOT NULL AND v_kind <> 'unknown' THEN now() END, now())
        ON CONFLICT (name) DO UPDATE SET
          version = excluded.version,
          title = excluded.title,
          description = excluded.description,
          website_url = excluded.website_url,
          remote_type = excluded.remote_type,
          remote_url_template = excluded.remote_url_template,
          url_variables = excluded.url_variables,
          header_inputs = excluded.header_inputs,
          status = excluded.status,
          updated_at_registry = excluded.updated_at_registry,
          search_text = excluded.search_text,
          signin_kind = CASE
            WHEN v_kind IS NOT NULL THEN excluded.signin_kind
            WHEN (s.version, s.remote_type, s.remote_url_template, s.url_variables, s.header_inputs)
                 IS DISTINCT FROM (excluded.version, excluded.remote_type, excluded.remote_url_template,
                                   excluded.url_variables, excluded.header_inputs) THEN 'unknown'
            ELSE s.signin_kind END,
          signin_checked_at = CASE
            WHEN v_kind IS NOT NULL THEN excluded.signin_checked_at
            WHEN (s.version, s.remote_type, s.remote_url_template, s.url_variables, s.header_inputs)
                 IS DISTINCT FROM (excluded.version, excluded.remote_type, excluded.remote_url_template,
                                   excluded.url_variables, excluded.header_inputs) THEN NULL
            ELSE s.signin_checked_at END,
          synced_at = now()
        WHERE s.updated_at_registry < excluded.updated_at_registry
           OR (s.status <> 'deleted' AND s.updated_at_registry = excluded.updated_at_registry);
        GET DIAGNOSTICS n = ROW_COUNT;
        IF v_status = 'deprecated' THEN v_hidden := v_hidden + n; ELSE v_upserted := v_upserted + n; END IF;
      EXCEPTION WHEN integrity_constraint_violation OR data_exception THEN
        v_skipped := v_skipped + 1;
      END;
    END LOOP;
    RETURN jsonb_build_object('upserted', v_upserted, 'removed', v_removed, 'hidden', v_hidden, 'skipped', v_skipped);
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.mcp_registry_apply(jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.mcp_registry_apply(jsonb) TO ocw_app;

  -- Caches the way in found by a sign-in check for exactly the row that was checked: same name, version and
  -- `updated_at_registry`, not a tombstone. UPDATE only: it never inserts, so a check that finishes after the server
  -- was removed, replaced or never stored changes nothing (returns false). `unknown` clears the checked time.
  CREATE OR REPLACE FUNCTION app.mcp_registry_set_signin_kind(p_name text, p_version text,
    p_updated_at_registry timestamptz, p_kind text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
  DECLARE
    n int;
  BEGIN
    IF nullif(current_setting('app.organization_id', true), '') IS NOT NULL
       OR nullif(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'the registry mirror is written only without a tenant or a user' USING ERRCODE = '42501';
    END IF;
    IF p_kind IS NULL OR p_kind NOT IN ('direct', 'company_app', 'key', 'unknown') THEN
      RAISE EXCEPTION 'unknown sign-in kind' USING ERRCODE = '23514', CONSTRAINT = 'mcp_registry_servers_signin_kind_ck';
    END IF;
    UPDATE app.mcp_registry_servers s
       SET signin_kind = p_kind,
           signin_checked_at = CASE WHEN p_kind <> 'unknown' THEN now() END
     WHERE s.name = p_name
       AND s.version = p_version
       AND s.updated_at_registry = p_updated_at_registry
       AND s.status <> 'deleted';
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n > 0;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.mcp_registry_set_signin_kind(text, text, timestamptz, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.mcp_registry_set_signin_kind(text, text, timestamptz, text) TO ocw_app;

  -- Sets the singleton's cursor state as given (the tick reads it first and passes what it keeps). The CHECKs bound
  -- the cursor (512) and close the error code to `^[a-z_]{1,40}$`.
  CREATE OR REPLACE FUNCTION app.mcp_registry_checkpoint(p_checkpoint timestamptz, p_pending_since timestamptz,
    p_pending_cursor text, p_last_ok_at timestamptz, p_error_code text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp AS $fn$
  BEGIN
    IF nullif(current_setting('app.organization_id', true), '') IS NOT NULL
       OR nullif(current_setting('app.user_id', true), '') IS NOT NULL THEN
      RAISE EXCEPTION 'the registry mirror is written only without a tenant or a user' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.mcp_registry_sync AS s (id, checkpoint, pending_since, pending_cursor, last_ok_at,
        last_error_code, updated_at)
    VALUES (1, p_checkpoint, p_pending_since, p_pending_cursor, p_last_ok_at, p_error_code, now())
    ON CONFLICT (id) DO UPDATE SET
      checkpoint = excluded.checkpoint,
      pending_since = excluded.pending_since,
      pending_cursor = excluded.pending_cursor,
      last_ok_at = excluded.last_ok_at,
      last_error_code = excluded.last_error_code,
      updated_at = now();
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.mcp_registry_checkpoint(timestamptz, timestamptz, text, timestamptz, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.mcp_registry_checkpoint(timestamptz, timestamptz, text, timestamptz, text) TO ocw_app;
END
$registry$;

-- Connector calls of Work Zone prompts (Phase 07.42, ADR-0117 §3; D-03). `work_connector_calls` carries organization_id,
-- so the loop at the top gives it ENABLE + FORCE RLS and `tenant_isolation`. A row names a person's account, so it also
-- follows its session's audience, as the session's prompts do; a user-less system transaction passes through the session
-- policy's own rule. TRUNCATE ignores RLS, and the rows are what keeps a replayed frame from calling a service twice and
-- what a prompt's cap counts, so the app role never truncates them.
DO $work_connector_calls$
BEGIN
  IF to_regclass('app.work_connector_calls') IS NULL THEN RETURN; END IF;

  DROP POLICY IF EXISTS audience_backstop ON app.work_connector_calls;
  CREATE POLICY audience_backstop ON app.work_connector_calls AS RESTRICTIVE FOR ALL
    USING (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_connector_calls.work_session_id))
    WITH CHECK (EXISTS (SELECT 1 FROM app.work_sessions s WHERE s.id = work_connector_calls.work_session_id));
  REVOKE TRUNCATE ON app.work_connector_calls FROM ocw_app;
END
$work_connector_calls$;

-- Advanced connections. The generic loop enables and forces tenant RLS.
DO $providers$
BEGIN
  IF to_regclass('app.connection_providers') IS NULL THEN RETURN; END IF;
  REVOKE TRUNCATE ON app.connection_providers FROM ocw_app;
END
$providers$;

-- An advanced connection request coalesces asks for the organization. The service waits themselves
-- remain private even from admins. Only bounded summaries and the ids needed for delivery cross RLS.
DO $advanced$
BEGIN
  IF to_regclass('app.advanced_connection_requests') IS NULL THEN RETURN; END IF;
  REVOKE TRUNCATE ON app.advanced_connection_requests, app.advanced_connection_waiters,
    app.advanced_connection_admin_cards FROM ocw_app;
  DROP POLICY IF EXISTS personal_owner_only ON app.advanced_connection_waiters;
  CREATE POLICY personal_owner_only ON app.advanced_connection_waiters AS RESTRICTIVE FOR ALL
    USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

  -- The nullable FK must belong to the same member and tenant (FK existence alone bypasses RLS).
  CREATE OR REPLACE FUNCTION app.advanced_waiter_owner() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF NEW.connect_request_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM app.connect_requests c WHERE c.id=NEW.connect_request_id
        AND c.organization_id=NEW.organization_id AND c.asker_user_id=NEW.user_id
    ) THEN
      RAISE EXCEPTION 'invalid waiting card' USING ERRCODE='23503';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.advanced_waiter_owner() FROM PUBLIC;
  DROP TRIGGER IF EXISTS advanced_waiter_owner ON app.advanced_connection_waiters;
  CREATE TRIGGER advanced_waiter_owner BEFORE INSERT OR UPDATE OF connect_request_id, organization_id, user_id
    ON app.advanced_connection_waiters FOR EACH ROW EXECUTE FUNCTION app.advanced_waiter_owner();

  CREATE OR REPLACE FUNCTION app.advanced_request_summary(p_org uuid, p_request uuid)
  RETURNS TABLE (waiting_count integer, user_ids uuid[], toolkits text[], opened_at timestamptz, expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    -- Keep the bounded details for the final card after release/expiry. Withdrawn waits are private.
    WITH visible AS (
      SELECT w.user_id, w.toolkit, w.created_at, w.status FROM app.advanced_connection_waiters w
      JOIN app.advanced_connection_requests a ON a.organization_id=w.organization_id AND a.id=w.request_id
      WHERE w.organization_id=p_org AND w.request_id=p_request
        AND ((w.status='waiting' AND w.created_at > now()-interval '14 days')
          OR (a.closed_reason='key_saved' AND w.status='released')
          OR (a.closed_reason='no_waiters' AND w.status='expired'))
        AND p_org=nullif(current_setting('app.organization_id',true),'')::uuid
    )
    SELECT (SELECT count(DISTINCT l.user_id)::integer FROM visible l WHERE l.status='waiting'),
      ARRAY(SELECT l.user_id FROM visible l GROUP BY l.user_id ORDER BY min(l.created_at),l.user_id LIMIT 2),
      ARRAY(SELECT l.toolkit FROM visible l GROUP BY l.toolkit ORDER BY min(l.created_at),l.toolkit LIMIT 4),
      r.opened_at, coalesce((SELECT max(l.created_at) FROM visible l),r.opened_at) + interval '14 days'
    FROM app.advanced_connection_requests r
    WHERE r.id=p_request AND r.organization_id=p_org
      AND p_org=nullif(current_setting('app.organization_id',true),'')::uuid
  $fn$;
  REVOKE ALL ON FUNCTION app.advanced_request_summary(uuid,uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.advanced_request_summary(uuid,uuid) TO ocw_app;

  CREATE OR REPLACE FUNCTION app.advanced_request_waiters(p_org uuid, p_request uuid)
  RETURNS TABLE (waiter_id uuid, user_id uuid, connect_request_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT w.id, w.user_id, w.connect_request_id FROM app.advanced_connection_waiters w
    WHERE w.organization_id=p_org AND w.request_id=p_request AND w.status='waiting'
      AND w.created_at > now()-interval '14 days'
      AND p_org=nullif(current_setting('app.organization_id',true),'')::uuid
  $fn$;
  REVOKE ALL ON FUNCTION app.advanced_request_waiters(uuid,uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.advanced_request_waiters(uuid,uuid) TO ocw_app;

  -- Global tick only. Lock parent requests first, just like join and save. A request can also
  -- become empty through cancellation without a single waiter expiring on this tick.
  CREATE OR REPLACE FUNCTION app.expire_advanced_waiters(p_now timestamptz)
  RETURNS TABLE (organization_id uuid,request_id uuid,waiter_id uuid,user_id uuid,connect_request_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF nullif(current_setting('app.organization_id',true),'') IS NOT NULL
       OR nullif(current_setting('app.user_id',true),'') IS NOT NULL THEN
      RAISE EXCEPTION 'global tick only' USING ERRCODE='42501';
    END IF;
    -- An earlier tick can commit the expiry but fail to refresh a card in the subsequent
    -- member transaction. Revisit only still-idle cards, which the handler locks and rechecks.
    RETURN QUERY
      SELECT w.organization_id,w.request_id,w.id,w.user_id,w.connect_request_id
      FROM app.advanced_connection_waiters w JOIN app.connect_requests c
        ON c.id=w.connect_request_id AND c.organization_id=w.organization_id AND c.asker_user_id=w.user_id
      WHERE w.status='expired' AND c.widget='waiting_admin' AND c.state='idle';
    PERFORM 1 FROM app.advanced_connection_requests r
      WHERE r.status='open' AND NOT EXISTS (
        SELECT FROM app.advanced_connection_waiters w
        WHERE w.request_id=r.id AND w.status='waiting' AND w.created_at>p_now-interval '14 days'
      ) ORDER BY r.id FOR UPDATE;
    RETURN QUERY
      UPDATE app.advanced_connection_waiters w SET status='expired',ended_at=p_now
      WHERE w.status='waiting' AND w.created_at <= p_now-interval '14 days'
      RETURNING w.organization_id,w.request_id,w.id,w.user_id,w.connect_request_id;
    RETURN QUERY
      UPDATE app.advanced_connection_requests r SET status='closed',closed_reason='no_waiters',closed_at=p_now
      WHERE r.status='open' AND NOT EXISTS (SELECT FROM app.advanced_connection_waiters w
        WHERE w.request_id=r.id AND w.status='waiting')
      RETURNING r.organization_id,r.id,NULL::uuid,NULL::uuid,NULL::uuid;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.expire_advanced_waiters(timestamptz) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.expire_advanced_waiters(timestamptz) TO ocw_app;
END
$advanced$;

-- 07.44. Version changes are inserts. All account writers inherit the latest version
-- on first connection, and an existing pin survives credential updates.
DO $api_connectors$
BEGIN
  IF to_regclass('app.api_connector_versions') IS NULL THEN RETURN; END IF;
  REVOKE TRUNCATE ON app.api_connector_versions FROM ocw_app;
  CREATE OR REPLACE FUNCTION app.api_connector_versions_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    -- Permit only the parent's cascading deletion. Even an unpinned historical
    -- version cannot be erased to reuse its sequence number or change the catalog.
    IF TG_OP='DELETE' AND NOT EXISTS (SELECT FROM app.mcp_servers
        WHERE organization_id=OLD.organization_id AND id=OLD.server_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'API connector versions are immutable' USING ERRCODE='23514';
  END
  $fn$;
  DROP TRIGGER IF EXISTS api_connector_versions_immutable ON app.api_connector_versions;
  CREATE TRIGGER api_connector_versions_immutable BEFORE UPDATE OR DELETE ON app.api_connector_versions
    FOR EACH ROW EXECUTE FUNCTION app.api_connector_versions_immutable();

  CREATE OR REPLACE FUNCTION app.connector_accounts_api_pin() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF EXISTS (SELECT FROM app.mcp_servers WHERE organization_id=NEW.organization_id
        AND id=NEW.server_id AND transport='http-api') THEN
      IF NEW.api_version_id IS NULL THEN
        SELECT id INTO NEW.api_version_id FROM app.api_connector_versions
          WHERE organization_id=NEW.organization_id AND server_id=NEW.server_id
          ORDER BY seq DESC LIMIT 1;
        IF NEW.api_version_id IS NULL THEN
          RAISE EXCEPTION 'Account requires an API version' USING ERRCODE='23514';
        END IF;
      END IF;
    ELSIF NEW.api_version_id IS NOT NULL THEN
      RAISE EXCEPTION 'Account cannot pin an API version' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END
  $fn$;
  DROP TRIGGER IF EXISTS connector_accounts_api_pin ON app.connector_accounts;
  CREATE TRIGGER connector_accounts_api_pin BEFORE INSERT OR UPDATE ON app.connector_accounts
    FOR EACH ROW EXECUTE FUNCTION app.connector_accounts_api_pin();
END
$api_connectors$;

-- 07.44. A draft is its author's private working copy. The restrictive check
-- still applies if another permissive policy later grants tenant access.
DO $api_drafts$
BEGIN
  IF to_regclass('app.api_connector_drafts') IS NULL THEN RETURN; END IF;
  REVOKE TRUNCATE ON app.api_connector_drafts FROM ocw_app;
  DROP POLICY IF EXISTS api_connector_drafts_owner_only ON app.api_connector_drafts;
  CREATE POLICY api_connector_drafts_owner_only ON app.api_connector_drafts AS PERMISSIVE FOR ALL
    USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
           AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
           AND owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  DROP POLICY IF EXISTS api_connector_drafts_owner_restrict ON app.api_connector_drafts;
  CREATE POLICY api_connector_drafts_owner_restrict ON app.api_connector_drafts AS RESTRICTIVE FOR ALL
    USING (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);
END
$api_drafts$;

-- ADR-0106 personal projects and ADR-0127 shared folders. Last, and guarded: some upgrade tests install this file on an
-- earlier schema that has neither (the empty `_work_personal_hidden` and `_work_project_granted` above then stay).
DO $personal$
BEGIN
  IF to_regclass('app.project_grants') IS NULL THEN RETURN; END IF;

  -- The folder's device owner shares this one folder with a person or a unit's whole subtree (as `device_grants` does
  -- for the device). A folder of a team project never matches: the team project decides there.
  CREATE OR REPLACE FUNCTION app._work_project_granted(p_project uuid,p_user uuid)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT EXISTS (
      SELECT 1 FROM app.project_grants g
      JOIN app.org_members om ON om.organization_id = g.organization_id AND om.user_id = p_user
        AND om.deactivated_at IS NULL
      WHERE g.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND g.project_id = p_project AND g.revoked_at IS NULL
        AND ((g.principal_kind = 'user' AND g.principal_id = p_user)
          OR (g.principal_kind = 'unit' AND EXISTS (
            SELECT 1 FROM app.unit_memberships um
            JOIN app.org_units ou ON ou.organization_id = um.organization_id AND ou.id = um.unit_id
            WHERE um.organization_id = g.organization_id AND um.user_id = p_user AND g.principal_id = ANY (ou.path)
          )))
        AND NOT EXISTS (SELECT 1 FROM app.work_project_repos r
          WHERE r.organization_id = g.organization_id AND r.project_id = g.project_id)
    )
  $fn$;
  REVOKE ALL ON FUNCTION app._work_project_granted(uuid,uuid) FROM PUBLIC, ocw_app;

  -- What the policies below may ask: the caller's own grant only.
  CREATE OR REPLACE FUNCTION app.project_granted_to_me(p_project uuid)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT app._work_project_granted(p_project, nullif(current_setting('app.user_id', true), '')::uuid)
  $fn$;
  REVOKE ALL ON FUNCTION app.project_granted_to_me(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.project_granted_to_me(uuid) TO ocw_app;

  -- A personal project is its creator's (lists, New session, starts), even on a shared device, and of the people its
  -- creator shares it with. Those read it and lock it to start a session (FOR SHARE needs the UPDATE policy); only the
  -- creator writes it. User-less transactions (the device's own sync and result) pass, as for temporary folders.
  DROP POLICY IF EXISTS projects_personal_owner_only ON app.projects;
  DROP POLICY IF EXISTS projects_personal_read ON app.projects;
  DROP POLICY IF EXISTS projects_personal_insert ON app.projects;
  DROP POLICY IF EXISTS projects_personal_update ON app.projects;
  DROP POLICY IF EXISTS projects_personal_delete ON app.projects;
  CREATE POLICY projects_personal_read ON app.projects AS RESTRICTIVE FOR SELECT
   USING (NOT personal OR nullif(current_setting('app.user_id', true), '') IS NULL
     OR created_by = nullif(current_setting('app.user_id', true), '')::uuid OR app.project_granted_to_me(id));
  CREATE POLICY projects_personal_insert ON app.projects AS RESTRICTIVE FOR INSERT
   WITH CHECK (NOT personal OR nullif(current_setting('app.user_id', true), '') IS NULL
     OR created_by = nullif(current_setting('app.user_id', true), '')::uuid);
  CREATE POLICY projects_personal_update ON app.projects AS RESTRICTIVE FOR UPDATE
   USING (NOT personal OR nullif(current_setting('app.user_id', true), '') IS NULL
     OR created_by = nullif(current_setting('app.user_id', true), '')::uuid OR app.project_granted_to_me(id))
   WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
     OR created_by = nullif(current_setting('app.user_id', true), '')::uuid
     OR NOT (personal OR app.project_granted_to_me(id)));
  CREATE POLICY projects_personal_delete ON app.projects AS RESTRICTIVE FOR DELETE
   USING (NOT personal OR nullif(current_setting('app.user_id', true), '') IS NULL
     OR created_by = nullif(current_setting('app.user_id', true), '')::uuid);

  -- A session in a personal folder is hidden from everyone but the folder's creator and the people it is shared with
  -- (`app.work_session_access`), whoever started it.
  CREATE OR REPLACE FUNCTION app._work_personal_hidden(p_session uuid,p_user uuid)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT EXISTS (
      SELECT 1 FROM app.work_sessions ws
      JOIN app.projects p ON p.organization_id = ws.organization_id AND p.id = ws.project_id
      WHERE ws.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
        AND ws.id = p_session AND p.personal AND p.created_by IS DISTINCT FROM p_user
        AND NOT app._work_project_granted(p.id, p_user)
    )
  $fn$;
  REVOKE ALL ON FUNCTION app._work_personal_hidden(uuid,uuid) FROM PUBLIC, ocw_app;

  -- The end of a folder's own sharing also ends its owner's standing consent for "everyone with access" (ADR-0085),
  -- whoever caused it: a lead who links the folder does not see the owner's rows. It only ever narrows, and only for a
  -- folder that is now a team project's or no longer on the device.
  CREATE OR REPLACE FUNCTION app.retire_folder_host_grants(p_project uuid)
  RETURNS TABLE(id uuid) LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    UPDATE app.work_host_grants g SET revoked_at = clock_timestamp(), revision = g.revision + 1
     WHERE g.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
       AND g.project_id = p_project AND g.team_unit_id IS NULL AND g.revoked_at IS NULL
       AND (EXISTS (SELECT 1 FROM app.work_project_repos r
              WHERE r.organization_id = g.organization_id AND r.project_id = g.project_id)
         OR EXISTS (SELECT 1 FROM app.projects p
              WHERE p.organization_id = g.organization_id AND p.id = g.project_id AND p.removed_at IS NOT NULL))
    RETURNING g.id
  $fn$;
  REVOKE ALL ON FUNCTION app.retire_folder_host_grants(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.retire_folder_host_grants(uuid) TO ocw_app;

  REVOKE TRUNCATE ON app.project_grants FROM ocw_app;
  DROP TRIGGER IF EXISTS retire_work_follows ON app.project_grants;
  CREATE CONSTRAINT TRIGGER retire_work_follows AFTER DELETE OR UPDATE OF revoked_at ON app.project_grants
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.retire_work_follows();
END
$personal$;

-- 07.45 Built-in skill packs (D-08, D-10, D-26, D-37; T-07.45-01-03, -05). Last, and guarded: some upgrade tests install
-- this file on an earlier schema that has no dismissals table.
DO $skill_packs$
BEGIN
  IF to_regclass('app.skill_suggestion_dismissals') IS NULL THEN RETURN; END IF;

  -- A person's skill suggestion dismissals are theirs alone, by the 07.26 owner pair on `user_id`. The tenant loop at
  -- the top gives the table FORCE RLS and `tenant_isolation`; a user-less session (the catalog sync) reads and writes
  -- none. TRUNCATE ignores RLS: the app role never truncates it.
  REVOKE TRUNCATE ON app.skill_suggestion_dismissals FROM ocw_app;
  DROP POLICY IF EXISTS skill_suggestion_dismissals_owner_only ON app.skill_suggestion_dismissals;
  CREATE POLICY skill_suggestion_dismissals_owner_only ON app.skill_suggestion_dismissals AS PERMISSIVE FOR ALL
    USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
           AND user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
           AND user_id = nullif(current_setting('app.user_id', true), '')::uuid);
  DROP POLICY IF EXISTS skill_suggestion_dismissals_owner_restrict ON app.skill_suggestion_dismissals;
  CREATE POLICY skill_suggestion_dismissals_owner_restrict ON app.skill_suggestion_dismissals AS RESTRICTIVE FOR ALL
    USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

  -- The catalog sync enqueues one `skills.catalog_sync` job per organization at API start, so the tenant-less caller
  -- needs the organizations' ids (modelled on `app.sandbox_organizations`). Ids only, keyset-paged by id, at most 500 a
  -- page, and only outside any tenant or person context; the sync itself writes inside each organization's own
  -- withTenant().
  CREATE OR REPLACE FUNCTION app.skill_catalog_orgs(p_after uuid, p_limit integer)
  RETURNS TABLE (organization_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT o.id FROM auth.organization o
     WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
       AND nullif(current_setting('app.user_id', true), '') IS NULL
       AND (p_after IS NULL OR o.id > p_after)
     ORDER BY o.id
     LIMIT least(greatest(p_limit, 1), 500)
  $fn$;
  REVOKE ALL ON FUNCTION app.skill_catalog_orgs(uuid, integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.skill_catalog_orgs(uuid, integer) TO ocw_app;

  -- 07.45-07 (D-17, D-34; T-07.45-07-02, -03), narrowed by 07.45 WR-03 (the owner's decision, AGENTS.md principle 6):
  -- the 07.27 resolver above, with one more rule. A catalog row (`catalog_key` set) is outranked by a same-name
  -- non-catalog skill the organization published (company, unit or project scope), Required or not, and by a same-name
  -- personal skill only when the catalog row is not Required for the subject: a person's own skill never hides a Required
  -- rule, so a Required catalog row beats it ("mandatory beats installed"). Being outranked is the first ranking key;
  -- the second puts personal rows last in a name that holds a Required catalog row, so when the organization's skill
  -- outranks that row, the organization's skill (never a newer personal one) wins; then `mandatory`. A Required catalog row outranked that way takes none of the 15 Required places; it is still
  -- answered (with `hidden_by`) while its winner is, so the person sees what replaced it, and dropped with its winner when
  -- the cap drops that one (it never takes the place its winner lost). Everything else is unchanged: the same candidates,
  -- versions, one row per skill, the oldest rules first, then mandatory, depth, the newer install. Same signature, so the
  -- wrappers and grants stand.
  CREATE OR REPLACE FUNCTION app.skill_effective_rows(p_user uuid, p_agent uuid, p_project_unit uuid)
  RETURNS TABLE (skill_id uuid, version_id uuid, reason text, mandatory boolean, required_unit_id uuid, hidden_by uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
    subj AS (
      SELECT org.id AS org FROM org
       WHERE (p_agent IS NULL
              AND EXISTS (SELECT 1 FROM app.org_members om
                           WHERE om.organization_id = org.id AND om.user_id = p_user AND om.deactivated_at IS NULL))
          OR (p_agent IS NOT NULL
              AND EXISTS (SELECT 1 FROM app.agents a
                           WHERE a.organization_id = org.id AND a.id = p_agent AND a.scope = 'team'
                             AND a.deleted_at IS NULL))
    ),
    covered AS (
      SELECT x.unit_id FROM subj
      JOIN app.unit_memberships um ON p_agent IS NULL AND um.organization_id = subj.org AND um.user_id = p_user
      JOIN app.org_units ou ON ou.organization_id = um.organization_id AND ou.id = um.unit_id AND ou.kind <> 'project'
      CROSS JOIN LATERAL unnest(ou.path) AS x(unit_id)
      UNION
      SELECT x.unit_id FROM subj
      JOIN app.agents a ON p_agent IS NOT NULL AND a.organization_id = subj.org AND a.id = p_agent
      JOIN app.org_units ou ON ou.organization_id = a.organization_id AND ou.id = a.unit_id
      CROSS JOIN LATERAL unnest(ou.path) AS x(unit_id)
    ),
    cand AS (
      SELECT i.id AS install_id, i.skill_id, i.subject, i.subject_id, i.channel, i.pinned_version_id, i.mandatory,
             i.created_at
      FROM subj JOIN app.skill_installs i ON i.organization_id = subj.org
      WHERE i.subject = 'org'
         OR (i.subject = 'unit' AND i.subject_id IN (SELECT c.unit_id FROM covered c))
         OR (i.subject = 'project' AND p_agent IS NULL AND i.subject_id = p_project_unit)
         OR (i.subject = 'user' AND p_agent IS NULL AND i.subject_id = p_user)
         OR (i.subject = 'agent' AND i.subject_id = p_agent)
    ),
    resolved AS (
      SELECT c.install_id, c.skill_id, c.mandatory, c.created_at, s.name, v.id AS vid,
             s.catalog_key IS NOT NULL AS is_catalog, s.scope = 'personal' AS is_personal,
             CASE c.subject WHEN 'org' THEN 'mandatory_org' WHEN 'unit' THEN 'mandatory_unit'
                            WHEN 'project' THEN 'mandatory_project' ELSE 'installed' END AS why,
             CASE WHEN c.subject IN ('unit', 'project') THEN c.subject_id END AS unit_id,
             coalesce((SELECT cardinality(ou.path) FROM app.org_units ou
                        WHERE c.subject IN ('unit', 'project')
                          AND ou.organization_id = s.organization_id AND ou.id = c.subject_id
                          AND (c.subject = 'unit') = (ou.kind <> 'project')), 0) AS depth
      FROM cand c
      JOIN app.skills s ON s.organization_id = (SELECT subj.org FROM subj) AND s.id = c.skill_id AND s.state = 'active'
      JOIN app.skill_versions v ON v.organization_id = s.organization_id AND v.skill_id = s.id
       AND v.id = CASE WHEN c.pinned_version_id IS NOT NULL THEN c.pinned_version_id
                       WHEN c.channel = 'candidate' THEN coalesce(s.candidate_version_id, s.stable_version_id)
                       ELSE s.stable_version_id END
      WHERE CASE WHEN c.subject = 'user' THEN app.skill_access(s.id, p_user) IS NOT NULL
                 ELSE s.scope <> 'personal' END
    ),
    per_skill AS (
      SELECT DISTINCT ON (r.skill_id) r.* FROM resolved r
      ORDER BY r.skill_id, r.mandatory DESC, r.depth DESC, r.created_at DESC, r.install_id DESC
    ),
    -- Catalog rows a same-name non-catalog row outranks whatever the cap does to them: any the organization published,
    -- a personal one only over a catalog row that is not Required (WR-03).
    outranked AS (
      SELECT p.install_id FROM per_skill p
       WHERE p.is_catalog
         AND EXISTS (SELECT 1 FROM per_skill o
                      WHERE o.name = p.name AND NOT o.is_catalog AND (NOT o.is_personal OR NOT p.mandatory))
    ),
    counted AS (
      SELECT p.* FROM per_skill p
      WHERE p.install_id NOT IN (SELECT x.install_id FROM outranked x)
        AND (NOT p.mandatory
             OR p.install_id IN (SELECT m.install_id FROM per_skill m
                                  WHERE m.mandatory AND m.install_id NOT IN (SELECT x.install_id FROM outranked x)
                                  ORDER BY m.created_at, m.install_id LIMIT 15))
    ),
    capped AS (
      SELECT k.*, false AS loses FROM counted k
      UNION ALL
      SELECT p.*, true AS loses FROM per_skill p
       WHERE p.is_catalog
         AND p.install_id IN (SELECT x.install_id FROM outranked x)
         AND EXISTS (SELECT 1 FROM counted k
                      WHERE k.name = p.name AND NOT k.is_catalog AND (NOT k.is_personal OR NOT p.mandatory))
    ),
    -- Per name: is a Required catalog row among them? Then a personal row ranks after every other (WR-03 follow-up):
    -- the catalog row may lose to a skill the organization published, but a personal skill never wins that name.
    flagged AS (
      SELECT c.*, bool_or(c.is_catalog AND c.mandatory) OVER (PARTITION BY c.name) AS required_catalog
      FROM capped c
    ),
    ranked AS (
      SELECT c.*, first_value(c.skill_id) OVER w AS winner, row_number() OVER w AS rk
      FROM flagged c
      WINDOW w AS (PARTITION BY c.name
                   ORDER BY c.loses ASC, (c.required_catalog AND c.is_personal) ASC, c.mandatory DESC, c.depth DESC,
                            c.created_at DESC, c.skill_id DESC)
    )
    SELECT r.skill_id, r.vid, r.why, r.mandatory, r.unit_id, CASE WHEN r.rk > 1 THEN r.winner END
    FROM ranked r
  $fn$;
  REVOKE ALL ON FUNCTION app.skill_effective_rows(uuid, uuid, uuid) FROM PUBLIC;

  -- 07.45-07 (defence in depth, the 07.45-05 security follow-up; T-07.45-07-01): a version's origin and its skill's
  -- catalog row agree. A skill with `catalog_key` set takes only `catalog` versions (the catalog sync's
  -- `insertCatalogVersion`), and a `catalog` version goes only on such a skill, whoever writes and whatever the API
  -- checked first. SECURITY DEFINER so the check reads the parent row under any caller's RLS. An AFTER trigger, so the
  -- table's own checks (`skill_versions_catalog_author_check`) answer first for a row they already refuse.
  CREATE OR REPLACE FUNCTION app.skill_versions_catalog_origin()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v_catalog boolean;
  BEGIN
    SELECT s.catalog_key IS NOT NULL INTO v_catalog
      FROM app.skills s
     WHERE s.organization_id = NEW.organization_id AND s.id = NEW.skill_id;
    -- No parent row: the foreign key answers.
    IF v_catalog IS NULL THEN RETURN NULL; END IF;
    IF v_catalog AND NEW.origin IS DISTINCT FROM 'catalog' THEN
      RAISE EXCEPTION 'skill_versions_catalog_origin: a catalog skill takes only catalog versions'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT v_catalog AND NEW.origin = 'catalog' THEN
      RAISE EXCEPTION 'skill_versions_catalog_origin: a catalog version needs a catalog skill'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.skill_versions_catalog_origin() FROM PUBLIC;
  DROP TRIGGER IF EXISTS skill_versions_catalog_origin ON app.skill_versions;
  CREATE TRIGGER skill_versions_catalog_origin AFTER INSERT OR UPDATE OF origin, skill_id ON app.skill_versions
    FOR EACH ROW EXECUTE FUNCTION app.skill_versions_catalog_origin();
END
$skill_packs$;

-- ADR-0140. A teammate's session older than its device's first signed identity predates ADR-0085: it is admitted
-- once, with no owner request, recorded exactly as an owner's acceptance (the same owner, key generation, project and
-- runtime, four revisions) so that every rule deciding on an accepted request decides on it the same way. Only a
-- session with no request, or whose request expired with nobody acting on it, qualifies. A refusal, a withdrawal, a
-- late decision, a pending or accepted request, a grant, a launch, a bot's session and a session that ever changed
-- hands keep ADR-0085. Both marks are append-only audit rows, so an added row can only narrow this set. The caller
-- rechecks the creator's live access in the same transaction and discards the row when it is refused.
-- Last, and guarded: some upgrade tests install this file on an earlier schema without the column.
DO $grandfathered$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('app.work_session_admissions')
                   AND attname='grandfathered_at' AND NOT attisdropped) THEN RETURN; END IF;

  CREATE OR REPLACE FUNCTION app.grandfather_work_session(p_session uuid)
  RETURNS TABLE(id uuid)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    WITH decision AS MATERIALIZED (SELECT clock_timestamp() AS instant)
    INSERT INTO app.work_session_admissions AS a
      (organization_id,session_id,requester_id,owner_user_id,device_id,key_generation,project_id,
       runtime,permission_mode,operation_id,fingerprint,intent,state,revision,decided_by,decided_at,
       activated_session_id,grandfathered_at,updated_at)
    SELECT s.organization_id,s.id,s.created_by,d.owner_user_id,d.id,d.key_generation,p.id,s.runtime,
           s.permission_mode,uuidv7(),encode(sha256(uuid_send(uuidv7())),'hex'),NULL,'activated',4,
           d.owner_user_id,(SELECT instant FROM decision),s.id,(SELECT instant FROM decision),
           (SELECT instant FROM decision)
      FROM app.work_sessions s
      JOIN app.projects p ON p.organization_id=s.organization_id AND p.id=s.project_id
        AND p.device_id=s.device_id AND p.kind='folder' AND p.removed_at IS NULL AND p.folder_preparation_id IS NULL
        AND p.local_id<>'scratch_'||p.id::text
      JOIN app.devices d ON d.organization_id=s.organization_id AND d.id=s.device_id
        AND d.owner_user_id<>s.created_by AND d.identity_state='bound' AND d.revoked_at IS NULL
      JOIN app.org_members me ON me.organization_id=s.organization_id AND me.user_id=s.created_by
        AND me.deactivated_at IS NULL
      JOIN app.org_members host ON host.organization_id=s.organization_id AND host.user_id=d.owner_user_id
        AND host.deactivated_at IS NULL
     WHERE s.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND s.id=p_session
       AND s.folder_preparation_id IS NULL AND s.status<>'archived' AND s.started_by_agent_id IS NULL
       AND (nullif(current_setting('app.user_id',true),'') IS NULL OR
            s.created_by=nullif(current_setting('app.user_id',true),'')::uuid)
       AND s.created_at<(SELECT min(e.occurred_at) FROM app.audit_events e
             WHERE e.organization_id=s.organization_id AND e.action='device.identity_bound'
               AND e.resource_id=d.id::text AND e.resource_type='device')
       AND NOT EXISTS (SELECT FROM app.audit_events e
             WHERE e.organization_id=s.organization_id AND e.action='work_session.assigned'
               AND e.resource_id=s.id::text AND e.resource_type='work_session')
     FOR UPDATE OF s FOR SHARE OF p,d,host,me
    ON CONFLICT (organization_id,session_id) DO UPDATE
       SET state='activated', revision=4, decided_by=a.owner_user_id, decided_at=excluded.decided_at,
           activated_session_id=a.session_id, grandfathered_at=excluded.grandfathered_at,
           key_generation=excluded.key_generation, permission_mode=excluded.permission_mode,
           updated_at=excluded.updated_at
     WHERE a.state='expired' AND a.decided_by IS NULL AND a.grant_id IS NULL AND a.first_prompt_id IS NULL
       AND a.intent IS NULL AND a.version=1 AND a.revision<4 AND a.grandfathered_at IS NULL
       AND a.device_id=excluded.device_id AND a.requester_id=excluded.requester_id
       AND a.owner_user_id=excluded.owner_user_id AND a.project_id=excluded.project_id
       AND a.runtime=excluded.runtime
       -- A reattachment request on the existing session, never a launch reservation.
       AND a.created_at>(SELECT w.created_at FROM app.work_sessions w
                          WHERE w.organization_id=a.organization_id AND w.id=a.session_id)
    RETURNING a.id
  $fn$;
  REVOKE ALL ON FUNCTION app.grandfather_work_session(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.grandfather_work_session(uuid) TO ocw_app;
END
$grandfathered$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Phase 34 personal WhatsApp (ADR-0145). Last, and guarded: some upgrade tests install this file, or its part
-- before a split marker, on an earlier schema without `messaging_links.owner_user_id` or the personal tables. Every
-- phase 34 change therefore lives here and the ADR-0070 section above keeps its earlier text; on a phase 34 schema
-- this block replaces that section's `messaging_operators` policy and `messaging_monotone()` with their phase 34
-- forms. The block needs the whole phase 34 schema: the personal tables and the sender aliases of the 34-01 security
-- follow-up (migration 20270102092000).
--
-- Phase 34 (D-01, D-02, D-06). A member's own WhatsApp, for their personal agent only. The tenant loop at the top gave
-- every new table ENABLE + FORCE RLS and `tenant_isolation`; the personal tables add the `agent_onboarding` owner pair
-- (PERMISSIVE tenant AND owner, RESTRICTIVE owner): another member, an admin of the same organization and a user-less
-- transaction read 0 rows and cannot write one. The worker controller reads its link user-less and writes these tables
-- only in a second transaction as the owner. Sweeps cross owners only through the SECURITY DEFINER functions below.
--
-- A personal link row is hidden from every other member (an admin included); org links are unchanged and the
-- controller's user-less reads still see every link of the tenant.
DO $personal_whatsapp$
DECLARE tbl text;
BEGIN
  IF to_regclass('app.messaging_personal') IS NULL OR NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid=to_regclass('app.messaging_links') AND attname='owner_user_id'
      AND NOT attisdropped) OR to_regclass('app.messaging_personal_aliases') IS NULL OR NOT EXISTS (
    -- The review fixes' sweep columns (migration 20270102094000).
    SELECT FROM pg_attribute WHERE attrelid=to_regclass('app.messaging_personal') AND attname='sync_failures'
      AND NOT attisdropped) THEN RETURN; END IF;

  -- ADR-0070's operators, and the owner of a personal link (the disconnect clears its credentials as the owner).
  DROP POLICY IF EXISTS messaging_operators ON app.messaging_credentials;
  CREATE POLICY messaging_operators ON app.messaging_credentials AS RESTRICTIVE FOR ALL
   USING (nullif(current_setting('app.user_id',true),'') IS NULL OR EXISTS (
     SELECT 1 FROM app.messaging_acl a JOIN app.org_members m ON m.organization_id=a.organization_id AND m.user_id=a.user_id
      WHERE a.organization_id=messaging_credentials.organization_id AND a.link_id=messaging_credentials.link_id
        AND a.user_id=nullif(current_setting('app.user_id',true),'')::uuid AND a.operator AND m.deactivated_at IS NULL
   ) OR EXISTS (
     -- Phase 34: the owner of a personal link manages its credentials (the disconnect clears them as the owner).
     SELECT 1 FROM app.messaging_links l JOIN app.org_members m ON m.organization_id=l.organization_id AND m.user_id=l.owner_user_id
      WHERE l.organization_id=messaging_credentials.organization_id AND l.id=messaging_credentials.link_id
        AND l.mode='personal' AND l.owner_user_id=nullif(current_setting('app.user_id',true),'')::uuid
        AND m.deactivated_at IS NULL
   ));

  -- ADR-0070's sealed transitions, and a personal link's owner and released fingerprint.
  CREATE OR REPLACE FUNCTION app.messaging_monotone()
  RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
   IF TG_TABLE_NAME='messaging_outbox' THEN
     IF (OLD.state IN ('failed','cancelled','delivered') AND NEW.state<>OLD.state) OR
        (OLD.state='unknown' AND NEW.state<>'unknown' AND NOT (NEW.state='delivered' AND OLD.provider_key IS NOT NULL AND NEW.provider_key IS NOT DISTINCT FROM OLD.provider_key)) OR
        (OLD.state='submitted' AND NEW.state NOT IN ('submitted','delivered')) OR
        (OLD.state='attempting' AND NEW.state='queued' AND (NEW.retry_at IS NULL OR NEW.attempts>=3)) THEN
       RAISE EXCEPTION 'invalid delivery transition';
     END IF;
   ELSIF TG_TABLE_NAME='messaging_generations' THEN
     IF (OLD.state IN ('released','settled') AND NEW.state<>OLD.state) OR
        (OLD.attempted_at IS NOT NULL AND (NEW.attempted_at IS DISTINCT FROM OLD.attempted_at OR NEW.state NOT IN ('unknown','settled','attempted'))) OR
        (OLD.state='unknown' AND NEW.state='attempted') OR (OLD.stopped_at IS NOT NULL AND NEW.stopped_at IS NULL) THEN
       RAISE EXCEPTION 'invalid generation transition';
     END IF;
   ELSIF TG_TABLE_NAME='messaging_links' THEN
     -- Phase 34: a personal link's owner never changes. Its fingerprint may be released (NULL) only once the identity
     -- is unclaimed and the link disconnected, so the member can re-link another number on the same row.
     IF OLD.provider<>NEW.provider OR OLD.created_by<>NEW.created_by OR OLD.mode<>NEW.mode OR OLD.generation>NEW.generation OR OLD.epoch>NEW.epoch
       OR OLD.revision>NEW.revision OR OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id
       OR (OLD.fingerprint IS NOT NULL AND OLD.fingerprint IS DISTINCT FROM NEW.fingerprint
           AND NOT (OLD.mode='personal' AND NEW.fingerprint IS NULL AND NOT NEW.claimed AND NEW.status='disconnected')) THEN
       RAISE EXCEPTION 'invalid account transition';
     END IF;
   ELSIF TG_TABLE_NAME='messaging_threads' THEN
     IF (OLD.suppressed AND NOT NEW.suppressed AND (
           NEW.resume_after IS NULL OR NEW.fresh OR
           NEW.resume_after<=greatest(OLD.stopped_at,NEW.stopped_at,OLD.resume_after,OLD.last_inbound_at)))
       OR (OLD.resume_after IS NOT NULL AND (NEW.resume_after IS NULL OR NEW.resume_after<OLD.resume_after))
       OR (OLD.stopped_at IS NOT NULL AND (NEW.stopped_at IS NULL OR NEW.stopped_at<OLD.stopped_at))
       OR (OLD.last_inbound_at IS NOT NULL AND (NEW.last_inbound_at IS NULL OR NEW.last_inbound_at<OLD.last_inbound_at))
       OR OLD.revision>NEW.revision OR OLD.peer<>NEW.peer OR OLD.link_id<>NEW.link_id THEN
       RAISE EXCEPTION 'invalid conversation transition';
     END IF;
   ELSIF TG_TABLE_NAME='messaging_messages' THEN
     IF NEW.expires_at>OLD.expires_at OR (NEW.body IS NOT NULL AND NEW.body IS DISTINCT FROM OLD.body) THEN
       RAISE EXCEPTION 'invalid retention transition';
     END IF;
   END IF;
   RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.messaging_monotone() FROM PUBLIC;

  DROP POLICY IF EXISTS messaging_personal_link_owner ON app.messaging_links;
  CREATE POLICY messaging_personal_link_owner ON app.messaging_links AS RESTRICTIVE FOR ALL
    USING (owner_user_id IS NULL OR nullif(current_setting('app.user_id', true), '') IS NULL
           OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (owner_user_id IS NULL OR nullif(current_setting('app.user_id', true), '') IS NULL
           OR owner_user_id = nullif(current_setting('app.user_id', true), '')::uuid);

  FOREACH tbl IN ARRAY ARRAY['messaging_personal','messaging_personal_chats','messaging_personal_messages',
    'messaging_personal_cursors','messaging_personal_drafts','messaging_personal_aliases']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON app.%I', tbl || '_owner_only', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON app.%I AS PERMISSIVE FOR ALL '
      'USING (organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid '
      'AND owner_user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid) '
      'WITH CHECK (organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid '
      'AND owner_user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid)',
      tbl || '_owner_only', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON app.%I', tbl || '_owner_restrict', tbl);
    -- Expired text is unreadable before the purge runs (D-06), as in ADR-0070's inbox. A tombstone (a message its
    -- sender deleted for everyone) is never readable: it only keeps a later copy of that message out.
    EXECUTE format(
      'CREATE POLICY %I ON app.%I AS RESTRICTIVE FOR ALL '
      'USING (owner_user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid%s) '
      'WITH CHECK (owner_user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid)',
      tbl || '_owner_restrict', tbl,
      CASE WHEN tbl = 'messaging_personal_messages'
        THEN ' AND expires_at > statement_timestamp() AND revoked_at IS NULL' ELSE '' END);
  END LOOP;
  REVOKE TRUNCATE ON app.messaging_org_settings, app.messaging_personal, app.messaging_personal_chats,
    app.messaging_personal_messages, app.messaging_personal_cursors, app.messaging_personal_drafts,
    app.messaging_personal_aliases FROM ocw_app;
  -- Stored text changes only by an edit of its sender, a shorter retention or the purge.
  REVOKE UPDATE ON app.messaging_personal_messages FROM ocw_app;
  -- 34-01 security follow-up: sender_handle moves (from a sender's phone id to their lid) only in
  -- `app.personal_sender` below, which also sees the tombstones the owner's own policies hide.
  GRANT UPDATE (body, expires_at, edited_at) ON app.messaging_personal_messages TO ocw_app;
  -- The phone id → lid mapping is written only by `app.personal_sender`; the owner reads it and the purge deletes it.
  REVOKE INSERT, UPDATE ON app.messaging_personal_aliases FROM ocw_app;

  -- A lower retention shortens every stored text at once; a higher one extends nothing already stored (D-06).
  CREATE OR REPLACE FUNCTION app.trim_personal_expiry()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
   IF NEW.retention_days < OLD.retention_days THEN
     UPDATE app.messaging_personal_messages m
        SET expires_at=least(m.expires_at, m.sent_at+make_interval(days=>NEW.retention_days))
      WHERE m.organization_id=NEW.organization_id AND m.link_id=NEW.link_id;
   END IF;
   RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.trim_personal_expiry() FROM PUBLIC;
  DROP TRIGGER IF EXISTS trim_personal ON app.messaging_personal;
  CREATE TRIGGER trim_personal AFTER UPDATE OF retention_days ON app.messaging_personal
   FOR EACH ROW EXECUTE FUNCTION app.trim_personal_expiry();

  -- A cancelled or refused draft has no further purpose: its text goes in the same statement.
  CREATE OR REPLACE FUNCTION app.erase_personal_draft()
  RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
   IF NEW.state IN ('cancelled','refused') THEN NEW.body := NULL; END IF;
   RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.erase_personal_draft() FROM PUBLIC;
  DROP TRIGGER IF EXISTS erase_personal_draft ON app.messaging_personal_drafts;
  CREATE TRIGGER erase_personal_draft BEFORE UPDATE OF state ON app.messaging_personal_drafts
   FOR EACH ROW EXECUTE FUNCTION app.erase_personal_draft();

  -- The sync sweep (plan 11): connected personal links whose owner has an active follow-up due within two minutes and
  -- no sync in the last two, or whose history is pending. Ids only.
  -- Phase 34 review CR-03: only links that can sync (the organization switch on, the owner an active member; the grain
  -- stays the API's). Every pick is stamped (`sync_attempt_at`, one more `sync_failures`; a drained window resets the
  -- count) and the next pick of that link waits 2, 4, 8, 16, 32, then 60 minutes, so links that keep failing or are
  -- denied rotate to the back and never starve the rest of the installation. Pending history is throttled the same way.
  -- Two concurrent sweeps never pick the same link (SKIP LOCKED).
  CREATE OR REPLACE FUNCTION app.messaging_personal_due(p_limit integer)
  RETURNS TABLE(organization_id uuid, link_id uuid)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
   WITH due AS (
     SELECT p.organization_id, p.link_id
       FROM app.messaging_links l
       JOIN app.messaging_personal p ON p.organization_id=l.organization_id AND p.link_id=l.id
       JOIN app.messaging_org_settings s ON s.organization_id=l.organization_id AND s.personal_whatsapp
       JOIN app.org_members m ON m.organization_id=l.organization_id AND m.user_id=l.owner_user_id
        AND m.deactivated_at IS NULL
      WHERE l.mode='personal'
        AND (p.sync_attempt_at IS NULL
             OR p.sync_attempt_at < now()-make_interval(mins => least(2 << least(p.sync_failures, 5), 60)))
        AND (
          -- CR-01: a verified link in attention after a transient failure (`lost`, `unavailable`, or `sync`: the worker
          -- stopped with too many events pending; credentials kept) is retried on its own, with the backoff above,
          -- until a window drains and it is connected again. The API's TRANSIENT set (personal-window.ts) matches.
          (l.status='attention' AND l.reason IN ('lost','unavailable','sync') AND l.verified_at IS NOT NULL
           AND l.key_revision > 0 AND l.claimed AND l.fingerprint IS NOT NULL)
          -- CR-02: a paused link (switch toggled, access withdrawn once) is synced like a connected one; the API re-checks
          -- the grain at the window and resumes it to connected once a window drains.
          OR (l.status IN ('connected','paused') AND (p.history_state='pending' OR (
            (p.last_sync_at IS NULL OR p.last_sync_at < now()-interval '2 minutes') AND EXISTS (
              SELECT 1 FROM app.automations a
               WHERE a.organization_id=l.organization_id AND a.run_as_user_id=l.owner_user_id
                 AND a.source_kind='personal_whatsapp' AND a.status='active'
                 AND a.next_run_at IS NOT NULL AND a.next_run_at <= now()+interval '2 minutes')))))
      ORDER BY p.sync_attempt_at NULLS FIRST, p.last_sync_at NULLS FIRST, l.id
      LIMIT least(greatest(p_limit,1),100)
      FOR UPDATE OF p SKIP LOCKED)
   UPDATE app.messaging_personal p SET sync_attempt_at=now(), sync_failures=least(p.sync_failures+1, 100)
     FROM due WHERE p.organization_id=due.organization_id AND p.link_id=due.link_id
   RETURNING p.organization_id, p.link_id
  $fn$;
  REVOKE ALL ON FUNCTION app.messaging_personal_due(integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.messaging_personal_due(integer) TO ocw_app;

  -- The purge job (user-less): deletes expired text (tombstones included) and erases the text of drafts nobody sent
  -- within 60 minutes. Counts only.
  CREATE OR REPLACE FUNCTION app.purge_expired_personal_messages()
  RETURNS TABLE(messages integer, drafts integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE v_messages integer; v_drafts integer;
  BEGIN
    WITH gone AS (
      DELETE FROM app.messaging_personal_messages m
       WHERE m.id IN (SELECT x.id FROM app.messaging_personal_messages x WHERE x.expires_at <= now()
                      ORDER BY x.expires_at LIMIT 5000)
      RETURNING 1)
    SELECT count(*)::int INTO v_messages FROM gone;
    WITH erased AS (
      UPDATE app.messaging_personal_drafts d SET body=NULL, updated_at=now()
       WHERE d.body IS NOT NULL AND d.state IN ('pending','queued','refused','cancelled')
         AND d.created_at < now()-interval '60 minutes'
      RETURNING 1)
    SELECT count(*)::int INTO v_drafts FROM erased;
    RETURN QUERY SELECT v_messages, v_drafts;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.purge_expired_personal_messages() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.purge_expired_personal_messages() TO ocw_app;

  -- Phase 34 review WR-01: the send job runs once (no retries). An attempt that never recorded its outcome (the API
  -- restarted mid-send) becomes unknown after 5 minutes, and a draft approved but never moved by its job (queued for
  -- 10 minutes, the API's STALE_QUEUED_MS) was never sent and becomes refused. Neither is ever resent; both lose their
  -- text. The tick lists the organizations with such drafts (ids only), then settles each in a user-less transaction
  -- of that tenant and writes one `messaging.personal_sent` audit per returned row (ids only) in the same transaction.
  CREATE OR REPLACE FUNCTION app.personal_stale_draft_orgs(p_limit integer)
  RETURNS TABLE(organization_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
   SELECT DISTINCT d.organization_id FROM app.messaging_personal_drafts d
    WHERE (d.state='attempting' AND d.attempted_at < now()-interval '5 minutes')
       OR (d.state='queued' AND d.updated_at < now()-interval '10 minutes')
    LIMIT least(greatest(p_limit,1),1000)
  $fn$;
  REVOKE ALL ON FUNCTION app.personal_stale_draft_orgs(integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.personal_stale_draft_orgs(integer) TO ocw_app;
  CREATE OR REPLACE FUNCTION app.settle_stale_personal_drafts()
  RETURNS TABLE(organization_id uuid, draft_id uuid, owner_user_id uuid, agent_id uuid, attempt_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
    v_user uuid := nullif(current_setting('app.user_id', true), '')::uuid;
  BEGIN
    IF v_org IS NULL OR v_user IS NOT NULL THEN
      RAISE EXCEPTION 'settle_stale_personal_drafts_denied' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN QUERY
      UPDATE app.messaging_personal_drafts d
         SET state = CASE WHEN d.state='attempting' THEN 'unknown' ELSE 'refused' END, body=NULL, updated_at=now()
       WHERE d.organization_id = v_org
         AND ((d.state='attempting' AND d.attempted_at < now()-interval '5 minutes')
           OR (d.state='queued' AND d.updated_at < now()-interval '10 minutes'))
      RETURNING d.organization_id, d.id, d.owner_user_id, d.agent_id, d.attempt_id, d.state;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.settle_stale_personal_drafts() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.settle_stale_personal_drafts() TO ocw_app;

  -- Unlink, deactivation or a member's own reset: every personal chat, message, cursor and draft of `p_user` and the
  -- sealed chat addresses go; the settings row and the link stay (the API fences the link). Only in the caller's
  -- organization, and only by the member themselves, a user-less job or once the member is deactivated (an admin's
  -- deactivation flow). Returns the link id.
  CREATE OR REPLACE FUNCTION app.purge_personal_whatsapp_of(p_org uuid, p_user uuid)
  RETURNS TABLE(link_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
    v_user uuid := nullif(current_setting('app.user_id', true), '')::uuid;
    v_link uuid;
  BEGIN
    IF v_org IS NULL OR v_org <> p_org OR NOT (v_user IS NULL OR v_user = p_user OR EXISTS (
      SELECT 1 FROM app.org_members m WHERE m.organization_id = p_org AND m.user_id = p_user AND m.deactivated_at IS NOT NULL
    )) THEN
      RAISE EXCEPTION 'purge_personal_whatsapp_denied' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT l.id INTO v_link FROM app.messaging_links l
     WHERE l.organization_id = p_org AND l.owner_user_id = p_user AND l.mode = 'personal';
    IF v_link IS NULL THEN RETURN; END IF;
    WITH chats AS (
      DELETE FROM app.messaging_personal_chats c WHERE c.organization_id = p_org AND c.owner_user_id = p_user
      RETURNING c.address_id, c.anchor_id)
    -- ADR-0190: each chat's sealed newest-message key goes with its sealed address.
    DELETE FROM app.secrets s WHERE s.organization_id = p_org
       AND s.id IN (SELECT address_id FROM chats UNION ALL SELECT anchor_id FROM chats);
    DELETE FROM app.messaging_personal_aliases a WHERE a.organization_id = p_org AND a.owner_user_id = p_user;
    -- Phase 34 review WR-04: sending after approval is off again (ADR-0145 §8), so the next number never inherits it.
    UPDATE app.messaging_personal p SET suggested = NULL, history_state = 'idle', last_sync_at = NULL,
           allow_send = false, sync_attempt_at = NULL, sync_failures = 0, updated_at = now()
     WHERE p.organization_id = p_org AND p.link_id = v_link;
    RETURN QUERY SELECT v_link;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.purge_personal_whatsapp_of(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.purge_personal_whatsapp_of(uuid, uuid) TO ocw_app;

  -- Key receipts are append-only for the app role and grow with every key batch (Pitfall 3): past generations go and
  -- only the newest `p_keep` of the current one stay (dedupe needs recent operations only). Caller's tenant only.
  CREATE OR REPLACE FUNCTION app.prune_messaging_key_receipts(p_link uuid, p_keep integer)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
    v_generation integer;
    v_count integer;
  BEGIN
    -- Phase 34 review WR-05: personal links only. Organization links keep ADR-0070's receipt per batch.
    SELECT l.generation INTO v_generation FROM app.messaging_links l
     WHERE l.organization_id = v_org AND l.id = p_link AND l.mode = 'personal';
    IF v_generation IS NULL THEN RETURN 0; END IF;
    WITH keep AS (
      SELECT r.operation FROM app.messaging_key_receipts r
       WHERE r.organization_id = v_org AND r.link_id = p_link AND r.generation = v_generation
       ORDER BY r.revision DESC LIMIT greatest(p_keep, 0)),
    gone AS (
      DELETE FROM app.messaging_key_receipts r
       WHERE r.organization_id = v_org AND r.link_id = p_link
         AND (r.generation <> v_generation OR r.operation NOT IN (SELECT operation FROM keep))
      RETURNING 1)
    SELECT count(*)::int INTO v_count FROM gone;
    RETURN v_count;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.prune_messaging_key_receipts(uuid, integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.prune_messaging_key_receipts(uuid, integer) TO ocw_app;
  -- 34-01 security follow-up. One group sender, two ids: WhatsApp reports a phone id, a lid, or both. Rows stored under
  -- the phone id must move to the lid once the mapping is known, tombstones included, and a delete under either id
  -- must keep every later copy out. The owner's RESTRICTIVE policy hides tombstones from the app role, so an UPDATE or
  -- NOT EXISTS under RLS never sees them and a message deleted under one id could come back under the other. This
  -- function, called by the ingest for every item with a sender, does it with the definer's rights for one link only:
  --   (1) a phone id + lid pair is stored (newest lid wins, opaque handles only); a phone id alone resolves through it;
  --   (2) among one author's rows of one message (chat, provider key, from_me) under any known handle, a tombstone wins
  --       over a readable copy, then the canonical handle's row; the others go;
  --   (3) the rest move to the canonical handle;
  --   (4) it returns that handle and whether this message is a tombstone for the author, so ingest skips it.
  -- Only the link's owner (an active member, in the caller's organization) and only on a chat of that link.
  CREATE OR REPLACE FUNCTION app.personal_sender(p_link uuid, p_phone text, p_lid text, p_chat uuid,
    p_provider_key text, p_from_me boolean)
  RETURNS TABLE(sender_handle text, revoked boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
    v_user uuid := nullif(current_setting('app.user_id', true), '')::uuid;
    v_canon text;
    v_known text[];
  BEGIN
    IF v_org IS NULL OR v_user IS NULL OR NOT EXISTS (
      SELECT 1 FROM app.messaging_links l
        JOIN app.org_members m ON m.organization_id = l.organization_id AND m.user_id = l.owner_user_id
        JOIN app.messaging_personal_chats c ON c.organization_id = l.organization_id AND c.link_id = l.id
          AND c.owner_user_id = l.owner_user_id
       WHERE l.organization_id = v_org AND l.id = p_link AND l.mode = 'personal' AND l.owner_user_id = v_user
         AND m.deactivated_at IS NULL AND c.id = p_chat
    ) THEN
      RAISE EXCEPTION 'personal_sender_denied' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF (p_phone IS NULL AND p_lid IS NULL) OR p_phone !~ '^[0-9a-f]{64}$' OR p_lid !~ '^[0-9a-f]{64}$'
       OR p_provider_key IS NULL OR p_provider_key !~ '^[0-9a-f]{64}$' OR p_from_me IS NULL THEN
      RAISE EXCEPTION 'personal_sender_invalid' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_lid IS NOT NULL THEN
      v_canon := p_lid;
      IF p_phone IS NOT NULL AND p_phone <> p_lid THEN
        INSERT INTO app.messaging_personal_aliases AS a
               (organization_id, link_id, owner_user_id, alias_handle, canonical_handle)
        VALUES (v_org, p_link, v_user, p_phone, p_lid)
        ON CONFLICT (organization_id, link_id, alias_handle) DO UPDATE
           SET canonical_handle = excluded.canonical_handle, updated_at = now()
         WHERE a.canonical_handle <> excluded.canonical_handle;
      END IF;
    ELSE
      SELECT a.canonical_handle INTO v_canon FROM app.messaging_personal_aliases a
       WHERE a.organization_id = v_org AND a.link_id = p_link AND a.alias_handle = p_phone;
      v_canon := coalesce(v_canon, p_phone);
    END IF;
    v_known := array_remove(ARRAY[v_canon, p_phone, p_lid], NULL);
    IF cardinality(v_known) > 1 THEN
      DELETE FROM app.messaging_personal_messages m USING (
        SELECT x.id, row_number() OVER (PARTITION BY x.chat_id, x.provider_key, x.from_me
                 ORDER BY (x.revoked_at IS NULL), (x.sender_handle <> v_canon), x.id) AS rn
          FROM app.messaging_personal_messages x
         WHERE x.organization_id = v_org AND x.link_id = p_link AND x.sender_handle = ANY (v_known)) d
       WHERE m.id = d.id AND d.rn > 1;
      UPDATE app.messaging_personal_messages m SET sender_handle = v_canon
       WHERE m.organization_id = v_org AND m.link_id = p_link AND m.sender_handle = ANY (v_known)
         AND m.sender_handle <> v_canon;
    END IF;
    RETURN QUERY SELECT v_canon, EXISTS (
      SELECT 1 FROM app.messaging_personal_messages m
       WHERE m.organization_id = v_org AND m.link_id = p_link AND m.chat_id = p_chat
         AND m.provider_key = p_provider_key AND m.from_me = p_from_me AND m.sender_handle = v_canon
         AND m.revoked_at IS NOT NULL);
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.personal_sender(uuid, text, text, uuid, text, boolean) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.personal_sender(uuid, text, text, uuid, text, boolean) TO ocw_app;

  -- Phase 34 review CR-04 (ADR-0145 §5): a chat or sender name is chosen by the other party, and an unsaved contact
  -- often shows its number. The API stores NULL for a name that carries a WhatsApp address or seven or more digits
  -- (personal-ingest.ts `storedName`, the tool contract's `isWhatsAppAddressLike`); this clears rows stored before
  -- that check, with the same normalization as far as SQL allows (NFKC, common format characters dropped).
  UPDATE app.messaging_personal_chats c SET name = NULL
   WHERE c.name IS NOT NULL AND (
     regexp_replace(normalize(c.name, NFKC), '[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]', '', 'g')
       ~* '@(s\.whatsapp\.net|lid|g\.us|c\.us|broadcast)\M'
     OR regexp_replace(normalize(c.name, NFKC), '[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]', '', 'g')
       ~ '[[:digit:]]([[:space:]+().-]*[[:digit:]]){6,}');
  UPDATE app.messaging_personal_messages m SET sender_name = NULL
   WHERE m.sender_name IS NOT NULL AND (
     regexp_replace(normalize(m.sender_name, NFKC), '[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]', '', 'g')
       ~* '@(s\.whatsapp\.net|lid|g\.us|c\.us|broadcast)\M'
     OR regexp_replace(normalize(m.sender_name, NFKC), '[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]', '', 'g')
       ~ '[[:digit:]]([[:space:]+().-]*[[:digit:]]){6,}');
END
$personal_whatsapp$;

-- ADR-0156 lost turns and owed titles. Last, and guarded: some upgrade tests install this file on an earlier schema
-- without the columns (the `due_bot_chat_queues` above then stays).
DO $lost_turns$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('app.agent_turns')
                   AND attname='lost_at' AND NOT attisdropped) THEN RETURN; END IF;

  -- A lost turn no longer holds its chat's queue. The grants of the first definition stay.
  CREATE OR REPLACE FUNCTION app.due_bot_chat_queues(p_now timestamptz DEFAULT NULL, p_limit integer DEFAULT 200)
  RETURNS TABLE (organization_id uuid, agent_id uuid, conversation_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT q.organization_id, q.agent_id, q.conversation_id
    FROM app.bot_chat_queue q
    CROSS JOIN (SELECT coalesce(p_now, now()) AS at) c
    WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
      AND nullif(current_setting('app.user_id', true), '') IS NULL
      AND q.state IN ('queued','steering')
      AND ((q.state = 'steering' AND q.steer_requested_at <= c.at - interval '2 minutes')
        OR q.created_at <= c.at - interval '24 hours'
        OR (q.state = 'queued' AND NOT EXISTS (
          SELECT 1 FROM app.agent_turns t
          WHERE t.organization_id = q.organization_id AND t.agent_id = q.agent_id
            AND t.conversation_id = q.conversation_id AND t.private_kind IS NULL
            AND t.done_at IS NULL AND t.stopped_at IS NULL AND t.lost_at IS NULL
            AND t.created_at > c.at - interval '30 minutes')))
    GROUP BY q.organization_id, q.agent_id, q.conversation_id
    ORDER BY min(q.updated_at), q.conversation_id
    LIMIT least(greatest(p_limit, 1), 1000)
  $fn$;

  -- ADR-0156. Private-chat turns nobody has reported done, minutes after they were sent: ids and their age only, for a
  -- pre-tenant tick. Whether the cell still works on one is the caller's question (its signs of life are in Redis).
  -- `answered` = the agent already wrote in the chat after the turn began.
  CREATE OR REPLACE FUNCTION app.silent_agent_turns(p_now timestamptz DEFAULT NULL, p_limit integer DEFAULT 500)
  RETURNS TABLE (organization_id uuid, event_id uuid, stale boolean, answered boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT t.organization_id, t.event_id, t.created_at <= c.at - interval '30 minutes',
      EXISTS (SELECT 1 FROM app.messages m
        WHERE m.organization_id = t.organization_id AND m.conversation_id = t.conversation_id
          AND m.author_kind = 'agent' AND m.author_id = t.agent_id AND m.created_at > t.created_at)
    FROM app.agent_turns t
    CROSS JOIN (SELECT coalesce(p_now, now()) AS at) c
    WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
      AND nullif(current_setting('app.user_id', true), '') IS NULL
      AND t.done_at IS NULL AND t.stopped_at IS NULL AND t.lost_at IS NULL
      AND t.private_kind IS NULL AND t.task_id IS NULL
      AND t.conversation_kind IN ('dm', 'agent_chat')
      AND t.created_at <= c.at - interval '3 minutes'
      AND t.created_at > c.at - interval '24 hours'
    ORDER BY t.created_at DESC
    LIMIT least(greatest(p_limit, 1), 1000)
  $fn$;
  REVOKE ALL ON FUNCTION app.silent_agent_turns(timestamptz, integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.silent_agent_turns(timestamptz, integer) TO ocw_app;

  -- ADR-0156. The chats whose title is still owed and due, for a pre-tenant tick: ids only.
  CREATE OR REPLACE FUNCTION app.owed_agent_chat_titles(p_limit integer DEFAULT 20)
  RETURNS TABLE (organization_id uuid, conversation_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT c.organization_id, c.conversation_id
    FROM app.agent_chats c
    WHERE nullif(current_setting('app.organization_id', true), '') IS NULL
      AND nullif(current_setting('app.user_id', true), '') IS NULL
      AND c.title_retry_at <= now() AND c.title_source IN ('pending', 'auto')
      AND c.last_activity_at > now() - interval '90 days'
    ORDER BY c.title_retry_at
    LIMIT least(greatest(p_limit, 1), 200)
  $fn$;
  REVOKE ALL ON FUNCTION app.owed_agent_chat_titles(integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.owed_agent_chat_titles(integer) TO ocw_app;
END
$lost_turns$;

-- A person's sidebar (ADR-0159): what they keep open and their groups of chats are theirs alone, by the RESTRICTIVE
-- shape of the Work Zone preference on each row's own `user_id`: an admin, another member and a session without a user
-- read 0 rows and cannot write one. FK cascades (a deleted organization, agent, conversation or group) are not subject
-- to it. TRUNCATE ignores RLS: the app role never truncates them. Guarded: some upgrade tests install this file on an
-- earlier schema.
DO $sidebar$
DECLARE t text;
BEGIN
  IF to_regclass('app.sidebar_sections') IS NULL THEN RETURN; END IF;
  FOREACH t IN ARRAY ARRAY['sidebar_sections', 'sidebar_groups', 'sidebar_group_items'] LOOP
    EXECUTE format('REVOKE TRUNCATE ON app.%I FROM ocw_app', t);
    EXECUTE format('DROP POLICY IF EXISTS personal_owner_only ON app.%I', t);
    EXECUTE format(
      'CREATE POLICY personal_owner_only ON app.%I AS RESTRICTIVE FOR ALL
         USING (user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid)
         WITH CHECK (user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid)', t);
  END LOOP;
END
$sidebar$;

-- ADR-0177: a person's own order of their sidebar, theirs alone in the same way.
DO $sidebar_orders$
BEGIN
  IF to_regclass('app.sidebar_orders') IS NULL THEN RETURN; END IF;
  REVOKE TRUNCATE ON app.sidebar_orders FROM ocw_app;
  DROP POLICY IF EXISTS personal_owner_only ON app.sidebar_orders;
  CREATE POLICY personal_owner_only ON app.sidebar_orders AS RESTRICTIVE FOR ALL
    USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
    WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
END
$sidebar_orders$;

-- ADR-0163: a company's look is one tenant row (the generic policy above). TRUNCATE ignores RLS, so the app role never
-- truncates it. Its columns in app.person_preferences follow that table's owner backstop.
DO $appearance$
BEGIN
  IF to_regclass('app.organization_appearance') IS NULL THEN RETURN; END IF;
  REVOKE TRUNCATE ON app.organization_appearance FROM ocw_app;
END
$appearance$;

-- ADR-0161: a proposed settings change is the person's own, whoever administers the organization.
DO $settings_proposals$
BEGIN
  IF to_regclass('app.settings_proposals') IS NULL THEN RETURN; END IF;
  DROP POLICY IF EXISTS settings_proposals_owner_only ON app.settings_proposals;
  CREATE POLICY settings_proposals_owner_only ON app.settings_proposals AS RESTRICTIVE FOR ALL
   USING (requested_by = nullif(current_setting('app.user_id', true), '')::uuid)
   WITH CHECK (requested_by = nullif(current_setting('app.user_id', true), '')::uuid);
  REVOKE TRUNCATE ON app.settings_proposals FROM ocw_app;
END
$settings_proposals$;

-- ADR-0152: the open pages whose state the API keeps up to date (ids only, keyset-paged by page). It then exports and
-- seals each inside its owner's own withTenant() transaction. Last, and guarded: some upgrade tests install this file on
-- an earlier schema without the column.
DO $signed_in_pages$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('app.browser_sessions')
                   AND attname='pending' AND NOT attisdropped) THEN RETURN; END IF;

  CREATE OR REPLACE FUNCTION app.browser_signed_in_pages(p_after uuid, p_limit integer)
  RETURNS TABLE (organization_id uuid, user_id uuid, context_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
   SELECT c.organization_id,s.user_id,c.id FROM app.browser_contexts c
   JOIN app.browser_sessions s ON s.organization_id=c.organization_id AND s.id=c.session_id
   WHERE c.closed_at IS NULL AND c.private_generation IS NULL AND NOT s.pending AND s.profile_id IS NULL
     AND s.expires_at>clock_timestamp() AND (p_after IS NULL OR c.id>p_after)
   ORDER BY c.id LIMIT least(greatest(p_limit,1),500)
  $fn$;
  REVOKE ALL ON FUNCTION app.browser_signed_in_pages(uuid,integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.browser_signed_in_pages(uuid,integer) TO ocw_app;
END
$signed_in_pages$;

-- ADR-0157: the memory of a watch. TRUNCATE ignores RLS. Last, and only where the schema has the table: upgrade paths
-- run this file on older schemas.
DO $watches$
BEGIN
  IF to_regclass('app.automation_watch_items') IS NOT NULL THEN
    REVOKE TRUNCATE ON app.automation_watch_items FROM ocw_app;
  END IF;
END
$watches$;

-- ADR-0168: a server its owner shared needs no second yes for its team projects. Guarded like the blocks above.
DO $shared_host$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('app.work_host_grants')
                   AND attname='source' AND NOT attisdropped) THEN RETURN; END IF;

  -- The owner's yes for this folder: they shared this server, and either linked the folder to its team project
  -- themselves or let the company create it there. A folder somebody else linked keeps asking them.
  CREATE OR REPLACE FUNCTION app._shared_team_folder(p_project uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT EXISTS (
      SELECT FROM app.projects p
        JOIN app.work_project_repos r ON r.organization_id=p.organization_id AND r.project_id=p.id
          AND r.device_id=p.device_id
        JOIN app.org_units u ON u.organization_id=r.organization_id AND u.id=r.unit_id AND u.kind='project'
        JOIN app.devices d ON d.organization_id=p.organization_id AND d.id=p.device_id
       WHERE p.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND p.id=p_project
         AND p.kind='folder' AND p.removed_at IS NULL AND p.folder_preparation_id IS NULL AND NOT p.personal
         AND d.host_kind='service' AND d.identity_state='bound' AND d.key_generation>0 AND d.revoked_at IS NULL
         AND (d.shared OR EXISTS (SELECT FROM app.device_grants dg WHERE dg.organization_id=d.organization_id
                                    AND dg.device_id=d.id AND dg.revoked_at IS NULL))
         AND (r.linked_by=d.owner_user_id OR EXISTS (
           SELECT FROM app.work_project_creations c WHERE c.organization_id=p.organization_id AND c.project_id=p.id
             AND c.device_id=d.id AND c.state='done' AND c.source IN ('empty','clone')
             -- Only the link that creation wrote, in its own transaction: a later one is somebody's new decision.
             AND c.unit_id=r.unit_id AND c.requested_by=r.linked_by AND c.finished_at=r.linked_at)))
  $fn$;
  REVOKE ALL ON FUNCTION app._shared_team_folder(uuid) FROM PUBLIC, ocw_app;

  -- Unlinking the folder, no longer sharing the server or turning it into a personal computer ends these at once.
  -- Permissions the owner gave themselves are never read here.
  CREATE OR REPLACE FUNCTION app._host_grant_lapsed(p_grant uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT EXISTS (SELECT FROM app.work_host_grants g WHERE g.id=p_grant AND g.source='shared_server'
                     AND NOT app._shared_team_folder(g.project_id))
  $fn$;
  REVOKE ALL ON FUNCTION app._host_grant_lapsed(uuid) FROM PUBLIC, ocw_app;

  -- The first start by somebody else records ADR-0085's ordinary standing permission (one per agent) in the owner's
  -- name; every later check, the owner's list and Revoke use that row like any other. The caller has independently
  -- checked project visibility, device.use and the requested mode: this row never raises a mode limit, the sharing and
  -- the workspace policy decide it on every turn. Never over a decision of the owner: a permission they revoked,
  -- narrowed to a team or capped at a lower mode stays as they left it, whatever key the device has now.
  CREATE OR REPLACE FUNCTION app.ensure_shared_host_grants(p_project uuid)
  RETURNS TABLE(id uuid, owner_user_id uuid, device_id uuid, runtime text)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    INSERT INTO app.work_host_grants AS g
      (organization_id,owner_user_id,device_id,key_generation,project_id,runtime,max_mode,source)
    SELECT d.organization_id,d.owner_user_id,d.id,d.key_generation,host.project_id,agent.runtime,'fullAccess',
           'shared_server'
      FROM (
        SELECT p.id AS project_id,p.organization_id,p.device_id
          FROM app.projects p
          JOIN app.work_project_repos r ON r.organization_id=p.organization_id AND r.project_id=p.id
          LEFT JOIN app.work_project_settings ws ON ws.organization_id=r.organization_id AND ws.unit_id=r.unit_id
         WHERE p.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND p.id=p_project
           AND ws.archived_at IS NULL AND app._shared_team_folder(p.id)
           FOR SHARE OF p,r
      ) host
      JOIN app.devices d ON d.organization_id=host.organization_id AND d.id=host.device_id
      JOIN app.org_members owner ON owner.organization_id=d.organization_id AND owner.user_id=d.owner_user_id
        AND owner.deactivated_at IS NULL
      JOIN app.org_members me ON me.organization_id=d.organization_id AND me.deactivated_at IS NULL
        AND me.user_id=nullif(current_setting('app.user_id',true),'')::uuid AND me.user_id<>d.owner_user_id
      CROSS JOIN (VALUES ('claude-code'),('codex')) agent(runtime)
     WHERE NOT EXISTS (
       SELECT FROM app.work_host_grants old
        WHERE old.organization_id=d.organization_id AND old.device_id=d.id AND old.owner_user_id=d.owner_user_id
          AND old.project_id=host.project_id AND old.runtime=agent.runtime
          AND (old.key_generation=d.key_generation OR old.revoked_at IS NOT NULL
               OR old.team_unit_id IS NOT NULL OR old.max_mode<>'fullAccess'))
    ON CONFLICT DO NOTHING
    RETURNING g.id,g.owner_user_id,g.device_id,g.runtime
  $fn$;
  REVOKE ALL ON FUNCTION app.ensure_shared_host_grants(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.ensure_shared_host_grants(uuid) TO ocw_app;
END
$shared_host$;

-- Mini apps made by talking (ADR-0173). Every policy is RESTRICTIVE and ANDs with tenant_isolation.
DO $made_apps$
DECLARE
  spec record;
  fn regprocedure;
BEGIN
  -- An older schema replays this file in the upgrade tests.
  IF to_regclass('app.app_files') IS NULL THEN RETURN; END IF;
  REVOKE UPDATE, DELETE, TRUNCATE ON app.app_versions FROM ocw_app;
  REVOKE DELETE, TRUNCATE ON app.apps, app.app_collections, app.app_rows, app.app_files, app.app_share_requests FROM ocw_app;
  REVOKE UPDATE, TRUNCATE ON app.app_shares FROM ocw_app;
  REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app.app_usage FROM ocw_app;

  -- Apps the current member may open, with their strongest right. An administrator gets nothing by being one.
  CREATE OR REPLACE FUNCTION app.app_roles()
  RETURNS TABLE(app_id uuid, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    WITH who AS (SELECT app.mini_app_actor() actor, nullif(current_setting('app.organization_id',true),'')::uuid org),
    -- A team is shared with the teams below it too.
    me AS (SELECT who.*, ARRAY(SELECT x FROM app.unit_memberships m
             JOIN app.org_units u ON u.organization_id=m.organization_id AND u.id=m.unit_id AND u.kind<>'project'
             CROSS JOIN LATERAL unnest(u.path) x WHERE m.organization_id=who.org AND m.user_id=who.actor) AS units FROM who)
    SELECT a.id, 'owner' FROM me JOIN app.apps a ON a.organization_id=me.org AND a.owner_id=me.actor
    UNION ALL
    SELECT s.app_id, CASE max(CASE s.role WHEN 'edit' THEN 3 WHEN 'use' THEN 2 ELSE 1 END)
                       WHEN 3 THEN 'edit' WHEN 2 THEN 'use' ELSE 'view' END
      FROM me JOIN app.app_shares s ON s.organization_id=me.org
      JOIN app.apps a ON a.organization_id=me.org AND a.id=s.app_id AND a.archived_at IS NULL AND a.owner_id<>me.actor
     WHERE me.actor IS NOT NULL AND (
       (s.target_kind='person' AND s.target_id=me.actor)
       OR s.target_kind='organization'
       OR (s.target_kind='team' AND s.target_id=ANY(me.units)))
     GROUP BY s.app_id
  $fn$;

  CREATE OR REPLACE FUNCTION app.app_role(p_app uuid)
  RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT r.role FROM app.app_roles() r WHERE r.app_id=p_app
  $fn$;

  -- The collections the current member reads: every row, or only their own (all_rows false). One evaluation per query.
  CREATE OR REPLACE FUNCTION app.app_readable()
  RETURNS TABLE(app_id uuid, collection text, all_rows boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT c.app_id, c.key, c.sees='everyone' OR (c.sees='author_and_editors' AND r.role IN ('owner','edit'))
      FROM app.app_roles() r JOIN app.app_collections c
        ON c.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND c.app_id=r.app_id
  $fn$;

  CREATE OR REPLACE FUNCTION app.app_can_write(p_app uuid, p_collection text, p_author uuid, p_new boolean)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT coalesce((
      SELECT CASE
        WHEN p_new THEN p_author=app.mini_app_actor() AND c.active AND (c.adds='everyone' OR r.role IN ('owner','edit'))
        -- Whoever cannot see a row cannot change it either.
        WHEN NOT (c.sees='everyone' OR p_author=app.mini_app_actor()
                  OR (c.sees='author_and_editors' AND r.role IN ('owner','edit'))) THEN false
        ELSE CASE c.changes
          WHEN 'everyone' THEN true
          WHEN 'author' THEN p_author=app.mini_app_actor()
          WHEN 'editors' THEN r.role IN ('owner','edit')
          ELSE p_author=app.mini_app_actor() OR r.role IN ('owner','edit') END
      END
      FROM app.app_collections c JOIN app.apps a ON a.organization_id=c.organization_id AND a.id=c.app_id
      CROSS JOIN LATERAL (SELECT app.app_role(p_app) AS role) r
      WHERE c.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND c.app_id=p_app
        AND c.key=p_collection AND a.archived_at IS NULL AND r.role IN ('owner','edit','use')
    ), false)
  $fn$;

  -- Everybody who has the app, with their strongest right. Only for somebody who has it, or an administrator.
  CREATE OR REPLACE FUNCTION app.app_people(p_app uuid)
  RETURNS TABLE(user_id uuid, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    WITH a AS (SELECT x.organization_id org, x.owner_id FROM app.apps x
                WHERE x.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND x.id=p_app
                  AND (app.app_role(p_app) IS NOT NULL OR app.mini_app_actor(true) IS NOT NULL)),
    s AS (SELECT s.target_kind, s.target_id, CASE s.role WHEN 'edit' THEN 3 WHEN 'use' THEN 2 ELSE 1 END r
            FROM a JOIN app.app_shares s ON s.organization_id=a.org AND s.app_id=p_app),
    has AS (
      SELECT a.owner_id uid, 4 r FROM a
      UNION ALL SELECT s.target_id, s.r FROM s WHERE s.target_kind='person'
      UNION ALL SELECT m.user_id, s.r FROM a CROSS JOIN s
        JOIN app.org_units u ON u.organization_id=a.org AND s.target_id=ANY(u.path) AND u.kind<>'project'
        JOIN app.unit_memberships m ON m.organization_id=a.org AND m.unit_id=u.id WHERE s.target_kind='team'
      UNION ALL SELECT o.user_id, s.r FROM a CROSS JOIN s JOIN app.org_members o ON o.organization_id=a.org
        WHERE s.target_kind='organization')
    SELECT o.user_id, CASE max(has.r) WHEN 4 THEN 'owner' WHEN 3 THEN 'edit' WHEN 2 THEN 'use' ELSE 'view' END
      FROM a CROSS JOIN has JOIN app.org_members o
        ON o.organization_id=a.org AND o.user_id=has.uid AND o.deactivated_at IS NULL
     GROUP BY o.user_id
  $fn$;

  -- Files a row no longer names, whoever added them. They wait a day for the sweeper.
  CREATE OR REPLACE FUNCTION app.loosen_app_files(p_row uuid, p_keep uuid[])
  RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    UPDATE app.app_files f SET row_id=NULL FROM app.app_rows r
     WHERE r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND r.id=p_row
       AND f.organization_id=r.organization_id AND f.app_id=r.app_id AND f.row_id=r.id AND f.id<>ALL(p_keep)
       AND app.app_can_write(r.app_id,r.collection,r.author_id,false)
  $fn$;

  -- An upload that did not arrive gives its place back, to whoever sent it.
  CREATE OR REPLACE FUNCTION app.drop_app_upload(p_file uuid)
  RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    DELETE FROM app.app_files f WHERE f.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND f.id=p_file AND f.uploader_id=app.mini_app_actor() AND f.ready_at IS NULL AND f.row_id IS NULL
  $fn$;

  -- A new owner is somebody who has the app already. The guard below decides who may give it.
  CREATE OR REPLACE FUNCTION app.transfer_app(p_app uuid, p_to uuid)
  RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; old uuid;
  BEGIN
    SELECT a.owner_id INTO old FROM app.apps a WHERE a.organization_id=org AND a.id=p_app AND a.archived_at IS NULL FOR UPDATE;
    IF old IS NULL OR old=p_to THEN RAISE EXCEPTION 'app_transfer' USING ERRCODE='42501'; END IF;
    UPDATE app.apps a SET owner_id=p_to,updated_at=now() WHERE a.organization_id=org AND a.id=p_app;
    DELETE FROM app.app_shares s WHERE s.organization_id=org AND s.app_id=p_app AND s.target_kind='person' AND s.target_id=p_to;
    INSERT INTO app.app_shares(organization_id,app_id,target_kind,target_id,role,granted_by)
      SELECT org,p_app,'person',old,'edit',p_to FROM app.org_members o
       WHERE o.organization_id=org AND o.user_id=old AND o.deactivated_at IS NULL
      ON CONFLICT (organization_id,app_id,target_kind,target_id) DO UPDATE SET role='edit';
  END
  $fn$;

  -- Anyone who opens the app may report what broke, about the version everyone has now.
  CREATE OR REPLACE FUNCTION app.report_app_problem(p_app uuid, p_version uuid, p_message text, p_line integer)
  RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    UPDATE app.apps a SET problems=(
        SELECT coalesce(jsonb_agg(x.item ORDER BY x.at),'[]'::jsonb) FROM (
          SELECT jsonb_build_object('message',left(p_message,500),'line',p_line) AS item, 0 AS at
          UNION ALL
          SELECT e.value, e.ordinality FROM jsonb_array_elements(a.problems) WITH ORDINALITY e
            WHERE e.value->>'message'<>left(p_message,500) AND e.ordinality<10) x)
      WHERE a.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid AND a.id=p_app
        AND a.version_id=p_version AND app.app_role(p_app) IS NOT NULL
  $fn$;

  FOR fn IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='app' AND p.proname IN ('app_roles','app_role','app_readable','app_can_write','report_app_problem','app_people','transfer_app','loosen_app_files','drop_app_upload')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO ocw_app',fn);
  END LOOP;

  FOR spec IN SELECT * FROM (VALUES
    -- An administrator sees that an app exists. The API gives them its name, owner and reach only.
    ('apps','read','SELECT','owner_id=app.mini_app_actor() OR id IN (SELECT app_id FROM app.app_roles()) OR app.mini_app_actor(true) IS NOT NULL',NULL),
    ('apps','add','INSERT',NULL,'owner_id=app.mini_app_actor() AND archived_at IS NULL'),
    ('apps','change','UPDATE','app.app_role(id) IN (''owner'',''edit'')','app.app_role(id) IN (''owner'',''edit'')'),
    ('app_versions','read','SELECT','app_id IN (SELECT app_id FROM app.app_roles())',NULL),
    ('app_versions','add','INSERT',NULL,'author_id=app.mini_app_actor() AND app.app_role(app_id) IN (''owner'',''edit'')'),
    ('app_collections','read','SELECT','app_id IN (SELECT app_id FROM app.app_roles())',NULL),
    ('app_collections','add','INSERT',NULL,'app.app_role(app_id) IN (''owner'',''edit'')'),
    ('app_collections','change','UPDATE','app.app_role(app_id) IN (''owner'',''edit'')','app.app_role(app_id) IN (''owner'',''edit'')'),
    ('app_shares','read','SELECT','app_id IN (SELECT app_id FROM app.app_roles()) OR app.mini_app_actor(true) IS NOT NULL',NULL),
    -- Only the owner shares, with people and with teams they belong to. The company needs an administrator, who cannot
    -- give an app nobody asked about, to themselves or to anyone.
    ('app_shares','add','INSERT',NULL,'granted_by=app.mini_app_actor() AND ((app.app_role(app_id)=''owner'' AND (target_kind=''person'' OR (target_kind=''team'' AND EXISTS (SELECT FROM app.unit_memberships m JOIN app.org_units u ON u.id=m.unit_id AND u.kind<>''project'' WHERE m.unit_id=target_id AND m.user_id=app.mini_app_actor())))) OR (target_kind=''organization'' AND app.mini_app_actor(true) IS NOT NULL AND (app.app_role(app_id)=''owner'' OR EXISTS (SELECT FROM app.app_share_requests q JOIN app.apps a ON a.id=q.app_id AND a.owner_id=q.requested_by WHERE q.app_id=app_shares.app_id AND q.target_kind=''organization'' AND q.role=app_shares.role AND q.agent_id IS NULL AND q.approval_id IS NOT NULL AND q.closed_at IS NULL))))'),
    ('app_shares','remove','DELETE','app.app_role(app_id)=''owner'' OR app.mini_app_actor(true) IS NOT NULL',NULL),
    ('app_rows','read','SELECT','(app_id,collection) IN (SELECT app_id,collection FROM app.app_readable() WHERE all_rows) OR (author_id=app.mini_app_actor() AND (app_id,collection) IN (SELECT app_id,collection FROM app.app_readable()))',NULL),
    ('app_rows','add','INSERT',NULL,'version=1 AND deleted_at IS NULL AND updated_by=author_id AND app.app_can_write(app_id,collection,author_id,true)'),
    ('app_rows','change','UPDATE','app.app_can_write(app_id,collection,author_id,false)','updated_by=app.mini_app_actor() AND app.app_can_write(app_id,collection,author_id,false)'),
    ('app_usage','read','SELECT','app_id IN (SELECT app_id FROM app.app_roles())',NULL),
    ('app_share_requests','read','SELECT','requested_by=app.mini_app_actor() OR (agent_id IS NULL AND app.mini_app_actor(true) IS NOT NULL)',NULL),
    ('app_share_requests','add','INSERT',NULL,'requested_by=app.mini_app_actor() AND approval_id IS NULL AND closed_at IS NULL AND app.app_role(app_id)=''owner'''),
    ('app_share_requests','change','UPDATE','requested_by=app.mini_app_actor() OR (agent_id IS NULL AND app.mini_app_actor(true) IS NOT NULL)','requested_by=app.mini_app_actor() OR (agent_id IS NULL AND app.mini_app_actor(true) IS NOT NULL)'),
    -- The row's own policies decide who reads its files.
    ('app_files','read','SELECT','(row_id IS NULL AND uploader_id=app.mini_app_actor() AND app_id IN (SELECT app_id FROM app.app_roles())) OR EXISTS (SELECT FROM app.app_rows r WHERE r.app_id=app_files.app_id AND r.id=app_files.row_id)',NULL),
    ('app_files','add','INSERT',NULL,'uploader_id=app.mini_app_actor() AND row_id IS NULL AND ready_at IS NULL AND app.app_role(app_id) IN (''owner'',''edit'',''use'')'),
    ('app_files','change','UPDATE','row_id IS NULL AND uploader_id=app.mini_app_actor()','row_id IS NULL OR EXISTS (SELECT FROM app.app_rows r WHERE r.app_id=app_files.app_id AND r.id=app_files.row_id AND (app.app_can_write(r.app_id,r.collection,r.author_id,false) OR (r.author_id=app.mini_app_actor() AND r.version=1)))')
  ) AS p(tbl,name,command,using_sql,check_sql)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON app.%I','made_app_'||spec.name,spec.tbl);
    EXECUTE format('CREATE POLICY %I ON app.%I AS RESTRICTIVE FOR %s%s%s','made_app_'||spec.name,spec.tbl,spec.command,
      coalesce(' USING ('||spec.using_sql||')',''),coalesce(' WITH CHECK ('||spec.check_sql||')',''));
  END LOOP;

  -- Limits, numbering and identity hold whatever the caller sends.
  CREATE OR REPLACE FUNCTION app.made_app_guard()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE last integer; stranger boolean;
  BEGIN
    IF TG_TABLE_NAME='apps' THEN
      IF TG_OP='INSERT' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('made-apps:'||NEW.organization_id,0));
        IF (SELECT count(*) FROM app.apps a WHERE a.organization_id=NEW.organization_id AND a.archived_at IS NULL)>=1000 THEN
          RAISE EXCEPTION 'app_limit' USING ERRCODE='23514',CONSTRAINT='app_limit_apps';
        END IF;
      ELSE
        IF (NEW.id,NEW.organization_id,NEW.created_at) IS DISTINCT FROM (OLD.id,OLD.organization_id,OLD.created_at) THEN
          RAISE EXCEPTION 'app_identity' USING ERRCODE='23514';
        END IF;
        IF NEW.owner_id<>OLD.owner_id THEN
          -- Given by its owner, or by an administrator once the owner has left, to somebody who has it already.
          IF NOT (OLD.owner_id IS NOT DISTINCT FROM app.mini_app_actor()
               OR (app.mini_app_actor(true) IS NOT NULL AND EXISTS (SELECT FROM app.org_members o
                     WHERE o.organization_id=OLD.organization_id AND o.user_id=OLD.owner_id AND o.deactivated_at IS NOT NULL)))
             OR NOT EXISTS (SELECT FROM app.app_people(OLD.id) p WHERE p.user_id=NEW.owner_id) THEN
            RAISE EXCEPTION 'app_owner_only' USING ERRCODE='42501';
          END IF;
          -- To the new owner's agent, all of it was written by somebody else.
          NEW.outside_source:=true; NEW.outside_data:=true;
        END IF;
        IF NEW.archived_at IS DISTINCT FROM OLD.archived_at AND session_user='ocw_app'
           AND NEW.owner_id IS DISTINCT FROM app.mini_app_actor() THEN
          RAISE EXCEPTION 'app_owner_only' USING ERRCODE='42501';
        END IF;
        IF NEW.version_id IS DISTINCT FROM OLD.version_id AND NOT EXISTS (SELECT FROM app.app_versions v
             WHERE v.organization_id=NEW.organization_id AND v.app_id=NEW.id AND v.id=NEW.version_id) THEN
          RAISE EXCEPTION 'app_version' USING ERRCODE='23514';
        END IF;
        -- Where the app's words come from is remembered for the agents that read them, and never forgotten.
        stranger:=app.mini_app_actor() IS DISTINCT FROM NEW.owner_id;
        NEW.outside_source:=OLD.outside_source OR NEW.outside_source OR (stranger AND
          (NEW.name,NEW.icon,NEW.description,NEW.version_id) IS DISTINCT FROM (OLD.name,OLD.icon,OLD.description,OLD.version_id));
        NEW.outside_data:=OLD.outside_data OR NEW.outside_data OR (stranger AND NEW.problems IS DISTINCT FROM OLD.problems);
      END IF;
    ELSIF TG_TABLE_NAME='app_versions' THEN
      PERFORM 1 FROM app.apps a WHERE a.organization_id=NEW.organization_id AND a.id=NEW.app_id FOR UPDATE;
      SELECT coalesce(max(v.number),0) INTO last FROM app.app_versions v
        WHERE v.organization_id=NEW.organization_id AND v.app_id=NEW.app_id;
      NEW.number:=last+1;
      DELETE FROM app.app_versions v WHERE v.organization_id=NEW.organization_id AND v.app_id=NEW.app_id
        AND v.number<=last-199
        -- The last one of each author stays: who wrote in it is never forgotten (app-services/use.ts).
        AND EXISTS(SELECT FROM app.app_versions n WHERE n.organization_id=v.organization_id AND n.app_id=v.app_id
          AND n.author_id=v.author_id AND n.number>v.number);
    ELSIF TG_TABLE_NAME='app_collections' THEN
      IF (NEW.app_id,NEW.organization_id,NEW.key) IS DISTINCT FROM (OLD.app_id,OLD.organization_id,OLD.key) THEN
        RAISE EXCEPTION 'app_identity' USING ERRCODE='23514';
      END IF;
      -- What somebody wrote for fewer readers is never opened to more.
      IF (CASE NEW.sees WHEN 'author' THEN 0 WHEN 'author_and_editors' THEN 1 ELSE 2 END)
         > (CASE OLD.sees WHEN 'author' THEN 0 WHEN 'author_and_editors' THEN 1 ELSE 2 END) THEN
        RAISE EXCEPTION 'app_private_collection' USING ERRCODE='23514',CONSTRAINT='app_private_collection';
      END IF;
    ELSIF TG_TABLE_NAME='app_share_requests' THEN
      IF (to_jsonb(NEW)-'approval_id'-'closed_at') IS DISTINCT FROM (to_jsonb(OLD)-'approval_id'-'closed_at')
         OR (OLD.approval_id IS NOT NULL AND NEW.approval_id IS DISTINCT FROM OLD.approval_id)
         OR (OLD.closed_at IS NOT NULL AND NEW.closed_at IS DISTINCT FROM OLD.closed_at) THEN
        RAISE EXCEPTION 'app_identity' USING ERRCODE='23514';
      END IF;
    ELSIF TG_TABLE_NAME='app_files' THEN
      IF (NEW.id,NEW.organization_id,NEW.app_id,NEW.uploader_id,NEW.name,NEW.size,NEW.created_at) IS DISTINCT FROM
         (OLD.id,OLD.organization_id,OLD.app_id,OLD.uploader_id,OLD.name,OLD.size,OLD.created_at)
         OR (OLD.ready_at IS NOT NULL AND (NEW.ready_at,NEW.type,NEW.sha256,NEW.image,NEW.width,NEW.height) IS DISTINCT FROM
             (OLD.ready_at,OLD.type,OLD.sha256,OLD.image,OLD.width,OLD.height))
         -- From nowhere to a row, or from its row to nowhere. Never from one row to another.
         OR (OLD.row_id IS NOT NULL AND NEW.row_id IS NOT NULL AND NEW.row_id<>OLD.row_id) THEN
        RAISE EXCEPTION 'app_identity' USING ERRCODE='23514';
      END IF;
      NEW.loose_at:=CASE WHEN NEW.row_id IS NOT NULL THEN NULL WHEN OLD.row_id IS NOT NULL THEN now() ELSE OLD.loose_at END;
    ELSIF TG_TABLE_NAME='app_rows' THEN
      IF TG_OP='UPDATE' THEN
        IF (NEW.id,NEW.organization_id,NEW.app_id,NEW.collection,NEW.author_id,NEW.agent_id,NEW.created_at) IS DISTINCT FROM
           (OLD.id,OLD.organization_id,OLD.app_id,OLD.collection,OLD.author_id,OLD.agent_id,OLD.created_at)
           OR NEW.version<>OLD.version+1 THEN
          RAISE EXCEPTION 'app_identity' USING ERRCODE='23514';
        END IF;
      END IF;
      NEW.bytes:=octet_length(NEW."values"::text);
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.made_app_guard() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER made_app_guard BEFORE INSERT OR UPDATE ON app.apps FOR EACH ROW EXECUTE FUNCTION app.made_app_guard();
  CREATE OR REPLACE TRIGGER made_app_guard BEFORE INSERT ON app.app_versions FOR EACH ROW EXECUTE FUNCTION app.made_app_guard();
  CREATE OR REPLACE TRIGGER made_app_guard BEFORE UPDATE ON app.app_collections FOR EACH ROW EXECUTE FUNCTION app.made_app_guard();
  CREATE OR REPLACE TRIGGER made_app_guard BEFORE INSERT OR UPDATE ON app.app_rows FOR EACH ROW EXECUTE FUNCTION app.made_app_guard();
  CREATE OR REPLACE TRIGGER made_app_guard BEFORE UPDATE ON app.app_files FOR EACH ROW EXECUTE FUNCTION app.made_app_guard();
  CREATE OR REPLACE TRIGGER made_app_guard BEFORE UPDATE ON app.app_share_requests FOR EACH ROW EXECUTE FUNCTION app.made_app_guard();

  -- Live rows and all stored bytes. The locked counter row makes two last places impossible.
  CREATE OR REPLACE FUNCTION app.made_app_count()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  DECLARE item app.app_rows%ROWTYPE; row_delta integer:=0; byte_delta bigint:=0;
  BEGIN
    IF TG_TABLE_NAME='apps' THEN
      INSERT INTO app.app_usage(organization_id,app_id) VALUES(NEW.organization_id,NEW.id);
      RETURN NULL;
    END IF;
    IF TG_TABLE_NAME='app_files' THEN
      IF TG_OP='INSERT' THEN
        UPDATE app.app_usage u SET file_bytes=u.file_bytes+NEW.size WHERE u.organization_id=NEW.organization_id AND u.app_id=NEW.app_id;
      ELSE
        UPDATE app.app_usage u SET file_bytes=greatest(0,u.file_bytes-OLD.size)
          WHERE u.organization_id=OLD.organization_id AND u.app_id=OLD.app_id;
      END IF;
      RETURN NULL;
    END IF;
    IF TG_OP<>'INSERT' THEN
      item:=OLD; byte_delta:=-OLD.bytes; row_delta:=-(OLD.deleted_at IS NULL)::int;
    END IF;
    IF TG_OP<>'DELETE' THEN
      item:=NEW; byte_delta:=byte_delta+NEW.bytes; row_delta:=row_delta+(NEW.deleted_at IS NULL)::int;
    END IF;
    UPDATE app.app_usage u SET rows=u.rows+row_delta,bytes=greatest(0,u.bytes+byte_delta)
      WHERE u.organization_id=item.organization_id AND u.app_id=item.app_id;
    IF TG_OP<>'DELETE' THEN
      UPDATE app.apps a SET outside_data=true WHERE a.organization_id=NEW.organization_id AND a.id=NEW.app_id
        AND NOT a.outside_data AND (NEW.author_id<>a.owner_id OR NEW.updated_by<>a.owner_id);
    END IF;
    RETURN NULL;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.made_app_count() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER made_app_count AFTER INSERT ON app.apps FOR EACH ROW EXECUTE FUNCTION app.made_app_count();
  CREATE OR REPLACE TRIGGER made_app_count AFTER INSERT OR UPDATE OR DELETE ON app.app_rows FOR EACH ROW EXECUTE FUNCTION app.made_app_count();
  CREATE OR REPLACE TRIGGER made_app_count AFTER INSERT OR DELETE ON app.app_files FOR EACH ROW EXECUTE FUNCTION app.made_app_count();

  -- What nobody can bring back any more. Files go first, and only once their bytes are gone (apps/sweeper.ts).
  CREATE OR REPLACE FUNCTION app.due_app_files(p_limit integer)
  RETURNS TABLE(organization_id uuid, app_id uuid, id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT f.organization_id,f.app_id,f.id FROM app.app_files f JOIN app.apps a ON a.organization_id=f.organization_id AND a.id=f.app_id
      LEFT JOIN app.app_rows r ON r.id=f.row_id
     WHERE f.loose_at<now()-interval '24 hours' OR r.deleted_at<now()-interval '31 days' OR a.archived_at<now()-interval '31 days'
     ORDER BY f.id LIMIT least(greatest(p_limit,1),500)
  $fn$;
  CREATE OR REPLACE FUNCTION app.purge_apps(p_files uuid[])
  RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    DELETE FROM app.app_files f USING app.apps a WHERE f.id=ANY(p_files) AND a.organization_id=f.organization_id AND a.id=f.app_id
      AND (f.loose_at<now()-interval '24 hours' OR a.archived_at<now()-interval '31 days'
           OR EXISTS (SELECT FROM app.app_rows r WHERE r.id=f.row_id AND r.deleted_at<now()-interval '31 days'));
    DELETE FROM app.app_rows r WHERE r.id IN (SELECT x.id FROM app.app_rows x WHERE x.deleted_at<now()-interval '31 days'
      AND NOT EXISTS (SELECT FROM app.app_files f WHERE f.organization_id=x.organization_id AND f.app_id=x.app_id AND f.row_id=x.id) LIMIT 2000);
    DELETE FROM app.apps a WHERE a.id IN (SELECT x.id FROM app.apps x WHERE x.archived_at<now()-interval '31 days'
      AND NOT EXISTS (SELECT FROM app.app_files f WHERE f.organization_id=x.organization_id AND f.app_id=x.id) LIMIT 20);
  $fn$;
  REVOKE ALL ON FUNCTION app.due_app_files(integer), app.purge_apps(uuid[]) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.due_app_files(integer), app.purge_apps(uuid[]) TO ocw_app;
END
$made_apps$;

-- The night review of a mini app (ADR-0186): the reviewer's own work, and what is said about it beside each row.
DO $app_review$
BEGIN
  -- An older schema replays this file in the upgrade tests.
  IF to_regclass('app.app_work_rows') IS NULL THEN RETURN; END IF;
  REVOKE DELETE, TRUNCATE ON app.app_work, app.app_work_rows FROM ocw_app;

  DROP POLICY IF EXISTS app_work_owner ON app.app_work;
  CREATE POLICY app_work_owner ON app.app_work AS RESTRICTIVE FOR ALL
    USING (user_id=app.mini_app_actor()) WITH CHECK (user_id=app.mini_app_actor());

  -- Whoever reads a row reads what is being done about it: the row's own policies decide.
  DROP POLICY IF EXISTS app_work_rows_read ON app.app_work_rows;
  CREATE POLICY app_work_rows_read ON app.app_work_rows AS RESTRICTIVE FOR SELECT
    USING (EXISTS (SELECT FROM app.app_rows r WHERE r.id=app_work_rows.row_id AND r.app_id=app_work_rows.app_id));
  -- Written for the person whose work it is, who must be able to change the app to begin with. They may close what they
  -- began after losing that right.
  DROP POLICY IF EXISTS app_work_rows_add ON app.app_work_rows;
  CREATE POLICY app_work_rows_add ON app.app_work_rows AS RESTRICTIVE FOR INSERT
    WITH CHECK (app.app_role(app_id) IN ('owner','edit')
      AND EXISTS (SELECT FROM app.app_work w WHERE w.id=app_work_rows.work_id AND w.app_id=app_work_rows.app_id)
      AND EXISTS (SELECT FROM app.app_rows r WHERE r.id=app_work_rows.row_id AND r.app_id=app_work_rows.app_id AND r.collection=app_work_rows.collection));
  DROP POLICY IF EXISTS app_work_rows_change ON app.app_work_rows;
  CREATE POLICY app_work_rows_change ON app.app_work_rows AS RESTRICTIVE FOR UPDATE
    USING (app.app_role(app_id) IN ('owner','edit') OR EXISTS (SELECT FROM app.app_work w WHERE w.id=app_work_rows.work_id))
    WITH CHECK (EXISTS (SELECT FROM app.app_work w WHERE w.id=app_work_rows.work_id AND w.app_id=app_work_rows.app_id));

  -- Whose reviews have something to do now. Ids only; every step is taken as that person, and decided again.
  CREATE OR REPLACE FUNCTION app.due_app_work(p_limit integer)
  RETURNS TABLE(organization_id uuid, user_id uuid, app_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
    SELECT w.organization_id,w.user_id,w.app_id FROM app.app_work w
      LEFT JOIN app.automations a ON a.id=w.automation_id
      LEFT JOIN app.projects p ON p.id=w.project_id
      LEFT JOIN app.devices d ON d.id=p.device_id
      LEFT JOIN app.work_sessions s ON s.id=w.session_id
      LEFT JOIN app.approval_requests q ON q.id=w.approval_id
     WHERE nullif(current_setting('app.organization_id',true),'') IS NULL
       AND nullif(current_setting('app.user_id',true),'') IS NULL
       AND (w.state='running'
         OR (w.state='told' AND (q.id IS NULL OR q.status IN ('denied','applied','failed') OR (q.status='pending' AND q.expires_at<=now())))
         OR (w.state='started' AND (s.id IS NULL OR s.settled_at IS NOT NULL OR s.status='archived'))
         OR (w.state='done' AND w.kind='item' AND s.id IS NOT NULL AND s.settled_at IS NULL AND s.status<>'archived')
         -- Its review ended: what was not told yet is dropped. A paused one waits.
         OR (w.state IN ('queued','ready') AND (a.id IS NULL OR a.ended_at IS NOT NULL OR p.id IS NULL OR p.removed_at IS NOT NULL))
         -- 'next_night' waits for the next run; any other trouble is tried again after a while.
         OR (a.status='active' AND (
           (w.state='queued' AND d.status='online' AND (w.reason IS NULL OR w.reason='device_offline'
             OR (w.reason<>'next_night' AND w.updated_at<now()-interval '15 minutes')))
           OR (w.kind='sort' AND w.state<>'dropped' AND w.told_at IS NULL AND w.tell_at<=now())
           OR (w.state='ready' AND (w.reason IS NULL OR d.status='online') AND (SELECT n.told_at IS NOT NULL FROM app.app_work n
                 WHERE n.organization_id=w.organization_id AND n.app_id=w.app_id AND n.user_id=w.user_id AND n.kind='sort'
                 ORDER BY n.created_at DESC LIMIT 1)))))
     GROUP BY 1,2,3 ORDER BY min(w.updated_at) LIMIT least(greatest(p_limit,1),1000)
  $fn$;
  REVOKE ALL ON FUNCTION app.due_app_work(integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.due_app_work(integer) TO ocw_app;
END
$app_review$;

-- What a person lets a mini app do with their connected accounts (ADR-0186). Nobody else sees it, the app's owner included.
DO $app_services$
BEGIN
  IF to_regclass('app.app_service_grants') IS NULL THEN RETURN; END IF;
  REVOKE TRUNCATE ON app.app_service_grants FROM ocw_app;
  DROP POLICY IF EXISTS app_service_grants_owner ON app.app_service_grants;
  CREATE POLICY app_service_grants_owner ON app.app_service_grants AS RESTRICTIVE FOR ALL
    USING (user_id=app.mini_app_actor())
    WITH CHECK (user_id=app.mini_app_actor() AND app.app_role(app_id) IS NOT NULL);
END
$app_services$;

-- ADR-0178: prompts waiting for usage or a fresh credential. Last, and guarded like the blocks above: upgrade tests
-- install parts of this file on schemas without `work_prompts.pause`. The function discovers tenant IDs only. The
-- account, the author's rights and the session are decided again by an ordinary dispatch inside the tenant lock.
DO $work_pause$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid=to_regclass('app.work_prompts') AND attname='pause' AND NOT attisdropped
  ) THEN RETURN; END IF;
  GRANT UPDATE (pause) ON app.work_prompts TO ocw_app;
  CREATE OR REPLACE FUNCTION app.due_work_pause_orgs(p_after uuid)
  RETURNS TABLE (organization_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT DISTINCT p.organization_id FROM app.work_prompts p
      WHERE p.status='queued' AND p.pause IS NOT NULL
        AND (p_after IS NULL OR p.organization_id>p_after)
        AND coalesce((p.pause->>'retryAt')::timestamptz,'-infinity')<=now()
      ORDER BY p.organization_id LIMIT 100
  $fn$;
  REVOKE ALL ON FUNCTION app.due_work_pause_orgs(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.due_work_pause_orgs(uuid) TO ocw_app;
END
$work_pause$;

-- ADR-0187: the organizations with something to check (a provider that is on, or a Claude account in the pool) whose
-- list was not read well in the last 20 hours. Ids only, like the listers above; the job decides everything again inside
-- its organization's transaction. Guarded like the blocks above: upgrade tests install this file on older schemas.
DO $model_checks$
BEGIN
  IF to_regclass('app.provider_model_lists') IS NULL THEN RETURN; END IF;
  CREATE OR REPLACE FUNCTION app.due_model_checks(p_limit integer, p_now timestamptz)
  RETURNS TABLE (organization_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT DISTINCT s.organization_id FROM (
      SELECT p.organization_id, p.provider FROM app.model_providers p
      WHERE p.enabled AND p.provider IN ('anthropic','openai','openrouter','openai-codex')
      UNION
      SELECT a.organization_id, 'anthropic' FROM app.account_pool_accounts a
      WHERE a.kind = 'token' AND a.enabled AND a.removed_at IS NULL
    ) s
    LEFT JOIN app.provider_model_lists l ON l.organization_id = s.organization_id AND l.provider = s.provider
    WHERE l.last_ok_at IS NULL OR l.last_ok_at < coalesce(p_now, now()) - interval '20 hours'
    ORDER BY s.organization_id
    LIMIT least(greatest(p_limit, 1), 1000)
  $fn$;
  REVOKE ALL ON FUNCTION app.due_model_checks(integer, timestamptz) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.due_model_checks(integer, timestamptz) TO ocw_app;
END
$model_checks$;

-- ADR-0198: the clock of a Pulse like a person. It has its own claim, not a branch of app.background_due: everybody in a
-- company has a look every few minutes and would fill that page of 200. Only the dispatcher, before any tenant, may
-- call the first two; they answer ids. The job enters the tenant again and decides everything as the person.
DO $human_pulse$
BEGIN
  IF to_regclass('app.pulse_people') IS NULL THEN RETURN; END IF;
  REVOKE DELETE, TRUNCATE ON app.pulse_people FROM ocw_app;
  REVOKE TRUNCATE ON app.pulse_wakes, app.pulse_told, app.pulse_matters FROM ocw_app;

  -- Claims due looks and moves them on in one statement: a second tick or replica finds nothing, and a crash after this
  -- costs one look. The spread keeps a company that starts together from staying together.
  CREATE OR REPLACE FUNCTION app.claim_pulse_looks(p_limit integer, p_now timestamptz)
  RETURNS TABLE (organization_id uuid, id uuid)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    WITH due AS (
      SELECT p.id FROM app.pulse_people p
      JOIN app.bot_policies b ON b.organization_id = p.organization_id AND b.pulse_enabled
      JOIN app.org_members m ON m.organization_id = p.organization_id AND m.user_id = p.user_id AND m.deactivated_at IS NULL
      JOIN app.agents a ON a.organization_id = p.organization_id AND a.id = p.agent_id AND a.deleted_at IS NULL
        AND a.status <> 'disabled'
      WHERE p.look_at <= p_now
        AND nullif(current_setting('app.organization_id', true), '') IS NULL
        AND nullif(current_setting('app.user_id', true), '') IS NULL
      ORDER BY p.look_at, p.id
      LIMIT least(greatest(p_limit, 1), 1000)
      FOR UPDATE OF p SKIP LOCKED
    )
    UPDATE app.pulse_people p
    SET look_at = p_now + interval '10 minutes' + random() * interval '3 minutes'
    FROM due WHERE p.id = due.id
    RETURNING p.organization_id, p.id
  $fn$;
  REVOKE ALL ON FUNCTION app.claim_pulse_looks(integer, timestamptz) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.claim_pulse_looks(integer, timestamptz) TO ocw_app;

  -- Who to sign up, or to move to another agent because theirs is gone: the oldest ready personal agent whose interview
  -- is not going on, never the HR one, of an active member whose time zone is known. Somebody who said no is not listed.
  CREATE OR REPLACE FUNCTION app.pulse_candidates(p_limit integer)
  RETURNS TABLE (organization_id uuid, user_id uuid, agent_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT m.organization_id, m.user_id, pick.id
    FROM app.bot_policies b
    JOIN app.org_members m ON m.organization_id = b.organization_id AND m.deactivated_at IS NULL
    JOIN app.person_preferences z ON z.organization_id = m.organization_id AND z.user_id = m.user_id
      AND z.time_zone IS NOT NULL
    CROSS JOIN LATERAL (
      SELECT a.id FROM app.agents a
      WHERE a.organization_id = m.organization_id AND a.owner_user_id = m.user_id AND a.scope = 'personal'
        AND a.status = 'ready' AND a.deleted_at IS NULL
        AND NOT EXISTS (SELECT FROM app.hr_settings h WHERE h.organization_id = a.organization_id AND h.agent_id = a.id)
        AND NOT EXISTS (SELECT FROM app.agent_onboarding o WHERE o.organization_id = a.organization_id
                         AND o.agent_id = a.id AND o.owner_user_id = m.user_id AND o.status = 'running')
      ORDER BY a.created_at, a.id LIMIT 1
    ) pick
    WHERE b.pulse_enabled
      AND nullif(current_setting('app.organization_id', true), '') IS NULL
      AND nullif(current_setting('app.user_id', true), '') IS NULL
      AND NOT EXISTS (
        SELECT FROM app.pulse_people p
        LEFT JOIN app.agents a ON a.organization_id = p.organization_id AND a.id = p.agent_id
          AND a.deleted_at IS NULL AND a.status <> 'disabled'
        WHERE p.organization_id = m.organization_id AND p.user_id = m.user_id AND (p.state = 'off' OR a.id IS NOT NULL))
    ORDER BY m.created_at, m.user_id
    LIMIT least(greatest(p_limit, 1), 1000)
  $fn$;
  REVOKE ALL ON FUNCTION app.pulse_candidates(integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.pulse_candidates(integer) TO ocw_app;

  -- Like app.background_actor: whose Pulse one id is, inside its tenant and before any person.
  CREATE OR REPLACE FUNCTION app.pulse_actor(p_id uuid)
  RETURNS TABLE (user_id uuid, agent_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT p.user_id, p.agent_id FROM app.pulse_people p
    JOIN app.org_members m ON m.organization_id = p.organization_id AND m.user_id = p.user_id AND m.deactivated_at IS NULL
    JOIN app.agents a ON a.organization_id = p.organization_id AND a.id = p.agent_id AND a.deleted_at IS NULL
      AND a.status <> 'disabled'
    WHERE p.id = p_id AND p.state <> 'off'
      AND p.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
      AND nullif(current_setting('app.user_id', true), '') IS NULL
  $fn$;
  REVOKE ALL ON FUNCTION app.pulse_actor(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.pulse_actor(uuid) TO ocw_app;
END
$human_pulse$;
