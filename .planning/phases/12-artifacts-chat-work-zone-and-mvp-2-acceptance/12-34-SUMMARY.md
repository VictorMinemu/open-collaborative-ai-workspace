---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "34"
subsystem: e2e
status: complete
requirements: [ART-01, ART-02, ART-04, ART-05, ART-06]
requirements-completed: []
tags: [compose, ai-chat, work-zone, artifacts, acceptance]
requires:
  - phase: 12-31
    provides: Protected host and synthetic file checks
  - phase: 12-32
    provides: Shared keyboard, review and artifact download checks
provides:
  - A protected continuation of the original multiplayer chat
  - Cross-account and same-source checks for launch and artifact return
affects: [12-35]
tech-stack:
  added: []
  patterns: [private browser contexts, checked source identity, signed local host]
key-files:
  created:
    - e2e/support/scenario-b.ts
    - e2e/support/scenario-b.test.ts
  modified:
    - e2e/compose/scenario-b.spec.ts
key-decisions:
  - Validate the protected profile before login and reuse both original browser contexts.
  - Enforce the AI origin permission ceiling even for the host owner.
  - Bind the download to the original source and compare its actual bytes with the host digest.
duration: 46min
actuals:
  tokens: 15866
  tasks: 2
  commits: 0
---

# Phase 12 Plan 34 — Continue the multiplayer chat into Work Zone

The protected test carries the same conversation and two original participants from B1 through B5 and the return. The ordinary serial test retains B1 through B4 and its teardown. The isolated source revision is `7c18af89e33f1554273d541225fdecd373d4eaea` with input digest `ae8ac80544c6ebf2d7bb25d7d8547b8844a68596ad5fd862368d7abfa3c98256`.

## Implementation

1. Check the run profile and mock model before protected setup. Require the original setup administrator and developer, their six ordered human and assistant messages and the intervening system notice. After B4, use the same AI header, inspect the account, host, audience and approved text, and require a separate decision from the host owner. The adapter verifies exactly one first input and holds it until the independently authorized write decision can be tested. The tracer digest is `4f4df7720fc7a4bea1d0131c04c9fccb56685f5b575c0f119ce65baa9c5839f5`.
2. Check both live readers, Follow and Open from the original chat. Verify the returned artifact revision and matching download against the original host bytes. Exercise access removal, restoration and stale actions separately. Require unchanged generation, queued-row and usage-record counts from the disposable chat observer. The counters measure persisted application records. No external model traffic is part of the rehearsal. Emit the protected receipt after the required observations and successful cleanup.

## Deviations and qualifications

- ADR-0098 prohibits file rights for AI collaborators. The protected scenario requires Alex to remain unable to obtain the file even with project-level view rights. Only the reviewed creator can receive this publication. The creator's private copy has no mutable peer share. B therefore removes and reissues the creator's exact project download rule and requires the original unexpired URL to remain invalid. The separate peer-share revocation belongs to 12-31. Literal Alex file sharing in the plan remains incompatible with this policy.
- The creator also requires an explicit management rule on this disposable project to expose the AI return destination. The test checks the reviewed ceiling and removes the precise rule in cleanup. Production authorization stays unchanged.
- Removing Alex's actual grant exercises loss of reading access to this chat. Archiving the chat leaves ordinary history readable while retiring the active Work Zone origin. The test separately restores that origin and checks old links and actions again.
- The coordinator supplies the signed host fixture from 12-33, the observation and receipt interfaces from 12-35 and the combined browser tree. Temporary dependency copies were verified separately and excluded from this three-file digest.

## Local verification

| Check | Result | Wall time |
| --- | --- | --- |
| First unit run before implementation | 3 failures out of 3 | 1.126 s |
| Regression for the system grant notice | 1 failure out of 3 | 1.226 s |
| Tracer and repeat before expansion | 3/3 twice | 2.153 s and 1.210 s |
| Missing return binding | 1 failure out of 4 | 0.948 s |
| Return binding checks | 4/4 | 1.765 s |
| Creator management regression | 1 failure out of 5 | 1.092 s |
| Viewer and origin regression for Follow | 1 failure out of 6 | 1.339 s |
| Final focused unit run | 6/6 with no skips | 1.315 s |
| TypeScript | Passed | 4.333 s |
| Biome | Passed | 0.153 s |

```sh
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/scenario-b.test.ts
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check e2e/compose/scenario-b.spec.ts e2e/support/scenario-b.ts e2e/support/scenario-b.test.ts
```

The final source digest is `4e64d977658c5646484c77954951859f975aebb721c5f844cb931b2410e579de`. The diff contains 63464 characters and 1543 added lines. The estimate uses the measured characters divided by four. The private handoff contains the exact admitted commands, timings and per-path hashes. The early unit run failed because the protected continuation and its checks were absent. The second cut follows the original grantee only after rechecking that login and launch. It uses the ninth 12-32 helper to verify the single browser command and the state change before any replay.

## Combined verification on 17 December

The integrated runner uses the three prepared sources identified by `4e64d977658c5646484c77954951859f975aebb721c5f844cb931b2410e579de` and the separate corrections below. The actor setup requires both real chat participants and the same device, project, model and source. It uses disposable local identities throughout.

- Both layouts originally stopped when the neutral result was replayed after resubscribing. The affected card code now recognizes the same durable event once per authenticated client. The regression includes a fresh account and a second cache. See [12-32](12-32-SUMMARY.md).
- The next run exposed a browser cancellation after a successful follow response and a 25-byte text fixture whose privacy notice exceeded the original file size. The controls failed first. Only the exact abort after success is eligible for the live state check and idempotent replay. The short-file branch requires the exact server notice. The tests keep the ordinary byte bound for previews.
- With those observations in place, both layouts stopped on a stale expectation that a device owner could read a session after losing its source grant. The database compares the current AI grant generation to the reviewed generation. The test now requires 404 for the session detail, origin, transcript, follow and artifacts, plus absence from the session list. Restoring chat membership leaves both historical entries neutral. The original owner also loses the active session during archive. Restoring the owner's source requires a new read and the prior actions and download still fail. The new control failed before implementation and all 48 tests in the four-file group passed in 8.352 s. No permission rule changed.
- The serial PostgreSQL selection passed 69/69 in 85.961 s. It covered `ai-chat/multiplayer.int.test.ts` (17), `work-session/chat-admission.int.test.ts` (24), `chat-handoff.int.test.ts` (8), `handoff-races.int.test.ts` (12) and `launch-card-actions.int.test.ts` (8).
- One protected Compose selection on `f7ac88b5b85ecba96b3ccbc0bc045ae4d593fdb7e49509047cdf1cc793f2b89f` passed 27/27 checks in 214.716 s. Both B runs reached B5 and the separate return. Desktop took 33.918 s and phone took 31.879 s. Each required a matching download, an independent viewer refusal, zero revoked bytes, zero additional generations and successful cleanup. The combined unit run later passed 94/94 in 11.935 s, including all seven scenario B controls.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/ai-chat/multiplayer.int.test.ts apps/api/src/modules/work-session/chat-handoff.int.test.ts apps/api/src/modules/work-session/launch-card-actions.int.test.ts apps/api/src/modules/work-session/handoff-races.int.test.ts apps/api/src/modules/work-session/chat-admission.int.test.ts
```

## Self-check

The combined selection recorded one attempt per case and zero skips. See [12-35](12-35-SUMMARY.md) for the separate unfiltered rehearsal and local verification. The human comparison of visible participants, approved text and effective rights, physical devices, signed installations and live provider observations remain open.
