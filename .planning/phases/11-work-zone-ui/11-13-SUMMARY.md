---
phase: 11-work-zone-ui
plan: "13"
status: complete
subsystem: work-zone
tags: [desktop, local-runtime, device-link, editor, authorization]
requires:
  - phase: 11-12
    provides: "One-use editor challenge tied to an exact selected file and authenticated owner"
provides:
  - "A separately negotiated editor claim and receipt on the signed Device Link"
  - "A supervised desktop operation with fixed VS Code and Cursor destinations and tested launch decisions"
affects: [11-17, 11-19, 11-20, desktop, local-runtime]
tech-stack:
  added: []
  patterns: [One-use device confirmation, pinned application registration, bounded local control]
key-files:
  created:
    - apps/local-runtime/src/session-editor.test.ts
    - apps/local-runtime/src/session-editor.ts
    - docs/adr/0093-work-zone-host-editor.md
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/device/session-files.ts
    - apps/api/src/modules/work-session/session-editor.int.test.ts
    - apps/desktop/src/main/control-client.test.ts
    - apps/desktop/src/main/control-client.ts
    - apps/local-runtime/src/control-socket.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.ts
    - apps/local-runtime/src/session-inventory.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/local-control.test.ts
    - packages/contracts/src/local-control.ts
    - packages/protocol/src/index.ts
key-decisions:
  - "Require a fresh purpose-specific challenge and a matching positive receipt on the original connection."
  - "Keep launch disabled unless the supervisor can verify the exact registration and final local file."
requirements: [DESK-07]
requirements-completed: []
duration: 19min
completed: 2026-12-16
actuals:
  tokens: 20378
  tasks: 3
  commits: 0
---

# Phase 11 Plan 13 · Confirm editor requests on the executing desktop

**A protected desktop request can reach a test launcher only after the current signed host confirms one exact file and editor. Native activation remains unqualified.**

## Behavior and trust boundaries

- The Device Link negotiates `sessionEditor` version 1 separately. Checkout, lookup, resume and event receipts must also be negotiated. At most four claims are pending per ready link. The hub processes only an authenticated `session.editor.claim` and returns `session.editor.receipt` on the original socket under current authority. Exact file validation runs outside the ordered reader. Prompt-origin handling stays separate.
- The protected management operation binds workspace, owner, viewer, running instance, device generation, purpose, challenge, operation and checkout. The challenge expires within 30 seconds and the local exchange within five. Availability and open each require their own request. Availability can never launch.
- The daemon discards pending authority on replacement, parking, retirement, drain or disconnect. It rechecks the live inventory, regular file, parents and registration after asynchronous work. A stale, replayed or mismatched receipt cannot start an application. There is no automatic retry.
- VS Code stable and Cursor have fixed local destinations. The daemon builds a single escaped URI argument on device. It accepts no caller-supplied executable or alternative handler. The desktop receives only a bounded status. The supervisor must supply a verified registration. Without one the operation returns unavailable.

## Test-first evidence

| Selection | Failure and correction | Passing evidence |
| --- | --- | --- |
| Signed claim | The first focused run returned an error before exact revalidation in 16.08s. The negotiated claim and original-socket receipt restored the focused case in 14.83s. | Three integration files passed 23/23 in 51.45s, again in 54.74s and after joining in 51.24s. |
| Local management and launcher | A missing command failed schema validation in 1.06s. The corrected control case passed in 1.85s. The separate missing-module run failed collection in 1.33s. Adding the module restored 8/8 in 1.33s. The exhaustive command list then failed 1/124 in 13.07s. | Extending the command inventory restored 127/127 in 12.12s. The final four files passed 132/132 in 12.46s. |
| Desktop client and link | All three selected client cases failed in 1.88s before the caller existed. The next run failed 1/19 in 1.64s. Rotation within one installation restored 19/19 in 1.85s. | The five-file selection passed 125/125 in 32.19s and the final 127/127 in 28.41s. |

The first socket fixture lacked the disposable signer and failed in 2.77s. The corrected fixture exposed a missing negotiated connection in 2.00s. Requiring the resumed link restored 10/10 in 2.86s. Two additional cases for stalled cancellation and in-place registration substitution failed in 1.30s. Releasing interrupted waits and pinning the original registration restored 13/13 in 2.86s.

The complete mandatory selections ran without skips. Focused signed runs filtered ten cases each. The first client reproduction filtered sixteen, each socket reproduction nine and the interruption reproduction eleven. Adjacent inventory passed 9/9 in 1.38s. A separate daemon filter passed 78 selected cases in 31.36s and excluded 200 unrelated cases. The unit groups share files and their counts overlap.

Biome checked sixteen TypeScript paths in 137ms. Contracts, protocol, runtime, API and desktop types passed in 38s, 5s, 7s, 69s and 4s. Runtime and desktop types each passed again in 3s after the registration corrections.

## Deviations and ownership

The fourteen planned paths gained three joins. The device consumer strips only the directional frame tag before validation. The runtime inventory reconstructs and rechecks the exact private identity. The local-control test extends the exhaustive operation inventory. The signed preparation started from all eighteen verified 11-12 inputs.

The later desktop graph preserves fifteen of these seventeen hashes. The device hub and device session-files module changed in the join. The separate signed mentions browser run 207 preserves thirteen. Its editor integration and control-client tests also differ. Browser totals do not count as native launch or signed editor evidence.

## Qualification limits

The checks used synthetic accounts, disposable files, signed connections and launch spies. They opened no application and registered no handler. ADR-0093 remains proposed. Native Windows pipe execution, real registration and publisher verification on macOS, Windows and Linux, OS handoff and the installed primary workspace require separate evidence. These receipts do not establish prior same-build acceptance of installed desktop management and device-origin proof.

## Reproduction commands

Run the following project selections from the workspace root with local disposable fixtures. The commands omit private scheduling and output paths. Keep launch spies in the automated checks.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/session-editor.int.test.ts -t 'delivers a one-use editor receipt'
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/session-editor.int.test.ts apps/api/src/modules/work-session/host-files.int.test.ts apps/api/src/modules/device/prompt-origin.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-editor.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-editor.test.ts apps/local-runtime/src/session-files.test.ts apps/local-runtime/src/control-socket.test.ts packages/contracts/src/local-control.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/control-client.test.ts -t 'desktop editor caller'
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/control-client.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-editor.test.ts -t 'requires a resumed editor socket'
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-editor.test.ts -t 'releases an interrupted|pins the first native'
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/control-client.test.ts apps/local-runtime/src/session-editor.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/control-socket.test.ts packages/protocol/src/index.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-inventory.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts -t 'Daemon <-> Device Link|Control socket|Isolated server and host kind|Effective runtime reports|checkout recovery|verified Git projections|shutdown and runsFromFolder'
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p packages/protocol/tsconfig.json
pnpm exec tsc --noEmit -p apps/local-runtime/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json
pnpm exec biome check packages/contracts/src/device-link.ts packages/protocol/src/index.ts apps/api/src/modules/device/link.ts apps/api/src/modules/device/hub.ts apps/local-runtime/src/device-link.ts apps/api/src/modules/work-session/session-editor.int.test.ts apps/local-runtime/src/session-editor.ts apps/local-runtime/src/session-editor.test.ts apps/local-runtime/src/daemon.ts packages/contracts/src/local-control.ts apps/local-runtime/src/control-socket.ts apps/desktop/src/main/control-client.ts apps/desktop/src/main/control-client.test.ts apps/api/src/modules/device/session-files.ts apps/local-runtime/src/session-inventory.ts packages/contracts/src/local-control.test.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 17 paths above are compared with the 11-12 preparation used by the signed editor tests. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 81,510 characters. The estimate rounds up after dividing by four and excludes this summary. The log digest uses the same rule on sorted preparation log filenames and bytes. Duration covers the rounded span of preparation receipts from 19:01:35 to 19:20:20 UTC, including waits. Separate coordinator checks fall outside that measure.

- Existing inputs SHA-256 `1b1f953fcd0612e90057e36f045495080f982ba324a44b448a196772fa0d98cf`
- Source SHA-256 `d319f0ebf0c27d6ffb2cb5ae84691f1f91bd840a12f197fd199590efef0c80bd`
- Per-file manifest SHA-256 `1785fe95563074d37d86ef599aa3393112ff014b55ad513fdc2b28c6e627c009`
- Baseline graph SHA-256 `c951fe0705be40bbb571329174de8626caed903225c5022225f96b2622581d7b`
- Aggregate of 32 preparation logs SHA-256 `ba640937ad7434487e76829486531342c9bff246c6c2e9ea9948b6fea340a486`
- Inherited 11-12 source SHA-256 `e5b7bcc6295b780a66449409f32bb24b8760392c221f1e341b63e346b640ec3f`
- Later desktop graph SHA-256 `7383965473fccdfb1baaa0c7c0809d077a440be2a91d83c95b1af5cad0f3e799`
- Separate run 207 source graph SHA-256 `c5d7063c079d368ba5e2e2bce787ca1c0c5e28533b38bbc5064383b39500a201`

## Remaining checks

The installed and native checks belong to 11-17, 11-19 and 11-20. The isolated test result leaves activation disabled wherever identity or supervision cannot be established. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 17 source hashes, the source aggregate and the 32 preparation logs. Matched all inherited inputs to the baseline, reconciled the filtered and mandatory selections and compared the later desktop and browser graphs without treating them as native proof.
