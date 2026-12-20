---
phase: 11-work-zone-ui
plan: "16"
status: complete
subsystem: work-zone
tags: [work-zone, prompt-files, queue, device-link, privacy]
requires:
  - phase: 11-07
    provides: "Queue revisions, edit conflicts and independent prompt permissions"
  - phase: 11-13
    provides: "Checked session file authority and one-use device intents"
provides:
  - "Ordered host file selections bound to a session checkout and prompt operation"
  - "Dispatch and relay authorization with private queue, history and output handling"
affects: [11-17, 11-18, work-session, device-link]
tech-stack:
  added: []
  patterns: [Ordered sealed references, lease revalidation, author-only projection]
key-files:
  created:
    - apps/api/src/modules/work-session/prompt-references.int.test.ts
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/session-files.ts
    - apps/api/src/modules/work-session/controller.ts
    - apps/api/src/modules/work-session/history.ts
    - apps/api/src/modules/work-session/host-files.ts
    - apps/api/src/modules/work-session/prompt-identity.ts
    - apps/api/src/modules/work-session/queue-order.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/modules/work-session/steer.ts
    - apps/api/src/modules/work-session/transcript.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - "Keep file selections separate from prompt text and recheck the live checkout after each device wait."
  - "Withhold partial output during reference turns and preserve checkpoint offsets."
requirements: [WZUI-08]
requirements-completed: []
duration: 37min
completed: 2026-12-16
actuals:
  tokens: 28490
  tasks: 3
  commits: 0
---

# Phase 11 Plan 16 · Authorize host file selections through dispatch and replay

**A person can send an ordered selection of up to ten files from the active checkout. The API verifies the selection at submission, dispatch and delivery and limits the queued file names to the authorized author.**

## Behavior and trust boundaries

1. The existing prompts route binds `hostFileRefs` to the operation identity separately from text and attachments. The checkout generation and 1–10 distinct sealed handles must match a current host selection. The API rejects repeated identities and normalized paths. A human must have prompt rights, any required queue rights and both lookup and reference capabilities. Slash commands, steer, interrupt, bot submissions, new sessions, folders, offline hosts and lookup-only sessions cannot include selections. A lost selection returns HTTP 409 `file_unavailable`.
2. Device validation waits outside the ordered handler. The queue arbiter checks the row version, queue revision, author, audience, ordered references, device lease and signing connection before claim and final relay. Only a confirmed resume on the same checkout can rebind the command. The durable command retains a private digest and requires the negotiated reference envelope. Failed validation cannot silently send the text by itself.
3. An authorized author can read relative paths and expirations in queued detail. Versioned edits preserve the order and attachments. Cancellation requires no new file read. During a reference turn, the service withholds partial assistant and terminal output to protect names split across frames while retaining byte offsets. It withholds final output matching a selected basename or identity. Other final text remains visible.

The eleven planned files need three additional changes. The queue order predicate preserves file eligibility. The session file handler binds the signed response and verifies the lease. The device hub checks readiness, relays the validated row and returns path-free failure receipts.

## Test-first evidence and deviations

- Submission initially returned HTTP 400, failing the first case in 16.37s. The accepted request passed in 15.98s. All five rejection cases passed in 18.64s. The three-file group passed 18/18 in 38.61s and again in 47.02s.
- The dispatch validation case timed out in 22.81s with five other cases filtered. Deferring the wait let it pass in 16.26s. A later run stopped with one failure and seven passes in 30.83s. The reconnect fixture uses the existing 500ms test grace and the arbiter checks the prior link pending confirmed resume. Both selected reconnect cases passed in 19.46s with 13 filtered. The subsequent selection passed 18/18 in 31.08s.
- Author detail first lacked its selection in 19.72s and a synthetic echo reached search in 23.23s. The edit selection failed one of two cases in 19.50s. Author projection and output checks addressed disclosure. The small image assertion now compares the original bytes. All three focused cases passed in 25.61s with 21 filtered.
- The first full privacy group passed 57/60 in 123.69s after reaching the default 30-search allowance. The synthetic fixture uses an allowance of 100, following the editor tests. Production defaults stayed unchanged. The separate HTTP 429 case passed.

| Unfiltered group | Passed | Seconds |
| --- | ---: | ---: |
| Six integration files covering dispatch, ordering, device checks, reconnect, drain and steer | 79/79 | 164.49 |
| Daemon and session inventory | 287/287 | 103.05 |
| References, history, viewer fields and terminal, including 26 reference cases | 60/60 | 89.13 |
| Images, prompt files, host files and queue version | 31/31 | 88.63 |

These overlapping groups had no skips. Contracts and API type checks passed in 3s and 43s. Biome checked all 14 paths in 0.165s. The later signed browser selection in 11-18 retains these 14 file hashes. Its separate results belong to that plan.

## Reproduction commands

Run from the workspace root. The commands omit private scheduling, reporter and output settings. Each selection can overlap earlier ones.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts apps/api/src/modules/work-session/prompt-files.int.test.ts apps/api/src/modules/work-session/queue-version.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts -t 'validates behind'
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts -t 'rechecks a pending' --bail 1
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts --bail 1
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts apps/api/src/modules/work-session/relay-order.int.test.ts apps/api/src/modules/device/session-files.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/device/drain.int.test.ts apps/api/src/modules/work-session/steer.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/session-inventory.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts -t 'authorizes a fresh|preserves linked images' --bail 1
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts -t 'authorizes a fresh|keeps runtime references|preserves linked images' --bail 1
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts -t 'keeps runtime references'
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts apps/api/src/modules/work-session/history.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts apps/api/src/modules/work-session/terminal.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/images-dispatch.int.test.ts apps/api/src/modules/work-session/prompt-files.int.test.ts apps/api/src/modules/work-session/host-files.int.test.ts apps/api/src/modules/work-session/queue-version.int.test.ts
pnpm exec tsc --noEmit -p 'packages/contracts/tsconfig.json'
pnpm exec tsc --noEmit -p 'apps/api/tsconfig.json'
pnpm exec biome check packages/contracts/src/work-session.ts apps/api/src/modules/work-session/routes.ts apps/api/src/modules/work-session/controller.ts apps/api/src/modules/work-session/start.ts apps/api/src/modules/work-session/prompt-references.int.test.ts apps/api/src/modules/work-session/host-files.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/work-session/steer.ts apps/api/src/modules/work-session/prompt-identity.ts apps/api/src/modules/work-session/transcript.ts apps/api/src/modules/work-session/history.ts apps/api/src/modules/device/hub.ts apps/api/src/modules/work-session/queue-order.ts apps/api/src/modules/device/session-files.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 14 paths above are compared with the 11-16 preparation graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 113,957 characters. The estimate rounds up after dividing by four and excludes this summary. The log digest uses the same rule on sorted preparation log names and bytes. Duration covers the rounded span of the three recorded task intervals from 19:24:03 to 20:00:45 UTC, including waits. Later coordinator checks fall outside that measure.

- Existing inputs SHA-256 `508148ac91fecae96e748777b864477120475a3a2628431d9b2a5590dc0a159a`
- Source SHA-256 `5c7571321fad48f92badf3facfb944e326cd128081512d5fbc9e15c7aefb7e81`
- Per-file manifest SHA-256 `a8c66132a707b0e97b8968f4da2eecb594e42e055cdc27db55df765aa7c04003`
- Baseline graph SHA-256 `d09d108b9f5fc1726f1e7f89fc85c1ce10e0b661516f9ac9202299a6934b2f2a`
- Combined source graph SHA-256 `7383965473fccdfb1baaa0c7c0809d077a440be2a91d83c95b1af5cad0f3e799`
- Aggregate of 23 preparation logs SHA-256 `fae966795f996c48ceda3e3259ef0355c0a81159d5089fbc236f29b3145f21c8`

## Remaining checks

The integration cases use signed test devices and synthetic local files. Real provider output, adapter execution and native operating-system behavior remain unverified by this selection. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 14 source hashes and the aggregate against the combined source graph. Matched 20 test and Biome logs to their named commands. The three compiler status logs share a two-command record for the contracts and API projects. The earlier API status has no separately named command record. Verified that all 14 paths also match the later signed mentions graph.
