---
phase: 35-onboarding-stage-and-guided-tour
plan: "01"
subsystem: api
tags: [identity, preferences, migration, rls, tenant-isolation, tdd, tracer]
status: complete

requires: []
provides:
  - "PUT /api/v1/me/tour { state: \"done\" | \"skipped\" } -> MeResponse (400 invalid_tour_state, 401 unauthenticated)"
  - "MeResponse.tour: { state, at } | null on GET /me and every route that answers MeResponse"
  - "identity/tour.ts personTour(tx, userId) and setPersonTour(tx, { userId, organizationId, state })"
  - "contracts TourState, PersonTour, TourUpdate"
  - "migration 20270103090000_person_tour: nullable tour_state, tour_at on app.person_preferences with two checks"
affects: [35 web plans that read me.tour, 35-12 ADR-0144 (tour not audited)]

actuals:
  tokens: 9000
  tasks: 2
  commits: 3

tech-stack:
  added: []
  patterns:
    - "Loose wire body (z.looseObject) plus strict contract parse in the handler, so every malformed body answers one stable code"

key-files:
  created:
    - apps/api/src/modules/identity/tour.ts
    - apps/api/src/modules/identity/tour.int.test.ts
    - packages/db/drizzle/20270103090000_person_tour/migration.sql
    - packages/db/drizzle/20270103090000_person_tour/snapshot.json
  modified:
    - packages/contracts/src/identity.ts
    - packages/db/src/schema/app.ts
    - apps/api/src/modules/identity/routes.ts
    - apps/api/src/upgrade.int.test.ts

key-decisions:
  - "Migration folder 20270103090000_person_tour, chained after 20270102094000_personal_whatsapp_sync_attempts (prevIds = c59d29dd-cf2b-43b4-98fc-6b5ce7771c38)"
  - "TourBody is z.looseObject({ state: unknown? }) instead of the plan's strictObject: a strict wire schema makes {} and extra fields answer validation_error, while the plan's behaviour requires invalid_tour_state for all three"
  - "No audit event and no logging of the state (35-RESEARCH A4); proven by a test"
  - "No post-migrate SQL: the RESTRICTIVE owner backstop and the tenant policy are row-level and cover the new columns"

patterns-established:
  - "Per-person markers on person_preferences: one helper file per marker, upsert touching only its own columns plus updated_at"

requirements-completed: [POS-07]

duration: ~25min
completed: 2026-12-28
---

# Phase 35 Plan 01: Guided tour state on the person's preferences Summary

`PUT /api/v1/me/tour` stores `done` or `skipped` with a timestamp on the caller's own `app.person_preferences` row and `GET /me` returns it as `tour: { state, at }`, owner-only per organization, proven on a real PostgreSQL.

## Performance

- Duration: about 25 minutes
- Completed: 2026-12-28
- Tasks: 2 of 2
- Files: 8 (4 created, 4 modified)

## Accomplishments

- Contracts: `TourState`, `PersonTour`, `TourUpdate` and `MeResponse.tour` (nullable, optional; older clients keep parsing).
- Schema and migration `20270103090000_person_tour`: two `ADD COLUMN` and two `ADD CONSTRAINT ... CHECK` statements (`person_preferences_tour_state_check`, `person_preferences_tour_pair_check`), nothing else. A second `drizzle-kit generate` reports no changes.
- API: `identity/tour.ts` (read and upsert, tenant check as in `setPersonTimeZone`), `PUT /api/v1/me/tour` behind `account.manage` on self, `meWithTenantData` reads `personTour`.
- Tests: `tour.int.test.ts`, 8 cases: tracer, 400s, other member and admin, app-role read and update as another member (with a positive control as the owner), another organization, a second membership of the same person, 401, independence from the zone and digest columns, no audit row.
- Upgrade test: `PERSON_TOUR` constant, in `HEAD_ONLY` and in the applied-migrations list after `PERSONAL_WHATSAPP_SYNC_ATTEMPTS`.

## Task Commits

1. Task 1 (tracer): `3d6603169` feat(api): PUT /me/tour stores the guided tour state on the owner's preferences row (35-01)
2. Task 2: `d1305416d` test(api): owner and tenant isolation of the tour state; upgrade test lists 20270103090000_person_tour (35-01)

## TDD and verification

- RED observed for Task 1: both tracer cases failed before the change (`expected undefined to be null` on `/me`, `expected 404 to be 400` on the PUT).
- GREEN: `tour.int` 2/2 plus `time-zone.int` 7/7 (9 passed) after Task 1.
- Task 2 cases are proofs of properties the existing row-level policies already guarantee, so they passed on first run; the owner control in the app-role case shows the 0-row results come from the policy, not the query.
- Final: `tour.int` + `upgrade.int` + `packages/db/src/rls-isolation.int` = 3 files, 127 tests passed. Typecheck of `@ocw/contracts`, `@ocw/db`, `@ocw/api` clean. Biome clean (infos only, pre-existing in app.ts).
- Tracer gate: `<verify>` is automated and passed end to end, so expansion continued (end-of-phase human verify mode).
- `git diff --stat -- packages/db/sql/post-migrate.sql` prints nothing.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] Wire body schema loosened so every malformed body answers `invalid_tour_state`**
- Found during: Task 1
- Issue: the plan's `TourBody = z.strictObject({ state: z.string() })` makes Fastify reject `{}` and `{ state: "done", extra: 1 }` with the generic `validation_error`, contradicting the plan's behaviour (all three answer `invalid_tour_state`).
- Fix: `TourBody = z.looseObject({ state: z.unknown().optional() })`; the handler still parses with the strict `TourUpdate`, so nothing beyond `{ state: "done" | "skipped" }` is accepted.
- Files: apps/api/src/modules/identity/routes.ts
- Commit: 3d6603169

Migration chained after `20270102094000_personal_whatsapp_sync_attempts` (added by the phase 34 fixer after the plan was written), as the coordinator instructed.

## Known Stubs

None.

## Threat Flags

None: the new endpoint is the one in the plan's threat model (T-35-01-01..05 mitigated or accepted as planned).

## Hand-off to later plans

- Web reads `me.tour` (null = never finished or skipped in this organization); write with `PUT /api/v1/me/tour { state }`, which answers the full `MeResponse` so the cache can be replaced in one step.
- Plan 12: record in ADR-0144 that tour writes are not audited (A4).

## Self-Check: PASSED

- FOUND: apps/api/src/modules/identity/tour.ts, tour.int.test.ts, packages/db/drizzle/20270103090000_person_tour/{migration.sql,snapshot.json}
- FOUND: commits 3d6603169, d1305416d
