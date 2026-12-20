---
phase: 09-desktop-shell-and-adapter-hardening
plan: "02"
subsystem: authorization
tags: [work-zone, device-link, permissions, audit, postgres]
requires:
  - phase: "09-01"
    provides: Checkout ownership and a single execution across reconnects
  - phase: "08-10"
    provides: Live session and agent permission decisions
provides:
  - A final authorization check for settings, starts, queued prompts, steering and replay
  - Sponsor, agent, private-folder and outside-content checks for pending work
  - Attributed refusal and downgrade records with separate requested and effective modes
affects: ["09-03", "09-04", "09-09"]
tech-stack:
  added: []
  patterns: [tenant session lock, live resolver, post-lock profile checks]
key-files:
  created: []
  modified:
    - apps/api/src/modules/work-session/turn-mode.int.test.ts
    - apps/api/src/modules/work-session/controls.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/steer.ts
    - apps/api/src/modules/work-session/steer.int.test.ts
    - apps/api/src/modules/work-session/bot-dispatch.int.test.ts
    - apps/api/src/modules/agent-channel/work-session-taint.int.test.ts
    - apps/api/src/modules/work-session/context.ts
    - apps/api/src/modules/work-session/bot-sessions.ts
    - apps/api/src/modules/work-session/folder-gate.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/settings.int.test.ts
    - apps/api/src/modules/work-session/bot-profile.ts
    - apps/api/src/modules/work-session/bot-start.int.test.ts
    - apps/api/src/modules/work-session/preferences.int.test.ts
    - apps/api/src/modules/work-session/bot-profile.int.test.ts
    - apps/api/src/modules/work-session/folder-admission.int.test.ts
key-decisions:
  - "Cap retries at the previous decision. A steer must be allowed at the running turn's exact mode."
  - "Retain a settings author's ID only in the stored command. Recheck after hydration and strip the ID before delivery."
  - "Bind the live profile to the original sponsor. Recheck administrative permission at admission and dispatch."
  - "Keep a late bypass report visible until the runtime confirms a downgrade."
requirements: ["RUNTIME-05"]
requirements-completed: []
coverage:
  - id: A1
    description: Dispatch and replay respect the current author, runtime inventory, policy and recorded ceiling
    requirement: RUNTIME-05
    verification:
      - kind: integration
        ref: apps/api/src/modules/work-session/turn-mode.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/work-session/steer.int.test.ts
        status: pass
      - kind: unit
        ref: apps/api/src/modules/work-session/controls.test.ts
        status: pass
    human_judgment: false
  - id: A2
    description: Full access requires each sponsor and agent grant, a permitted host and a valid outside-content decision
    requirement: RUNTIME-05
    verification:
      - kind: integration
        ref: apps/api/src/modules/work-session/bot-dispatch.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/agent-channel/work-session-taint.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/work-session/bot-profile.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 19259
  tasks: 2
  commits: 0
duration: 40min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 02: Live authorization at Work Zone dispatch

**The API rechecks the original author after asynchronous command preparation. A lower ceiling narrows a pending command. Loss of access refuses that prompt and lets the next eligible author proceed.**

## Source and scope

The local, non-Git integration snapshot includes the reviewed 07.29–07.39 changes, 09-01 and 08-10. Testing used synthetic identities and disposable PostgreSQL and Redis instances, the application role and `withTenant`. The reconnect trace used an isolated temporary Git fixture. No host credentials, live provider, installation, image build, external CI, signing or publication was involved.

SHA-256 covers each sorted repository-relative name, NUL, file bytes and NUL. Summary files are excluded. The digest identifies these inputs during concurrent work in other modules.

| Source set | SHA-256 |
| --- | --- |
| All 17 files before editing | `d9218cdac0c8e0feca44deef375cd00e0494ec9dc75f0098137d8ad38f3472c9` |
| Ten declared paths after editing | `012415038e64d259d051fbb5be560e196c3389189c4fe9696ad77fc9e0cd0315` |
| All 17 frozen files | `8f1ceb8c38bd28164a639cf8843701e745e090e0818eefd2bb9b76c686956ff7` |

The unified diff measured 77,033 characters. The estimate uses characters divided by four. Work began at 01:03:58 UTC and the scope froze at 01:44 UTC on December 15, 2026.

## Decisions and evidence

1. **T-09-02-01.** The service checks fresh read and prompt rights for the queued author and intersects mode rank with actual membership in the device, runtime, model and policy sets. The runtime's reported capability list may narrow a catalog. An explicit empty set permits no mode. A legacy inventory without the extension keeps its established catalog behavior. The tests exercise Codex and Claude Code selection, configuration, slash commands, a policy change after selection and an empty intersection.
2. **Final delivery.** The hub waits for hydration and workspace grants. The service then locks the session, verifies the current command and socket, and checks the original actor. Pending and sent commands retain their IDs. Redelivery can lower the saved mode, including after a grant grows and a turn is retried. The durable command never receives hydrated credentials. Tests hold a workspace grant open while permissions change, replay a settings change and refuse a steer that would enter a stronger turn.
3. **T-09-02-02.** The matrix checks all 64 combinations of organization policy, device opt-in, effective grain, sponsor permission, profile ceiling and per-bot consent, with a foreign-tenant control. An agent's audit records its identity as actor and agent, the sponsor, organization, device, session, timestamp, result and requested and effective modes. Private-folder tests separately reject other authors, bot turns and unattended modes.
4. **Outside content.** A start or prompt waiting on a bot lock must still target the same current profile and sponsor. An administrator's withdrawal blocks tainted work in the queue. A later clean turn on a tainted session drops below Full access without that flag. Explicit desktop bypass remains refused. A tainted start arriving without permission still follows the existing proposal route. A late report from the old authorized turn can keep the badge visible while the lower request remains pending.
5. **T-09-SC.** Only pinned workspace tools and the existing offline scanner were used. No dependency or lockfile changed.

## Verification

All Vitest selections used one worker. Local resource locks serialized the database and compiler runs. Durations below use Vitest's own timer and exclude the queue. The selections overlap.

| Check | Result | Time |
| --- | --- | --- |
| Initial controls and tracer | 36 unit passed, 11 integration failures and 57 passed | 0.944 s and 52.07 s |
| First retry during the concurrent device exchange change | 36 unit passed, 68 integration cases skipped by failing setup | 0.990 s and 25.45 s |
| Tracer after the exchange fix | 36 unit and 68 integration passed | 1.13 s and 50.88 s |
| Mandatory exact tracer repeat before expansion | 36 unit and 68 integration passed | 0.857 s and 46.69 s |
| Agent and private-folder regressions before correction | 6 failed and 45 passed in 4 suites | 57.37 s |
| Earlier profile fixtures with final delivery checks active | 9 failed and 23 passed in 2 suites | 93.57 s |
| Corrected agent, folder, access and profile fixtures | 83 passed in 6 suites | 78.13 s |
| Runtime, Codex and catalog parity | 379 passed in 4 files | 53.89 s |
| Final control, settings, folder and hub units | 43 passed in 4 files | 7.90 s |
| Combined database wave | 409 passed, 1 failed in 28 suites | 314.38 s |
| Corrected private-folder admission fixture | Pending local database slot at handoff | Pending |

The tracer exposed 10 failed new checks and a secondary-tenant setup with no active member. In the next attempt a concurrent 08-13 bodyless exchange regression prevented every setup. Its owner corrected that parser. No other run skipped a test. The six second-task failures covered a stale grant on start and prompt, dispatch after withdrawal, a private-folder turn, a user recorded as the acting bot, and a late report clearing a pending change. The nine additional failures were blocked deliveries without a live profile.

The combined run passed all required suites. Its one failure was in the additional private-folder admission suite, which timed out waiting for the rejected events to advance the replay cursor. That conflicted with the inherited event-admission guard. The corrected fixture uses checked drain acknowledgements on the same authenticated socket before and after the lease enters closing. It checks the admitted cursor and message count are unchanged, the session failed and no new prompt went out. Only that test changed after the 28-file run. The isolated rerun was queued at freeze. The coordinator will record its result separately.

### Reproduction commands

The coordinator's local database lock wrapped each integration invocation. The six-file run combines the four task files with the two additional fixtures. The 28-file command combines both wave groups and related regressions.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/work-session/controls.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/turn-mode.int.test.ts apps/api/src/modules/work-session/steer.int.test.ts apps/api/src/modules/work-session/settings.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/bot-dispatch.int.test.ts apps/api/src/modules/agent-channel/work-session-taint.int.test.ts apps/api/src/modules/work-session/folder-reconnect.int.test.ts apps/api/src/modules/work-session/access.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/bot-start.int.test.ts apps/api/src/modules/work-session/preferences.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/bot-dispatch.int.test.ts apps/api/src/modules/agent-channel/work-session-taint.int.test.ts apps/api/src/modules/work-session/folder-reconnect.int.test.ts apps/api/src/modules/work-session/access.int.test.ts apps/api/src/modules/work-session/bot-start.int.test.ts apps/api/src/modules/work-session/preferences.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/work-session/controls.test.ts apps/api/src/modules/device/folder-distribution.test.ts apps/api/src/modules/device/hub-file-ack.test.ts apps/api/src/modules/work-session/settings-denied.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/agent-channel/work-session-taint.int.test.ts modules/work-session/start.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/folder-reconnect.int.test.ts modules/work-session/usage-receipts.int.test.ts device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts modules/work-session/settings.int.test.ts modules/work-session/slash.int.test.ts modules/device/resume.int.test.ts modules/device/capabilities.int.test.ts modules/work-session/folder-admission.int.test.ts apps/api/src/checkout-trace.int.test.ts modules/device/command-replay.int.test.ts modules/work-session/event-provenance.int.test.ts modules/work-session/bot-profile.int.test.ts modules/agent-channel/work-session-control.int.test.ts modules/agent-channel/work-sessions.int.test.ts modules/agent-channel/work-session-offer.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/folder-admission.int.test.ts
pnpm --filter @ocw/api run typecheck
```

The scoped API typecheck passed in 58 s including lock time after the direct bot-profile fixture supplied its required creator. The repeat after the last fixture edit passed in 37 s including lock time. `pnpm exec biome check` passed all 17 listed paths. Offline Semgrep 1.178.0 with `.semgrep/rules.yml` scanned all 17 paths with zero findings and zero errors. The late-report test uses the shared contract literals.

## Deviations from Plan

- **Rule 2, critical delivery check.** The coordinator approved `apps/api/src/modules/device/hub.ts` for the hook after the last asynchronous grant and `apps/api/src/modules/work-session/bot-profile.ts` for the live sponsor and outside-content fields. The controls context was needed in both tasks.
- **Rule 3, fixture corrections.** The coordinator approved five additional files under `apps/api/src/modules/work-session/`. The secondary organization in `settings.int.test.ts` now has its own active member. `bot-start.int.test.ts` and `preferences.int.test.ts` provide real profile and owner consent records for their synthetic bots. The isolated positive control uses a service host. `bot-profile.int.test.ts` supplies the actual creator and checks refusal for a different sponsor. The final addition was `folder-admission.int.test.ts`, with a checked barrier for rejected events. Existing tenant and denial assertions remain intact.

## Remaining gates

The corrected private-folder admission test awaits its local database result. RUNTIME-05 remains open for adapter qualification and the combined phase review. The coordinator owns shared planning state and the full local `pnpm verify` on the exact combined tree before any commit. No repository or metadata commit was made here.

## Self-Check: PASSED

The summary parsed, all 17 paths exist and independent SHA-256 checks reproduced the listed source digests. This self-check covers the local artifacts. Changed lines contain no new stubs or disabled tests.
