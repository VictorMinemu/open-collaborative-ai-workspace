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

-- Per-member connector connections (Phase 07.4, D-01; WINDOWS #170): a member's connection (the id of its sealed
-- credential, issuer, scopes, account label) is its owner's alone, as a personal key is. Same RESTRICTIVE shape, ANDed
-- with tenant_isolation, on the row's own `user_id`: an admin of the same organization, a session without a user and
-- any other member read 0 rows and cannot write one. FK cascades (a deleted connector) are not subject to it.
DROP POLICY IF EXISTS personal_owner_only ON app.connector_connections;
CREATE POLICY personal_owner_only ON app.connector_connections AS RESTRICTIVE FOR ALL
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- The `mcp.manage` path over every member's connection (WINDOWS #186): the admin's member count (UI-SPEC R4) and the
-- clearing on a mode switch or a delete (07.4-06) must still see and remove every member's row. SECURITY DEFINER as
-- ocw_migrator (BYPASSRLS), fixed search_path, scoped to the CALLER's organization (`app.organization_id` of the tenant
-- transaction, never an argument): the count returns numbers only, the clearing deletes and returns only the ids of the
-- sealed secrets the API then removes (they open only with each member's AAD). No function returns a credential, an
-- issuer, a scope or a user id. The API calls them only from the `mcp.manage` routes (`mcp/service.ts`).
CREATE OR REPLACE FUNCTION app.connector_connection_counts(p_server_id uuid DEFAULT NULL)
RETURNS TABLE (server_id uuid, connections integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT c.server_id, count(*)::int FROM app.connector_connections c
  WHERE c.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND (p_server_id IS NULL OR c.server_id = p_server_id)
  GROUP BY c.server_id
$fn$;
CREATE OR REPLACE FUNCTION app.clear_connector_connections(p_server_id uuid)
RETURNS TABLE (secret_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DELETE FROM app.connector_connections c
  WHERE c.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND c.server_id = p_server_id
  RETURNING c.secret_id
$fn$;
REVOKE ALL ON FUNCTION app.connector_connection_counts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.clear_connector_connections(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.connector_connection_counts(uuid) TO ocw_app;
GRANT EXECUTE ON FUNCTION app.clear_connector_connections(uuid) TO ocw_app;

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

-- Pre-tenant lookups (bearer tokens / pairing codes arrive before the organization is known).
-- SECURITY DEFINER as ocw_migrator (BYPASSRLS); each returns only the ids needed to open withTenant().
CREATE OR REPLACE FUNCTION app.lookup_device_token(p_token_hash text)
RETURNS TABLE (device_id uuid, organization_id uuid, owner_user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT d.id, d.organization_id, d.owner_user_id FROM app.devices d
  WHERE d.token_hash = p_token_hash AND d.revoked_at IS NULL
$fn$;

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

REVOKE ALL ON FUNCTION app.lookup_device_token(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.lookup_agent_credential(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.lookup_device_enrollment(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_device_token(text) TO ocw_app;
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
--   the parity on generated fixtures. Any change here changes there, in the same commit.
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

CREATE OR REPLACE FUNCTION app.work_session_access(p_session uuid, p_user uuid)
RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  WITH org AS (SELECT nullif(current_setting('app.organization_id', true), '')::uuid AS id),
  s AS (
    SELECT ws.id, ws.visibility, ws.created_by, ws.device_id, r.unit_id, d.owner_user_id, d.shared
    FROM org
    JOIN app.work_sessions ws ON ws.organization_id = org.id AND ws.id = p_session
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
    END AS level
    FROM s
  )
  SELECT coalesce((
    SELECT array_remove(ARRAY[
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
    ], NULL::text)
    FROM s CROSS JOIN me CROSS JOIN acc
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
         OR created_by = nullif(current_setting('app.user_id', true), '')::uuid
         OR app.work_session_access(id, nullif(current_setting('app.user_id', true), '')::uuid)
            && ARRAY['creator', 'creator_left', 'device_owner', 'viewer', 'admin']::text[])
  WITH CHECK (nullif(current_setting('app.user_id', true), '') IS NULL
         OR created_by = nullif(current_setting('app.user_id', true), '')::uuid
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
                             'connector.expired', 'skill.required', 'skill.review_requested']::text[])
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
                                 'skill.required', 'skill.review_requested', 'skill.review_decided']::text[])
             AND EXISTS (SELECT 1 FROM app.notice_mutes nm
                          WHERE nm.organization_id = ctx.org AND nm.user_id = p_user AND nm.kind = p_kind))
  ON CONFLICT (organization_id, user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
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
-- `app.assistant_imports`, `app.assistant_import_files`, `app.connector_proposals` and `app.connector_bot_connections`
-- carry `organization_id`, so the loop at the top already gave them ENABLE + FORCE RLS and `tenant_isolation`.
-- `connector_bot_connections` stays tenant-only (D-29, D-31: any asker's proxy transaction reads the bot's account;
-- writes only through routes that check D-30).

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
-- TRUNCATE ignores RLS: the app role never truncates any of the five tables.
REVOKE TRUNCATE ON app.agent_onboarding, app.assistant_imports, app.assistant_import_files, app.connector_proposals,
  app.connector_bot_connections FROM ocw_app;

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

-- Clearing bots' fixed accounts (D-45), next to `app.clear_connector_connections`: deletes, in the CALLER's
-- organization only, the bot accounts of one server (a server deleted or its URL or mode changed), of one bot (a bot
-- deleted), or of that pair, and returns the ids of their sealed secrets (non-null ones) so the API removes them. At
-- least one key: both null raises and deletes nothing. Never returns a credential, a label or a user id.
CREATE OR REPLACE FUNCTION app.clear_connector_bot_connections(p_server_id uuid, p_agent_id uuid)
RETURNS TABLE (secret_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF p_server_id IS NULL AND p_agent_id IS NULL THEN
    RAISE EXCEPTION 'clear_connector_bot_connections_needs_a_key' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    WITH gone AS (
      DELETE FROM app.connector_bot_connections b
       WHERE b.organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
         AND (p_server_id IS NULL OR b.server_id = p_server_id)
         AND (p_agent_id IS NULL OR b.agent_id = p_agent_id)
      RETURNING b.secret_id AS sid)
    SELECT g.sid FROM gone g WHERE g.sid IS NOT NULL;
END
$fn$;
REVOKE ALL ON FUNCTION app.clear_connector_bot_connections(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.clear_connector_bot_connections(uuid, uuid) TO ocw_app;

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
-- with `hidden_by` = the winner. Not granted to the app role: only the two wrappers call it.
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
