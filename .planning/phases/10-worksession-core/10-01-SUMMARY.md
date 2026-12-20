---
phase: 10-worksession-core
plan: "01"
subsystem: work-zone
tags: [api, runtime, postgres, redis, websocket]
requires:
  - phase: 08-device-trust-protocol-and-work-zone-permissions
    provides: Signed device pairing, committed receipts, cursor replay and exact permission decisions
  - phase: 09-desktop-shell-and-adapter-hardening
    provides: Checkout authority, runtime adapters, control isolation and local power reconciliation
provides:
  - Serialized cross-member prompt release after both the command and the turn settle
  - Same-command redelivery and an unchanged uncertain receipt after a completed turn
  - Named fixture grants with independent resolver and HTTP controls
affects: [10-02, 10-03, 10-08, 10-09, 10-11, 10-12]
tech-stack:
  added: []
  patterns:
    - Serialize the write marker and receipt on the command row
    - Validate the current issued attempt before advancing the event cursor
key-files:
  created:
    - apps/api/src/modules/work-session/relay-order.int.test.ts
    - apps/api/src/testing-work-session-core.ts
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/account-switch.int.test.ts
    - apps/api/src/modules/work-session/images-dispatch.int.test.ts
    - apps/api/src/modules/work-session/images.int.test.ts
    - apps/api/src/modules/work-session/memory-growth-prompt.int.test.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/slash.int.test.ts
    - apps/api/src/modules/work-session/turn-mode.int.test.ts
    - apps/api/src/workzone.int.test.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
key-decisions:
  - A completed turn with no real receipt stays parked. Only its matching result can release the next author.
  - Preserve ordinary in-flight redelivery by ID and the existing negotiated drain path.
  - Keep the PROMPT role grant and prove that an explicit denial still wins.
requirements: [WZ-01, WZ-05, WZ-13]
requirements-completed: []
coverage:
  - id: D1
    description: A desktop author and teammate observe exactly two ordered turns on a signed host.
    requirement: WZ-05
    verification:
      - kind: integration
        ref: "apps/api/src/workzone.int.test.ts#holds the second author through an early finish and late acknowledgement"
        status: pass
    human_judgment: false
  - id: D2
    description: The current link receives the original command result across two listeners without repeating the adapter call.
    requirement: WZ-13
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/relay-order.int.test.ts#replays one receipt across two replicas"
        status: pass
      - kind: unit
        ref: "apps/local-runtime/src/daemon.test.ts#binds the %s delivery to the original prompt across reconnect"
        status: pass
    human_judgment: false
  - id: D3
    description: Each fixture grants its intended principal only the additional actions required by the test.
    requirement: WZ-01
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/memory-growth-prompt.int.test.ts"
        status: pass
    human_judgment: false
actuals:
  tokens: 17778
  tasks: 3
  commits: 0
duration: 37min 6s
completed: "2026-12-15"
status: complete
---

# Phase 10 Plan 01: Work Session queue and receipt ordering Summary

**A teammate’s queued prompt now waits for the preceding turn and its durable command result, even when a connection changes between them.**

## Scope and source

- Started on `2026-12-15T19:16:59Z` and finished on `2026-12-15T19:54:05Z`. Three tasks changed the thirteen files listed above.
- The isolated parent graph was `1ab6050fb453e96bd1dd5dd18c204de8c3f2e3373b70d575f99539f1bc6befdf`. Read-only checks found the protocol package, signed test peer, Phase 08 command outcomes and Phase 09 checkout, control, adapter and power handoffs. The desktop inspection and local power records do not establish physical or production acceptance.
- Final SHA-256 over each sorted relative path, NUL, source bytes and NUL was `c9ee7b3a204eb3e71819731c405512c48c2cefb2f4311c0ebcfe04aa70815f10`. The eleven planned sources gave `d4dc856d16ce2695fa2aff7851b6137b232dc3710aba17cd605dfaf544a3c521`. The first approved extra was `apps/local-runtime/src/daemon.ts` with file SHA-256 `c2fb316d483e91b4cd099b1f5d180f7d411b11777619babc09010c10c109124c`. The second was `apps/api/src/modules/work-session/turn-mode.int.test.ts` with file SHA-256 `d32b2af794426bfedb1a646ab34bf4c5aaa0b57e0d51aa41fe285f131549ddb4`.
- The private sorted checksum list `sources-13.sha256` has SHA-256 `8d4194da637dd208cffba6f0bb2759ab1dbb41b3eaa2da261b31e7077d1bccc7`. Its checksums exclude this summary. The estimate uses the rounded-up character count of the source diff divided by four.

## What changed

1. The existing session lock and dispatch arbiter now require a committed launch receipt and no outstanding ordinary command or in-flight prompt, including joined prompts. The turn end and a positive acknowledgement both wake the same arbiter. The signed host, two HTTP controllers and two subscribers verify the actual order, attribution, usage, persisted effects and negative tenant controls.
2. The hub serializes the launch or prompt write and its sent marker on the command row. A pending command cannot be acknowledged during hydration. The service admits prompt events only for an issued attempt and preserves the completion that releases a queued account switch. A current connection can return the real result after a completed turn loses its acknowledgement. The daemon matches retained or active outcomes to the original prompt ID as well as the command, session and owner.
3. The fixture obtains exact user grants through the rule route. Every newly required action is denied before its grant, accepted afterwards, denied on revocation and restored with a fresh rule. The ordinary role already grants PROMPT. An explicit denial blocks the same HTTP payload without creating a prompt, then removing that denial admits it. The shared image download also requires the specific project rule and a visible, linked image for an active member. Role defaults, application permission enforcement and wire formats are unchanged.

## Test-first evidence

| Step | Observed result |
| --- | --- |
| Baselines | Work Zone and command replay passed 25/25 in 24.15 s. The daemon passed 244/244 in 68.71 s. |
| Early finish | The named tracer sent B before A’s receipt. One failed with 22 filtered in 11.19 s. All three new ordering cases then failed with 22 filtered in 10.14 s. They passed 3/3 with 22 filtered in 10.12 s. |
| Tracer gate | The full two-file selection passed 28/28 in 27.11 s and repeated 28/28 in 26.14 s before expansion. The four-file tracer digest was `199b998020e53f85d5058042c02db4f832b4c793a26c09cd54301e259668b85b`. The daemon repeated 244/244 in 70.91 s. |
| Command identity | Pending, successful and refused results were all wrongly delivered for a different prompt. Three failed in 2.17 s and three passed in 2.27 s, with 244 filtered each time. |
| Replica replay | The named two-listener test admitted an unrelated prompt start in 20.67 s. All three relay cases failed in 28.11 s, including a completion marked failed on reconnect. An earlier drain wait in the blocked hydration case was isolated to an accepted pending receipt in 12.08 s with two filtered. |
| Replica recovery | One disposable PostgreSQL setup lost its connection before any assertion, with three skipped in 43.48 s. The unchanged relay file passed 3/3 in 19.17 s on a fresh stack. The expanded integration run passed 52/52 in 83.60 s. The daemon and link passed 289/289 in 84.23 s. |
| Fixture grants | The five previous suites passed 59/59 in 60.27 s. Without the new grants all five failed the QUEUE decision in 40.13 s. Four setup hooks failed and one test failed, with 58 filtered or unreached. With exact grants those suites plus Work Zone passed 84/84 in 71.34 s. |
| Wave | The seven contract and runtime files passed 809/809 in 101.45 s. Live session web state passed 6/6 in 0.799 s. The first 18-file integration run passed 200/201 in 215.95 s. The older secondary tenant setup failed at HTTP 401. After correcting that setup, the full turn-mode file passed 21/21 in 15.61 s. The final 18-file integration run passed 201/201 in 214.66 s with no skips. |

The gate used the pinned Node 24.22.1 and pnpm 12.8.1 in the isolated graph. The commands below ran from the repository root. A shared slot serialized database admission and a separate one guarded compilation. Full green selections had no skips. Timings are Vitest durations and exclude external scheduling.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/relay-order.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/workzone.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts apps/api/src/modules/work-session/power-resume.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/slash.int.test.ts apps/api/src/modules/work-session/images.int.test.ts apps/api/src/modules/work-session/images-dispatch.int.test.ts apps/api/src/modules/work-session/account-switch.int.test.ts apps/api/src/modules/work-session/memory-growth-prompt.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/start.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/work-session/browser-approvals.int.test.ts apps/api/src/realtime-presence.int.test.ts modules/work-session/delivery-batching.int.test.ts modules/work-session/mcp-replay.int.test.ts modules/work-session/folder-reconnect.int.test.ts apps/api/src/modules/device/runtime-self-update.int.test.ts apps/api/src/modules/device/drain.int.test.ts apps/api/src/modules/work-session/relay-order.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/work-session/power-resume.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts apps/api/src/modules/work-session/event-provenance.int.test.ts apps/api/src/modules/work-session/checkout-admission.int.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/contracts --filter @ocw/local-runtime --filter @ocw/api run typecheck
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/turn-mode.int.test.ts
pnpm exec biome check --error-on-warnings apps/api/src/workzone.int.test.ts apps/api/src/testing-work-session-core.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/device/hub.ts apps/api/src/modules/work-session/relay-order.int.test.ts apps/local-runtime/src/daemon.test.ts apps/api/src/modules/work-session/slash.int.test.ts apps/api/src/modules/work-session/images.int.test.ts apps/api/src/modules/work-session/images-dispatch.int.test.ts apps/api/src/modules/work-session/account-switch.int.test.ts apps/api/src/modules/work-session/memory-growth-prompt.int.test.ts apps/local-runtime/src/daemon.ts apps/api/src/modules/work-session/turn-mode.int.test.ts
```

## Decisions and follow-up

- [Rule 1] The focused reproduction showed a different prompt could take an in-flight reply or receive the original command’s cached result. The coordinator approved that additional change in the daemon. It retains only the validated prompt ID alongside the prior outcome identity. No command body, signer or credential was added to the cache or logs.
- [Rule 3] The older cross-tenant turn-mode test could no longer sign in with a raw token. With approval, only its second tenant setup changed to a real test membership and signed pairing. The fixture waits for the actual opt-in before opt-out and closes the peer in a finally block. Every existing isolation check remains in place.
- [Rule 2] Unknown prompt events could advance the committed cursor, and an acknowledgement could arrive before the actual send. The extra event and claim checks keep both inert. The two independent listeners use the real signed daemon with a synthetic runtime adapter. Publication, selection, hydration and result order are released explicitly.
- The two initial typechecks surfaced an unknown command payload and an untyped pairing review option. The contracts, API and Local Runtime checks passed in 36 s and repeated in 35 s after the supplementary fixture changed. Biome reported no errors or warnings in the thirteen source files.
- There is no newly negotiated receipt lookup. When a completed turn’s original result never arrives, the next instruction stays parked. A successor must settle the missing evidence safely. These tests cover a retained daemon process and a genuine late result. They do not establish exactly-once delivery after total receipt loss.
- This slice contributes to WZ-01, WZ-05 and WZ-13. Their remaining phase checks stay open. Recheck the fixture actions at enforcement in 10-08, 10-09, 10-11 and 10-12. Cross-owner launch consent belongs to 10-02 and 10-03.
- All tests used synthetic identities and local disposable infrastructure. No physical suspend, packaged desktop, production signing, browser or external CI run was performed.

## Task commits

The coordinator owns the combined source, planning records and commits. This non-Git execution staged and committed nothing. A passing `pnpm verify` on the exact combined tree is still required before a commit.

## Self-Check: PASSED

All thirteen source paths were present and their sorted checksums matched the tested input. No new skipped tests, unresolved stubs or unreviewed dependencies were added.
