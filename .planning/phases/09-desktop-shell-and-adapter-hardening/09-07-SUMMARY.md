---
phase: 09-desktop-shell-and-adapter-hardening
plan: "07"
subsystem: desktop
tags: [electron, safeStorage, supervision, migration, local-control]
requires:
  - phase: "09-01"
    provides: Single checkout ownership
  - phase: "09-06"
    provides: Installed sign-in and offline entry
  - phase: "08-16"
    provides: Protected pairing, recovery and inherited identity pipe
provides:
  - Protected restart checks and recoverable storage states
  - Installation-specific management credential with verified retirement and generation rotation
  - Tagged optional private handoff separate from local folder authentication
affects: ["09-17", "09-18", "09-20", "09-21"]
tech-stack:
  added: []
  patterns: [atomic replacement, protected installation receipt, inherited one-use pipe]
key-files:
  created:
    - apps/desktop/src/main/control-authority.ts
    - apps/desktop/src/main/control-authority.test.ts
  modified:
    - apps/desktop/src/main/config-store.ts
    - apps/desktop/src/main/config-store.test.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/src/shared/runtime-state.ts
    - apps/desktop/src/shared/runtime-state.test.ts
    - apps/desktop/src/main/daemon-launch.ts
    - apps/local-runtime/src/desktop-identity.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/daemon.test.ts
key-decisions:
  - "A failed read blocks mutation and launch. Only a verified empty installation can request a new device."
  - "Control authority belongs to the protected account and physical user-data directory across upgrades."
  - "Only an admitted supervised connection can report terminal rejection for its exact launched credentials."
requirements: ["DESK-02", "DESK-04"]
requirements-completed: []
actuals:
  tokens: 19044
  tasks: 2
  commits: 0
duration: 22min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 7: Protected desktop restart and local control identity

**The desktop recovers the same installation after restart, blocks competing launches while storage is unavailable and rotates independent management credentials after verified retirement.**

## Source and scope

The isolated source graph contains 6,865 inputs, including 08-16, 09-06 and 09-09. Its coordinator-provided SHA-256 is `7a2a2992afe6851a116d9e2b6b1826184c90d616760989a5244d8f3297ee23bc`. The nine existing files in this plan matched the starting graph byte for byte and hashed to `73e567af280bc2f25b41161c7f50eb632671782228717a774cdf7216f539e847`. The eleven final files above hash to `65529440c8686cc592b737fb0c77051876787e4cbd8a0594f00f0b86a8369fd2`. Both scoped digests use SHA-256 over sorted relative names, each followed by NUL, file bytes and NUL. The summary is excluded. The unified diff has 76,173 characters.

1. **Reopen protected storage.** Main distinguishes absent, locked, unavailable, weak, inconsistent, pending, lost and rejected identity states. The tray, menu and status show fixed recovery messages. Waking the machine and retrying share the launch guard. A blocked state suppresses startup and backoff. The guard checks the current files before spawning. Migration reads the protected records, preserves server and device coordinates, pairing recovery, shortcuts and launch preferences, stages a private replacement, verifies rereads and rolls back a failed promotion. A resumed candidate keeps its fingerprint. The existing offline entry remains available.
2. **Separate installation authority.** A private OS-encrypted receipt binds the control token, public installation ID and generation to the account and physical user-data directory. A keyed profile seal protects the enrollment coordinates. A saved approval reference prevents replay of the retired bearer. A locked store retains its ciphertext. Only confirmed retirement advances the generation. An interrupted transition can finish from the exact predecessor or its verified successor. Reset clears enrollment and retains unrelated settings.
3. **Handoff and rejection.** Descriptor 3 remains the independently authenticated folder channel. Descriptor 4 retains its process challenge, deadline, size bound, one-use restriction and cleanup. The optional control section has its own tag. Duplicate fields, unsupported consumers, mismatched credentials and truncated records fail closed. Production omits this section until the authenticated daemon consumer ships. A current supervised connection that completed admission can signal terminal rejection with exit 77. The launch captures a proof that can record rejection even if the keyring locks later. A stale child cannot invalidate a replacement. Ordinary transport failures retain retry behavior.

## Verification

Node 24.22.1 and pnpm 12.8.1 used the preinstalled workspace. Unit runs used `pnpm exec vitest run --project unit --maxWorkers 1` with these selections. Durations come from the test runner. Counts overlap.

| Selection | Failing behavior | Passing evidence |
| --- | --- | --- |
| `apps/desktop/src/main/{config-store,enroll}.test.ts apps/desktop/src/shared/runtime-state.test.ts` | Baseline 29/29 in 2.06 s. Five new failures in 1.80 s covered locked or weak storage, corruption, migration, interrupted enrollment and launch gating. A 33/34 intermediate run caught a regression in fresh server-discovery preferences. | 34/34 in 1.68 s and again in 1.53 s before the second task. A later 33/34 in 1.94 s reproduced acceptance of a readable legacy token without its organization. The final focused and full runs include the refusal. |
| `apps/desktop/src/main/{control-authority,daemon-launch,config-store}.test.ts` | Six failed and 74 passed in 1.45 s. The new cases covered absent installation authority, copied profiles, rotation, interruption and optional handoff validation. | 80/80 in 2.23 s. Two further failures in 1.54 s reproduced rollback to a retired bearer and rejection during lockout. A stale in-memory launch after replacing the on-disk profile produced one failure in 1.97 s. |
| Both selections combined | A new disposable-process test needed a duplex stream type guard before typechecking. | 101/101 in 2.40 s, then 102/102 in 2.74 s and 102/102 in 3.25 s after the final legacy check. The real Node receiver closed its bootstrap pipe and a coding child inherited neither the credentials nor the private sockets. |
| `apps/local-runtime/src/daemon.test.ts -t "supervised identity on restart\|seals current signed admission\|supervision marker"` | The dedicated exit assertion failed with two passing in 9.75 s. | 3/3 in 9.02 s and 9.30 s. Each targeted invocation filtered 212 unrelated cases. These checks used a signed synthetic peer and disposable Node processes. |
| `apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts` | No unexpected changes to CLI or doctor fixtures. | Desktop alone 511/511 in 8.10 s. Full wave 599/599 in 58.42 s, 602/602 in 54.77 s and 602/602 in 54.56 s on the final candidate. No skipped cases in the 40-file selection. |

- `pnpm --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck` passed both workspaces. The final command took 30 seconds including its shared-slot wait.
- `pnpm exec biome check` checked all eleven scoped files with zero errors or warnings. One existing template-string suggestion remains in an unrelated line of desktop main.
- Semgrep 1.178.0 scanned all eleven files using local rules, one job, no metrics or version checks. The result had zero findings and zero errors. The source scan found no added stubs or skipped-test markers.

## Deviations from Plan

1. **[Rule 2] Private handoff.** The coordinator approved the additional runtime file `desktop-identity.ts`, which owns the strict packet and both sides of the private transfer. The optional section and its denial cases use this existing boundary.
2. **[Rule 2] Terminal rejection.** The coordinator approved the two additional runtime files `daemon.ts` and `daemon.test.ts`. The supervised child distinguishes an admitted terminal close from an ordinary failure. No status reply, transient disconnect or local process name can mark a profile rejected.
3. **Protected local state.** The additional private `desktop.control` receipt contains the encrypted authority. Its rejection proof can be recorded without replacing the ciphertext while locked. The `desktop.json` profile remains independently sealed. Both use temporary files and bounded local validation. Account checks, protected encryption and refusal of unknown backends address T-09-07-01 and T-09-07-02.
4. **Local execution.** The coordinator owns central planning, integration and commits. This non-Git snapshot records the local result by digest. Tests used disposable profiles, temporary fixture repositories, fake system managers and isolated child processes. No new dependency, deployment, external CI or live enrollment was used.

## Open qualifications

Real Keychain, DPAPI and Linux keyring behavior across lock, publisher transition and signed installed restart remains unobserved. Directory identities, private pipe behavior and filesystem guarantees require each target platform. The synthetic cipher and local Node tests establish only the checked logic. A same-user process controlling the OS vault, application memory or a full restore of both protected files is outside this protection. Management wire authentication, singleton ownership and survivor adoption remain with the later local-control plans. The production caller continues to omit the tagged section during this transition. No native signing, packaged application, update or cross-OS result is claimed here.

Run `pnpm verify` on the exact combined tree before any commit. DESK-02 and DESK-04 remain open at phase level.

## Self-Check: PASSED

The execution record parsed successfully. All eleven declared source files exist in the isolated snapshot, their digest matches the frozen candidate and the summary contains no absolute host paths.
