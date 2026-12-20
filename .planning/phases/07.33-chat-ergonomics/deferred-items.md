# Phase 07.33 remaining checks

## Steer verdict and the real-cell proof

`STEER_SUPPORTED = true`. The pinned 2026.9.7-slim OpenClaw plugin passed setup, a, b, s and the separate
Stop probe. See [plan 32](07.33-32-SUMMARY.md) for event and image ids. The API also requires a fresh capable
subscription for the current organization. Legacy or mixed subscriptions get Run next. Repeat the admission,
late-dispatch, usage and cancellation proof before enabling the capability on a different upstream runtime.

## Spike gaps

- **S1**. Confirmed an active join in the pinned cell. The reproducible late path was an already dispatched
  message. A controlled runtime also exercised follow-up refusal, an aborted admission and the orphan-run gate.
  A prolonged loss of connectivity can still hide the upstream result. Each attempt is idempotent and
  unresolved admissions expire after two minutes.
- **S2**. The plugin forwards the closed effort values to `thinkingLevelOverride` for that dispatch.
  Browser and runtime tests verify the requested setting. A fake model cannot demonstrate the effect
  of that setting on a real provider's answer.
- **S3**. The pinned cell produced token counts. Only actual usage reports create a row. Older cells
  and turns without an observed model attempt cannot supply missing counts. Those turns remain unpriced.

## Partials

The code, tests, captures and ADR remain local. This checkout did not run the final repository-wide gate
or create commits. The integration owner explicitly requested focused single-worker checks and reserved
the combined `pnpm verify` run. The complete merged-tree gate and human review remain open.
The 17-case phase browser pass preceded the final silent-turn ordering correction and its reload assertion.
The ordering correction passed eight PostgreSQL and five web tests. The expanded Run next case is
`0733-bot-steer.spec.ts`, “a cell without steering offers Run next and respects its order”.
The combined run passed this case at both widths and passed all 17 cases including setup.
The [validation record](07.33-VALIDATION.md) distinguishes these from local evidence.

## Review findings carried

No open critical or high issues were found in the focused review. The known test and integration limitations are listed below. The [review](07.33-REVIEW.md) records each correction and its test.

## Flakes and unrelated failures

The existing personal-bots test timed out once waiting for the admin's missing-chat screen after a denied request. It passed on desktop and mobile at its original timeout. Two skill-card failures came from the fake cell missing completion on decisions that post no answer. Both passed after the fixture fix. Two desktop skips have phone-only assertions and passed on the phone project. See [regressions](07.33-31-SUMMARY.md).

## U-11. Resetting “Don't ask again”

A user who skips the steering confirmation stores `ocw.steer.confirm` in this browser's local storage.
There is no settings control for resetting this one preference. Clearing the single preference for the
workspace restores confirmation. This has no effect on approvals for tools or other actions.

## Integration notes

- Phase 07.33 adds `ocw_context_read` to the tool catalog and to `TURN_PLATFORM_RESERVE`.
  This checkout has 38 reserved and `TURN_CATALOG_TOOLS_MAX` 90. Keep both reservations when integrating
  07.28. If 07.28 adds one platform tool the combined values are 39 and 89.
- `20261215073300_chat_ergonomics` is the one phase migration. Its snapshot currently points to
  `20261212185517_skills`, the latest available on all three inspected local refs. On the combined
  branch, apply 07.30 first. Re-chain the 07.33 snapshot after the actual predecessor and retain both
  phases' schema changes. Re-run the empty and upgraded database tests and `pnpm db:generate` after integration.
- Keep shared fixture changes that explicitly close earlier turns when a scenario expects an independent
  subsequent turn. Preserve held turns, Stop and decision tests. Every live message still uses the same
  resolver and accounting path.
- Keep the three checked quick IPC methods and the desktop application id consistent across the shell and
  packaging metadata. The configuration stays at version 1. No updater setting changes.

## Manual-only checks

The [owner checklist](07.33-UAT.md) covers the OS-level accelerator and conflicts on macOS, Windows and
Linux, real microphone permission and a real-model steer during approved tool use. No paid model,
private credential, remote CI run, push or PR was used.
