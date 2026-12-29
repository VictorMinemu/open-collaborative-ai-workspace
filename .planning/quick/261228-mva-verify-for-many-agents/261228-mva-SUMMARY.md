---
quick_id: 261228-mva
date: 2026-12-28
status: complete
---

# Summary: `pnpm verify` on a machine shared by several agents

- **One cache for all worktrees** (`<git common dir>/ocw-cache`): tests and Semgrep results, keyed by content. Each test
  keeps up to 16 passing versions, so branches do not evict each other. Off while node_modules does not match the lockfile.
- **Turns**: long test runs (over 60 files) queue across worktrees; short ones have their own lane.
- **Nothing is lost**: passes are stored every two minutes and when a run is stopped.
- **Containers**: a run removes its own servers when it ends or is stopped, plus those of dead runs. `pnpm test:clean`
  does the latter by hand. Compose stacks are never touched.
- `AGENTS.md` and `CONTRIBUTING.md` tell every agent to take down what it starts.

## Checked

- Full `pnpm verify`: 2,259 files ran in 28 min, one failed (`files/uploads.int.test.ts`, a 500 while creating a chat).
  It passed 3 of 3 alone and in the final verify. Its cause was not found; this change touches no app code.
- Final `pnpm verify`: ok in under a minute (111 ran, 2,541 reused).
- A run stopped with SIGTERM: ended in 2 s, kept its passes, gave up its turn and removed its 12 shared servers.
- Not in `pnpm verify` and already failing before: `scripts/chmu-native-source.test.mjs` (expects a "Notices" label).
