# ADR-0142: `pnpm verify` reuses integration passes by the code each test used

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

Every API integration test boots the whole server, so its import graph covers nearly all of `apps/api` and
`packages/contracts`. With passes keyed by that graph, one changed line reran about 1,100 test files (25 to 30 minutes).
A finer import graph does not help: replaying 12 merges saved under 1 %.

One such test runs about 1,700 of 24,000 functions.

## Decision

1. While `pnpm verify` runs, a custom Vitest coverage provider (`scripts/vitest/used-code-recorder.mjs`, V8 precise
   coverage) records which functions each `apps/api` integration test ran and which exports it read.
2. A pass is reused when the import-graph key matches, as before, **or** when a recorded pass still holds:
   - its toolchain, lockfile, environment, migrations, all of `packages/db/src`, `infra/`, assets and integration setup are
     the same;
   - in every module it loaded, all that runs on load and every part it used is the same. Parts are functions, methods,
     imports, and constants whose initializer only builds a value (`scripts/used-code.mjs`).
3. In doubt, the test runs: a new module that does something on load, a module that may no longer load, a new public
   method whose name the used code mentions, a new method in a class with a parent, a file that cannot be matched.
4. Tests that start processes or read files themselves keep the import-graph key only. So do all other test projects.
5. What the seed of a shared fixture template ran counts for every test that clones the template.
6. A failed test deletes the recorded passes that would have vouched for it.
7. The store is one SQLite file (`node:sqlite`) in the folder all worktrees share.

## Consequences

- An edit reruns the tests that ran it. A new migration still reruns every integration test: it changes their database.
- Changing the integration setup, as this change does, costs one full run, which records everything.
- **Accepted limit:** a recording is one execution. Code that only runs sometimes, such as a background timer that did not
  fire, is not in it. The tests written for that code still cover it. `pnpm verify --no-cache` runs everything.
- Compile errors in code nobody ran are for `pnpm typecheck`, which every verify runs first.
