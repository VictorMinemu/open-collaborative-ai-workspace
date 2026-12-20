---
phase: 09-desktop-shell-and-adapter-hardening
plan: "12"
subsystem: work-zone
tags: [local-runtime, checkout, adapters, lifecycle, native-guard]
requires:
  - phase: "09-03"
    provides: Adapter lifecycle and permission checks
  - phase: "09-04"
    provides: Physical checkout identities and native admission
  - phase: "09-08"
    provides: Guarded Claude Code and Codex launch paths
  - phase: "09-09"
    provides: Persistent checkout binding and restart selection
  - phase: "09-38"
    provides: Reviewed service binaries and fixed package pins
provides:
  - Session, daemon instance and generation checks across asynchronous checkout operations
  - Lifetime tracking through supervised native adapter launches
  - Independent synthetic writer, restart and transfer races
affects: ["09-15", "09-16", "09-28", "09-37", "09-38"]
tech-stack:
  added: []
  patterns: [generation checks, private launch barrier, independent writer claim, fail-closed retirement]
key-files:
  created:
    - apps/local-runtime/src/checkout-lifetime.test.ts
  modified:
    - apps/local-runtime/native/checkout/main.c
    - apps/local-runtime/native/checkout/service-inputs.json
    - apps/local-runtime/scripts/checkout-matrix.mjs
    - apps/local-runtime/src/checkout.ts
    - apps/local-runtime/src/claude/claude-runtime.ts
    - apps/local-runtime/src/codex/codex-runtime.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/session-files.ts
key-decisions:
  - "A stale asynchronous completion cannot retire another generation. Admission waits for all transfers and a confirmed writer exit."
  - "Publish a second physical claim before adapter execution. Keep the claim on ambiguous process death."
  - "Track the owned process tree without relying on inherited file descriptors, process group emptiness or a PID alone."
requirements: ["RUNTIME-10"]
requirements-completed: []
actuals:
  tokens: 145547
  tasks: 2
  commits: 0
duration: "43min"
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 12: Checkout ownership through adapter and transfer retirement

The daemon retains an idle checkout, waits for its own generation to retire and refuses admission while a detached writer can still change the tree. The service bundle contains four reproducible, independently pinned helpers. Local package tests cover installation staging, update compatibility and contention between profiles.

## Revision and execution

- Started at 03:09:13 UTC on 2026-12-15. The first checkpoint ran through 03:49 UTC. Work resumed at 13:10:35 UTC and finished at 13:14 UTC. The duration excludes the pause for coordinator builds. The coordinator supplied a private offline snapshot of graph-0818 through 08-18 and 09-09. Node 24.22.1, pnpm 12.8.1, one Vitest worker and the shared local build slot were used. The host was Darwin arm64.
- The nine existing inputs had SHA-256 `84e5c9589951bdae840d2eda69c73eaa9905b22e0dc3f5e689ef0ad6c051627f`. The eight initial changes had SHA-256 `7c7667d41b4c6d5157b1932063b74295c505a8fe945afff05cff3205625f735c`. The ten final source paths have SHA-256 `3acef30ed4b9964b5167f2c9a33a8994a75470aa23859e47d24e3fd5da3752a5`. Each digest uses sorted relative path, NUL, raw bytes, NUL, excluding this summary. The unified diff measured 582,187 characters, or 145,547 units, including all four encoded binary replacements.
- All inputs were local. The tests used temporary projects, synthetic processes, isolated profiles, test providers and loopback fixtures. No credentials, real repositories, installed services, external CI, publication or deployment were involved. No repository metadata, staging, commits, shared planning edits or package changes were made.

## Task 1

The daemon checks ownership and project registration again after waits, binds callbacks to their admitted session and keeps its checkout across idle, reconnect and update attempts. An old completion cannot stop a successor. Terminal callbacks wait for matching runtime cleanup. Shutdown includes launches that finish after the first stop request. A running transfer counts against the update hold independently of a model turn.

A write rechecks the selected tree and the generation before directory creation, each write, file permission changes and final publication. The private part must retain its physical identity. Failure cleanup preserves an unrelated replacement at the same name. A held transfer and a supervised writer exercised the same physical checkout. The first writer made one initial mutation. An update hold failed with zero active turns. A contender lost once before cleanup and once after the part was removed. One final writer mutation and confirmed exit preceded the single successful successor launch.

## Task 2

The daemon binds its launch authority to the original in-memory options. The real Claude SDK spawn callback is single use and expires with its query. Codex starts and resumes through the same guard. The verified companion admits a distinct overlapping record under the locked owner generation, rechecks the sponsor, physical directory and control pipe, then allows execution. The adapter arguments and environment travel over a bounded private channel. Control messages signal only an unreaped direct child. A failed or missing retirement confirmation cannot grant a new writer.

On Linux the helper requires the kernel child subreaper facility and waits for all adopted children. On Darwin it installs process event watches before exec, checks parent, owner and start time on registration, and observes descendant forks and exits. An unused Mach RPC slot on the dedicated helper supplies a supplementary inherited reference. No existing registration is replaced. The helper never attaches to another application. Loss of that reference alone cannot authorize release. Tests exercise an occupied registration, a child born before registration, a missing fork attribution, simulated PID reuse, descendants with and without inherited descriptors, delayed termination, owner loss during launch and a killed supervisor with a surviving writer.

A missing handle, ambiguous fork, unsupported platform, unavailable monitor or damaged identity fails closed. An unresolved record can require explicit recovery after a supervisor dies. Darwin process notifications may coalesce and descendants may shed inherited state. Completeness under arbitrary native workloads remains a qualification gate. Windows has no supervised writer implementation in this revision and must refuse writer activation. Non-native platform table checks do not establish kernel behavior.

## Test-first evidence

| Selection | Initial outcome | Follow-up |
| --- | --- | --- |
| Daemon, lifetime and file tracer | Six failed and 241 passed in 60.43 s. After correcting the local control fixture, all six selected failures reproduced in 3.11 s. They covered unguarded publication, double arming, missing retirement and a stale wake. | 247 passed in 64.34 s and the independent tracer repeat passed 247 in 63.25 s. |
| Lifetime and real adapter entry points | Three failed and 431 passed in 7.14 s. The isolated owner could not launch a supervised writer. | 437 passed in 8.30 s before expanded controls. |
| Private part, binding and retired SDK callback | Three failed and ten passed in 3.09 s. | 13 passed in 3.02 s. |
| Transfer with no turn and late launch during shutdown | One focused failure each in 1.65 s and 1.54 s. | Each passed in 1.62 s and 1.65 s. |
| Unavailable platform selection | Five failed and 14 passed in 3.75 s. | 19 passed in 3.79 s. |
| Moved private part | Both focused checks failed in 0.759 s. A write and a permission change reached a moved part. | Both passed in 0.854 s. |
| Distribution | 67 passed in 8.30 s against the previous matching source. | The new source rejected the stale pins, with 65 passed and two failed in 4.90 s. Refreshing the reviewed inputs and fixed pins together restored all 67 tests. |

## Final local verification

Each row used `pnpm exec vitest run --project unit --maxWorkers 1` from the snapshot root. Unqualified file names are under `apps/local-runtime/src/`. Counts overlap across rows. No tests were skipped in these full selections. Focused intermediate runs used name filters and are excluded from final totals.

| Files | Passed | Failed | Time |
| --- | ---: | ---: | ---: |
| `daemon.test.ts`, `checkout-lifetime.test.ts`, `session-files.test.ts` | 268 | 0 | 60.08 s |
| `checkout-lifetime.test.ts`, `claude/claude-runtime.test.ts`, `codex/codex-runtime.test.ts` | 450 | 0 | 9.24 s |
| `checkout.test.ts`, `checkout-binding.test.ts`, `maintenance/app-restart-hold.test.ts`, `maintenance/gate.test.ts` | 61 | 0 | 9.08 s |
| `maintenance/{all-gates,supervision,maintenance,self-update-job,folder-self-update}.test.ts` | 118 | 0 | 9.53 s |
| `bundle.test.ts`, `maintenance/self-update.test.ts` | 67 | 0 | 10.59 s |
| `daemon.test.ts`, `codex/codex-runtime.test.ts`, `packages/contracts/src/runtime-controls/inventory-doc.test.ts`, `apps/api/src/modules/work-session/inventory-parity.test.ts` | 469 | 0 | 66.73 s |

- `pnpm --filter @ocw/local-runtime run typecheck` passed in 3 s. Biome checked all seven TypeScript files, the assembly script and service input. `node --check` passed on the assembly script. The pinned offline Semgrep 1.178.0 scan checked nine sources, with zero findings and zero errors.
- `pnpm --filter @ocw/local-runtime build:bundle --out <private-output> --commit 4cd8c086e1424fed89e8b11987537f70316bade8` passed. The local bundle was 5,566,340 bytes with SHA-256 `6eb454bc711debb6728e2bb0aa29daec0a3a073c68b8005a0729c5c7495ac086`. The parent commit identifies provenance. The measured source digest and embedded marker identify these uncommitted inputs. The header, executable, manifest, source stamp and byte digests matched.
- Adding `--require-checkout-matrix --checkout-matrix native/checkout/service-inputs.json` to the pinned bundle command produced a 5,743,009-byte service bundle with SHA-256 `043396b4c052675407687dcb03494323c75dcb5f84b4a85ae2ac3ca24c48c29a`. Its native bytes matched all eight independently built executables. The header and manifest contained identical target metadata.
- The wave originally passed 468 of 469 in 60.25 s. One inventory check encountered outdated RUNTIME-05 wording. The coordinator authorized using exactly the corrected RUNTIME-05 item and trace from the integrated snapshot during the final wave. The test remained unchanged. The temporary `.planning/REQUIREMENTS.md` SHA-256 was `e9b5de55b8f8008a9424b187229db18ca38dc832a90bdbcea415903b4473d827`. After the run, the original bytes were restored and verified at `26ea23daf89fec4b4163d19398a1c35344551df4d905e05ad691e07ec88a2773`. The final wave count above uses the corrected planning input. The isolated snapshot alone still has its older wording.

## Native artifacts and open gates

Native source SHA-256 is `503c3ca6d02c334d61158c9e5c03305a3de420b79922063c48db2b5059e5206a`. The two isolated builds per Darwin target matched byte for byte using the 09-38 compiler flags, minimum macOS 13, ad hoc identity and no timestamp. Both passed strict local signature verification, architecture and source marker checks. Their only dependency was libSystem.

| Target | Bytes | SHA-256 | Execution |
| --- | ---: | --- | --- |
| Darwin arm64 | 54,144 | `e81888ea0ce8709207a4f914146d4430cc9b6ca242582c9591b6c7982722e062` | Host harness passed |
| Darwin x64 | 29,776 | `31ca9886ceef3810d4259debfb5fc490f561d5e4c5b8c15f520ddb5726bb830e` | Cross-built only |
| Linux arm64 | 74,168 | `fbdad6eb3ecb910c15b3c58014434238f604112665c7ec7a711854991688d38b` | Six coordinator smoke cases passed |
| Linux x64 | 27,736 | `cdf12eac0848b16bce773f8ff3b85988bdfc2e5f9dce8b40041f20888d65e94e` | Six coordinator smoke cases passed |

Each Linux target came from two isolated builds with matching compiler versions. The coordinator verified the target process architecture and compared the two outputs before running `smoke.mjs` against the first executable. The arm64 run used a native Linux VM. The x64 run used emulation through OrbStack BuildKit. Both passed six cases. This run independently compared each pair, the target header, byte count, digest and embedded source marker before updating all four targets. Each service row changed only the encoded bytes, length, source digest and binary digest. The assembly script changed exactly the five independent pins. The service input SHA-256 is `7829d8f99ac189c22d47d79dd14713d0fd31cb5222c71b03eaaa10bbf493bdba`. The assembly script SHA-256 is `e040d87ee20acaaf8da92a5f2912e3471590e47c95bd62b75ecfd97e9b866210`.

RUNTIME-10 stays open pending installed desktop wake, native qualification across the supported platform and filesystem matrix, and the coordinator’s joined release checks. Compiler output and isolated smoke cases alone do not qualify an installed platform. Require `pnpm verify` on the exact combined tree before any commit.

## Deviations from Plan

- [Rule 1] Added regressions for a delayed launch during shutdown, a moved transfer part and a stale retained SDK callback. All are covered by the passing full selections.
- [Rule 2] With coordinator approval, changed `apps/local-runtime/scripts/checkout-matrix.mjs` alongside the planned service input. A supplied matrix cannot approve its own binaries.
- The offline snapshot carries no repository metadata. Test-first failures and successful reruns were recorded locally. The shared ledger and release gates remain with the coordinator.

## Self-Check: PASSED

Verified the ten files, sorted digest, service bytes, matrix pins, final test receipts and byte-for-byte restoration of the temporary requirements input. The reviewed changes contain no unfinished source stubs. Bundle outputs remained in private test directories.
