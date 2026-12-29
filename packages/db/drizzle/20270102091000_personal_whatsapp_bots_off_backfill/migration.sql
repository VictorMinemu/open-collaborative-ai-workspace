-- Phase 34 (34-02, D-01): the Bots module grew from 13 to 14 catalog patterns (`messaging.personal` joined it, so Bots
-- off also stops a member's own WhatsApp for their personal agent). A unit, organization or person that turned Bots
-- off before phase 34 holds the 13 earlier deny rows, so the API would read that set as `custom` and the new grain
-- would be allowed once the organization turns personal WhatsApp on. Same rule as 20261103045700 (07.7-02) and the
-- 07.38 delegation backfill in 20261216073800: for every (organization, scope, subject) that holds the complete earlier
-- set (deny, no tool, no folder), the missing `messaging.personal` deny row is added with the same scope and subject and
-- no author, so the module reads `off` again. A partial (custom) set is left exactly as it is, no allow row is ever
-- written, and nothing else is written, changed or deleted.
-- Each added row gets the system audit record of 20261216073800 (`via: module_access_backfill`), so turning Bots on
-- again removes it like a row the switch wrote.
-- Idempotent: a row is added only when no equal rule exists (a second run, or a set already completed by re-toggling
-- Bots in the UI, adds nothing).
-- Rollback (as ocw_migrator): removes the rows this backfill wrote, and their audit records stay as history:
--   delete from app.permission_rules r using app.audit_events a
--     where a.resource_type = 'permission_rule' and a.resource_id = r.id::text
--       and a.metadata->>'via' = 'module_access_backfill' and r.permission = 'messaging.personal';
WITH disabled AS (
  SELECT organization_id, scope_unit_id, subject_kind, subject_id
  FROM app.permission_rules
  WHERE effect = 'deny' AND tool IS NULL AND path_prefix IS NULL
    AND permission IN (
      'bot.read', 'bot.create_personal', 'bot.delegate_propose', 'bot.delegate_create', 'bot.delegate_configure',
      'bot.configure', 'bot.internet', 'bot.tool.use', 'connector.connect', 'vault.use', 'automation.create',
      'automation.webhook', 'agent.message'
    )
  GROUP BY organization_id, scope_unit_id, subject_kind, subject_id
  HAVING count(DISTINCT permission) = 13
), inserted AS (
  INSERT INTO app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
  SELECT d.organization_id, d.scope_unit_id, d.subject_kind, d.subject_id, 'messaging.personal', 'deny'
  FROM disabled d
  WHERE NOT EXISTS (
    SELECT FROM app.permission_rules r
    WHERE r.organization_id = d.organization_id AND r.scope_unit_id IS NOT DISTINCT FROM d.scope_unit_id
      AND r.subject_kind = d.subject_kind AND r.subject_id IS NOT DISTINCT FROM d.subject_id
      AND r.permission = 'messaging.personal' AND r.effect = 'deny' AND r.tool IS NULL AND r.path_prefix IS NULL
  )
  RETURNING *
)
-- Only rows inserted here are attributable to the module switch's backfill. Existing direct denies keep their provenance.
INSERT INTO app.audit_events (organization_id, actor_kind, resource_type, resource_id, action, result, metadata)
SELECT organization_id, 'system', 'permission_rule', id::text, 'permission_rule.created', 'success',
  jsonb_build_object('module', 'bots', 'via', 'module_access_backfill', 'rule', jsonb_build_object(
    'id', id, 'scopeUnitId', scope_unit_id, 'subjectKind', subject_kind, 'subjectId', subject_id,
    'permission', permission, 'effect', effect, 'tool', tool, 'pathPrefix', path_prefix,
    'createdBy', created_by, 'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
FROM inserted;
