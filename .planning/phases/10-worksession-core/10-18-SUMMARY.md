---
phase: 10-worksession-core
plan: "18"
status: complete
subsystem: work-zone
tags: [work-session, device-link, realtime, transcript, recovery]
requires:
  - phase: 10-17
    provides: Viewer-specific detail and ordered execution recovery
provides:
  - Signed assistant segments and committed server checkpoints
  - Bounded UTF-8 ranges, ordered replay and authoritative final messages
  - Cutoff-consistent unfinished answers beyond the session event window
affects: [10-19, 10-20, 10-24]
tech-stack:
  added: []
  patterns: [append-only tenant event stream, negotiated device evidence, committed byte offsets]
key-files:
  created:
    - apps/api/src/modules/work-session/checkpoint.int.test.ts
    - apps/api/src/modules/work-session/transcript.ts
    - docs/adr/0088-work-session-transcript.md
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/local-runtime/src/claude/mapper.test.ts
    - apps/local-runtime/src/claude/mapper.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/device-link.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/session-events.ts
    - packages/contracts/src/work-session.ts
    - packages/protocol/src/index.ts
key-decisions:
  - Keep offsets independent of device receipts, stream positions and command identities.
  - Read unfinished ranges in pages of 32 checkpoint rows at one committed cutoff.
  - Preserve immediate nonstreaming delivery and seal streamed Claude text only at a message boundary.
requirements: [WZ-09, WZ-13]
requirements-completed: []
duration: 34min
completed: 2026-12-16
actuals:
  tokens: 27872
  tasks: 3
  commits: 0
---

# Phase 10 Plan 18 · Recoverable assistant text

A participant can read committed, unfinished answers after a reconnect, including ranges earlier than the 1,500 most recent session events. An authoritative final replaces the visible prefix once.

## Behaviour

1. Negotiate assistant segments only with the signed, ordered Device Link and active turn targets. Verify the current session, execution, authorizing generation and exact next byte offset under the session lock. Append through the existing tenant stream and acknowledge committed evidence. A missing range holds later receipts for that session on that connection. Ephemeral deltas have offsets and no durable sequence.
2. Coalesce only sanitized assistant text. Bound pending data to 32 messages per session, 8 KiB per range and one second from its first pending character. Flush at turn boundaries, interruption, detach and completion. Retain unacknowledged ranges in the existing queue. Lost ranges force reconciliation and incomplete recovery until a real final arrives. Older compatible peers retain final-only recovery.
3. Add optional `assistantPrefixes` to session detail. Its items carry attempt, message, first and last sequence, UTF-8 span, high-water mark and incomplete and interrupted flags. Follow `?checkpointCursor=` with the returned cursor for earlier ranges through the same `lastSeq`. Merge by offsets to account for overlaps with immutable events. Check the reader before selection, rebuild rights after loading, and check access again before returning. ADR-0088 records Work Zone-only history and the separate transient terminal policy.

## Deviations and corrections

- **Rule 2** The signed capability and resend handling required the device hub as well as the planned handler. Keep the original numeric committed-sequence return type and pass the resend request separately. Existing relay and checkout callers remain unchanged.
- **Rule 1** A split UTF-16 pair initially became replacement characters. Hold a trailing high surrogate across deltas. On interruption discard an unfinished scalar.
- **Rule 1** The Claude mapper emitted each cumulative block as a final, allowing the first block to seal an incomplete answer. Bound a streamed body to the device frame limit and emit once at the SDK message stop or successful result. A tool can start before that final. Preserve immediate complete nonstreaming messages. An oversized stream or failed unfinished message remains incomplete.
- A proposed compatibility probe assumed a signed connection could omit event receipts. The existing handshake deliberately refuses such peers. The temporary probe timed out (`legacy-red`, 11.80 s, 45 cases excluded by filter). Discarded that assumption and retained the existing refusal tests and the negotiated final-only downgrade test.
- Intermediate type checks identified the receipt signature, server-only event narrowing, link frame narrowing and synthetic pairing options. Corrected them without changing unrelated callers.

## Regression evidence

| Slice | First failing check | Passing check |
| --- | --- | --- |
| Signed tracer | `t1-red` failed both cases in 16.91 s | `t1-tracer` passed 13 in 40.94 s. After refinement `t1-green` passed 13 in 32.00 s. Before expansion `t1-gate` and `t1-repeat` each passed 13 in 26.35 s and 40.56 s. |
| Device flush and delayed final | `t2-unit-red` failed 8 in 3.79 s with 301 excluded by name. `t2-pg-red` failed 1 of 3 in 30.68 s. | `t2-focus` passed all 8 in 5.31 s. Full `t2-unit` passed 309 in 113.97 s. The real daemon disconnected between commit and receipt. `t2-pg` and `t2-pg2` each passed 3 in 24.33 s and 23.65 s. |
| Split scalar | `split-red` failed 1 in 3.62 s with 264 excluded. | `split-green` passed 6 in 4.91 s with 259 excluded. Full `t2-unit2` passed 310 in 100.12 s. |
| Snapshot | `t3-red` failed 3 in 19.08 s with 3 excluded. | `t3-first` passed 9 in 52.61 s including 1,501 intervening events, a moving cutoff, concurrent final, revoked access, action loss, cross-session cursor refusal and foreign tenant refusal. |
| Adapter | `claude-red` failed 4 in 3.67 s with 298 excluded. | `claude-green` passed 4 in 3.97 s with 298 excluded. The full adapter run below includes these cases. |

The tracer source digest was `5877b8483e7acae236f2e9a038d0ca0c47c9b2003fd744b2c5f65b8d97c7d89a`. The repeated gate preceded device and snapshot expansion.

## Local commands and results

The isolated projection used synthetic identities, signed peers, a disposable database and Redis. Integration runs used the shared PostgreSQL admission lock and a single worker. Type checks used the shared compiler lock. Vitest durations below exclude lock waits. Full-file runs reported zero skips. Counts overlap across reruns.

Commands ran from the repository root with the following relative path variables.

```sh
W=apps/api/src/modules/work-session
L=apps/local-runtime/src
C=packages/contracts/src
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{checkpoint,event-provenance}.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$L"/{daemon,device-link}.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/checkpoint.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{checkpoint,mcp-replay}.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$C"/{work-session,work-steer,device-link}.test.ts "$L"/git.test.ts packages/protocol/src/{index,events}.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts "$W"/start.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/realtime-presence.int.test.ts "$W"/{delivery-batching,mcp-replay,folder-reconnect}.int.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$L"/{claude/mapper,claude/claude-runtime,codex/codex-runtime,daemon,device-link}.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{checkpoint,event-provenance,relay-order,mcp-replay}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{recovery,diff-access,viewer-fields}.int.test.ts
```

| Receipt | Result | Duration |
| --- | --- | --- |
| `t1-daemon` | 259 passed | 92.64 s |
| `t1-s`, `t2-s`, `wave-s` | 52 passed each | 48.03 s, 61.80 s, 59.17 s |
| `wave-u` | 120 passed | 17.55 s |
| `wave-r` | 16 passed | 64.46 s |
| `wave-web` | 14 passed | 1.94 s |
| `wave-adapters` | 776 passed | 136.10 s |
| `wave-order` | 24 passed | 106.46 s |
| `wave-adjacent` | 40 passed | 65.85 s |

`pnpm exec biome check` passed on all 15 TypeScript sources. `pnpm exec tsc --noEmit -p` passed for the tsconfig.json files in packages/contracts, packages/protocol, apps/local-runtime, apps/api and apps/web. The compiler receipts recorded 4, 3, 4, 79 and 11 seconds respectively, including admission waits.

## Source identity

The frontmatter lists all 16 sources, including the hub and the approved Claude mapper pair. The source digest covers sorted relative names and file bytes, each followed by a zero byte. The summary is excluded. Actual tokens are one quarter of unified source diff characters rounded up.

- Source SHA-256 `46611ca7d6dbda28501150ecf610a7cec40ea53e6c8b0742eab7603bbf0d8d8e`
- Per-file manifest SHA-256 `279f193f6e1cca2b8bca49e9820a1b443b60313afe8065b4e41f8127e7c0efd3`
- Private check index SHA-256 `80355049828128e8166ed8e50f4883b166d4739989321517873fca199f5e5bb2`

## Remaining checks

This was a private projection based on graph-1017, with no Git metadata. The coordinator owns combined-tree `pnpm verify`, state updates and any commits. No external CI, real-provider, native package or browser acceptance claim is made here. Plans 10-19, 10-20 and 10-24 cover terminal projection, client reconciliation and history. The requirements remain open for those checks.

## Self-Check: PASSED

Verified all 16 source paths and their byte digests, the summary references, the private test receipts and both ADR links. No required local assertion was skipped.
