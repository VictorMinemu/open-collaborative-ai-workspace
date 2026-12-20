---
phase: 09-desktop-shell-and-adapter-hardening
plan: "05"
subsystem: work-zone
tags: [postgres, drizzle, device-link, checkout, session-events]
requires:
  - phase: "09-01"
    provides: Single execution authority and ordered delivery
  - phase: "09-02"
    provides: Fresh authorization before dispatch and replay
provides:
  - Immutable first checkout evidence with unknown history for legacy sessions
  - Initial command and peer matching under the tenant session lock
  - Versioned checkout negotiation and typed refusal on the current link
affects: ["09-09", "09-15"]
tech-stack:
  added: []
  patterns: [write-once admission, connection-scoped command matching, atomic refusal]
key-files:
  created:
    - packages/db/drizzle/20261216090000_work_checkout/migration.sql
    - packages/db/drizzle/20261216090000_work_checkout/snapshot.json
    - packages/db/src/work-checkout.int.test.ts
    - apps/api/src/modules/work-session/checkout-admission.int.test.ts
    - apps/api/src/modules/device/checkout-negotiation.int.test.ts
  modified:
    - packages/db/src/schema/app.ts
    - apps/api/src/upgrade.int.test.ts
    - packages/contracts/src/session-events.ts
    - packages/contracts/src/device-link.ts
    - packages/protocol/src/index.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/link.ts
key-decisions:
  - "Store only canonical commit, unborn or non-Git observations. A missing observation stays null."
  - "Bind fresh starts to their project internally and strip the binding on every send, including replay."
  - "Only a successful welcome echo and actual command send grant checkout reporting on this socket."
  - "Keep typed contention separate from the revision and settle it with the failed command."
requirements: ["RUNTIME-08", "RUNTIME-10"]
requirements-completed: []
coverage:
  - id: C1
    description: Upgrade and independent app-role transactions preserve the first valid revision
    requirement: RUNTIME-08
    verification:
      - kind: integration
        ref: packages/db/src/work-checkout.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/upgrade.int.test.ts
        status: pass
    human_judgment: false
  - id: C2
    description: The current tenant, owner, device, project and start determine admission before publishing
    requirement: RUNTIME-08
    verification:
      - kind: integration
        ref: apps/api/src/modules/work-session/checkout-admission.int.test.ts
        status: pass
    human_judgment: false
  - id: C3
    description: The actual paired socket must negotiate checkout before capture or typed contention
    requirement: RUNTIME-10
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/checkout-negotiation.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 706746
  tasks: 3
  commits: 0
duration: 24min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 05: Checkout admission and negotiation

**An eligible session records its first verified checkout once. Reconnects cannot replace it, and ordinary session events omit both the revision and the internal command ID.**

## Source and scope

The coordinator's private, non-Git integration snapshot included 09-01, 09-02 and the merged Phase 8 device identity migration. Local tests used synthetic identities, paired WebSockets, disposable PostgreSQL and Redis, and the existing pinned toolchain. No live device, public service, external CI, dependency installation or Git mutation was used.

- Input SHA-256 for the eight existing source files was `e150fabac244b9c3c7c5c1d50334989bce0036217a5d523ee087966758f0d3b6`.
- Final SHA-256 for the thirteen paths in the front matter is `e2d05a3ecff76ed73b4859e6670d09fa06d055b5b9b49774623bd120bdcf7fea`. Each sorted relative path is followed by NUL, the file bytes and NUL. This summary is excluded.
- The realized unified diff measured 2,826,982 characters, or 706,746 units at four characters each. Excluding the generated Drizzle snapshot leaves 66,292 characters, or 16,573 units.
- Started 01:46:09 UTC and completed 02:09:50 UTC on 2026-12-15.

## Accomplishments

1. The two nullable columns preserve unknown history through upgrade. Database checks reject arbitrary keys, malformed hashes and invalid recovery menus. The trigger blocks edits and clearing after capture and binds a conflict to a failed start on the same tenant, device and session. Tests cover a clean install, upgrade, transactional schema rollback, concurrent writers, app-role access and a foreign tenant.
2. The service accepts a strictly paired start ID and observation under the session lock. It checks the latest start, registered project, live device owner, runtime and session. A restart, pre-upgrade command, prior start without evidence, invalid report or mismatched connection cannot create an admission. Only a valid first observation advances the sequence, emits a redacted start and records the device audit.
3. Checkout version 1 requires an explicit offer and echo. The hub records eligible starts only after a successful send on the ready socket. Session start payloads carry the selected version only for those starts. A fixed negative acknowledgement can convey `checkout_busy` and a committed-repository flag. The API settles that failure and its marker in one transaction. An ordinary human in-place start can retain a recovery choice. Bots and requested worktrees receive no recovery authority. Replacement tests hold the session lock through both an admission and a refusal. Replay to a legacy connection excludes the extension.

## Migration lineage

The reserved `20261216090000_work_checkout` slot follows `20261216080000_device_identity`. The sole new snapshot `90227dde-d447-44f2-9e59-6e6ef3dd1328` names `c14fee60-92d3-4bca-a56e-00c9f9f89873` as its only parent. The catalog has 100 distinct snapshot IDs and one tip. The original 99 migration and snapshot pairs retain SHA-256 `c330f1c396c2bc1e898250e25b7aa2fcba4d94615726fe9d1632232688a5ae95`.

## Local verification

All selected tests ran with one worker. The integrations ran serially under the coordinator's PostgreSQL slot. Generation and typechecks used the shared TypeScript slot. Vitest timings exclude time waiting for a slot.

| Selection | Before implementation | Passing result |
| --- | --- | --- |
| 1. Migration and upgrade | 8 failed and 42 passed in 18.09 s. The new tip, columns and catalog entries were missing. | 50/50 in 17.45 s. The mandatory tracer repeat passed 50/50 in 19.89 s. |
| 2. Contracts | Existing 65/65 passed in 844 ms | 65/65 in 847 ms |
| 2. Admission, resume and provenance | 7 failed and 26 passed in 43.15 s. The version was absent, unsolicited observations advanced state and the first verified base was missing. | 33/33 in 43.14 s |
| 3. Real paired sockets, admission, resume and drain | 7 failed and 25 passed in 44.88 s. Welcome lacked checkout and a typed refusal could be handled as an ordinary failure. | 32/32 in 45.09 s. The expanded repeat passed 33/33 in 51.36 s. |
| Final unit groups | Runtime producers and contract consumers | 448/448 in 55.40 s, then 65/65 in 940 ms |
| Final joined database group | Compatibility and authorization plus upgrade, schema and event provenance | 156/156 across 12 files in 115.49 s |

The final selections cover 513 unit tests and 186 distinct integration tests across 20 files. The three ordered-drain tests ran in both final database selections and count once in that total. No tests were skipped.

```sh
pnpm --filter @ocw/db generate --name work_checkout
pnpm exec vitest run --project integration --maxWorkers 1 packages/db/src/work-checkout.int.test.ts apps/api/src/upgrade.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/contracts.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/checkout-admission.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/work-session/event-provenance.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/checkout-negotiation.int.test.ts apps/api/src/modules/work-session/checkout-admission.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/device/drain.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts packages/db/src/work-checkout.int.test.ts apps/api/src/upgrade.int.test.ts apps/api/src/modules/work-session/event-provenance.int.test.ts
pnpm --filter @ocw/db --filter @ocw/contracts --filter @ocw/protocol --filter @ocw/api --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck
```

The final five-package typecheck passed in 47 s including lock time. `pnpm exec biome check` passed on all eleven TypeScript paths with seven existing informational template suggestions in unrelated schema lines. Offline Semgrep 1.178.0 with `.semgrep/rules.yml` scanned those files and the new SQL with zero findings and zero errors. The generated JSON snapshot was checked separately for lineage.

## Deviations from Plan

- The migration owner reserved the timestamp before generation. The locally generated directory was renamed to that slot, and the SQL gained the immutable admission and failed-command trigger. No older migration changed.
- The first interim API typecheck saw the concurrent 09-08 runtime control fixture before its owner completed that type. The database and API repeat passed. A later typecheck caught a private type import. The session service now derives the type from the public handler contract. No extra paths were needed.
- Task 3 completed the wire schemas and the initial payload version in the shared contract files from task 2. A held-refusal replacement regression complements the held-admission test. The hub strips the server-only project ID at the final send boundary even when hydration is unnecessary.

## Remaining gates

RUNTIME-08 and RUNTIME-10 stay open. Plan 09-09 owns the actual daemon producer, on-device checkout selection and revision retention. Plan 09-15 owns the recovery actions, live eligibility checks and end-to-end contention flow. A retained marker alone grants no recovery action. Device qualification and the combined phase review are pending. The coordinator owns shared planning state and the exact-tree local `pnpm verify` before any commit. No task or metadata commits were made.

## Self-Check: PASSED

The summary parsed, all thirteen paths exist and independent SHA-256 checks reproduced the source digest. The 100-snapshot graph has one reachable history including earlier merges. The changed lines contain no new stubs, skipped tests or live credentials.
