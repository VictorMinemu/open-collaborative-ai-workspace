---
quick_id: 261228-mva
date: 2026-12-28
---

# Plan: `pnpm verify` on a machine shared by several agents

Measured before: the same integration suite cost between 126 and 451 summed minutes depending on what else ran; a new
worktree started with no cache (guard 233 s); 32 containers of a dead run held over one of Docker's 8 CPUs.

1. One cache of passed tests and Semgrep files for all worktrees, keyed by content.
2. Long test runs take turns across worktrees; short runs have their own lane.
3. Passes are stored during the run; a stopped run takes its tests and containers with it.
4. `verify:changed` skips affected files that already passed.
5. Containers of dead test runs are removed; `AGENTS.md` tells every agent to take down what it starts.

No file that a test key covers changes (Vitest config, integration setup), so nobody pays a cold run for this.
