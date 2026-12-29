---
quick_id: 261228-mig
date: 2026-12-28
status: complete
---

# Summary: a migration reruns only the tests that use what it changed (ADR-0143)

- Each `apps/api` integration test's pass now also rests on the tables and functions it used. 1,103 tests are recorded; 7
  could not be, because they had to start a container of their own. `pnpm verify` says so at the end of a run.
- Recording functions without counting their calls: `list-perf` is back to 1.45 s (2.7 s with ADR-0142's recording).
- Test containers claim their host port machine-wide. Two of one run could pick the same one (1 in 592 starts).
- Fixed on the way: renaming an agent chat while its automatic title or a message was being stored answered 500 (deadlock;
  regression test). `continuity` and `launch-review` no longer depend on timing.

## Checked

- The last 8 migration merges, replayed on the full recording (database part only): 3, 6, 23, 26, 29, 35, 98 and 98 % of
  the tests rerun, 40 % on average. The two at 98 % changed `app.work_session_access` and added a job queue.
- `pnpm verify` after adding a column to `sandbox_policies` (365 tests read it): 10 min 51 s, 786 files ran. Everything
  took 25 to 30 min. It ended red only on `upgrade.int.test.ts`, which wants every migration declared.
- Nine rounds of tables and functions broken by migration: 630 of 630 tests the store would reuse passed.
- Two gaps showed only in full runs, not in samples of 60: PostgreSQL's statement log filled up (449 tests unknown), and
  one test could make a whole fixture unknown (166).

## Not done

- 100 test files always run: they start processes or read files. `packages/db`'s own tests rerun with every migration.
- `scripts/chmu-native-source.test.mjs` fails on `staging` too; `pnpm verify` does not run it.
