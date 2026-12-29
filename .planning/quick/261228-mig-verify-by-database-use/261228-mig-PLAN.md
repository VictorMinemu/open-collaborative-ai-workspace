---
quick_id: 261228-mig
title: A migration reruns only the tests that use what it changed
date: 2026-12-28
status: complete
---

# A migration reruns only the tests that use what it changed

**Why.** ADR-0142 reuses a pass by the code a test ran, but any change under `packages/db` still reruns all of the
roughly 1,100 API integration tests. 8 of the last 43 merges with code carried a migration.

**Measured first** (60 random tests, the last 8 migration merges replayed): the database changes concern 0, 1, 16, 20,
23, 38, 55 and 100 % of the tests, 32 % on average.

**Tasks**

1. `scripts/used-database.mjs`: read a migrated database's definitions, tell what a test's SQL rests on, compare two
   databases. Tests first.
2. Record it: `pg_stat_statements` and function statistics of each test's own database, and the statements that failed.
3. Store and judge it beside the used code; a table's Drizzle definition counts with its table.
4. Prove it: break migrations on purpose and run what would be reused; replay the 8 merges.
5. ADR, docs, full recording run, `pnpm verify`.

**Must hold.** In doubt the test runs. No test, permission check or policy is weakened.
