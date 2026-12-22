# Deferred items (07.40)

- Found during 07.40-17: `apps/api/src/modules/connectors/shares.int.test.ts` "every connector and share route has an org-B case" fails because plan 16 added `GET /api/v1/connectors/:p/who` without an org-B case in that list. Owner: plan 16's routes.
