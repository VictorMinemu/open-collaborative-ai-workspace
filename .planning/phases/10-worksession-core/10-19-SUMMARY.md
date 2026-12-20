---
phase: 10-worksession-core
plan: "19"
status: complete
subsystem: work-zone
tags: [device-link, realtime, adapters, transcript, work-memory]
requires:
  - phase: 10-18
    provides: Signed execution attempts and committed assistant checkpoints
provides:
  - A transient output stream for the current session and terminal reader
  - Bounded command evidence from the two installed adapters
  - One safe historical event projection for readers, context and summaries
affects: [10-20, 10-24]
tech-stack:
  added: []
  patterns: [signed Device Link negotiation, per-connection authorization, allowlisted replay]
key-files:
  created:
    - apps/api/src/modules/work-session/terminal.int.test.ts
    - apps/local-runtime/src/terminal.ts
  modified:
    - apps/api/src/modules/agent-channel/work-session-read.int.test.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/realtime/gateway.ts
    - apps/api/src/modules/realtime/service.ts
    - apps/api/src/modules/work-memory/summarize.ts
    - apps/api/src/modules/work-memory/work-memory.int.test.ts
    - apps/api/src/modules/work-session/bot-read.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/transcript.ts
    - apps/local-runtime/src/claude/mapper.test.ts
    - apps/local-runtime/src/claude/mapper.ts
    - apps/local-runtime/src/codex/codex-runtime.test.ts
    - apps/local-runtime/src/codex/mapper.test.ts
    - apps/local-runtime/src/codex/mapper.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/device-link.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/realtime.ts
    - packages/contracts/src/session-events.ts
    - packages/protocol/src/index.ts
key-decisions:
  - Preserve the stream identity reported by a completed adapter result.
  - Drop terminal output on disconnect and recheck both permissions for each reader.
  - Preserve sequence numbers and immutable rows while removing restricted fields on read.
requirements: [WZ-09, WZ-03]
requirements-completed: []
duration: 25min
completed: 2026-12-16
actuals:
  tokens: 27107
  tasks: 3
  commits: 0
---

# Phase 10 Plan 19 · Live command output and historical privacy

A reader can keep following the session after losing terminal access. Reconnecting or opening a historical cursor does not recover command output.

## Behaviour

1. The signed Device Link negotiates `terminalOutput: 1` alongside ordered resume, event receipts and turn targets. The server matches the current device, execution attempt, runtime and observed command. Each live reader needs an active connection, session read and terminal view. A bounded queue rechecks held frames. Client frames cannot publish `work_session.terminal`. Output receives no local or durable sequence and stays out of the offline queue.
2. The adapter creates a fresh opaque command UUID. Claude Code requires a top-level Bash call paired to a structured SDK result in the same session and prompt. The recorded 2.1.336 echo has no structured result. The labelled synthetic result follows the installed 0.3.282 BashOutput type. Codex 0.160.0 and 0.172.0 fixtures supply combined output only. A changed or unsupported source, unpaired result, ambiguous identifier, generic tool or empty result produces no chunks. Complete results are sanitized before UTF-8 splitting. Each stream counts its own byte offsets. A command shares a 64 KiB budget in chunks up to 8 KiB. Only a discarded tail marks the final chunk truncated.
3. REST detail, replay, bot reports, attached context and proposed memory summaries share the safe event projection. Immutable older rows stay unchanged. A hidden row retains a position or a high-water mark. Replay verifies the tenant and current audience before and after the read. Human timelines keep eligible thoughts, usage and final answers. Bot reports keep their ownership rule and separate working tree permission. Memory keeps authored prompts, final answers, repo-relative text, diff totals, tool taint and coverage without importing old tool details or change paths.

## Test-first evidence

Elapsed seconds include admission waits. A filtered count means a case outside the named red run. Every completed full-file green run below had zero skips. Counts overlap.

| Check | First evidence | Passing evidence |
| --- | --- | --- |
| Signed device and reader | `t1-red` rejected the new frame, 1 failed in 16.23 s. `t1-held-red` lacked the delivery guard, 1 failed and 1 filtered in 15.66 s. | `t1-tracer` and `t1-gate` passed 22 each in 39.37 and 39.77 s before expansion. Covered revocation, held delivery, ordered bytes, foreign readers and absence from durable events, audit, notices and jobs. |
| Adapter and link | `t2-red` failed 10 with 598 filtered in 4.32 s. `t2-focus` passed 9 and failed 1 with 598 filtered in 3.89 s. The fixture already queued one project sync. The assertion now verifies the queue remains unchanged. | `t2-green` passed 822 in 109.46 s including both runtimes, mappers, daemon and link. The burst test also checked durable checkpoints and acknowledgement order. |
| Historical reads | `t3-red` failed 2 with 2 filtered in 14.11 s. Old approval, tool and unknown fields survived replay and a withdrawn reader could still use a cursor. | `t3-timeline` passed 11 in 46.94 s including two readers across truncation, a paused snapshot, foreign tenant refusal, MCP replay and reasoning eligibility. |
| Bot and memory | `t3-memory-red` failed 5, passed 1 and filtered 29 in 21.44 s. Legacy inputs included tool text and old paths. Four inherited assertions expected details the new projection withholds. | `t3-history` passed 35 in 69.81 s. Tests explicitly retain final text, tool pairing, taint, empty state, cursor and independently authorized file metadata. |
| Adapter association | `adapter-origin-red` failed 2, passed 2 and filtered 76 in 3.59 s. Reusing an ID for a generic tool or changing a source left the association usable. `adapter-origin` passed 508 and failed 1 in 11.71 s because a synthetic approval fixture lacked the required source. | `adapter-origin-green` passed 509 in 12.00 s after supplying the declared source and retaining both approval and rejection assertions. |

## Local verification

Commands ran in the isolated graph-1018 projection using synthetic users, signed peers, disposable PostgreSQL and Redis. Integration and compiler checks used the existing local admission locks.

```sh
M=apps/api/src/modules
W=$M/work-session
L=apps/local-runtime/src
C=packages/contracts/src
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/terminal.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$L"/{claude/mapper,codex/mapper,daemon,device-link,codex/codex-runtime,claude/claude-runtime}.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{terminal,mcp-replay,thinking}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$M"/{work-memory/work-memory,agent-channel/work-session-read}.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$L"/{claude/mapper,codex/mapper,codex/codex-runtime,claude/claude-runtime}.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$L"/daemon.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$C"/{work-session,work-steer,device-link}.test.ts "$L"/git.test.ts packages/protocol/src/{events,index}.test.ts "$M"/work-memory/summarize.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{access,backstop,viewer-fields}.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts
```

| Receipt | Result | Seconds |
| --- | --- | --- |
| `t1-wz`, `t2-wz` | 26 passed each | 33.80, 60.74 |
| `t1-daemon`, `t3-daemon` | 266 and 267 passed | 89.36, 136.57 |
| `t3-u`, `t3-a`, `t3-web` | 131, 54 and 14 passed | 29.62, 126.07, 3.68 |
| `t1-fmt`, `t3-fmt`, `adapter-origin-fmt` | Biome formatting passed | 2.17, 0.29, 0.36 |
| `t2-lint`, `wave-biome` | Biome passed on 10 and all 26 sources | 0.37, 0.82 |
| `t1-contracts`, `t3-protocol`, `t2-runtime`, `wave-runtime`, `t3-api-green`, `wave-web` | Type checks passed | 3.44, 2.59, 4.62, 4.94, 92.51, 12.78 |

Type checks ran `pnpm exec tsc --noEmit -p <package>/tsconfig.json` in the root for packages/contracts, packages/protocol, apps/local-runtime, apps/api and apps/web. Formatting used `pnpm exec biome check --write` on the owned slice and `pnpm exec biome check` on the listed sources.

## Deviations and corrections

- **Rule 2** The signed capability, shared contract, protocol export, hub, Device Link and bounded adapter helper required the approved additional paths. The agent and memory tests exposed two more consumers of previous summaries. They now share the public projection. No new endpoint, execution feature, permission grant or schema migration was added.
- **Rule 1** The adapter identity checks now reject conflicting evidence. The negotiated link drops terminal output on downgrade, disconnect and socket replacement. An unsuccessful replay releases its own listener.
- **Rule 3** `t2-types` failed in 3.26 s on the SDK replay union. `t2-fmt` reported an assignment expression in 0.64 s. `t3-api` rejected an unreachable device-only segment case in 64.80 s. Narrowed the SDK type, separated initialization and removed the impossible case. The full checks above passed.

## Source identity

The 26 frontmatter source paths changed in the private projection. The digest hashes each sorted relative path followed by zero, its bytes and another zero. The summary is excluded. Actual tokens are one quarter of unified source diff characters rounded up.

- Tracer SHA-256 `8892923a659f8b3e9ef0a90d41a14815f98df944a897b08666888fdcd4e7def7`
- Source SHA-256 `87daf365cc650bb476da9e50e9d04ad7b2d35926df6e1019ab3cb9162fe5e741`
- Per-file manifest SHA-256 `d896266dc7e06f1f1b93e4bf174cf0892c6e00d891a56802769df233ac62d4f8`
- Private check index through the first 35 receipts ending with `wave-web` SHA-256 `5ef96be29d0a69b9af7dcaeb2171790250f49e3274970d1466dc66c12c378e92`

## Remaining checks

The coordinator records the additional R delivery, presence and folder reconnect cases and the final Work Zone and start run in the validation map. The combined source also needs checkpoint, event provenance, diff access and `pnpm verify` before committing. The projection has no Git metadata. The coordinator owns integration, planning state and commits. Browser acceptance, packaged clients, physical devices, live providers and external CI are outside this evidence. The dependent client and history plans retain the open requirements.

## Self-Check: PASSED

Verified the 26 paths, source and manifest digests and the first 35 receipts against their logs. The new empty arrays are bounded delivery and chunk buffers, populated by real application data. No implementation placeholder remains.
