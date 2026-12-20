---
phase: 09-desktop-shell-and-adapter-hardening
plan: "22"
subsystem: desktop
tags: [desktop, lifecycle, local-runtime, local-folders]
requires:
  - phase: "09-10"
    provides: Verified standalone daemon with protected launch descriptors
  - phase: "09-20"
    provides: Authenticated local management and process ownership
  - phase: "09-21"
    provides: Verified adoption, retirement and deliberate Stop
provides:
  - A launch-bound folder pipe with prompt cancellation and native write revalidation
  - An explicit idle-only restore action for a verified desktop owner
  - A packaged lifecycle scenario using synthetic signed pairing and fresh consent
affects: ["09-26"]
tech-stack:
  added: []
  patterns: [private descriptor, verified supervisor, idle hold, native recovery journal]
key-files:
  created: []
  modified:
    - apps/desktop/e2e/local-folders.e2e.ts
    - apps/desktop/e2e/support/local-folders.ts
    - apps/desktop/src/main/daemon-launch.test.ts
    - apps/desktop/src/main/daemon-launch.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/src/main/local-folders-ipc.test.ts
    - apps/desktop/src/main/local-folders.ts
    - apps/desktop/src/main/supervisor.test.ts
    - apps/desktop/src/main/supervisor.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/local-folders/folder-command.test.ts
    - apps/local-runtime/src/local-folders/runtime.ts
    - apps/local-runtime/src/local-folders/writer.ts
    - packages/contracts/src/local-control.test.ts
    - packages/contracts/src/local-control.ts
    - scripts/e2e-isolated.sh
    - scripts/e2e-profiles.test.mjs
key-decisions:
  - "A reattached owner has no folder pipe. Only a deliberate native action can request an idle restart."
  - "Bind shutdown to the owner and idle hold, then wait for verified retirement before a new launch."
  - "Clear pending consent at channel loss. Revalidate persisted registrations and completed writes on a fresh connection."
requirements: ["DESK-02", "DESK-05"]
requirements-completed: []
actuals:
  tokens: 22865
  tasks: 2
  commits: 0
duration: 41min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 22 · Restore local folders after desktop adoption

**An ordinary shell exit leaves Work Zone running and retires the private folder channel. The owner can restore local folders from the Runtime menu once the supervised daemon is idle.**

## Source and scope

- Started 2026-12-15 16:35:53 UTC. Initial cut at 17:00:00 UTC. Fixture correction from 17:06:53 to 17:10:00 UTC. Desktop status follow-up from 17:13:27 to 17:27:05 UTC. Work used an isolated source mirror based on graph-0921, SHA-256 `a6e9b4f032abcae741487e4ff9221b8e320129fdb2a7ab980fbc71da75b0aa0e`.
- The 18 source files listed above have combined SHA-256 `ca0d8e3316fe18829eec326b10a51f6ddedaef11ac40de0da11587b98853a36c` over sorted relative names, each followed by NUL, raw bytes and NUL. The separate per-file SHA-256 manifest has digest `ef86423e043971f4fa5f8a7e152d35ac24b48de739acf98d5e0882609bcc462f`. This summary is outside that set.
- Actuals use 91459 characters of unified diff against the isolated input, divided by four and rounded up. The coordinator owns the merge, shared tracking, verification and commits. This mirror has no Git metadata.
- No dependency, native binary or pin changes. Native control source SHA-256 `d3263386d19fec73b5952b57b8417c8a219e4ca7c6ea338e743f2028766216af`, service input matrix SHA-256 `f63c02256c4ab1bd30117dd6cf694ed33ec5c5508aa30385a8ec26bdc27f7f2d`.

## Task 1 · Retire the private pipe

- `local-folders.ts` and `index.ts` bind each shell operation to the current process, descriptor and navigation. Context changes abort pending UI work and identity reads. Proof loss, storage loss or EOF retires the pipe. A later status proof cannot recreate it.
- `local-folders/runtime.ts` retires the consent session and aborts in-flight requests on link changes. A live private pipe retains the existing offline narrowing path. `daemon.ts` closes it on revocation and ignores stale completions. None of these folder retirement paths initiates a daemon restart.
- `writer.ts` rechecks the lock and live authorization after staging, immediately before publication. The native interruption tests retain the pre-publication recovery record and the post-publication receipt. Reconciliation preserves later edits.
- `local-folders-ipc.test.ts` covers a delayed native chooser, navigation changes and retired replies. `folder-command.test.ts` exercises a live disposable native helper, a local socket pair and an isolated workspace response fixture. A new launch rejects the old confirmation, accepts a fresh review and synchronizes the existing revision and nonce again on the third launch.

## Task 2 · Restore on explicit request

- `daemon-launch.ts` reports platform, connection and busy limitations. `index.ts` offers Restore local folders only in the native Runtime menu. The action requests a non-draining idle hold and uses the same protected installation scope throughout. Folder requests never invoke it.
- `supervisor.ts` rechecks the owner, current hold, idle state and cancellation at the last probe. The typed `shutdown` request can include a hold UUID. The daemon checks the live receipt synchronously and prevents a late release from reopening the gates. Ordinary Stop keeps its existing argument shape.
- After verified retirement the normal supervisor launch supplies fresh independent credentials. No previous folder action runs automatically. The tests cover a running turn, a changed owner, a competing or released hold, cancellation during the owner probe, a late turn and shell exit during the drain.
- The packaged test fixture uses a disposable owner's signed pairing review, validates the computer and checksum, verifies the same live daemon after ordinary quit, checks refusal before restore and requires fresh native confirmation afterward. It uses the runtime menu to stop only its own verified fixture and retains the previous package and process checks.

## Verification

The initial source cut was `25667bec6a4a29c4fa2df3ad19003434a6d8e94ca68d416268fa13cfad8bc4b3`. The table records its checks. The following sections record the two corrections and their separate checks.

All product checks used disposable local fixtures, one worker and the existing reviewed tools. Each Vitest selection below follows `pnpm exec vitest run --project unit --maxWorkers 1`. The groups overlap and are reported separately. No full selection skipped a test.

| Selection | Relative inputs | Result |
| --- | --- | --- |
| Tracer | `apps/local-runtime/src/local-folders/folder-command.test.ts apps/desktop/src/main/local-folders-ipc.test.ts apps/local-runtime/src/local-folders/folder-apply-recovery.test.ts apps/desktop/src/main/folder-privacy.test.ts` | 22/22 in 4 files, 16.40 s |
| Relaunch | `apps/desktop/src/main/daemon-launch.test.ts apps/desktop/src/main/supervisor.test.ts apps/desktop/src/main/local-folders-ipc.test.ts apps/local-runtime/src/local-folders/folder-recovery.test.ts` | 121/121 in 4 files, 3.86 s |
| Control | `packages/contracts/src/local-control.test.ts` | 46/46 in 1 file, 0.241 s |
| Runtime | `apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/maintenance/app-restart-hold.test.ts apps/local-runtime/src/local-folders/folder-write.test.ts apps/local-runtime/src/local-folders/folder-consent.test.ts apps/local-runtime/src/local-folders/folder-export.test.ts apps/local-runtime/src/local-folders/folder-relay.test.ts apps/local-runtime/src/local-folders/folder-writer.test.ts apps/local-runtime/src/local-folders/folder-review.test.ts apps/local-runtime/src/local-folders/folder-stop.test.ts apps/local-runtime/src/local-folders/folder-apply.test.ts apps/local-runtime/src/local-folders/folder-reconcile.test.ts apps/local-runtime/src/local-folders/folder-busy.test.ts` | 291/291 in 12 files, 143.07 s |
| Desktop and CLI wave | `apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts` | 797/797 in 42 files, 83.89 s |

### Red and green sequence

1. The combined prerequisite selections passed 115/115 in seven files in 20.29 s. The new tracer first failed 6 of 21 cases in 18.98 s, including the missing pending-call retirement in `local-folders-ipc.test.ts` at lines 158 and 186. After isolating the native vault per write, the reduced run failed 2 of 6 in 3.51 s. `folder-command.test.ts` at line 224 caught publication after losing authority during staging.
2. The tracer passed 21/21 in 16.43 s. The feedback gate repeated the same four files twice before expansion, 21/21 in 16.69 s and 15.76 s. The later three-launch test initially expected a single consent call and failed 1 of 22 in 17.08 s at `folder-command.test.ts` line 409. Synchronization deliberately sends the same row again, so the final test checks the exact count, revision and nonce across both calls.
3. The restore and contract tests initially failed 16 of 167 cases in 4.34 s. `daemon-launch.test.ts` line 344 exercised the missing limited state and `supervisor.test.ts` line 359 exercised the missing idle restore path. The focused daemon test first failed at line 2227 in 2.58 s. After adding the shutdown field, the real release race still failed at line 2222 in 2.57 s. The fix passed 167/167 in 4.15 s and the daemon assertion in 2.32 s. The name filter excluded 233 other daemon tests from each focused invocation. The unfiltered runtime sweep above includes all 234.
4. The runner initially failed two of six cases in 2.01 s. One exercised the missing dedicated issuer selection and one detected an outdated expectation for broad runs containing headless pairing. The six runner tests then passed in 2.23 s. The final combined runner and environment parity selection passed all 20 tests in 2.48 s with no skips.

### Additional checks

- `pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck` and `pnpm run typecheck:e2e` passed in 13 s together.
- `bash -n scripts/e2e-isolated.sh` and `node --test --test-concurrency=1 scripts/e2e-profiles.test.mjs scripts/e2e-env-parity.test.mjs` passed. The checks use argument parsing, local config reads and stubbed preflight commands only.
- `pnpm exec biome check` on 17 applicable files passed with 43 informational diagnostics, no warnings and no errors. Local Semgrep 1.178.0 with `.semgrep/rules.yml` scanned 18 files with zero findings and zero errors. No new stub, skipped test or package input was found.
- `pnpm --filter @ocw/desktop exec playwright test -c e2e/playwright.config.ts e2e/local-folders.e2e.ts --list --workers=1 --retries=0` discovered the two intended scenarios without executing the package.

## Packaged fixture follow-up

The coordinator's second macOS arm64 trial on the initial overlay stopped before owner lookup. An onboarding request was pending and the stop-menu wait masked the primary error. The renderer sets the review panel's hidden attribute while waiting for its first status update. The panel's later class style can give it layout during that interval. A visible-box assertion could therefore read three empty fields.

The correction is limited to `apps/desktop/e2e/support/local-folders.ts` and `apps/desktop/src/main/local-folders-ipc.test.ts`. The fixture waits for the active pair step and the review panel without the hidden attribute. It reads the three fields together, preserves the full review check and uses the existing cancel button if setup fails during a pending review. It waits for the submit button to be enabled before requesting menu Stop. A cleanup error cannot replace the primary setup error or its original location in protected numeric reporting. No extra value is logged.

- The synthetic regression first failed at `local-folders-ipc.test.ts` line 256, 1 failed and 8 passed in 1.22 s. After correction, 9/9 passed in 1.07 s.
- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/local-folders-ipc.test.ts apps/desktop/src/main/enroll.test.ts apps/desktop/src/main/daemon-launch.test.ts apps/desktop/src/main/supervisor.test.ts` passed 131/131 in 2.72 s. No skips.
- `pnpm --filter @ocw/desktop run typecheck` passed in 3 s. The two-case listing, Biome and Semgrep checks were repeated with the same results. Sixteen of the original eighteen files are byte-identical. The old manifest has digest `7a4fc0cc8d9330956844140ead17758db89b569bd7889072f6e70818e0aa4d0a`.
- Product behavior, onboarding styles, origin checks and the runner were unchanged in this correction. Packaged retest and the cleanup of the coordinator's earlier isolated trial remain central.

### Packaged enrollment follow-up

The coordinator's next disposable macOS arm64 trial completed the signed grant but could not retire the unpaired launch. The numeric reporter correctly kept the original failure coordinate at `local-folders.ts` line 304. A separate diagnostic package showed a 5006 ms ownership probe followed by a 5004 ms retirement probe. Neither established current status, so no shutdown was sent. The supervisor correctly kept the live owner. The cause was a shared status response that waited for CLI discovery before returning the owner proof.

- A temporary local experiment used synthetic receipts, the configuration store with a test cipher and the real local control protocol. It reached shutdown both before and after the first successful poll. With two unavailable replies, the extra experiment reproduced the missing shutdown. The supervisor source and test are byte-identical to the previous cut.
- Added regression coverage in `apps/local-runtime/src/daemon.test.ts`. An unresolved synthetic adapter blocked the desktop snapshot at line 2218 in the red test. The service response correctly waited. The name filter `cold adapter detection` first produced 1 failed and 1 passed in 1.82 s, then 2 passed in 1.80 s. It excluded 234 unrelated tests in each run.
- In `apps/local-runtime/src/daemon.ts`, management for a verified desktop returns current ownership, connection, session and hold state independently of discovery. Only fresh cached runtime metadata is attached. The onboarding UI shows its existing checking state during discovery. Repeated status polls do not start parallel detection. Service and direct CLI status still await their normal inventory. Current control proof, process and lease checks, timeouts, retirement and private pipe handling remain unchanged.
- The final `review WR-03: shutdown and runsFromFolder over the control socket` selection passed 5/5 in 2.34 s, including expiration and refresh of the cached inventory and live hold acquisition and release. This filter excluded 231 unrelated tests. The four desktop files from the preceding follow-up passed 131/131 in 2.39 s. Local runtime and desktop typechecks passed independently in 5 s and 3 s respectively. The two-case listing, Biome and Semgrep checks again passed with the same counts.
- Only the two daemon files changed relative to the fixture correction, which had combined digest `1fcfc8026d9615c9c96b4840cbf5193517aa2a4865855642c55af99a6b3528a1` and manifest digest `2d4a0831ff781f39b688ca1e2ead181496eff2e514da720ac134e0a594194f7c`. The coordinator owns the uninstrumented packaged rerun and the full combined verification.

## Deviations from plan

- **Rule 1 — publication race.** Added `apps/local-runtime/src/local-folders/writer.ts` to check the current lock and live channel after the asynchronous staging read.
- **Rule 2 — point-of-shutdown validation.** Extended `packages/contracts/src/local-control.ts`, its test, `apps/desktop/src/main/supervisor.ts` and `apps/local-runtime/src/daemon.test.ts`. A released idle hold can no longer authorize the delayed shutdown. No folder content, path or consent was added to management IPC.
- **Rule 3 — packaged fixture compatibility.** Updated `apps/desktop/e2e/support/local-folders.ts`, `scripts/e2e-isolated.sh` and `scripts/e2e-profiles.test.mjs` to use signed review, ordinary adoption and the private loopback issuer. A broad selection keeps the private pairing reporter. An explicit ordinary folder web selection retains the list reporter.
- **Rule 1 — delayed desktop status.** Separated live desktop lifecycle checks from slow CLI discovery within the two existing daemon paths.
- All eight extra files were coordinated before editing. No change to the Work Zone query follow-up or central planning files.

## Threat flags

| Boundary | Change | Guard |
| --- | --- | --- |
| Local control | An optional UUID accompanies a guarded shutdown. | Existing authenticated control, fresh instance proof, exact idle receipt and final synchronous validation. |
| Disposable fixture | The packaged desktop uses the existing loopback switch as the signed API origin. | Explicit host opt-in, dedicated projects, checked ports and selected generated environment. The override applies to the API child alone. Ordinary web, storage and test clients retain their own addresses. |

## Packaged macOS verification

The first packaged run exposed a wait for an inactive onboarding step. After that correction, enrollment finished before a cold adapter inventory. Two consecutive lifecycle reads took 5.006 and 5.004 seconds. Both exceeded the existing five-second deadline. A separate diagnostic package collected numeric transitions on a synthetic profile. None of its instrumentation is in the accepted package.

After moving adapter discovery off the desktop status path, a fresh ad hoc macOS arm64 package passed both host scenarios in 97.699 seconds with one attempt each. The private folder picker passed in 60.440 seconds. The second case exercised reading, searching, approving the exact edit, narrowing rights offline and revoking in 36.546 seconds. The app used a synthetic account, the mock macOS keychain and the dedicated local service. No test daemon remained connected after teardown. The same 6,932 source inputs matched before and after the run. The host source digest is `c93a57d5fd80ac8f1516713ed9bcde5712c75b4309bf3a9e421538b178a0e9f3`.

The combined transfer adds the two query files already exercised in the 09-16 browser repeat. Their results remain separate from the packaged run. The 20-path transfer digest is `ca210c4f0da80ae8e2c05afe5865df8be44a39cdff8cbd42d17cab31e3f8ec0c`.

## Remaining gates

Linux needs a disposable session and protected keyring. Windows folder operations remain unavailable. The macOS fixture does not qualify production keychain behavior, signing, notarization or another operating system. The combined release candidate still requires `pnpm verify` before any commit.

## Self-Check: PASSED

Checked the 18 delivered file hashes, both incremental donor records, the two additional web paths, the final package and source checks, both completed test records and the clean exit. Rechecked the original focused results and manifest. Deployment and platform-specific acceptance remain separate.
