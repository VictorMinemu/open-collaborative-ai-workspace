# ADR-0143: `pnpm verify` reuses integration passes across migrations

- **Status:** Accepted
- **Date:** 2026-12-28
- **Extends:** ADR-0142 (its point 2 kept all of `packages/db` in every pass; this replaces that part)

## Context

ADR-0142 reuses a pass by the code its test ran, but any change under `packages/db` still reran all of the roughly 1,100
API integration tests (about 30 minutes). Most features bring a migration.

The median of 60 random tests touches 143 of the 383 tables, and most migrations change only a few.

## Decision

1. While `pnpm verify` records, the shared test servers run with `pg_stat_statements` and function statistics. When a test
   is done with its database, the recorder reads the statements it ran (those inside functions too), the functions it
   called and the tables it touched. Statements that failed, which PostgreSQL does not report, come from the `pg` client.
2. A database is described by its definitions, read from a migrated database after `post-migrate.sql`: columns,
   constraints, indexes, triggers, policies, grants, functions, and the rows migrations put there. What a migration does is
   the difference between two descriptions, never a reading of its SQL. When the migrations are new, `pnpm verify` migrates
   a database of its own to describe them (some 8 seconds, once per version for all worktrees).
3. A pass still holds when none of this changed:
   - a table or function its statements name, that PostgreSQL saw it use, or that a failed statement could reach;
   - a table that was only planned (a policy speaks of it, nothing read it): only if it goes away, or a column or grant it
     had does;
   - a table that was only looked at for foreign keys: that, its foreign keys and its triggers.
4. A table's Drizzle definition counts with its table: its name and columns. Everything else in `packages/db/src` counts by
   the code a test ran, as in ADR-0142.
5. Everything reruns when roles, schemas, types, extensions, `migrate.ts`, `bootstrap.sql` or the recorder change. A test
   that reads definitions (`pg_class`, `explain`, …) reruns with any change.
6. Functions are recorded once each, not counted (V8 binary coverage). Counting kept V8 from optimizing: a test that
   computes a lot took twice as long and went over its time budget.
7. In doubt, the test runs: a connection to a database nobody read, a changed `search_path`, statements PostgreSQL dropped,
   a table in the code that is not in the database, a migration that fails.
   `pnpm verify` ends by saying which of the tests it ran will rerun with any migration, and why.

## Consequences

- A migration reruns the tests that use what it changed. A change to a function every request asks, such as
  `app.work_session_access`, or a new job queue still reruns nearly all of them.
- Replaying the last 8 migration merges, they rerun 40 % of the tests on average instead of all: six of them 3 to 35 %.
- The tests of `packages/db` itself, and API tests that start processes or read files, still rerun with every migration.
- **Accepted limit:** a new index that is not unique, has no expression and is not a vector index counts only for tests that
  read definitions. It changes speed and the order of rows nobody ordered, which no test may rely on.
- The limit of ADR-0142 stands: a recording is one execution. `pnpm verify --no-cache` runs everything.
