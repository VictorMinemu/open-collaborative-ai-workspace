-- 07.40 review LO-03: an audience target names a unit or a member of the account's own organization. post-migrate.sql's
-- `app.check_connector_account_audience` refuses any other target from now on; this drops any row written before the
-- guard that names another organization's unit or a person who is no member here. Dropping a target only narrows an
-- audience (a units or people account without targets matches nobody); it never widens one. A unit deleted after its
-- target was written keeps its row, as before (it matches nobody).
DELETE FROM "app"."connector_account_audiences" t
WHERE (t."kind" = 'unit' AND EXISTS (SELECT 1 FROM "app"."org_units" u
         WHERE u."id" = t."target_id" AND u."organization_id" <> t."organization_id"))
   OR (t."kind" = 'user' AND NOT EXISTS (SELECT 1 FROM "app"."org_members" m
         WHERE m."user_id" = t."target_id" AND m."organization_id" = t."organization_id"));
