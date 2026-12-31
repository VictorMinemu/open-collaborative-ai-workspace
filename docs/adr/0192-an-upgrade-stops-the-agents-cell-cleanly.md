# ADR-0192 · An upgrade stops the agents' cell cleanly

**Status** Accepted. Extends [ADR-0010](0010-personal-bots-capability-model-and-tool-gate.md) (the cell) and
[ADR-0156](0156-chats-that-name-archive-and-recover-by-themselves.md) (turns nobody answers).

**Date** 2026-12-30

## Context

The upgrade to v0.8.2 left every agent of an installation without answering for about eight minutes, and `ocw upgrade`
ended with an error although the release was fine. Reproduced with the real image:

1. An agent was in the middle of a turn. On SIGTERM OpenClaw 2026.9.7 refuses new work and waits up to 315 s for the
   turns it runs.
2. Compose killed the container after 30 s.
3. A gateway owns its state directory through a lease in `state/openclaw.sqlite`. It lasts 300 s, a constant in
   OpenClaw, renewed every 30 s. A killed gateway cannot give it back. OpenClaw takes over from a dead owner at once
   only when the owner had the same host name, which a new container never has.
4. The new container exited on every start (seven times) until the lease expired, and compose called it unhealthy.

## Decision

**The cell ends its turns itself, within a known time.** From SIGTERM on, our plugin starts no turn. What arrives stays
unacknowledged and its successor receives it again. The turns already running get `OCW_CELL_DRAIN_SECONDS` (120).
Then they are ended the way a stopping account ends them: they too are left for the successor. OpenClaw has nothing
left to wait for, closes and releases the lease. `stop_grace_period` is 150 s, always above the cell's own limit. With
no turn running the stop is immediate.

**A new cell waits for a lease that is still held.** After a crash, a power cut or a forced kill, the entrypoint reads
the lease and waits until it expires, 330 s at most, instead of restarting over and over. It only reads. It never deletes
or shortens the row, and never decides that an owner is dead: an owner that renews is alive, and then OpenClaw refuses
to start as before. The health check's `start_period` (420 s) outlives that wait, so an upgrade does not fail for it.
Compose reports a healthy cell at once, so a normal start is not slower.

**The upgrade gives agents a moment first.** `ocw upgrade` waits up to three minutes for the agents' turns before the
backup and again before the restart. Unlike the wait for the Work Zone it never blocks: a long turn is ended by the cell
and answered later, and a failed count is logged and skipped. It then stops the cell before anything else, as
`scripts/staging-deploy.sh` does, so the API is still there for the last answers.

## Rejected

- **Only a longer grace period.** Above OpenClaw's 315 s every upgrade during a long turn would take over five minutes,
  and a crash would still end in the restart loop.
- **A fixed host name for the cell.** OpenClaw would take over at once, but it would also take a second live cell on the
  same state for a dead process. The lease is what prevents two gateways on one state directory.
- **Deleting the lease** from the entrypoint or the upgrade, for the same reason.

## Consequences

- A turn that is cut starts again from its message in the new cell. Tool calls it had already made are not undone. This
  is what already happened after any restart of the cell.
- Messages written during an upgrade wait and are answered by the new cell, without anybody writing again.
- After a kill the agents are still away for up to five minutes. The cell says so once in its log.
- The first upgrade to a release with this change still stops a cell that does not know it, and is still run by the
  previous release's `ocw upgrade`. Run it when no agent is working; if one is, the new cell waits for the lease.
- `infra/openclaw/test/run-container-smoke.sh` (scenario `replace`) replaces a real cell three ways: a turn that ends in
  time, one that does not, and a killed gateway.
