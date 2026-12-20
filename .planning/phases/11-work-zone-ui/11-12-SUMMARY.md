---
phase: 11-work-zone-ui
plan: "12"
status: complete
subsystem: work-zone
tags: [queue, file-references, database, local-runtime, editor]
requires:
  - phase: 11-09
    provides: "Exact host selection validation under current viewer and device authority"
provides:
  - "Additive queue storage and a negotiated command for selected file references"
  - "Separate one-use editor intents with no remote launch authority"
affects: [11-13, 11-16, 11-17, work-session, device-link]
tech-stack:
  added: []
  patterns: [Additive nullable migration, strict command variant, revalidation after uploads]
key-files:
  created:
    - apps/api/src/modules/work-session/session-editor.int.test.ts
    - packages/db/drizzle/20261216110000_work_prompt_references/migration.sql
    - packages/db/drizzle/20261216110000_work_prompt_references/snapshot.json
    - packages/db/src/work-prompt-references.int.test.ts
  modified:
    - apps/api/src/app.ts
    - apps/api/src/modules/device/index.ts
    - apps/api/src/modules/device/session-files.ts
    - apps/api/src/modules/work-session/host-files.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/upgrade.int.test.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/session-inventory.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/work-session.ts
    - packages/db/src/schema/app.ts
    - packages/protocol/src/index.ts
key-decisions:
  - "Store only bounded relative selection evidence and bind it to the checkout generation."
  - "Require independent negotiation for reference commands and fresh authority for each editor purpose."
requirements: [WZUI-08, DESK-07]
requirements-completed: []
duration: 29min
completed: 2026-12-16
actuals:
  tokens: 739254
  tasks: 3
  commits: 0
---

# Phase 11 Plan 12 · Preserve selected files through upgrade and local dispatch

**The queue can retain selected file identities separately from typed text. The daemon verifies the current file again before handing a prompt to an adapter.**

## Migration and rollback

The previous chain ended at `20261216104000_work_archive`. The recorded generation command was `pnpm db:generate --name work_prompt_references`. The new slot is `20261216110000_work_prompt_references`. All 210 prior migration files retained their hashes. The 106 snapshots have one tip. Snapshot `dc727801-7fab-4fc5-bfb7-e8e154d52740` has the sole parent `d3a2fc10-ec53-44e2-83e6-1ec7a0582b39`. The upgrade inventory places this slot immediately after the archive migration.

Comparing the last two snapshots added only `host_file_refs` and `work_prompt_host_file_refs_ck`. Existing rows have no selections. Older writers can omit the nullable column. A populated queue keeps its ordering, authorship, attachments and edit rights. The application-role checks include tenant isolation. The 2,746,455-byte snapshot accounts for most of the diff estimate.

Before rolling back a reader, pause reference admission and hold or safely cancel pending, in-flight and retryable work carrying references. Confirm older workers cannot receive those rows. Keep the additive migration. Admission and dispatch require the checks in 11-16.

## Behavior and trust boundaries

- A stored selection binds the checkout generation to one through ten distinct relative names and identities with expiration. Handles, contents and complete inventory stay out of the queue. Typed text and attachments retain their existing representation.
- Plain prompts keep their original shape. The versioned reference command nests the prompt and requires the selection set and generation. A legacy decoder cannot consume it as ordinary text. Lookup and upload capability alone grant no reference support. The original connection must negotiate the feature in both directions.
- The daemon validates the active lease before effects and checks identity, eligibility and expiry again after attachment preparation. Only the adapter input receives the delimited literal names. A stale target, replacement, unsupported peer or steer request produces no reference-bearing adapter call.
- The authenticated installed desktop can request availability or a separate open intent for VS Code or Cursor. A private binding expires within 30 seconds and sooner if file or device proof expires. The consumer rechecks the live viewer, login, owner, connection and exact selection before atomic consumption. An eligibility decision or a remote request alone cannot launch anything. Ordinary renderer lookup remains limited to search and validation.

## Test-first evidence

| Selection | Initial failure | Passing evidence |
| --- | --- | --- |
| Populated upgrade | One focused failure in 33.62s, then 3/61 in 115.68s | Clean database 2/2 in 9.97s. Tracer 61/61 in 101.26s and 90.15s. |
| Reference command and adapters | 8/8 focused cases failed in 12.19s | Focused 8/8 in 20.75s. Three full unit files passed 301/301 in 110.74s. |
| Editor authority | 7/7 failed in 18.85s | Three integration files passed 19/19 in 50.37s. Six files passed 47/47 in 76.91s. |

The populated reproduction filtered fifty unrelated cases. Each focused adapter run filtered 293. A full unit attempt failed nine existing self-update fixtures in 152.96s because the temporary root was inside the home directory. Moving those fixtures to a private operating-system temporary directory preserved the guard. The last three full groups cover 409 cases without skips, counting the tracer once and the expanded editor group once.

Database, contracts, protocol and runtime types passed in 3s, 3s, 2s and 3s. The first API type check failed in 51s. Typing the test header collection explicitly restored the API check in 44s. Biome checked sixteen TypeScript paths in 351ms with seven pre-existing informational suggestions.

## Deviations and ownership

The fourteen planned paths required four additional joins in API startup, the work-session routes and both public module indexes. They preserve the installed-client boundary and public exports. The following editor preparation graph contains all eighteen source hashes.

The later desktop graph retains nine of eighteen hashes. Device session files, host files, routes, the editor test, daemon, inventory, the two work-session and device contracts and the protocol facade changed during integration. The separate signed mentions profile in run 207 used another graph and also retained nine of eighteen hashes. Its browser results are outside the database, adapter and issuer totals above.

## Reproduction commands

Run the selected checks from the workspace root with disposable database, Redis and filesystem fixtures. The migration generation command above records the original operation. The checks below use the existing migration.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts -t 'a populated Phase 10 queue'
pnpm exec vitest run --project integration --maxWorkers 1 packages/db/src/work-prompt-references.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts packages/db/src/work-prompt-references.int.test.ts apps/api/src/schema-guard.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/session-inventory.test.ts packages/protocol/src/index.test.ts -t 'selected prompt references'
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/session-inventory.test.ts packages/protocol/src/index.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/session-editor.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/session-editor.int.test.ts apps/api/src/modules/work-session/host-files.int.test.ts apps/api/src/modules/device/prompt-origin.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/session-editor.int.test.ts apps/api/src/modules/work-session/host-files.int.test.ts apps/api/src/modules/device/prompt-origin.int.test.ts apps/api/src/authz.int.test.ts apps/api/src/desktop-origin.int.test.ts apps/api/src/modules/work-session/work-session-coverage.int.test.ts
pnpm exec tsc --noEmit -p packages/db/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p packages/protocol/tsconfig.json
pnpm exec tsc --noEmit -p apps/local-runtime/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check packages/db/src/schema/app.ts apps/api/src/upgrade.int.test.ts packages/db/src/work-prompt-references.int.test.ts packages/contracts/src/device-link.ts packages/protocol/src/index.ts apps/local-runtime/src/daemon.ts apps/local-runtime/src/session-inventory.ts apps/local-runtime/src/daemon.test.ts packages/contracts/src/work-session.ts apps/api/src/modules/work-session/host-files.ts apps/api/src/modules/device/session-files.ts apps/api/src/modules/work-session/session-editor.int.test.ts apps/api/src/modules/work-session/routes.ts apps/api/src/app.ts apps/api/src/modules/device/index.ts apps/api/src/modules/work-session/index.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 18 paths above are compared with 11-09. The size includes the entire generated migration snapshot. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 2,957,015 characters. The estimate rounds up after dividing by four and excludes this summary. The log digest uses the same rule on sorted preparation log filenames and bytes. Duration covers the rounded span of preparation receipts from 18:30:13 to 18:58:52 UTC, including waits. Separate coordinator checks fall outside that measure.

- Existing inputs SHA-256 `6e5e8ff6c1b73eb17549955687491bd64d73028c6b69d4c0af81cb1f9fce9769`
- Source SHA-256 `e5b7bcc6295b780a66449409f32bb24b8760392c221f1e341b63e346b640ec3f`
- Per-file manifest SHA-256 `a575d9d5a97c7efdbb2aed3cf6880aeb3197b04a734cd5b94e53d69bc436dcdb`
- Baseline graph SHA-256 `0b1fb80b56b377e40495d2a2a97b10d05ecbc12810d5d3e6131c7af387072988`
- Aggregate of 22 preparation logs SHA-256 `f22303ad79aee064a3de07caf29960602c8a47456cb0598d9e9c86fa8f0125a3`
- Prior migration manifest SHA-256 `327d20cf5b9c452ef8229b5e6763064a12594d5ee42ac109c7a19eb2f0a5f093`
- Migration SQL SHA-256 `ace08645065954d82f67f5c13006d02438ac944e259fdc7a857d0f052b686cba`
- Next editor preparation graph SHA-256 `c951fe0705be40bbb571329174de8626caed903225c5022225f96b2622581d7b`
- Later desktop graph SHA-256 `7383965473fccdfb1baaa0c7c0809d077a440be2a91d83c95b1af5cad0f3e799`
- Separate run 207 source graph SHA-256 `c5d7063c079d368ba5e2e2bce787ca1c0c5e28533b38bbc5064383b39500a201`

## Remaining checks

The signed editor exchange, mixed-client admission, installed desktop and native launch checks have separate scopes. This isolated result does not authorize product activation. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 18 source hashes, the source aggregate and the 22 preparation logs. Rehashed the 210 previous migration files, checked the snapshot ancestry and schema delta and matched every preparation path to the following editor graph.
