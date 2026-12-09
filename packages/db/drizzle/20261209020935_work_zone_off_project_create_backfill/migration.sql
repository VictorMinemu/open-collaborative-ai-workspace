-- Phase 07.22 (07.22-01b, D-01; ADR-0024): the Work Zone module grew from 4 to 5 catalog patterns (`work_project.create`
-- joined it in 07.22-01, so Work Zone off also stops creating projects). A unit, organization or person that turned
-- Work Zone off before 07.22 holds the 4 earlier deny rows, so the API would read that set as `custom` and project
-- creation would not be denied there. Same rule as 20261014042429 (07.4-14), 20261030071644 (07.6-01) and
-- 20261103045700 (07.7-02): for every (organization, scope, subject) that holds the complete earlier set (deny, no
-- tool, no folder; `work_session.*` is one literal pattern row, as the module toggle writes it), the missing
-- `work_project.create` deny row is added with the same scope and subject and no author, so the module reads `off`
-- again. A partial (custom) set is left exactly as it is, no allow row is ever written, and nothing else is written,
-- changed or deleted. Data only: no DDL, so the snapshot equals 20261209015605_work_zone_for_everyone's.
-- Chained after 20261209015605_work_zone_for_everyone.
-- Idempotent: a row is added only when no equal rule exists (a second run, or a set already completed by re-toggling
-- Work Zone in the UI, adds nothing).
-- Rollback (as ocw_migrator): removes the rows without an author for this grain, which is what this backfill writes (a
-- rule an API caller wrote without a signed-in user would go too, so re-check Settings › Modules after):
--   delete from app.permission_rules where created_by is null and effect = 'deny' and tool is null
--     and path_prefix is null and permission = 'work_project.create';
insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
select o.organization_id, o.scope_unit_id, o.subject_kind, o.subject_id, 'work_project.create', 'deny'
from (
  select organization_id, scope_unit_id, subject_kind, subject_id
  from app.permission_rules
  where effect = 'deny' and tool is null and path_prefix is null
    and permission in ('work_session.*', 'device.pair', 'device.use', 'device.full_access')
  group by organization_id, scope_unit_id, subject_kind, subject_id
  having count(distinct permission) = 4
) o
where not exists (
  select 1 from app.permission_rules r
  where r.organization_id = o.organization_id
    and r.scope_unit_id is not distinct from o.scope_unit_id
    and r.subject_kind = o.subject_kind
    and r.subject_id is not distinct from o.subject_id
    and r.permission = 'work_project.create'
    and r.effect = 'deny' and r.tool is null and r.path_prefix is null
);
